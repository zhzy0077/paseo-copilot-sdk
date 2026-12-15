#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import crossSpawn from "cross-spawn";
import { fileURLToPath } from "node:url";

const [action, ...args] = process.argv.slice(2);
switch (action) {
	case "--sdk-version": {
		const sdk = import.meta.resolve("@microsoft/copilot-sdk");
		const manifest = JSON.parse(
			await readFile(new URL("../package.json", sdk), "utf8"),
		);
		console.log(manifest.version);
		break;
	}
	case "--sdk-location":
		console.log(import.meta.resolve("@microsoft/copilot-sdk"));
		break;
	case "--launcher-location":
		console.log(fileURLToPath(import.meta.url));
		break;
	case "--node-executable":
		console.log(process.execPath);
		break;
	case "--launch-runtime":
	case "--launch-wrapped": {
		const [executable, ...argv] = args;
		const child = crossSpawn(executable, argv, {
			stdio: "inherit",
			windowsHide: true,
		});
		const forwardSignal = (signal) => {
			if (!child.killed) child.kill(signal);
		};
		process.on("SIGTERM", forwardSignal);
		process.on("SIGINT", forwardSignal);
		child.once("error", (error) => {
			console.error(error.message);
			process.exitCode = 1;
		});
		child.once("close", (code) => {
			process.off("SIGTERM", forwardSignal);
			process.off("SIGINT", forwardSignal);
			process.exitCode = code ?? 1;
		});
		break;
	}
	default:
		console.error(
			"This executable locates or launches the Copilot SDK runtime for Paseo.",
		);
		process.exitCode = 1;
}
