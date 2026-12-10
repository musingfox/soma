import { z } from "zod";

/** A value's type as zod 3 named it in "Expected x, received y", for the values JSON parses to. */
function typeName(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	if (typeof value === "number" && Number.isNaN(value)) return "nan";
	return typeof value;
}

/** Allowed values as zod 3 listed them, quoting strings only: `'rex' | 'acp'`, `true | false`. */
const joinValues = (values: readonly unknown[], separator = " | ") =>
	values.map((value) => (typeof value === "string" ? `'${value}'` : String(value))).join(separator);

/**
 * zod 3's wording of the issues soma's schemas raise, for the messages soma builds from them, which zod 4 words
 * otherwise ("Expected string, received number" became "Invalid input: expected string, received number"). It is passed
 * to each parse whose issues reach the human, a log or a model, and never set globally: the ACP and MCP SDKs validate
 * with the same zod. A message the schema sets itself wins over this one; an issue left out keeps zod 4's wording.
 */
export const zod3Wording: z.core.$ZodErrorMap = (issue) => {
	switch (issue.code) {
		case "invalid_type":
			if (issue.input === undefined) return "Required";
			return `Expected ${issue.expected === "record" ? "object" : issue.expected}, received ${typeName(issue.input)}`;
		case "invalid_value":
			if (!(issue.inst instanceof z.ZodEnum))
				return `Invalid literal value, expected ${JSON.stringify(issue.values[0])}`;
			if (issue.input === undefined) return "Required";
			if (typeof issue.input !== "string")
				return `Expected ${joinValues(issue.values)}, received ${typeName(issue.input)}`;
			return `Invalid enum value. Expected ${joinValues(issue.values)}, received '${issue.input}'`;
		case "unrecognized_keys":
			return `Unrecognized key(s) in object: ${joinValues(issue.keys, ", ")}`;
		case "invalid_union":
			// A discriminated union names the discriminator's values when the input has none of them.
			return Array.isArray(issue.options)
				? `Invalid discriminator value. Expected ${joinValues(issue.options)}`
				: undefined;
		case "invalid_format":
			if (issue.format === "regex") return "Invalid";
			return issue.format === "guid" ? "Invalid uuid" : undefined;
		case "too_small":
			if (issue.origin === "string")
				return `String must contain ${issue.exact ? "exactly" : issue.inclusive ? "at least" : "over"} ${issue.minimum} character(s)`;
			if (issue.origin === "array")
				return `Array must contain ${issue.exact ? "exactly" : issue.inclusive ? "at least" : "more than"} ${issue.minimum} element(s)`;
			if (issue.origin === "number")
				return `Number must be ${issue.exact ? "exactly equal to " : issue.inclusive ? "greater than or equal to " : "greater than "}${issue.minimum}`;
			return undefined;
		case "too_big":
			if (issue.origin === "string")
				return `String must contain ${issue.exact ? "exactly" : issue.inclusive ? "at most" : "under"} ${issue.maximum} character(s)`;
			if (issue.origin === "array")
				return `Array must contain ${issue.exact ? "exactly" : issue.inclusive ? "at most" : "less than"} ${issue.maximum} element(s)`;
			if (issue.origin === "number")
				return `Number must be ${issue.exact ? "exactly" : issue.inclusive ? "less than or equal to" : "less than"} ${issue.maximum}`;
			return undefined;
		default:
			return undefined;
	}
};
