import { handleElicitation } from "./elicitation.js";
import { randomUUID } from "node:crypto";
import type {
	ProviderCatalog,
	ProviderCommand,
	ProviderConfigChanges,
	ProviderEvent,
	ProviderInput,
	ProviderLaunch,
	ProviderPermissionRequest,
	ProviderPermissionResponse,
	ProviderTimelineItem,
	ProviderUsage,
} from "@getpaseo/plugin/server/provider";
import type {
	CopilotClient,
	CopilotSession,
	CreateSessionOptions,
	ExitPlanModeResult,
	MessageOptions,
	PermissionHandler,
	SessionEvent,
} from "@microsoft/copilot-sdk";
import { finishToolDetails, startToolDetail } from "./tool-details.js";
import { CopilotSubagents } from "./subagents.js";
import { connectSdk, sessionExtensions } from "./sdk.js";
import {
	AGENT_OPTION,
	CONTEXT_OPTION,
	configuredEndpoint,
	DEFAULT_MODE,
	DEFAULT_MODEL,
	EXECUTION_OPTION,
	isContextTier,
	listModels,
	readConfig,
	readContextTiers,
	resolveModeSettings,
	type ContextTiers,
	selectAgent,
	setExecution,
	setPermissions,
} from "./options.js";

export type OpenSession = Extract<ProviderInput, { type: "session.open" }>;
type Prompt = Extract<ProviderInput, { type: "session.prompt" }>["prompt"];
type ToolRow = Extract<ProviderTimelineItem, { type: "tool_call" }>;
type TodoList = Extract<ProviderTimelineItem, { type: "todo" }>;
type TurnEnd = "completed" | "canceled" | "failed";
// Commands owned by Paseo's composer and workspace controls.
const PASEO_COMMANDS = new Set([
	"agent",
	"allow-all",
	"model",
	"permissions",
	"rename",
]);
// These workflows publish or hand off the current session to GitHub.
const HOSTED_COMMANDS = new Set(["remote", "share"]);

type CommandEffect = Awaited<
	ReturnType<CopilotSession["rpc"]["commands"]["invoke"]>
>;
type ObjectiveEffect = Extract<CommandEffect, { kind: "agent-prompt" }>;
type CommandSubmission = {
	message: MessageOptions;
	objective?: ObjectiveEffect;
};
type RegisteredCommand = ProviderCommand & {
	canonicalName: string;
	schedulable: boolean;
};

type CommandRule = {
	hint: string;
	defaultArgs?: string;
	validate: (args: string) => boolean;
};
const COMMAND_RULES = new Map<string, CommandRule>([
	["cwd", { hint: "", validate: (args) => !args }],
	[
		"mcp",
		{
			hint: "[list|show [server]|enable <server>|disable <server>|reload|auth <server>]",
			defaultArgs: "list",
			validate: (args) =>
				/^(?:list|reload|show(?:\s+\S+)?|(?:enable|disable|auth)\s+\S+)$/u.test(
					args,
				),
		},
	],
	[
		"session",
		{
			hint: "[info|checkpoints|files|plan]",
			defaultArgs: "info",
			validate: (args) =>
				/^(?:info|checkpoints|files|plan)(?:\s|$)/u.test(args),
		},
	],
	[
		"sandbox",
		{
			hint: "[status|policy [command]|enable [session]|disable [session]]",
			defaultArgs: "status",
			validate: (args) =>
				/^(?:status|policy(?:\s+.+)?|(?:enable|disable)(?: session)?)$/u.test(
					args,
				),
		},
	],
]);

// SDK 2.0.7 exposes this host-only command RPC on the internal session surface.
async function finalizeObjective(
	session: CopilotSession,
	effect: ObjectiveEffect,
	outcome: "applied" | "cancelled",
) {
	const { internalRpc } = session as unknown as {
		internalRpc: {
			commands: {
				finalizeInvocationEffect(input: {
					effect: ObjectiveEffect;
					outcome: "applied" | "cancelled";
				}): Promise<{ success: boolean; error?: string }>;
			};
		};
	};
	const result = await internalRpc.commands.finalizeInvocationEffect({
		effect,
		outcome,
	});
	if (!result.success)
		throw new Error(
			result.error ?? "Copilot could not finalize the objective.",
		);
}

type ActiveTurn = {
	id: string;
	clientMessageId: string;
	admitted: boolean;
	submitted: boolean;
	waitForSessionIdle?: boolean;
};

export class CopilotSessionBridge {
	private client?: CopilotClient;
	private session?: CopilotSession;
	private unsubscribe?: () => void;
	private closing?: Promise<void>;
	private active?: ActiveTurn;
	private stopping = false;
	private readonly permissions = new Map<
		string,
		{
			resolve: (response: ProviderPermissionResponse) => void;
			blocksSubmission: boolean;
		}
	>();
	readonly subagents: CopilotSubagents;
	private defaultModel = DEFAULT_MODEL;
	private models: ProviderCatalog["models"] = [];
	private contextTiers: ContextTiers = new Map();
	private commands = new Map<string, RegisteredCommand>();
	private commandRefresh = 0;
	private configuring = false;
	private stateRefresh?: Promise<void>;
	private context: ProviderUsage = {};
	private usage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
	private turnUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
	private readonly texts = new Map<string, string>();
	private readonly tools = new Map<string, ToolRow>();
	private todoSnapshot?: string;
	private todoRefreshPending = false;
	private todoRefresh?: Promise<void>;
	private readonly mcpSignIns = new Map<string, number>();

	constructor(
		private readonly input: OpenSession,
		private readonly capabilities: readonly string[],
		private readonly emit: (event: ProviderEvent) => void,
		private readonly makeClient = connectSdk,
	) {
		this.subagents = new CopilotSubagents(
			input.sessionId,
			input.config.cwd,
			emit,
		);
	}

