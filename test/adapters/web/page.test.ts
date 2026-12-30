import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

// page.js run as the browser runs it, under linkedom: the 3D house is a stub, the socket a fake whose sends are kept.
vi.mock("../../../src/adapters/web/page/scene.js", () => ({
	createHouse: () => ({
		setState: () => {},
		speak: () => {},
		setView: () => {},
		setMouth: () => {},
		setTempo: () => {},
		anchorOnScreen: () => ({ x: 100, y: 100 }),
		stats: () => ({ frames: 0 }),
		state: "idle",
		view: "3d",
	}),
}));

class FakeSocket {
	static all: FakeSocket[] = [];
	readonly sent: unknown[] = [];
	onopen?: () => void;
	onmessage?: (event: { data: string }) => void;
	onclose?: () => void;
	constructor() {
		FakeSocket.all.push(this);
	}
	send(text: string) {
		this.sent.push(JSON.parse(text));
	}
	open() {
		this.onopen?.();
	}
	receive(message: unknown) {
		this.onmessage?.({ data: JSON.stringify(message) });
	}
	close() {
		this.onclose?.();
	}
}

const html = readFileSync(new URL("../../../src/adapters/web/page/index.html", import.meta.url), "utf8");
const PROMPT = {
	card: "fix-bug",
	fingerprint: "f1",
	options: [
		{ id: "1", label: "Yes" },
		{ id: "2", label: "No" },
	],
};
const NOTICE = { type: "notice", kind: "question", text: "要讓它執行嗎？", loud: true, choices: PROMPT };

