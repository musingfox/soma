import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, expect, test, vi } from "vitest";
import { FakeHumanPort } from "../../../src/adapters/fake-human/index.ts";
import { FakeBotApi } from "../../../src/adapters/fake-telegram/index.ts";
import { runTelegram, type TelegramOptions } from "../../../src/adapters/telegram/index.ts";
import { JobTopicsDoc, NOTICE_KEPT, openItemMessages, openJobTopics, openOutbox } from "../../../src/core/outbox.ts";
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
		root,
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
	human.emit({ type: "answer", requestId: "telegram:123/900", content: "好的" });
	human.emit({ type: "failure", requestId: "telegram:123/901", reason: "模型出錯" });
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
		requestId: `telegram:123/${later.message.message_id}`,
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
		requestId: `telegram:123/${reply.message.message_id}`,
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

/** How soma's tools take `job`, as the model is told it. */
const TOOLS_NAME: Record<string, string> = {
	[PICK.key]: "在 soma 的工具裡，這個 job 是 card「pick」：jobs、screen 用 card 指它。",
	[PANE.key]:
		"在 soma 的工具裡，這個 job 是外部 agent，id「pane-1」：foreign_agents、foreign_result、foreign_prompt 用 id，screen 用 foreign 指它。",
};

/**
 * What the model is given of `text` written in the topic of `job`, whose newest notice there is `notice`, named `name`,
 * the job's name unless a record holds none.
 */
const aboutJob = (job: NoticeJob, notice: string | undefined, text: string, name = job.name) =>
	[
		`[Telegram 討論串「${name}」] 人在這個 job 的討論串裡寫了這則訊息，說的是這個 job。\n${TOOLS_NAME[job.key]}`,
		notice === undefined
			? "soma 沒有記下送到這個討論串的通知。"
			: `soma 送到這個討論串的最新通知：\n<<<\n${notice}\n>>>`,
		text,
	].join("\n\n");

test("a message in a job's topic that starts with /soma is an input about the job carrying its newest notice there; the round's draft, answer and failure go to that topic", async () => {
	const { api, apiBase } = await bot();
	const store = await db();
	const { human, onError } = start(apiBase, { jobTopics: store.jobTopics(), items: store.items(), draftIntervalMs: 0 });
	human.emit(notice("pick 第一輪", PICK));
	human.emit(notice("外部 agent 在問 PR #345", PICK));
	human.emit(notice("pane 在問", PANE));
	await vi.waitFor(() => expect(api.sent).toHaveLength(3));
	const thread = api.topics[0]?.message_thread_id ?? 0;

	// Written in the topic, replying to nothing: Telegram's forums make it a reply to the topic's opening message. The
	// command is left out of the input.
	const typed = api.deliver("/soma 這個 PR 的內容是什麼", CHAT, undefined, thread);
	expect(typed.message.reply_to_message).toMatchObject({ message_id: thread, forum_topic_created: { name: "pick" } });
	await vi.waitFor(() => expect(human.inputs).toHaveLength(1));
	const requestId = `telegram:123/${typed.message.message_id}@${thread}`;
	expect(human.inputs).toEqual([
		{
			content: aboutJob(PICK, "[通知] 外部 agent 在問 PR #345", "這個 PR 的內容是什麼"),
			entry: { kind: TELEGRAM, data: { messageId: typed.message.message_id, thread, job: PICK.key } },
			requestId,
		},
	]);
	expect(human.replies).toEqual([]);
	expect(human.prompts).toEqual([]);
	await vi.waitFor(() => expect(api.reactions).toEqual([{ message_id: typed.message.message_id, emoji: "👀" }]));

	// The draft is shown in the topic, its stop button stops this round.
	await vi.waitFor(() => expect(api.drafts.length).toBeGreaterThan(0));
	human.emit({ type: "partial", requestIds: [requestId], content: "我去看一下" });
	await vi.waitFor(() => expect(api.drafts.at(-1)?.text).toBe("我去看一下"));
	expect(api.drafts.map((draft) => [draft.draft_id, draft.thread])).toEqual(
		api.drafts.map(() => [typed.message.message_id, thread]),
	);
	api.stopGeneration(typed.message.message_id, CHAT);
	await vi.waitFor(() => expect(human.stops).toEqual([requestId]));

	human.emit({ type: "answer", requestId, content: "PR #345 改了登入流程" });
	const failing = api.deliver("/soma 再說一次", CHAT, undefined, thread);
	await vi.waitFor(() => expect(human.inputs).toHaveLength(2));
	human.emit({
		type: "failure",
		requestId: `telegram:123/${failing.message.message_id}@${thread}`,
		reason: "模型出錯",
	});
	await vi.waitFor(() => expect(api.sent).toHaveLength(5));
	await pause();

	expect(api.sent.slice(3)).toEqual([
		{ chat_id: CHAT, text: "PR #345 改了登入流程", rich: true, thread, message_thread_id: thread },
		{ chat_id: CHAT, text: "[失敗] 模型出錯", rich: true, thread, message_thread_id: thread },
	]);
	expect(onError).not.toHaveBeenCalled();
});

