import { expect, test } from "vitest";
import { declineOf, namedOption } from "../src/core/domain/reply.ts";

const offered = [
	{ id: "1", label: "建議：Yes" },
	{ id: "2", label: "Yes, and don't ask again" },
	{ id: "3", label: "No, and tell Claude what to do differently (esc)" },
];

test("a reply names a button by its position as shown, 1 at the top, or by its exact label without the mark", () => {
	expect(namedOption(offered, "1")).toBe(offered[0]);
	expect(namedOption(offered, " 3\n")).toBe(offered[2]);
	expect(namedOption(offered, "Yes")).toBe(offered[0]);
	expect(namedOption(offered, "Yes, and don't ask again")).toBe(offered[1]);
	expect(namedOption(offered, "建議：Yes")).toBeUndefined();
	expect(namedOption(offered, "yes")).toBeUndefined();
	expect(namedOption(offered, "4")).toBeUndefined();
	expect(namedOption(offered, "0")).toBeUndefined();
	expect(namedOption(offered, "1.")).toBeUndefined();
	expect(namedOption(offered, "選 1")).toBeUndefined();
});

test("the option that says no is the first whose label starts with No, Reject, Deny or Decline as a word", () => {
	expect(declineOf(offered)).toBe(offered[2]);
	expect(declineOf([{ id: "1", label: "建議：No" }])?.id).toBe("1");
	expect(
		declineOf([
			{ id: "1", label: "Yes, enter plan mode" },
			{ id: "2", label: "No, keep planning" },
		])?.id,
	).toBe("2");
	expect(
		declineOf([
			{ id: "1", label: "Allow" },
			{ id: "2", label: "Reject" },
		])?.id,
	).toBe("2");
	expect(declineOf([{ id: "1", label: "deny" }])?.id).toBe("1");
	expect(declineOf([{ id: "1", label: "Decline" }])?.id).toBe("1");
	expect(
		declineOf([
			{ id: "1", label: "Not now" },
			{ id: "2", label: "Nothing" },
			{ id: "3", label: "None" },
		]),
	).toBe(undefined);
	expect(
		declineOf([
			{ id: "1", label: "Postgres" },
			{ id: "2", label: "Say no to all" },
		]),
	).toBeUndefined();
	expect(declineOf([])).toBeUndefined();
});
