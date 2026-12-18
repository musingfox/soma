import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, expect, test, vi } from "vitest";
import { ENTRY_KIND, startWeb, type WebMessage } from "../src/adapters/web/index.ts";
import { HUMAN_CHOSEN, HUMAN_TYPED, type Job } from "../src/core/domain/dispatch.ts";
import { Questions } from "../src/core/extensions/ask/index.ts";
import { eventBridge, JOB_DONE } from "../src/core/extensions/dispatch/bridge.ts";
import { foreignBridge } from "../src/core/extensions/dispatch/foreign.ts";
import { Dispatches, dispatchExtension } from "../src/core/extensions/dispatch/index.ts";
import { promptItems } from "../src/core/extensions/dispatch/item.ts";
import { openHarness } from "../src/core/harness.ts";
import { openHumanPort } from "../src/core/human-port.ts";
import { NOTICE } from "../src/core/notice.ts";
import { Replies } from "../src/core/reply.ts";
import type { AgentState } from "../src/ports/agent.ts";
import { RexLike } from "./rex-like.ts";

// A reply from the web page to a decision item or a job's 需要你 question, through the page's protocol into a real core:
// the same delivery as a Telegram reply (`test/telegram-item-reply.test.ts`), told to the page.

const context = BACKGROUND_CONTEXT;
const HOST = "127.0.0.1";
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
const NO = "No, and tell Claude what to do differently (esc)";
const QUESTION: AgentState = {
	state: "blocked",
	kind: "question",
	msg: "Which database?\n1. Postgres\n2. SQLite",
	fingerprint: "fedcba9876543210",
	options: [
		{ id: "1", label: "Postgres" },
		{ id: "2", label: "SQLite" },
	],
};
const ID = `block:${randomUUID()}`;
const PANE = { id: ID, session: "pm-review", label: "Window 2" };

// What the turn-end judgement says of a reply that asks: keep or drop a migration, keeping it recommended.
const TURN_ASKS = JSON.stringify({
	asks: true,
	question: "舊的 migration 要刪掉還是保留？",
	answer: "2. 保留",
	reason: "其他分支可能還在用。",
	options: ["1. 刪掉", "2. 保留"],
});

async function database() {
	const directory = await mkdtemp(join(tmpdir(), "soma-web-reply-"));
	cleanup.push(() => rm(directory, { recursive: true, force: true }));
	return join(directory, "soma.sqlite");
}

/**
 * One soma process over `db`, the human answering prompts, with job card-a recorded working: the event bridge with its
 * decision items, the foreign bridge, and the web page on a free loopback port. Each judgement recommends option 1.
 */
async function soma(db: string, agents: RexLike, ready?: Promise<void>) {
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
	const human = await openHumanPort(harness, root, agents, context, {
		replyPollMs: 20,
		...(ready !== undefined && { ready }),
	});
	const bridge = eventBridge(root, agents, context, items);
	const handled: Promise<void>[] = [];
	const unlisten = agents.onStatus((event) => handled.push(bridge.handle(event)));
	const foreign = foreignBridge(root, agents, context, { judge, turnJudge: async () => TURN_ASKS });
	const unlistenForeign = agents.onForeignStatus((event) => handled.push(foreign.handle(event)));
	const web = await startWeb({ host: HOST, port: 0, human });
	let stopped = false;
	const stop = async () => {
		if (stopped) return;
		stopped = true;
		await web.close();
		unlisten();
		unlistenForeign();
		foreign.stop();
		await human.close();
		await harness.close(context);
	};
	/** Ends it as a crash would: the db goes first, so nothing in flight records its end. */
	const crash = async () => {
		stopped = true;
		unlisten();
		unlistenForeign();
		foreign.stop();
		await harness.close(context);
		await web.close();
		await human.close().catch(() => {});
	};
	cleanup.push(stop);
	return {
		root,
		port: web.port,
		stop,
		crash,
		/** Every status handled and every item judged and told. */
		settle: async () => {
			await Promise.all(handled);
			await vi.waitFor(async () => {
				const { items: tasks } = await root.commit((tx) => tx.scanTasks({ kind: "soma.dispatch.item" }, 100), context);
				expect(tasks.every((task) => task.state.status === "terminal")).toBe(true);
			});
		},
		job: async () => (await harness.snapshot(Dispatches, root.id, context))?.jobs.find((job) => job.card === "card-a"),
		questions: async () => (await harness.snapshot(Questions, root.id, context))?.questions ?? {},
		replies: async () => (await harness.snapshot(Replies, root.id, context))?.replies ?? [],
		/** What reached the root besides notices and recorded turns: inputs and their rounds' entries, and the rounds. */
		rootInputs: async () => ({
			entries: (await root.entries({ order: "ascending" }, 1000, undefined, context)).items
				.filter((entry) => entry.kind !== NOTICE && entry.kind !== JOB_DONE)
				.map((entry) => entry.kind),
			rounds: faux.state.callCount,
		}),
		/** The page's inputs the root holds. */
		pageInputs: async () =>
			(await root.entries({ order: "ascending" }, 1000, undefined, context)).items.filter(
				(entry) => entry.kind === ENTRY_KIND,
			).length,
	};
}

