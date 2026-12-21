import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, expect, test, vi } from "vitest";
import { FakeHumanPort } from "../../../src/adapters/fake-human/index.ts";
import { FakeBotApi } from "../../../src/adapters/fake-telegram/index.ts";
import { runTelegram, type TelegramOptions } from "../../../src/adapters/telegram/index.ts";
import { openItemMessages, openJobTopics, openOutbox } from "../../../src/core/outbox.ts";
import type { Choices, NoticeEvent, NoticeJob } from "../../../src/ports/human.ts";

const context = BACKGROUND_CONTEXT;
const TOKEN = "123:topics";
const CHAT = 42;
const TELEGRAM = "chat.telegram";
const PICK: NoticeJob = { key: "card:pick", name: "pick" };
const PANE: NoticeJob = { key: "foreign:pane-1", name: "外部 agent Window 1（session work）" };
const OPTIONS = [
	{ id: "1", label: "Yes" },
	{ id: "2", label: "No" },
];
const PROMPT: Choices = { card: "pick", fingerprint: "f00d", options: OPTIONS };
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

async function bot(topics = true) {
	const api = new FakeBotApi(TOKEN);
	api.hasTopics = topics;
	const apiBase = await api.listen();
	cleanup.push(() => api.close());
	return { api, apiBase };
}

/** A root conversation to keep the db records in, as `src/main.ts` keeps them; a restart opens them again on it. */
async function db() {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const harness = await Harness.open(new MemoryStorage(), { models, registry: createRegistry() }, context);
	cleanup.push(() => harness.close(context));
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	return {
		outbox: () => openOutbox(root, TELEGRAM, context),
		items: () => openItemMessages(root, TELEGRAM, context),
		jobTopics: () => openJobTopics(root, TELEGRAM, context),
	};
}

function start(apiBase: string, extra: Partial<TelegramOptions> = {}) {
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
		...extra,
	});
	const stop = () => {
		controller.abort();
		return running;
	};
	cleanup.push(stop);
	return { human, onError, stop };
}

const notice = (content: string, job?: NoticeJob, choices?: Choices): NoticeEvent => ({
	type: "notice",
	kind: choices === undefined ? "report" : "question",
	class: choices === undefined ? "outcome" : "action",
	content,
	...(choices && { choices }),
	...(job && { job }),
});

const pause = () => new Promise((resolve) => setTimeout(resolve, 50));

/** What each message sent shows, and in which topic: none for the main chat. */
const where = (api: FakeBotApi) => api.sent.map(({ text, thread }) => [text, thread]);

const errorsOf = (onError: ReturnType<typeof vi.fn>) =>
	onError.mock.calls.map(([error]) => (error instanceof Error ? error.message : String(error)));

test("with topics off, a notice about a job goes to the main chat as before, and the bot is not asked about topics", async () => {
	const { api, apiBase } = await bot();
	const { human } = start(apiBase, { topics: false });

	human.emit(notice("pick 完成", PICK));
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	await pause();

	expect(api.sent).toEqual([{ chat_id: CHAT, text: "[通知] pick 完成", rich: true }]);
	expect(api.methods).toEqual(["sendRichMessage"]);
});

test("with topics on and the bot's off, every message goes to the main chat, told once, and no setting changes", async () => {
	const { api, apiBase } = await bot(false);
	const { human, onError } = start(apiBase);

	human.emit(notice("pick 完成", PICK));
	human.emit(notice("pane 在問", PANE));
	human.emit(notice("pick 又完成", PICK));
	await vi.waitFor(() => expect(api.sent).toHaveLength(3));
	await pause();

	expect(where(api)).toEqual([
		["[通知] pick 完成", undefined],
		["[通知] pane 在問", undefined],
		["[通知] pick 又完成", undefined],
	]);
	expect(api.methods).toEqual(["getMe", "sendRichMessage", "sendRichMessage", "sendRichMessage"]);
	expect(errorsOf(onError)).toEqual([
		"topics: getMe says the bot has no topics (has_topics_enabled); every message goes to the main chat",
	]);
});

