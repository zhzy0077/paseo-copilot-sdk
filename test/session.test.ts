import assert from "node:assert/strict";
import { test } from "node:test";
import type {
	ProviderEvent,
	ProviderInput,
} from "@getpaseo/plugin/server/provider";
import type {
	CopilotClient,
	MessageOptions,
	SessionEvent,
} from "@microsoft/copilot-sdk";
import { CopilotSessionBridge } from "../server/session.js";

type Prompt = Extract<ProviderInput, { type: "session.prompt" }>["prompt"];
const launch = { command: "unused", args: [], env: {} };

async function setup() {
	const events: ProviderEvent[] = [];
	const sent: MessageOptions[] = [];
	let receive = (_event: SessionEvent) => {};
	const nativeSession = {
		rpc: {
			model: { getCurrent: async () => ({ modelId: "auto" }) },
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
			return "message-id";
		},
	};
	const client = {
		async listModels() {
			return [];
		},
		async createSession() {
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
				persist: true,
			},
			history: "skip",
		},
		["prompt.message", "prompt.steer", "session.persistence"],
		(event) => events.push(event),
		async () => ({ client, sdkPath: "/tmp" }),
	);
	await bridge.open(launch);
	return {
		bridge,
		sent,
		events,
		receive: (event: SessionEvent) => receive(event),
	};
}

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
