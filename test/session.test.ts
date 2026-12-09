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
type OpenConfig = Extract<ProviderInput, { type: "session.open" }>["config"];
const launch = { command: "unused", args: [], env: {} };

async function setup({
	nativeSessionId,
	enableExtensions = false,
	readCommands = async () => ({ commands: [] }),
	invokeCommand = async () => ({ kind: "completed" }),
	submit = async () => "message-id",
	clearQueue = async () => {},
	contextTier,
	switchModel,
	finalizeObjective = async () => ({ success: true }),
	listSchedules = async () => ({ entries: [] }),
	readTodos = async () => ({ rows: [] }),
	loginMcp = async () => ({}),
	replay,
	config,
	permissionCapabilities = { assistedApproval: true, bypassPermissions: true },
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
	switchModel?: CopilotSession["rpc"]["model"]["switchTo"];
	finalizeObjective?: (input: {
		effect: unknown;
		outcome: "applied" | "cancelled";
	}) => Promise<{ success: boolean }>;
	listSchedules?: CopilotSession["rpc"]["schedule"]["list"];
	readTodos?: CopilotSession["rpc"]["plan"]["readSqlTodos"];
	loginMcp?: CopilotSession["rpc"]["mcp"]["oauth"]["login"];
	replay?: SessionEvent[];
	config?: Partial<OpenConfig>;
	permissionCapabilities?: Awaited<
		ReturnType<CopilotSession["rpc"]["permissions"]["getCapabilities"]>
	>;
} = {}) {
	const events: ProviderEvent[] = [];
	const sent: MessageOptions[] = [];
	const opened: CreateSessionOptions[] = [];
	let receive = (_event: SessionEvent) => {};
	let activeTier: "default" | "long_context" | undefined = "default";
	let execution: Awaited<ReturnType<CopilotSession["rpc"]["mode"]["get"]>> =
		"interactive";
	let approval: NonNullable<
		NonNullable<CreateSessionOptions["permissions"]>["mode"]
	> = "manual";
	const nativeSession = {
		internalRpc: { commands: { finalizeInvocationEffect: finalizeObjective } },
		rpc: {
			commands: { list: readCommands, invoke: invokeCommand },
			queue: {
				clear: clearQueue,
				pendingItems: async () => ({ items: [], steeringMessages: [] }),
			},
			schedule: { list: listSchedules },
			plan: { readSqlTodos: readTodos },
			mcp: { oauth: { login: loginMcp } },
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
				switchTo: async (
					request: Parameters<CopilotSession["rpc"]["model"]["switchTo"]>[0],
				) => {
					if (switchModel) return switchModel(request);
					activeTier = request.contextTier;
					return { status: "applied" };
				},
			},
			mode: {
				get: async () => execution,
				set: async ({ mode }: { mode: typeof execution }) => {
					execution = mode;
					return {};
				},
			},
			permissions: {
				getMode: async () => ({ mode: approval }),
				getCapabilities: async () => permissionCapabilities,
				setMode: async ({ mode }: { mode: typeof approval }) => {
					const permitted =
						mode === "manual" ||
						(mode === "assisted"
							? permissionCapabilities.assistedApproval
							: permissionCapabilities.bypassPermissions);
					if (permitted) approval = mode;
					return {
						success: permitted,
						mode: approval,
						reason: permitted ? undefined : "managed_policy",
					};
				},
			},
			agent: {
				list: async () => ({ agents: [] }),
				getCurrent: async () => ({ agent: null }),
			},
		},
		sessionId: "native-id",
		getEvents: async () => replay ?? [],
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
				...config,
			},
			history: replay ? "replay" : "skip",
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
	assert.deepEqual(
		configs()
			.at(-1)
			?.controls?.filter(({ key }) => key === "contextTier"),
		[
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
		],
	);
	await bridge.configure({ providerOptions: { contextTier: null } });
	assert.equal(configs().at(-1)?.providerOptions?.contextTier, "default");
});

test("rejects a context switch if Copilot leaves the live tier unchanged", async () => {
	const { bridge } = await setup({
		contextTier: "default",
		switchModel: async () => ({ status: "applied" }),
	});
	await assert.rejects(
		bridge.configure({ providerOptions: { contextTier: "long_context" } }),
		/Copilot could not apply the context tier/,
	);
});