	async open(launch: ProviderLaunch) {
		const { config, sessionId, requestId, persistence, history } = this.input;
		const nativeSessionId = persistence?.data;
		if (
			persistence &&
			(persistence.version !== 1 || typeof nativeSessionId !== "string")
		) {
			throw new Error("Unrecognized local Copilot SDK session metadata.");
		}
		const env = { ...launch.env, ...config.env };
		const endpoint = configuredEndpoint(env);
		const providerOptions = config.providerOptions ?? config.settings;
		const exactToolPolicy = config.toolPolicy !== undefined;
		const { approval, execution } = resolveModeSettings(
			config.mode ??
				(!persistence || exactToolPolicy ? DEFAULT_MODE : undefined),
			providerOptions[EXECUTION_OPTION],
			exactToolPolicy,
		);
		const contextTier = providerOptions[CONTEXT_OPTION];
		if (contextTier != null && !isContextTier(contextTier))
			throw new Error("Choose a supported Copilot context tier.");
		this.defaultModel = endpoint?.id ?? DEFAULT_MODEL;
		const extensionSupport =
			config.toolPolicy === undefined &&
			this.capabilities.includes("permission");
		const { client, sdkPath } = await this.makeClient(launch, {
			environment: env,
			cwd: config.cwd,
			wrap: config.wrap,
			extensionSupport,
		});
		if (this.closing) {
			await client.stop();
			throw new Error("The Copilot session closed during startup.");
		}
		this.client = client;
		const extensions = extensionSupport
			? await sessionExtensions(client, sdkPath)
			: { enabled: false };
		if (this.closing)
			throw new Error("The Copilot session closed during startup.");
		const options: CreateSessionOptions = {
			workingDirectory: config.cwd,
			enableConfigDiscovery: config.toolPolicy === undefined,
			events: {
				streaming: true,
				includeSubAgentStreamingEvents:
					this.capabilities.includes("session.subsession"),
			},
			filesystem: {
				trackFileChanges: persistence ? undefined : config.persist,
			},
			inference: {
				...endpoint?.inference,
				reasoningEffort: config.thinkingOption,
			},
			github: endpoint ? { capi: { enabled: false } } : undefined,
			interaction: {
				onElicitationRequest: (request) =>
					handleElicitation(request, (prompt) =>
						this.requestPermission(prompt),
					),
				onUserInputRequest: async (request) => {
					const choices = request.choices ?? [];
					const answer = await this.askQuestion(
						request.question,
						choices.map((label) => ({ label, description: "" })),
						request.allowFreeform !== false,
						request.requestId,
					);
					return { answer, wasFreeform: !choices.includes(answer) };
				},
				onExitPlanModeRequest: async (request): Promise<ExitPlanModeResult> => {
					const answer = await this.requestPermission({
						name: "exit_plan_mode",
						kind: "plan",
						title: "Review Copilot’s plan",
						description: request.summary,
						detail: {
							type: "plan",
							text: request.planContent ?? request.summary,
						},
						actions: [
							{
								id: "implement",
								label: "Implement plan",
								behavior: "allow",
								intent: "implement",
							},
							{
								id: "keep-planning",
								label: "Keep planning",
								behavior: "deny",
								intent: "dismiss",
							},
						],
					});
					return answer.behavior === "allow"
						? { approved: true }
						: { approved: false, feedback: answer.message };
				},
			},
			extensions,
			model: config.model ?? endpoint?.id,
			systemMessage: config.systemPrompt
				? { mode: "append", content: config.systemPrompt }
				: undefined,
			mcp: {
				servers: Object.fromEntries(
					Object.entries(config.mcpServers).map(
						([name, { alwaysLoad, ...server }]) => [
							name,
							{
								...server,
								...(alwaysLoad ? { deferTools: "never" as const } : {}),
							},
						],
					),
				),
			},
			permissions: {
				mode: approval,
				onRequest: this.askPermission,
			},
		};
		const session =
			typeof nativeSessionId === "string"
				? await client.resumeSession(nativeSessionId, options)
				: await client.createSession(options);
		if (this.closing) {
			await session.disconnect();
			throw new Error("The Copilot session closed during startup.");
		}
		this.session = session;
		this.models = await listModels(client, endpoint);
		if (!endpoint) this.contextTiers = await readContextTiers(session);
		if (isContextTier(contextTier)) {
			const { modelId, contextTier: currentTier } =
				await session.rpc.model.getCurrent();
			const tiers = modelId ? this.contextTiers.get(modelId) : undefined;
			if (modelId && tiers && contextTier !== (currentTier ?? tiers.preferred))
				await this.switchContextTier(session, modelId, contextTier);
		}
		if (execution) await setExecution(session, execution);
		else if (!persistence || exactToolPolicy || config.mode === "allow-all")
			await setExecution(session, "agent");
		if (approval) await setPermissions(session, approval);
		const agentOption =
			config.providerOptions?.[AGENT_OPTION] ?? config.settings[AGENT_OPTION];
		if (typeof agentOption === "string")
			await selectAgent(session, agentOption);

		const state = await readConfig(
			session,
			this.models,
			this.contextTiers,
			exactToolPolicy,
		);
		const rewind = this.capabilities.includes("session.revert.both")
			? await session.rpc.history.listRewindPoints()
			: undefined;
		// Copilot can wait for an eager extension's launch approval before listing
		// commands. Paseo can answer permission requests once the agent has opened.
		const commands = extensions.enabled
			? undefined
			: await this.readCommands(session);

		const replay =
			history === "replay" && persistence ? await session.getEvents() : [];
		this.emit({
			type: "session.opened",
			sessionId,
			requestId,
			cwd: config.cwd,
			capabilities: rewind?.fileChangeTrackingEnabled
				? this.capabilities
				: this.capabilities.filter(
						(capability) => capability !== "session.revert.both",
					),
			restoration: "core",
			...(this.capabilities.includes("session.persistence") && config.persist
				? { persistence: { version: 1, data: session.sessionId } }
				: {}),
		});
		this.emit({ type: "session.config", sessionId, config: state });
		if (commands && this.capabilities.includes("prompt.command"))
			this.publishCommands(commands);

		for (const event of replay) this.handleEvent(event, true);
		if (persistence && this.capabilities.includes("session.metrics")) {
			try {
				const { modelMetrics } = await session.rpc.usage.getMetrics();
				for (const metric of Object.values(modelMetrics)) {
					if (!metric) continue;
					this.usage.inputTokens += metric.usage.inputTokens;
					this.usage.cachedInputTokens += metric.usage.cacheReadTokens;
					this.usage.outputTokens += metric.usage.outputTokens;
				}
				this.publishUsage();
			} catch (error) {
				this.commandNotice(
					`Could not restore Copilot token totals: ${String(error)}`,
				);
			}
		}
		this.texts.clear();
		this.tools.clear();
		this.unsubscribe = session.on((event) => this.handleEvent(event));
		// Publish the current SQL state as part of history restoration. The
		// change signal is ephemeral and cannot be reconstructed from replay.
		if (!persistence) this.todoSnapshot = "[]";
		await this.refreshTodos();
		this.emit({ type: "session.ready", sessionId, requestId });
		if (extensions.enabled && this.capabilities.includes("prompt.command"))
			this.refreshCommands();
	}

