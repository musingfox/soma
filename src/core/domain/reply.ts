import type { Choice } from "../../ports/agent.ts";
import { RECOMMENDED } from "./foreign.ts";

/** A button's label as its option has it, without the recommendation's mark `offered` puts on one. */
const bare = (label: string) => {
	const trimmed = label.trim();
	return (trimmed.startsWith(RECOMMENDED) ? trimmed.slice(RECOMMENDED.length) : trimmed).trim();
};

/** A label as a reply names it: trimmed, with or without the recommendation's mark, in any case. */
const named = (label: string) => bare(label).toLowerCase();

/** Whether a reply's text is a bare number, which can only name a button by its position. */
export const isNumber = (text: string) => /^\d+$/.test(text.trim());

/**
 * The button a reply's text names, among `options` in the order the item's message shows them: its position, 1 being
 * the top button (the recommended one, when there is one), or its label, compared trimmed and in any case, with or
 * without the recommendation's mark. A number that is no button's position names none.
 */
export function namedOption(options: readonly Choice[], text: string): Choice | undefined {
	const typed = text.trim();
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
