import type {
	ProviderCatalog,
	ProviderConfigState,
	ProviderMode,
	ProviderOptionControl,
} from "@getpaseo/plugin/server/provider";
import type {
	CopilotClient,
	CopilotSession,
	CreateSessionOptions,
} from "@microsoft/copilot-sdk";

export const DEFAULT_MODE = "manual";
export const DEFAULT_MODEL = "auto";
export const AGENT_OPTION = "agent";
export const CONTEXT_OPTION = "contextTier";
export const EXECUTION_OPTION = "execution";
export const DEFAULT_AGENT = "";
const EXECUTIONS = [
	{ value: "agent", label: "Agent" },
	{ value: "plan", label: "Plan" },
	{ value: "autopilot", label: "Autopilot" },
] as const;
type Execution = (typeof EXECUTIONS)[number]["value"];
type Approval = Parameters<
	CopilotSession["rpc"]["permissions"]["setMode"]
>[0]["mode"];

type ContextTier = NonNullable<
	NonNullable<CreateSessionOptions["inference"]>["contextTier"]
>;
type ContextChoice = { value: ContextTier; label: string };
export type ContextTiers = ReadonlyMap<
	string,
	{
		choices: ContextChoice[];
		preferred: ContextTier;
	}
>;

export function isContextTier(value: unknown): value is ContextTier {
	return value === "default" || value === "long_context";
}

export async function readContextTiers(
	session: CopilotSession,
): Promise<ContextTiers> {
	// The policy endpoint reads the session catalog once model.list has loaded it.
	await session.rpc.model.list();
	const { models } = await session.rpc.model.getSelectionPolicy();
	const tiers = new Map<
		string,
		{ choices: ContextChoice[]; preferred: ContextTier }
	>();
	for (const model of models) {
		const choices: ContextChoice[] = (model.contextTiers ?? []).flatMap(
			({ value, name }) =>
				isContextTier(value) ? [{ value, label: name }] : [],
		);
		if (choices.length < 2 || model.needsEnablement) continue;
		const preferred = isContextTier(model.defaultContextTier)
			? model.defaultContextTier
			: "default";
		tiers.set(
			model.providerId && model.providerId !== "copilot"
				? `${model.providerId}/${model.modelId}`
				: model.modelId,
			{ choices, preferred },
		);
	}
	return tiers;
}

export const MODES = [
	{ id: DEFAULT_MODE, label: "Manual Approval", colorTier: "safe" },
	{ id: "assisted", label: "Assisted Approval", colorTier: "moderate" },
	{
		id: "allow-all",
		label: "Allow All",
		colorTier: "dangerous",
		isUnattended: true,
	},
] satisfies ProviderMode[];

type ModeSettings = { approval?: Approval; execution?: Execution };

