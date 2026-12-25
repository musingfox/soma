// The options of a question soma asked, as buttons in the fox's bubble. A press says that option once: every button
// is disabled at once, and the question settles on the label the core says was chosen, here or on another interface.
// A blocked prompt's options are buttons too (`createPrompts`), answered through the core's respond and never resent.
// An item an agent waits on, a blocked prompt or a job's question, also takes words: a reply line under its buttons.
// An item no longer waiting, answered on another interface or moved past by its agent, is settled here too.
// A report's offer to open a given-back session again in rex is a button too (`createReopens`), answered through the
// core's reopen.

/**
 * A box of one button per option; the first press calls `onChoose` with the option's id, and later ones do nothing.
 * With `onReply`, a line under them takes words instead, as one press: `onReply` gets the text, trimmed.
 */
export function renderChoices(options, onChoose, doc = document, onReply) {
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
	if (onReply !== undefined) box.append(renderReply(box, onReply, doc));
	return box;
}

/** The reply line of `box`: its words go once, as a press does, and the box waits for their outcome. */
function renderReply(box, onReply, doc) {
	const form = doc.createElement("form");
	form.className = "reply";
	const field = doc.createElement("input");
	field.type = "text";
	field.placeholder = "寫回覆給 agent…";
	field.setAttribute("aria-label", "回覆給 agent");
	field.setAttribute("enterkeyhint", "send");
	const button = doc.createElement("button");
	button.type = "submit";
	button.textContent = "回覆";
	const note = doc.createElement("p");
	note.className = "reply-note";
	note.hidden = true;
	form.append(field, button, note);
	// A tap on the line must not let the bubble go.
	form.addEventListener("click", (event) => event.stopPropagation());
	// Enter while a phone's IME composes picks the word; it does not send.
	field.addEventListener("keydown", (event) => {
		if (event.key === "Enter" && event.isComposing) event.preventDefault();
	});
	form.addEventListener("submit", (event) => {
		event.preventDefault();
		const text = field.value.trim();
		if (text === "" || box.dataset.state) return;
		pressChoices(box);
		onReply(text);
	});
	return form;
}

/** Every button, and the reply line, disabled while a press is out; a box already pressed or settled is left as it is. */
function pressChoices(box) {
	if (box.dataset.state) return;
	box.dataset.state = "pressed";
	for (const each of box.querySelectorAll("button, input")) each.disabled = true;
}

/** A press that was not sent: the options take a press again, unless the question was settled meanwhile. */
export function reopenChoices(box) {
	if (box.dataset.state !== "pressed") return;
	delete box.dataset.state;
	for (const each of box.querySelectorAll("button, input")) each.disabled = false;
}

/**
 * The core's outcome of a reply from `box`: one that sent nothing and leaves the item waiting (`again`) opens the box
 * to a press or a reply again, its text under the line; any other closes it on its text.
 */
