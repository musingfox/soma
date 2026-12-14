import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, test, vi } from "vitest";
import { FakeBotApi } from "../src/adapters/fake-telegram/index.ts";
import { runTelegram } from "../src/adapters/telegram/index.ts";
import { startWeb, type WebMessage } from "../src/adapters/web/index.ts";
import type { Job } from "../src/core/domain/dispatch.ts";
import { eventBridge } from "../src/core/extensions/dispatch/bridge.ts";
import { foreignBridge } from "../src/core/extensions/dispatch/foreign.ts";
import { Dispatches, dispatchExtension } from "../src/core/extensions/dispatch/index.ts";
import { promptItems } from "../src/core/extensions/dispatch/item.ts";
import { openHarness } from "../src/core/harness.ts";
import { openHumanPort } from "../src/core/human-port.ts";
import { ItemMessagesDoc, openItemMessages, openOutbox } from "../src/core/outbox.ts";
import type { AgentState } from "../src/ports/agent.ts";
import { type Choices, itemOpen, type OpenItems, replyTarget } from "../src/ports/human.ts";
import { RexLike } from "./rex-like.ts";

// An item answered on one interface, or moved past by its agent, settles on every other: Telegram's buttons and the
// page's box, for a job's prompt, a foreign agent's prompt, a job's 需要你 question and a foreign agent's turn end that
// asks; across a restart; and a press that races the settle is refused as before.

const context = BACKGROUND_CONTEXT;
const TOKEN = "123:test";
const CHAT = 42;
const HOST = "127.0.0.1";
const TELEGRAM = "chat.telegram";
const ELSEWHERE = "已在別處處理";
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

const pause = () => new Promise((resolve) => setTimeout(resolve, 200));

const PERMISSION: AgentState = {
	state: "blocked",
	kind: "permission",
	msg: "Bash command\ntouch probe.txt\n1. Yes\n2. Yes, and don't ask again\n3. No, and tell Claude what to do differently (esc)",
	fingerprint: "0123456789abcdef",
	options: [
		{ id: "1", label: "Yes" },
		{ id: "2", label: "Yes, and don't ask again" },
		{ id: "3", label: "No, and tell Claude what to do differently (esc)" },
	],
};
const TURN_ASKS = JSON.stringify({
	asks: true,
	question: "舊的 migration 要刪掉還是保留？",
	answer: "2. 保留",
	reason: "其他分支可能還在用。",
	options: ["1. 刪掉", "2. 保留"],
});
const ID = `block:${randomUUID()}`;
const PANE = { id: ID, session: "pm-review", label: "Window 2" };

async function database() {
	const directory = await mkdtemp(join(tmpdir(), "soma-settle-"));
	cleanup.push(() => rm(directory, { recursive: true, force: true }));
	return join(directory, "soma.sqlite");
}

async function bot() {
	const api = new FakeBotApi(TOKEN);
	const apiBase = await api.listen();
	cleanup.push(() => api.close());
	return { api, apiBase };
}

/**
 * One soma process over `db`, the human answering prompts, with job card-a recorded working: the event bridge with its
 * decision items, the foreign bridge, Telegram against `apiBase` with its item messages in the db, and the web page on
 * a free loopback port. Each judgement recommends option 1. `stop` ends it as a restart would.
 */