test("the newest notice a topic's message carries is its job's own, not soma's answer there, and is read back after a restart", async () => {
	const { api, apiBase } = await bot();
	const store = await db();
	const first = start(apiBase, { jobTopics: store.jobTopics() });
	first.human.emit(notice("pick 完成", PICK));
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	const thread = api.topics[0]?.message_thread_id ?? 0;
	const asked = api.deliver("/soma 結果呢", CHAT, undefined, thread);
	await vi.waitFor(() => expect(first.human.inputs).toHaveLength(1));
	first.human.emit({
		type: "answer",
		requestId: `telegram:123/${asked.message.message_id}@${thread}`,
		content: "它改好了",
	});
	first.human.emit(notice("pane 在問", PANE));
	await vi.waitFor(() => expect(api.sent).toHaveLength(3));
	expect(api.sent[1]?.thread).toBe(thread);
	await first.stop();

	const second = start(apiBase, { jobTopics: store.jobTopics() });
	api.deliver("/soma 那下一步呢", CHAT, undefined, thread);
	await vi.waitFor(() => expect(second.human.inputs).toHaveLength(1));
	expect(second.human.inputs[0]?.content).toBe(aboutJob(PICK, "[通知] pick 完成", "那下一步呢"));
});

test("a message typed in a job's topic goes to the job's agent through the core with no input, and each outcome is told as a reply to it in that topic", async () => {
	const { api, apiBase } = await bot();
	const store = await db();
	const { human, onError } = start(apiBase, { jobTopics: store.jobTopics(), items: store.items() });
	human.emit(notice("pick 完成", PICK));
	human.emit(notice("pane 在問", PANE));
	await vi.waitFor(() => expect(api.topics).toHaveLength(2));
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	const [pick, pane] = api.topics.map((topic) => topic.message_thread_id);

	const told: [string, string][] = [];
	const outcomes = [
		[{ sent: true }, "已送給 agent"],
		[{ sent: false, refusal: "working" }, "未送出：agent 正在工作，這段話不會留著稍後再送；等它停下來再傳一次"],
		[{ sent: false, refusal: "blocked" }, "未送出：agent 停在一個提示上，請先用那個提示的按鈕回答，再傳一次"],
		[{ sent: false, refusal: "gone" }, "未送出：這個 job 的 agent 已經不在了"],
		[{ sent: false, refusal: "unsent", reason: "叫不醒" }, "未送出：叫不醒"],
		[{ sent: false, refusal: "unsure" }, "不確定有沒有送出：出錯了，請到 agent 的畫面確認"],
	] as const;
	for (const [at, [outcome, text]] of outcomes.entries()) {
		human.promptOutcome = outcome;
		const thread = at % 2 === 0 ? pick : pane;
		const typed = api.deliver(`第 ${at} 句`, CHAT, undefined, thread);
		await vi.waitFor(() => expect(api.sent).toHaveLength(3 + at));
		expect(api.sent.at(-1)).toEqual({
			chat_id: CHAT,
			text,
			rich: true,
			reply_to: typed.message.message_id,
			thread,
			message_thread_id: thread,
		});
		told.push([`第 ${at} 句`, `telegram:123/${typed.message.message_id}@${thread}`]);
	}

	expect(human.prompts.map(({ job, text, input }) => [job, text, input.requestId])).toEqual(
		told.map(([text, requestId], at) => [at % 2 === 0 ? PICK.key : PANE.key, text, requestId]),
	);
	expect(human.prompts[0]?.input.entry).toEqual({
		kind: TELEGRAM,
		data: { messageId: Number(told[0]?.[1].slice("telegram:123/".length).split("@")[0]), thread: pick, job: PICK.key },
	});
	expect(human.inputs).toEqual([]);
	expect(human.replies).toEqual([]);
	expect(api.drafts).toEqual([]);
	expect(api.reactions).toEqual([]);
	expect(onError).not.toHaveBeenCalled();
});

