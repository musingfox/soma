import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, expect, test, vi } from "vitest";
import { FakeHumanPort } from "../../../src/adapters/fake-human/index.ts";
import { FakeBotApi } from "../../../src/adapters/fake-telegram/index.ts";
import { runTelegram, type TelegramOptions } from "../../../src/adapters/telegram/index.ts";
import { SWEEP_EVERY_MS, SWEEP_FIRST_MS } from "../../../src/adapters/telegram/topic-sweep.ts";
import { jobsView } from "../../../src/core/extensions/dispatch/sidecar.ts";
import { openBoardMessage, openJobTopics, openOutbox } from "../../../src/core/outbox.ts";
import type { Choices, NoticeEvent, NoticeJob } from "../../../src/ports/human.ts";
import type { JobView } from "../../../src/ports/jobs.ts";

const context = BACKGROUND_CONTEXT;
const TOKEN = "123:sweep";
const CHAT = 42;
const TELEGRAM = "chat.telegram";
const NOW = Date.parse("2027-01-02T00:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
	vi.restoreAllMocks();
});

const iso = (ms: number) => new Date(ms).toISOString();

/** A job that finished with 完成 ten days before `NOW`, changed as `extra` says. */
const job = (card: string, extra: Partial<JobView> = {}): JobView => ({
	card,
	status: "done",
	outcome: "完成",
	repo: "/repos/soma",
	updated: iso(NOW - 10 * DAY),
	...extra,
});

const about = (card: string): NoticeJob => ({ key: `card:${card}`, name: card });

const notice = (content: string, job: NoticeJob, choices?: Choices): NoticeEvent => ({
	type: "notice",
	kind: choices === undefined ? "report" : "question",
	class: choices === undefined ? "outcome" : "action",
	content,
	...(choices && { choices }),
	job,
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
	const topics = openJobTopics(root, TELEGRAM, context);
	const jobs = jobsView();
	const clock = { now: NOW };
	// The looks' timers, fired by hand; any other wait runs on the real clock.
	const sweeps: { run: () => void; ms: number; cancelled: boolean }[] = [];
	const setTimer = (run: () => void, ms: number) => {
		if (ms !== SWEEP_FIRST_MS && ms !== SWEEP_EVERY_MS) {
			const timer = setTimeout(run, ms);
			return () => clearTimeout(timer);
		}
		const timer = { run, ms, cancelled: false };
		sweeps.push(timer);
		return () => {
			timer.cancelled = true;
		};
	};
	const logged = vi.spyOn(console, "error").mockImplementation(() => {});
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
			topics: true,
			jobTopics: topics,
			jobs: jobs.view,
			now: () => clock.now,
			setTimer,
			...extra,
		});
		const stop = () => {
			controller.abort();
			return running;
		};
		cleanup.push(stop);
		return { human, onError, stop };
	};
	/** Fires the pending look and waits until it is over, which the next one's timer says. */
	const look = async () => {
		const count = sweeps.length;
		const pending = sweeps.at(-1);
		if (pending === undefined || pending.cancelled) throw new Error("no look pending");
		pending.run();
		await vi.waitFor(() => expect(sweeps).toHaveLength(count + 1));
	};
	/** A topic soma made for `card` before this start, recorded with its last activity at `active`, if any. */
	const recorded = async (card: string, thread: number, active?: number) => {
		api.addTopic(CHAT, thread, card);
		await topics.record(`card:${card}`, thread);
		if (active !== undefined) await topics.active(thread, active);
	};
	const lines = () => logged.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("topics:"));
	return { api, root, topics, jobs, clock, sweeps, start, look, recorded, lines };
}

const errorsOf = (onError: ReturnType<typeof vi.fn>) =>
	onError.mock.calls.map(([error]) => (error instanceof Error ? error.message : String(error)));

test("soma looks 10 minutes after start and then hourly; a record with no activity is stamped and kept by the first look, and its topic deleted after three quiet days", async () => {
	const { api, topics, jobs, clock, sweeps, start, look, recorded, lines } = await setup();
	jobs.show([job("pick")]);
	await recorded("pick", 500);
	const { onError, stop } = start();

	expect(sweeps.map((timer) => timer.ms)).toEqual([SWEEP_FIRST_MS]);
	await look();
	expect(api.deletions).toEqual([]);
	expect(await topics.recorded()).toEqual([{ job: "card:pick", thread: 500, active: NOW }]);
	expect(sweeps.map((timer) => timer.ms)).toEqual([SWEEP_FIRST_MS, SWEEP_EVERY_MS]);

	clock.now = NOW + 3 * DAY;
	await look();
	expect(api.deletions).toEqual([]);

	clock.now = NOW + 3 * DAY + 1;
	await look();
	expect(api.deletions).toEqual([500]);
	expect(await topics.recorded()).toEqual([]);
	expect(lines()).toEqual([
		"[soma] telegram: topics: deleted the topic of card:pick (thread 500), finished and quiet for three days",
	]);
	expect(errorsOf(onError)).toEqual([]);

	await stop();
	expect(sweeps.at(-1)?.cancelled).toBe(true);
	expect(api.methods).toEqual(["deleteForumTopic"]);
});

