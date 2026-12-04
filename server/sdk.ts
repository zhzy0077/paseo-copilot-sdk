import { execCommand } from "@getpaseo/plugin/server";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const SDK_COMMAND = "paseo-copilot-sdk-runtime";

export async function connectSdk(
	launch: ProviderLaunch,
	environment = launch.env,
	cwd?: string,
) {
	const result = await execCommand(
		launch.command,
		[...launch.args, "--sdk-location"],
		{
			env: launch.env,
			timeout: 5000,
		},
	);
	const location = new URL(result.stdout.trim());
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
		}),
	});
	return { client, sdkPath: dirname(fileURLToPath(location)) };
}