test("changes approvals and execution independently and reports native state", async () => {
	const { bridge, events } = await setup();
	const state = () =>
		events.filter((event) => event.type === "session.config").at(-1)?.config;
	assert.deepEqual(
		state()?.modes.map(({ id }) => id),
		["manual", "assisted", "allow-all"],
	);
	assert.equal(
		state()?.modes.find(({ id }) => id === "allow-all")?.isUnattended,
		true,
	);
	await bridge.configure({ mode: "allow-all" });
	await bridge.configure({ providerOptions: { execution: "autopilot" } });
	assert.equal(state()?.mode, "allow-all");
	assert.equal(state()?.providerOptions?.execution, "autopilot");
	await bridge.configure({ mode: "assisted" });
	assert.equal(state()?.mode, "assisted");
	assert.equal(state()?.providerOptions?.execution, "autopilot");
	await bridge.configure({ providerOptions: { execution: null } });
	assert.equal(state()?.mode, "assisted");
	assert.equal(state()?.providerOptions?.execution, "agent");
});

test("migrates the combined approval and execution settings on resume", async () => {
	for (const [mode, approval, execution] of [
		["agent", "manual", "agent"],
		["plan", "manual", "plan"],
		["autopilot", "manual", "autopilot"],
		["allow-all", "allow-all", "agent"],
	] as const) {
		const { events } = await setup({
			nativeSessionId: "native-id",
			config: { mode },
		});
		const state = events.find(
			(event) => event.type === "session.config",
		)?.config;
		assert.equal(state?.mode, approval);
		assert.equal(state?.providerOptions?.execution, execution);
	}
});

test("refuses unpermitted approvals without leaving the execution mode changed", async () => {
	const { bridge, events } = await setup({
		permissionCapabilities: {
			assistedApproval: false,
			bypassPermissions: false,
		},
	});
	const state = () =>
		events.filter((event) => event.type === "session.config").at(-1)?.config;
	assert.deepEqual(
		state()?.modes.map(({ id }) => id),
		["manual"],
	);
	await assert.rejects(
		bridge.configure({
			mode: "allow-all",
			providerOptions: { execution: "autopilot" },
		}),
		/managed_policy/,
	);
	assert.equal(state()?.providerOptions?.execution, "agent");
});

test("keeps exact MCP policies on manual approval", async () => {
	const { bridge, events } = await setup({
		config: { toolPolicy: { preapproved: [] } },
	});
	const state = events.find((event) => event.type === "session.config")?.config;
	const execution = state?.controls?.find(({ key }) => key === "execution");
	assert.deepEqual(
		state?.modes.map(({ id }) => id),
		["manual"],
	);
	assert.equal(execution?.type, "select");
	assert.deepEqual(
		execution?.choices.map(({ value }) => value),
		["agent", "plan"],
	);
	await assert.rejects(
		bridge.configure({ mode: "assisted" }),
		/exact MCP tool policy/,
	);
	await assert.rejects(
		bridge.configure({ providerOptions: { execution: "autopilot" } }),
		/exact MCP tool policy/,
	);
});

