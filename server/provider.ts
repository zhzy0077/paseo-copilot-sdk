import {
	negotiateProviderCapabilities,
	requireProviderCapabilities,
	type ProviderCatalog,
	type ProviderConnection,
	type ProviderEvent,
	type ProviderInput,
	type ProviderLaunch,
	type ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { CopilotSessionBridge, type OpenSession } from "./session.js";
import { sdkCommand } from "./runtime-command.js";
import { connectSdk } from "./sdk.js";

const SUPPORTED = [
	"prompt.message",
	"prompt.image",
	"prompt.steer",
	"session.persistence",
	"permission",
] as const;

export function createCopilotProvider(): ProviderRegistration {
	return {
		id: "copilot-sdk",
		label: "Copilot SDK",
		description: "GitHub Copilot with mid-turn steering.",
		docsUrl: "https://github.com/zhzy0077/paseo-copilot-sdk",
		command: sdkCommand,
		catalogRefresh: "on_demand",
		async status({ launch }) {
			if (!launch)
				return {
					available: false,
					diagnostic: `Install ${sdkCommand[0]} on the daemon host.`,
				};
			return { available: true };
		},
		async connect({ launch, versions, capabilities }) {
			if (!versions.includes(1))
				throw new Error("Paseo provider protocol version 1 is required.");
			if (!launch)
				throw new Error(`Install ${sdkCommand[0]} on the daemon host.`);
			return createConnection(
				launch,
				negotiateProviderCapabilities(capabilities, SUPPORTED),
			);
		},
	};
}

function createConnection(
	launch: ProviderLaunch,
	capabilities: readonly string[],
): ProviderConnection {
	const listeners = new Set<(event: ProviderEvent) => void>();
	const sessions = new Map<string, CopilotSessionBridge>();
	const pending = new Set<Promise<void>>();
	let closed = false;

	function emit(event: ProviderEvent) {
		if (!closed) for (const listener of listeners) listener(event);
	}

	async function catalog(cwd?: string): Promise<ProviderCatalog> {
		const { client } = await connectSdk(launch, launch.env, cwd);
		try {
			const auth = await client.getAuthStatus();
			if (!auth.isAuthenticated)
				throw new Error("Sign in to GitHub Copilot on the Paseo daemon host.");
			const models = await client.listModels();
			return {
				models: models.map(({ id, name }) => ({ id, label: name })),
				modes: [{ id: "agent", label: "Agent" }],
				defaultMode: "agent",
				...(models.some(({ id }) => id === "auto")
					? { defaultModel: "auto" }
					: {}),
			};
		} finally {
			await client.stop();
		}
	}

	async function open(input: OpenSession) {
		if (sessions.has(input.sessionId))
			throw new Error("The Copilot session is already open.");
		const bridge = new CopilotSessionBridge(input, capabilities, emit);
		sessions.set(input.sessionId, bridge);
		try {
			await bridge.open(launch);
		} catch (error) {
			sessions.delete(input.sessionId);
			await bridge.close();
			throw error;
		}
	}

	async function dispatch(input: ProviderInput) {
		switch (input.type) {
			case "catalog":
				emit({
					type: "catalog",
					requestId: input.requestId,
					catalog: await catalog(input.cwd),
				});
				return;
			case "session.open":
				await open(input);
				return;
			case "session.prompt":
			case "session.permission":
			case "session.interrupt":
			case "session.close": {
				const session = sessions.get(input.sessionId);
				if (!session) throw new Error("The Copilot session is closed.");
				if (input.type === "session.prompt") await session.prompt(input.prompt);
				if (input.type === "session.permission")
					session.answer(input.permissionId, input.response);
				if (input.type === "session.interrupt") await session.interrupt();
				if (input.type === "session.close") {
					await session.close();
					sessions.delete(input.sessionId);
					emit({ type: "session.closed", sessionId: input.sessionId });
				}
				if ("requestId" in input)
					emit({ type: "request.completed", requestId: input.requestId });
				return;
			}
			default:
				throw new Error(`Unsupported Copilot SDK request: ${input.type}`);
		}
	}

	return {
		version: 1,
		capabilities,
		async send(input) {
			if (closed) throw new Error("The Copilot provider connection is closed.");
			requireProviderCapabilities(capabilities, input);
			const operation = dispatch(input).catch((cause: unknown) => {
				const error = {
					message: cause instanceof Error ? cause.message : String(cause),
				};
				if (input.type === "session.prompt") {
					emit({
						type: "session.prompt_result",
						sessionId: input.sessionId,
						clientMessageId: input.prompt.clientMessageId,
						result: { type: "failed", error },
					});
				} else if ("requestId" in input) {
					emit({ type: "request.failed", requestId: input.requestId, error });
				} else if ("sessionId" in input) {
					emit({
						type: "session.runtime_failed",
						sessionId: input.sessionId,
						error,
					});
				}
			});
			pending.add(operation);
			void operation.then(() => pending.delete(operation));
		},
		onEvent(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		async close() {
			closed = true;
			await Promise.allSettled(
				[...sessions.values()].map((session) => session.close()),
			);
			await Promise.allSettled(pending);
			listeners.clear();
			sessions.clear();
		},
	};
}