test("only a finished job's topic is deleted: not one that asks, failed, is unknown or running, changed lately, a foreign agent's, one off the list, the human's own or another bot's", async () => {
	const { api, root, jobs, start, look, recorded } = await setup();
	const old = NOW - 5 * DAY;
	jobs.show([
		job("done"),
		job("idle", { status: "idle" }),
		job("asks", { outcome: "需要你" }),
		job("failed", { outcome: "失敗" }),
		job("unknown", { outcome: "未知" }),
		job("none", { outcome: null }),
		job("working", { status: "working" }),
		job("blocked", { status: "blocked" }),
		job("error", { status: "error" }),
		job("changed", { updated: iso(NOW - 2 * DAY) }),
		job("talked"),
		job("other"),
	]);
	const cards = ["done", "idle", "asks", "failed", "unknown", "none", "working", "blocked", "error", "changed"];
	for (const [index, card] of cards.entries()) await recorded(card, 100 + index, old);
	await recorded("talked", 120, NOW - 2 * DAY);
	await recorded("gone-from-list", 121, old);
	const topics = openJobTopics(root, TELEGRAM, context);
	api.addTopic(CHAT, 122, "外部 agent");
	await topics.record("foreign:pane-1", 122);
	await topics.active(122, old);
	api.addTopic(CHAT, 123, "the human's own");
	const other = openJobTopics(root, "chat.other", context);
	api.addTopic(CHAT, 124, "other");
	await other.record("card:other", 124);
	await other.active(124, old);
	start();

	await look();

	expect(api.deletions).toEqual([100, 101]);
	expect((await topics.recorded()).map((topic) => topic.thread)).toEqual([
		102, 103, 104, 105, 106, 107, 108, 109, 120, 121, 122,
	]);
	expect(await other.recorded()).toEqual([{ job: "card:other", thread: 124, active: old }]);
});

test("while the dispatch list has not been read, no topic is deleted", async () => {
	const { api, jobs, start, look, recorded } = await setup();
	await recorded("pick", 500, NOW - 5 * DAY);
	start();

	await look();
	expect(api.deletions).toEqual([]);

	jobs.show([job("pick")]);
	await look();
	expect(api.deletions).toEqual([500]);
});

test("a message soma sent to a topic, and one the human wrote, a /soma question or a press there, each keep it three more days", async () => {
	const { api, topics, jobs, clock, start, look, recorded } = await setup();
	const cards = ["sent", "wrote", "asked", "pressed", "quiet"];
	jobs.show(cards.map((card) => job(card)));
	for (const [index, card] of cards.entries()) await recorded(card, 200 + index, NOW - 5 * DAY);
	clock.now = NOW - 5 * DAY;
	const { human } = start();
	const choices: Choices = { card: "pressed", fingerprint: "f00d", options: [{ id: "1", label: "Yes" }] };
	human.emit(notice("pressed 在問", about("pressed"), choices));
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));

	clock.now = NOW;
	human.emit(notice("sent 完成", about("sent")));
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	api.deliver("再跑一次", CHAT, undefined, 201);
	await vi.waitFor(() => expect(human.prompts).toHaveLength(1));
	api.deliver("/soma 這做了什麼", CHAT, undefined, 202);
	await vi.waitFor(() => expect(human.inputs).toHaveLength(1));
	api.press("1:f00d:pressed", CHAT);
	await vi.waitFor(() => expect(human.answers).toHaveLength(1));
	await vi.waitFor(async () =>
		expect((await topics.recorded()).filter((topic) => topic.active === NOW).map((topic) => topic.thread)).toEqual([
			200, 201, 202, 203,
		]),
	);

	clock.now = NOW + 2 * DAY;
	await look();

	expect(api.deletions).toEqual([204]);
});

test("the job and its topic are read again right before each delete, so one that moved meanwhile keeps its topic", async () => {
	const { api, jobs, start, look, recorded } = await setup();
	jobs.show([job("first"), job("runs-again"), job("talked")]);
	await recorded("first", 300, NOW - 5 * DAY);
	await recorded("runs-again", 301, NOW - 5 * DAY);
	await recorded("talked", 302, NOW - 5 * DAY);
	const { human } = start();
	api.stalling.add("deleteForumTopic");

	const looking = look();
	await vi.waitFor(() => expect(api.methods).toContain("deleteForumTopic"));
	jobs.show([job("first"), job("runs-again", { status: "working", updated: iso(NOW) }), job("talked")]);
	api.deliver("還在嗎", CHAT, undefined, 302);
	await vi.waitFor(() => expect(human.prompts).toHaveLength(1));
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	api.stalling.delete("deleteForumTopic");
	api.release();
	await looking;

	expect(api.deletions).toEqual([300]);
});