async function soma(db: string, agents: RexLike, apiBase: string) {
	const faux = fauxProvider();
	faux.setResponses(Array.from({ length: 5 }, () => fauxAssistantMessage("好。")));
	const models = createModels();
	models.setProvider(faux.provider);
	const judge = async () => '{"option": "1", "reason": "只是建立一個空檔案。"}';
	const items = promptItems(agents, judge);
	const harness = await openHarness(
		db,
		[dispatchExtension(agents, async (_repo, card) => `# ${card}`, undefined, "human"), items.extension],
		context,
		{ models },
	);
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	await root.commit(async (tx) => {
		const doc = await tx.doc(Dispatches, root.id);
		if (doc.jobs.length > 0) return;
		const job: Job = { card: "card-a", agent: "card-a", sessionId: "s", status: { state: "working" }, decisions: [] };
		doc.jobs.push(job);
	}, context);
	harness.resume();
	const human = await openHumanPort(harness, root, agents, context, { replyPollMs: 20 });
	const bridge = eventBridge(root, agents, context, items);
	const handled: Promise<void>[] = [];
	const unlisten = agents.onStatus((event) => handled.push(bridge.handle(event)));
	const foreign = foreignBridge(root, agents, context, { judge, turnJudge: async () => TURN_ASKS });
	const unlistenForeign = agents.onForeignStatus((event) => handled.push(foreign.handle(event)));
	const controller = new AbortController();
	const running = runTelegram({
		human,
		token: TOKEN,
		chatId: CHAT,
		apiBase,
		signal: controller.signal,
		outbox: openOutbox(root, TELEGRAM, context),
		items: openItemMessages(root, TELEGRAM, context),
	});
	const web = await startWeb({ host: HOST, port: 0, human });
	let stopped = false;
	const stop = async () => {
		if (stopped) return;
		stopped = true;
		await web.close();
		controller.abort();
		await running;
		unlisten();
		unlistenForeign();
		foreign.stop();
		await human.close();
		await harness.close(context);
	};
	cleanup.push(stop);
	return {
		human,
		port: web.port,
		stop,
		foreign,
		/** Every status handled and every item judged and told. */
		settle: async () => {
			await Promise.all(handled);
			await vi.waitFor(async () => {
				const { items: tasks } = await root.commit((tx) => tx.scanTasks({ kind: "soma.dispatch.item" }, 100), context);
				expect(tasks.every((task) => task.state.status === "terminal")).toBe(true);
			});
		},
		/** The item messages Telegram recorded, and whether each is settled. */
		recorded: async () => (await harness.snapshot(ItemMessagesDoc, root.id, context))?.messages ?? [],
	};
}

type Notice = Extract<WebMessage, { type: "notice" }>;
type Items = Extract<WebMessage, { type: "items" }>;

/** A page over the socket: every message it got, and what it sends. */
async function page(port: number) {
	const socket = new WebSocket(`ws://${HOST}:${port}/socket`);
	const received: WebMessage[] = [];
	socket.addEventListener("message", (event) => received.push(JSON.parse(String(event.data)) as WebMessage));
	await new Promise((resolve, reject) => {
		socket.addEventListener("open", resolve, { once: true });
		socket.addEventListener("error", reject, { once: true });
	});
	cleanup.push(async () => socket.close());
	const notices = () => received.filter((message): message is Notice => message.type === "notice");
	return {
		received,
		/** The `index`th notice, once it came. */
		notice: async (index: number) => {
			await vi.waitFor(() => expect(notices().length).toBeGreaterThan(index));
			return notices()[index] as Notice;
		},
		/** The items still waiting, as the page was last told. */
		waiting: () => received.findLast((message): message is Items => message.type === "items"),
		send: (message: unknown) => socket.send(JSON.stringify(message)),
		close: () => socket.close(),
	};
}

/** The id Telegram gave the `index`th message sent, and the data of its first button. */
const sentItem = (api: FakeBotApi, index: number) => ({
	messageId: api.receipts[index]?.message_id ?? -1,
	data: api.sent[index]?.reply_markup?.inline_keyboard[0]?.[0]?.callback_data ?? "",
});
const chosen = (text: string) => ({ inline_keyboard: [[{ text, disabled: {} }]] });
/** The last edit of message `messageId`'s buttons. */
const buttonsOf = (api: FakeBotApi, messageId: number) =>
	api.calls.findLast((call) => call.method === "editMessageReplyMarkup" && call.params.message_id === messageId)?.params
		.reply_markup;
const editsOf = (api: FakeBotApi, messageId: number) =>
	api.calls.filter((call) => call.method === "editMessageReplyMarkup" && call.params.message_id === messageId).length;

/** Whether the page's notice's item is among the items the page was last told still wait. */
function waitsOnPage(web: Awaited<ReturnType<typeof page>>, notice: Notice): boolean {
	const items = web.waiting();
	if (items === undefined) throw new Error("the page was told no items");
	const { type: _type, ...open } = items;
	const target = replyTarget(notice.choices as Choices) ?? notice.reply;
	if (target === undefined) throw new Error("the notice carries no item");
	return itemOpen(open as OpenItems, target);
}

