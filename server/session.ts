import { randomUUID } from "node:crypto";
import type {
	ProviderEvent,
	ProviderInput,
	ProviderLaunch,
	ProviderPermissionResponse,
	ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";
import type {
	CopilotClient,
	CopilotSession,
	CreateSessionOptions,
	MessageOptions,
	PermissionRequestResult,
	SessionEvent,
} from "@microsoft/copilot-sdk";
import { connectSdk } from "./sdk.js";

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
		(decision: PermissionRequestResult) => void
	>();
	private readonly texts = new Map<string, string>();
	private readonly tools = new Map<string, ToolRow>();

	constructor(
		private readonly input: OpenSession,
		private readonly capabilities: readonly string[],
		private readonly emit: (event: ProviderEvent) => void,
		private readonly makeClient = connectSdk,
	) {}

	async open(launch: ProviderLaunch) {
		const { config, sessionId, requestId, persistence, history } = this.input;
		const { client, sdkPath } = await this.makeClient(
			launch,
			{ ...launch.env, ...config.env },
			config.cwd,
		);
		if (this.closing) {
			await client.stop();
			throw new Error("The Copilot session closed during startup.");
		}
		this.client = client;
		const options: CreateSessionOptions = {
			workingDirectory: config.cwd,
			extensions: { sdkPath },
			model: config.model,
			systemMessage: config.systemPrompt
				? { mode: "append", content: config.systemPrompt }
				: undefined,
			mcp: { servers: { ...config.mcpServers } },
			permissions: {
				onRequest: (request) => this.askPermission(request.kind, request),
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

		const replay =
			history === "replay" && persistence ? await session.getEvents() : [];
		this.emit({
			type: "session.opened",
			sessionId,
			requestId,
			cwd: config.cwd,
			capabilities: this.capabilities,
			restoration: "core",
			...(this.capabilities.includes("session.persistence") && config.persist
				? { persistence: { version: 1, data: session.sessionId } }
				: {}),
		});
		this.emit({
			type: "session.config",
			sessionId,
			config: {
				model: config.model ?? "auto",
				mode: "agent",
				models: [],
				modes: [{ id: "agent", label: "Agent" }],
				thinkingOptions: [],
			},
		});
		for (const event of replay) this.handleEvent(event, true);
		this.texts.clear();
		this.tools.clear();
		this.unsubscribe = session.on((event) => this.handleEvent(event));
		this.emit({ type: "session.ready", sessionId, requestId });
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
		const message = toMessageOptions(prompt);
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
			await session.abort();
			if (this.active === turn) this.finishTurn("canceled");
		} finally {
			this.denyPendingPermissions();
			this.stopping = false;
		}
	}

	answer(id: string, response: ProviderPermissionResponse) {
		this.resolvePermission(
			id,
			response.behavior === "allow"
				? { kind: "approve-once" }
				: { kind: "reject", feedback: response.message },
		);
	}

	close(): Promise<void> {
		this.closing ??= Promise.resolve().then(async () => {
			this.unsubscribe?.();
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

	private askPermission(
		name: string,
		request: unknown,
	): Promise<PermissionRequestResult> {
		if (
			this.closing ||
			this.stopping ||
			!this.capabilities.includes("permission")
		) {
			return Promise.resolve({ kind: "reject" });
		}
		const id = randomUUID();
		return new Promise((resolve) => {
			this.permissions.set(id, resolve);
			this.emit({
				type: "session.permission",
				sessionId: this.input.sessionId,
				request: {
					id,
					name,
					kind: "tool",
					title: `Copilot requests ${name} permission`,
					input: { request: JSON.stringify(request, null, 2) },
				},
			});
		});
	}

	private resolvePermission(id: string, result: PermissionRequestResult) {
		const resolve = this.permissions.get(id);
		if (!resolve) return;
		this.permissions.delete(id);
		resolve(result);
		this.emit({
			type: "session.permission_resolved",
			sessionId: this.input.sessionId,
			permissionId: id,
		});
	}

	private denyPendingPermissions() {
		for (const id of this.permissions.keys())
			this.resolvePermission(id, { kind: "reject" });
	}

	private startTurn(clientMessageId: string) {
		const turn = { id: randomUUID(), clientMessageId };
		this.active = turn;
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
		this.texts.clear();
		this.tools.clear();
		this.emit({
			type: "session.turn",
			sessionId: this.input.sessionId,
			turnId: id,
			state,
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
		this.emit({
			type: "timeline.item",
			sessionId: this.input.sessionId,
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
				const row: ToolRow = {
					type: "tool_call",
					id: toolCallId,
					callId: toolCallId,
					name: toolName,
					status: "running",
					error: null,
					detail: { type: "unknown", input: args ?? null, output: null },
				};
				this.tools.set(toolCallId, row);
				this.publish(row, event);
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
						detail: {
							type: "unknown",
							input: row.detail.type === "unknown" ? row.detail.input : null,
							output: result?.content ?? null,
						},
						...(success
							? { status: "completed", error: null }
							: { status: "failed", error: error?.message ?? "Tool failed" }),
					},
					event,
				);
				break;
			}
			case "session.idle":
				if (!replay) this.finishTurn(this.stopping ? "canceled" : "completed");
				break;
			case "session.error":
				if (!replay && this.active)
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
}

function toMessageOptions(prompt: Prompt): MessageOptions {
	if (prompt.input.type !== "message")
		throw new Error("Copilot SDK does not expose Paseo slash commands.");
	if (prompt.delivery === "steer" && prompt.outputSchema) {
		throw new Error(
			"Copilot SDK cannot apply a new response schema while steering.",
		);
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
		responseSchema: prompt.outputSchema as MessageOptions["responseSchema"],
	};
}
