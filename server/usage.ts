import { createHash } from "node:crypto";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import type { UsageSourceRegistration } from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import { connectSdk } from "./sdk.js";

const inputSchema = z.object({ account: z.string() });
const provider = "copilot-sdk";

function accountKey(host: string | undefined, login: string) {
	return createHash("sha256")
		.update(JSON.stringify([host ?? "github.com", login.toLowerCase()]))
		.digest("hex");
}

export function createUsageSource(): UsageSourceRegistration {
	const launches = new Map<string, ProviderLaunch>();
	return {
		id: provider,
		label: "Copilot SDK",
		provider,
		providers: [provider],
		input: inputSchema,
		async discover(scope) {
			if (
				!scope.launch ||
				(scope.kind === "session" && scope.provider !== provider)
			)
				return [];
			const launch =
				scope.kind === "session"
					? { ...scope.launch, env: { ...scope.launch.env, ...scope.env } }
					: scope.launch;
			if (launch.env.COPILOT_SDK_BASE_URL) return [];
			const { client } = await connectSdk(launch);
			try {
				const auth = await client.getAuthStatus();
				if (!auth.isAuthenticated || !auth.login) return [];
				const account = accountKey(auth.host, auth.login);
				launches.set(account, launch);
				return [
					{
						key: account,
						label: auth.login,
						harness: "Copilot SDK",
						provider,
						input: { account },
					},
				];
			} finally {
				await client.stop();
			}
		},
		async fetch(input) {
			const { account } = inputSchema.parse(input);
			const launch = launches.get(account);
			if (!launch)
				return {
					status: "unavailable",
					problem: {
						kind: "no_quota",
						detail: "Refresh Copilot SDK account discovery.",
					},
				};
			const { client } = await connectSdk(launch);
			try {
				const auth = await client.getAuthStatus();
				if (
					!auth.isAuthenticated ||
					!auth.login ||
					accountKey(auth.host, auth.login) !== account
				) {
					return {
						status: "unavailable",
						problem: {
							kind: "no_quota",
							detail: "The Copilot SDK account has changed or signed out.",
						},
					};
				}
				const { quotaSnapshots } = await client.rpc.account.getQuota({});
				const windows = Object.entries(quotaSnapshots).flatMap(
					([id, quota]) => {
						if (
							!quota ||
							quota.isUnlimitedEntitlement ||
							!Number.isFinite(quota.remainingPercentage)
						)
							return [];
						const label = id.replaceAll("_", " ");
						return [
							{
								id,
								label: label.charAt(0).toUpperCase() + label.slice(1),
								summary: id === "premium_interactions",
								remainingPct: quota.remainingPercentage,
								usedPct: 100 - quota.remainingPercentage,
								resetsAt: quota.resetDate,
							},
						];
					},
				);
				if (!windows.length) {
					return {
						status: "unavailable",
						problem: {
							kind: "no_quota",
							detail: "Copilot did not report a finite quota for this account.",
						},
					};
				}
				return { status: "available", windows };
			} finally {
				await client.stop();
			}
		},
	};
}
