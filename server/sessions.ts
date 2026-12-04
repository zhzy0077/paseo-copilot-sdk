import { execCommand } from "@getpaseo/plugin/server";
import type {
	ProviderInput,
	ProviderLaunch,
	ProviderPersistence,
	ProviderSessionSummary,
} from "@getpaseo/plugin/server/provider";
import type { CopilotClient } from "@microsoft/copilot-sdk";

type ListRequest = Extract<ProviderInput, { type: "sessions" }>;

export function cloudSessionId(persistence?: ProviderPersistence) {
	const data = persistence?.data;
	if (
		data &&
		typeof data === "object" &&
		!Array.isArray(data) &&
		typeof data.cloudSessionId === "string" &&
		data.cloudSessionId
	)
		return data.cloudSessionId;
	return undefined;
}

export async function githubRepository(launch: ProviderLaunch, cwd: string) {
	try {
		const { stdout } = await execCommand(
			"git",
			["remote", "get-url", "origin"],
			{
				cwd,
				env: launch.env,
				timeout: 5000,
			},
		);
		const origin = stdout
			.trim()
			.replace(/^git@github\.com:/iu, "ssh://git@github.com/");
		const url = new URL(origin);
		if (
			url.hostname.toLowerCase() !== "github.com" ||
			!["https:", "ssh:"].includes(url.protocol)
		)
			return undefined;
		const match = /^\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/u.exec(url.pathname);
		if (match) return `${match[1]}/${match[2]}`;
	} catch {
		// A non-Git workspace still has local Copilot sessions.
	}
	return undefined;
}

export async function cloudRepository(launch: ProviderLaunch, cwd: string) {
	const repository = await githubRepository(launch, cwd);
	if (!repository)
		throw new Error(
			"Cloud sessions need a workspace with a github.com origin.",
		);
	const [owner, name] = repository.split("/");
	let branch: string | undefined;
	try {
		const { stdout } = await execCommand(
			"git",
			["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
			{ cwd, env: launch.env, timeout: 5000 },
		);
		const upstream = stdout.trim();
		if (upstream.startsWith("origin/") && upstream.length > 7)
			branch = upstream.slice(7);
	} catch {
		// GitHub selects its default branch if the local branch has no origin upstream.
	}
	return { owner, name, branch };
}

export async function listCopilotSessions(
	client: CopilotClient,
	launch: ProviderLaunch,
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
	const repository = input.cwd
		? await githubRepository(launch, input.cwd)
		: undefined;
	if (input.cwd && repository) {
		try {
			const result = await client.rpc.sessions.list({
				source: "remote",
				filter: { repository },
			});
			for (const session of result.sessions) {
				if (
					!session.isRemote ||
					`${session.repository.owner}/${session.repository.name}`.toLowerCase() !==
						repository.toLowerCase()
				)
					continue;
				items.push({
					persistence: {
						version: 1,
						data: { cloudSessionId: session.sessionId },
					},
					cwd: input.cwd,
					title: session.name ?? session.summary,
					description: `GitHub Copilot cloud session in ${repository}`,
					updatedAt: session.modifiedTime,
				});
			}
		} catch (error) {
			// Local import stays available if GitHub's cloud service cannot be queried.
			console.warn(
				"Copilot SDK could not list cloud sessions",
				error instanceof Error ? error.name : "error",
			);
		}
	}
	const query = input.query?.trim().toLowerCase();
	return items
		.filter(
			(item) =>
				!query ||
				[
					item.cwd,
					item.title,
					item.description,
					cloudSessionId(item.persistence),
					item.persistence.data,
				].some(
					(value) =>
						typeof value === "string" && value.toLowerCase().includes(query),
				),
		)
		.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
		.slice(0, input.limit);
}
