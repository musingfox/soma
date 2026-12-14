import { expect, test } from "vitest";
import { declineOf, isNumber, namedOption } from "../src/core/domain/reply.ts";

const offered = [
	{ id: "1", label: "建議：Yes" },
	{ id: "2", label: "Yes, and don't ask again" },
	{ id: "3", label: "No, and tell Claude what to do differently (esc)" },
];

test("a reply names a button by its position as shown, 1 at the top, or by its label in any case, mark or not", () => {
	expect(namedOption(offered, "1")).toBe(offered[0]);
	expect(namedOption(offered, " 3\n")).toBe(offered[2]);
	expect(namedOption(offered, "Yes")).toBe(offered[0]);
	expect(namedOption(offered, "yes")).toBe(offered[0]);
	expect(namedOption(offered, " YES ")).toBe(offered[0]);
	expect(namedOption(offered, "建議：Yes")).toBe(offered[0]);
	expect(namedOption(offered, "建議： yes")).toBe(offered[0]);
	expect(namedOption(offered, "yes, and DON'T ask again")).toBe(offered[1]);
	expect(namedOption(offered, "建議：Yes, and don't ask again")).toBe(offered[1]);
	expect(namedOption(offered, "4")).toBeUndefined();
	expect(namedOption(offered, "0")).toBeUndefined();
	expect(namedOption(offered, "1.")).toBeUndefined();
	expect(namedOption(offered, "選 1")).toBeUndefined();
	expect(namedOption(offered, "Yes please")).toBeUndefined();
});

test("a bare number is told apart from text, so one that is no button's position is refused", () => {
	expect(isNumber("4")).toBe(true);
	expect(isNumber(" 0 ")).toBe(true);
	expect(isNumber("12")).toBe(true);
	expect(isNumber("1.")).toBe(false);
	expect(isNumber("-1")).toBe(false);
	expect(isNumber("選 1")).toBe(false);
	expect(isNumber("")).toBe(false);
});

test("full-width digits and letters, and the mark with an ASCII colon, name a button as their plain forms do", () => {
	expect(namedOption(offered, "１")).toBe(offered[0]);
	expect(namedOption(offered, " ３ ")).toBe(offered[2]);
	expect(namedOption(offered, "Ｙｅｓ")).toBe(offered[0]);
	expect(namedOption(offered, "ｙｅｓ")).toBe(offered[0]);
	expect(namedOption(offered, "建議:Yes")).toBe(offered[0]);
	expect(namedOption(offered, "建議: yes")).toBe(offered[0]);
	expect(namedOption(offered, "建議：Ｙｅｓ")).toBe(offered[0]);
	expect(namedOption([{ id: "1", label: "建議:Ｙｅｓ" }], "yes")?.id).toBe("1");
	expect(namedOption(offered, "４")).toBeUndefined();
	expect(isNumber("４")).toBe(true);
	expect(isNumber("１２")).toBe(true);
	expect(isNumber("１.")).toBe(false);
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
