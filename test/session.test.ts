import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type {
	ProviderEvent,
	ProviderInput,
} from "@getpaseo/plugin/server/provider";
import type {
	CopilotClient,
	CopilotSession,
	CreateSessionOptions,
	MessageOptions,
	SessionEvent,
} from "@microsoft/copilot-sdk";
import { CopilotSessionBridge } from "../server/session.js";

type Prompt = Extract<ProviderInput, { type: "session.prompt" }>["prompt"];
const launch = { command: "unused", args: [], env: {} };

async function setup({
	nativeSessionId,
	enableExtensions = false,
	readCommands = async () => ({ commands: [] }),
	invokeCommand = async () => ({ kind: "completed" }),
	submit = async () => "message-id",
	clearQueue = async () => {},
	contextTier,
	finalizeObjective = async () => ({ success: true }),
	listSchedules = async () => ({ entries: [] }),
}: {
	nativeSessionId?: string;
	enableExtensions?: boolean;
	readCommands?: () => Promise<
		Awaited<ReturnType<CopilotSession["rpc"]["commands"]["list"]>>
	>;
	invokeCommand?: CopilotSession["rpc"]["commands"]["invoke"];
	submit?: () => Promise<string>;
	clearQueue?: () => Promise<void>;
	contextTier?: "default" | "long_context";
	finalizeObjective?: (input: {
		effect: unknown;
		outcome: "applied" | "cancelled";
	}) => Promise<{ success: boolean }>;
	listSchedules?: CopilotSession["rpc"]["schedule"]["list"];
} = {}) {
	const events: ProviderEvent[] = [];
	const sent: MessageOptions[] = [];
	const opened: CreateSessionOptions[] = [];
	let receive = (_event: SessionEvent) => {};
	let activeTier = "default";
	const nativeSession = {
		internalRpc: { commands: { finalizeInvocationEffect: finalizeObjective } },
		rpc: {
			commands: { list: readCommands, invoke: invokeCommand },
			queue: {
				clear: clearQueue,
				pendingItems: async () => ({ items: [], steeringMessages: [] }),
			},
			schedule: { list: listSchedules },
			tasks: { list: async () => ({ tasks: [] }) },
			model: {
				getCurrent: async () => ({
					modelId: contextTier ? "test-model" : "auto",
					contextTier: activeTier,
				}),
				list: async () => ({}),
				getSelectionPolicy: async () => ({
					models: [
						{
							modelId: "test-model",
							contextTiers: [
								{ value: "default", name: "272K" },
								{ value: "long_context", name: "1.1M" },
							],
						},
					],
				}),
				switchTo: async (request: { contextTier: string }) => {
					activeTier = request.contextTier;
					return { status: "applied", modelState: { contextTier: activeTier } };
				},
			},
			mode: { get: async () => "interactive" },
			permissions: {
				getMode: async () => ({ mode: "manual" }),
				getCapabilities: async () => ({ bypassPermissions: true }),
			},
			agent: {
				list: async () => ({ agents: [] }),
				getCurrent: async () => ({ agent: null }),
			},
		},
		sessionId: "native-id",
		on(handler: typeof receive) {
			receive = handler;
			return () => {};
		},
		async send(message: MessageOptions) {
			sent.push(message);
			return submit();
		},
		async abort() {},
	};
	const client = {
		async start() {},
		rpc: {
			user: {
				settings: {
					get: async () => ({
						settings: {
							extensions: { value: { enabled: true }, isDefault: true },
							experimental: { value: enableExtensions },
						},
					}),
				},
			},
		},
		async listModels() {
			return [];
		},
		async createSession(options: CreateSessionOptions) {
			opened.push(options);
			return nativeSession;
		},
		async resumeSession(_id: string, options: CreateSessionOptions) {
			opened.push(options);
			return nativeSession;
		},
	} as unknown as CopilotClient;
	const bridge = new CopilotSessionBridge(
		{
			type: "session.open",
			requestId: "open",
			sessionId: "session",
			config: {
				cwd: "/tmp",
				env: {},
				mcpServers: {},
				settings: {},
				providerOptions: contextTier ? { contextTier } : undefined,
				persist: true,
			},
			history: "skip",
			persistence: nativeSessionId
				? { version: 1, data: nativeSessionId }
				: undefined,
		},
		[
			"prompt.message",
			"prompt.command",
			"prompt.steer",
			"session.persistence",
			"permission",
		],
		(event) => events.push(event),
		async () => ({ client, sdkPath: "/copilot-sdk" }),
	);
	await bridge.open(launch);
	return {
		bridge,
		sent,
		events,
		opened,
		receive: (event: SessionEvent) => receive(event),
	};
}

