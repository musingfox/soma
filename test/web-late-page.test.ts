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
import { ENTRY_KIND, startWeb, type WebMessage, type WebNotice } from "../src/adapters/web/index.ts";
import type { Job } from "../src/core/domain/dispatch.ts";
import { type Policies, PRESETS } from "../src/core/domain/push.ts";
import { eventBridge } from "../src/core/extensions/dispatch/bridge.ts";
import { foreignBridge } from "../src/core/extensions/dispatch/foreign.ts";
import { Dispatches, dispatchExtension } from "../src/core/extensions/dispatch/index.ts";
import { promptItems } from "../src/core/extensions/dispatch/item.ts";
import { openHarness } from "../src/core/harness.ts";
import { openHumanPort } from "../src/core/human-port.ts";
import { openItemMessages, openOutbox } from "../src/core/outbox.ts";
import type { AgentState } from "../src/ports/agent.ts";
import { type Choices, itemOpen, type OpenItems, replyTarget } from "../src/ports/human.ts";
import { fauxSummarizer } from "./faux-summarizer.ts";
import { RexLike } from "./rex-like.ts";

// A page that opens after an item was pushed, on first load or after its socket dropped, is told every item still
// waiting that it would have shown had it been open, quiet, in full, and can answer it; a restart in between keeps
// them; an item answered or never shown to the page is not told; a page open throughout is told nothing twice.

const context = BACKGROUND_CONTEXT;
const TOKEN = "123:test";
const CHAT = 42;
const HOST = "127.0.0.1";
const TELEGRAM = "chat.telegram";
const MIN = 60_000;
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
	const directory = await mkdtemp(join(tmpdir(), "soma-late-page-"));
	cleanup.push(() => rm(directory, { recursive: true, force: true }));
	return join(directory, "soma.sqlite");
}

async function bot() {
	const api = new FakeBotApi(TOKEN);
	const apiBase = await api.listen();
	cleanup.push(() => api.close());
	return { api, apiBase };
}

/** The test's clock, which every start shares, so a summary falls due when the test moves it. */
const clock = { now: 100 * MIN };

/**
 * One soma process over `db`, the human answering prompts, with job card-a recorded working: the event bridge with its
 * decision items, the foreign bridge, Telegram against `apiBase`, subscribed first as in `src/main.ts`, and the web
 * page on a free loopback port, each interface at its policy in `policies`. Each judgement recommends option 1, and a
 * summary is checked for every 10 ms. `stop` ends it as a restart would.
 */
async function soma(db: string, agents: RexLike, apiBase: string, policies?: Policies) {
	const faux = fauxProvider();
	faux.setResponses(Array.from({ length: 5 }, () => fauxAssistantMessage("摘要：有事等你。")));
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
		...(policies !== undefined && {
			policies,
			now: () => clock.now,
			checkMs: 10,
			summaryIdleMs: 30 * MIN,
			summarizer: fauxSummarizer(models, faux),
		}),
	});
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
		root,
		port: web.port,
		stop,
		/** Every status handled and every item judged and told. */
		settle: async () => {
			await Promise.all(handled);
			await vi.waitFor(async () => {
				const { items: tasks } = await root.commit((tx) => tx.scanTasks({ kind: "soma.dispatch.item" }, 100), context);
				expect(tasks.every((task) => task.state.status === "terminal")).toBe(true);
			});
		},
	};
}

type Items = Extract<WebMessage, { type: "items" }>;
type Waiting = Extract<WebMessage, { type: "waiting" }>;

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
	const of = <Type extends WebMessage["type"]>(type: Type) =>
		received.filter((message): message is Extract<WebMessage, { type: Type }> => message.type === type);
	return {
		received,
		notices: () => of("notice"),
		/** The `waiting` messages the page got. */
		missed: () => of("waiting") as Waiting[],
		/** The items still waiting, as the page was last told. */
		waiting: () => of("items").at(-1) as Items | undefined,
		/** Once the page was told its first items, the jobs after them: everything it gets on connecting. */
		told: () => vi.waitFor(() => expect(of("job").length).toBeGreaterThan(0)),
		send: (message: unknown) => socket.send(JSON.stringify(message)),
		close: () => socket.close(),
	};
}

/** Whether the notice's item is among the items the page was last told still wait. */
function waitsOnPage(web: Awaited<ReturnType<typeof page>>, notice: WebNotice): boolean {
	const items = web.waiting();
	if (items === undefined) throw new Error("the page was told no items");
	const { type: _type, ...open } = items;
	const target = replyTarget(notice.choices as Choices) ?? notice.reply;
	if (target === undefined) throw new Error("the notice carries no item");
	return itemOpen(open as OpenItems, target);
}