	async prompt(prompt: Prompt) {
		const session = this.requireSession();
		const steering = prompt.delivery === "steer";
		const original = this.active;
		if (steering && (!original?.submitted || this.stopping)) {
			throw new Error("No running Copilot turn can accept this steer.");
		}
		if (!steering && (original || this.stopping)) {
			throw new Error("The previous Copilot turn has not settled.");
		}
		const command = prompt.input.type === "command" ? prompt.input : undefined;
		const fleet =
			command && this.commands.get(command.name)?.canonicalName === "fleet";
		if (command && steering)
			throw new Error("Send Copilot commands after the active turn.");
		const submission = command
			? fleet
				? undefined
				: await this.invokeCommand(prompt.clientMessageId, command)
			: { message: toMessageOptions(prompt) };
		if (!fleet && !submission) {
			this.emit({
				type: "session.prompt_result",
				sessionId: this.input.sessionId,
				clientMessageId: prompt.clientMessageId,
				result: { type: "completed" },
			});
			return;
		}
		const turn = original ?? this.startTurn(prompt.clientMessageId);
		if (!steering)
			turn.waitForSessionIdle = Boolean(fleet || submission?.objective);
		// Copilot can hold the initial send until extension approval. Admit it in
		// Paseo first so the chat opens and the user can answer the request.
		if (
			!steering &&
			[...this.permissions.values()].some(
				({ blocksSubmission }) => blocksSubmission,
			)
		) {
			this.admitTurn(turn);
		}
		try {
			if (fleet) {
				const result = await session.rpc.fleet.start({
					prompt: command.arguments || undefined,
				});
				if (!result.started) throw new Error("Copilot could not start Fleet.");
			} else if (submission) {
				await session.send(submission.message);
				if (submission.objective)
					await finalizeObjective(session, submission.objective, "applied");
			}
		} catch (error) {
			if (submission?.objective) {
				await finalizeObjective(
					session,
					submission.objective,
					"cancelled",
				).catch(() => {});
				this.refreshConfig();
			}
			if (!steering && this.active === turn) {
				if (this.stopping) this.finishTurn("canceled");
				else this.finishTurn("failed", error);
			}
			if (!steering && turn.admitted) return;
			throw error;
		}
		if (!steering) {
			if (submission?.objective) this.refreshConfig();
			turn.submitted = true;
			this.admitTurn(turn);
			return;
		}
		if (prompt.clearPendingPermissions) this.denyPendingPermissions();
		// Copilot owns the message after send resolves. Even if it promotes a late steer
		// to its queue, report admission against the original turn to prevent a duplicate send.
		this.emit({
			type: "session.prompt_result",
			sessionId: this.input.sessionId,
			clientMessageId: prompt.clientMessageId,
			result: { type: "steer", turnId: turn.id },
		});
	}

	async interrupt() {
		const session = this.requireSession();
		const turn = this.active;
		if (!turn) return;
		this.stopping = true;
		try {
			if (!turn.submitted) this.denyPendingPermissions();
			try {
				await session.rpc.queue.clear();
			} finally {
				await session.abort();
				if (this.active === turn) this.finishTurn("canceled");
			}
		} finally {
			this.denyPendingPermissions();
			this.stopping = false;
		}
	}

	async configure(changes: ProviderConfigChanges) {
		const session = this.requireSession();
		const options = changes.providerOptions ?? changes.settings ?? {};
		if (
			Object.keys(options).some(
				(key) =>
					key !== AGENT_OPTION &&
					key !== CONTEXT_OPTION &&
					key !== EXECUTION_OPTION,
			)
		)
			throw new Error("Unrecognized Copilot option.");
		const { approval, execution } = resolveModeSettings(
			changes.mode,
			options[EXECUTION_OPTION],
			this.input.config.toolPolicy !== undefined,
		);
		const agent = options[AGENT_OPTION];
		const context = options[CONTEXT_OPTION];
		if (context !== undefined && context !== null && !isContextTier(context))
			throw new Error("Choose a supported Copilot context tier.");
		if (agent !== undefined && agent !== null && typeof agent !== "string") {
			throw new Error("Choose a Copilot agent by name.");
		}
		await this.stateRefresh;
		this.configuring = true;
		try {
			if (
				changes.model !== undefined ||
				changes.thinkingOption !== undefined ||
				context !== undefined
			) {
				const current = await readConfig(
					session,
					this.models,
					this.contextTiers,
				);
				const model =
					changes.model === undefined
						? (current.model ?? this.defaultModel)
						: (changes.model ?? this.defaultModel);
				const effort =
					changes.thinkingOption ??
					(changes.thinkingOption === null
						? this.models.find(({ id }) => id === model)
								?.defaultThinkingOptionId
						: undefined);
				const tiers = this.contextTiers.get(model);
				const currentTier = current.providerOptions?.[CONTEXT_OPTION];
				if (isContextTier(context) && !tiers)
					throw new Error(
						"The selected Copilot model has no context tier selector.",
					);
				if (
					tiers &&
					context !== undefined &&
					(model !== current.model ||
						changes.thinkingOption !== undefined ||
						(context ?? tiers.preferred) !== currentTier)
				) {
					await this.switchContextTier(
						session,
						model,
						context ?? tiers.preferred,
						effort,
					);
				} else if (changes.model === undefined && effort) {
					await session.rpc.model.setReasoningEffort({
						reasoningEffort: effort,
					});
				} else if (
					changes.model !== undefined ||
					changes.thinkingOption !== undefined
				) {
					await session.setModel(model, {
						reasoningEffort: effort,
						contextTier:
							model === current.model && isContextTier(currentTier)
								? currentTier
								: undefined,
					});
				}
			}
			if (execution && approval) {
				const previous = await session.rpc.mode.get();
				await setExecution(session, execution);
				try {
					await setPermissions(session, approval);
				} catch (error) {
					await setExecution(
						session,
						previous === "interactive" ? "agent" : previous,
					);
					throw error;
				}
			} else if (execution) await setExecution(session, execution);
			else if (approval) await setPermissions(session, approval);
			if (agent !== undefined) await selectAgent(session, agent);
		} finally {
			try {
				await this.publishConfig();
			} finally {
				this.configuring = false;
			}
		}
	}

