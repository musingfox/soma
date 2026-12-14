import type { Choice } from "../../ports/agent.ts";
import { RECOMMENDED } from "./foreign.ts";

/** A button's label as its option has it, without the recommendation's mark `offered` puts on one. */
const bare = (label: string) => (label.startsWith(RECOMMENDED) ? label.slice(RECOMMENDED.length) : label).trim();

/**
 * The button a reply's text names, among `options` in the order the item's message shows them: its position, 1 being
 * the top button (the recommended one, when there is one), or exactly its label without the recommendation's mark.
 */
export function namedOption(options: readonly Choice[], text: string): Choice | undefined {
	const typed = text.trim();
	if (/^[1-9]\d*$/.test(typed)) return options[Number(typed) - 1];
	return options.find((option) => bare(option.label) === typed);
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