test("each job's notices go to a topic of its own, made at its first and named for the job; the rest stays in the main chat", async () => {
	const { api, apiBase } = await bot();
	const { human, onError } = start(apiBase);

	human.emit(notice("pick 卡在提示上", PICK, PROMPT));
	human.emit(notice("pane 在問", PANE));
	human.emit(notice("摘要：兩件事"));
	human.emit(notice("pick 完成", PICK));
	human.emit({ type: "answer", requestId: "telegram:900", content: "好的" });
	human.emit({ type: "failure", requestId: "telegram:901", reason: "模型出錯" });
	human.emit({ type: "failure", requestId: "schedule:r1:1", reason: "模型出錯", class: "outcome" });
	human.emit({ type: "answer", requestId: "schedule:r1:2", content: "排程的回答", class: "outcome" });
	await vi.waitFor(() => expect(api.sent).toHaveLength(8));
	await pause();

	const [pick, pane] = api.topics;
	expect(api.topics).toEqual([
		{ chat_id: CHAT, message_thread_id: pick?.message_thread_id, name: "pick" },
		{ chat_id: CHAT, message_thread_id: pane?.message_thread_id, name: "外部 agent Window 1（session work）" },
	]);
	expect(where(api)).toEqual([
		["[問題] pick 卡在提示上", pick?.message_thread_id],
		["[通知] pane 在問", pane?.message_thread_id],
		["[通知] 摘要：兩件事", undefined],
		["[通知] pick 完成", pick?.message_thread_id],
		["好的", undefined],
		["[失敗] 模型出錯", undefined],
		["[失敗] schedule:r1:1 那一輪：模型出錯", undefined],
		["[通知] 排程的回答", undefined],
	]);
	// The prompt's buttons go with it into the topic.
	expect(api.sent[0]?.reply_markup?.inline_keyboard.flat().map((button) => button.text)).toEqual(["Yes", "No"]);
	expect(api.methods.filter((method) => method === "getMe" || method === "createForumTopic")).toEqual([
		"getMe",
		"createForumTopic",
		"createForumTopic",
	]);
	expect(onError).not.toHaveBeenCalled();
});

test("a ringing notice's voice goes to its job's topic, which its text and its voice make once between them", async () => {
	const { api, apiBase } = await bot();
	const render = vi.fn(async () => new Uint8Array(7).fill(1));
	const { human } = start(apiBase, { voice: true, renderVoice: render });

	human.emit(notice("pick 完成", PICK));
	human.emit(notice("沒有工作的通知"));
	await vi.waitFor(() => expect(api.voices).toHaveLength(2));
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));

	const thread = api.topics[0]?.message_thread_id;
	expect(api.topics).toHaveLength(1);
	expect(api.voices.map((voice) => voice.thread)).toEqual([thread, undefined]);
	expect(where(api)).toEqual([
		["[通知] pick 完成", thread],
		["[通知] 沒有工作的通知", undefined],
	]);
});

test("which topic a job has survives a restart: its next notice goes on there, and no topic is made again", async () => {
	const { api, apiBase } = await bot();
	const store = await db();
	const first = start(apiBase, { jobTopics: store.jobTopics() });
	first.human.emit(notice("pick 第一輪", PICK));
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	await first.stop();

	const second = start(apiBase, { jobTopics: store.jobTopics() });
	second.human.emit(notice("pick 第二輪", PICK));
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	await pause();

	const thread = api.topics[0]?.message_thread_id;
	expect(api.topics).toHaveLength(1);
	expect(where(api)).toEqual([
		["[通知] pick 第一輪", thread],
		["[通知] pick 第二輪", thread],
	]);
	expect(await store.jobTopics().find(PICK.key)).toBe(thread);
});

test("a topic the human deleted gets a new one, the message goes there, and the job's later notices follow, after a restart too", async () => {
	const { api, apiBase } = await bot();
	const store = await db();
	const first = start(apiBase, { jobTopics: store.jobTopics() });
	first.human.emit(notice("pick 第一輪", PICK));
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	const gone = api.topics[0]?.message_thread_id ?? 0;
	api.deleteTopic(gone);

	first.human.emit(notice("pick 第二輪", PICK));
	first.human.emit(notice("pick 第三輪", PICK));
	await vi.waitFor(() => expect(api.sent).toHaveLength(3));
	await first.stop();
	const renewed = api.topics[1]?.message_thread_id;
	expect(api.topics.map((topic) => topic.name)).toEqual(["pick", "pick"]);
	expect(errorsOf(first.onError)).toEqual([
		`topics: topic ${gone} is gone (sendRichMessage: Bad Request: message thread not found); card:pick gets a new one`,
	]);

	const second = start(apiBase, { jobTopics: store.jobTopics() });
	second.human.emit(notice("pick 第四輪", PICK));
	await vi.waitFor(() => expect(api.sent).toHaveLength(4));
	await pause();
	expect(api.topics).toHaveLength(2);
	expect(where(api)).toEqual([
		["[通知] pick 第一輪", gone],
		["[通知] pick 第二輪", renewed],
		["[通知] pick 第三輪", renewed],
		["[通知] pick 第四輪", renewed],
	]);
});