/** The one notice a page that connected late was told, after checking it was told it once, in one message. */
function missedOne(web: Awaited<ReturnType<typeof page>>): WebNotice {
	const [message, ...more] = web.missed();
	expect(more).toEqual([]);
	expect(message?.notices).toHaveLength(1);
	return message?.notices[0] as WebNotice;
}

const pressId = () => randomBytes(16).toString("hex");
let foreignSeq = 100;

/** One kind of item: how its agent is brought to ask, how a page presses it, and how many answers reached the agent. */
type Kind = {
	readonly name: string;
	readonly tell: (agents: RexLike, settle: () => Promise<void>) => Promise<void> | void;
	readonly press: (notice: WebNotice) => object;
	readonly answered: (agents: RexLike) => void;
	readonly sent: (agents: RexLike) => number;
};

const KINDS: Kind[] = [
	{
		name: "a job's prompt",
		tell: (agents) => agents.emit("card-a", PERMISSION),
		press: ({ choices }) => {
			const { card, fingerprint } = choices as { card: string; fingerprint: string };
			return { type: "respond", card, option: "1", fingerprint };
		},
		answered: (agents) => agents.emit("card-a", { state: "working" }),
		sent: (agents) => agents.responses.length,
	},
	{
		name: "a foreign agent's prompt",
		tell: (agents) => agents.emitForeign(PANE, PERMISSION, ++foreignSeq),
		press: ({ choices }) => {
			const { key, fingerprint } = choices as { key: string; fingerprint: string };
			return { type: "respondForeign", key, option: "1", fingerprint };
		},
		answered: (agents) => agents.emitForeign(PANE, { state: "working" }, ++foreignSeq),
		sent: (agents) => agents.foreignResponses.length,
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
		answered: (agents) => agents.emit("card-a", { state: "working" }),
		sent: (agents) => agents.prompts.length,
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
		sent: (agents) => agents.foreignPrompts.length,
	},
];

/** A soma with `kind`'s item told while no page was open, Telegram getting it. */
async function toldWithNoPage(kind: Kind, policies?: Policies) {
	const db = await database();
	const agents = new RexLike();
	const { api, apiBase } = await bot();
	const run = await soma(db, agents, apiBase, policies);
	await kind.tell(agents, run.settle);
	await run.settle();
	await vi.waitFor(() => expect(api.sent.length).toBeGreaterThan(0));
	return { db, agents, api, apiBase, run };
}

describe.each(KINDS)("$name", (kind) => {
	test("a page that connects after it was pushed is told it in full, quiet, as an open page was, and presses it", async () => {
		const db = await database();
		const agents = new RexLike();
		const { apiBase } = await bot();
		const run = await soma(db, agents, apiBase);
		const open = await page(run.port);
		await kind.tell(agents, run.settle);
		await run.settle();
		await vi.waitFor(() => expect(open.notices()).toHaveLength(1));
		const [live] = open.notices() as [WebNotice];

		const late = await page(run.port);
		await late.told();
		const notice = missedOne(late);
		expect(notice).toEqual({ ...live, loud: false });
		expect(notice.choices).toBeDefined();
		expect(waitsOnPage(late, notice)).toBe(true);
		// The page open throughout is told nothing twice.
		expect(open.missed()).toEqual([]);
		expect(open.notices()).toHaveLength(1);

		late.send(kind.press(notice));
		await vi.waitFor(() => expect(kind.sent(agents)).toBe(1));
		kind.answered(agents);
		await run.settle();
		await vi.waitFor(() => expect(waitsOnPage(late, notice)).toBe(false));
		await pause();
		expect(kind.sent(agents)).toBe(1);
	});

	test("a restart in between keeps it for the page that connects after", async () => {
		const { db, agents, apiBase, run } = await toldWithNoPage(kind);
		await run.stop();

		const again = await soma(db, agents, apiBase);
		const late = await page(again.port);
		await late.told();
		const notice = missedOne(late);
		expect(notice.loud).toBe(false);
		expect(waitsOnPage(late, notice)).toBe(true);
		late.send(kind.press(notice));
		await vi.waitFor(() => expect(kind.sent(agents)).toBe(1));
	});

	test("answered before the page connects, it is not told", async () => {
		const { agents, run } = await toldWithNoPage(kind);
		const open = await page(run.port);
		await open.told();
		const [notice] = (open.missed()[0]?.notices ?? []) as WebNotice[];
		open.send(kind.press(notice as WebNotice));
		await vi.waitFor(() => expect(kind.sent(agents)).toBe(1));
		kind.answered(agents);
		await run.settle();
		await vi.waitFor(() => expect(waitsOnPage(open, notice as WebNotice)).toBe(false));

		const late = await page(run.port);
		await late.told();
		await pause();
		expect(late.missed()).toEqual([]);
		expect(late.notices()).toEqual([]);
	});
});