test("a message in a job's topic asks soma only when it starts with the /soma command, the bot's name allowed after it; a prompt that throws is told unsure and reported", async () => {
	const { api, apiBase } = await bot();
	const store = await db();
	const { human, onError } = start(apiBase, { jobTopics: store.jobTopics() });
	human.emit(notice("pick 完成", PICK));
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	const thread = api.topics[0]?.message_thread_id ?? 0;

	for (const text of ["/soma@soma_bot 帶名字", "/SOMA 大寫", "/soma", "/soma\n換行"])
		api.deliver(text, CHAT, undefined, thread);
	await vi.waitFor(() => expect(human.inputs).toHaveLength(4));
	for (const text of ["/somatic 不是這個指令", "說到 /soma 的訊息"]) api.deliver(text, CHAT, undefined, thread);
	await vi.waitFor(() => expect(human.prompts).toHaveLength(2));
	human.prompt = async () => {
		throw new Error("core down");
	};
	const failed = api.deliver("送不出去", CHAT, undefined, thread);
	await vi.waitFor(() => expect(api.sent.at(-1)?.reply_to).toBe(failed.message.message_id));

	expect(human.inputs.map(({ content }) => content)).toEqual(
		["帶名字", "大寫", "", "換行"].map((text) => aboutJob(PICK, "[通知] pick 完成", text)),
	);
	expect(human.prompts.map(({ text }) => text)).toEqual(["/somatic 不是這個指令", "說到 /soma 的訊息"]);
	expect(api.sent.at(-1)).toMatchObject({ text: "不確定有沒有送出：出錯了，請到 agent 的畫面確認", thread });
	expect(errorsOf(onError)).toEqual(["core down"]);
});

test("in a job's topic, a reply to a report or to the topic's opening message goes to the job's agent, or with /soma to soma about the job, and a reply to an item still goes to the item's agent", async () => {
	const { api, apiBase } = await bot();
	const store = await db();
	const { human } = start(apiBase, { jobTopics: store.jobTopics(), items: store.items() });
	human.emit(notice("pick 卡在提示上", PICK, PROMPT));
	human.emit(notice("pick 的報告", PICK));
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	const thread = api.topics[0]?.message_thread_id ?? 0;
	const [item, report] = api.receipts.map((receipt) => receipt.message_id);

	api.deliver("1", CHAT, item);
	await vi.waitFor(() => expect(human.replies).toHaveLength(1));
	const toReport = api.deliver("照報告改", CHAT, report);
	const toOpener = api.deliver("從頭做", CHAT, thread);
	const asked = api.deliver("/soma 報告說什麼", CHAT, report);
	await vi.waitFor(() => expect(human.inputs).toHaveLength(1));

	expect(human.replies.map(({ target, text }) => [target, text])).toEqual([[PROMPT, "1"]]);
	expect(human.prompts.map(({ job, text, input }) => [job, text, input.requestId])).toEqual([
		[PICK.key, "照報告改", `telegram:123/${toReport.message.message_id}@${thread}`],
		[PICK.key, "從頭做", `telegram:123/${toOpener.message.message_id}@${thread}`],
	]);
	expect(human.inputs.map(({ content, requestId }) => [content, requestId])).toEqual([
		[aboutJob(PICK, "[通知] pick 的報告", "報告說什麼"), `telegram:123/${asked.message.message_id}@${thread}`],
	]);
});

test("a message in a topic no job has, in the main chat, or in a job's topic with topics off, is an input as before, answered in the main chat", async () => {
	const { api, apiBase } = await bot();
	const store = await db();
	const first = start(apiBase, { jobTopics: store.jobTopics() });
	first.human.emit(notice("pick 完成", PICK));
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	const thread = api.topics[0]?.message_thread_id ?? 0;
	// A topic the human made, which no job has.
	const made = await fetch(`${apiBase}/bot${TOKEN}/createForumTopic`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ chat_id: CHAT, name: "mine" }),
	});
	const mine = ((await made.json()) as { result: { message_thread_id: number } }).result.message_thread_id;

	const inMine = api.deliver("我自己的討論串", CHAT, undefined, mine);
	const inMain = api.deliver("主聊天室", CHAT);
	await vi.waitFor(() => expect(first.human.inputs).toHaveLength(2));
	for (const { message } of [inMine, inMain])
		first.human.emit({
			type: "answer",
			requestId: `telegram:123/${message.message_id}`,
			content: `回 ${message.text}`,
		});
	await vi.waitFor(() => expect(api.sent).toHaveLength(3));
	await first.stop();

	const off = start(apiBase, { jobTopics: store.jobTopics(), topics: false });
	const inJob = api.deliver("關掉時", CHAT, undefined, thread);
	await vi.waitFor(() => expect(off.human.inputs).toHaveLength(1));

	expect([...first.human.inputs, ...off.human.inputs]).toEqual(
		[inMine, inMain, inJob].map(({ message }) => ({
			content: message.text,
			entry: { kind: TELEGRAM, data: { messageId: message.message_id } },
			requestId: `telegram:123/${message.message_id}`,
		})),
	);
	expect(where(api).slice(1)).toEqual([
		["回 我自己的討論串", undefined],
		["回 主聊天室", undefined],
	]);
});