/**
 * One kind of item: how its agent is brought to ask, how the page presses its first offered option, what the agent
 * side reports after an answer, how the agent moves past it on its own, how many answers reached the agent, what a
 * press on Telegram shows, what Telegram shows once the page answered, and the refusals of a press that raced it.
 */
type Kind = {
	readonly name: string;
	readonly tell: (agents: RexLike, settle: () => Promise<void>) => Promise<void> | void;
	readonly press: (notice: Notice) => object;
	readonly answered: (agents: RexLike) => void;
	readonly moveOn: (agents: RexLike) => void;
	readonly sent: (agents: RexLike) => number;
	readonly chosen: string;
	readonly afterPage: string;
	/** What the page is answered with for a press made after the item settled elsewhere. */
	readonly stalePage: (notice: Notice, id: string) => object;
	/** The text Telegram answers a press made after the item settled elsewhere with. */
	readonly staleTelegram: string;
};

const pressId = () => randomBytes(16).toString("hex");
let foreignSeq = 100;

const KINDS: Kind[] = [
	{
		name: "a job's prompt",
		tell: (agents) => agents.emit("card-a", PERMISSION),
		press: ({ choices }) => {
			const { card, fingerprint } = choices as { card: string; fingerprint: string };
			return { type: "respond", card, option: "1", fingerprint };
		},
		answered: () => {},
		moveOn: (agents) => agents.emit("card-a", { state: "working" }),
		sent: (agents) => agents.responses.length,
		chosen: "已選：建議：Yes",
		afterPage: ELSEWHERE,
		stalePage: ({ choices }) => ({
			type: "responded",
			card: "card-a",
			fingerprint: (choices as { fingerprint: string }).fingerprint,
			sent: false,
			text: "沒有送出：agent 已經不在等回答",
			refusal: "not_blocked",
		}),
		staleTelegram: "未送出：agent 已經不在等回答",
	},
	{
		name: "a foreign agent's prompt",
		tell: (agents) => agents.emitForeign(PANE, PERMISSION, ++foreignSeq),
		press: ({ choices }) => {
			const { key, fingerprint } = choices as { key: string; fingerprint: string };
			return { type: "respondForeign", key, option: "1", fingerprint };
		},
		answered: (agents) => agents.emitForeign(PANE, { state: "working" }, ++foreignSeq),
		moveOn: (agents) => agents.emitForeign(PANE, { state: "working" }, ++foreignSeq),
		sent: (agents) => agents.foreignResponses.length,
		chosen: "已選：建議：Yes",
		afterPage: ELSEWHERE,
		stalePage: ({ choices }) => ({
			type: "responded",
			key: (choices as { key: string }).key,
			fingerprint: (choices as { fingerprint: string }).fingerprint,
			sent: false,
			text: "沒有送出：agent 已經不在等回答",
			refusal: "not_blocked",
		}),
		staleTelegram: "未送出：agent 已經不在等回答",
	},
	{
		name: "a job's 需要你 question",
		tell: (agents) => {
			agents.emit("card-a", { state: "working" });
			agents.finish("card-a", "結果：需要你\n選 A 還是 B？\n選項：\n1. A\n2. B");
		},
		press: ({ choices }) => ({
			type: "say",
			id: pressId(),
			question: (choices as { question: string }).question,
			option: "1",
		}),
		answered: () => {},
		moveOn: (agents) => agents.emit("card-a", { state: "working" }),
		sent: (agents) => agents.prompts.length,
		chosen: "已選：A",
		afterPage: "已選：A",
		stalePage: ({ choices }, id) => ({
			type: "said",
			question: (choices as { question: string }).question,
			label: "A",
			id,
		}),
		staleTelegram: "已選：A",
	},
	{
		name: "a foreign agent's turn end that asks",
		tell: async (agents, settle) => {
			agents.foreign.push({ agent: { ...PANE, status: { state: "working" } }, result: { id: "u1" } });
			agents.emitForeign(PANE, { state: "working" }, ++foreignSeq);
			await settle();
			const found = agents.foreign[0];
			if (found !== undefined) found.result = { id: "r2", text: "舊的 migration 要刪掉還是保留？\n1. 刪掉\n2. 保留" };
			agents.emitForeign(PANE, { state: "idle" }, ++foreignSeq);
		},
		press: ({ choices }) => ({
			type: "say",
			id: pressId(),
			question: (choices as { question: string }).question,
			option: "2",
		}),
		answered: (agents) => agents.emitForeign(PANE, { state: "working" }, ++foreignSeq),
		moveOn: (agents) => agents.emitForeign(PANE, { state: "working" }, ++foreignSeq),
		sent: (agents) => agents.foreignPrompts.length,
		chosen: "已選：2. 保留",
		afterPage: "已選：2. 保留",
		stalePage: ({ choices }, id) => ({
			type: "said",
			question: (choices as { question: string }).question,
			label: "2. 保留",
			id,
		}),
		staleTelegram: "已選：2. 保留",
	},
];