test("publishes the model's context tiers and applies saved and live choices", async () => {
	const { bridge, events } = await setup({ contextTier: "long_context" });
	const configs = () =>
		events.flatMap((event) =>
			event.type === "session.config" ? [event.config] : [],
		);
	assert.equal(configs().at(-1)?.providerOptions?.contextTier, "long_context");
	assert.deepEqual(configs().at(-1)?.controls, [
		{
			type: "select",
			key: "contextTier",
			label: "Context window",
			defaultValue: "default",
			choices: [
				{ value: "default", label: "272K" },
				{ value: "long_context", label: "1.1M" },
			],
		},
	]);
	await bridge.configure({ providerOptions: { contextTier: null } });
	assert.equal(configs().at(-1)?.providerOptions?.contextTier, "default");
});

test("standalone extensions stay disabled unless enabled in Copilot", async () => {
	const created = await setup();
	const resumed = await setup({ nativeSessionId: "native-id" });
	assert.deepEqual(
		created.opened.map(({ extensions }) => extensions),
		[{ enabled: false }],
	);
	assert.deepEqual(
		resumed.opened.map(({ extensions }) => extensions),
		[{ enabled: false }],
	);
});

test("opening an extension-enabled chat does not wait for command discovery", async () => {
	let finishCommands: (() => void) | undefined;
	const commands = new Promise<{ commands: [] }>((resolve) => {
		finishCommands = () => resolve({ commands: [] });
	});
	const { events } = await setup({
		enableExtensions: true,
		readCommands: () => commands,
	});
	assert.ok(events.some(({ type }) => type === "session.ready"));
	assert.ok(events.every(({ type }) => type !== "session.commands"));
	assert.ok(finishCommands);
	finishCommands();
	await setImmediate();
	assert.ok(events.some(({ type }) => type === "session.commands"));
});

test("Copilot's extension preference applies to create and resume", async () => {
	for (const nativeSessionId of [undefined, "native-id"]) {
		const { opened } = await setup({ nativeSessionId, enableExtensions: true });
		assert.deepEqual(
			opened.map(({ extensions }) => extensions),
			[{ enabled: true, sdkPath: "/copilot-sdk" }],
		);
	}
});

test("Paseo admits the first prompt while Copilot waits for extension approval", async () => {
	let finishSubmission: (() => void) | undefined;
	const submission = new Promise<string>((resolve) => {
		finishSubmission = () => resolve("message-id");
	});
	const { bridge, events, opened } = await setup({
		enableExtensions: true,
		submit: () => submission,
	});
	const decide = opened[0]?.permissions?.onRequest;
	assert.ok(decide);
	const approval = decide(
		{ kind: "extension-launch", extensionName: "project:test" },
		{ sessionId: "native-id" },
	);
	const permission = events.find(
		(event) => event.type === "session.permission",
	);
	assert.ok(permission);
	const prompting = bridge.prompt(prompt("initial", "auto"));
	const results = () =>
		events.filter((event) => event.type === "session.prompt_result");
	assert.equal(results().length, 1);
	bridge.answer(permission.request.id, { behavior: "deny" });
	assert.deepEqual(await approval, { kind: "reject", feedback: undefined });
	assert.ok(finishSubmission);
	finishSubmission();
	await prompting;
	assert.equal(results().length, 1);
});