const NONE = { entries: [], rounds: 0 };
type Notice = Extract<WebMessage, { type: "notice" }>;
type Replied = Extract<WebMessage, { type: "replied" }>;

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
	const replied = (id: string) =>
		received.filter((message): message is Replied => message.type === "replied" && message.id === id);
	return {
		received,
		notices,
		/** The `index`th notice, once it came. */
		notice: async (index: number) => {
			await vi.waitFor(() => expect(notices().length).toBeGreaterThan(index));
			return notices()[index] as Notice;
		},
		replied,
		/** Sends `text` in reply to the item `target` under `id`, a fresh one unless given; returns the id. */
		reply: (target: unknown, text: string, id = randomBytes(16).toString("hex")) => {
			socket.send(JSON.stringify({ type: "reply", id, target, text }));
			return id;
		},
		send: (message: unknown) => socket.send(JSON.stringify(message)),
		/** What became of the reply `id`, once this page has `count` answers to it. */
		outcome: async (id: string, count = 1, timeout = 2_000) => {
			await vi.waitFor(() => expect(replied(id).length).toBeGreaterThanOrEqual(count), { timeout });
			return replied(id).map(({ id: _id, type: _type, ...rest }) => rest);
		},
	};
}

/** The item a notice offers, as the page sends it back with a reply. */
function targetOf(notice: Notice) {
	const { choices } = notice;
	if (choices === undefined) return notice.reply;
	if ("card" in choices) return { card: choices.card, fingerprint: choices.fingerprint, options: choices.options };
	if ("key" in choices)
		return { foreign: choices.foreign, key: choices.key, fingerprint: choices.fingerprint, options: choices.options };
	// A report's offer to open a session again is no item.
	if ("reopen" in choices) return undefined;
	return { question: choices.question };
}

/** A soma whose job card-a is blocked on `status`, its decision item shown on an open page. */
async function blockedJob(status: AgentState = PERMISSION) {
	const db = await database();
	const agents = new RexLike();
	const run = await soma(db, agents);
	const web = await page(run.port);
	agents.emit("card-a", status);
	await run.settle();
	const item = targetOf(await web.notice(0));
	return { db, agents, run, web, item };
}

/** A soma with the foreign agent blocked on `status`, its decision item shown on an open page. */
async function blockedForeign(status: AgentState = PERMISSION) {
	const agents = new RexLike();
	const run = await soma(await database(), agents);
	const web = await page(run.port);
	agents.emitForeign(PANE, status, 10);
	await run.settle();
	const item = targetOf(await web.notice(0));
	return { agents, run, web, item };
}

