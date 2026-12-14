import { parseHTML } from "linkedom";
import { expect, test } from "vitest";
import {
	answerReply,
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

/** No item waits any more. */
const NOTHING = { prompts: [], foreign: [] };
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
	// No longer waiting, a prompt pressed here is left to the core's answer to the press, which closes it.
	expect(controller.open(NOTHING)).toEqual([]);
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

test("the items still waiting withdraw every prompt not among them, a job's or a foreign agent's", () => {
	const { controller } = prompts();
	const box = controller.offer(prompt);
	const other = controller.offer({ ...prompt, card: "other" });
	const theirs = controller.offer(foreign);
	const both = {
		prompts: [{ card: "fix-bug", fingerprint: "f1" }],
		foreign: [{ key: "a1b2c3d4e5f6", fingerprint: "f1" }],
	};
	expect(controller.open(both)).toEqual([other]);
	expect(waiting(box)).toBe(true);
	expect(waiting(theirs)).toBe(true);
	// Another fingerprint of the same card or agent is not that prompt.
	expect(
		controller.open({
			prompts: [{ card: "fix-bug", fingerprint: "f9" }],
			foreign: [{ key: "a1b2c3d4e5f6", fingerprint: "f9" }],
		}),
	).toEqual([box, theirs]);
	expect(buttons(box)).toEqual([[ELSEWHERE, true]]);
	expect(buttons(other)).toEqual([[ELSEWHERE, true]]);
	expect(buttons(theirs)).toEqual([[ELSEWHERE, true]]);
});

test("a prompt offered while it is not among the items still waiting is withdrawn at once", () => {
	const { controller } = prompts();
	controller.open({ prompts: [{ card: "fix-bug", fingerprint: "f1" }], foreign: [] });
	expect(waiting(controller.offer(prompt))).toBe(true);
	const gone = controller.offer({ ...prompt, fingerprint: "f2" });
	expect(buttons(gone)).toEqual([[ELSEWHERE, true]]);
	expect(buttons(controller.offer(foreign))).toEqual([[ELSEWHERE, true]]);
});

test("a prompt pressed here is left to the core's answer when the job moves on before it comes", () => {
	const { controller } = prompts();
	const box = controller.offer(prompt);
	press(box, 0);
	expect(controller.open(NOTHING)).toEqual([]);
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

/** Types `words` in the box's reply line and sends them. */
const replyIn = (box: Element, words: string) => {
	(box.querySelector(".reply input") as HTMLInputElement).value = words;
	box.querySelector(".reply")?.dispatchEvent(new Event("submit", { cancelable: true }));
};

test("a box with a reply line sends its words once, trimmed, as a press does, and a tap on it never lets the bubble go", () => {
	const replied: string[] = [];
	const box = renderChoices(
		options,
		() => {},
		document,
		(text: string) => replied.push(text),
	);
	const bubble = document.createElement("div");
	let bubbled = 0;
	bubble.append(box);
	bubble.addEventListener("click", () => bubbled++);
	box.querySelector(".reply input")?.dispatchEvent(new Event("click", { bubbles: true }));
	expect(bubbled).toBe(0);
	replyIn(box, " \n ");
	expect(replied).toEqual([]);
	replyIn(box, " 都不要 ");
	replyIn(box, "再一次");
	press(box, 0);
	expect(replied).toEqual(["都不要"]);
	expect((box.querySelector(".reply input") as HTMLInputElement).disabled).toBe(true);
	expect(waiting(box)).toBe(false);

	answerReply(box, { text: "沒有送出：這個項目只有 1 到 2 號按鈕", again: true }, document);
	expect(waiting(box)).toBe(true);
	expect((box.querySelector(".reply input") as HTMLInputElement).disabled).toBe(false);
	expect(box.querySelector(".reply-note")?.textContent).toBe("沒有送出：這個項目只有 1 到 2 號按鈕");
	replyIn(box, "1");
	expect(replied).toEqual(["都不要", "1"]);
	answerReply(box, { text: "已選：好" }, document);
	expect(buttons(box)).toEqual([["已選：好", true]]);
});

/** A prompt controller that takes replies, and the replies it gave out with the function answering each. */
function replying() {
	const sent: unknown[] = [];
	const replies: {
		target: unknown;
		text: string;
		answered: (message: { text: string; again?: boolean }) => Element[];
	}[] = [];
	const controller = createPrompts(
		(message) => {
			sent.push(message);
			return true;
		},
		document,
		(target, text, answered) => replies.push({ target, text, answered }),
	);
	return { controller, sent, replies };
}

test("a prompt's reply names it as the core gave it, holds every box of it, and outlives a lost socket and a job event", () => {
	const { controller, sent, replies } = replying();
	// Only what a reply's target holds is sent back, whatever else the core's options carry.
	const first = controller.offer({ ...prompt, options: prompt.options.map((each) => ({ ...each, hint: "x" })) });
	const second = controller.offer(prompt);
	replyIn(first, "改做別的");
	expect(replies.map(({ target, text }) => [target, text])).toEqual([[prompt, "改做別的"]]);
	press(second, 0);
	expect(sent).toEqual([]);
	expect(controller.lost()).toEqual([]);
	expect(controller.open(NOTHING)).toEqual([]);
	expect(replies[0]?.answered({ text: "已選：No，並送出你的回覆" })).toEqual([first, second]);
	expect(buttons(second)).toEqual([["已選：No，並送出你的回覆", true]]);
	// Closed, the prompt is no longer held here: the items still waiting leave its boxes as they are, and one offered
	// again is new, as after a press's answer.
	const both = {
		prompts: [{ card: "fix-bug", fingerprint: "f1" }],
		foreign: [{ key: "a1b2c3d4e5f6", fingerprint: "f1" }],
	};
	expect(controller.open(both)).toEqual([]);
	expect(waiting(controller.offer(prompt))).toBe(true);

	const other = controller.offer({ ...foreign, options: foreign.options.map((each) => ({ ...each, hint: "x" })) });
	replyIn(other, "1");
	expect(replies[1]?.target).toEqual(foreign);
});

test("a prompt's reply that sent nothing opens its boxes again, to a press or a job event", () => {
	const { controller, sent, replies } = replying();
	const box = controller.offer(prompt);
	replyIn(box, "9");
	expect(replies[0]?.answered({ text: "沒有送出", again: true })).toEqual([box]);
	expect(waiting(box)).toBe(true);
	press(box, 1);
	expect(sent).toEqual([{ type: "respond", card: "fix-bug", option: "2", fingerprint: "f1" }]);
});