test("the answer to an input written in a job's topic goes there after a restart too, and to the main chat once the topic is gone", async () => {
	const { api, apiBase } = await bot();
	const store = await db();
	const first = start(apiBase, { jobTopics: store.jobTopics() });
	first.human.emit(notice("pick 完成", PICK));
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	const thread = api.topics[0]?.message_thread_id ?? 0;
	const before = api.deliver("/soma 重啟前問的", CHAT, undefined, thread);
	const gone = api.deliver("/soma 刪掉前問的", CHAT, undefined, thread);
	await vi.waitFor(() => expect(first.human.inputs).toHaveLength(2));
	await first.stop();

	// The requestId is what the core keeps of the input, and gives back with its round's answer.
	const second = start(apiBase, { jobTopics: store.jobTopics() });
	second.human.emit({
		type: "answer",
		requestId: `telegram:123/${before.message.message_id}@${thread}`,
		content: "重啟後答",
	});
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	api.deleteTopic(thread);
	second.human.emit({
		type: "answer",
		requestId: `telegram:123/${gone.message.message_id}@${thread}`,
		content: "刪掉後答",
	});
	await vi.waitFor(() => expect(api.sent).toHaveLength(3));

	expect(where(api).slice(1)).toEqual([
		["重啟後答", thread],
		["刪掉後答", undefined],
	]);
	expect(errorsOf(second.onError)).toEqual([
		`topics: topic ${thread} is gone (sendRichMessage: Bad Request: message thread not found); the message goes to the main chat`,
	]);
});

test("a question soma's model asks in a round started in a job's topic goes to that topic with its buttons and voice; one from the main chat stays there", async () => {
	const { api, apiBase } = await bot();
	const store = await db();
	const render = vi.fn(async () => new Uint8Array(7).fill(1));
	const { human } = start(apiBase, { jobTopics: store.jobTopics(), voice: true, renderVoice: render });
	human.emit(notice("pick 完成", PICK));
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	const thread = api.topics[0]?.message_thread_id ?? 0;
	const typed = api.deliver("/soma 要看 diff 嗎", CHAT, undefined, thread);
	await vi.waitFor(() => expect(human.inputs).toHaveLength(1));
	await vi.waitFor(() => expect(api.voices).toHaveLength(1));

	const question = (id: string, requestIds: string[]): NoticeEvent => ({
		type: "notice",
		kind: "question",
		class: "action",
		content: "要我看 diff 嗎？",
		choices: { question: id, options: OPTIONS },
		requestIds,
	});
	human.emit(question("q1", [`telegram:123/${typed.message.message_id}@${thread}`, "web:1"]));
	human.emit(question("q2", ["web:2", "telegram:123/77"]));
	await vi.waitFor(() => expect(api.sent).toHaveLength(3));
	await vi.waitFor(() => expect(api.voices).toHaveLength(3));

	expect(where(api).slice(1)).toEqual([
		["[問題] 要我看 diff 嗎？", thread],
		["[問題] 要我看 diff 嗎？", undefined],
	]);
	expect(api.sent[1]?.reply_markup?.inline_keyboard.flat().map((button) => button.callback_data)).toEqual([
		"ask/q1/1",
		"ask/q1/2",
	]);
	expect(api.voices.map((voice) => voice.thread)).toEqual([thread, thread, undefined]);
});

test("a notice that went to its topic as HTML parts, refused as a rich message or too long for one, is the newest there too", async () => {
	const { api, apiBase } = await bot();
	const store = await db();
	const { human } = start(apiBase, { jobTopics: store.jobTopics() });
	api.refusing.set("sendRichMessage", 1);
	human.emit(notice("pick **完成**", PICK));
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	const thread = api.topics[0]?.message_thread_id ?? 0;
	api.deliver("/soma 第一問", CHAT, undefined, thread);
	await vi.waitFor(() => expect(human.inputs).toHaveLength(1));

	// Over 32 KB in UTF-8: HTML parts from the start, shown as text, kept to its first NOTICE_KEPT characters.
	const long = `pick 的長報告 <b>${"字".repeat(11_000)}`;
	human.emit(notice(long, PICK));
	await vi.waitFor(() => expect(api.sent.length).toBeGreaterThan(2));
	await pause();
	api.deliver("/soma 第二問", CHAT, undefined, thread);
	await vi.waitFor(() => expect(human.inputs).toHaveLength(2));

	expect(api.sent.every((sent) => sent.thread === thread && sent.rich === undefined)).toBe(true);
	expect(human.inputs.map(({ content }) => content)).toEqual([
		aboutJob(PICK, "[通知] pick **完成**", "第一問"),
		aboutJob(PICK, `${`[通知] ${long}`.slice(0, NOTICE_KEPT - 1)}…`, "第二問"),
	]);
});