test("a reply of an option's number to a job's item presses that option as a press would, and tells the page", async () => {
	const { agents, run, web, item } = await blockedJob();
	expect(item).toMatchObject({ card: "card-a", fingerprint: PERMISSION.fingerprint });

	const id = web.reply(item, "2");
	expect(await web.outcome(id)).toEqual([{ text: "已選：Yes, and don't ask again", sent: true }]);
	expect(agents.responses).toEqual([{ agent: "card-a", answer: { option: "2", fingerprint: PERMISSION.fingerprint } }]);
	expect((await run.job())?.decisions.at(-1)).toMatchObject({ action: "answered", option: "2", reason: HUMAN_CHOSEN });
	expect(agents.prompts).toEqual([]);
	expect(await run.rootInputs()).toEqual(NONE);
});

test("a reply of an option's number or its label to a foreign agent's item presses that option", async () => {
	const { agents, run, web, item } = await blockedForeign();
	expect(item).toMatchObject({ foreign: ID, fingerprint: PERMISSION.fingerprint });

	const id = web.reply(item, " 1 ");
	expect(await web.outcome(id)).toEqual([{ text: "已選：建議：Yes", sent: true }]);
	expect(agents.foreignResponses).toEqual([{ id: ID, answer: { option: "1", fingerprint: PERMISSION.fingerprint } }]);

	agents.emitForeign(PANE, { ...PERMISSION, fingerprint: "1111111111111111" }, 11);
	await run.settle();
	const label = web.reply(targetOf(await web.notice(1)), "yes");
	expect(await web.outcome(label)).toEqual([{ text: "已選：建議：Yes", sent: true }]);
	expect(agents.foreignResponses.at(-1)).toEqual({ id: ID, answer: { option: "1", fingerprint: "1111111111111111" } });
	expect(agents.foreignPrompts).toEqual([]);
	expect(await run.rootInputs()).toEqual(NONE);
});

test("a number that is no button's position sends nothing, and the item takes another reply", async () => {
	const { agents, run, web, item } = await blockedJob();

	const wrong = web.reply(item, "4");
	expect(await web.outcome(wrong)).toEqual([
		{ text: "沒有送出：這個項目只有 1 到 3 號按鈕", sent: false, again: true },
	]);
	expect(agents.calls).toEqual([]);

	const marked = web.reply(item, " 建議：YES ");
	expect(await web.outcome(marked)).toEqual([{ text: "已選：建議：Yes", sent: true }]);
	expect(agents.calls).toEqual(["respond card-a 1"]);
	expect(await run.rootInputs()).toEqual(NONE);
});

test("free text to a job's item presses its no, ending the turn, then sends the text once the agent takes input", async () => {
	const { agents, run, web, item } = await blockedJob();

	const id = web.reply(item, "改成只讀 README，不要建檔");
	expect(await web.outcome(id, 2)).toEqual([
		{ text: `已選：${NO}，你的回覆等 agent 停下來就送出`, sent: true, pending: true },
		{ text: `已選：${NO}，並送出你的回覆`, sent: true },
	]);
	expect(agents.calls).toEqual(["respond card-a 3", "prompt card-a 改成只讀 README，不要建檔"]);
	expect(agents.responses).toEqual([
		{ agent: "card-a", answer: { option: "3", fingerprint: PERMISSION.fingerprint }, endTurn: true },
	]);
	expect((await run.job())?.decisions.slice(-2)).toEqual([
		expect.objectContaining({ action: "answered", option: "3", reason: HUMAN_CHOSEN }),
		expect.objectContaining({ action: "replied", text: "改成只讀 README，不要建檔", reason: HUMAN_TYPED }),
	]);
	expect(await run.rootInputs()).toEqual(NONE);
});