let document: Document;
beforeEach(async () => {
	vi.useFakeTimers();
	vi.resetModules();
	FakeSocket.all = [];
	const dom = parseHTML(html);
	document = dom.document as unknown as Document;
	const window = dom.window as unknown as Record<string, unknown>;
	window.matchMedia = () => ({ matches: true });
	(window.HTMLElement as typeof HTMLElement).prototype.animate = () => ({}) as Animation;
	vi.stubGlobal("window", window);
	vi.stubGlobal("document", document);
	vi.stubGlobal("location", { href: "http://127.0.0.1:8790/" });
	vi.stubGlobal("WebSocket", FakeSocket);
	await import("../../../src/adapters/web/page/page.js");
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

const socket = () => FakeSocket.all.at(-1) as FakeSocket;
const buttons = () =>
	[...document.querySelectorAll("#bubble-choices button")].map((each) => [
		each.textContent,
		(each as HTMLButtonElement).disabled,
	]);
const press = (index: number) =>
	document
		.querySelectorAll("#bubble-choices button")
		[index]?.dispatchEvent(new (document.defaultView as unknown as typeof globalThis).Event("click"));
const reconnect = () => {
	socket().close();
	vi.advanceTimersByTime(500);
	socket().open();
};

test("a prompt's notice shows its options in the bubble; a press sends one respond, and the answer settles it", () => {
	socket().open();
	socket().receive(NOTICE);
	expect(buttons()).toEqual([
		["Yes", false],
		["No", false],
		["回覆", false],
	]);
	press(1);
	press(0);
	expect(socket().sent).toEqual([{ type: "respond", card: "fix-bug", option: "2", fingerprint: "f1" }]);
	socket().receive({ type: "responded", card: "fix-bug", fingerprint: "f1", sent: true });
	expect(buttons()).toEqual([["已選：No", true]]);
});

test("a respond press is not resent after a reconnect, and its socket closing leaves its outcome unknown", () => {
	socket().open();
	socket().receive(NOTICE);
	press(0);
	const first = socket();
	expect(first.sent).toHaveLength(1);
	reconnect();
	expect(socket()).not.toBe(first);
	expect(socket().sent).toEqual([]);
	expect(buttons()).toEqual([["不確定有沒有送出：出錯了，請到 agent 的畫面確認", true]]);
	press(0);
	expect(socket().sent).toEqual([]);
	// Typed words are still resent after a reconnect, as before.
	(document.getElementById("text") as HTMLTextAreaElement).value = "hi";
	socket().close();
	document
		.getElementById("say")
		?.dispatchEvent(new (document.defaultView as unknown as typeof globalThis).Event("submit", { cancelable: true }));
	vi.advanceTimersByTime(1000);
	socket().open();
	expect(socket().sent).toEqual([{ type: "input", id: expect.stringMatching(/^[0-9a-f]{32}$/), text: "hi" }]);
});

const WAITING = { type: "items", prompts: [{ card: "fix-bug", fingerprint: "f1" }], foreign: [], questions: [] };
const NOTHING = { type: "items", prompts: [], foreign: [], questions: [] };

test("items that leave the prompt out withdraw its buttons and reply line; items with it leave them", () => {
	socket().open();
	socket().receive(NOTICE);
	socket().receive(WAITING);
	socket().receive({ type: "job", card: "fix-bug", state: "working" });
	expect(buttons()).toEqual([
		["Yes", false],
		["No", false],
		["回覆", false],
	]);
	socket().receive(NOTHING);
	expect(buttons()).toEqual([["已在別處處理", true]]);
	expect(replyLine()).toBeNull();
});

test("a refused press shows the refusal and takes no press again", () => {
	socket().open();
	socket().receive(NOTICE);
	press(0);
	const text = "沒有送出：agent 已經不在等回答";
	socket().receive({
		type: "responded",
		card: "fix-bug",
		fingerprint: "f1",
		sent: false,
		text,
		refusal: "not_blocked",
	});
	expect(buttons()).toEqual([[text, true]]);
	press(0);
	expect(socket().sent).toHaveLength(1);
});

const replyLine = () => document.querySelector("#bubble-choices .reply") as HTMLFormElement | null;
/** Types `words` in the shown bubble's reply line and sends them. */
const replyWith = (words: string) => {
	const line = replyLine();
	(line?.querySelector("input") as HTMLInputElement).value = words;
	line?.dispatchEvent(new (document.defaultView as unknown as typeof globalThis).Event("submit", { cancelable: true }));
};
const note = () => document.querySelector("#bubble-choices .reply-note") as HTMLElement | null;
const bubbleWords = () => document.getElementById("bubble-text")?.textContent;
const TARGET = { card: "fix-bug", fingerprint: "f1", options: PROMPT.options };

test("a prompt's bubble takes a reply: one reply message with the item, its buttons held while the job moves on", () => {
	socket().open();
	socket().receive(NOTICE);
	expect(buttons()).toEqual([
		["Yes", false],
		["No", false],
		["回覆", false],
	]);
	replyWith("  ");
	expect(socket().sent).toEqual([]);
	replyWith(" 改做別的 ");
	replyWith("再一次");
	press(0);
	expect(socket().sent).toEqual([
		{ type: "reply", id: expect.stringMatching(/^[0-9a-f]{32}$/), target: TARGET, text: "改做別的" },
	]);
	expect(buttons()).toEqual([
		["Yes", true],
		["No", true],
		["回覆", true],
	]);
	// The no the reply pressed moves the job on: the box waits for the reply's outcome, not `ELSEWHERE`.
	socket().receive(NOTHING);
	expect(buttons()).toHaveLength(3);
	const { id } = socket().sent[0] as { id: string };
	socket().receive({ type: "replied", id, text: "已選：No，你的回覆等 agent 停下來就送出", sent: true, pending: true });
	expect(buttons()).toEqual([["已選：No，你的回覆等 agent 停下來就送出", true]]);
	socket().receive({ type: "replied", id, text: "已選：No，並送出你的回覆", sent: true });
	expect(buttons()).toEqual([["已選：No，並送出你的回覆", true]]);
});

test("a reply is resent with its id after each reconnect until its outcome is final, and never after", () => {
	socket().open();
	socket().receive(NOTICE);
	replyWith("改做別的");
	const [message] = socket().sent as { id: string }[];
	reconnect();
	expect(socket().sent).toEqual([message]);
	socket().receive({
		type: "replied",
		id: message?.id,
		text: "已選：No，你的回覆等 agent 停下來就送出",
		sent: true,
		pending: true,
	});
	reconnect();
	expect(socket().sent).toEqual([message]);
	// The resend's answer, still pending, changes nothing.
	socket().receive({
		type: "replied",
		id: message?.id,
		text: "已選：No，你的回覆等 agent 停下來就送出",
		sent: true,
		pending: true,
	});
	socket().receive({ type: "replied", id: message?.id, text: "已選：No，並送出你的回覆", sent: true });
	reconnect();
	expect(socket().sent).toEqual([]);
	expect(buttons()).toEqual([["已選：No，並送出你的回覆", true]]);
});

test("a reply that sent nothing opens the item again, its reason under the line; a press then goes", () => {
	socket().open();
	socket().receive(NOTICE);
	replyWith("9");
	const { id } = socket().sent[0] as { id: string };
	const text = "沒有送出：這個項目只有 1 到 2 號按鈕";
	socket().receive({ type: "replied", id, text, sent: false, again: true });
	expect(buttons()).toEqual([
		["Yes", false],
		["No", false],
		["回覆", false],
	]);
	expect(note()?.textContent).toBe(text);
	expect(note()?.hidden).toBe(false);
	// The reply is over: not resent.
	reconnect();
	expect(socket().sent).toEqual([]);
	press(0);
	expect(socket().sent).toEqual([{ type: "respond", card: "fix-bug", option: "1", fingerprint: "f1" }]);
});

test("a 需要你 question with no options shows only a reply line, which answers it by its id", () => {
	socket().open();
	socket().receive({
		type: "notice",
		kind: "question",
		text: "要用哪個 server？",
		loud: true,
		reply: { question: "q1" },
	});
	expect(buttons()).toEqual([["回覆", false]]);
	replyWith("用 staging");
	expect(socket().sent).toEqual([
		{ type: "reply", id: expect.stringMatching(/^[0-9a-f]{32}$/), target: { question: "q1" }, text: "用 staging" },
	]);
	const { id } = socket().sent[0] as { id: string };
	socket().receive({ type: "said", question: "q1", label: "用 staging" });
	socket().receive({ type: "replied", id, text: "已送出你的回覆", sent: true });
	expect(buttons()).toEqual([["已送出你的回覆", true]]);
	// Shown in its own box, not in another bubble.
	expect(document.getElementById("bubble")?.dataset.head).toBe("問題");
});

test("a job's question with options takes a reply too; one soma's model asked does not", () => {
	socket().open();
	const options = [{ id: "1", label: "A" }];
	socket().receive({
		type: "notice",
		kind: "question",
		text: "選？",
		loud: true,
		choices: { question: "q2", options },
	});
	expect(replyLine()).toBeNull();
	press(0);
	socket().receive({ type: "said", question: "q2", label: "A" });
	vi.advanceTimersByTime(60_000);
	socket().receive({
		type: "notice",
		kind: "question",
		text: "選？",
		loud: true,
		choices: { question: "q3", options, job: "fix-bug" },
	});
	expect(replyLine()).not.toBeNull();
	replyWith("都不要");
	expect(socket().sent.at(-1)).toMatchObject({ type: "reply", target: { question: "q3" }, text: "都不要" });
	const { id } = socket().sent.at(-1) as { id: string };
	socket().receive({ type: "replied", id, text: "已送出你的回覆", sent: true });
	vi.advanceTimersByTime(60_000);
	// A foreign agent's turn end that asks takes words too.
	socket().receive({
		type: "notice",
		kind: "question",
		text: "要你回答：外部 agent w（session s）這一輪結束時在問你：「選？」",
		loud: true,
		choices: { question: "q4", options, foreignAgent: "0123456789ab" },
	});
	expect(replyLine()).not.toBeNull();
	replyWith("都要");
	expect(socket().sent.at(-1)).toMatchObject({ type: "reply", target: { question: "q4" }, text: "都要" });
});

test("a final outcome of a reply not shown here comes as a bubble of its own, once", () => {
	socket().open();
	const id = "0123456789abcdef0123456789abcdef";
	const text = "已選：No，但agent 已經不在了，你的回覆沒有送出";
	socket().receive({ type: "replied", id, text, sent: false });
	expect(bubbleWords()).toBe(text);
	expect(document.getElementById("bubble")?.className).toBe("bubble failure");
	vi.advanceTimersByTime(60_000);
	expect(document.getElementById("bubble")?.hidden).toBe(true);
	socket().receive({ type: "replied", id, text, sent: false });
	expect(document.getElementById("bubble")?.hidden).toBe(true);
});

test("words typed in the page's own input still go to soma as an input while an item's reply line is shown", () => {
	socket().open();
	socket().receive(NOTICE);
	(document.getElementById("text") as HTMLTextAreaElement).value = "你好";
	document
		.getElementById("say")
		?.dispatchEvent(new (document.defaultView as unknown as typeof globalThis).Event("submit", { cancelable: true }));
	expect(socket().sent).toEqual([{ type: "input", id: expect.stringMatching(/^[0-9a-f]{32}$/), text: "你好" }]);
});

test("a reply whose bubble went is told in a bubble of its own, its pending outcome once across resends", () => {
	socket().open();
	socket().receive(NOTICE);
	replyWith("改做別的");
	const { id } = socket().sent[0] as { id: string };
	// A tap lets the item's bubble go.
	document
		.getElementById("bubble")
		?.dispatchEvent(new (document.defaultView as unknown as typeof globalThis).Event("click"));
	vi.advanceTimersByTime(2_000);
	expect(document.getElementById("bubble")?.hidden).toBe(true);
	const pending = { type: "replied", id, text: "已選：No，你的回覆等 agent 停下來就送出", sent: true, pending: true };
	socket().receive(pending);
	expect(bubbleWords()).toBe(pending.text);
	expect(document.getElementById("bubble")?.dataset.head).toBe("回覆");
	vi.advanceTimersByTime(60_000);
	expect(document.getElementById("bubble")?.hidden).toBe(true);
	reconnect();
	socket().receive(pending);
	expect(document.getElementById("bubble")?.hidden).toBe(true);
	socket().receive({ type: "replied", id, text: "已選：No，並送出你的回覆", sent: true });
	expect(bubbleWords()).toBe("已選：No，並送出你的回覆");
	expect(document.getElementById("bubble")?.className).toBe("bubble notice");
});

/** A job's and a foreign agent's question with options, and the items still waiting naming the questions given. */
const QUESTIONS = [
	{ question: "qj", options: [{ id: "1", label: "A" }], job: "fix-bug" },
	{ question: "qf", options: [{ id: "1", label: "A" }], foreignAgent: "0123456789ab" },
];
const asking = (choices: (typeof QUESTIONS)[number]) => ({
	type: "notice",
	kind: "question",
	text: "選？",
	loud: true,
	choices,
});
const waitingFor = (...questions: string[]) => ({ type: "items", prompts: [], foreign: [], questions });

test("items that leave a job's or a foreign agent's question out settle its box; a question soma asked is left", () => {
	socket().open();
	socket().receive(waitingFor("qj", "qf"));
	for (const choices of QUESTIONS) {
		socket().receive(asking(choices));
		socket().receive(waitingFor("qj", "qf"));
		expect(buttons()).toEqual([
			["A", false],
			["回覆", false],
		]);
		socket().receive(waitingFor(choices.question === "qj" ? "qf" : "qj"));
		expect(buttons()).toEqual([["已在別處處理", true]]);
		expect(replyLine()).toBeNull();
		// The said that comes after shows what was said, as on Telegram.
		socket().receive({ type: "said", question: choices.question, label: "A" });
		expect(buttons()).toEqual([["已選：A", true]]);
		vi.advanceTimersByTime(60_000);
	}
	socket().receive({
		type: "notice",
		kind: "question",
		text: "選？",
		loud: true,
		choices: { question: "qm", options: QUESTIONS[0]?.options },
	});
	socket().receive(waitingFor());
	expect(buttons()).toEqual([["A", false]]);
});

test("an approval takes no reply, and items that leave it out settle its box", () => {
	socket().open();
	const options = [
		{ id: "1", label: "允許" },
		{ id: "2", label: "拒絕" },
	];
	socket().receive(waitingFor("qa"));
	socket().receive({
		type: "notice",
		kind: "question",
		text: "要你核准：soma 想呼叫工具 notes_append",
		loud: true,
		choices: { question: "qa", options, approval: "notes_append" },
	});
	expect(buttons()).toEqual([
		["允許", false],
		["拒絕", false],
	]);
	expect(replyLine()).toBeNull();
	// Pressed on another interface, or before a restart: the items leave it out.
	socket().receive(waitingFor());
	expect(buttons()).toEqual([["已在別處處理", true]]);
});

test("a job's question told while it no longer waits is settled at once; one pressed here waits for its answer", () => {
	socket().open();
	socket().receive(waitingFor());
	socket().receive(asking(QUESTIONS[0] as (typeof QUESTIONS)[number]));
	expect(buttons()).toEqual([["已在別處處理", true]]);
	vi.advanceTimersByTime(60_000);
	socket().receive(waitingFor("qf"));
	socket().receive(asking(QUESTIONS[1] as (typeof QUESTIONS)[number]));
	press(0);
	socket().receive(waitingFor());
	expect(buttons()).toEqual([
		["A", true],
		["回覆", true],
	]);
});

test("a reconnected page settles what no longer waits from the items it is told first", () => {
	socket().open();
	socket().receive({ ...WAITING, questions: ["qj"] });
	socket().receive(NOTICE);
	reconnect();
	socket().receive({ ...NOTHING, questions: ["qj"] });
	expect(buttons()).toEqual([["已在別處處理", true]]);
	socket().receive(asking(QUESTIONS[0] as (typeof QUESTIONS)[number]));
	vi.advanceTimersByTime(60_000);
	expect(buttons()).toEqual([
		["A", false],
		["回覆", false],
	]);
	reconnect();
	socket().receive(NOTHING);
	expect(buttons()).toEqual([["已在別處處理", true]]);
});

/** The items still waiting pushed while the page was not open, as the server sends them on connecting. */
const missed = (...notices: object[]) => ({ type: "waiting", notices });
const QUIET = { ...NOTICE, loud: false };
const UNLISTED = { type: "notice", kind: "question", text: "要你回答？", loud: false, reply: { question: "qu" } };

test("a page that opens after an item was pushed shows it quietly, with its buttons and reply line, and answers it", () => {
	socket().open();
	socket().receive({ ...WAITING, questions: ["qu"] });
	socket().receive(missed(QUIET, UNLISTED));
	expect(bubbleWords()).toBe(NOTICE.text);
	expect(document.getElementById("bubble")?.className).toBe("bubble notice quiet");
	expect(document.getElementById("bubble")?.dataset.head).toBe("問題 · +1");
	expect(document.title).toBe("soma");
	expect(buttons()).toEqual([
		["Yes", false],
		["No", false],
		["回覆", false],
	]);
	press(0);
	expect(socket().sent).toEqual([{ type: "respond", card: "fix-bug", option: "1", fingerprint: "f1" }]);
	socket().receive({ type: "responded", card: "fix-bug", fingerprint: "f1", sent: true });
	expect(buttons()).toEqual([["已選：Yes", true]]);
	vi.advanceTimersByTime(60_000);
	// The question that lists no options: a reply line only.
	expect(buttons()).toEqual([["回覆", false]]);
	replyWith("都不要");
	expect(socket().sent.at(-1)).toMatchObject({ type: "reply", target: { question: "qu" }, text: "都不要" });
});

test("a page that stayed open through a dropped socket shows no second box for an item it shows", () => {
	socket().open();
	socket().receive(WAITING);
	socket().receive(NOTICE);
	socket().receive(asking(QUESTIONS[0] as (typeof QUESTIONS)[number]));
	reconnect();
	socket().receive({ ...WAITING, questions: ["qj"] });
	socket().receive(missed(QUIET, { ...asking(QUESTIONS[0] as (typeof QUESTIONS)[number]), loud: false }));
	expect(document.getElementById("bubble")?.dataset.head).toBe("問題 · +1");
	// A prompt whose press was lost with the socket may have been answered: it is not offered again.
	press(0);
	reconnect();
	expect(buttons()).toEqual([["不確定有沒有送出：出錯了，請到 agent 的畫面確認", true]]);
	socket().receive(WAITING);
	socket().receive(missed(QUIET));
	expect(document.getElementById("bubble")?.dataset.head).toBe("問題 · +1");
});

test("a prompt this page answered is not offered again by a reconnect's replay while it still waits", () => {
	const head = () => document.getElementById("bubble")?.dataset.head;
	socket().open();
	socket().receive(WAITING);
	// Pressed, and the core says it went.
	socket().receive(NOTICE);
	press(0);
	socket().receive({ type: "responded", card: "fix-bug", fingerprint: "f1", sent: true });
	reconnect();
	socket().receive(WAITING);
	socket().receive(missed(QUIET));
	expect(head()).toBe("問題");
	vi.advanceTimersByTime(60_000);
	expect(buttons()).not.toContainEqual(["Yes", false]);
	expect(socket().sent).toEqual([]);

	// Replied to, its final outcome told.
	const other = { ...PROMPT, fingerprint: "f2" };
	const waitingBoth = { ...WAITING, prompts: [...WAITING.prompts, { card: "fix-bug", fingerprint: "f2" }] };
	socket().receive(waitingBoth);
	socket().receive({ ...NOTICE, choices: other });
	replyWith("改做別的");
	const { id } = socket().sent.at(-1) as { id: string };
	socket().receive({ type: "replied", id, text: "已選：No，並送出你的回覆", sent: true });
	vi.advanceTimersByTime(60_000);
	reconnect();
	socket().receive(waitingBoth);
	socket().receive(missed({ ...QUIET, choices: other }));
	expect(document.getElementById("bubble")?.hidden).toBe(true);

	// Refused, nothing sent: offered again.
	socket().receive({ ...WAITING, prompts: [{ card: "fix-bug", fingerprint: "f3" }] });
	socket().receive(missed({ ...QUIET, choices: { ...PROMPT, fingerprint: "f3" } }));
	press(0);
	socket().receive({
		type: "responded",
		card: "fix-bug",
		fingerprint: "f3",
		sent: false,
		text: "沒有送出：畫面讀不出選項，或游標停不到選項上",
		refusal: "unreadable",
	});
	vi.advanceTimersByTime(60_000);
	reconnect();
	socket().receive({ ...WAITING, prompts: [{ card: "fix-bug", fingerprint: "f3" }] });
	socket().receive(missed({ ...QUIET, choices: { ...PROMPT, fingerprint: "f3" } }));
	expect(buttons()).toEqual([
		["Yes", false],
		["No", false],
		["回覆", false],
	]);
	vi.advanceTimersByTime(60_000);

	// Once it no longer waited, the same prompt blocking again is offered.
	socket().receive(NOTHING);
	socket().receive(WAITING);
	socket().receive(missed(QUIET));
	vi.advanceTimersByTime(60_000);
	expect(buttons()).toEqual([
		["Yes", false],
		["No", false],
		["回覆", false],
	]);
});

test("a question told with no box is shown by the replay to a page that has not shown it, and once on one that has", () => {
	const BLOCKED = { type: "notice", kind: "question", text: "外部 agent 卡住了", loud: false };
	const head = () => document.getElementById("bubble")?.dataset.head;
	socket().open();
	socket().receive(missed(BLOCKED));
	expect(bubbleWords()).toBe(BLOCKED.text);
	expect(document.getElementById("bubble")?.className).toBe("bubble notice quiet");
	expect(buttons()).toEqual([]);
	reconnect();
	socket().receive(missed(BLOCKED));
	expect(head()).toBe("問題");
	vi.advanceTimersByTime(60_000);
	expect(document.getElementById("bubble")?.hidden).toBe(true);
	// Shown live first: the replay after a reconnect adds nothing.
	socket().receive({ ...BLOCKED, text: "另一個卡住了", loud: true });
	vi.advanceTimersByTime(60_000);
	reconnect();
	socket().receive(missed({ ...BLOCKED, text: "另一個卡住了" }));
	expect(document.getElementById("bubble")?.hidden).toBe(true);
});

const OFFER_NOTICE = {
	type: "notice",
	kind: "report",
	text: "做完了。",
	loud: true,
	choices: {
		reopen: "soma-app-1a2b",
		turn: "0123456789ab",
		options: [{ id: "reopen", label: "在 rex 重新打開這個 session" }],
	},
};
const REOPEN = { type: "reopen", card: "soma-app-1a2b", turn: "0123456789ab" };

test("a report's offer to open its session again shows its button; a press sends one reopen, and the answer settles it", () => {
	socket().open();
	socket().receive(OFFER_NOTICE);
	expect(buttons()).toEqual([["在 rex 重新打開這個 session", false]]);

	press(0);
	press(0);
	expect(socket().sent).toEqual([REOPEN]);
	expect(buttons()).toEqual([["在 rex 重新打開這個 session", true]]);

	socket().receive({
		type: "reopened",
		card: "soma-app-1a2b",
		turn: "0123456789ab",
		opened: true,
		text: "已在 rex 打開：視窗 soma-app-1a2b",
	});
	expect(buttons()).toEqual([["已在 rex 打開：視窗 soma-app-1a2b", true]]);
	press(0);
	expect(socket().sent).toEqual([REOPEN]);
});

test("a refused reopen takes a press again, and so does one whose socket closed before its answer, never resent", () => {
	socket().open();
	socket().receive(OFFER_NOTICE);
	press(0);
	socket().receive({
		type: "reopened",
		card: "soma-app-1a2b",
		turn: "0123456789ab",
		opened: false,
		text: "沒有打開：soma 還沒停掉它的 ACP process",
		again: true,
	});
	expect(buttons()).toEqual([["在 rex 重新打開這個 session", false]]);
	press(0);
	expect(socket().sent).toEqual([REOPEN, REOPEN]);

	reconnect();
	expect(socket().sent).toEqual([]);
	expect(buttons()).toEqual([["在 rex 重新打開這個 session", false]]);
	press(0);
	expect(socket().sent).toEqual([REOPEN]);
});

const submitInput = (words: string) => {
	(document.getElementById("text") as HTMLTextAreaElement).value = words;
	document
		.getElementById("say")
		?.dispatchEvent(new (document.defaultView as unknown as typeof globalThis).Event("submit", { cancelable: true }));
};

test("words over the input limit are not sent or kept to resend: a failure bubble says why and the text stays", () => {
	socket().open();
	const words = "a".repeat(100_001);
	submitInput(words);
	expect(socket().sent).toEqual([]);
	expect((document.getElementById("text") as HTMLTextAreaElement).value).toBe(words);
	expect(document.getElementById("bubble")?.className).toBe("bubble failure");
	expect(document.getElementById("bubble")?.dataset.head).toBe("失敗");
	vi.advanceTimersByTime(5000);
	expect(bubbleWords()).toBe("沒有送出：超過 100,000 字元，請縮短後再送");
	reconnect();
	expect(socket().sent).toEqual([]);
});

test("words of exactly the input limit are sent, counted in code points, after the trim", () => {
	socket().open();
	const words = "a".repeat(100_000);
	submitInput(` ${words} `);
	expect(socket().sent).toEqual([{ type: "input", id: expect.stringMatching(/^[0-9a-f]{32}$/), text: words }]);
	const emoji = "😀".repeat(100_000);
	submitInput(emoji);
	expect(socket().sent).toHaveLength(2);
	expect((socket().sent[1] as { text: string }).text).toBe(emoji);
});