test("a reply on a replayed item reaches its agent: a prompt's button by its number, a question's text", async () => {
	const prompt = KINDS[1] as Kind;
	const { agents, run } = await toldWithNoPage(prompt);
	const late = await page(run.port);
	await late.told();
	const notice = missedOne(late);
	const id = pressId();
	late.send({ type: "reply", id, target: replyTarget(notice.choices), text: "1" });
	await vi.waitFor(() =>
		expect(late.received).toContainEqual({ type: "replied", id, text: "已選：建議：Yes", sent: true }),
	);
	expect(agents.foreignResponses).toHaveLength(1);

	const question = KINDS[2] as Kind;
	const asked = await toldWithNoPage(question);
	const later = await page(asked.run.port);
	await later.told();
	const told = missedOne(later);
	const replyId = pressId();
	later.send({ type: "reply", id: replyId, target: replyTarget(told.choices), text: "都不要，改做 C" });
	await vi.waitFor(() =>
		expect(later.received).toContainEqual({ type: "replied", id: replyId, text: "已送出你的回覆", sent: true }),
	);
	expect(asked.agents.calls).toContain("prompt card-a 都不要，改做 C");
});

describe("as the page's policy shows it", () => {
	const kind = KINDS[1] as Kind;

	test("held for the summary, a page that connects is told it only once the summary offered it again", async () => {
		const policies = { [ENTRY_KIND]: PRESETS.summary, [TELEGRAM]: PRESETS.instant };
		const { run } = await toldWithNoPage(kind, policies);
		const before = await page(run.port);
		await before.told();
		await pause();
		expect(before.missed()).toEqual([]);
		expect(before.notices()).toEqual([]);

		clock.now += 31 * MIN;
		await vi.waitFor(() => expect(before.notices().map((notice) => notice.kind)).toEqual(["report", "question"]));
		const [, offered] = before.notices() as [WebNotice, WebNotice];
		const late = await page(run.port);
		await late.told();
		expect(missedOne(late)).toEqual({ ...offered, loud: false });
		expect(late.notices()).toEqual([]);
	});

	test("kept in the history only, it is never told to a page", async () => {
		const muted = { action: "log", outcome: "log", ambient: "log" } as const;
		const { run } = await toldWithNoPage(kind, { [ENTRY_KIND]: muted, [TELEGRAM]: PRESETS.instant });
		const late = await page(run.port);
		await late.told();
		await pause();
		expect(late.waiting()?.foreign).toHaveLength(1);
		expect(late.missed()).toEqual([]);
	});
});

test("a job blocked on a prompt it was told no notice of is among the items, with nothing to show", async () => {
	const db = await database();
	const agents = new RexLike();
	const { apiBase } = await bot();
	const run = await soma(db, agents, apiBase);
	await run.root.commit(async (tx) => {
		const doc = await tx.doc(Dispatches, run.root.id);
		doc.jobs = doc.jobs.map((job) => ({ ...JSON.parse(JSON.stringify(job)), status: PERMISSION }));
	}, context);
	const late = await page(run.port);
	await late.told();
	await vi.waitFor(() => expect(late.waiting()?.prompts).toHaveLength(1));
	await pause();
	expect(late.missed()).toEqual([]);
});

describe.each([
	{
		name: "with no options",
		status: { state: "blocked", kind: "permission", fingerprint: "fedcba9876543210", msg: "Do you want to proceed?" },
	},
	{
		name: "for credentials",
		status: { state: "blocked", kind: "auth", fingerprint: "0f1e2d3c4b5a6978", msg: "Log in?" },
	},
] as const)("a foreign agent blocked on a prompt it cannot be answered on from soma, $name", ({ status }) => {
	test("is told to a page that connects late as the open page got it, with no buttons, until the agent moves on", async () => {
		const db = await database();
		const agents = new RexLike();
		const { apiBase } = await bot();
		const run = await soma(db, agents, apiBase);
		const open = await page(run.port);
		agents.emitForeign(PANE, status, ++foreignSeq);
		await run.settle();
		await vi.waitFor(() => expect(open.notices()).toHaveLength(1));
		const [live] = open.notices() as [WebNotice];
		expect(live.choices).toBeUndefined();

		const late = await page(run.port);
		await late.told();
		expect(late.waiting()?.foreign).toHaveLength(1);
		expect(missedOne(late)).toEqual({ ...live, loud: false });
		expect(open.missed()).toEqual([]);

		agents.emitForeign(PANE, { state: "working" }, ++foreignSeq);
		await run.settle();
		await vi.waitFor(() => expect(late.waiting()?.foreign).toEqual([]));
		const later = await page(run.port);
		await later.told();
		await pause();
		expect(later.missed()).toEqual([]);
	});
});