test("free text to a foreign agent's item presses its no, then sends the text, and every page hears the outcome", async () => {
	const { agents, run, web, item } = await blockedForeign();
	agents.restAfterNo = undefined;
	const other = await page(run.port);

	const id = web.reply(item, "先別建檔，告訴我你要做什麼");
	expect(await web.outcome(id)).toEqual([
		{ text: `已選：${NO}，你的回覆等 agent 停下來就送出`, sent: true, pending: true },
	]);
	// The pending answer goes to the replying page alone.
	expect(other.replied(id)).toEqual([]);
	const found = agents.foreign.find(({ agent }) => agent.id === ID);
	if (found !== undefined) found.agent = { ...found.agent, status: { state: "idle" } };
	const final = { text: `已選：${NO}，並送出你的回覆`, sent: true };
	expect((await web.outcome(id, 2))[1]).toEqual(final);
	expect(await other.outcome(id)).toEqual([final]);
	expect(agents.calls).toEqual(["respondForeign 3", "promptForeign 先別建檔，告訴我你要做什麼"]);
	expect(agents.foreignResponses).toEqual([
		{ id: ID, answer: { option: "3", fingerprint: PERMISSION.fingerprint }, endTurn: true },
	]);
	expect(await run.rootInputs()).toEqual(NONE);
});

test("after the no, an agent on another prompt gets no text, and the page is told the no went and why", async () => {
	const { agents, web, item } = await blockedJob();
	agents.restAfterNo = undefined;
	const id = web.reply(item, "改做別的");
	await vi.waitFor(() => expect(agents.calls).toEqual(["respond card-a 3"]));
	agents.emit("card-a", { ...PERMISSION, fingerprint: "2222222222222222" });
	expect((await web.outcome(id, 2))[1]).toEqual({
		text: `已選：${NO}，但agent 停在另一個提示上，沒有接收輸入，你的回覆沒有送出`,
		sent: false,
	});
	expect(agents.calls).toEqual(["respond card-a 3"]);
});

test("free text to a prompt with no option that says no sends nothing and says why, and the item takes another reply", async () => {
	const { agents, run, web, item } = await blockedJob(QUESTION);

	const id = web.reply(item, "用 MySQL");
	expect(await web.outcome(id)).toEqual([
		{
			text: "沒有送出：這個提示沒有表示「不」的選項；要選哪個，按按鈕或寫按鈕的編號或文字，或到 agent 的畫面回答",
			sent: false,
			again: true,
		},
	]);
	expect(agents.calls).toEqual([]);
	expect(await run.rootInputs()).toEqual(NONE);
});

/** A soma whose job card-a ended a turn with `reply`, its notice shown on an open page. */
async function askingJob(reply: string) {
	const agents = new RexLike();
	const run = await soma(await database(), agents);
	const web = await page(run.port);
	agents.emit("card-a", { state: "working" });
	agents.finish("card-a", reply);
	await run.settle();
	return { agents, run, web, notice: await web.notice(0) };
}

test("a reply to a job's 需要你 question with options goes to the job as its next prompt, and a press after it is refused", async () => {
	const { agents, run, web, notice } = await askingJob("結果：需要你\n選 A 還是 B？\n選項：\n1. A\n2. B");
	const choices = notice.choices as { question: string; job?: string };
	expect(choices.job).toBe("card-a");

	const id = web.reply(targetOf(notice), "兩個都不要，改用 C");
	expect(await web.outcome(id)).toEqual([{ text: "已送出你的回覆", sent: true }]);
	expect(agents.prompts).toEqual([{ agent: "card-a", text: "兩個都不要，改用 C" }]);
	expect(web.received).toContainEqual({ type: "said", question: choices.question, label: "兩個都不要，改用 C" });
	expect((await run.job())?.decisions.at(-1)).toMatchObject({
		action: "replied",
		text: "兩個都不要，改用 C",
		reason: HUMAN_TYPED,
	});

	// From a page that still shows the buttons: the question is settled on the reply.
	const press = randomBytes(16).toString("hex");
	web.send({ type: "say", id: press, question: choices.question, option: "1" });
	await vi.waitFor(() =>
		expect(web.received).toContainEqual({
			type: "said",
			question: choices.question,
			label: "兩個都不要，改用 C",
			id: press,
		}),
	);
	expect(agents.prompts).toHaveLength(1);
	expect(await run.rootInputs()).toEqual(NONE);
});