	private async switchContextTier(
		session: CopilotSession,
		modelId: string,
		contextTier: "default" | "long_context",
		reasoningEffort?: string,
	) {
		const result = await session.rpc.model.switchTo({
			modelId,
			contextTier,
			reasoningEffort,
		});
		if (result.deferred) return;
		if (result.status === undefined || result.status === "applied") {
			const current = await session.rpc.model.getCurrent();
			const qualifiedModel = `${current.providerId}/${current.modelId}`;
			const currentModel = this.models.some(({ id }) => id === qualifiedModel)
				? qualifiedModel
				: current.modelId;
			const effectiveTier =
				current.contextTier ?? this.contextTiers.get(modelId)?.preferred;
			if (currentModel === modelId && effectiveTier === contextTier) return;
		}
		throw new Error(
			result.message ?? "Copilot could not apply the context tier.",
		);
	}

	async rewind(token: unknown, scope: "conversation" | "both" | "files") {
		if (typeof token !== "string" || scope === "files")
			throw new Error("Unsupported Copilot rewind point or scope.");
		const session = this.requireSession();
		const available = await session.rpc.history.listRewindPoints();
		if (!available.points.some((point) => point.eventId === token)) {
			throw new Error(
				available.unavailableReason ??
					"Copilot can no longer rewind to this message.",
			);
		}
		if (scope === "both" && !available.fileChangeTrackingEnabled) {
			throw new Error("This Copilot session has no file-change snapshots.");
		}
		const result = await session.rpc.history.rewind({
			eventId: token,
			mode: scope === "both" ? "conversation-and-files" : "conversation",
		});
		if (
			result.outcome === "checkpoint-cleanup-failed" ||
			result.outcome === "snapshot-prune-failed"
		) {
			this.commandNotice(
				result.error ??
					"Copilot rewound the session but could not remove old snapshots.",
			);
			return;
		}
		if (result.outcome !== "success")
			throw new Error(
				result.error ?? `Copilot rewind failed: ${result.outcome}`,
			);
	}

	async canStopRuntime() {
		if (
			this.active ||
			this.stopping ||
			this.configuring ||
			this.permissions.size
		)
			return false;
		if ([...this.mcpSignIns.values()].some((expires) => expires > Date.now()))
			return false;
		const { rpc } = this.requireSession();
		const [{ tasks }, queue, schedules] = await Promise.all([
			rpc.tasks.list(),
			rpc.queue.pendingItems(),
			rpc.schedule.list(),
		]);
		return (
			!schedules.entries.length &&
			!queue.items.length &&
			!queue.steeringMessages.length &&
			!tasks.some((task) => task.status === "running" || task.status === "idle")
		);
	}

	stopSubagent(id: string) {
		return this.subagents.stop(this.requireSession(), id);
	}

	answer(id: string, response: ProviderPermissionResponse) {
		const pending = this.permissions.get(id);
		if (!pending) return;
		this.permissions.delete(id);
		pending.resolve(response);
		this.emit({
			type: "session.permission_resolved",
			sessionId: this.input.sessionId,
			permissionId: id,
		});
	}

	close(): Promise<void> {
		this.closing ??= Promise.resolve().then(async () => {
			this.unsubscribe?.();
			this.subagents.close();
			this.denyPendingPermissions();
			try {
				await this.session?.disconnect();
			} finally {
				await this.client?.stop();
			}
		});
		return this.closing;
	}

	private requireSession() {
		if (!this.session || this.closing)
			throw new Error("The Copilot session is closed.");
		return this.session;
	}

	private readonly askPermission: PermissionHandler = async (
		request,
		invocation,
	) => {
		const { mcpServers, toolPolicy } = this.input.config;
		if (
			!this.stopping &&
			!this.closing &&
			request.kind === "mcp" &&
			Object.hasOwn(mcpServers, request.serverName) &&
			toolPolicy?.preapproved.some(
				(grant) =>
					grant.kind === "mcp" &&
					grant.server === request.serverName &&
					grant.tool === request.toolName,
			)
		) {
			return { kind: "approve-once" };
		}
		const assessment = invocation.assistedApprovalAssessment;
		if (
			!this.stopping &&
			!this.closing &&
			!toolPolicy &&
			assessment?.status === "completed" &&
			assessment.recommendation === "approve" &&
			!(
				"managedApprovalRequired" in request && request.managedApprovalRequired
			) &&
			(await this.session?.rpc.permissions.getMode().catch(() => undefined))
				?.mode === "assisted" &&
			!this.stopping &&
			!this.closing
		) {
			return {
				kind: "attributed",
				result: { kind: "approve-once" },
				decisionContext: {
					source: "assisted_approval",
					surface: "sdk",
					outcome: "auto_approved",
					responseCapability: "interactive",
				},
			};
		}
		const extension =
			request.kind === "extension-launch" ||
			request.kind === "extension-env-access";
		const response = await this.requestPermission(
			{
				name: request.kind,
				kind: "tool",
				title:
					request.kind === "extension-launch"
						? `Launch Copilot extension ${request.extensionName}`
						: request.kind === "extension-env-access"
							? `Share environment variables with ${request.extensionName}`
							: `Copilot requests ${request.kind} permission`,
				...(request.kind === "extension-env-access"
					? { description: request.environmentVariables.join(", ") }
					: {}),
				input: { request: JSON.stringify(request, null, 2) },
			},
			extension && !request.toolCallId,
		);
		return response.behavior === "allow"
			? { kind: "approve-once" }
			: { kind: "reject", feedback: response.message };
	};

