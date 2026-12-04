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
	PermissionRequest,
	PermissionRequestResult,
	SessionEvent,
} from "@microsoft/copilot-sdk";
import { CopilotSubagents } from "./subagents.js";
import { connectSdk } from "./sdk.js";
import { cloudRepository, cloudSessionId } from "./sessions.js";
import {
	AGENT_OPTION,
	CLOUD_MODE,
	configuredEndpoint,
	DEFAULT_MODE,
	DEFAULT_MODEL,
	listModels,
	readConfig,
	selectAgent,
	setMode,
} from "./options.js";

export type OpenSession = Extract<ProviderInput, { type: "session.open" }>;
type Prompt = Extract<ProviderInput, { type: "session.prompt" }>["prompt"];
type ToolRow = Extract<ProviderTimelineItem, { type: "tool_call" }>;
type TurnEnd = "completed" | "canceled" | "failed";

export class CopilotSessionBridge {
	private client?: CopilotClient;
	private session?: CopilotSession;
	private unsubscribe?: () => void;
	private closing?: Promise<void>;
	private active?: { id: string; clientMessageId: string };
	private stopping = false;
	private readonly permissions = new Map<
		string,
		(response: ProviderPermissionResponse) => void
	>();
	readonly subagents: CopilotSubagents;
	private cloudId: string | undefined;
	private defaultModel = DEFAULT_MODEL;
	private models: ProviderCatalog["models"] = [];
	private commands = new Set<string>();
	private configuring = false;
	private stateRefresh?: Promise<void>;
	private context: ProviderUsage = {};
	private usage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
	private turnUsage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
	private readonly texts = new Map<string, string>();
	private readonly tools = new Map<string, ToolRow>();

	constructor(
		private readonly input: OpenSession,
		private readonly capabilities: readonly string[],
		private readonly emit: (event: ProviderEvent) => void,
		private readonly makeClient = connectSdk,
	) {
		this.cloudId = cloudSessionId(input.persistence);
		this.subagents = new CopilotSubagents(
			input.sessionId,
			input.config.cwd,
			emit,
		);
	}

