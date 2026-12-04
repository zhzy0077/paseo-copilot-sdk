import type {
	ProviderInput,
	ProviderSessionSummary,
} from "@getpaseo/plugin/server/provider";
import type { CopilotClient } from "@microsoft/copilot-sdk";

type ListRequest = Extract<ProviderInput, { type: "sessions" }>;

export async function listCopilotSessions(
	client: CopilotClient,
	input: ListRequest,
): Promise<ProviderSessionSummary[]> {
	const local = await client.listSessions(
		input.cwd ? { workingDirectory: input.cwd } : undefined,
	);
	const items = local.flatMap((session): ProviderSessionSummary[] => {
		const cwd = session.context?.workingDirectory;
		if (session.isRemote || !cwd) return [];
		return [
			{
				persistence: { version: 1, data: session.sessionId },
				cwd,
				title: session.summary,
				updatedAt: session.modifiedTime.toISOString(),
			},
		];
	});
	const query = input.query?.trim().toLowerCase();
	return items
		.filter(
			(item) =>
				!query ||
				[item.cwd, item.title, item.persistence.data].some(
					(value) =>
						typeof value === "string" && value.toLowerCase().includes(query),
				),
		)
		.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
		.slice(0, input.limit);
}