/** A soma with `kind`'s item told: shown on an open page and sent to the chat as message 0. */
async function told(kind: Kind) {
	const db = await database();
	const agents = new RexLike();
	const { api, apiBase } = await bot();
	const run = await soma(db, agents, apiBase);
	const web = await page(run.port);
	await kind.tell(agents, run.settle);
	await run.settle();
	const notice = await web.notice(0);
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	expect(waitsOnPage(web, notice)).toBe(true);
	return { db, agents, api, apiBase, run, web, notice, ...sentItem(api, 0) };
}

describe.each(KINDS)("$name", (kind) => {
	test("answered on Telegram settles the page, and the agent gets one answer", async () => {
		const { agents, api, run, web, notice, messageId, data } = await told(kind);

		api.press(data, CHAT);
		await vi.waitFor(() => expect(buttonsOf(api, messageId)).toEqual(chosen(kind.chosen)));
		kind.answered(agents);
		await run.settle();
		await vi.waitFor(() => expect(waitsOnPage(web, notice)).toBe(false));
		expect(kind.sent(agents)).toBe(1);
		// Settled by the press there: no second edit says it was answered elsewhere.
		await pause();
		expect(editsOf(api, messageId)).toBe(1);
		expect((await run.recorded()).map(({ settled }) => settled)).toEqual([true]);
	});

	test("answered on the page settles Telegram's buttons", async () => {
		const { agents, api, run, web, notice, messageId } = await told(kind);

		web.send(kind.press(notice));
		await vi.waitFor(() => expect(kind.sent(agents)).toBe(1));
		kind.answered(agents);
		await run.settle();
		await vi.waitFor(() => expect(buttonsOf(api, messageId)).toEqual(chosen(kind.afterPage)));
		await vi.waitFor(() => expect(waitsOnPage(web, notice)).toBe(false));
		expect((await run.recorded()).map(({ settled }) => settled)).toEqual([true]);
	});

	test("the agent moving past it settles both", async () => {
		const { agents, api, run, web, notice, messageId } = await told(kind);

		kind.moveOn(agents);
		await run.settle();
		await vi.waitFor(() => expect(buttonsOf(api, messageId)).toEqual(chosen(ELSEWHERE)));
		await vi.waitFor(() => expect(waitsOnPage(web, notice)).toBe(false));
		expect(kind.sent(agents)).toBe(0);
	});

	test("a restart in between: Telegram's buttons from before it settle, and a page that reconnects is told", async () => {
		const { db, agents, api, apiBase, run, web, notice, messageId } = await told(kind);
		web.close();
		await run.stop();

		const again = await soma(db, agents, apiBase);
		const reconnected = await page(again.port);
		await vi.waitFor(() => expect(reconnected.waiting()).toBeDefined());
		expect(waitsOnPage(reconnected, notice)).toBe(true);
		expect(editsOf(api, messageId)).toBe(0);

		reconnected.send(kind.press(notice));
		await vi.waitFor(() => expect(kind.sent(agents)).toBe(1));
		kind.answered(agents);
		await again.settle();
		await vi.waitFor(() => expect(buttonsOf(api, messageId)).toEqual(chosen(kind.afterPage)));
		const later = await page(again.port);
		await vi.waitFor(() => expect(later.waiting()).toBeDefined());
		await vi.waitFor(() => expect(waitsOnPage(later, notice)).toBe(false));

		// Settled and recorded so: the next start leaves the message as it is.
		await pause();
		const edits = editsOf(api, messageId);
		await again.stop();
		const third = await soma(db, agents, apiBase);
		await page(third.port);
		await pause();
		expect(editsOf(api, messageId)).toBe(edits);
	});

	test("a Telegram message whose item settled while soma was down settles at the next start", async () => {
		const { db, agents, api, apiBase, run, messageId } = await told(kind);
		await run.stop();

		const again = await soma(db, agents, apiBase);
		kind.moveOn(agents);
		await again.settle();
		await vi.waitFor(() => expect(buttonsOf(api, messageId)).toEqual(chosen(ELSEWHERE)));
	});

	test("a press that races the settle is refused as before, and nothing goes twice", async () => {
		const { agents, api, run, web, notice, messageId, data } = await told(kind);

		// Telegram answered; a page still showing the item presses it.
		api.press(data, CHAT);
		await vi.waitFor(() => expect(buttonsOf(api, messageId)).toEqual(chosen(kind.chosen)));
		kind.answered(agents);
		await run.settle();
		const id = pressId();
		const stale = { ...kind.press(notice), ...("id" in kind.press(notice) && { id }) };
		web.send(stale);
		await vi.waitFor(() => expect(web.received).toContainEqual(kind.stalePage(notice, id)));
		expect(kind.sent(agents)).toBe(1);
	});

	test("a Telegram press that races the page's answer is refused as before, and nothing goes twice", async () => {
		const { agents, api, run, web, notice, messageId, data } = await told(kind);
		// The chat's sends are held, so the settle waits behind them while the press comes in.
		api.stalling.add("sendRichMessage");
		await run.human.notify("等一下", "report", "outcome");
		await vi.waitFor(() => expect(api.methods.filter((method) => method === "sendRichMessage")).toHaveLength(2));

		web.send(kind.press(notice));
		await vi.waitFor(() => expect(kind.sent(agents)).toBe(1));
		kind.answered(agents);
		await run.settle();
		await vi.waitFor(() => expect(waitsOnPage(web, notice)).toBe(false));
		api.press(data, CHAT, messageId);
		await vi.waitFor(() =>
			expect(api.calls).toContainEqual({
				method: "answerCallbackQuery",
				params: expect.objectContaining({ text: kind.staleTelegram }),
			}),
		);
		expect(buttonsOf(api, messageId)).toEqual(chosen(kind.staleTelegram));
		api.stalling.delete("sendRichMessage");
		api.release();
		await vi.waitFor(() => expect(api.sent).toHaveLength(2));
		await pause();
		expect(editsOf(api, messageId)).toBe(1);
		expect(kind.sent(agents)).toBe(1);
	});
});

