import type {
	ProviderCatalog,
	ProviderConfigState,
	ProviderMode,
} from "@getpaseo/plugin/server/provider";
import type { CopilotClient, CopilotSession } from "@microsoft/copilot-sdk";

export const DEFAULT_MODE = "agent";
export const CLOUD_MODE = "cloud";
export const DEFAULT_MODEL = "auto";
export const AGENT_OPTION = "agent";
export const DEFAULT_AGENT = "";

const MODES = [
	{ id: DEFAULT_MODE, label: "Agent" },
	{ id: "plan", label: "Plan" },
	{ id: "allow-all", label: "Allow All", isUnattended: true },
] satisfies ProviderMode[];

const BYOK_PROVIDER = "paseo-local";

export function configuredEndpoint(env: Readonly<Record<string, string>>) {
	const baseUrl = env.COPILOT_SDK_BASE_URL;
	const model = env.COPILOT_SDK_MODEL;
	if (!baseUrl && !model) return undefined;
	if (!baseUrl || !model)
		throw new Error("Set both COPILOT_SDK_BASE_URL and COPILOT_SDK_MODEL.");
	const url = new URL(baseUrl);
	if (
		!["http:", "https:"].includes(url.protocol) ||
		url.username ||
		url.password
	) {
		throw new Error(
			"Use an HTTP(S) Copilot SDK endpoint without embedded credentials.",
		);
	}
	const id = `${BYOK_PROVIDER}/${model}`;
	return {
		id,
		label: model,
		inference: {
			providers: [
				{
					name: BYOK_PROVIDER,
					type: "openai" as const,
					baseUrl,
					apiKey: env.COPILOT_SDK_API_KEY,
				},
			],
			models: [{ id: model, provider: BYOK_PROVIDER, name: model }],
		},
	};
}

export async function listModels(
	client: CopilotClient,
	endpoint?: ReturnType<typeof configuredEndpoint>,
): Promise<ProviderCatalog["models"]> {
	if (endpoint) return [{ id: endpoint.id, label: endpoint.label }];
	const models = await client.listModels();
	return models
		.filter((model) => !model.utility)
		.map((model) => ({
			id: model.id,
			label: model.name,
			contextWindowMaxTokens:
				model.capabilities.limits?.max_context_window_tokens,
			thinkingOptions: model.supportedReasoningEfforts?.map((id) => ({
				id,
				label: id.charAt(0).toUpperCase() + id.slice(1).replaceAll("_", " "),
			})),
			defaultThinkingOptionId: model.defaultReasoningEffort,
		}));
}

export async function catalog(
	client: CopilotClient,
	endpoint?: ReturnType<typeof configuredEndpoint>,
): Promise<ProviderCatalog> {
	if (!endpoint && !(await client.getAuthStatus()).isAuthenticated)
		throw new Error("Sign in to GitHub Copilot on the Paseo daemon host.");
	const models = await listModels(client, endpoint);
	return {
		models,
		modes: endpoint
			? MODES
			: [
					...MODES,
					{
						id: CLOUD_MODE,
						label: "Cloud",
						description: "Start a Copilot agent on GitHub",
					},
				],
		defaultMode: DEFAULT_MODE,
		defaultModel:
			endpoint?.id ??
			(models.some(({ id }) => id === DEFAULT_MODEL)
				? DEFAULT_MODEL
				: undefined),
	};
}

export async function readConfig(
	session: CopilotSession,
	models: ProviderCatalog["models"],
): Promise<ProviderConfigState> {
	const [model, nativeMode, permission, capabilities, agents, currentAgent] =
		await Promise.all([
			session.rpc.model.getCurrent(),
			session.rpc.mode.get(),
			session.rpc.permissions.getMode(),
			session.rpc.permissions.getCapabilities(),
			session.rpc.agent.list(),
			session.rpc.agent.getCurrent(),
		]);
	const qualifiedModel = `${model.providerId}/${model.modelId}`;
	const modelId = models.some(({ id }) => id === qualifiedModel)
		? qualifiedModel
		: model.modelId;
	const mode =
		nativeMode === "plan"
			? "plan"
			: permission.mode === "allow-all"
				? "allow-all"
				: DEFAULT_MODE;
	const choices = agents.agents
		.filter((agent) => agent.userInvocable !== false)
		.map((agent) => ({
			value: agent.name,
			label: agent.displayName,
			description: agent.description,
		}));
	const selected = currentAgent.agent?.name ?? DEFAULT_AGENT;
	return {
		model: modelId,
		thinkingOption: model.reasoningEffort,
		mode,
		models,
		modes: MODES.filter(
			(item) => item.id !== "allow-all" || capabilities.bypassPermissions,
		),
		thinkingOptions:
			models.find((item) => item.id === modelId)?.thinkingOptions ?? [],
		controls:
			choices.length > 0
				? [
						{
							type: "select",
							key: AGENT_OPTION,
							label: "Copilot agent",
							choices: [
								{ value: DEFAULT_AGENT, label: "Default agent" },
								...choices,
							],
						},
					]
				: [],
		providerOptions:
			selected === DEFAULT_AGENT ? {} : { [AGENT_OPTION]: selected },
	};
}

export async function setMode(session: CopilotSession, mode: string) {
	if (!MODES.some((option) => option.id === mode))
		throw new Error(`Unknown Copilot mode: ${mode}`);
	const native = mode === "plan" ? "plan" : "interactive";
	const permissions = mode === "allow-all" ? "allow-all" : "manual";
	if (permissions === "manual") await setPermissions(session, permissions);
	if ((await session.rpc.mode.get()) !== native) {
		const result = await session.rpc.mode.set({ mode: native });
		if ((await session.rpc.mode.get()) !== native) {
			throw new Error(
				result.message ??
					result.warning ??
					`Copilot did not switch to ${mode} mode.`,
			);
		}
	}
	if (permissions === "allow-all") await setPermissions(session, permissions);
}

async function setPermissions(
	session: CopilotSession,
	mode: "manual" | "allow-all",
) {
	if ((await session.rpc.permissions.getMode()).mode === mode) return;
	const result = await session.rpc.permissions.setMode({ mode });
	if (!result.success || result.mode !== mode) {
		throw new Error(
			result.reason ?? `Copilot did not apply ${mode} permissions.`,
		);
	}
}

export async function selectAgent(
	session: CopilotSession,
	name: string | null,
) {
	if (name) await session.rpc.agent.select({ name });
	else await session.rpc.agent.deselect();
}
