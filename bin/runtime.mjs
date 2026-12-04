#!/usr/bin/env node
// Resolve from the installation that owns the SDK and its native runtime files.
if (process.argv[2] !== "--sdk-location") {
	console.error(
		"This executable locates the Copilot SDK for the Paseo provider plugin.",
	);
	process.exitCode = 1;
} else {
	console.log(import.meta.resolve("@microsoft/copilot-sdk"));
}
