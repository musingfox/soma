import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, expect, test, vi } from "vitest";
import { FakeHumanPort } from "../../../src/adapters/fake-human/index.ts";
import { FakeBotApi } from "../../../src/adapters/fake-telegram/index.ts";
import { BOARD_MOVED, BOARD_ROWS, boardText } from "../../../src/adapters/telegram/board.ts";
import { runTelegram, type TelegramOptions } from "../../../src/adapters/telegram/index.ts";
import { jobsView } from "../../../src/core/extensions/dispatch/sidecar.ts";
import { openBoardMessage, openJobTopics } from "../../../src/core/outbox.ts";
import type { JobView } from "../../../src/ports/jobs.ts";

const context = BACKGROUND_CONTEXT;
const TOKEN = "123:board";
const CHAT = 42;
const NOW = Date.parse("2027-01-01T08:00:00.000Z");
const TELEGRAM = "chat.telegram";
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

const job = (card: string, extra: Partial<JobView> = {}): JobView => ({
	card,
	status: "working",
	outcome: null,
	repo: "/repos/soma",
	updated: "2027-01-01T06:05:00.000Z",
	...extra,
});

async function setup() {
	const api = new FakeBotApi(TOKEN);
	api.hasTopics = true;
	const apiBase = await api.listen();
	cleanup.push(() => api.close());
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const harness = await Harness.open(new MemoryStorage(), { models, registry: createRegistry() }, context);
	cleanup.push(() => harness.close(context));
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	const jobs = jobsView();
	const start = (extra: Partial<TelegramOptions> = {}) => {
		const human = new FakeHumanPort();
		const onError = vi.fn();
		const controller = new AbortController();
		const running = runTelegram({
			human,
			token: TOKEN,
			chatId: CHAT,
			apiBase,
			signal: controller.signal,
			onError,
			resendMs: 20,
			timeZone: "Asia/Taipei",
			now: () => NOW,
			board: { jobs: jobs.view, message: openBoardMessage(root, TELEGRAM, context) },
			...extra,
		});
		const stop = () => {
			controller.abort();
			return running;
		};
		cleanup.push(stop);
		return { human, onError, stop };
	};
	return { api, root, jobs, start };
}

const pause = () => new Promise((resolve) => setTimeout(resolve, 50));

const notice = (card: string) =>
	({
		type: "notice",
		kind: "report",
		class: "outcome",
		content: `${card} 完成`,
		job: { key: `card:${card}`, name: card },
	}) as const;

test("the board lists what waits for the human first, then what runs, then the rest, newest first", () => {
	const text = boardText(
		[
			job("old", { status: "idle", outcome: "完成", updated: "2027-01-01T01:00:00.000Z" }),
			job("new", { status: "done", outcome: "失敗", updated: "2027-01-01T02:00:00.000Z" }),
			job("runs"),
			job("asks", { status: "idle", outcome: "需要你" }),
			job("stuck", { status: "blocked", updated: "2027-01-01T07:00:00.000Z", repo: null }),
		],
		"Asia/Taipei",
		NOW,
	);

	expect(text).toBe(
		[
			"**工作看板**",
			"",
			"等你 2 件，進行中 1 件",
			"",
			"- 🔴 等你 `stuck`（1/1 15:00）",
			"- 🔴 等你 `asks`（`soma`，1/1 14:05）",
			"- 🟢 進行中 `runs`（`soma`，1/1 14:05）",
			"- ❌ 失敗 `new`（`soma`，1/1 10:00）",
			"- ✅ 完成 `old`（`soma`，1/1 09:00）",
		].join("\n"),
	);
});