export function answerReply(box, { text, again = false }, doc = document) {
	if (!again) return closeChoices(box, text, doc);
	reopenChoices(box);
	const note = box.querySelector(".reply-note");
	if (note === null) return;
	note.textContent = text;
	note.hidden = false;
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

/** What an item's box shows once the item no longer waits without this page's press or reply, as Telegram says. */
export const ELSEWHERE = "已在別處處理";

/** The item of `box` no longer waits, and nothing of this page's is out on it: it closes on `ELSEWHERE`. */
export function withdrawChoices(box, doc = document) {
	closeChoices(box, ELSEWHERE, doc);
}
/** What it shows when this page's press may or may not have reached the agent; no second press is offered. */
export const PRESS_UNKNOWN = "不確定有沒有送出：出錯了，請到 agent 的畫面確認";
/** The most characters (Unicode code points) of a typed input the server takes. */
export const MAX_INPUT_CHARS = 100_000;

/**
 * The blocked prompts this page offers as buttons, by card and fingerprint, as the core gave them, or for a foreign
 * agent's prompt by its key and fingerprint. A press sends `{ type: "respond", card, option, fingerprint }`, or
 * `{ type: "respondForeign", key, option, fingerprint }`, through `send` once, which says whether the socket took it; a
 * press the socket did not take was not sent, so the box takes a press again. Nothing is resent: `respond` may type into
 * the agent before its answer is lost. Each method returns the boxes it closed, so the page can let their bubble go.
 * With `reply`, each box also takes words: `reply` gets the prompt as a reply's target, the text, and a function to
 * call with the core's outcome, which returns the prompt's boxes; the page resends it, since the core sends a reply once.
 * - `offer` makes the box for a notice's prompt choices.
 * - `open` takes the items still waiting, as the core's `items` gives them, and closes, with `ELSEWHERE`, every box
 *   of a prompt not among them, a job's or a foreign agent's, unless this page's press or reply on it is out: its
 *   answer says what became of it. A prompt `offer` makes a box for while it is not among the last of them is closed
 *   so at once.
 * - `shows` says whether a box of the prompt `choices` is open here, or this page answered it while it still waits: a
 *   press out or sent, or a reply sent, so a reconnect's replay of the item does not offer it a second time.
 * - `responded` closes the boxes of the pressed prompt with the core's answer: the label chosen, or the refusal's text.
 * - `lost` is the socket closing: every press still out may have reached the agent, so its boxes say `PRESS_UNKNOWN`.
 */
export function createPrompts(send, doc = document, reply) {
	/**
	 * By prompt: its card, fingerprint and boxes, the label of this page's press while it is out, and whether this page's
	 * reply is.
	 */
	const prompts = new Map();
	/** The prompts this page pressed or replied to, by key, until a refusal says nothing went or they no longer wait. */
	const answered = new Map();
	/** The items still waiting, as the core last gave them. */
	let waiting;
	const keyOf = ({ card, key, fingerprint }) => JSON.stringify([card ?? null, key ?? null, fingerprint]);
	const waits = ({ card, key, fingerprint }) =>
		waiting === undefined ||
		(card !== undefined
			? waiting.prompts.some((each) => each.card === card && each.fingerprint === fingerprint)
			: waiting.foreign.some((each) => each.key === key && each.fingerprint === fingerprint));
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
			const prompt = prompts.get(key) ?? {
				card,
				key: choices.key,
				fingerprint,
				boxes: [],
				pressed: undefined,
				replying: false,
			};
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
					answered.set(key, prompt);
					for (const each of prompt.boxes) pressChoices(each);
				},
				doc,
				reply &&
					((text) => {
						prompt.replying = true;
						answered.set(key, prompt);
						for (const each of prompt.boxes) pressChoices(each);
						reply(targetOf(choices), text, (message) => {
							if (message.again) prompt.replying = false;
							else if (prompts.get(key) === prompt) prompts.delete(key);
							for (const each of prompt.boxes) answerReply(each, message, doc);
							return prompt.boxes;
						});
					}),
			);
			// A prompt already pressed or replied to here, offered again, waits for the same answer.
			if (prompt.pressed !== undefined || prompt.replying) pressChoices(box);
			prompt.boxes.push(box);
			if (prompt.pressed === undefined && !prompt.replying && !waits(prompt)) close(key, ELSEWHERE);
			return box;
		},
		open(items) {
			waiting = items;
			const closed = [];
			for (const [key, prompt] of answered) if (!waits(prompt)) answered.delete(key);
			for (const [key, prompt] of prompts) {
				if (prompt.pressed !== undefined || prompt.replying || waits(prompt)) continue;
				closed.push(...close(key, ELSEWHERE));
			}
			return closed;
		},
		shows: (choices) => prompts.has(keyOf(choices)) || answered.has(keyOf(choices)),
		responded(message) {
			const key = keyOf(message);
			const pressed = prompts.get(key)?.pressed;
			if (pressed === undefined) return [];
			// A refusal sent nothing; one with no refusal may have.
			if (!message.sent && message.refusal !== undefined) answered.delete(key);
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
 * The offers to open a given-back session again in rex this page shows, by card and turn, as the core gave them. A press
 * sends `{ type: "reopen", card, turn }` through `send` once, which says whether the socket took it; a press the socket
 * did not take was not sent, so the box takes a press again. Every box of the offer waits for the core's answer. The
 * core opens one window per offer, whoever pressed, so a press is safe to make again and a lost one is never resent.
 * - `offer` makes the box for a notice's offer.
 * - `reopened` takes the core's answer to this page's press: one that opened nothing and leaves the offer standing
 *   (`again`) opens its boxes to a press again, any other closes them on its text. Returns the boxes it closed.
 * - `lost` is the socket closing: an offer pressed with no answer yet takes a press again.
 */
export function createReopens(send, doc = document) {
	/** By offer: its boxes, and whether this page's press on it is out. */
	const offers = new Map();
	const keyOf = ({ card, turn }) => JSON.stringify([card, turn]);
	const again = (offer) => {
		offer.pressed = false;
		for (const each of offer.boxes) reopenChoices(each);
	};
	return {
		offer({ reopen: card, turn, options }) {
			const key = keyOf({ card, turn });
			const offer = offers.get(key) ?? { boxes: [], pressed: false };
			offers.set(key, offer);
			const box = renderChoices(
				options,
				() => {
					if (!send({ type: "reopen", card, turn })) {
						reopenChoices(box);
						return;
					}
					offer.pressed = true;
					for (const each of offer.boxes) pressChoices(each);
				},
				doc,
			);
			if (offer.pressed) pressChoices(box);
			offer.boxes.push(box);
			return box;
		},
		reopened(message) {
			const offer = offers.get(keyOf(message));
			if (offer === undefined) return [];
			if (message.again) {
				again(offer);
				return [];
			}
			offers.delete(keyOf(message));
			for (const each of offer.boxes) closeChoices(each, message.text, doc);
			return offer.boxes;
		},
		lost() {
			for (const offer of offers.values()) if (offer.pressed) again(offer);
		},
	};
}

/** The item a reply to the prompt `choices` answers, as the core gave it. */
function targetOf({ card, foreign, key, fingerprint, options }) {
	const listed = options.map(({ id, label }) => ({ id, label }));
	return card !== undefined ? { card, fingerprint, options: listed } : { foreign, key, fingerprint, options: listed };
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
