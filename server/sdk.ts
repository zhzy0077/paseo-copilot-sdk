import { execCommand } from "@getpaseo/plugin/server";
import type {
	ProviderLaunch,
	ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import { dirname, isAbsolute } from "node:path";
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

async function wrappedRuntime(
	location: URL,
	launch: ProviderLaunch,
	wrap: NonNullable<Wrap>,
) {
	const launcher = await queryLauncher(launch, "--launcher-location");
	if (!isAbsolute(launcher) || !isAbsolute(wrap[0])) {
		throw new Error("Copilot and its launch wrapper must have absolute paths.");
	}
	// The pinned SDK uses these modules to resolve its packaged platform runtime.
	// Resolve from its installed file URL so both Git and directory installs use the same artifact.
	const artifacts: { ensureRuntimeBundle(version: string): Promise<string> } =
		await import(new URL("./runtimeArtifacts.js", location).href);
	const versions: { COPILOT_CLI_VERSION: string } = await import(
		new URL("./cliVersion.js", location).href
	);
	const runtime = await artifacts.ensureRuntimeBundle(
		versions.COPILOT_CLI_VERSION,
	);
	return {
		path: process.execPath,
		args: [launcher, "--launch-wrapped", ...wrap, runtime],
	};
}

export async function connectSdk(
	launch: ProviderLaunch,
	environment = launch.env,
	cwd?: string,
	wrap?: Wrap,
	signal?: AbortSignal,
) {
	const location = new URL(
		await queryLauncher(launch, "--sdk-location", signal),
	);
	if (location.protocol !== "file:")
		throw new Error("Copilot SDK location must be a local file.");
	const sdk: typeof import("@microsoft/copilot-sdk") = await import(
		location.href
	);
	const client = new sdk.CopilotClient({
		mode: "coding-agent",
		runtime: sdk.RuntimeConnection.forSpawnedStdio({
			env: { ...environment },
			workingDirectory: cwd,
			...(wrap ? await wrappedRuntime(location, launch, wrap) : {}),
		}),
	});
	return { client, sdkPath: dirname(fileURLToPath(location)) };
}
