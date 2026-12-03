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

test("a job event that leaves the prompt's fingerprint withdraws its buttons; one on it leaves them", () => {
	socket().open();
	socket().receive(NOTICE);
	socket().receive({ type: "job", card: "fix-bug", state: "blocked", fingerprint: "f1" });
	expect(buttons()).toEqual([
		["Yes", false],
		["No", false],
	]);
	socket().receive({ type: "job", card: "fix-bug", state: "working" });
	expect(buttons()).toEqual([["已在別處處理", true]]);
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