test("a notice with a detail is kept in its topic as its detail, cut to what is kept, sent as one rich message, refused as one, or too long for one", async () => {
	const { api, apiBase } = await bot();
	const store = await db();
	const { human, onError } = start(apiBase, { jobTopics: store.jobTopics() });
	const withDetail = (content: string, detail: string): NoticeEvent => ({ ...notice(content, PANE), detail });
	const asked = async (text: string) => {
		const count = human.inputs.length;
		api.deliver(`/soma ${text}`, CHAT, undefined, api.topics[0]?.message_thread_id ?? 0);
		await vi.waitFor(() => expect(human.inputs).toHaveLength(count + 1));
		return human.inputs.at(-1)?.content;
	};
	const sent = async (count: number) => {
		await vi.waitFor(() => expect(api.sent.length).toBeGreaterThanOrEqual(count));
		await pause();
	};

	human.emit(withDetail("pane 問要不要合併", "pane 問要不要合併\n\n它這一輪的回覆：\nPR #346 加了 X"));
	await sent(1);
	expect(await asked("一")).toBe(aboutJob(PANE, "pane 問要不要合併\n\n它這一輪的回覆：\nPR #346 加了 X", "一"));

	api.refusing.set("sendRichMessage", 1);
	human.emit(withDetail("pane **又問**", "pane 又問，全文"));
	await sent(2);
	expect(await asked("二")).toBe(aboutJob(PANE, "pane 又問，全文", "二"));

	// Over 32 KB in UTF-8, so HTML parts from the start; its detail longer than what is kept.
	const detail = `pane 的長回覆 ${"字".repeat(NOTICE_KEPT)}`;
	human.emit(withDetail(`pane 的長報告 ${"字".repeat(11_000)}`, detail));
	await sent(5);
	expect(await asked("三")).toBe(aboutJob(PANE, `${detail.slice(0, NOTICE_KEPT - 1)}…`, "三"));

	// The newest with no detail is kept as it went.
	human.emit(notice("pane 結束", PANE));
	await vi.waitFor(() => expect(api.sent.at(-1)?.text).toBe("[通知] pane 結束"));
	await pause();
	expect(await asked("四")).toBe(aboutJob(PANE, "[通知] pane 結束", "四"));
	expect(api.sent.every((each) => each.thread === api.topics[0]?.message_thread_id)).toBe(true);
	expect(errorsOf(onError).filter((error) => !error.includes("sendRichMessage"))).toEqual([]);
});

test("a topic recorded before the detail or the notice was kept still gives its job, named as soma's tools take it", async () => {
	const { api, apiBase } = await bot();
	const store = await db();
	const { human, onError } = start(apiBase, { jobTopics: store.jobTopics() });
	human.emit({ ...notice("pane 問要不要合併", PANE), detail: "pane 問要不要合併，全文" });
	human.emit(notice("pick 開始", PICK));
	await vi.waitFor(() => expect(api.topics).toHaveLength(2));
	await pause();
	const [pane, pick] = api.topics.map((topic) => topic.message_thread_id);
	// As 5e10f5d recorded a foreign agent's topic, its newest notice the text sent, and as milestone 2 recorded a job's.
	await store.root.commit(async (tx) => {
		(await tx.doc(JobTopicsDoc, store.root.id)).topics = [
			{ client: TELEGRAM, job: PANE.key, thread: pane ?? 0, name: PANE.name, notice: "[問題] pane 問要不要合併" },
			{ client: TELEGRAM, job: PICK.key, thread: pick ?? 0 },
		];
	}, context);
	api.deliver("/soma 說明", CHAT, undefined, pane);
	await vi.waitFor(() => expect(human.inputs).toHaveLength(1));
	api.deliver("/soma 進度呢", CHAT, undefined, pick);
	await vi.waitFor(() => expect(human.inputs).toHaveLength(2));

	expect(human.inputs.map(({ content }) => content)).toEqual([
		aboutJob(PANE, "[問題] pane 問要不要合併", "說明"),
		aboutJob(PICK, undefined, "進度呢", PICK.key),
	]);
	expect(onError).not.toHaveBeenCalled();
});
