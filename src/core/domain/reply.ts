import type { Choice } from "../../ports/agent.ts";
import { RECOMMENDED } from "./foreign.ts";

/**
 * Text as a reply is read: NFKC-normalised, so full-width digits and letters, which a Chinese input method may give,
 * read as their ASCII forms, and trimmed.
 */
const normal = (text: string) => text.normalize("NFKC").trim();

/** The recommendation's mark as `normal` reads it: its full-width colon is an ASCII one, as a typed ASCII colon is. */
const MARK = normal(RECOMMENDED);

/** A button's label as its option has it, without the recommendation's mark `offered` puts on one. */
const bare = (label: string) => {
	const read = normal(label);
	return (read.startsWith(MARK) ? read.slice(MARK.length) : read).trim();
};

/**
 * A label as a reply names it: NFKC-normalised and trimmed, with or without the recommendation's mark, its colon
 * full-width or ASCII, in any case.
 */
const named = (label: string) => bare(label).toLowerCase();

/** Whether a reply's text is a bare number, full-width digits too, which can only name a button by its position. */
export const isNumber = (text: string) => /^\d+$/.test(normal(text));

/**
 * The button a reply's text names, among `options` in the order the item's message shows them: its position, 1 being
 * the top button (the recommended one, when there is one), or its label, compared as `named` reads both. A number that
 * is no button's position names none.
 */
export function namedOption(options: readonly Choice[], text: string): Choice | undefined {
	const typed = normal(text);
	if (isNumber(typed)) return options[Number(typed) - 1];
	return options.find((option) => named(option.label) === named(typed));
}

/**
 * A label that says no: claude's `No` and `No, and tell Claude what to do differently (esc)`, its plan prompts' `No,
 * keep planning`, and an agent side's `Reject`, `Deny` or `Decline`, in any case. A label that only starts with those
 * letters, such as `Not now` or `Nothing`, does not.
 */
const SAYS_NO = /^(?:no|reject|deny|decline)\b/i;

/** The option that says no among `options`: the first whose label does (`SAYS_NO`), or none. */
export const declineOf = (options: readonly Choice[]): Choice | undefined =>
	options.find((option) => SAYS_NO.test(bare(option.label)));