test("a 需要你 question without options reaches the page as a reply to make, refused once the job moved on", async () => {
	const { agents, run, web, notice } = await askingJob("結果：需要你\n要用哪個 server？");
	expect(notice.choices).toBeUndefined();
	expect(notice.reply).toEqual({ question: expect.any(String) });

	agents.emit("card-a", { state: "working" });
	agents.finish("card-a", "結果：需要你\n要部署到哪裡？");
	await run.settle();
	const next = await web.notice(1);

	const stale = web.reply(targetOf(notice), "用 staging");
	expect(await web.outcome(stale)).toEqual([{ text: "沒有送出：這個項目已經不在等回答了", sent: false }]);
	const id = web.reply(targetOf(next), "部署到 staging");
	expect(await web.outcome(id)).toEqual([{ text: "已送出你的回覆", sent: true }]);
	expect(agents.prompts).toEqual([{ agent: "card-a", text: "部署到 staging" }]);
	expect(Object.values(await run.questions())).toEqual([
		expect.not.objectContaining({ replied: expect.anything() }),
		expect.objectContaining({ options: [], replied: "部署到 staging" }),
	]);
	expect(await run.rootInputs()).toEqual(NONE);
});

test("a foreign agent's turn end that asks takes a reply and a press from the page, each to it as its next prompt", async () => {
	const agents = new RexLike();
	const run = await soma(await database(), agents);
	const web = await page(run.port);
	agents.foreign.push({ agent: { ...PANE, status: { state: "working" } }, result: { id: "u1" } });
	agents.emitForeign(PANE, { state: "working" }, 1);
	await run.settle();
	const found = agents.foreign[0];
	if (found !== undefined) found.result = { id: "r2", text: "舊的 migration 要刪掉還是保留？" };
	agents.emitForeign(PANE, { state: "idle" }, 2);
	await run.settle();
	const notice = await web.notice(0);
	const choices = notice.choices as { question: string; options: { id: string; label: string }[] };
	expect(choices.options.map(({ label }) => label)).toEqual(["建議：2. 保留", "1. 刪掉"]);

	const id = web.reply(targetOf(notice), "先保留");
	expect(await web.outcome(id)).toEqual([{ text: "已送出你的回覆", sent: true }]);
	expect(agents.foreignPrompts).toEqual([{ id: ID, text: "先保留" }]);

	// Its next turn ends asking again; a press there goes to it, and starts no round the page waits on.
	const listed = agents.foreign[0];
	if (listed !== undefined) listed.result = { id: "r4", text: "那 0004 呢？" };
	agents.emitForeign(PANE, { state: "working" }, 3);
	agents.emitForeign(PANE, { state: "idle" }, 4);
	await run.settle();
	const next = (await web.notice(1)).choices as { question: string };
	const press = randomBytes(16).toString("hex");
	web.send({ type: "say", id: press, question: next.question, option: "2" });
	await vi.waitFor(() =>
		expect(web.received).toContainEqual({ type: "said", question: next.question, label: "2. 保留", id: press }),
	);
	expect(web.received).not.toContainEqual(expect.objectContaining({ type: "accepted", id: press }));
	expect(agents.foreignPrompts).toEqual([
		{ id: ID, text: "先保留" },
		{ id: ID, text: "2. 保留" },
	]);
	expect(await run.rootInputs()).toEqual(NONE);
});

test("a reply to an item whose agent no longer waits on it sends nothing and says so", async () => {
	const { agents, run, web, item } = await blockedJob();
	agents.emit("card-a", { state: "working" });
	await run.settle();

	const number = web.reply(item, "1");
	expect(await web.outcome(number)).toEqual([{ text: "沒有送出：這個項目已經不在等回答了", sent: false }]);
	const words = web.reply(item, "別做了");
	expect(await web.outcome(words)).toEqual([{ text: "沒有送出：這個項目已經不在等回答了", sent: false }]);
	expect(agents.calls).toEqual([]);
	expect(await run.rootInputs()).toEqual(NONE);
});