test("stopping during extension approval cancels the admitted prompt", async () => {
	let cancelSubmission: (() => void) | undefined;
	const submission = new Promise<string>((_, reject) => {
		cancelSubmission = () => reject(new Error("Message admission cancelled"));
	});
	const { bridge, events, opened } = await setup({
		enableExtensions: true,
		submit: () => submission,
		clearQueue: async () => cancelSubmission?.(),
	});
	const decide = opened[0]?.permissions?.onRequest;
	assert.ok(decide);
	const approval = decide(
		{ kind: "extension-launch", extensionName: "project:test" },
		{ sessionId: "native-id" },
	);
	await Promise.all([
		bridge.prompt(prompt("initial", "auto")),
		bridge.interrupt(),
	]);
	assert.deepEqual(await approval, { kind: "reject", feedback: undefined });
	assert.deepEqual(
		events
			.filter((event) => event.type === "session.turn")
			.map(({ state }) => state),
		["started", "canceled"],
	);
});

function prompt(clientMessageId: string, delivery: Prompt["delivery"]): Prompt {
	return {
		clientMessageId,
		delivery,
		input: {
			type: "message",
			content: [{ type: "text", text: clientMessageId }],
		},
	};
}

function userMessage(
	id: string,
	delivery: "idle" | "steering" | "queued",
): SessionEvent {
	return {
		type: "user.message",
		id,
		timestamp: new Date().toISOString(),
		data: { content: id, clientTurnId: id, delivery },
	} as SessionEvent;
}

function idle(): SessionEvent {
	return {
		type: "assistant.idle",
		id: "idle",
		timestamp: new Date().toISOString(),
		data: {},
	} as SessionEvent;
}

test("immediate steering keeps one Paseo turn and uses the user's message ID", async () => {
	const { bridge, events, sent, receive } = await setup();
	await bridge.prompt(prompt("initial", "auto"));
	receive(userMessage("initial", "idle"));
	await bridge.prompt(prompt("revision", "steer"));
	receive(userMessage("revision", "steering"));
	receive(idle());

	const results = events.filter(
		(event) => event.type === "session.prompt_result",
	);
	const turns = events.filter((event) => event.type === "session.turn");
	assert.deepEqual(
		sent.map(({ mode, clientTurnId }) => [mode, clientTurnId]),
		[
			["enqueue", "initial"],
			["immediate", "revision"],
		],
	);
	assert.deepEqual(
		turns.map(({ state }) => state),
		["started", "completed"],
	);
	assert.deepEqual(results[1]?.result, {
		type: "steer",
		turnId: turns[0]?.turnId,
	});
});

test("a steer promoted by Copilot to a follow-up is displayed without resending", async () => {
	const { bridge, events, sent, receive } = await setup();
	await bridge.prompt(prompt("initial", "auto"));
	receive(userMessage("initial", "idle"));
	await bridge.prompt(prompt("revision", "steer"));
	receive(userMessage("revision", "queued"));
	receive(idle());

	const turns = events.filter((event) => event.type === "session.turn");
	assert.deepEqual(
		turns.map(({ state }) => state),
		["started", "completed", "started", "completed"],
	);
	assert.notEqual(turns[0]?.turnId, turns[2]?.turnId);
	assert.equal(
		sent.filter(({ clientTurnId }) => clientTurnId === "revision").length,
		1,
	);
});