test("a topic a text is still on its way to is not deleted", async () => {
	const { api, jobs, start, look, recorded } = await setup();
	jobs.show([job("texted"), job("quiet")]);
	await recorded("texted", 400, NOW - 5 * DAY);
	await recorded("quiet", 401, NOW - 5 * DAY);
	const { human } = start();
	api.stalling.add("sendRichMessage");
	human.emit(notice("texted 完成", about("texted")));
	await vi.waitFor(() => expect(api.methods).toContain("sendRichMessage"));

	await look();
	expect(api.deletions).toEqual([401]);

	api.stalling.delete("sendRichMessage");
	api.release();
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
});

test("a topic a voice is still on its way to is not deleted", async () => {
	const { api, jobs, clock, start, look, recorded } = await setup();
	jobs.show([job("voiced"), job("quiet")]);
	await recorded("voiced", 410, NOW - 5 * DAY);
	await recorded("quiet", 411, NOW - 5 * DAY);
	let rendered = () => {};
	const gate = new Promise<void>((resolve) => {
		rendered = resolve;
	});
	const renderVoice = async () => {
		await gate;
		return new Uint8Array(7).fill(1);
	};
	const { human } = start({ voice: true, renderVoice });
	human.emit(notice("voiced 完成", about("voiced")));
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));

	clock.now = NOW + 3 * DAY + 1;
	await look();
	expect(api.deletions).toEqual([411]);

	rendered();
	await vi.waitFor(() => expect(api.voices).toHaveLength(1));
});

test("a topic with a message a stop left unsent in the outbox is not deleted", async () => {
	const { api, root, jobs, start, look, recorded } = await setup();
	jobs.show([job("left")]);
	await recorded("left", 450, NOW - 5 * DAY);
	const outbox = openOutbox(root, TELEGRAM, context);
	await outbox.open({ id: "left-1", parts: ["left 完成"], extra: { rich: true, job: about("left") } });
	api.stalling.add("sendRichMessage");
	start({ outbox });
	await vi.waitFor(() => expect(api.methods).toContain("sendRichMessage"));

	await look();
	expect(api.deletions).toEqual([]);

	api.stalling.delete("sendRichMessage");
	api.release();
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
});

test("a topic deleted, or that Telegram says does not exist, is forgotten, and the job's next notice makes a new topic at once", async () => {
	const { api, topics, jobs, clock, start, look, lines } = await setup();
	jobs.show([job("kept"), job("gone")]);
	clock.now = NOW - 5 * DAY;
	const { human, onError } = start();
	human.emit(notice("kept 完成", about("kept")));
	human.emit(notice("gone 完成", about("gone")));
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	const [kept, gone] = api.topics.map((topic) => topic.message_thread_id);
	api.deleteTopic(gone ?? 0);

	clock.now = NOW;
	await look();
	expect(api.deletions).toEqual([kept]);
	expect(await topics.recorded()).toEqual([]);
	expect(lines()).toEqual([
		`[soma] telegram: topics: deleted the topic of card:kept (thread ${kept}), finished and quiet for three days`,
		`[soma] telegram: topics: the topic of card:gone (thread ${gone}) was already gone; its record is forgotten`,
	]);

	const before = api.methods.length;
	human.emit(notice("kept 又完成", about("kept")));
	human.emit(notice("gone 又完成", about("gone")));
	await vi.waitFor(() => expect(api.sent).toHaveLength(4));
	expect(api.methods.slice(before)).toEqual([
		"createForumTopic",
		"sendRichMessage",
		"createForumTopic",
		"sendRichMessage",
	]);
	expect(api.sent.slice(2).map((each) => each.thread)).toEqual(api.topics.slice(2).map((t) => t.message_thread_id));
	expect(errorsOf(onError)).toEqual([]);
});

test("a delete that fails otherwise is reported and tried again at the next look, and stops neither the other deletes nor the looks", async () => {
	const { api, topics, jobs, start, look, recorded } = await setup();
	jobs.show([job("refused"), job("next")]);
	await recorded("refused", 600, NOW - 5 * DAY);
	await recorded("next", 601, NOW - 5 * DAY);
	api.refusing.set("deleteForumTopic", 1);
	const { onError } = start();

	await look();
	expect(api.deletions).toEqual([601]);
	expect(await topics.recorded()).toEqual([{ job: "card:refused", thread: 600, active: NOW - 5 * DAY }]);
	expect(errorsOf(onError)).toEqual([expect.stringContaining("deleteForumTopic: Bad Request")]);

	await look();
	expect(api.deletions).toEqual([601, 600]);
	expect(await topics.recorded()).toEqual([]);
});

test("the board drops a job's link once its topic is deleted", async () => {
	const { api, root, jobs, start, look, recorded } = await setup();
	jobs.show([job("pick")]);
	await recorded("pick", 500, NOW - 4 * DAY);
	start({ board: { jobs: jobs.view, message: openBoardMessage(root, TELEGRAM, context) } });
	api.deliver("/jobs", CHAT);
	await vi.waitFor(() => expect(api.sent.at(-1)?.text).toContain("(https://t.me/soma_bot/500)"));

	await look();

	expect(api.deletions).toEqual([500]);
	await vi.waitFor(() => expect(api.edits.at(-1)?.text).toContain("`pick`"));
});