test("a reply on Telegram to a foreign agent's prompt settles the page", async () => {
	const kind = KINDS[1] as Kind;
	const { agents, api, run, web, notice, messageId } = await told(kind);

	api.deliver("1", CHAT, messageId);
	await vi.waitFor(() => expect(buttonsOf(api, messageId)).toEqual(chosen("已選：建議：Yes")));
	kind.answered(agents);
	await run.settle();
	await vi.waitFor(() => expect(waitsOnPage(web, notice)).toBe(false));
	expect(agents.foreignResponses).toHaveLength(1);
	expect((await run.recorded()).map(({ settled }) => settled)).toEqual([true]);
});

test("a foreign agent no longer listed settles its prompt on both", async () => {
	const kind = KINDS[1] as Kind;
	const { agents, api, run, web, notice, messageId } = await told(kind);

	agents.foreign.splice(0);
	expect(await run.foreign.retry()).toEqual([]);
	await vi.waitFor(() => expect(buttonsOf(api, messageId)).toEqual(chosen(ELSEWHERE)));
	await vi.waitFor(() => expect(waitsOnPage(web, notice)).toBe(false));
});

test("an item message recorded before settles were kept is left as it shows at the first start, its item long answered", async () => {
	const db = await database();
	const agents = new RexLike();
	const { api, apiBase } = await bot();
	const first = await soma(db, agents, apiBase);
	await first.stop();
	// As the release before wrote it: no `settled`, its message answered back then and showing `已選：Yes`.
	const target = { card: "card-a", fingerprint: "f00d", options: [{ id: "1", label: "Yes" }] };
	const harness = await openHarness(db, [], context);
	const root = await harness.root(context);
	await root.commit(async (tx) => {
		(await tx.doc(ItemMessagesDoc, root.id)).messages = [{ client: TELEGRAM, messageIds: [7], target, buttons: 7 }];
	}, context);
	await harness.close(context);

	const again = await soma(db, agents, apiBase);
	const web = await page(again.port);
	await vi.waitFor(() => expect(web.waiting()).toEqual({ type: "items", prompts: [], foreign: [], questions: [] }));
	await pause();
	expect(api.calls).toEqual([]);
	expect((await again.recorded()).map(({ settled }) => settled)).toEqual([undefined]);
});