test("lists and runs Copilot inspection commands without submitting a model prompt", async () => {
	const calls: string[] = [];
	const { bridge, events, sent } = await setup({
		readCommands: async () => ({
			commands: ["context", "mcp", "remote"].map((name) => ({
				name,
				description: name,
				kind: "builtin",
				allowDuringAgentExecution: false,
			})),
		}),
		invokeCommand: async ({ name, input }) => {
			calls.push([name, input].filter(Boolean).join(" "));
			return { kind: "text", text: "No MCP servers configured." };
		},
	});
	const listed = events.find((event) => event.type === "session.commands");
	assert.deepEqual(
		listed?.commands.map(({ name }) => name),
		["context", "mcp"],
	);
	const command: Prompt = {
		clientMessageId: "command",
		delivery: "auto",
		input: { type: "command", name: "mcp", arguments: "" },
	};
	await bridge.prompt(command);
	assert.deepEqual(calls, ["mcp list"]);
	assert.deepEqual(sent, []);
	assert.ok(
		events.some(
			(event) =>
				event.type === "session.prompt_result" &&
				event.result.type === "completed",
		),
	);
	await assert.rejects(
		bridge.prompt({
			...command,
			input: { type: "command", name: "mcp", arguments: "install" },
		}),
		/Usage: \/mcp/,
	);
	assert.deepEqual(calls, ["mcp list"]);
});

test("goal alias submits the objective once and finalizes the SDK reservation", async () => {
	const effect = {
		kind: "agent-prompt",
		prompt: "Complete the objective",
		displayPrompt: "Objective",
		mode: "autopilot",
		reservationToken: "reservation",
	} as const;
	const { bridge, events, sent, receive } = await setup({
		readCommands: async () => ({
			commands: [
				{
					name: "autopilot",
					aliases: ["goal"],
					kind: "builtin",
					description: "",
					allowDuringAgentExecution: false,
				},
				{
					name: "model",
					aliases: ["models"],
					kind: "builtin",
					description: "",
					allowDuringAgentExecution: false,
				},
			],
		}),
		invokeCommand: async (request) => {
			assert.deepEqual(request, { name: "autopilot", input: "Objective" });
			return effect;
		},
		finalizeObjective: async (request) => {
			assert.equal(sent.length, 1);
			assert.deepEqual(request, { effect, outcome: "applied" });
			return { success: true };
		},
	});
	const listed = events.find((event) => event.type === "session.commands");
	assert.deepEqual(
		listed?.commands.map(({ name }) => name),
		["autopilot", "goal"],
	);
	await bridge.prompt({
		clientMessageId: "objective",
		delivery: "auto",
		input: { type: "command", name: "goal", arguments: "Objective" },
	});
	assert.deepEqual(sent, [
		{
			prompt: effect.prompt,
			displayPrompt: effect.displayPrompt,
			agentMode: "autopilot",
			clientTurnId: "objective",
		},
	]);
	receive({ type: "assistant.idle", data: {} } as SessionEvent);
	const states = () =>
		events.flatMap((event) =>
			event.type === "session.turn" ? [event.state] : [],
		);
	assert.deepEqual(states(), ["started"]);
	receive({ type: "session.idle", data: {} } as SessionEvent);
	assert.deepEqual(states(), ["started", "completed"]);
});

test("scheduled prompts retain the runtime and open a Paseo turn when they fire", async () => {
	const { bridge, events, receive } = await setup({
		listSchedules: async () => ({
			entries: [
				{
					id: 1,
					prompt: "Check progress",
					recurring: false,
					nextRunAt: "2030-01-01T00:00:00Z",
				},
			],
		}),
	});
	assert.equal(await bridge.canStopRuntime(), false);
	receive({
		type: "user.message",
		id: "native-event",
		data: {
			source: "schedule-1",
			delivery: "idle",
			content: "[Scheduled prompt #1]\nCheck progress",
		},
	} as SessionEvent);
	receive({ type: "assistant.idle", data: {} } as SessionEvent);
	assert.deepEqual(
		events.flatMap((event) =>
			event.type === "session.turn" ? [event.state] : [],
		),
		["started", "completed"],
	);
	assert.ok(!events.some((event) => event.type === "session.prompt_result"));
});