test("a page message typed in the normal input still reaches the root as an input, beside an item's reply", async () => {
	const { agents, run, web, item } = await blockedJob();
	const input = randomBytes(16).toString("hex");
	web.send({ type: "input", id: input, text: "你好" });
	await vi.waitFor(() => expect(web.received).toContainEqual({ type: "accepted", id: input }));
	expect(await run.pageInputs()).toBe(1);
	expect(agents.calls).toEqual([]);

	const id = web.reply(item, "1");
	await web.outcome(id);
	await pause();
	expect(await run.pageInputs()).toBe(1);
	expect(agents.calls).toEqual(["respond card-a 1"]);
});

test("the same page message sent again, on this start and after a restart, sends nothing twice and gets the first outcome", async () => {
	const { db, agents, run, web, item } = await blockedJob();

	const id = web.reply(item, "不要建檔");
	await web.outcome(id, 2);
	web.reply(item, "不要建檔", id);
	expect((await web.outcome(id, 3))[2]).toEqual({ text: `已選：${NO}，並送出你的回覆`, sent: true });
	await run.stop();

	const again = await soma(db, agents);
	const reopened = await page(again.port);
	reopened.reply(item, "不要建檔", id);
	expect(await reopened.outcome(id)).toEqual([{ text: `已選：${NO}，並送出你的回覆`, sent: true }]);
	expect(agents.calls).toEqual(["respond card-a 3", "prompt card-a 不要建檔"]);
	expect(await again.rootInputs()).toEqual(NONE);
});

test("a text a crash left waiting is sent by the next start once its agent takes input, once, and the resend is told", async () => {
	const { db, agents, run, web, item } = await blockedJob();
	agents.restAfterNo = undefined;
	const id = web.reply(item, "不要建檔");
	expect((await web.outcome(id))[0]).toMatchObject({ pending: true });
	await run.crash();

	// The job's status is the one from before the restart until the reconcile: the text waits for it.
	let reconciled = () => {};
	const again = await soma(db, agents, new Promise<void>((resolve) => (reconciled = resolve)));
	const reopened = await page(again.port);
	// The page resends what has no final outcome yet: the record answers that it still waits, and sends nothing.
	reopened.reply(item, "不要建檔", id);
	expect(await reopened.outcome(id)).toEqual([
		{ text: `已選：${NO}，你的回覆等 agent 停下來就送出`, sent: true, pending: true },
	]);
	agents.emit("card-a", { state: "idle" });
	await pause();
	expect(agents.calls).toEqual(["respond card-a 3"]);
	reconciled();
	expect((await reopened.outcome(id, 2))[1]).toEqual({ text: `已選：${NO}，並送出你的回覆`, sent: true });
	await pause();
	expect(agents.calls).toEqual(["respond card-a 3", "prompt card-a 不要建檔"]);
	expect((await again.replies()).find((each) => each.requestId === `web:${id}`)).toMatchObject({
		outcome: { sent: true, declined: NO },
	});
	expect(await again.rootInputs()).toEqual(NONE);
});

test("a final outcome reached while no page was open is held for the first page, and a resend gets it too", async () => {
	const { db, agents, run, web, item } = await blockedJob();
	agents.restAfterNo = undefined;
	const id = web.reply(item, "不要建檔");
	await web.outcome(id);
	await run.crash();

	const again = await soma(db, agents);
	agents.emit("card-a", { state: "idle" });
	await vi.waitFor(() => expect(agents.calls).toEqual(["respond card-a 3", "prompt card-a 不要建檔"]));
	const reopened = await page(again.port);
	const final = { text: `已選：${NO}，並送出你的回覆`, sent: true };
	expect(await reopened.outcome(id)).toEqual([final]);
	reopened.reply(item, "不要建檔", id);
	expect(await reopened.outcome(id, 2)).toEqual([final, final]);
	expect(agents.calls).toHaveLength(2);
});