export function resolveModeSettings(
	mode: string | null | undefined,
	execution: unknown,
	exactToolPolicy: boolean,
): ModeSettings {
	let approval: Approval | undefined;
	let legacyExecution: Execution | undefined;
	switch (mode) {
		case undefined:
			break;
		case null:
		case DEFAULT_MODE:
			approval = DEFAULT_MODE;
			break;
		case "assisted":
		case "allow-all":
			approval = mode;
			break;
		// Older Paseo records stored execution in the mode field.
		case "agent":
		case "plan":
		case "autopilot":
			approval = DEFAULT_MODE;
			legacyExecution = mode;
			break;
		default:
			throw new Error(`Unknown Copilot approval mode: ${mode}`);
	}
	const selected =
		execution === undefined
			? legacyExecution
			: execution === null
				? "agent"
				: EXECUTIONS.find(({ value }) => value === execution)?.value;
	if (execution != null && selected === undefined)
		throw new Error("Choose a supported Copilot execution mode.");
	if (
		exactToolPolicy &&
		((approval && approval !== DEFAULT_MODE) || selected === "autopilot")
	)
		throw new Error("This setting cannot run with an exact MCP tool policy.");
	return { approval, execution: selected };
}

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
	const priceUnits = models.some(
		(model) => !model.utility && model.billing?.tokenPrices,
	)
		? await client.rpc.models.listTokenPriceUnits().catch(() => undefined)
		: undefined;
	const creditModels = new Set(
		priceUnits?.units
			.filter(({ unit }) => unit === "ai_credits")
			.map(({ modelId }) => modelId),
	);
	const formatPrice = new Intl.NumberFormat("en-US", {
		maximumFractionDigits: 6,
	});
	return models
		.filter((model) => !model.utility)
		.map((model) => {
			const prices = model.billing?.tokenPrices;
			const description =
				creditModels.has(model.id) &&
				prices?.batchSize === 1_000_000 &&
				prices.inputPrice !== undefined &&
				prices.outputPrice !== undefined
					? `${formatPrice.format(prices.inputPrice)} in · ${formatPrice.format(prices.outputPrice)} out`
					: undefined;
			return {
				id: model.id,
				label: model.name,
				...(description ? { description } : {}),
				contextWindowMaxTokens:
					model.capabilities.limits?.max_context_window_tokens,
				thinkingOptions: model.supportedReasoningEfforts?.map((id) => ({
					id,
					label: id.charAt(0).toUpperCase() + id.slice(1).replaceAll("_", " "),
				})),
				defaultThinkingOptionId: model.defaultReasoningEffort,
			};
		});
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
		modes: MODES,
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
	contextTiers: ContextTiers,
	exactToolPolicy = false,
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
	const choices = agents.agents
		.filter((agent) => agent.userInvocable !== false)
		.map((agent) => ({
			value: agent.name,
			label: agent.displayName,
			description: agent.description,
		}));
	const selected = currentAgent.agent?.name ?? DEFAULT_AGENT;
	const context = modelId ? contextTiers.get(modelId) : undefined;
	const controls: ProviderOptionControl[] = [
		{
			type: "select",
			key: EXECUTION_OPTION,
			label: "Execution",
			defaultValue: "agent",
			choices: EXECUTIONS.filter(
				({ value }) => !exactToolPolicy || value !== "autopilot",
			),
		},
	];
	if (context)
		controls.push({
			type: "select",
			key: CONTEXT_OPTION,
			label: "Context window",
			defaultValue: context.preferred,
			choices: context.choices,
		});
	if (choices.length)
		controls.push({
			type: "select",
			key: AGENT_OPTION,
			label: "Copilot agent",
			choices: [{ value: DEFAULT_AGENT, label: "Default agent" }, ...choices],
		});
	return {
		model: modelId,
		thinkingOption: model.reasoningEffort,
		mode: permission.mode,
		models,
		modes: MODES.filter(
			({ id }) =>
				id === DEFAULT_MODE ||
				(!exactToolPolicy &&
					(id === "assisted"
						? capabilities.assistedApproval
						: capabilities.bypassPermissions)),
		),
		thinkingOptions:
			models.find((item) => item.id === modelId)?.thinkingOptions ?? [],
		controls,
		providerOptions: {
			[EXECUTION_OPTION]: nativeMode === "interactive" ? "agent" : nativeMode,
			...(selected === DEFAULT_AGENT ? {} : { [AGENT_OPTION]: selected }),
			...(context
				? { [CONTEXT_OPTION]: model.contextTier ?? context.preferred }
				: {}),
		},
	};
}

export async function setExecution(
	session: CopilotSession,
	execution: Execution,
) {
	const native = execution === "agent" ? "interactive" : execution;
	if ((await session.rpc.mode.get()) !== native) {
		const result = await session.rpc.mode.set({ mode: native });
		if ((await session.rpc.mode.get()) !== native) {
			throw new Error(
				result.message ??
					result.warning ??
					`Copilot did not switch to ${execution} execution.`,
			);
		}
	}
}

export async function setPermissions(session: CopilotSession, mode: Approval) {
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
