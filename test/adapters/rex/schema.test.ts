import { expect, test } from "vitest";
import { BlockEventSchema } from "../../../src/adapters/rex/schema.ts";

test("a block event without a payload has the shape of one", () => {
	expect(BlockEventSchema.safeParse({ block_id: "b-1", name: "closed" }).success).toBe(true);
});
