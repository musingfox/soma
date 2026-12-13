import { parseHTML } from "linkedom";
import { expect, test } from "vitest";
import {
	answerShown,
	createPrompts,
	ELSEWHERE,
	PRESS_UNKNOWN,
	renderChoices,
	reopenChoices,
	settleChoices,
	waiting,
} from "../../../src/adapters/web/page/choices.js";

const { document, Event } = parseHTML("<!doctype html><html><body></body></html>");
const options = [
	{ id: "1", label: "好" },
	{ id: "2", label: "不用" },
];
const buttons = (box: Element) =>
	[...box.querySelectorAll("button")].map((button) => [button.textContent, (button as HTMLButtonElement).disabled]);
const press = (box: Element, index: number) =>
	box.querySelectorAll("button")[index]?.dispatchEvent(new Event("click", { bubbles: true }));

test("a question's options are one button each, and the first press says one option and disables them all", () => {
	const chosen: string[] = [];
	const box = renderChoices(options, (option: string) => chosen.push(option), document);
	let bubbled = 0;
	const bubble = document.createElement("div");
	bubble.append(box);
	bubble.addEventListener("click", () => bubbled++);
	expect(buttons(box)).toEqual([
		["好", false],
		["不用", false],
	]);
	expect(waiting(box)).toBe(true);

	press(box, 1);
	press(box, 0);
	expect(chosen).toEqual(["2"]);
	expect(buttons(box)).toEqual([
		["好", true],
		["不用", true],
	]);
	// The bubble's own tap, which lets it go, never sees a press.
	expect(bubbled).toBe(0);
	expect(waiting(box)).toBe(false);
});

test("a settled question shows one disabled button with the label said, and a press on it says nothing", () => {
	const chosen: string[] = [];
	const box = renderChoices(options, (option: string) => chosen.push(option), document);
	settleChoices(box, "不用", document);
	expect(buttons(box)).toEqual([["已選：不用", true]]);
	press(box, 0);
	expect(chosen).toEqual([]);
	expect(waiting(box)).toBe(false);
	expect(waiting(undefined)).toBe(false);
});

test("the answer of a turn that asked a question rings no more, and with no text shows no bubble", () => {
	expect(answerShown({ text: "", asked: true })).toEqual({ bubble: false, ring: false });
	expect(answerShown({ text: " \n", asked: true })).toEqual({ bubble: false, ring: false });
	expect(answerShown({ text: "想好再按。", asked: true })).toEqual({ bubble: true, ring: false });
	// A turn that asked nothing shows its answer and rings, an empty one too, as before.
	expect(answerShown({ text: "" })).toEqual({ bubble: true, ring: true });
	expect(answerShown({ text: "好" })).toEqual({ bubble: true, ring: true });
});

test("a press that was not sent opens the options to a press again; a settled question stays settled", () => {
	const chosen: string[] = [];
	const box = renderChoices(options, (option: string) => chosen.push(option), document);
	press(box, 0);
	reopenChoices(box);
	expect(buttons(box)).toEqual([
		["好", false],
		["不用", false],
	]);
	expect(waiting(box)).toBe(true);
	press(box, 1);
	expect(chosen).toEqual(["1", "2"]);

	settleChoices(box, "不用", document);
	reopenChoices(box);
	expect(buttons(box)).toEqual([["已選：不用", true]]);
});

const prompt = {
	card: "fix-bug",
	fingerprint: "f1",
	options: [
		{ id: "1", label: "Yes" },
		{ id: "2", label: "No" },
	],
};

/** A prompt controller whose socket takes a message while `open` says so, and the messages it took. */
function prompts(open = () => true) {
	const sent: unknown[] = [];
	const controller = createPrompts((message) => {
		if (!open()) return false;
		sent.push(message);
		return true;
	}, document);
	return { controller, sent };
}

test("a prompt's options are one button each; a press sends one respond with the core's card and fingerprint", () => {
	const { controller, sent } = prompts();
	const box = controller.offer(prompt);
	expect(buttons(box)).toEqual([
		["Yes", false],
		["No", false],
	]);
	expect(waiting(box)).toBe(true);
	press(box, 1);
	press(box, 0);
	expect(sent).toEqual([{ type: "respond", card: "fix-bug", option: "2", fingerprint: "f1" }]);
	expect(buttons(box)).toEqual([
		["Yes", true],
		["No", true],
	]);
	expect(waiting(box)).toBe(false);
});

const foreign = {
	foreign: "block:3f2b8c1e-6d4a-4f7e-9b2a-1c5d8e7f9a0b",
	key: "a1b2c3d4e5f6",
	fingerprint: "f1",
	options: [
		{ id: "2", label: "建議：No" },
		{ id: "1", label: "Yes" },
	],
};

test("a foreign agent's prompt is buttons in the core's order; a press sends one respondForeign with its key", () => {
	const { controller, sent } = prompts();
	const box = controller.offer(foreign);
	expect(buttons(box)).toEqual([
		["建議：No", false],
		["Yes", false],
	]);
	press(box, 0);
	press(box, 1);
	expect(sent).toEqual([{ type: "respondForeign", key: "a1b2c3d4e5f6", option: "2", fingerprint: "f1" }]);
	// A job event names a card, never a foreign prompt; the core's answer to the press closes it.
	expect(controller.job({ card: "fix-bug", state: "idle" })).toEqual([]);
	expect(controller.responded({ key: "a1b2c3d4e5f6", fingerprint: "f1", sent: true })).toEqual([box]);
	expect(buttons(box)).toEqual([["已選：建議：No", true]]);
});