test("follows Copilot's assisted approval only while active and outside managed review", async () => {
	const { bridge, events, opened } = await setup({
		config: { mode: "assisted" },
	});
	const handler = opened[0].permissions?.onRequest;
	assert.ok(handler);
	const request = {
		kind: "shell",
		fullCommandText: "echo sample",
	} as Parameters<typeof handler>[0];
	const invocation = {
		sessionId: "native-id",
		assistedApprovalAssessment: {
			status: "completed",
			recommendation: "approve",
		},
	} as const;
	const decision = await handler(request, invocation);
	assert.equal(decision.kind, "attributed");
	assert.equal(
		decision.kind === "attributed" && decision.decisionContext.source,
		"assisted_approval",
	);
	assert.ok(!events.some((event) => event.type === "session.permission"));

	const requiresManagedApproval = handler(
		{ ...request, managedApprovalRequired: true },
		invocation,
	);
	const managed = events
		.filter((event) => event.type === "session.permission")
		.at(-1);
	assert.ok(managed);
	bridge.answer(managed.request.id, { behavior: "deny" });
	assert.equal((await requiresManagedApproval).kind, "reject");

	await bridge.configure({ mode: "manual" });
	const requiresManualApproval = handler(request, invocation);
	await setImmediate();
	const manual = events
		.filter((event) => event.type === "session.permission")
		.at(-1);
	assert.ok(manual);
	assert.notEqual(manual.request.id, managed.request.id);
	bridge.answer(manual.request.id, { behavior: "deny" });
	assert.equal((await requiresManualApproval).kind, "reject");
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

test("starts MCP OAuth without submitting a model prompt and reports reconnection", async () => {
	const url = "https://auth.example.test/authorize?state=sample";
	const { bridge, events, sent, receive } = await setup({
		readCommands: async () => ({
			commands: [
				{
					name: "mcp",
					description: "Manage MCP servers",
					kind: "builtin",
					allowDuringAgentExecution: false,
				},
			],
		}),
		loginMcp: async ({ serverName }) => {
			assert.equal(serverName, "example");
			return { authorizationUrl: url };
		},
	});
	await bridge.prompt({
		clientMessageId: "auth",
		delivery: "auto",
		input: { type: "command", name: "mcp", arguments: "auth example" },
	});
	assert.deepEqual(sent, []);
	assert.ok(
		events.some(
			(event) =>
				event.type === "timeline.item" &&
				event.item.type === "assistant_message" &&
				event.item.text.includes(`(<${url}>)`),
		),
	);
	assert.equal(await bridge.canStopRuntime(), false);
	receive({
		type: "session.mcp_server_status_changed",
		data: { serverName: "example", status: "needs-auth" },
	} as SessionEvent);
	assert.equal(await bridge.canStopRuntime(), false);
	receive({
		type: "session.mcp_server_status_changed",
		data: { serverName: "example", status: "connected" },
	} as SessionEvent);
	assert.ok(
		events.some(
			(event) =>
				event.type === "timeline.item" &&
				event.item.type === "notification" &&
				event.item.message === "Copilot authenticated MCP server example.",
		),
	);
	assert.equal(await bridge.canStopRuntime(), true);
});

test("shows accepted task summaries as chat text in live and replayed sessions", async () => {
	const completion = (
		id: string,
		data: Extract<SessionEvent, { type: "session.task_complete" }>["data"],
	): SessionEvent => ({
		type: "session.task_complete",
		id,
		data,
		parentId: null,
		timestamp: "2026-12-09T00:00:00.000Z",
	});
	const archived = completion("archived", {
		success: true,
		summary: "**Answer**",
	});
	const { events, receive } = await setup({
		nativeSessionId: "native-id",
		replay: [archived],
	});
	receive(completion("live", { outcome: "completed", summary: "**Done**" }));
	receive(
		completion("rejected", {
			outcome: "continue",
			success: false,
			summary: "Keep working",
		}),
	);
	receive(completion("blocked", { outcome: "blocked", summary: "Blocked" }));
	receive(completion("empty", { success: true, summary: " " }));
	assert.deepEqual(
		events.flatMap((event) =>
			event.type === "timeline.item" && event.item.type === "assistant_message"
				? [[event.item.id, event.item.text]]
				: [],
		),
		[
			["archived", "**Answer**"],
			["live", "**Done**"],
		],
	);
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

test("rehydrates Copilot tasks, follows concurrent updates, and clears removed tasks", async () => {
	const rows = [
		{ id: "first", title: "Check tests", status: "pending" },
		{ id: "second", title: "Review output", status: "blocked" },
	];
	let taskRows = rows;
	let releaseRead: (() => void) | undefined;
	let delayRead = false;
	const { events, receive } = await setup({
		nativeSessionId: "native-id",
		readTodos: async () => {
			const snapshot = taskRows;
			if (delayRead) {
				delayRead = false;
				await new Promise<void>((resolve) => {
					releaseRead = resolve;
				});
			}
			return { rows: snapshot };
		},
	});
	const snapshots = () =>
		events.flatMap((event) =>
			event.type === "timeline.item" && event.item.type === "todo"
				? [event.item]
				: [],
		);
	const change = () =>
		receive({ type: "session.todos_changed", data: {} } as SessionEvent);
	assert.deepEqual(
		snapshots().map(({ items }) => items),
		[
			[
				{
					id: "first",
					text: "Check tests",
					status: "pending",
					completed: false,
				},
				{
					id: "second",
					text: "Review output (blocked)",
					status: "pending",
					completed: false,
				},
			],
		],
	);

	delayRead = true;
	taskRows = [{ ...rows[0], status: "in_progress" }, rows[1]];
	change();
	await setImmediate();
	assert.ok(releaseRead);
	taskRows = [{ ...rows[0], status: "done" }, rows[1]];
	change();
	change();
	releaseRead();
	await setImmediate();
	assert.deepEqual(
		snapshots().map(({ items }) => items[0]?.status),
		["pending", "in_progress", "completed"],
	);
	assert.equal(snapshots().at(-1)?.items[0]?.completed, true);
	assert.equal(new Set(snapshots().map(({ id }) => id)).size, 1);

	change();
	await setImmediate();
	assert.equal(snapshots().length, 3);
	taskRows = [];
	change();
	await setImmediate();
	assert.deepEqual(snapshots().at(-1)?.items, []);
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