test("a topic gone under a message in parts takes the rest of its parts, and a refused rich message's parts, to the new one", async () => {
	const { api, apiBase } = await bot();
	const { human } = start(apiBase);
	human.emit(notice("pick 第一輪", PICK));
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	const gone = api.topics[0]?.message_thread_id ?? 0;
	api.deleteTopic(gone);

	// Refused as a rich message, it goes as HTML parts, the first of which finds the topic gone.
	api.refusing.set("sendRichMessage", 1);
	human.emit(notice(`${"一行字\n".repeat(1200)}完`, PICK));
	await vi.waitFor(() => expect(api.sent.length).toBeGreaterThan(2));
	await pause();

	const renewed = api.topics[1]?.message_thread_id;
	expect(renewed).toBeDefined();
	expect(api.sent.slice(1).map((sent) => sent.thread)).toEqual(api.sent.slice(1).map(() => renewed));
	expect(api.sent.at(-1)?.text).toContain("完");
});

test("a topic Telegram refuses to make, or does not answer for, leaves the message in the main chat; the job's next notice tries again", async () => {
	const { api, apiBase } = await bot();
	const { human, onError } = start(apiBase);

	api.refusing.set("createForumTopic", 1);
	human.emit(notice("pick 第一輪", PICK));
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	api.dropping.add("createForumTopic");
	human.emit(notice("pick 第二輪", PICK));
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	api.dropping.delete("createForumTopic");
	human.emit(notice("pick 第三輪", PICK));
	await vi.waitFor(() => expect(api.sent).toHaveLength(3));
	await pause();

	const thread = api.topics[0]?.message_thread_id;
	expect(api.topics).toHaveLength(1);
	expect(where(api)).toEqual([
		["[通知] pick 第一輪", undefined],
		["[通知] pick 第二輪", undefined],
		["[通知] pick 第三輪", thread],
	]);
	// One try each: an unanswered one may have made a topic, so it is never tried again for the same message.
	expect(api.methods.filter((method) => method === "createForumTopic")).toHaveLength(3);
	expect(errorsOf(onError)).toEqual([
		expect.stringMatching(
			/^topics: no topic made for card:pick; its message goes to the main chat: createForumTopic: /,
		),
		expect.stringMatching(/^topics: no topic made for card:pick; its message goes to the main chat: /),
	]);
});

test("a notice about a job that a stop left unsent goes, after the restart, to the job's topic", async () => {
	const { api, apiBase } = await bot();
	const store = await db();
	const first = start(apiBase, { outbox: store.outbox(), jobTopics: store.jobTopics() });
	first.human.emit(notice("pick 第一輪", PICK));
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	api.dropping.add("sendRichMessage");
	first.human.emit(notice("pick 第二輪", PICK));
	await vi.waitFor(() => expect(api.methods.filter((method) => method === "sendRichMessage")).toHaveLength(3));
	await first.stop();
	expect((await store.outbox().pending()).map((record) => record.extra)).toEqual([{ rich: true, job: PICK }]);

	api.dropping.delete("sendRichMessage");
	start(apiBase, { outbox: store.outbox(), jobTopics: store.jobTopics() });
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	await pause();

	const thread = api.topics[0]?.message_thread_id;
	expect(api.topics).toHaveLength(1);
	expect(where(api)).toEqual([
		["[通知] pick 第一輪", thread],
		["[通知] pick 第二輪", thread],
	]);
	expect(await store.outbox().pending()).toEqual([]);
});

test("a press on a button in a topic is answered as in the main chat", async () => {
	const { api, apiBase } = await bot();
	const { human } = start(apiBase);
	human.emit(notice("pick 卡在提示上", PICK, PROMPT));
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));

	const press = api.press("2:f00d:pick", CHAT);
	expect(press.callback_query.message.message_thread_id).toBe(api.topics[0]?.message_thread_id);
	await vi.waitFor(() => expect(api.calls).toHaveLength(2));

	expect(human.answers).toEqual([{ card: "pick", answer: { option: "2", fingerprint: "f00d" } }]);
	expect(api.calls).toEqual([
		{ method: "answerCallbackQuery", params: { callback_query_id: press.callback_query.id, text: "已選：No" } },
		{
			method: "editMessageReplyMarkup",
			params: {
				chat_id: CHAT,
				message_id: api.receipts[0]?.message_id,
				reply_markup: { inline_keyboard: [[{ text: "已選：No", disabled: {} }]] },
			},
		},
	]);
	expect(api.sent).toHaveLength(1);
});