describe("a Telegram edit that settles an item", () => {
	const kind = KINDS[0] as Kind;
	const attempts = (api: FakeBotApi) => api.methods.filter((method) => method === "editMessageReplyMarkup").length;

	test("refused stays unsettled, and the next start settles it", async () => {
		const { db, agents, api, apiBase, run, messageId } = await told(kind);
		api.failing.add("editMessageReplyMarkup");
		kind.moveOn(agents);
		await run.settle();
		await vi.waitFor(() => expect(attempts(api)).toBe(1));
		await pause();
		expect((await run.recorded()).map(({ settled }) => settled)).toEqual([false]);
		await run.stop();

		api.failing.delete("editMessageReplyMarkup");
		const again = await soma(db, agents, apiBase);
		await vi.waitFor(() => expect(buttonsOf(api, messageId)).toEqual(chosen(ELSEWHERE)));
		await vi.waitFor(async () => expect((await again.recorded()).map(({ settled }) => settled)).toEqual([true]));
	});

	test("refused is made again at the next change of the items waiting", async () => {
		const { agents, api, run, messageId } = await told(kind);
		api.failing.add("editMessageReplyMarkup");
		kind.moveOn(agents);
		await run.settle();
		await vi.waitFor(() => expect(attempts(api)).toBe(1));
		await pause();
		api.failing.delete("editMessageReplyMarkup");
		(KINDS[1] as Kind).tell(agents, run.settle);
		await run.settle();
		await vi.waitFor(() => expect(buttonsOf(api, messageId)).toEqual(chosen(ELSEWHERE)));
		await vi.waitFor(async () => expect((await run.recorded())[0]?.settled).toBe(true));
	});

	test("held off by flood control goes once the wait is over", async () => {
		const { agents, api, run, messageId } = await told(kind);
		api.flooding.set("editMessageReplyMarkup", [1]);
		kind.moveOn(agents);
		await run.settle();
		await vi.waitFor(() => expect(buttonsOf(api, messageId)).toEqual(chosen(ELSEWHERE)), { timeout: 3000 });
		expect(attempts(api)).toBe(2);
		await vi.waitFor(async () => expect((await run.recorded()).map(({ settled }) => settled)).toEqual([true]));
	});

	test("refused as changing nothing counts as settled", async () => {
		const { agents, api, run } = await told(kind);
		const unchanged = { ok: false, error_code: 400, description: "Bad Request: message is not modified" };
		api.answering.set("editMessageReplyMarkup", [unchanged]);
		kind.moveOn(agents);
		await run.settle();
		await vi.waitFor(() => expect(attempts(api)).toBe(1));
		await vi.waitFor(async () => expect((await run.recorded()).map(({ settled }) => settled)).toEqual([true]));
	});

	test("after a press, refused, leaves the message unsettled", async () => {
		const { agents, api, run, data } = await told(kind);
		api.failing.add("editMessageReplyMarkup");
		api.press(data, CHAT);
		await vi.waitFor(() => expect(attempts(api)).toBe(1));
		await pause();
		expect(kind.sent(agents)).toBe(1);
		expect((await run.recorded()).map(({ settled }) => settled)).toEqual([false]);
	});
});