	async open(launch: ProviderLaunch) {
		const { config, sessionId, requestId, persistence, history } = this.input;
		if (this.cloudId || (!persistence && config.mode === CLOUD_MODE)) {
			await this.openCloud(launch, this.cloudId);
			return;
		}
		const env = { ...launch.env, ...config.env };
		const endpoint = configuredEndpoint(env);
		this.defaultModel = endpoint?.id ?? DEFAULT_MODEL;
		this.assertModeAllowed(config.mode);
		const { client, sdkPath } = await this.makeClient(
			launch,
			env,
			config.cwd,
			config.wrap,
		);
		if (this.closing) {
			await client.stop();
			throw new Error("The Copilot session closed during startup.");
		}
		this.client = client;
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
			extensions: { sdkPath },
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
				mode: config.toolPolicy ? "manual" : undefined,
				onRequest: (request) => this.askPermission(request),
			},
		};
		const nativeSessionId = persistence?.data;
		if (
			persistence &&
			(persistence.version !== 1 || typeof nativeSessionId !== "string")
		) {
			throw new Error("Unrecognized Copilot SDK session metadata.");
		}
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
		if (config.mode || !persistence || config.toolPolicy)
			await setMode(session, config.mode ?? DEFAULT_MODE);
		const agentOption =
			config.providerOptions?.[AGENT_OPTION] ?? config.settings[AGENT_OPTION];
		if (typeof agentOption === "string")
			await selectAgent(session, agentOption);

		const state = await readConfig(session, this.models);
		if (config.toolPolicy)
			state.modes = state.modes.filter(({ id }) => id !== "allow-all");
		const rewind = this.capabilities.includes("session.revert.both")
			? await session.rpc.history.listRewindPoints()
			: undefined;
		const commands = await this.readCommands(session);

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
		if (this.capabilities.includes("prompt.command")) {
			this.emit({ type: "session.commands", sessionId, commands });
		}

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
		this.emit({ type: "session.ready", sessionId, requestId });
	}

	private async openCloud(launch: ProviderLaunch, id?: string) {
		const { config, sessionId, requestId, persistence, history } = this.input;
		if (id && persistence?.version !== 1)
			throw new Error("Unrecognized Copilot cloud session metadata.");
		if (
			config.wrap ||
			config.toolPolicy ||
			configuredEndpoint({ ...launch.env, ...config.env })
		) {
			throw new Error(
				"A Copilot cloud session cannot use local launch wrappers, tool policy, or inference settings.",
			);
		}
		const repository = id
			? undefined
			: await cloudRepository(launch, config.cwd);
		if (!id && !config.persist)
			throw new Error("A new Copilot cloud session requires persistence.");
		const { client } = await this.makeClient(
			launch,
			{ ...launch.env, ...config.env },
			config.cwd,
		);
		if (this.closing) {
			await client.stop();
			throw new Error("The Copilot session closed during startup.");
		}
		this.client = client;
		await client.start();
		const buffered: SessionEvent[] = [];
		let ready = false;
		const common: CreateSessionOptions = {
			events: {
				streaming: true,
				onEvent: (event) => {
					if (this.closing) return;
					if (ready) this.handleEvent(event);
					else buffered.push(event);
				},
			},
			interaction: {
				onElicitationRequest: (request) =>
					handleElicitation(request, (prompt) =>
						this.requestPermission(prompt),
					),
			},
			permissions: { onRequest: (request) => this.askPermission(request) },
		};
		const saved = persistence?.data;
		const createdThroughPlugin =
			typeof saved === "object" &&
			saved !== null &&
			!Array.isArray(saved) &&
			saved.createdThroughPlugin === true;
		const connected =
			id && !createdThroughPlugin
				? await client.rpc.sessions.connect({ sessionId: id })
				: undefined;
		const session = id
			? await client.resumeSession(connected?.sessionId ?? id, common)
			: await client.createSession({ ...common, cloud: { repository } });
		this.cloudId = id ?? session.sessionId;
		if (this.closing) {
			await session.disconnect();
			throw new Error("The Copilot session closed during startup.");
		}
		this.session = session;
		const capabilities = this.capabilities.filter(
			(capability) =>
				capability === "prompt.message" ||
				capability === "session.persistence" ||
				capability === "permission",
		);
		this.emit({
			type: "session.opened",
			sessionId,
			requestId,
			cwd: config.cwd,
			capabilities,
			restoration: "core",
			persistence: persistence ?? {
				version: 1,
				data: { cloudSessionId: session.sessionId, createdThroughPlugin: true },
			},
			title: connected?.metadata.name ?? connected?.metadata.summary,
		});
		this.emit({
			type: "session.config",
			sessionId,
			config: {
				models: [],
				modes: [{ id: CLOUD_MODE, label: "Cloud" }],
				mode: CLOUD_MODE,
				thinkingOptions: [],
			},
		});
		const replayed = new Set<string>();
		if (history === "replay") {
			for (const event of await session.getEvents()) {
				replayed.add(event.id);
				this.handleEvent(event, true);
			}
		}
		this.emit({ type: "session.ready", sessionId, requestId });
		for (const event of buffered)
			if (!replayed.has(event.id)) this.handleEvent(event);
		buffered.length = 0;
		ready = true;
	}

	async prompt(prompt: Prompt) {
		const session = this.requireSession();
		const steering = prompt.delivery === "steer";
		const original = this.active;
		if (steering && (!original || this.stopping)) {
			throw new Error("No running Copilot turn can accept this steer.");
		}
		if (!steering && (original || this.stopping)) {
			throw new Error("The previous Copilot turn has not settled.");
		}
		const message =
			prompt.input.type === "command"
				? await this.invokeCommand(prompt.clientMessageId, prompt.input)
				: toMessageOptions(prompt);
		if (!message) return;
		const turn = original ?? this.startTurn(prompt.clientMessageId);
		try {
			await session.send(message);
		} catch (error) {
			if (!steering && this.active === turn) this.finishTurn("failed", error);
			throw error;
		}
		if (steering && prompt.clearPendingPermissions)
			this.denyPendingPermissions();
		// Copilot owns the message after send resolves. Even if it promotes a late steer
		// to its queue, report admission against the original turn to prevent a duplicate send.
		this.emit({
			type: "session.prompt_result",
			sessionId: this.input.sessionId,
			clientMessageId: prompt.clientMessageId,
			result: { type: steering ? "steer" : "turn", turnId: turn.id },
		});
	}

	async interrupt() {
		const session = this.requireSession();
		const turn = this.active;
		if (!turn) return;
		this.stopping = true;
		try {
			try {
				if (!this.cloudId) await session.rpc.queue.clear();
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
		this.assertModeAllowed(changes.mode);
		const options = changes.providerOptions ?? changes.settings ?? {};
		if (Object.keys(options).some((key) => key !== AGENT_OPTION))
			throw new Error("Unrecognized Copilot option.");
		const agent = options[AGENT_OPTION];
		if (agent !== undefined && agent !== null && typeof agent !== "string") {
			throw new Error("Choose a Copilot agent by name.");
		}
		await this.stateRefresh;
		this.configuring = true;
		try {
			if (changes.model !== undefined || changes.thinkingOption !== undefined) {
				const current = await readConfig(session, this.models);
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
				if (changes.model === undefined && effort) {
					await session.rpc.model.setReasoningEffort({
						reasoningEffort: effort,
					});
				} else {
					await session.setModel(
						model,
						effort ? { reasoningEffort: effort } : undefined,
					);
				}
			}
			if (changes.mode !== undefined)
				await setMode(session, changes.mode ?? DEFAULT_MODE);
			if (agent !== undefined) await selectAgent(session, agent);
		} finally {
			try {
				await this.publishConfig();
			} finally {
				this.configuring = false;
			}
		}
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
		const { rpc } = this.requireSession();
		const [{ tasks }, queue] = await Promise.all([
			rpc.tasks.list(),
			rpc.queue.pendingItems(),
		]);
		return (
			!queue.items.length &&
			!queue.steeringMessages.length &&
			!tasks.some((task) => task.status === "running" || task.status === "idle")
		);
	}

	stopSubagent(id: string) {
		return this.subagents.stop(this.requireSession(), id);
	}

	answer(id: string, response: ProviderPermissionResponse) {
		const resolve = this.permissions.get(id);
		if (!resolve) return;
		this.permissions.delete(id);
		resolve(response);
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

	private assertModeAllowed(mode: string | null | undefined) {
		if (this.input.config.toolPolicy && mode === "allow-all") {
			throw new Error("Allow All cannot run with an exact MCP tool policy.");
		}
	}

	private async askPermission(
		request: PermissionRequest,
	): Promise<PermissionRequestResult> {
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
		const response = await this.requestPermission({
			name: request.kind,
			kind: "tool",
			title: `Copilot requests ${request.kind} permission`,
			input: { request: JSON.stringify(request, null, 2) },
		});
		return response.behavior === "allow"
			? { kind: "approve-once" }
			: { kind: "reject", feedback: response.message };
	}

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
			this.permissions.set(id, resolve);
			this.emit({
				type: "session.permission",
				sessionId: this.input.sessionId,
				request: { id, ...request },
			});
		});
	}

	private denyPendingPermissions() {
		for (const id of this.permissions.keys())
			this.answer(id, { behavior: "deny" });
	}

	private async readCommands(
		session: CopilotSession,
	): Promise<ProviderCommand[]> {
		if (!this.capabilities.includes("prompt.command")) return [];
		const { commands } = await session.rpc.commands.list();
		const supported = commands.filter(
			(command) =>
				command.kind === "skill" ||
				["compact", "plan", "agent", "model"].includes(command.name),
		);
		this.commands = new Set(supported.map(({ name }) => name));
		return supported.map((command) => ({
			name: command.name,
			description: command.description,
			argumentHint: command.input?.hint,
			kind: command.kind === "skill" ? "skill" : "command",
		}));
	}

	private async invokeCommand(
		clientMessageId: string,
		input: Extract<Prompt["input"], { type: "command" }>,
	): Promise<MessageOptions | undefined> {
		if (!this.commands.has(input.name))
			throw new Error(`Copilot command /${input.name} is unavailable.`);
		const session = this.requireSession();
		let result =
			input.name === "compact"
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
						name: input.name,
						input: input.arguments || undefined,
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
				if (result.reservationToken)
					throw new Error(
						"This Copilot command requires its native terminal interface.",
					);
				return {
					prompt: result.prompt,
					displayPrompt: result.displayPrompt,
					agentMode: result.mode,
					clientTurnId: clientMessageId,
				};
			case "set-model":
				await this.configure({
					model: result.model,
					thinkingOption: result.reasoningEffort,
				});
				if (result.warning) this.commandNotice(result.warning);
				break;
			case "completed":
				if (result.message) this.commandNotice(result.message);
				await this.publishConfig();
				break;
			case "text":
				this.commandNotice(result.text);
				if (result.runtimeSettingsChanged) await this.publishConfig();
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
		this.emit({
			type: "session.prompt_result",
			sessionId: this.input.sessionId,
			clientMessageId,
			result: { type: "completed" },
		});
	}

	private commandNotice(message: string) {
		this.emit({
			type: "timeline.item",
			sessionId: this.input.sessionId,
			item: { type: "notification", id: randomUUID(), level: "info", message },
		});
	}

	private async publishConfig() {
		const config = await readConfig(this.requireSession(), this.models);
		if (this.input.config.toolPolicy)
			config.modes = config.modes.filter(({ id }) => id !== "allow-all");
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
		const turn = { id: randomUUID(), clientMessageId };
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

	private handleEvent(event: SessionEvent, replay = false) {
		switch (event.type) {
			case "user.message": {
				const { clientTurnId, delivery, content, messageId } = event.data;
				if (
					!replay &&
					!event.agentId &&
					delivery !== "steering" &&
					clientTurnId
				) {
					if (this.active && this.active.clientMessageId !== clientTurnId)
						this.finishTurn("completed");
					if (!this.active) this.startTurn(clientTurnId);
				}
				this.publish(
					{
						type: "user_message",
						id: messageId ?? event.id,
						text: content,
						clientMessageId: clientTurnId,
						revertToken:
							!this.cloudId && !event.agentId && delivery !== "steering"
								? event.id
								: undefined,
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
				const { toolCallId, toolName, arguments: args } = event.data;
				const command =
					args && typeof args === "object" && !Array.isArray(args)
						? args.command
						: undefined;
				const shell =
					typeof command === "string" &&
					["bash", "powershell", "shell"].includes(toolName);
				const row: ToolRow = {
					type: "tool_call",
					id: toolCallId,
					callId: toolCallId,
					name: toolName,
					status: "running",
					error: null,
					detail: shell
						? { type: "shell", command }
						: { type: "unknown", input: args ?? null, output: null },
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
				const { toolCallId, success, result, error } = event.data;
				const row = this.tools.get(toolCallId);
				this.tools.delete(toolCallId);
				if (!row) break;
				this.publish(
					{
						...row,
						detail:
							row.detail.type === "shell"
								? {
										...row.detail,
										output:
											row.detail.output ??
											result?.detailedContent ??
											result?.content,
									}
								: {
										type: "unknown",
										input:
											row.detail.type === "unknown" ? row.detail.input : null,
										output: result?.detailedContent ?? result?.content ?? null,
									},
						...(success
							? { status: "completed", error: null }
							: { status: "failed", error: error?.message ?? "Tool failed" }),
					},
					event,
				);
				break;
			}
			case "subagent.started":
			case "subagent.completed":
			case "subagent.failed":
				if (!this.cloudId && this.capabilities.includes("session.subsession")) {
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
			case "session.info":
				if (
					event.data.infoType === "remote" &&
					event.data.url?.startsWith("https://")
				) {
					this.publish(
						{
							type: "notification",
							id: event.id,
							level: "info",
							message: `Open in GitHub Copilot: ${event.data.url}`,
						},
						event,
					);
				}
				break;
			case "session.model_change":
			case "session.mode_changed":
			case "session.permissions_changed":
			case "subagent.selected":
			case "subagent.deselected":
				if (!this.cloudId && !replay && !event.agentId) this.refreshConfig();
				break;
			case "commands.changed":
				if (
					!this.cloudId &&
					!replay &&
					this.capabilities.includes("prompt.command")
				) {
					void this.readCommands(this.requireSession())
						.then((commands) => {
							if (!this.closing)
								this.emit({
									type: "session.commands",
									sessionId: this.input.sessionId,
									commands,
								});
						})
						.catch(() => {});
				}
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
				if (this.cloudId && !replay && !event.agentId)
					this.finishTurn(
						this.stopping || event.data.aborted ? "canceled" : "completed",
					);
				break;
			case "assistant.idle":
				if (!this.cloudId && !replay && !event.agentId)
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
		if (!this.cloudId && this.capabilities.includes("session.metrics")) {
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