test("a reply written in a topic is answered in that topic, naming it, now or once its text went", async () => {
	const { api, apiBase } = await bot();
	const store = await db();
	const { human } = start(apiBase, { items: store.items() });
	human.emit(notice("pick 卡在提示上", PICK, PROMPT));
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	const thread = api.topics[0]?.message_thread_id;
	const shown = api.receipts[0]?.message_id ?? 0;

	human.replyOutcome = { sent: true, chose: "Yes" };
	const now = api.deliver("1", CHAT, shown);
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	human.replyOutcome = { sent: "pending", declined: "No" };
	const later = api.deliver("先別跑", CHAT, shown);
	await vi.waitFor(() => expect(api.reactions).toHaveLength(1));
	human.emit({
		type: "replied",
		requestId: `telegram:${later.message.message_id}`,
		outcome: { sent: true, declined: "No" },
	});
	await vi.waitFor(() => expect(api.sent).toHaveLength(3));

	expect(human.replies.map((reply) => reply.text)).toEqual(["1", "先別跑"]);
	expect(api.sent.slice(1)).toEqual([
		{
			chat_id: CHAT,
			text: "已選：Yes",
			rich: true,
			reply_to: now.message.message_id,
			thread,
			message_thread_id: thread,
		},
		{
			chat_id: CHAT,
			text: "已選：No，並送出你的回覆",
			rich: true,
			reply_to: later.message.message_id,
			thread,
			message_thread_id: thread,
		},
	]);
});

test("the answer to a reply whose topic is gone by then goes to the main chat", async () => {
	const { api, apiBase } = await bot();
	const store = await db();
	const { human, onError } = start(apiBase, { items: store.items() });
	human.emit(notice("pick 卡在提示上", PICK, PROMPT));
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	const thread = api.topics[0]?.message_thread_id ?? 0;

	human.replyOutcome = { sent: "pending", declined: "No" };
	const reply = api.deliver("先別跑", CHAT, api.receipts[0]?.message_id);
	await vi.waitFor(() => expect(api.reactions).toHaveLength(1));
	api.deleteTopic(thread);
	human.emit({
		type: "replied",
		requestId: `telegram:${reply.message.message_id}`,
		outcome: { sent: true, declined: "No" },
	});
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));

	expect(api.sent[1]).toEqual({
		chat_id: CHAT,
		text: "已選：No，並送出你的回覆",
		rich: true,
		reply_to: reply.message.message_id,
	});
	expect(errorsOf(onError)).toEqual([
		`topics: topic ${thread} is gone (sendRichMessage: Bad Request: message thread not found); the message goes to the main chat`,
	]);
});

test("with topics off, the answer to a reply in a topic names no thread, as before", async () => {
	const { api, apiBase } = await bot();
	const store = await db();
	const { human } = start(apiBase, { items: store.items(), topics: false });
	human.emit(notice("pick 卡在提示上", PICK, PROMPT));
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));

	human.replyOutcome = { sent: true, chose: "Yes" };
	// Written in a topic the human made, as a chat with topics on lets them.
	api.hasTopics = true;
	const made = await fetch(`${apiBase}/bot${TOKEN}/createForumTopic`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ chat_id: CHAT, name: "mine" }),
	});
	expect(made.ok).toBe(true);
	const reply = api.deliver("1", CHAT, api.receipts[0]?.message_id, api.topics[0]?.message_thread_id);
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));

	// Telegram puts a reply to a message in a topic there all the same.
	expect(api.sent[1]).toEqual({
		chat_id: CHAT,
		text: "已選：Yes",
		rich: true,
		reply_to: reply.message.message_id,
		thread: api.topics[0]?.message_thread_id,
	});
});

test("a job whose name is longer than a topic's gets a topic named by its first 128 characters", async () => {
	const { api, apiBase } = await bot();
	const { human } = start(apiBase);
	const name = `外部 agent ${"視窗".repeat(100)}（session work）`;

	human.emit(notice("它在問", { key: "foreign:pane-2", name }));
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));

	expect(api.topics.map((topic) => topic.name)).toEqual([name.slice(0, 128)]);
	expect(api.sent[0]?.thread).toBe(api.topics[0]?.message_thread_id);
});