	private async askQuestion(
		question: string,
		options: Array<{ label: string; description: string }>,
		allowOther = false,
		id: string = randomUUID(),
	) {
		const header = "Copilot";
		const response = await this.requestPermission({
			name: "ask_user",
			kind: "question",
			title: question,
			input: {
				questions: [
					{
						id,
						header,
						question,
						options,
						multiSelect: false,
						allowOther,
						allowEmpty: false,
					},
				],
			},
		});
		const answers =
			response.behavior === "allow"
				? response.updatedInput?.answers
				: undefined;
		const answer =
			answers && typeof answers === "object" && !Array.isArray(answers)
				? answers[header]
				: undefined;
		if (
			typeof answer !== "string" ||
			(!allowOther && !options.some(({ label }) => label === answer))
		) {
			throw new Error("The Copilot question was dismissed.");
		}
		return answer;
	}

	private requestPermission(
		request: Omit<ProviderPermissionRequest, "id">,
		blocksSubmission = false,
	): Promise<ProviderPermissionResponse> {
		if (
			this.closing ||
			this.stopping ||
			!this.capabilities.includes("permission")
		) {
			return Promise.resolve({ behavior: "deny" });
		}
		const id = randomUUID();
		return new Promise((resolve) => {
			this.permissions.set(id, { resolve, blocksSubmission });
			this.emit({
				type: "session.permission",
				sessionId: this.input.sessionId,
				request: { id, ...request },
			});
			if (blocksSubmission && this.active) this.admitTurn(this.active);
		});
	}

	private denyPendingPermissions() {
		for (const id of this.permissions.keys())
			this.answer(id, { behavior: "deny" });
	}

	private async readCommands(
		session: CopilotSession,
	): Promise<RegisteredCommand[]> {
		if (!this.capabilities.includes("prompt.command")) return [];
		const { commands } = await session.rpc.commands.list({
			includeClientCommands: true,
		});
		return commands.flatMap((command) => {
			if (
				command.kind === "builtin" &&
				(PASEO_COMMANDS.has(command.name) ||
					HOSTED_COMMANDS.has(command.name) ||
					(this.input.config.toolPolicy &&
						[
							"add-dir",
							"autopilot",
							"plugin",
							"reset-allowed-tools",
							"skills",
							"mcp",
							"sandbox",
						].includes(command.name)))
			)
				return [];
			const rule =
				command.kind === "builtin"
					? COMMAND_RULES.get(command.name)
					: undefined;
			return [command.name, ...(command.aliases ?? [])].map((name) => ({
				name,
				canonicalName: command.name,
				schedulable: command.schedulable === true || command.kind === "skill",
				description: command.description,
				argumentHint:
					command.name === "after" || command.name === "every"
						? `[${command.input?.hint ?? "<time> <prompt>"}|list|cancel <id>]`
						: (rule?.hint ?? command.input?.hint),
				kind:
					command.kind === "skill" ? ("skill" as const) : ("command" as const),
			}));
		});
	}

	private publishCommands(registered: RegisteredCommand[]) {
		this.commands = new Map(
			registered.map((command) => [command.name, command]),
		);
		const commands = registered.map(
			({ canonicalName: _, schedulable: _schedulable, ...command }) => command,
		);
		this.emit({
			type: "session.commands",
			sessionId: this.input.sessionId,
			commands,
		});
	}

	private refreshCommands() {
		const refresh = ++this.commandRefresh;
		void this.readCommands(this.requireSession())
			.then((commands) => {
				if (!this.closing && refresh === this.commandRefresh)
					this.publishCommands(commands);
			})
			.catch(() => {});
	}