test("a job that has waited for the human over three days is set aside among the rest, and not counted", () => {
	const text = boardText(
		[
			job("old-ask", { status: "done", outcome: "需要你", updated: "2026-12-29T07:59:59.000Z" }),
			job("old-block", { status: "blocked", updated: "2026-12-01T08:00:00.000Z" }),
			job("just-in-time", { status: "done", outcome: "需要你", updated: "2026-12-29T08:00:00.000Z" }),
			job("finished", { status: "done", outcome: "完成", updated: "2026-12-30T08:00:00.000Z" }),
			job("long-run", { updated: "2026-12-01T08:00:00.000Z" }),
		],
		"UTC",
		NOW,
	);

	expect(text).toContain("等你 1 件，進行中 1 件");
	expect([...text.matchAll(/^- (\S+ \S+) `([^`]+)`/gm)].map(([, label, card]) => [card, label])).toEqual([
		["just-in-time", "🔴 等你"],
		["long-run", "🟢 進行中"],
		["finished", "✅ 完成"],
		["old-ask", "⚪ 擱置"],
		["old-block", "⚪ 擱置"],
	]);
});

test("a card with a link is named by it, and one without keeps its code span", () => {
	const text = boardText(
		[job("pick"), job("other", { updated: "2027-01-01T05:00:00.000Z" })],
		"UTC",
		NOW,
		new Map([["pick", "https://t.me/soma_bot/7"]]),
	);
	expect(text).toContain("- 🟢 進行中 [pick](https://t.me/soma_bot/7)（`soma`，1/1 06:05）");
	expect(text).toContain("- 🟢 進行中 `other`（`soma`，1/1 05:00）");
});

test("a name shows as written inside its link: every markdown punctuation mark is escaped", () => {
	const punctuation = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~";
	const name = `notes.md [a]_b*c\`d\\e ${punctuation}`;
	const url = "https://t.me/soma_bot/7";
	const escaped = [...name].map((each) => (punctuation.includes(each) ? `\\${each}` : each)).join("");
	expect(boardText([job(name)], "UTC", NOW, new Map([[name, url]]))).toContain(`- 🟢 進行中 [${escaped}](${url})（`);
	expect(boardText([job("a\n b")], "UTC", NOW, new Map([["a\n b", url]]))).toContain(`[a b](${url})（`);
	expect(boardText([job(" ")], "UTC", NOW, new Map([[" ", url]]))).toContain(`[\\?](${url})（`);
});

test("a board keeps to its rows and counts the rest, and a name cannot end its code span", () => {
	const many = Array.from({ length: BOARD_ROWS + 3 }, (_, at) => job(`job-${at}`));
	const text = boardText(many, "UTC", NOW);
	expect(text.match(/🟢/g)).toHaveLength(BOARD_ROWS);
	expect(text).toContain("另有 3 件");
	expect(boardText([job("a`b\nc")], "UTC", NOW)).toContain("`a b c`（");
	expect(boardText([], "UTC", NOW)).toContain("目前沒有工作");
});

test("/jobs sends a board without a round, and each change of the jobs edits it", async () => {
	const { api, jobs, start } = await setup();
	jobs.show([job("a")]);
	const { human, onError } = start();

	api.deliver("/jobs", CHAT);
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	expect(api.sent[0]).toMatchObject({ rich: true, text: boardText([job("a")], "Asia/Taipei", NOW) });

	jobs.show([job("a", { status: "blocked" })]);
	await vi.waitFor(() => expect(api.edits).toHaveLength(1));
	expect(api.edits[0]).toEqual({
		message_id: api.receipts[0]?.message_id,
		text: boardText([job("a", { status: "blocked" })], "Asia/Taipei", NOW),
	});
	expect(human.inputs).toEqual([]);
	expect(onError).not.toHaveBeenCalled();
});

test("a second /jobs leaves the first board pointing to it, and only the newest is updated", async () => {
	const { api, jobs, start } = await setup();
	jobs.show([job("a")]);
	start();

	api.deliver("/jobs", CHAT);
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	api.deliver("/jobs@soma_bot", CHAT);
	await vi.waitFor(() => expect(api.edits).toHaveLength(1));
	jobs.show([job("b")]);
	await vi.waitFor(() => expect(api.edits).toHaveLength(2));

	const [first, second] = api.receipts.map(({ message_id }) => message_id);
	expect(api.edits).toEqual([
		{ message_id: first, text: BOARD_MOVED },
		{ message_id: second, text: boardText([job("b")], "Asia/Taipei", NOW) },
	]);
});

test("a restart brings the newest board up to date and goes on updating it", async () => {
	const { api, jobs, start } = await setup();
	jobs.show([job("a")]);
	const first = start();
	api.deliver("/jobs", CHAT);
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	await pause();
	await first.stop();

	jobs.show([job("a", { status: "done", outcome: "完成" })]);
	const { onError } = start();
	await vi.waitFor(() => expect(api.edits).toHaveLength(1));
	expect(api.edits[0]?.text).toContain("✅ 完成");
	expect(api.sent).toHaveLength(1);
	expect(onError).not.toHaveBeenCalled();
});

test("a board that already shows the jobs, or that the human deleted, is no error", async () => {
	const { api, root, jobs, start } = await setup();
	jobs.show([job("a")]);
	const first = start();
	api.deliver("/jobs", CHAT);
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	await pause();
	await first.stop();

	const same = start();
	await vi.waitFor(() => expect(api.methods.filter((method) => method === "editMessageText")).toHaveLength(1));
	await pause();
	await same.stop();
	await openBoardMessage(root, TELEGRAM, context).record(9_999);
	const gone = start();
	await vi.waitFor(() => expect(api.methods.filter((method) => method === "editMessageText")).toHaveLength(2));
	await pause();

	expect(api.edits).toEqual([]);
	expect(same.onError).not.toHaveBeenCalled();
	expect(gone.onError).not.toHaveBeenCalled();
});

test("before the jobs were read, /jobs says so and not that there are none", async () => {
	const { api, start } = await setup();
	start();
	api.deliver("/jobs", CHAT);
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	expect(api.sent[0]?.text).toContain("讀不到");
});

test("/jobs in a job's topic shows the board there and never reaches the agent; other slash texts still do", async () => {
	const { api, root, jobs, start } = await setup();
	const jobTopics = openJobTopics(root, TELEGRAM, context);
	jobs.show([job("pick")]);
	const { human } = start({ topics: true, jobTopics });
	human.emit({
		type: "notice",
		kind: "report",
		class: "outcome",
		content: "pick 完成",
		job: { key: "card:pick", name: "pick" },
	});
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	const thread = api.topics[0]?.message_thread_id;
	await vi.waitFor(async () =>
		expect(await jobTopics.ofThread(thread ?? 0)).toMatchObject({ notice: "[通知] pick 完成" }),
	);

	api.deliver("/jobs", CHAT, undefined, thread);
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	expect(api.sent[1]).toMatchObject({
		thread,
		text: boardText([job("pick")], "Asia/Taipei", NOW, new Map([["pick", `https://t.me/soma_bot/${thread}`]])),
	});
	expect(human.prompts).toEqual([]);

	api.deliver("/jobs 有幾個", CHAT, undefined, thread);
	await vi.waitFor(() => expect(human.prompts).toHaveLength(1));
});

test("the chat's command menu lists /jobs, and /soma only with topics", async () => {
	const { api, start } = await setup();
	const first = start();
	await vi.waitFor(() => expect(api.commands).toHaveLength(1));
	await first.stop();
	start({ topics: true });
	await vi.waitFor(() => expect(api.commands).toHaveLength(2));

	expect(api.commands.map(({ commands }) => (commands as { command: string }[]).map(({ command }) => command))).toEqual(
		[["jobs"], ["jobs", "soma"]],
	);
	expect(api.commands[0]?.scope).toEqual({ type: "chat", chat_id: CHAT });
});

test("with topics, the board gains a job's link when its topic is made, and changes or drops it when it is replaced or forgotten", async () => {
	const { api, root, jobs, start } = await setup();
	api.username = "board_bot";
	const jobTopics = openJobTopics(root, TELEGRAM, context);
	await openJobTopics(root, "chat.telegram/another-bot", context).record("card:other", 99);
	const listed = [job("pick"), job("other", { updated: "2027-01-01T05:00:00.000Z" })];
	jobs.show(listed);
	const { human } = start({ topics: true, jobTopics });
	const board = (thread?: number) =>
		boardText(
			listed,
			"Asia/Taipei",
			NOW,
			new Map(thread === undefined ? [] : [["pick", `https://t.me/board_bot/${thread}`]]),
		);
	const lastEdit = () => api.edits.at(-1)?.text;

	api.deliver("/jobs", CHAT);
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	expect(api.sent[0]?.text).toBe(board());

	human.emit(notice("pick"));
	await vi.waitFor(() => expect(lastEdit()).toBe(board(api.topics[0]?.message_thread_id)));

	api.deleteTopic(api.topics[0]?.message_thread_id ?? 0);
	human.emit(notice("pick"));
	await vi.waitFor(() => expect(api.topics).toHaveLength(2));
	await vi.waitFor(() => expect(lastEdit()).toBe(board(api.topics[1]?.message_thread_id)));

	api.deleteTopic(api.topics[1]?.message_thread_id ?? 0);
	api.failing.add("createForumTopic");
	human.emit(notice("pick"));
	await vi.waitFor(async () => expect(await jobTopics.find("card:pick")).toBeUndefined());
	await vi.waitFor(() => expect(lastEdit()).toBe(board()));
	expect(api.sent.filter(({ text }) => text.startsWith("**工作看板**"))).toHaveLength(1);
});

test("a restart's first edit keeps the links, named by the one getMe each process asks", async () => {
	const { api, root, jobs, start } = await setup();
	const jobTopics = openJobTopics(root, TELEGRAM, context);
	jobs.show([job("pick")]);
	const first = start({ topics: true, jobTopics });
	first.human.emit(notice("pick"));
	await vi.waitFor(async () => expect(await jobTopics.find("card:pick")).toBeDefined());
	const thread = api.topics[0]?.message_thread_id;
	api.deliver("/jobs", CHAT);
	await vi.waitFor(() =>
		expect(api.sent.some(({ text }) => text.includes(`(https://t.me/soma_bot/${thread})`))).toBe(true),
	);
	await pause();
	await first.stop();

	api.username = "renamed_bot";
	const done = [job("pick", { status: "done", outcome: "完成" })];
	jobs.show(done);
	const { onError } = start({ topics: true, jobTopics });
	await vi.waitFor(() => expect(api.edits).toHaveLength(1));
	expect(api.edits[0]?.text).toBe(
		boardText(done, "Asia/Taipei", NOW, new Map([["pick", `https://t.me/renamed_bot/${thread}`]])),
	);
	expect(api.methods.filter((method) => method === "getMe")).toHaveLength(2);
	expect(onError).not.toHaveBeenCalled();
});

test("with topics off, or the bot's topics off, a job's topic gets no link, and off getMe is not asked", async () => {
	const { api, root, jobs, start } = await setup();
	const jobTopics = openJobTopics(root, TELEGRAM, context);
	await jobTopics.record("card:pick", 5);
	jobs.show([job("pick")]);
	const off = start({ jobTopics });
	api.deliver("/jobs", CHAT);
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	expect(api.sent[0]?.text).toBe(boardText([job("pick")], "Asia/Taipei", NOW));
	expect(api.methods).not.toContain("getMe");
	await pause();
	await off.stop();

	api.hasTopics = false;
	start({ topics: true, jobTopics });
	api.deliver("/jobs", CHAT);
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	expect(api.methods).toContain("getMe");
	expect(api.sent[1]?.text).toBe(boardText([job("pick")], "Asia/Taipei", NOW));
});

test("a failure to read the topics is reported, and the board is shown without links", async () => {
	const { api, root, jobs, start } = await setup();
	const stored = openJobTopics(root, TELEGRAM, context);
	await stored.record("card:pick", 5);
	const jobTopics = { ...stored, find: () => Promise.reject(new Error("the db is closed")) };
	jobs.show([job("pick")]);
	const { onError } = start({ topics: true, jobTopics });
	api.deliver("/jobs", CHAT);
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	expect(api.sent[0]?.text).toBe(boardText([job("pick")], "Asia/Taipei", NOW));
	expect(onError).toHaveBeenCalledWith(
		expect.objectContaining({
			message: expect.stringMatching(/^board: the topics could not be read.*the db is closed$/),
		}),
	);
});
