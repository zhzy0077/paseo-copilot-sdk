import type { ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";
import type { SessionEvent } from "@microsoft/copilot-sdk";

type ToolStart = Extract<
	SessionEvent,
	{ type: "tool.execution_start" }
>["data"];
type ToolComplete = Extract<
	SessionEvent,
	{ type: "tool.execution_complete" }
>["data"];

function objectFields(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function isLineNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function startToolDetail(event: ToolStart): ProviderToolCallDetail {
	const {
		toolName,
		arguments: input,
		mcpServerName,
		mcpConfigServerName,
		mcpToolName,
	} = event;
	const args =
		input && typeof input === "object" && !Array.isArray(input) ? input : {};
	const fallback = {
		type: "unknown" as const,
		input: input ?? null,
		output: null,
	};
	if (mcpServerName || mcpConfigServerName || mcpToolName) return fallback;

	const path =
		typeof args.path === "string" && args.path ? args.path : undefined;
	const pattern = typeof args.pattern === "string" ? args.pattern : args.query;
	switch (toolName) {
		case "bash":
		case "powershell":
		case "local_shell":
		case "shell":
			if (typeof args.command === "string")
				return { type: "shell", command: args.command };
			break;
		case "view": {
			if (!path) break;
			const [start, end] = Array.isArray(args.view_range)
				? args.view_range
				: [];
			return {
				type: "read",
				filePath: path,
				offset: isLineNumber(start) ? start : undefined,
				limit:
					isLineNumber(start) && isLineNumber(end) && end >= start
						? end - start + 1
						: undefined,
			};
		}
		case "rg":
		case "grep":
		case "glob":
		case "web_search":
			if (typeof pattern === "string") {
				const mode = args.output_mode;
				return {
					type: "search",
					toolName: toolName === "rg" ? "grep" : toolName,
					query: pattern,
					mode:
						mode === "content" ||
						mode === "files_with_matches" ||
						mode === "count"
							? mode
							: undefined,
				};
			}
			break;
		case "create":
			if (path)
				return {
					type: "write",
					filePath: path,
					content:
						typeof args.file_text === "string" ? args.file_text : undefined,
				};
			break;
		case "edit":
			if (path)
				return {
					type: "edit",
					filePath: path,
					oldString:
						typeof args.old_str === "string" ? args.old_str : undefined,
					newString:
						typeof args.new_str === "string" ? args.new_str : undefined,
				};
			break;
		case "apply_patch": {
			const patch = typeof input === "string" ? input : args.patch;
			if (typeof patch !== "string") break;
			const files = [
				...patch.matchAll(/^\*\*\* (Add|Update|Delete) File: (.+)\r?$/gm),
			];
			const file = files.length === 1 ? files[0] : undefined;
			if (file) return { type: "edit", filePath: file[2].trimEnd() };
			break;
		}
		case "web_fetch":
			if (typeof args.url === "string" && args.url)
				return { type: "fetch", url: args.url };
			break;
		case "task":
			return {
				type: "sub_agent",
				subAgentType:
					typeof args.agent_type === "string" ? args.agent_type : undefined,
				description:
					typeof args.description === "string" ? args.description : undefined,
				log: "",
			};
		case "read_bash":
		case "stop_bash":
		case "list_bash":
			return {
				type: "plain_text",
				icon: "square_terminal",
				label:
					toolName === "list_bash"
						? "List shell sessions"
						: `${toolName === "read_bash" ? "Read" : "Stop"} shell ${args.shellId ?? ""}`.trimEnd(),
			};
		case "read_agent":
		case "write_agent":
		case "list_agents":
			return {
				type: "plain_text",
				label: {
					read_agent: "Read subagent",
					write_agent: "Message subagent",
					list_agents: "List subagents",
				}[toolName],
				text: typeof args.message === "string" ? args.message : undefined,
			};
		case "skill":
			if (typeof args.skill === "string")
				return { type: "plain_text", label: `Skill: ${args.skill}` };
			break;
	}
	return fallback;
}

export function finishToolDetails(
	detail: ProviderToolCallDetail,
	event: ToolComplete,
): ProviderToolCallDetail[] {
	const { result, shellExecution, toolTelemetry } = event;
	const output = result?.detailedContent ?? result?.content;
	if (event.fileEdits?.length) {
		const diffs = output?.trimStart().split(/\r?\n(?=diff --git )/);
		return event.fileEdits.map(({ path, kind }) => {
			const diff =
				diffs?.find((section) =>
					section
						.split(/\r?\n/)
						.some((line) =>
							["--- a", "+++ b"].some(
								(prefix) =>
									line === `${prefix}${path}` || line === `${prefix}/${path}`,
							),
						),
				) ??
				(event.fileEdits?.length === 1 &&
				output?.trimStart().startsWith("diff --git ")
					? output
					: undefined);
			if (kind === "create") {
				if (detail.type === "write") return { ...detail, filePath: path };
				if (diff) {
					const lines = diff.split(/\r?\n/);
					const firstHunk = lines.findIndex((line) => line.startsWith("@@ "));
					if (firstHunk >= 0) {
						const content = lines
							.slice(firstHunk + 1)
							.filter((line) => line.startsWith("+"))
							.map((line) => line.slice(1))
							.join("\n");
						return { type: "write", filePath: path, content };
					}
				}
				return { type: "write", filePath: path };
			}
			return {
				...(detail.type === "edit" ? detail : { type: "edit" as const }),
				filePath: path,
				unifiedDiff: diff,
			};
		});
	}
	switch (detail.type) {
		case "shell":
			return [
				{
					...detail,
					output: detail.output ?? output,
					exitCode: shellExecution?.exitCode,
				},
			];
		case "read":
			if (objectFields(toolTelemetry?.properties).viewType === "directory")
				return [
					{
						type: "plain_text",
						label: `List ${detail.filePath}`,
						text: result?.content,
						icon: "eye",
					},
				];
			return [
				{
					...detail,
					content: output?.trimStart().startsWith("diff --git ")
						? result?.content
						: output,
				},
			];
		case "search": {
			const { file_count: numFiles, match_count: numMatches } = objectFields(
				toolTelemetry?.metrics,
			);
			return [
				{
					...detail,
					content: output,
					numFiles: typeof numFiles === "number" ? numFiles : undefined,
					numMatches: typeof numMatches === "number" ? numMatches : undefined,
				},
			];
		}
		case "edit":
			return [
				{
					...detail,
					unifiedDiff: output?.trimStart().startsWith("diff --git ")
						? output
						: undefined,
				},
			];
		case "fetch":
			return [{ ...detail, result: output }];
		case "sub_agent":
			return [{ ...detail, log: output ?? detail.log }];
		case "plain_text":
			return [
				{
					...detail,
					text: [detail.text, output].filter(Boolean).join("\n\n") || undefined,
				},
			];
		case "unknown":
			return [{ ...detail, output: output ?? detail.output }];
		default:
			return [detail];
	}
}