	private async invokeCommand(
		clientMessageId: string,
		input: Extract<Prompt["input"], { type: "command" }>,
	): Promise<CommandSubmission | undefined> {
		const name = this.commands.get(input.name)?.canonicalName;
		if (!name)
			throw new Error(`Copilot command /${input.name} is unavailable.`);
		const session = this.requireSession();
		const rule = COMMAND_RULES.get(name);
		const args = input.arguments.trim() || rule?.defaultArgs;
		if (name === "after" || name === "every") {
			if (!args || args === "list") {
				const { entries } = await session.rpc.schedule.list();
				this.commandNotice(
					entries
						.map(
							(entry) =>
								`#${entry.id} · ${entry.nextRunAt} · ${entry.displayPrompt ?? entry.prompt}`,
						)
						.join("\n") || "No Copilot prompts are scheduled.",
				);
				return;
			}
			const cancellation = /^cancel\s+#?(\d+)$/u.exec(args);
			if (cancellation) {
				const id = Number(cancellation[1]);
				const { entry } = await session.rpc.schedule.stop({ id });
				if (!entry) throw new Error(`No Copilot schedule #${id} was found.`);
				this.commandNotice(`Cancelled Copilot schedule #${id}.`);
				return;
			}
		}
		if (rule && !rule.validate(args ?? ""))
			throw new Error(
				rule.hint
					? `Usage: /${input.name} ${rule.hint}`
					: `Usage: /${input.name}`,
			);
		if (name === "mcp" && args?.startsWith("auth")) {
			await this.authenticateMcpServer(args.slice("auth".length).trim());
			return;
		}
		let result =
			name === "mcp" && args === "reload"
				? await session.rpc.customizations
						.reload()
						.then(({ errors, warnings }) => {
							if (errors.length) throw new Error(errors.join("\n"));
							this.refreshCommands();
							return {
								kind: "text" as const,
								text: [
									"Copilot session configuration reloaded.",
									...warnings,
								].join("\n"),
								runtimeSettingsChanged: true,
							};
						})
				: name === "compact"
					? await session.rpc.history
							.compact({
								trigger: "manual",
								customInstructions: input.arguments || undefined,
							})
							.then((result) => {
								if (!result.success)
									throw new Error("Copilot did not compact this session.");
								return {
									kind: "completed" as const,
									message: `Freed ${result.tokensRemoved.toLocaleString("en-US")} context tokens.`,
								};
							})
					: await session.rpc.commands.invoke({
							name,
							input: args,
						});
		while (result.kind === "select-subcommand") {
			if (!result.options.length)
				throw new Error("Copilot did not offer any command choices.");
			const answer = await this.askQuestion(
				result.title,
				result.options.map((option) => ({
					label: option.name,
					description: option.description,
				})),
			);
			result = await session.rpc.commands.invoke({
				name: result.command.replace(/^\//, ""),
				input: answer,
			});
		}
		switch (result.kind) {
			case "agent-prompt":
				if (result.notice) this.commandNotice(result.notice);
				return {
					message: {
						prompt: result.prompt,
						displayPrompt: result.displayPrompt,
						agentMode: result.mode,
						clientTurnId: clientMessageId,
					},
					objective: result.reservationToken ? result : undefined,
				};
			case "set-model":
				await this.configure({
					model: result.model,
					thinkingOption: result.reasoningEffort,
				});
				if (result.warning) this.commandNotice(result.warning);
				break;
			case "completed":
				if (name === "plan" && "mode" in result && result.mode === "plan")
					await setExecution(session, "plan");
				if (result.message) this.commandNotice(result.message);
				await this.publishConfig();
				break;
			case "text":
				this.commandNotice(result.text);
				if (result.runtimeSettingsChanged || name === "reset-allowed-tools")
					await this.publishConfig();
				break;
			case "add-timeline-entry":
				this.commandNotice(
					result.entry.url
						? `${result.entry.text}\n${result.entry.url}`
						: result.entry.text,
				);
				if (result.runtimeSettingsChanged) await this.publishConfig();
				break;
			case "set-plan-model":
				this.commandNotice(result.message);
				if (result.runtimeSettingsChanged) await this.publishConfig();
				break;
			case "show-dialog": {
				const { dialog } = result;
				if (
					dialog.modelToEnable ||
					dialog.scope ||
					dialog.target ||
					this.models.length === 0
				) {
					throw new Error(
						`The /${input.name} command targets a terminal-specific Copilot setting.`,
					);
				}
				const model = await this.askQuestion(
					"Choose a Copilot model",
					this.models.map((model) => ({
						label: model.id,
						description: model.label,
					})),
				);
				await this.configure({ model });
				break;
			}
		}
	}

	private async handleQueuedCommand(
		data: Extract<SessionEvent, { type: "command.queued" }>["data"],
	) {
		const session = this.requireSession();
		const match = /^\/(\S+)(?:\s+([\s\S]*))?$/u.exec(data.command);
		let handled = false;
		try {
			if (data.scheduled && match && this.commands.get(match[1])?.schedulable) {
				const submission = await this.invokeCommand(randomUUID(), {
					type: "command",
					name: match[1],
					arguments: match[2] ?? "",
				});
				if (submission) {
					await session.send(submission.message);
				}
				handled = true;
			}
		} catch (error) {
			this.commandNotice(
				`Scheduled Copilot command failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		await session.rpc.commands.respondToQueuedCommand({
			requestId: data.requestId,
			result: { handled },
		});
	}

	private commandNotice(message: string) {
		this.emit({
			type: "timeline.item",
			sessionId: this.input.sessionId,
			item: { type: "notification", id: randomUUID(), level: "info", message },
		});
	}

	private async authenticateMcpServer(serverName: string) {
		if (this.mcpSignIns.get(serverName) === Infinity)
			throw new Error(`Copilot is already starting sign-in for ${serverName}.`);
		this.mcpSignIns.set(serverName, Infinity);
		try {
			const { authorizationUrl } =
				await this.requireSession().rpc.mcp.oauth.login({
					serverName,
					clientName: "Paseo",
					callbackSuccessMessage: "You can return to Paseo.",
				});
			if (this.closing) return;
			if (!authorizationUrl) {
				this.commandNotice(`Copilot authenticated MCP server ${serverName}.`);
				return;
			}
			const url = new URL(authorizationUrl);
			if (
				!["https:", "http:"].includes(url.protocol) ||
				url.username ||
				url.password
			)
				throw new Error("Copilot returned an invalid MCP sign-in URL.");
			// Keep the runtime available while its loopback listener waits for the browser.
			this.mcpSignIns.set(serverName, Date.now() + 10 * 60_000);
			this.emit({
				type: "timeline.item",
				sessionId: this.input.sessionId,
				item: {
					type: "assistant_message",
					id: randomUUID(),
					text: `[Open MCP sign-in](<${url.href}>) in a browser on the Paseo daemon host. Return to this chat after signing in.`,
				},
			});
		} finally {
			if (this.mcpSignIns.get(serverName) === Infinity)
				this.mcpSignIns.delete(serverName);
		}
	}

	private async publishConfig() {
		const config = await readConfig(
			this.requireSession(),
			this.models,
			this.contextTiers,
			this.input.config.toolPolicy !== undefined,
		);
		this.emit({
			type: "session.config",
			sessionId: this.input.sessionId,
			config,
		});
	}

	private refreshConfig() {
		if (this.configuring || this.stateRefresh || this.closing) return;
		this.stateRefresh = this.publishConfig()
			.catch((error: unknown) => {
				if (!this.closing)
					this.commandNotice(
						`Could not refresh Copilot controls: ${String(error)}`,
					);
			})
			.finally(() => {
				this.stateRefresh = undefined;
			});
	}

	private startTurn(clientMessageId: string) {
		const turn: ActiveTurn = {
			id: randomUUID(),
			clientMessageId,
			admitted: false,
			submitted: false,
		};
		this.active = turn;
		this.turnUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
		this.emit({
			type: "session.turn",
			sessionId: this.input.sessionId,
			turnId: turn.id,
			state: "started",
		});
		return turn;
	}

	private admitTurn(turn: ActiveTurn) {
		if (turn.admitted) return;
		turn.admitted = true;
		this.emit({
			type: "session.prompt_result",
			sessionId: this.input.sessionId,
			clientMessageId: turn.clientMessageId,
			result: { type: "turn", turnId: turn.id },
		});
	}

	private finishTurn(state: TurnEnd, cause?: unknown) {
		if (!this.active) return;
		const { id } = this.active;
		this.active = undefined;
		this.denyPendingPermissions();
		this.emit({
			type: "session.turn",
			sessionId: this.input.sessionId,
			turnId: id,
			state,
			...(state === "completed"
				? { metrics: this.tokenMetrics(this.turnUsage) }
				: {}),
			...(cause === undefined
				? {}
				: {
						error: {
							message: cause instanceof Error ? cause.message : String(cause),
						},
					}),
		});
	}

	private publish(item: ProviderTimelineItem, event: SessionEvent) {
		const sessionId = this.subagents.route(event.agentId);
		if (!sessionId) return;
		this.emit({
			type: "timeline.item",
			sessionId,
			item,
			timestamp: event.timestamp,
		});
	}

	private refreshTodos(): Promise<void> {
		this.todoRefreshPending = true;
		this.todoRefresh ??= Promise.resolve().then(async () => {
			try {
				const session = this.session;
				if (!session) return;
				while (this.todoRefreshPending && !this.closing) {
					this.todoRefreshPending = false;
					try {
						const { rows } = await session.rpc.plan.readSqlTodos();
						const items = rows.flatMap<TodoList["items"][number]>((row) => {
							const text =
								row.title?.trim() || row.description?.trim() || row.id?.trim();
							if (!text) return [];
							const status =
								row.status === "done"
									? "completed"
									: row.status === "in_progress"
										? "in_progress"
										: "pending";
							return [
								{
									id: row.id,
									text: row.status === "blocked" ? `${text} (blocked)` : text,
									status,
									completed: status === "completed",
								},
							];
						});
						const snapshot = JSON.stringify(items);
						if (this.closing || snapshot === this.todoSnapshot) continue;
						this.todoSnapshot = snapshot;
						this.emit({
							type: "timeline.item",
							sessionId: this.input.sessionId,
							item: {
								type: "todo",
								id: `copilot-todos:${session.sessionId}`,
								items,
							},
						});
					} catch (error) {
						if (!this.closing)
							console.warn("Could not read Copilot tasks.", error);
					}
				}
			} finally {
				this.todoRefresh = undefined;
			}
		});
		return this.todoRefresh;
	}

	private handleEvent(event: SessionEvent, replay = false) {
		switch (event.type) {
			case "session.mcp_server_status_changed": {
				if (replay || this.closing) break;
				const { serverName, status } = event.data;
				const expires = this.mcpSignIns.get(serverName);
				if (
					expires === undefined ||
					expires === Infinity ||
					status === "pending" ||
					// Copilot may report needs-auth while reconnecting after the callback.
					status === "needs-auth"
				)
					break;
				this.mcpSignIns.delete(serverName);
				if (expires > Date.now()) {
					this.commandNotice(
						status === "connected"
							? `Copilot authenticated MCP server ${serverName}.`
							: `MCP server ${serverName} reported ${status}. Check /mcp show ${serverName}.`,
					);
				}
				break;
			}
			case "session.todos_changed":
				if (!replay && !this.closing) void this.refreshTodos();
				break;
			case "command.queued":
				if (!replay && !event.agentId)
					void this.handleQueuedCommand(event.data).catch((error: unknown) => {
						if (!this.closing)
							this.commandNotice(
								`Could not acknowledge Copilot's queued command: ${String(error)}`,
							);
					});
				break;
			case "user.message": {
				const { clientTurnId, delivery, content, messageId, source } =
					event.data;
				if (
					!replay &&
					!event.agentId &&
					delivery !== "steering" &&
					clientTurnId
				) {
					if (this.active && this.active.clientMessageId !== clientTurnId)
						this.finishTurn("completed");
					if (!this.active) this.startTurn(clientTurnId).submitted = true;
				}
				if (
					!replay &&
					!event.agentId &&
					!this.active &&
					delivery !== "steering" &&
					source?.startsWith("schedule-")
				)
					this.startTurn(messageId ?? event.id).submitted = true;
				this.publish(
					{
						type: "user_message",
						id: messageId ?? event.id,
						text: content,
						clientMessageId: clientTurnId,
						revertToken:
							!event.agentId && delivery !== "steering" ? event.id : undefined,
					},
					event,
				);
				break;
			}
			case "assistant.message_delta": {
				const { messageId, deltaContent } = event.data;
				const text = (this.texts.get(messageId) ?? "") + deltaContent;
				this.texts.set(messageId, text);
				this.publish(
					{ type: "assistant_message", id: messageId, messageId, text },
					event,
				);
				break;
			}
			case "assistant.message": {
				const { messageId, content } = event.data;
				this.texts.delete(messageId);
				if (content)
					this.publish(
						{
							type: "assistant_message",
							id: messageId,
							messageId,
							text: content,
						},
						event,
					);
				break;
			}
			case "session.task_complete": {
				const { outcome, success, summary } = event.data;
				if (
					summary?.trim() &&
					(outcome === undefined
						? success === true
						: outcome === "completed") &&
					success !== false
				) {
					this.publish(
						{ type: "assistant_message", id: event.id, text: summary },
						event,
					);
				}
				break;
			}
			case "assistant.reasoning_delta": {
				const { reasoningId, deltaContent } = event.data;
				const text = (this.texts.get(reasoningId) ?? "") + deltaContent;
				this.texts.set(reasoningId, text);
				this.publish({ type: "reasoning", id: reasoningId, text }, event);
				break;
			}
			case "assistant.reasoning": {
				const { reasoningId, content } = event.data;
				this.texts.delete(reasoningId);
				if (content)
					this.publish(
						{ type: "reasoning", id: reasoningId, text: content },
						event,
					);
				break;
			}
			case "tool.execution_start": {
				const { toolCallId, toolName } = event.data;
				const row: ToolRow = {
					type: "tool_call",
					id: toolCallId,
					callId: toolCallId,
					name: toolName,
					status: "running",
					error: null,
					detail: startToolDetail(event.data),
				};
				this.tools.set(toolCallId, row);
				this.publish(row, event);
				break;
			}
			case "tool.shell_output": {
				const { toolCallId, text } = event.data;
				const row = this.tools.get(toolCallId);
				if (row?.detail.type !== "shell") break;
				const next = {
					...row,
					detail: { ...row.detail, output: (row.detail.output ?? "") + text },
				};
				this.tools.set(toolCallId, next);
				this.publish(next, event);
				break;
			}
			case "tool.execution_progress": {
				const { toolCallId, progressMessage } = event.data;
				const row = this.tools.get(toolCallId);
				if (row?.detail.type !== "unknown") break;
				const next = {
					...row,
					detail: { ...row.detail, output: progressMessage },
				};
				this.tools.set(toolCallId, next);
				this.publish(next, event);
				break;
			}
			case "tool.execution_complete": {
				const { toolCallId, success, error } = event.data;
				const row = this.tools.get(toolCallId);
				this.tools.delete(toolCallId);
				if (!row) break;
				const details = finishToolDetails(row.detail, event.data);
				for (const [index, detail] of details.entries()) {
					const id = index === 0 ? toolCallId : `${toolCallId}:file:${index}`;
					this.publish(
						{
							...row,
							id,
							callId: id,
							detail,
							...(success
								? { status: "completed", error: null }
								: { status: "failed", error: error?.message ?? "Tool failed" }),
						},
						event,
					);
				}
				break;
			}
			case "subagent.started":
			case "subagent.completed":
			case "subagent.failed":
				if (this.capabilities.includes("session.subsession")) {
					this.subagents.handle(event);
					if (!replay && event.type === "subagent.started" && !event.agentId) {
						void this.subagents
							.bindTasks(this.requireSession())
							.catch(() => {});
					}
				}
				break;
			case "assistant.usage": {
				if (replay) break;
				const {
					inputTokens = 0,
					cacheReadTokens = 0,
					outputTokens = 0,
				} = event.data;
				for (const usage of [this.usage, this.turnUsage]) {
					usage.inputTokens += inputTokens;
					usage.cachedInputTokens += cacheReadTokens;
					usage.outputTokens += outputTokens;
				}
				this.publishUsage();
				break;
			}
			case "session.usage_info":
				if (event.agentId) break;
				this.context = {
					contextWindowUsedTokens: event.data.currentTokens,
					contextWindowMaxTokens: event.data.tokenLimit,
				};
				this.publishUsage();
				break;
			case "session.model_change":
			case "session.mode_changed":
			case "session.permissions_changed":
			case "subagent.selected":
			case "subagent.deselected":
				if (!replay && !event.agentId) this.refreshConfig();
				break;
			case "commands.changed":
				if (!replay && this.capabilities.includes("prompt.command"))
					this.refreshCommands();
				break;
			case "session.compaction_start":
				this.publish(
					{
						type: "compaction",
						id: event.data.compactionAttemptId ?? event.id,
						status: "loading",
						preTokens: event.data.currentTokens,
					},
					event,
				);
				break;
			case "session.compaction_complete":
				this.publish(
					{
						type: "compaction",
						id: event.data.compactionAttemptId ?? event.id,
						status: "completed",
						trigger: event.data.trigger === "manual" ? "manual" : undefined,
					},
					event,
				);
				break;
			case "session.idle":
			case "assistant.idle":
				// Fleet and objectives include associated background work.
				if (
					(event.type === "session.idle") !==
					Boolean(this.active?.waitForSessionIdle)
				)
					break;
				if (!replay && !event.agentId)
					this.finishTurn(
						this.stopping || event.data.aborted ? "canceled" : "completed",
					);
				break;
			case "session.error":
				if (!replay && !event.agentId && this.active)
					this.finishTurn(
						this.stopping ? "canceled" : "failed",
						event.data.message,
					);
				else
					this.publish(
						{ type: "error", id: event.id, message: event.data.message },
						event,
					);
				break;
		}
	}

	private tokenMetrics(usage: typeof this.usage) {
		return [
			{
				label: "Input tokens",
				value: usage.inputTokens.toLocaleString("en-US"),
			},
			{
				label: "Output tokens",
				value: usage.outputTokens.toLocaleString("en-US"),
			},
			{
				label: "Cached input tokens",
				value: usage.cachedInputTokens.toLocaleString("en-US"),
			},
		];
	}

	private publishUsage() {
		this.emit({
			type: "session.usage",
			sessionId: this.input.sessionId,
			turnId: this.active?.id,
			usage: { ...this.context, ...this.turnUsage },
		});
		if (this.capabilities.includes("session.metrics")) {
			this.emit({
				type: "session.metrics",
				sessionId: this.input.sessionId,
				metrics: this.tokenMetrics(this.usage),
			});
		}
	}
}

function toMessageOptions(prompt: Prompt): MessageOptions {
	if (prompt.input.type !== "message")
		throw new Error("Expected a Copilot message.");
	const schema = prompt.outputSchema;
	if (
		schema !== undefined &&
		(prompt.delivery === "steer" ||
			!schema ||
			typeof schema !== "object" ||
			Array.isArray(schema))
	) {
		throw new Error("Copilot requires a JSON Schema object on a new turn.");
	}
	const texts: string[] = [];
	const attachments: NonNullable<MessageOptions["attachments"]> = [];
	for (const part of prompt.input.content) {
		switch (part.type) {
			case "text":
				texts.push(part.text);
				break;
			case "image":
				attachments.push({
					type: "blob",
					data: part.data,
					mimeType: part.mimeType,
				});
				break;
			case "uploaded_file":
				attachments.push({
					type: "file",
					path: part.path,
					displayName: part.fileName,
				});
				break;
			default:
				texts.push(JSON.stringify(part));
		}
	}
	return {
		prompt: texts.join("\n\n"),
		attachments,
		clientTurnId: prompt.clientMessageId,
		mode: prompt.delivery === "steer" ? "immediate" : "enqueue",
		responseSchema: schema,
	};
}
