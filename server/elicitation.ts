import { randomUUID } from "node:crypto";
import type {
	ProviderPermissionRequest,
	ProviderPermissionResponse,
} from "@getpaseo/plugin/server/provider";
import type {
	ElicitationContext,
	ElicitationHandlerResult,
	ElicitationSchemaField,
	ElicitationFieldValue,
} from "@microsoft/copilot-sdk";

type Ask = (
	request: Omit<ProviderPermissionRequest, "id">,
) => Promise<ProviderPermissionResponse>;
type Choice = { label: string; value: string; description: string };

function choicesFor(field: ElicitationSchemaField): Choice[] {
	let values: Array<{ value: string; label: string }> = [];
	if (field.type === "boolean") {
		values = [
			{ value: "true", label: "Yes" },
			{ value: "false", label: "No" },
		];
	} else if (field.type === "string" && "enum" in field) {
		values = field.enum.map((value, index) => ({
			value,
			label: field.enumNames?.[index] ?? value,
		}));
	} else if (field.type === "string" && "oneOf" in field) {
		values = field.oneOf.map(({ const: value, title }) => ({
			value,
			label: title,
		}));
	} else if (field.type === "array") {
		values =
			"enum" in field.items
				? field.items.enum.map((value) => ({ value, label: value }))
				: field.items.anyOf.map(({ const: value, title }) => ({
						value,
						label: title,
					}));
	}

	const used = new Set<string>();
	return values.map(({ label, value }) => {
		// Paseo flattens multi-select labels with ", ". Keep that separator out of any one label.
		const base = label.replaceAll(", ", ",\u202f") || "(empty)";
		let unique = base;
		for (let suffix = 2; used.has(unique); suffix += 1)
			unique = `${base} (${suffix})`;
		used.add(unique);
		return { label: unique, value, description: "" };
	});
}

function parseAnswer(
	field: ElicitationSchemaField,
	choices: Choice[],
	answer: string,
): ElicitationFieldValue {
	if (field.type === "array") {
		const labels = answer ? answer.split(", ") : [];
		const values = labels.map(
			(label) => choices.find((choice) => choice.label === label)?.value,
		);
		if (
			values.length < (field.minItems ?? 0) ||
			values.length > (field.maxItems ?? Infinity) ||
			new Set(values).size !== values.length ||
			values.some((value) => value === undefined)
		) {
			throw new Error("Choose a valid number of listed options.");
		}
		return values as string[];
	}

	if (choices.length) {
		const value = choices.find((choice) => choice.label === answer)?.value;
		if (value === undefined)
			throw new Error("Choose one of the listed options.");
		return field.type === "boolean" ? value === "true" : value;
	}

	if (field.type === "number" || field.type === "integer") {
		const value = Number(answer);
		if (
			!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/u.test(answer.trim()) ||
			!Number.isFinite(value) ||
			(field.type === "integer" && !Number.isInteger(value)) ||
			value < (field.minimum ?? -Infinity) ||
			value > (field.maximum ?? Infinity)
		) {
			throw new Error("Enter a number in the requested range.");
		}
		return value;
	}

	if (
		field.type !== "string" ||
		"enum" in field ||
		"oneOf" in field ||
		answer.length < (field.minLength ?? 0) ||
		answer.length > (field.maxLength ?? Infinity)
	) {
		throw new Error("Enter text that meets the requested length.");
	}
	if (field.format === "email" && !/^\S+@\S+\.\S+$/u.test(answer))
		throw new Error("Enter an email address.");
	if (field.format === "uri") new URL(answer);
	if (
		field.format === "date" &&
		(!/^\d{4}-\d{2}-\d{2}$/u.test(answer) ||
			!Number.isFinite(Date.parse(answer)) ||
			new Date(answer).toISOString().slice(0, 10) !== answer)
	)
		throw new Error("Enter a calendar date in YYYY-MM-DD format.");
	if (
		field.format === "date-time" &&
		(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/iu.test(
			answer,
		) ||
			!Number.isFinite(Date.parse(answer)))
	)
		throw new Error("Enter a date and time with a time zone.");
	return answer;
}

export async function handleElicitation(
	request: ElicitationContext,
	ask: Ask,
): Promise<ElicitationHandlerResult> {
	const title = request.elicitationSource
		? `Input requested by ${request.elicitationSource}`
		: "Copilot needs input";
	if (request.mode === "url") {
		if (!request.url || !/^https?:\/\//iu.test(request.url))
			return { action: "decline" };
		const response = await ask({
			name: "mcp_url",
			kind: "other",
			title,
			description: `${request.message}\n\n${request.url}`,
			actions: [
				{ id: "acknowledge", label: "Continue", behavior: "allow" },
				{ id: "decline", label: "Decline", behavior: "deny" },
			],
		});
		return { action: response.behavior === "allow" ? "accept" : "decline" };
	}

	if (!request.requestedSchema) return { action: "cancel" };
	const fields = Object.entries(request.requestedSchema.properties ?? {}).map(
		([key, field], index) => ({
			key,
			field,
			header: `Field ${index + 1}`,
			choices: choicesFor(field),
			required: request.requestedSchema?.required?.includes(key) ?? false,
		}),
	);
	if (!fields.length) {
		const response = await ask({
			name: "mcp_confirm",
			kind: "other",
			title,
			description: request.message,
		});
		return response.behavior === "allow"
			? { action: "accept", content: {} }
			: { action: "decline" };
	}

	const id = request.requestId ?? randomUUID();
	let description = request.message;
	for (;;) {
		const response = await ask({
			name: "ask_user",
			kind: "question",
			title,
			description,
			input: {
				questions: fields.map(({ key, field, header, choices, required }) => ({
					id: `${id}:${header}`,
					header,
					question: [field.title ?? key, field.description]
						.filter(Boolean)
						.join("\n"),
					options: choices.map(({ label, description }) => ({
						label,
						description,
					})),
					multiSelect: field.type === "array",
					allowOther: choices.length === 0 && field.type !== "array",
					allowEmpty:
						!required ||
						(field.type === "array" && !field.minItems) ||
						(field.type === "string" &&
							"minLength" in field &&
							field.minLength === 0),
				})),
			},
		});
		if (response.behavior !== "allow") return { action: "decline" };
		const answers = response.updatedInput?.answers;
		if (!answers || typeof answers !== "object" || Array.isArray(answers))
			return { action: "cancel" };
		try {
			const entries: Array<[string, ElicitationFieldValue]> = [];
			for (const { key, field, header, choices, required } of fields) {
				const answer = answers[header];
				if ((answer === undefined || answer === "") && !required) continue;
				if (typeof answer !== "string")
					throw new Error(`${field.title ?? key} requires an answer.`);
				entries.push([key, parseAnswer(field, choices, answer)]);
			}
			return { action: "accept", content: Object.fromEntries(entries) };
		} catch (error) {
			description = `${request.message}\n\n${error instanceof Error ? error.message : "Check the form values."}`;
		}
	}
}
