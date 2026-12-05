import assert from "node:assert/strict";
import { test } from "node:test";
import { finishToolDetails, startToolDetail } from "../server/tool-details.js";

test("renders a Copilot file view with its inclusive line range and plain file contents", () => {
	const detail = startToolDetail({
		toolCallId: "read",
		toolName: "view",
		arguments: { path: "/work/sample.txt", view_range: [2, 3] },
	});
	assert.deepEqual(
		finishToolDetails(detail, {
			toolCallId: "read",
			success: true,
			result: {
				content: "needle\nomega",
				detailedContent: "\ndiff --git a/work/sample.txt b/work/sample.txt\n",
			},
		}),
		[
			{
				type: "read",
				filePath: "/work/sample.txt",
				offset: 2,
				limit: 2,
				content: "needle\nomega",
			},
		],
	);
});

test("preserves search kind, query and result across completion", () => {
	for (const [name, toolName] of [
		["rg", "grep"],
		["grep", "grep"],
		["glob", "glob"],
	] as const) {
		const detail = startToolDetail({
			toolCallId: "search",
			toolName: name,
			arguments: { pattern: "needle", output_mode: "content" },
		});
		assert.deepEqual(
			finishToolDetails(detail, {
				toolCallId: "search",
				success: true,
				result: { content: "sample.txt:needle" },
				toolTelemetry: { metrics: { file_count: 1, match_count: 2 } },
			}),
			[
				{
					type: "search",
					query: "needle",
					toolName,
					mode: "content",
					content: "sample.txt:needle",
					numFiles: 1,
					numMatches: 2,
				},
			],
		);
	}
});

test("maps each committed patch path to its own write or edit details", () => {
	const firstDiff =
		"diff --git a/work/old.txt b/work/old.txt\n--- a/work/old.txt\n+++ b/dev/null\n@@ -1 +0,0 @@\n-before";
	const secondDiff =
		"diff --git a/work/new.txt b/work/new.txt\n--- a/dev/null\n+++ b/work/new.txt\n@@ -0,0 +1 @@\n++++text";
	const detail = startToolDetail({
		toolCallId: "patch",
		toolName: "apply_patch",
		arguments:
			"*** Begin Patch\n*** Delete File: /work/old.txt\n*** Add File: /work/new.txt\n++++text\n*** End Patch",
	});
	assert.deepEqual(
		finishToolDetails(detail, {
			toolCallId: "patch",
			success: true,
			fileEdits: [
				{ path: "/work/old.txt", kind: "delete" },
				{ path: "/work/new.txt", kind: "create" },
			],
			result: {
				content: "Updated 2 files",
				detailedContent: `\n${firstDiff}\n${secondDiff}`,
			},
		}),
		[
			{ type: "edit", filePath: "/work/old.txt", unifiedDiff: firstDiff },
			{ type: "write", filePath: "/work/new.txt", content: "+++text" },
		],
	);
});

test("preserves shell streaming and keeps third-party tool input and output generic", () => {
	const detail = startToolDetail({
		toolCallId: "shell",
		toolName: "local_shell",
		arguments: { command: "pwd" },
	});
	assert.equal(detail.type, "shell");
	assert.deepEqual(
		finishToolDetails(
			{ ...detail, output: "/work\n" },
			{
				toolCallId: "shell",
				success: true,
				shellExecution: { exitCode: 0 },
				result: { content: "Finished" },
			},
		),
		[{ type: "shell", command: "pwd", output: "/work\n", exitCode: 0 }],
	);

	const input = { path: "/work" };
	const custom = startToolDetail({
		toolCallId: "mcp",
		toolName: "view",
		mcpServerName: "test",
		arguments: input,
	});
	assert.deepEqual(
		finishToolDetails(custom, {
			toolCallId: "mcp",
			success: true,
			result: { content: "Custom result" },
		}),
		[{ type: "unknown", input, output: "Custom result" }],
	);
});