test("two foreign agents at the same prompt are two prompts: the answer to one closes only its box", () => {
	const { controller, sent } = prompts();
	const box = controller.offer(foreign);
	const other = controller.offer({ ...foreign, foreign: "block:other", key: "0f0f0f0f0f0f" });
	press(other, 1);
	expect(sent).toEqual([{ type: "respondForeign", key: "0f0f0f0f0f0f", option: "1", fingerprint: "f1" }]);
	expect(waiting(box)).toBe(true);
	expect(controller.responded({ key: "0f0f0f0f0f0f", fingerprint: "f1", sent: true })).toEqual([other]);
	expect(waiting(box)).toBe(true);
});

test("a press the socket did not take was not sent, so the prompt takes a press again", () => {
	let open = false;
	const { controller, sent } = prompts(() => open);
	const box = controller.offer(prompt);
	press(box, 0);
	expect(sent).toEqual([]);
	expect(waiting(box)).toBe(true);
	open = true;
	press(box, 0);
	expect(sent).toEqual([{ type: "respond", card: "fix-bug", option: "1", fingerprint: "f1" }]);
});

test("the core's answer to the press closes the prompt: the label sent, or the refusal, never pressed again", () => {
	const { controller, sent } = prompts();
	const box = controller.offer(prompt);
	press(box, 1);
	expect(controller.responded({ card: "fix-bug", fingerprint: "f1", sent: true })).toEqual([box]);
	expect(buttons(box)).toEqual([["已選：No", true]]);

	const refused = controller.offer({ ...prompt, fingerprint: "f2" });
	press(refused, 0);
	const text = "沒有送出：提示已經變了";
	expect(controller.responded({ card: "fix-bug", fingerprint: "f2", sent: false, text })).toEqual([refused]);
	expect(buttons(refused)).toEqual([[text, true]]);
	press(refused, 0);
	expect(sent).toHaveLength(2);
	// An answer for a prompt not pressed here changes nothing.
	const other = controller.offer({ ...prompt, card: "other" });
	expect(controller.responded({ card: "other", fingerprint: "f1", sent: true })).toEqual([]);
	expect(waiting(other)).toBe(true);
});

test("a job event withdraws a card's prompts once its status is no longer that blocked fingerprint", () => {
	const { controller } = prompts();
	const box = controller.offer(prompt);
	const other = controller.offer({ ...prompt, card: "other" });
	expect(controller.job({ card: "fix-bug", state: "blocked", fingerprint: "f1" })).toEqual([]);
	expect(controller.job({ card: "other", state: "idle" })).toEqual([other]);
	expect(waiting(box)).toBe(true);
	expect(controller.job({ card: "fix-bug", state: "blocked", fingerprint: "f9" })).toEqual([box]);
	expect(buttons(box)).toEqual([[ELSEWHERE, true]]);
	expect(buttons(other)).toEqual([[ELSEWHERE, true]]);

	// Blocked with no fingerprint read is not that prompt either.
	const again = controller.offer({ ...prompt, fingerprint: "f3" });
	expect(controller.job({ card: "fix-bug", state: "blocked" })).toEqual([again]);
});

test("a prompt pressed here is left to the core's answer when the job moves on before it comes", () => {
	const { controller } = prompts();
	const box = controller.offer(prompt);
	press(box, 0);
	expect(controller.job({ card: "fix-bug", state: "working" })).toEqual([]);
	expect(controller.responded({ card: "fix-bug", fingerprint: "f1", sent: true })).toEqual([box]);
	expect(buttons(box)).toEqual([["已選：Yes", true]]);
});

test("a lost socket closes each prompt pressed and unanswered as outcome unknown, and nothing else", () => {
	const { controller, sent } = prompts();
	const box = controller.offer(prompt);
	const untouched = controller.offer({ ...prompt, card: "other" });
	press(box, 0);
	expect(controller.lost()).toEqual([box]);
	expect(buttons(box)).toEqual([[PRESS_UNKNOWN, true]]);
	expect(waiting(untouched)).toBe(true);
	press(box, 0);
	expect(controller.lost()).toEqual([]);
	// An answer that comes after does not change what the box says.
	expect(controller.responded({ card: "fix-bug", fingerprint: "f1", sent: true })).toEqual([]);
	expect(buttons(box)).toEqual([[PRESS_UNKNOWN, true]]);
	expect(sent).toHaveLength(1);
});

test("the same prompt offered twice is pressed once: a press disables both, and the answer closes both", () => {
	const { controller, sent } = prompts();
	const first = controller.offer(prompt);
	const second = controller.offer(prompt);
	press(first, 0);
	press(second, 1);
	expect(sent).toHaveLength(1);
	expect(waiting(second)).toBe(false);
	const third = controller.offer(prompt);
	expect(waiting(third)).toBe(false);
	expect(controller.responded({ card: "fix-bug", fingerprint: "f1", sent: true })).toEqual([first, second, third]);
	expect(buttons(second)).toEqual([["已選：Yes", true]]);
});
