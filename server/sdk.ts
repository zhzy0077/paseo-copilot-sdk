import { execCommand } from "@getpaseo/plugin/server";
import type {
	ProviderLaunch,
	ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import type {
	CopilotClient,
	CreateSessionOptions,
} from "@microsoft/copilot-sdk";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

type Wrap = ProviderSessionConfig["wrap"];

export async function queryLauncher(
	launch: ProviderLaunch,
	argument: string,
	signal?: AbortSignal,
) {
	const result = await execCommand(launch.command, [...launch.args, argument], {
		env: launch.env,
		timeout: 5000,
		signal,
	});
	return result.stdout.trim();
}

async function packagedRuntime(location: URL) {
	// The pinned SDK uses these modules to resolve its packaged platform runtime.
	// Resolve from its installed file URL so both Git and directory installs use the same artifact.
	const artifacts: { ensureRuntimeBundle(version: string): Promise<string> } =
		await import(new URL("./runtimeArtifacts.js", location).href);
	const versions: { COPILOT_CLI_VERSION: string } = await import(
		new URL("./cliVersion.js", location).href
	);
	return artifacts.ensureRuntimeBundle(versions.COPILOT_CLI_VERSION);
}

async function findCopilot(environment: ProviderLaunch["env"]) {
	const windows = process.platform === "win32";
	const env = windows
		? Object.fromEntries(
				Object.entries(environment).map(([key, value]) => [
					key.toUpperCase(),
					value,
				]),
			)
		: environment;
	if (env.COPILOT_CLI_PATH) return env.COPILOT_CLI_PATH;

	const extensions = windows
		? (env.PATHEXT || ".EXE;.COM;.BAT;.CMD").split(delimiter)
		: [""];
	for (const entry of (env.PATH ?? "").split(delimiter)) {
		const directory = windows ? entry.replace(/^"(.*)"$/, "$1") : entry;
		if (!isAbsolute(directory)) continue;
		for (const extension of extensions) {
			const executable = join(directory, `copilot${extension}`);
			try {
				if (!(await stat(executable)).isFile()) continue;
				if (!windows) await access(executable, constants.X_OK);
				return executable;
			} catch {
				// Continue to the next PATH entry if this candidate cannot run.
			}
		}
	}
}

export async function connectSdk(
	launch: ProviderLaunch,
	{
		environment = launch.env,
		cwd,
		wrap,
		signal,
		extensionSupport = false,
	}: {
		environment?: ProviderLaunch["env"];
		cwd?: string;
		wrap?: Wrap;
		signal?: AbortSignal;
		extensionSupport?: boolean;
	} = {},
) {
	const location = new URL(
		await queryLauncher(launch, "--sdk-location", signal),
	);
	if (location.protocol !== "file:")
		throw new Error("Copilot SDK location must be a local file.");
	const sdk: typeof import("@microsoft/copilot-sdk") = await import(
		location.href
	);
	let runtime: Promise<string> | undefined;
	const getRuntime = () => (runtime ??= packagedRuntime(location));
	let node: Promise<string> | undefined;
	const getNode = () =>
		(node ??= queryLauncher(launch, "--node-executable", signal).then(
			(executable) => {
				if (!isAbsolute(executable))
					throw new Error(
						"The Copilot Node executable must be an absolute path.",
					);
				return executable;
			},
		));
	const cli = await findCopilot(environment);
	let connection: { path?: string; args?: string[] } = { path: cli };
	if (
		wrap ||
		(process.platform === "win32" && /\.(cmd|bat)$/i.test(cli ?? ""))
	) {
		const launcher = await queryLauncher(launch, "--launcher-location", signal);
		const executable = cli ?? (await getRuntime());
		if (!isAbsolute(launcher) || (wrap && !isAbsolute(wrap[0]))) {
			throw new Error(
				"Copilot and its launch wrapper must have absolute paths.",
			);
		}
		const command = executable.endsWith(".js")
			? [await getNode(), executable]
			: [executable];
		connection = {
			path: await getNode(),
			args: [launcher, "--launch-runtime", ...(wrap ?? []), ...command],
		};
	}
	const client = new sdk.CopilotClient({
		mode: "coding-agent",
		extensions: extensionSupport
			? {
					launchProvider: {
						async resolve({ modulePath }) {
							if (!isAbsolute(modulePath)) return {};
							// Copilot starts this bootstrap from its own runtime, including
							// when that runtime runs inside a Paseo launch wrapper.
							const bootstrap = resolve(
								dirname(await getRuntime()),
								"../../preloads/extension_bootstrap.mjs",
							);
							return {
								launch: {
									executable: await getNode(),
									args: [bootstrap],
									env: { EXTENSION_PATH: modulePath },
								},
							};
						},
					},
				}
			: undefined,
		runtime: sdk.RuntimeConnection.forSpawnedStdio({
			env: { ...environment },
			workingDirectory: cwd,
			...connection,
		}),
	});
	return { client, sdkPath: dirname(fileURLToPath(location)) };
}

export async function sessionExtensions(
	client: CopilotClient,
	sdkPath: string,
): Promise<NonNullable<CreateSessionOptions["extensions"]>> {
	await client.start();
	try {
		const { settings } = await client.rpc.user.settings.get();
		const preference = settings.extensions;
		const value = preference?.value;
		if (
			preference &&
			value &&
			typeof value === "object" &&
			!Array.isArray(value) &&
			value.enabled === true &&
			(!preference.isDefault || settings.experimental?.value === true)
		) {
			return { enabled: true, sdkPath };
		}
	} catch {
		// Copilot can still open a normal chat if its settings are unreadable.
		console.warn("Copilot SDK could not read standalone extension settings.");
	}
	return { enabled: false };
}
