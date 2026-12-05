import assert from "node:assert/strict";
import { test } from "node:test";
import { reportCopilotUsage } from "../server/usage.js";

test("uses the quota reset and exact remaining count from Copilot account metadata", () => {
	const usage = reportCopilotUsage({
		copilot_plan: "enterprise",
		quota_reset_date: "2027-01-01",
		quota_reset_date_utc: "2027-01-01T00:00:00.000Z",
		quota_snapshots: {
			premium_interactions: {
				entitlement: 1000,
				remaining: 987,
				percent_remaining: 99,
				timestamp_utc: "2026-12-05T00:00:00.000Z",
			},
		},
	});
	assert.deepEqual(usage, {
		status: "available",
		planLabel: "enterprise",
		windows: [
			{
				id: "premium_interactions",
				label: "Premium requests",
				resetsAt: "2027-01-01T00:00:00.000Z",
				usedPct: 1,
				remainingPct: 99,
			},
		],
		details: [
			{ id: "reset", label: "Quota reset", value: "2027-01-01" },
			{
				id: "premium_remaining",
				label: "Premium requests remaining",
				value: "987 / 1000",
			},
		],
	});
});
