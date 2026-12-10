import { expect, test } from "vitest";
import { z } from "zod";
import { zod3Wording } from "../src/zod-wording.ts";

// Each message is the one zod 3.25.76 gave for the same schema and input.
test.each<[string, z.ZodType, unknown, string]>([
	["a missing field", z.object({ a: z.string() }), {}, "Required"],
	["a wrong type", z.string(), 1, "Expected string, received number"],
	["an array for an object", z.object({}), [], "Expected object, received array"],
	["null for an object", z.object({}), null, "Expected object, received null"],
	["an array for a record", z.record(z.string(), z.string()), [], "Expected object, received array"],
	["NaN for a number", z.number(), Number.NaN, "Expected number, received nan"],
	[
		"an unknown enum value",
		z.enum(["rex", "acp"]),
		"herdr",
		"Invalid enum value. Expected 'rex' | 'acp', received 'herdr'",
	],
	["a number for an enum", z.enum(["rex", "acp"]), 1, "Expected 'rex' | 'acp', received number"],
	["a missing enum field", z.object({ a: z.enum(["rex", "acp"]) }), {}, "Required"],
	["a wrong string literal", z.literal("dispatch"), "x", 'Invalid literal value, expected "dispatch"'],
	["a wrong boolean literal", z.literal(true), 1, "Invalid literal value, expected true"],
	["unknown keys", z.object({}).strict(), { b: 1, c: 2 }, "Unrecognized key(s) in object: 'b', 'c'"],
	[
		"no discriminator",
		z.discriminatedUnion("ok", [z.object({ ok: z.literal(true) }), z.object({ ok: z.literal(false) })]),
		{ ok: 1 },
		"Invalid discriminator value. Expected true | false",
	],
	["no union branch", z.union([z.string(), z.number()]), null, "Invalid input"],
	["a regex miss", z.string().regex(/^\d+$/), "x", "Invalid"],
	["a uuid miss", z.guid(), "x", "Invalid uuid"],
	["a short string", z.string().min(1), "", "String must contain at least 1 character(s)"],
	["a long string", z.string().max(3), "abcd", "String must contain at most 3 character(s)"],
	["a short array", z.array(z.string()).min(1), [], "Array must contain at least 1 element(s)"],
	["a long array", z.array(z.string()).max(1), ["a", "b"], "Array must contain at most 1 element(s)"],
	["zero for a positive number", z.number().positive(), 0, "Number must be greater than 0"],
	["a number under its minimum", z.number().min(1), 0, "Number must be greater than or equal to 1"],
	["a number over its maximum", z.number().max(65535), 65536, "Number must be less than or equal to 65535"],
	["a number not under its bound", z.number().lt(5), 5, "Number must be less than 5"],
	["a message the schema sets", z.string().refine(() => false, "its own"), "x", "its own"],
])("%s reads as zod 3 worded it", (_name, schema, input, message) => {
	expect(schema.safeParse(input, { error: zod3Wording }).error?.issues.map((issue) => issue.message)).toEqual([
		message,
	]);
});

test("a union's branches are worded the same way", () => {
	const failed = z.union([z.number(), z.string()]).safeParse(null, { error: zod3Wording });

	expect(failed.error?.issues).toMatchObject([
		{
			message: "Invalid input",
			errors: [[{ message: "Expected number, received null" }], [{ message: "Expected string, received null" }]],
		},
	]);
});
