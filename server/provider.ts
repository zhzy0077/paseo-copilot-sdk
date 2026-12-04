import {
	negotiateProviderCapabilities,
	requireProviderCapabilities,
	type ProviderConnection,
	type ProviderEvent,
	type ProviderInput,
	type ProviderLaunch,
	type ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { catalog, configuredEndpoint } from "./options.js";
import { CopilotSessionBridge, type OpenSession } from "./session.js";
import { sdkCommand } from "./runtime-command.js";
import { connectSdk, queryLauncher } from "./sdk.js";
import type { CopilotClient } from "@microsoft/copilot-sdk";
import { listCopilotSessions } from "./sessions.js";

const SUPPORTED = [
	"prompt.message",
	"prompt.command",
	"prompt.output_schema",
	"prompt.image",
	"prompt.steer",
	"session.persistence",
	"session.configure",
	"session.list",
	"session.metrics",
	"session.subsession",
	"session.revert.conversation",
	"session.revert.both",
	"session.can_stop_runtime",
	"session.launch_wrap",
	"request.cancel",
	"permission",
	"permission.tool_policy",
] as const;

export function createCopilotProvider(): ProviderRegistration {
	return {
		id: "copilot-sdk",
		label: "Copilot SDK",
		description: "GitHub Copilot with mid-turn steering.",
		docsUrl: "https://github.com/zhzy0077/paseo-copilot-sdk",
		command: sdkCommand,
		launchWrap: true,
		installation: {
			async inspect({ launch, signal }) {
				if (!launch?.resolved) return { status: "not_installed" };
				const version = await queryLauncher(launch, "--sdk-version", signal);
				return { status: "installed", version };
			},
		},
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
	const probes = new Map<string, AbortController>();
	let closed = false;

	function emit(event: ProviderEvent) {
		if (!closed) for (const listener of listeners) listener(event);
	}

	async function probe(
		input: Extract<ProviderInput, { type: "catalog" | "sessions" }>,
		read: (client: CopilotClient) => Promise<ProviderEvent>,
	) {
		const controller = new AbortController();
		probes.set(input.requestId, controller);
		const { signal } = controller;
		let client: CopilotClient | undefined;
		let forced: Promise<void> | undefined;
		const abort = () => {
			if (client)
				forced ??= client.forceStop().catch((error: unknown) => {
					console.warn(
						"Copilot SDK could not terminate a canceled probe",
						error instanceof Error ? error.name : "error",
					);
				});
		};
		signal.addEventListener("abort", abort, { once: true });
		try {
			const connected = await connectSdk(
				launch,
				launch.env,
				input.cwd,
				undefined,
				signal,
			);
			client = connected.client;
			signal.throwIfAborted();
			const event = await read(client);
			if (!signal.aborted) emit(event);
		} catch (error) {
			if (!signal.aborted) throw error;
		} finally {
			signal.removeEventListener("abort", abort);
			try {
				if (signal.aborted) {
					try {
						await (forced ?? client?.forceStop());
					} catch {}
				} else await client?.stop();
			} finally {
				probes.delete(input.requestId);
			}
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
			case "request.cancel":
				probes.get(input.requestId)?.abort();
				return;
			case "catalog":
				await probe(input, async (client) => ({
					type: "catalog",
					requestId: input.requestId,
					catalog: await catalog(client, configuredEndpoint(launch.env)),
				}));
				return;
			case "sessions":
				await probe(input, async (client) => ({
					type: "sessions",
					requestId: input.requestId,
					sessions: await listCopilotSessions(client, launch, input),
				}));
				return;
			case "session.open":
				await open(input);
				return;
			case "session.prompt":
			case "session.permission":
			case "session.interrupt":
			case "session.configure":
			case "session.revert":
			case "session.can_stop_runtime":
			case "session.close": {
				const session = sessions.get(input.sessionId);
				if (!session && input.type === "session.interrupt") {
					const owner = [...sessions.values()].find((parent) =>
						parent.subagents.has(input.sessionId),
					);
					if (owner) {
						await owner.stopSubagent(input.sessionId);
						emit({ type: "request.completed", requestId: input.requestId });
						return;
					}
				}
				if (!session) throw new Error("The Copilot session is closed.");
				if (input.type === "session.prompt") await session.prompt(input.prompt);
				if (input.type === "session.permission")
					session.answer(input.permissionId, input.response);
				if (input.type === "session.interrupt") await session.interrupt();
				if (input.type === "session.configure")
					await session.configure(input.changes);
				if (input.type === "session.revert")
					await session.rewind(input.token, input.scope);
				if (input.type === "session.can_stop_runtime") {
					emit({
						type: "session.can_stop_runtime",
						requestId: input.requestId,
						sessionId: input.sessionId,
						canStop: await session.canStopRuntime(),
					});
					return;
				}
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
			for (const probe of probes.values()) probe.abort();
			await Promise.allSettled(
				[...sessions.values()].map((session) => session.close()),
			);
			await Promise.allSettled(pending);
			listeners.clear();
			sessions.clear();
		},
	};
}
