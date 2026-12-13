// The options of a question soma asked, as buttons in the fox's bubble. A press says that option once: every button
// is disabled at once, and the question settles on the label the core says was chosen, here or on another interface.
// A blocked prompt's options are buttons too (`createPrompts`), answered through the core's respond and never resent.

/** A box of one button per option; the first press calls `onChoose` with the option's id, and later ones do nothing. */
export function renderChoices(options, onChoose, doc = document) {
	const box = doc.createElement("div");
	box.className = "choices";
	for (const { id, label } of options) {
		const button = doc.createElement("button");
		button.type = "button";
		button.textContent = label;
		button.addEventListener("click", (event) => {
			// A tap on the bubble lets it go; a tap on an option must not.
			event.stopPropagation();
			if (box.dataset.state) return;
			pressChoices(box);
			onChoose(id);
		});
		box.append(button);
	}
	return box;
}

/** Every button disabled while a press is out; a box already pressed or settled is left as it is. */
function pressChoices(box) {
	if (box.dataset.state) return;
	box.dataset.state = "pressed";
	for (const each of box.querySelectorAll("button")) each.disabled = true;
}

/** A press that was not sent: the options take a press again, unless the question was settled meanwhile. */
export function reopenChoices(box) {
	if (box.dataset.state !== "pressed") return;
	delete box.dataset.state;
	for (const each of box.querySelectorAll("button")) each.disabled = false;
}

/** The question is answered: one disabled button with the label chosen. */
export function settleChoices(box, label, doc = document) {
	closeChoices(box, `已選：${label}`, doc);
}

/** The box takes no press any more: one disabled button saying why. */
function closeChoices(box, text, doc) {
	const button = doc.createElement("button");
	button.type = "button";
	button.disabled = true;
	button.textContent = text;
	box.replaceChildren(button);
	box.dataset.state = "said";
}

/** What a prompt's box shows once the prompt left the agent's screen without this page's press, as Telegram says. */
export const ELSEWHERE = "已在別處處理";
/** What it shows when this page's press may or may not have reached the agent; no second press is offered. */
export const PRESS_UNKNOWN = "不確定有沒有送出：出錯了，請到 agent 的畫面確認";

/**
 * The blocked prompts this page offers as buttons, by card and fingerprint, as the core gave them, or for a foreign
 * agent's prompt by its key and fingerprint. A press sends `{ type: "respond", card, option, fingerprint }`, or
 * `{ type: "respondForeign", key, option, fingerprint }`, through `send` once, which says whether the socket took it; a
 * press the socket did not take was not sent, so the box takes a press again. Nothing is resent: `respond` may type into
 * the agent before its answer is lost. Each method returns the boxes it closed, so the page can let their bubble go.
 * - `offer` makes the box for a notice's prompt choices.
 * - `job` closes, with `ELSEWHERE`, every box of the card whose prompt is no longer the one on screen, unless this
 *   page's press on it is out: its answer says what became of it. A foreign agent's box names no card and stays.
 * - `responded` closes the boxes of the pressed prompt with the core's answer: the label chosen, or the refusal's text.
 * - `lost` is the socket closing: every press still out may have reached the agent, so its boxes say `PRESS_UNKNOWN`.
 */
export function createPrompts(send, doc = document) {
	/** By prompt: its card, fingerprint and boxes, and the label of this page's press while it is out. */
	const prompts = new Map();
	const keyOf = ({ card, key, fingerprint }) => JSON.stringify([card ?? null, key ?? null, fingerprint]);
	const close = (key, text) => {
		const prompt = prompts.get(key);
		prompts.delete(key);
		for (const box of prompt?.boxes ?? []) closeChoices(box, text, doc);
		return prompt?.boxes ?? [];
	};
	return {
		offer(choices) {
			const { card, fingerprint, options } = choices;
			const key = keyOf(choices);
			const prompt = prompts.get(key) ?? { card, fingerprint, boxes: [], pressed: undefined };
			prompts.set(key, prompt);
			const press = (option) =>
				card !== undefined
					? { type: "respond", card, option, fingerprint }
					: { type: "respondForeign", key: choices.key, option, fingerprint };
			const box = renderChoices(
				options,
				(option) => {
					if (!send(press(option))) {
						reopenChoices(box);
						return;
					}
					prompt.pressed = options.find((each) => each.id === option)?.label ?? option;
					for (const each of prompt.boxes) pressChoices(each);
				},
				doc,
			);
			// A prompt already pressed here, offered again, waits for the same answer.
			if (prompt.pressed !== undefined) pressChoices(box);
			prompt.boxes.push(box);
			return box;
		},
		job({ card, state, fingerprint }) {
			const closed = [];
			for (const [key, prompt] of prompts) {
				if (prompt.card !== card || prompt.pressed !== undefined) continue;
				if (state === "blocked" && fingerprint === prompt.fingerprint) continue;
				closed.push(...close(key, ELSEWHERE));
			}
			return closed;
		},
		responded(message) {
			const key = keyOf(message);
			const pressed = prompts.get(key)?.pressed;
			if (pressed === undefined) return [];
			return close(key, message.sent ? `已選：${pressed}` : message.text);
		},
		lost() {
			const closed = [];
			for (const [key, prompt] of prompts) if (prompt.pressed !== undefined) closed.push(...close(key, PRESS_UNKNOWN));
			return closed;
		},
	};
}

/**
 * What the page does with the answer to the human's words: a bubble, and a ring. A round that asked a question (`asked`)
 * rang with the question, which is the reply: its answer does not ring, and one with no text shows no bubble.
 */
export const answerShown = ({ text, asked = false }) => {
	const bubble = !asked || text.trim() !== "";
	return { bubble, ring: !asked };
};

/** Whether the box still waits for a press, so its bubble should not fade on its own. */
export const waiting = (box) => box !== undefined && !box.dataset.state;
