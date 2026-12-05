import { createHash } from "node:crypto";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import {
	type UsageDetail,
	type UsageReport,
	type UsageSourceRegistration,
	windowFromUsedPct,
} from "@getpaseo/plugin/server/usage";
import type { CopilotClient } from "@microsoft/copilot-sdk";
import { z } from "zod";
import { connectSdk } from "./sdk.js";

const inputSchema = z.object({ account: z.string() });
const provider = "copilot-sdk";

function accountKey(host: string | undefined, login: string) {
	return createHash("sha256")
		.update(JSON.stringify([host ?? "github.com", login.toLowerCase()]))
		.digest("hex");
}

type CurrentAuth = NonNullable<
	Awaited<
		ReturnType<CopilotClient["rpc"]["account"]["getCurrentAuth"]>
	>["authInfo"]
>;
type CopilotUser = NonNullable<
	Extract<CurrentAuth, { copilotUser?: unknown }>["copilotUser"]
>;

function usedPct(remainingPct: number) {
	return Math.max(0, Math.min(100, 100 - remainingPct));
}

export function reportCopilotUsage(user: CopilotUser): UsageReport {
	const reset = user.quota_reset_date;
	const details: UsageDetail[] = reset
		? [{ id: "reset", label: "Quota reset", value: reset }]
		: [];
	const premium = user.quota_snapshots?.premium_interactions;
	const windows = [];
	if (premium && !premium.unlimited && premium.entitlement !== -1) {
		if (
			typeof premium.percent_remaining === "number" &&
			Number.isFinite(premium.percent_remaining)
		) {
			windows.push(
				windowFromUsedPct({
					id: "premium_interactions",
					label: "Premium requests",
					utilizationPct: usedPct(premium.percent_remaining),
					resetsAt: user.quota_reset_date_utc || reset,
				}),
			);
		}
		if (
			typeof premium.remaining === "number" &&
			typeof premium.entitlement === "number"
		) {
			details.push({
				id: "premium_remaining",
				label: "Premium requests remaining",
				value: `${Math.max(0, premium.remaining)} / ${premium.entitlement}`,
			});
		}
	}
	return {
		status: "available",
		planLabel: user.copilot_plan || undefined,
		windows,
		details,
	};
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
				const { authInfo } = await client.rpc.account.getCurrentAuth();
				const user =
					authInfo && "copilotUser" in authInfo
						? authInfo.copilotUser
						: undefined;
				if (user) return reportCopilotUsage(user);

				// Some SDK snapshots expose their observation time as resetDate.
				const { quotaSnapshots } = await client.rpc.account.getQuota({});
				const windows = Object.entries(quotaSnapshots).flatMap(
					([id, quota]) => {
						if (
							!quota ||
							quota.isUnlimitedEntitlement ||
							!Number.isFinite(quota.remainingPercentage)
						)
							return [];
						return [
							windowFromUsedPct({
								id,
								label:
									id === "premium_interactions"
										? "Premium requests"
										: id.replaceAll("_", " "),
								utilizationPct: usedPct(quota.remainingPercentage),
							}),
						];
					},
				);
				return windows.length
					? { status: "available", windows }
					: {
							status: "unavailable",
							problem: {
								kind: "no_quota",
								detail:
									"Copilot did not report a finite quota for this account.",
							},
						};
			} finally {
				await client.stop();
			}
		},
	};
}
