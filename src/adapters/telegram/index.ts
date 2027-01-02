import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { Answer } from "../../ports/agent.ts";
import {
	type Choices,
	type Delivery,
	deliveryTo,
	type HumanAnswerOutcome,
	type HumanPort,
	isForeignPrompt,
	isPrompt,
	isReopen,
	isSaid,
	itemOpen,
	type NoticeJob,
	type NoticeKind,
	type OpenItems,
	type Picture,
	type PromptOutcome,
	type ReopenChoices,
	type ReopenedOutcome,
	type ReplyOutcome,
	type ReplyTarget,
	replyTarget,
	type SaidOutcome,
} from "../../ports/human.ts";
import type { ItemMessage, ItemMessages } from "../../ports/item-messages.ts";
import { type JobTopic, type JobTopics, NO_TOPIC_NOTICE, TOPIC_NOTICE_END } from "../../ports/job-topics.ts";
import type { BoardMessage, JobsView } from "../../ports/jobs.ts";
import type { Outbox } from "../../ports/outbox.ts";
import { jobsBoard, topicLinks } from "./board.ts";
import { errorForLog } from "./error-line.ts";
import { hear, heardText, NOT_TAKEN, NOTHING_HEARD, type SpeechToText } from "./hearing.ts";
import { escapeHtml, htmlToPlain, markdownToHtml, splitHtml } from "./html.ts";
import { NOT_SEEN, NOT_TO_AGENT, NOT_TO_ITEM, pictureOf, see } from "./seeing.ts";
import { queuedTopics, sweepTopics } from "./topic-sweep.ts";
import { renderWithSay, type SpeechWriter, type Spoken, speechText, type VoiceRenderer } from "./voice.ts";

export interface TelegramConfig {
	readonly token: string;
	/** The one chat soma takes inputs from and sends to: anyone else who finds the bot could dispatch agents. */
	readonly chatId: number;
	readonly apiBase: string;
	/** Each ringing notice is also sent as a voice message; in the config file only, off unless `true`. */
	readonly voice?: boolean;
	/**
	 * Each job's notices go to a topic of the job's own, made at its first, and a message the human types in a job's topic
	 * goes to the job's agent, or to soma about the job when it starts with `/soma`, answered there, and a finished job's
	 * topic is deleted once it and the job were quiet for three days; in the config file only, off unless `true`. soma
	 * never changes the bot's settings: while getMe says the bot has no topics, everything goes to the main chat.
	 */
	readonly topics?: boolean;
	/**
	 * A voice message from the chat is transcribed by this service and handled as if its transcript had been typed there;
	 * in the config file only. Without it, a voice is answered as any message with no text.
	 */
	readonly stt?: SpeechToText;
}

export interface TelegramOptions extends TelegramConfig {
	readonly human: HumanPort;
	readonly signal: AbortSignal;
	readonly pollTimeoutSeconds?: number;
	/** How long past `pollTimeoutSeconds` a getUpdates may stay unanswered before it is given up and asked again; 15 s by default. */
	readonly pollGraceMs?: number;
	readonly retryMs?: number;
	readonly draftRefreshMs?: number;
	readonly draftLimitMs?: number;
	/** The least time between two draft calls of one round. */
	readonly draftIntervalMs?: number;
	/** The clock a round's drafts and a message's wait for flood control are timed by, `Date.now` by default. */
	readonly now?: () => number;
	/** Runs `run` in `ms` on that clock and returns what cancels it; `setTimeout` by default. */
	readonly setTimer?: (run: () => void, ms: number) => () => void;
	readonly onError?: (error: unknown) => void;
	/** Tells the human, on a channel other than Telegram, that polling has failed for `outageAlertMs`; none without it. */
	readonly alert?: (text: string) => Promise<void>;
	/** How long every poll fails, from the first failure with no success since, before `alert`; 10 minutes by default. */
	readonly outageAlertMs?: number;
	/** The zone an outage's times are told in, the machine's by default. */
	readonly timeZone?: string;
	/**
	 * Where each text message is recorded before its first try, so that the next start sends what a stop or a crash left
	 * unsent; without one, it is lost with the process.
	 */
	readonly outbox?: Outbox;
	/**
	 * Where the messages carrying an item are recorded, so a reply to one after a restart still reaches the item's agent;
	 * without one, a reply to any message is an input, as a message that replies to nothing is.
	 */
	readonly items?: ItemMessages;
	/**
	 * Where the topic made for each job is recorded, so after a restart its notices go on in the same one, with the newest
	 * notice sent there, so a message the human writes in a job's topic goes to the job's agent, or to soma about the job;
	 * without one, each start makes a job a new topic, and a message in a topic is an input as in the main chat. Used
	 * only with `topics`.
	 */
	readonly jobTopics?: JobTopics;
	/**
	 * The jobs `/jobs` shows, and where its newest message is recorded so a restart goes on updating it; without one,
	 * `/jobs` is a text as any other. With `topics`, a job with a topic in `jobTopics` is named by a link to it.
	 */
	readonly board?: { readonly jobs: JobsView; readonly message: BoardMessage };
	/**
	 * The dispatch list, by which a job's topic is deleted once the job finished and it and its topic were quiet for
	 * three days; without one, or without `topics` and `jobTopics`, none is. Its looks run on `setTimer`.
	 */
	readonly jobs?: JobsView;
	/**
	 * Test-only: called right after Telegram accepted part `index` of a message sent in parts, before its receipt is
	 * recorded, so a restart smoke can kill the process there. None in prod.
	 */
	readonly afterPart?: (index: number) => void;
	/** Renders the text of a voice message as OGG/Opus; `say` and `ffmpeg` on this Mac by default. Used only with `voice`. */
	readonly renderVoice?: VoiceRenderer;
	/**
	 * Writes the script a ringing notice's voice speaks, from its raw content, or from the contents of what a summary
	 * that is only its count line counts; without one, or when it fails, the voice reads those itself. Used only with
	 * `voice`.
	 */
	readonly writeSpeech?: SpeechWriter;
	/** How long `writeSpeech` may take before the voice reads the notice instead; `SPEECH_MS` by default. */
	readonly speechMs?: number;
	/**
	 * How long a text message whose call got no answer waits before it goes again, doubled after each try up to
	 * `RESEND_MAX_MS`; `RESEND_MS` by default.
	 */
	readonly resendMs?: number;
	/** How long a call that brings no signal of its own may stay unanswered before it is aborted; `CALL_MS` by default. */
	readonly callMs?: number;
	/** How long fetching and transcribing a voice may take together; `HEARING_MS` by default. Used only with `stt`. */
	readonly hearingMs?: number;
	/** How long fetching and fitting a picture may take together; `SEEING_MS` by default. */
	readonly seeingMs?: number;
}

/**
 * How long a voice's script may take to write. A direct request for two sentences is answered in a few seconds, and
 * every later voice waits behind this one, so a stuck request is given up while its voice is still close to its text.
 */
export const SPEECH_MS = 20_000;

/**
 * What goes with a message's parts, kept in its delivery record so that a restart sends the rest the same way: `target`
 * is the item a reply to it answers, and `replyTo` the message from the chat it replies to. With `rich`, the one part is
 * markdown that goes as one rich message, and as HTML parts once Telegram refuses it. `job` is the job it is about, and
 * `thread` the topic of the message it replies to, or of the input written in a job's topic it answers, which it goes to
 * while `topics` is on, and not while it is off.
 */
type PartsExtra = {
	readonly rich?: true;
	readonly markup?: object;
	readonly silent?: boolean;
	readonly prompt?: Choices;
	readonly target?: ReplyTarget;
	readonly replyTo?: number;
	readonly job?: NoticeJob;
	readonly thread?: number;
};

const REQUEST_PREFIX = "telegram:";

/** The bot `token` is for: its id, the part before the colon, which a new token of the same bot keeps. */
const botOf = (token: string) => token.split(":", 1)[0];

/**
 * The client whose delivery records, item messages and job topics are the bot's that `token` is for. Message and topic
 * ids count from the start again in another bot's chat, so what was recorded of one bot's must not be found by another's.
 */
export const recordsClient = (token: string) => `${ENTRY_KIND}:${botOf(token)}`;

/**
 * The message from the chat an input's requestId names, `telegram:<bot>/<message>`, and for one written in a job's
 * topic, `telegram:<bot>/<message>@<thread>`, that topic, which the round's answer, draft and failure go to: the
 * requestId is what the core keeps of the input, so they go there after a restart too. `prefix` is the part before the
 * message. None for any other, such as a press's or one written to another bot.
 */
function parseInput(prefix: string, requestId: string): { messageId: number; thread?: number } | undefined {
	if (!requestId.startsWith(prefix)) return undefined;
	const [, message, thread] = /^(\d+)(?:@(\d+))?$/.exec(requestId.slice(prefix.length)) ?? [];
	if (message === undefined) return undefined;
	return { messageId: Number(message), ...(thread !== undefined && { thread: Number(thread) }) };
}

/**
 * How soma's tools take the job `key` names (`NoticeJob.key`): a dispatched job by its card, a foreign agent by its id.
 * None for a key of another shape.
 */
function toolsName(key: string): string | undefined {
	const [, shape, id] = /^(card|foreign):(.+)$/s.exec(key) ?? [];
	if (shape === "card") return `在 soma 的工具裡，這個 job 是 card「${id}」：jobs、screen 用 card 指它。`;
	if (shape === "foreign")
		return `在 soma 的工具裡，這個 job 是外部 agent，id「${id}」：foreign_agents、foreign_result、foreign_prompt 用 id，screen 用 foreign 指它。`;
	return undefined;
}

/**
 * What starts a message in a job's topic that asks soma about the job, rather than going to the job's agent: the
 * command, which a client may send with the bot's name (`/soma@<bot>`), and nothing that would make it a longer one.
 */
const SOMA_COMMAND = /^\/soma(?:@\w+)?(?!\w)/i;

/** The jobs board's command, alone in its message: with anything after it, the text is the human's own. */
const JOBS_COMMAND = /^\s*\/jobs(?:@\w+)?\s*$/i;

/**
 * What the model is given of a message the human wrote in a job's topic to ask soma about it (`/soma`), which it sees
 * only as content: the job whose topic it is, by its name as its notices name it, or its key for a topic whose notice
 * is not recorded, and as soma's tools take it, the newest notice sent there, and then the human's words.
 */
export function topicContent(text: string, { job, name, notice }: JobTopic): string {
	const named = toolsName(job);
	const head = [`[Telegram 討論串「${name ?? job}」] 人在這個 job 的討論串裡寫了這則訊息，說的是這個 job。`, named]
		.filter((line) => line !== undefined)
		.join("\n");
	const newest =
		notice === undefined
			? NO_TOPIC_NOTICE
			: ["soma 送到這個討論串的最新通知：", "<<<", notice, TOPIC_NOTICE_END].join("\n");
	return [head, newest, text].join("\n\n");
}

/** The entry kind of this client's inputs, by which the core says what this chat does with each push. */
export const ENTRY_KIND = "chat.telegram";
// sendMessage takes 1-4096 characters; JavaScript string length counts the same UTF-16 units.
export const MESSAGE_LIMIT = 4096;
// sendRichMessage takes up to 32768 UTF-8 characters; counting bytes keeps a text with wide characters under it too.
// https://core.telegram.org/bots/api#rich-message-formatting-options
const RICH_LIMIT = 32768;
/** What this chat shows of what the model writes, told to the model in the system prompt. */
export const ABILITIES = [
	"Telegram（人的手機）：markdown 照你寫的原樣送出，Telegram 顯示成格式（GitHub Flavored Markdown）：標題、表格、清單、程式碼區塊、引用、連結，以及可折疊的 `<details><summary>摘要</summary>…</details>` 區段。",
	"長的細節放進收合的 `<details>` 區段，上面只留一行摘要，讓人在手機上先看到短的回答。",
	"你用 `ask` 問的問題，選項會顯示成訊息下的按鈕，人按一個就是回答。",
	"人在 Telegram 用「回覆」回一則決定項目、agent「需要你」或外部 agent 在問你的訊息時，或在某個 job 的討論串裡直接打字時（開頭是 /soma 的除外），soma 直接把那段話交給那個 agent，不經過你，你也看不到那則訊息；送給 job 的會記在 `jobs` 列出的 decisions 裡。",
	`超過 ${RICH_LIMIT} 位元組（UTF-8，中文一字約 3 位元組）的訊息改送分段的簡單格式：標題變粗體、表格變等寬文字，\`<details>\` 只顯示成原始文字，不會收合。Telegram 拒收的訊息也改用這種簡單格式重送。Telegram 說明的上限另有 500 個區塊、表格 20 欄。`,
].join("\n");
const EMPTY_ANSWER = "（這一輪沒有文字回答）";
// What Telegram answers a message whose entities it cannot place: https://core.telegram.org/bots/api#formatting-options
const ENTITY_REFUSAL = /can't parse entities|can't find end tag|unsupported start tag|entity/i;
// Telegram's refusal of an edit that would leave the buttons as they are: they already show what the edit puts there.
const NOT_MODIFIED = /message is not modified/i;
// Telegram's refusal of a send into a topic the human deleted, or that never was, as sendMessage and sendRichMessage
// answered it on the real bot on 2026-12-21: the topic is gone.
const THREAD_GONE = /message thread not found/i;
// What deleteForumTopic answers for a topic deleted or never made, probed on the test server on 2027-01-02.
const TOPIC_GONE = /TOPIC_ID_INVALID/;
// createForumTopic takes a name of 1-128 characters: https://core.telegram.org/bots/api#createforumtopic
const TOPIC_NAME_LIMIT = 128;

/** A job's name cut to what a topic's name takes, never inside a surrogate pair. */
const topicName = (name: string) => {
	const cut = name.slice(0, TOPIC_NAME_LIMIT);
	return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
};

// The one reaction a message from the human carries, replaced as the round moves on; a bot without premium gets one.
// Each is in ReactionTypeEmoji's list: https://core.telegram.org/bots/api#reactiontypeemoji
const REACTIONS = { received: "👀", forwarded: "👌", answered: "👍", failed: "👎", stopped: "🫡" } as const;
// An empty draft shows "Thinking…" for 30 seconds, so it is sent again before it goes: https://core.telegram.org/bots/api#sendmessagedraft
const DRAFT_REFRESH_MS = 20_000;
// A round whose answer or failure never comes, such as a message delivered again after a restart, stops showing it.
const DRAFT_LIMIT_MS = 10 * 60_000;
// The answer's text as it grows goes at most once a second per round, the newest text first. The only figure Telegram
// gives is about one message per second per chat: https://core.telegram.org/bots/faq#my-bot-is-hitting-limits-how-do-i-avoid-this
const DRAFT_INTERVAL_MS = 1_000;
// A draft may hold half-written markdown, such as an open fence or a table in progress, that Telegram might refuse while
// the next text is fine: text drafts stop for the round only after this many refusals in a row.
const DRAFT_REFUSALS = 3;
// A message flood control refuses is tried again after its retry_after, this many times and waiting this long in all at
// most, before it goes the way of any other refusal. A draft waits this long at most too: a longer retry_after stops
// the round's text drafts, and a timer that long would overflow and fire at once.
const SEND_RETRIES = 2;
const FLOOD_WAIT_MS = 60_000;
// A text message whose call gets no answer goes again until Telegram answers, the human's choice on 2026-12-21: never
// lose a message, even at the cost of a rare duplicate. The waits double from this up to a minute, so a short outage
// costs seconds and a long one a call a minute.
const RESEND_MS = 1_000;
const RESEND_MAX_MS = 60_000;
// Decided by the human on 2026-11-24: a shorter outage tells nothing, on either channel.
const OUTAGE_ALERT_MS = 10 * 60_000;
// How long past its own seconds a long poll may stay unanswered; undici would wait 300 s for a stalled one.
const POLL_GRACE_MS = 15_000;
/** How long a call with no signal of its own may stay unanswered; undici would wait 300 s. */
const CALL_MS = 30_000;

// The fields only a service message has, which no one wrote, such as the opening message of a topic or a pin, in the
// order of the Message object of the Bot API reference, https://core.telegram.org/bots/api#message, at Bot API 10.5
// (read on 2026-12-22): the 48 fields it calls a service message, and the 10 among them it does not, which tell an
// event of the chat rather than carry anyone's words (new_chat_members, left_chat_member, new_chat_title,
// new_chat_photo, migrate_to_chat_id, migrate_from_chat_id, pinned_message, connected_website, passport_data,
// giveaway_winners). A message with none of them and no text was written by the human. A later Bot API adds more: a
// message with no text is reported either way, so a field missing here shows in the log.
const SERVICE_FIELDS = new Set([
	"new_chat_members",
	"left_chat_member",
	"chat_owner_left",
	"chat_owner_changed",
	"new_chat_title",
	"new_chat_photo",
	"delete_chat_photo",
	"group_chat_created",
	"supergroup_chat_created",
	"channel_chat_created",
	"message_auto_delete_timer_changed",
	"migrate_to_chat_id",
	"migrate_from_chat_id",
	"pinned_message",
	"successful_payment",
	"refunded_payment",
	"users_shared",
	"chat_shared",
	"gift",
	"unique_gift",
	"gift_upgrade_sent",
	"connected_website",
	"write_access_allowed",
	"passport_data",
	"proximity_alert_triggered",
	"boost_added",
	"chat_background_set",
	"checklist_tasks_done",
	"checklist_tasks_added",
	"community_chat_added",
	"community_chat_joined",
	"community_chat_removed",
	"direct_message_price_changed",
	"forum_topic_created",
	"forum_topic_edited",
	"forum_topic_closed",
	"forum_topic_reopened",
	"general_forum_topic_hidden",
	"general_forum_topic_unhidden",
	"giveaway_created",
	"giveaway_winners",
	"giveaway_completed",
	"managed_bot_created",
	"paid_message_price_changed",
	"paid_messages_waived",
	"poll_option_added",
	"poll_option_deleted",
	"suggested_post_approved",
	"suggested_post_approval_failed",
	"suggested_post_declined",
	"suggested_post_paid",
	"suggested_post_refunded",
	"ton_wallet_transfer",
	"video_chat_scheduled",
	"video_chat_started",
	"video_chat_ended",
	"video_chat_participants_invited",
	"web_app_data",
]);
// What a message the human wrote with no text is answered, where it was written: soma takes only text.
const NO_TEXT = "soma 沒有從這則訊息拿到文字，所以什麼都沒做；請用文字再傳一次";

// callback_data takes 1-64 bytes: https://core.telegram.org/bots/api#inlinekeyboardbutton
const CALLBACK_DATA_LIMIT = 64;
// The one button that replaces a settled keyboard is disabled, so it does nothing when pressed:
// https://core.telegram.org/bots/api#inlinekeyboardbutton. Older messages carry one with the data "-" instead,
// which names no answer, so a press on it only gets answered.
// What replaces the buttons of an item answered on another interface, or by the model, or that its agent moved past.
const ELSEWHERE = "已在別處處理";

const ButtonSchema = z.object({ text: z.string(), callback_data: z.string().optional() }).passthrough();
const UpdateSchema = z
	.object({
		update_id: z.number(),
		message: z
			.object({
				message_id: z.number(),
				chat: z.object({ id: z.number() }).passthrough(),
				text: z.string().optional(),
				// The message it replies to: https://core.telegram.org/bots/api#message
				reply_to_message: z.object({ message_id: z.number() }).passthrough().optional(),
				// The topic it was written in, in a private chat with topics: Bot API 9.3.
				message_thread_id: z.number().optional(),
				is_topic_message: z.boolean().optional(),
			})
			.passthrough()
			.optional(),
		// A press on a draft's stop button names only the chat and the draft: https://core.telegram.org/bots/api#messagegenerationstopped
		stopped_message_generation: z
			.object({
				chat: z.object({ id: z.number() }).passthrough(),
				// The reference says Integer, but the real API sent the id as a string of digits (seen on 2026-11-18).
				draft_id: z.union([
					z.number(),
					z
						.string()
						.regex(/^-?\d+$/)
						.transform(Number),
				]),
			})
			.passthrough()
			.optional(),
		callback_query: z
			.object({
				id: z.string(),
				data: z.string().optional(),
				message: z
					.object({
						message_id: z.number(),
						chat: z.object({ id: z.number() }).passthrough(),
						message_thread_id: z.number().optional(),
						is_topic_message: z.boolean().optional(),
						reply_markup: z
							.object({ inline_keyboard: z.array(z.array(ButtonSchema)) })
							.passthrough()
							.optional(),
					})
					.passthrough()
					.optional(),
			})
			.passthrough()
			.optional(),
	})
	.passthrough();
// By `ok`, so a response that has neither shape is refused for what its `ok` is, not as a mere "Invalid input".
const ResponseSchema = z.discriminatedUnion("ok", [
	z.object({ ok: z.literal(true), result: z.unknown().optional() }).passthrough(),
	z
		.object({
			ok: z.literal(false),
			error_code: z.number().optional(),
			description: z.string().optional(),
			parameters: z.object({ retry_after: z.number().optional() }).passthrough().optional(),
		})
		.passthrough(),
]);
// Only the id, so that an update which does not parse can still be confirmed and skipped.
const BatchSchema = z.array(z.object({ update_id: z.number() }).passthrough());

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** What a schema found wrong with a value, on one line: each issue's path and message. */
const wrong = (error: z.ZodError) =>
	error.issues
		.map((issue) => `${issue.path.length === 0 ? "(root)" : issue.path.join(".")}: ${issue.message}`)
		.join("; ");

/** Cut text into sendMessage-sized parts, at a line break when one is near, never inside a surrogate pair. */
export function splitMessage(text: string, limit = MESSAGE_LIMIT): string[] {
	const parts: string[] = [];
	let rest = text.trim() === "" ? EMPTY_ANSWER : text;
	while (rest.length > limit) {
		let cut = rest.lastIndexOf("\n", limit);
		if (cut < limit / 2) cut = limit;
		if (/[\uD800-\uDBFF]/.test(rest[cut - 1] ?? "")) cut -= 1;
		parts.push(rest.slice(0, cut));
		rest = rest.slice(cut).replace(/^\n/, "");
	}
	parts.push(rest);
	return parts;
}

/**
 * What the model wrote as the HTML parts sendMessage takes: converted from markdown and cut so that no part holds an
 * unclosed tag. Text that cannot be converted goes as plain text, escaped. The limit counts the markup, which is
 * more than Telegram counts, so a part never passes it.
 */
export function messageParts(text: string): string[] {
	const source = text.trim() === "" ? EMPTY_ANSWER : text;
	try {
		const parts = splitHtml(markdownToHtml(source), MESSAGE_LIMIT);
		if (parts.length > 0) return parts;
	} catch {
		// Falls through to plain text.
	}
	return splitMessage(source).map(escapeHtml);
}

/**
 * A call the Bot API answered with `ok: false`, as opposed to one that never got an answer. `retryAfter`: flood
 * control's seconds to wait before the next call: https://core.telegram.org/bots/api#responseparameters. `code`: the
 * answer's `error_code`, or its HTTP status when it names none.
 */
class Refused extends Error {
	readonly retryAfter: number | undefined;
	readonly code: number;
	constructor(message: string, code: number, retryAfter?: number) {
		super(message);
		this.code = code;
		this.retryAfter = retryAfter;
	}
}

/**
 * Whether a send that failed with `error` was refused by Telegram itself. Telegram answers its own gateway failures as
 * `ok: false` with a 5xx `error_code` (502 Bad Gateway, 504 Gateway Timeout, seen in prod about once a day): those say
 * nothing of the message, so a text message goes again as after no answer.
 */
const refusal = (error: unknown): error is Refused => error instanceof Refused && error.code < 500;

const REFUSALS: Record<Extract<HumanAnswerOutcome, { sent: false }>["refusal"], string> = {
	not_blocked: "agent 已經不在等回答",
	stale: "提示已經變了",
	unknown_option: "沒有這個選項",
	auth: "憑證要你親自處理",
	unreadable: "畫面讀不出選項，或游標停不到選項上，可以再按一次",
	no_job: "派工清單裡沒有這張卡片",
	gone: "這個 agent 已經不在了",
};

const PRESS_FAILED = "未送出：出錯了，可以再按一次";
// answerCallbackQuery takes a text of 0-200 characters: https://core.telegram.org/bots/api#answercallbackquery
const CALLBACK_TEXT_LIMIT = 200;
/** A press the agent side refused for `reason`, which may be pressed again; the reason is cut to fit. */
function unsentText(reason: string): string {
	const [head, tail] = ["未送出：", "，可以再按一次"];
	const words = [...reason.trim()];
	if (words.length === 0) return PRESS_FAILED;
	const room = CALLBACK_TEXT_LIMIT - head.length - tail.length;
	return head + (words.length <= room ? words.join("") : `${words.slice(0, room - 1).join("")}…`) + tail;
}
// A respond that throws may have sent the keys already, and where a fingerprint is the prompt's content a later
// identical prompt carries the same one, so a second press could answer that prompt: this text does not offer one.
const PRESS_UNKNOWN = "不確定有沒有送出：出錯了，請到 agent 的畫面確認";

const SAID_REFUSALS: Record<
	Exclude<Extract<SaidOutcome, { said: false }>["refusal"], "settled" | "unsure" | "unsent">,
	string
> = {
	no_question: "找不到這個問題",
	unknown_option: "沒有這個選項",
	not_waiting: "agent 已經不在等這個回答",
};

/**
 * What makes a message a reply to the chat's message `messageId`; one that is gone by then does not stop it:
 * https://core.telegram.org/bots/api#replyparameters
 */
const replying = (messageId: number) => ({
	reply_parameters: { message_id: messageId, allow_sending_without_reply: true },
});

/**
 * What the chat is told of a reply to an item, as a reply to it, worded as a press's result is. A reply whose text
 * waits after the no is told so only if asked; the chat tells it once the text went, or did not.
 */
export function replyText(outcome: ReplyOutcome): string {
	if (outcome.sent === "pending") return `已選：${outcome.declined}，你的回覆等 agent 停下來就送出`;
	if (outcome.sent) {
		if ("chose" in outcome) return `已選：${outcome.chose}`;
		return outcome.declined === undefined ? "已送出你的回覆" : `已選：${outcome.declined}，並送出你的回覆`;
	}
	const declined =
		"declined" in outcome && outcome.declined !== undefined ? `已選：${outcome.declined}，但` : undefined;
	switch (outcome.refusal) {
		case "not_waiting":
			return "未送出：這個項目已經不在等回答了";
		case "press_only":
			return "未送出：這個核准只能按按鈕決定";
		case "no_button":
			return `未送出：這個項目只有${outcome.buttons === 1 ? " 1 號按鈕" : ` 1 到 ${outcome.buttons} 號按鈕`}`;
		case "no_decline":
			return "未送出：這個提示沒有表示「不」的選項；要選哪個，回覆按鈕的編號或文字，或到 agent 的畫面回答";
		case "auth":
			return `未送出：${REFUSALS.auth}`;
		case "unreadable":
			return "未送出：畫面讀不出選項，或游標停不到選項上，可以再回覆一次";
		case "blocked":
			return `${declined ?? ""}agent 停在另一個提示上，沒有接收輸入，你的回覆未送出`;
		case "gone":
			return `${declined ?? ""}agent 已經不在了，你的回覆未送出`;
		case "unsent":
			return declined === undefined ? `未送出：${outcome.reason}` : `${declined}你的回覆未送出：${outcome.reason}`;
		case "unsure":
			return declined === undefined
				? PRESS_UNKNOWN
				: `${declined}不確定你的回覆有沒有送出：出錯了，請到 agent 的畫面確認`;
	}
}

/**
 * What the chat is told, as a reply to it in the job's topic, of a text typed there that went to the job's agent, or
 * did not. No item is named, since there is none; a text not sent is not kept for later, so the human sends it again.
 */
export function promptText(outcome: PromptOutcome): string {
	if (outcome.sent) return "已送給 agent";
	switch (outcome.refusal) {
		case "working":
			return "未送出：agent 正在工作，這段話不會留著稍後再送；等它停下來再傳一次";
		case "blocked":
			return "未送出：agent 停在一個提示上，請先用那個提示的按鈕回答，再傳一次";
		case "gone":
			return "未送出：這個 job 的 agent 已經不在了";
		case "unsent":
			return `未送出：${outcome.reason}`;
		case "unsure":
			return PRESS_UNKNOWN;
	}
}

// A card name is kebab-case and a fingerprint hex, so neither holds the separator.
const callbackData = (card: string, { option, fingerprint }: Answer) => `${option}:${fingerprint}:${card}`;

function parseCallbackData(data: string | undefined): { card: string; answer: Answer } | undefined {
	const [option, fingerprint, card, ...rest] = data?.split(":") ?? [];
	if (!option || !fingerprint || !card || rest.length > 0) return undefined;
	return { card, answer: { option, fingerprint } };
}

// A question soma asked: `ask/<question>/<option>`. It holds no ':', so it never reads as a prompt's data.
const SAID_PREFIX = "ask/";
const saidData = (question: string, option: string) => `${SAID_PREFIX}${question}/${option}`;

function parseSaidData(data: string | undefined): { question: string; option: string } | undefined {
	if (!data?.startsWith(SAID_PREFIX) || data.includes(":")) return undefined;
	const [question, option, ...rest] = data.slice(SAID_PREFIX.length).split("/");
	if (!question || !option || rest.length > 0) return undefined;
	return { question, option };
}

// A foreign agent's prompt: `fa/<option>/<fingerprint>/<key>`, the key the core resolves to the agent, since its id
// would not fit. It holds no ':', so it never reads as a job prompt's data, and does not start with `ask/`.
const FOREIGN_PREFIX = "fa/";
const foreignData = (key: string, { option, fingerprint }: Answer) =>
	`${FOREIGN_PREFIX}${option}/${fingerprint}/${key}`;

function parseForeignData(data: string | undefined): { key: string; answer: Answer } | undefined {
	if (!data?.startsWith(FOREIGN_PREFIX) || data.includes(":")) return undefined;
	const [option, fingerprint, key, ...rest] = data.slice(FOREIGN_PREFIX.length).split("/");
	if (!option || !fingerprint || !key || rest.length > 0) return undefined;
	return { key, answer: { option, fingerprint } };
}

// A report's offer to open a given-back session again: `ro/<turn>`, the turn's handle alone, which names the offer, so
// the data fits however long the job's card. It holds no ':', and starts with neither `ask/` nor `fa/`.
const REOPEN_PREFIX = "ro/";
const reopenData = ({ turn }: ReopenChoices) => `${REOPEN_PREFIX}${turn}`;

function parseReopenData(data: string | undefined): { turn: string } | undefined {
	if (!data?.startsWith(REOPEN_PREFIX) || data.includes(":")) return undefined;
	const [turn, ...rest] = data.slice(REOPEN_PREFIX.length).split("/");
	if (!turn || rest.length > 0) return undefined;
	return { turn };
}

/** What a press on the offer to open a session again shows: a refusal's reason cut to fit, which may be pressed again. */
function reopenedText(outcome: ReopenedOutcome): string {
	if (outcome.opened) return `已在 rex 打開：視窗 ${outcome.window}`;
	if (outcome.refusal === "refused") {
		const head = "沒有打開：";
		const words = [...outcome.reason.trim()];
		const room = CALLBACK_TEXT_LIMIT - head.length;
		return head + (words.length <= room ? words.join("") : `${words.slice(0, room - 1).join("")}…`);
	}
	if (outcome.refusal === "settled") return "已經從這份報告打開過了";
	if (outcome.refusal === "stale") return "這份報告已經過時，沒有打開";
	return "不確定有沒有打開：請到 rex 的 hangar 確認";
}

/**
 * One button per option, or none when a button's data would not fit, since a cut card name would answer another job, or
 * when there is no option, as on a job's 需要你 question that lists none.
 */
function keyboard(choices: Choices) {
	if (choices.options.length === 0) return undefined;
	const data = isPrompt(choices)
		? (id: string) => callbackData(choices.card, { option: id, fingerprint: choices.fingerprint })
		: isForeignPrompt(choices)
			? (id: string) => foreignData(choices.key, { option: id, fingerprint: choices.fingerprint })
			: isReopen(choices)
				? () => reopenData(choices)
				: (id: string) => saidData(choices.question, id);
	const rows = choices.options.map(({ id, label }) => [{ text: label, callback_data: data(id) }]);
	const fits = rows.every(([button]) => Buffer.byteLength(button?.callback_data ?? "") <= CALLBACK_DATA_LIMIT);
	return fits ? { inline_keyboard: rows } : undefined;
}

const label = (kind: NoticeKind, content: string) => `[${kind === "question" ? "問題" : "通知"}] ${content}`;

/** `2026-11-19 08:59` in `timeZone`. */
function localTime(at: number, timeZone: string): string {
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat("en-US", {
			timeZone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
		})
			.formatToParts(at)
			.map((part) => [part.type, part.value]),
	);
	return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

const lasted = (ms: number) => {
	const minutes = Math.floor(ms / 60_000);
	const hours = Math.floor(minutes / 60);
	return hours === 0 ? `${minutes} 分鐘` : `${hours} 小時 ${minutes % 60} 分鐘`;
};

/** The alert: soma itself still runs, which is what the human cannot tell from a silent chat. */
export const outageAlertText = (since: number, timeZone: string) =>
	`Telegram 從 ${localTime(since, timeZone)}（${timeZone}）起一直連不上。soma 還在執行，會繼續重試，連上後會在 Telegram 告訴你斷了多久。`;

export const outageEndText = (since: number, until: number, timeZone: string) =>
	label(
		"report",
		`Telegram 從 ${localTime(since, timeZone)} 到 ${localTime(until, timeZone)}（${timeZone}）連不上，共 ${lasted(until - since)}。`,
	);

/**
 * The Telegram client: each text message from the configured chat is an input, and answers and failures of this
 * client's inputs, failures of rounds the core started, and notices go back to that chat. A question that offers
 * choices gets a button per option; a press from that chat goes to the agent, a job or a foreign one, as the human's own
 * answer. A report's offer to open a given-back session again gets its button too, whose press goes to
 * `HumanPort.reopen` and keeps the button after a refusal. A message carrying an item, a decision item, a job's 需要你 question or a foreign agent's turn end that asks,
 * is recorded in `items`, and a message
 * from that chat replying to one goes to the item's agent through `HumanPort.reply`, with no round, the chat told how
 * it went in a reply to it; once the core says the item no longer waits, its buttons are replaced by one disabled
 * button saying so, the settle recorded in `items`, so a restart settles a message a stop left live and leaves a
 * settled one as it is; a text that waits for its agent after the no is marked received, and told once the core's
 * `replied` event says how it went, while the polling goes on. A message Telegram delivers again keeps its requestId, so the core admits it, or sends a
 * reply on, once; the update offset only lives in memory. A round's draft offers a stop button; a press from that chat asks the
 * core to stop the round, which ends with only a 🫡 reaction. Polling that fails for `outageAlertMs` calls `alert` once,
 * and the poll that then succeeds tells the chat when Telegram was unreachable. Each text message is recorded in
 * `outbox` before its first try and goes again until Telegram answers, in order, so a network error never loses one
 * though one may show twice; the next start sends what a stop or a crash left unsent before anything else. With `voice`, each
 * ringing notice is also sent as a voice message, on a queue of its own, speaking the script `writeSpeech` writes or
 * else the notice itself; a summary that is only its count line speaks of the notices it counts instead. With `topics`,
 * and the bot's topics on by getMe, each notice about a job, and its voice, goes to that job's topic, made by
 * createForumTopic at its first and kept in `jobTopics`; a topic Telegram says is gone gets a new one, the message going
 * there, and one that cannot be made leaves the message in the main chat. A reply to an item written in a topic is
 * answered there. Any other text written in a job's topic, found by its thread in `jobTopics`, goes to that job's agent
 * through the core, how it went told there; one that starts with `/soma` is an input about the job instead, carrying the
 * newest notice sent there, and the round's answer, draft, question and failure go to that topic. Given `jobs`, the
 * topic of a job that finished at 完成 is deleted once it and the job were quiet for three days (`sweepTopics`). A
 * message from the chat with no text has its keys reported, and is answered where it was written unless it is a service
 * message; with `stt`, a voice message from the chat is transcribed first, what soma heard told as a reply to it, and
 * then handled as if its transcript had been typed there. A picture from the chat is an input with its caption, fitted
 * by the core, but in a job's topic without `/soma` and as a reply to an item, where it is refused. Everything else
 * stays in the main chat. Resolves when `signal` aborts.
 */
export async function runTelegram(options: TelegramOptions): Promise<void> {
	const { human, chatId, signal } = options;
	// The core admits a requestId once in the whole conversation, and another bot's messages count from 1 again.
	const inputPrefix = `${REQUEST_PREFIX}${botOf(options.token)}/`;
	const inputOf = (requestId: string) => parseInput(inputPrefix, requestId);
	const onError = options.onError ?? ((error) => console.error("[soma] telegram:", errorForLog(error)));
	// A FormData body goes as multipart, which fetch labels itself, boundary included. A call that passes no signal of
	// its own is aborted after `callMs`; one that does (getUpdates, the drafts) keeps its own bound, or none, and so does
	// a FormData upload (a voice message), which has no bound but `signal`.
	const call = async (method: string, body: object | FormData, callSignal?: AbortSignal): Promise<unknown> => {
		const response = await fetch(`${options.apiBase}/bot${options.token}/${method}`, {
			method: "POST",
			...(body instanceof FormData
				? { body }
				: { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
			signal:
				callSignal ??
				(body instanceof FormData ? signal : AbortSignal.any([signal, AbortSignal.timeout(options.callMs ?? CALL_MS)])),
		});
		let answer: unknown;
		try {
			answer = await response.json();
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
			throw new Error(`${method}: the response (${response.status}) is not JSON: ${error.message}`);
		}
		const checked = ResponseSchema.safeParse(answer);
		if (!checked.success)
			throw new Error(`${method}: the response (${response.status}) has an unexpected shape: ${wrong(checked.error)}`);
		const parsed = checked.data;
		if (!parsed.ok)
			throw new Refused(
				`${method}: ${parsed.description ?? response.status}`,
				parsed.error_code ?? response.status,
				parsed.parameters?.retry_after,
			);
		return parsed.result;
	};

	// A second tap arrives before the first press's edit hides the buttons; its refusal must not replace the result.
	// A message whose buttons were taken away as answered elsewhere is settled too.
	const settled = new Set<number>();
	// By message, the presses still in flight and what an event settled each message with meanwhile: the event leaves
	// the message to the press, and a press that then fails shows that instead of offering its buttons again.
	const pressing = new Map<number, string | undefined>();
	// By the message showing its buttons, or its last part when it has none, the item each message here carries while it
	// is not settled; read back from `items` at a restart.
	const live = new Map<number, ReplyTarget>();
	// The items still waiting, as the core last said.
	let waiting: OpenItems | undefined;
	// Messages settled as answered elsewhere, which the `said` of their question shows the answer on after all.
	const elsewhere = new Set<number>();
	// By question, the messages here showing the options of a question, or a job's or a foreign agent's question
	// that lists none; filled from `items` too at a restart, for those.
	const asked = new Map<string, number[]>();
	// By message from the chat, the topic a reply written in one is in, while its text waits for its agent.
	const waitingIn = new Map<number, number>();
	const now = options.now ?? Date.now;
	const setTimer =
		options.setTimer ??
		((run: () => void, ms: number) => {
			const timer = setTimeout(run, ms);
			return () => clearTimeout(timer);
		});
	// Ends early once `signal` aborts.
	const pause = (ms: number) =>
		new Promise<void>((resolve) => {
			let cancel = () => {};
			const done = () => {
				cancel();
				signal.removeEventListener("abort", done);
				resolve();
			};
			signal.addEventListener("abort", done);
			cancel = setTimer(done, ms);
		});
	// A message call flood control refuses waits its retry_after and goes again, within SEND_RETRIES and FLOOD_WAIT_MS;
	// each such refusal is reported, as `report` makes it. Past them it throws as any refusal.
	const patiently = async (
		method: string,
		body: object | FormData,
		report: (error: unknown) => void = onError,
	): Promise<unknown> => {
		let waited = 0;
		for (let retries = 0; ; retries++) {
			try {
				return await call(method, body);
			} catch (error) {
				if (!(error instanceof Refused) || error.retryAfter === undefined || signal.aborted) throw error;
				const wait = error.retryAfter * 1000;
				if (retries >= SEND_RETRIES || waited + wait > FLOOD_WAIT_MS) throw error;
				report(error);
				waited += wait;
				await pause(wait);
			}
		}
	};
	/**
	 * A text message's call that gets no answer, an answer that is not the Bot API's (a proxy's error page), or a 5xx
	 * answer from Telegram's own gateway, goes again until Telegram answers: the request may have reached Telegram, so the
	 * message may show twice. Each wait doubles
	 * from `resendMs` up to RESEND_MAX_MS. The first failure of the call is reported, the later ones of the same outage
	 * are not, and `unsure` runs then, once. A refusal throws as from `patiently`, and so does a failure once `signal`
	 * aborts, leaving the message to the next start.
	 */
	const persistently = async (method: string, body: object, unsure?: () => Promise<void>): Promise<unknown> => {
		let wait = options.resendMs ?? RESEND_MS;
		for (let tries = 1; ; tries++) {
			try {
				return await patiently(method, body);
			} catch (error) {
				if (refusal(error) || signal.aborted) throw error;
				if (tries === 1) {
					const message = error instanceof Error ? error.message : String(error);
					onError(new Error(`${method} goes again until Telegram answers: ${message}`, { cause: error }));
					await unsure?.();
				}
				await pause(wait);
				if (signal.aborted) throw error;
				wait = Math.min(wait * 2, RESEND_MAX_MS);
			}
		}
	};
	const { jobTopics } = options;
	const queued = queuedTopics();
	const topics = options.topics === true;
	/**
	 * With `topics`, whether the bot has topics in its private chats, by getMe's `has_topics_enabled`, and its username,
	 * which the board's links name: asked once, at the first message about a job or the board's first look, and again
	 * until Telegram answers. soma never turns them on: when they are off, that is reported once and every message goes
	 * to the main chat.
	 */
	let topicMode: Promise<{ readonly on: boolean; readonly username?: string }> | undefined;
	const topicBot = () => {
		topicMode ??= persistently("getMe", {}).then(
			(me) => {
				const on =
					typeof me === "object" && me !== null && "has_topics_enabled" in me && me.has_topics_enabled === true;
				if (!on)
					onError(
						new Error(
							"topics: getMe says the bot has no topics (has_topics_enabled); every message goes to the main chat",
						),
					);
				const username = on && "username" in me && typeof me.username === "string" ? me.username : undefined;
				return { on, ...(username !== undefined && { username }) };
			},
			(error: unknown) => {
				if (!signal.aborted)
					onError(
						new Error(`topics: getMe: ${messageOf(error)}; every message goes to the main chat`, { cause: error }),
					);
				return { on: false };
			},
		);
		return topicMode;
	};
	const topicsOn = async () => (await topicBot()).on;
	// By job key, the thread of its topic as this process knows it, read from `jobTopics` at the job's first message; none
	// when it has none yet.
	const threads = new Map<string, number | undefined>();
	// By job key, the last look for its topic, or the making of one, so the texts and the voices never make it two.
	const placing = new Map<string, Promise<unknown>>();
	const forJob = <T>(key: string, step: () => Promise<T>) => {
		const run = (placing.get(key) ?? Promise.resolve()).then(step, step);
		placing.set(key, run);
		return run;
	};
	/**
	 * Makes `job` a topic, named as the job's notices name it, and records it; none when Telegram refused it or did not
	 * answer, which is not tried again, since a topic may have been made: the message goes to the main chat, and the
	 * job's next message tries again.
	 */
	const makeTopic = async (job: NoticeJob): Promise<number | undefined> => {
		let made: unknown;
		try {
			made = await patiently("createForumTopic", { chat_id: chatId, name: topicName(job.name) });
		} catch (error) {
			if (!signal.aborted)
				onError(
					new Error(`topics: no topic made for ${job.key}; its message goes to the main chat: ${messageOf(error)}`, {
						cause: error,
					}),
				);
			return undefined;
		}
		const thread =
			typeof made === "object" && made !== null && "message_thread_id" in made ? made.message_thread_id : undefined;
		if (typeof thread !== "number") {
			onError(new Error(`topics: createForumTopic named no thread for ${job.key}; its message goes to the main chat`));
			return undefined;
		}
		threads.set(job.key, thread);
		await jobTopics?.record(job.key, thread).catch((error: unknown) => {
			if (!signal.aborted) onError(error);
		});
		board?.refresh();
		return thread;
	};
	/**
	 * The thread of `job`'s topic, made at its first message; none, for the main chat, while topics are off, or when its
	 * record cannot be read or the topic cannot be made.
	 */
	const topicOf = (job: NoticeJob) =>
		forJob(job.key, async () => {
			if (!(await topicsOn())) return undefined;
			if (!threads.has(job.key)) {
				try {
					threads.set(job.key, await jobTopics?.find(job.key));
				} catch (error) {
					if (!signal.aborted) onError(error);
					return undefined;
				}
			}
			return threads.get(job.key) ?? makeTopic(job);
		});
	/** A new topic for `job` in place of `stale`, which Telegram says is gone; one made meanwhile is taken instead. */
	const renewTopic = (job: NoticeJob, stale: number) =>
		forJob(job.key, async () => {
			const known = threads.get(job.key);
			if (known !== undefined && known !== stale) return known;
			threads.set(job.key, undefined);
			await jobTopics?.forget(job.key, stale).catch((error: unknown) => {
				if (!signal.aborted) onError(error);
			});
			board?.refresh();
			return makeTopic(job);
		});
	/** That something happened in topic `thread` now, which keeps a finished job's topic; one not written is reported. */
	const touched = async (thread: number | undefined) => {
		if (thread === undefined || jobTopics === undefined || signal.aborted) return;
		await jobTopics.active(thread, now()).catch((error: unknown) => {
			if (!signal.aborted) onError(error);
		});
	};
	/** Where one message goes: the topic of the job it is about, or of the message it replies to, or the main chat. */
	type Place = { readonly job?: NoticeJob; thread?: number };
	const inThread = (thread: number | undefined) => (thread === undefined ? {} : { message_thread_id: thread });
	/**
	 * Calls `post` with the thread of `place`. A topic Telegram says is gone was deleted by the human: a job gets a new
	 * one, once, and the call goes there, or to the main chat when none can be made, as a message about no job does, so
	 * a deleted topic loses no message. Any other refusal throws.
	 */
	const placed = async (place: Place, post: (thread: number | undefined) => Promise<unknown>): Promise<unknown> => {
		let renewed = false;
		for (;;) {
			try {
				const posted = await post(place.thread);
				await touched(place.thread);
				return posted;
			} catch (error) {
				const { job, thread } = place;
				if (thread === undefined || !(error instanceof Refused) || !THREAD_GONE.test(error.message)) throw error;
				const next = job === undefined || renewed ? "the message goes to the main chat" : `${job.key} gets a new one`;
				onError(new Error(`topics: topic ${thread} is gone (${error.message}); ${next}`, { cause: error }));
				place.thread = job === undefined || renewed ? undefined : await renewTopic(job, thread);
				renewed = true;
			}
		}
	};
	/**
	 * Where a message with `extra` goes, its job's topic looked up, or made, first; the main chat while `topics` is off,
	 * for a record a start with it on left too.
	 */
	const placeOf = async ({ job, thread }: PartsExtra): Promise<Place> => {
		if (!topics) return {};
		if (job === undefined) return thread === undefined ? {} : { thread };
		const made = await topicOf(job);
		return made === undefined ? { job } : { job, thread: made };
	};
	// A part Telegram refuses for its entities goes again as the text it shows, so formatting never loses a message.
	const sendPart = async (
		html: string,
		extra: object,
		place: Place,
		unsure?: () => Promise<void>,
	): Promise<unknown> => {
		const post = (text: object) =>
			placed(place, (thread) =>
				persistently("sendMessage", { chat_id: chatId, ...text, ...extra, ...inThread(thread) }, unsure),
			);
		try {
			return await post({ text: html, parse_mode: "HTML" });
		} catch (error) {
			if (!(error instanceof Error) || !ENTITY_REFUSAL.test(error.message)) throw error;
			return post({ text: htmlToPlain(html) });
		}
	};
	// The id of the Message a send answered with. A result of any other shape names none, and is no failure: the call was
	// accepted.
	const messageIdOf = (sent: unknown) => {
		const messageId =
			typeof sent === "object" && sent !== null ? (sent as { message_id?: unknown }).message_id : undefined;
		return typeof messageId === "number" ? messageId : undefined;
	};
	// The message that carries a question's keyboard, whichever way it went.
	const keep = (prompt: Choices | undefined, sent: unknown) => {
		const messageId = messageIdOf(sent);
		if (prompt === undefined || messageId === undefined || !isSaid(prompt)) return;
		asked.set(prompt.question, [...(asked.get(prompt.question) ?? []), messageId]);
	};
	const { outbox, items } = options;
	/**
	 * Follows the item message `messageIds` carrying `target` until it settles, by its buttons, or its last part when it
	 * has none, which a question's `said` settles too. One whose item no longer waits is settled at once: the core says
	 * which items wait before it sends a notice of one.
	 */
	const follow = async (target: ReplyTarget, messageIds: readonly number[], buttons?: number) => {
		const shows = buttons ?? messageIds.at(-1);
		if (shows === undefined) return;
		live.set(shows, target);
		const offering = "question" in target ? (asked.get(target.question) ?? []) : undefined;
		if ("question" in target && !offering?.includes(shows)) asked.set(target.question, [...(offering ?? []), shows]);
		if (waiting !== undefined && !itemOpen(waiting, target)) await withdraw(waiting);
	};
	// The item a message carries, recorded once Telegram accepted it, so a reply to any of its parts answers that item. A
	// record that cannot be written is reported, and a reply to that message is an input.
	const remember = async (target: ReplyTarget | undefined, messageIds: readonly number[], buttons?: number) => {
		if (target === undefined || messageIds.length === 0) return;
		if (items !== undefined)
			await items.record(messageIds, { target, ...(buttons !== undefined && { buttons }) }).catch((error: unknown) => {
				if (!signal.aborted) onError(error);
			});
		await follow(target, messageIds, buttons);
	};
	// That the message showing `messageId` is settled, so a restart leaves it as it is; one not recorded is left.
	const settledFor = async (messageId: number) => {
		live.delete(messageId);
		await items?.settle(messageId).catch((error: unknown) => {
			if (!signal.aborted) onError(error);
		});
	};
	/** Settles every message here whose item is not among `now`, unless a press or a reply here on it is out. */
	const withdraw = async (now: OpenItems) => {
		for (const [messageId, target] of [...live]) {
			if (itemOpen(now, target)) continue;
			if (!settled.has(messageId)) elsewhere.add(messageId);
			await settleShown([messageId], ELSEWHERE);
		}
	};
	// Whether a write to the delivery record went; one that did not is reported.
	const recorded = (write: Promise<void>) =>
		write.then(
			() => true,
			(error: unknown) => {
				if (!signal.aborted) onError(error);
				return false;
			},
		);
	// A part of record `id` whose try got no answer may have arrived, and goes again marked uncertain.
	const unsure = (id: string | undefined, index: number) => async () => {
		if (outbox !== undefined && id !== undefined) await recorded(outbox.resend(id, index));
	};
	/**
	 * Sends `parts` in order from part `from`, each going again until Telegram answers. A message with a delivery record
	 * (`id`) has each part's receipt written into it before the next part goes. A part Telegram refuses ends the record
	 * failed and the rest stays unsent, as without a record; one cut because soma is stopping leaves the record sending,
	 * for the next start. A receipt that cannot be written stops the message there too, its record left sending: the next
	 * start sends that part again and the rest after it, so no more than that one part shows twice. `earlier` holds the
	 * message ids of the parts before `from`, so the item the message carries is recorded with every part. Every part goes
	 * to `place`, which a part that finds its topic gone moves for the parts after it too.
	 */
	const sendParts = async (
		parts: readonly string[],
		from: number,
		extra: PartsExtra,
		place: Place,
		id?: string,
		earlier: readonly number[] = [],
	) => {
		const { markup, silent = false, prompt, target, replyTo } = extra;
		const messageIds = [...earlier];
		for (let index = from; index < parts.length; index++) {
			const final = index === parts.length - 1;
			const last = final && markup !== undefined;
			let sent: unknown;
			try {
				sent = await sendPart(
					parts[index] ?? "",
					{
						...(last ? { reply_markup: markup } : {}),
						...(silent ? { disable_notification: true } : {}),
						...(index === 0 && replyTo !== undefined ? replying(replyTo) : {}),
					},
					place,
					unsure(id, index),
				);
			} catch (error) {
				if (signal.aborted) return;
				onError(error);
				if (outbox !== undefined && id !== undefined)
					await recorded(outbox.failed(id, error instanceof Error ? error.message : String(error)));
				return;
			}
			if (parts.length > 1) options.afterPart?.(index);
			if (last) keep(prompt, sent);
			const messageId = messageIdOf(sent);
			if (messageId !== undefined) messageIds.push(messageId);
			if (final) await remember(target, messageIds, last ? messageId : undefined);
			// Telegram answers with the Message it made; 0, which no message has, when the answer names none.
			if (
				outbox !== undefined &&
				id !== undefined &&
				!(await recorded(outbox.accepted(id, index, messageIdOf(sent) ?? 0)))
			)
				return;
		}
	};
	/**
	 * A notice sent to its job's topic is recorded there as the newest, which a message the human writes in that topic
	 * with `/soma` carries to the model: its `detail` when it has one, else `text` as it went. One that cannot be recorded
	 * is reported.
	 */
	const noted = async (place: Place, text: () => string, detail: string | undefined) => {
		if (place.job === undefined || place.thread === undefined || jobTopics === undefined || signal.aborted) return;
		await jobTopics.noticed(place.job, place.thread, detail ?? text()).catch((error: unknown) => {
			if (!signal.aborted) onError(error);
		});
	};
	/**
	 * Sends a message from its record's shape, `id` its record when there is one: a rich message as one rich message,
	 * which goes as HTML parts once Telegram refuses it, its record turned to those parts first; parts from part `from`.
	 * A record that cannot be turned is left sending, so the next start tries the rich message again. A message about a
	 * job goes to the job's topic, looked up, or made, before its first part, here on the queue, so the order holds, and
	 * is recorded as the newest notice there once it went, or was refused, as its `detail` when it has one; a message a
	 * restart sends again has none, which lives in memory only, and is recorded as it went.
	 */
	const deliver = async (
		parts: readonly string[],
		extra: PartsExtra,
		id?: string,
		from = 0,
		earlier: readonly number[] = [],
		detail?: string,
	) => {
		const place = await placeOf(extra);
		const { rich, ...plain } = extra;
		if (rich !== true) {
			await sendParts(parts, from, extra, place, id, earlier);
			return noted(place, () => parts.map(htmlToPlain).join("\n"), detail);
		}
		const { markup, silent = false, prompt, target, replyTo } = extra;
		const markdown = parts[0] ?? EMPTY_ANSWER;
		try {
			const sent = await placed(place, (thread) =>
				persistently(
					"sendRichMessage",
					{
						chat_id: chatId,
						rich_message: { markdown },
						...(markup !== undefined ? { reply_markup: markup } : {}),
						...(silent ? { disable_notification: true } : {}),
						...(replyTo !== undefined ? replying(replyTo) : {}),
						...inThread(thread),
					},
					unsure(id, 0),
				),
			);
			keep(prompt, sent);
			const messageId = messageIdOf(sent);
			if (messageId !== undefined) await remember(target, [messageId], markup && messageId);
			if (outbox !== undefined && id !== undefined) await recorded(outbox.accepted(id, 0, messageId ?? 0));
			return noted(place, () => markdown, detail);
		} catch (error) {
			if (signal.aborted) return;
			onError(error);
			if (!(error instanceof Refused)) return;
		}
		const html = messageParts(markdown);
		if (outbox !== undefined && id !== undefined && !(await recorded(outbox.replace(id, html, plain)))) return;
		await sendParts(html, 0, plain, place, id);
		await noted(place, () => markdown, detail);
	};
	// One at a time, so a long answer's parts and the messages after it arrive in order, a wait for flood control or for
	// Telegram to answer included. First what a stop or a crash left unsent, before anything this process sends; its
	// first part without a receipt may have arrived already, and goes again marked uncertain. A throw is reported and the
	// queue goes on.
	const reported = (error: unknown) => {
		if (!signal.aborted) onError(error);
	};
	// The records still sending, read before this process records any message, so none of its own goes twice.
	const left =
		outbox === undefined
			? Promise.resolve([])
			: outbox.pending().catch((error: unknown) => {
					onError(error);
					return [];
				});
	let sending = (async () => {
		// The item messages a stop left unsettled, settled once the core says their items no longer wait.
		const unsettled = await (items?.unsettled() ?? Promise.resolve([])).catch((error: unknown) => {
			onError(error);
			return [];
		});
		for (const { target, messageIds, buttons } of unsettled) await follow(target, messageIds, buttons);
		if (outbox === undefined) return;
		for (const record of await left) {
			const from = record.receipts.indexOf(null);
			if (signal.aborted || record.parts === undefined || from === -1) continue;
			const earlier = record.receipts.slice(0, from).filter((receipt): receipt is number => (receipt ?? 0) > 0);
			if (await recorded(outbox.resend(record.id, from)))
				await deliver(record.parts, (record.extra ?? {}) as PartsExtra, record.id, from, earlier);
		}
	})().catch(reported);
	// Each message is recorded before its first try, in the order it was sent, so a stop or a crash at any point leaves it
	// to the next start, a message still waiting behind another included. One that cannot be recorded is reported and goes
	// without a record, lost if the process ends before Telegram takes it.
	let opening: Promise<unknown> = left;
	const record = (parts: readonly string[], extra: PartsExtra): Promise<string | undefined> => {
		if (outbox === undefined) return Promise.resolve(undefined);
		const id = randomUUID();
		const opened = opening
			.then(() => outbox.open({ id, parts, extra }))
			.then(
				() => id,
				(error: unknown) => {
					onError(error);
					return undefined;
				},
			);
		opening = opened;
		return opened;
	};
	// With `topics`, a message about a job goes to its topic, and a reply to a message in a topic, or an answer to an input
	// written in a job's topic, to that topic. `detail`, a notice's full material, is what its job's topic keeps of it.
	const send = (
		text: string,
		markup?: object,
		{
			silent = false,
			prompt,
			target,
			replyTo,
			job,
			thread,
			detail,
		}: {
			silent?: boolean;
			prompt?: Choices;
			target?: ReplyTarget;
			replyTo?: number;
			job?: NoticeJob | undefined;
			thread?: number | undefined;
			detail?: string | undefined;
		} = {},
	) => {
		const extra: PartsExtra = {
			...(markup !== undefined && { markup }),
			...(silent && { silent }),
			...(prompt !== undefined && { prompt }),
			...(target !== undefined && { target }),
			...(replyTo !== undefined && { replyTo }),
			...(job !== undefined && { job: { key: job.key, name: job.name } }),
			...(job === undefined && thread !== undefined && { thread }),
		};
		// One rich message shows the markdown as written, tables and headings included. A text too long for one, or one
		// Telegram refuses, goes as HTML parts, so formatting never loses a message; a refusal is still reported.
		const markdown = text.trim() === "" ? EMPTY_ANSWER : text;
		const [parts, shape]: [readonly string[], PartsExtra] =
			Buffer.byteLength(markdown) <= RICH_LIMIT ? [[markdown], { rich: true, ...extra }] : [messageParts(text), extra];
		const id = record(parts, shape);
		const release = queued.hold(job?.key, thread);
		sending = sending
			.then(async () => deliver(parts, shape, await id, 0, [], detail))
			.catch(reported)
			.finally(release);
	};
	// The voice messages of ringing notices, one at a time and in order, on a queue of their own: writing the script,
	// rendering and a wait for flood control never hold a text back, and a voice may arrive after later texts. A script
	// that is not written is reported as `voice: ...` and the notice itself is read; any other failure is reported so and
	// the voice is dropped.
	let voicing = Promise.resolve();
	const render = options.renderVoice ?? ((text: string) => renderWithSay(text, signal));
	const { writeSpeech, speechMs = SPEECH_MS } = options;
	const voiceFailed = (error: unknown) =>
		new Error(`voice: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
	/** The script `writeSpeech` wrote from `spoken`, as `speechText` speaks it, or `read` when there is none. */
	const script = async (spoken: Spoken, read: string): Promise<string> => {
		if (writeSpeech === undefined) return read;
		const timeout = AbortSignal.timeout(speechMs);
		const bound = AbortSignal.any([signal, timeout]);
		// A writer that does not heed the signal is given up on all the same.
		const given = new Promise<never>((_, reject) =>
			bound.addEventListener(
				"abort",
				() => reject(timeout.aborted ? new Error(`not written in ${speechMs} ms`) : bound.reason),
				{ once: true },
			),
		);
		try {
			const written = speechText(await Promise.race([writeSpeech(spoken, bound), given]));
			if (written === "") throw new Error("nothing to speak in what was written");
			return written;
		} catch (error) {
			if (!signal.aborted) {
				const message = error instanceof Error ? error.message : String(error);
				onError(new Error(`voice: script: ${message}; the notice is read instead`, { cause: error }));
			}
			return read;
		}
	};
	// A voice goes where its text does: about a job, to the job's topic, which whichever queue gets there first makes, and
	// replying to an input written in a job's topic, to that topic.
	const speak = (spoken: Spoken, job: NoticeJob | undefined, thread: number | undefined) => {
		const read = speechText(spoken);
		if (read === "") return;
		const release = queued.hold(job?.key, thread);
		voicing = voicing.then(async () => {
			if (signal.aborted) return;
			try {
				const text = await script(spoken, read);
				if (signal.aborted) return;
				const voice = new Blob([new Uint8Array(await render(text))], { type: "audio/ogg" });
				const place = await placeOf(job !== undefined ? { job } : thread !== undefined ? { thread } : {});
				await placed(place, (thread) => {
					const form = new FormData();
					form.set("chat_id", String(chatId));
					if (thread !== undefined) form.set("message_thread_id", String(thread));
					form.set("voice", voice, "voice.ogg");
					return patiently("sendVoice", form, (error) => onError(voiceFailed(error)));
				});
			} catch (error) {
				if (!signal.aborted) onError(voiceFailed(error));
			}
		});
		voicing = voicing.finally(release);
	};
	// Telegram refuses to answer a query that is too old or to edit or react to a deleted message; none may stop the polling.
	const quietly = (method: string, body: object) =>
		call(method, body).catch((error: unknown) => {
			if (!signal.aborted) onError(error);
		});
	// What an event puts in place of the buttons of each message here it settles.
	/**
	 * Replaces the buttons of `messageId` with one disabled button saying `text`, waiting out flood control as a send
	 * does, and records the message settled once the edit went, or was refused as changing nothing. One that failed is
	 * reported and not recorded, so the next start settles it again.
	 */
	const settleButtons = async (messageId: number, text: string) => {
		try {
			await patiently("editMessageReplyMarkup", {
				chat_id: chatId,
				message_id: messageId,
				reply_markup: { inline_keyboard: [[{ text, disabled: {} }]] },
			});
		} catch (error) {
			if (!(error instanceof Refused) || !NOT_MODIFIED.test(error.message)) {
				if (!signal.aborted) onError(error);
				return false;
			}
		}
		await settledFor(messageId);
		return true;
	};
	// A message whose edit failed takes the next event that settles it.
	const settleShown = async (messageIds: number[], text: string) => {
		for (const messageId of messageIds) {
			if (pressing.has(messageId)) pressing.set(messageId, text);
			if (settled.has(messageId)) continue;
			settled.add(messageId);
			if (!(await settleButtons(messageId, text))) settled.delete(messageId);
		}
	};
	// One at a time, so a later stage's reaction is the one that stays.
	let reacting = Promise.resolve();
	// A press's round has no message from the human to react on.
	const react = (requestId: string, stage: keyof typeof REACTIONS) => {
		const messageId = inputOf(requestId)?.messageId;
		if (messageId === undefined) return;
		const body = {
			chat_id: chatId,
			message_id: messageId,
			reaction: [{ type: "emoji", emoji: REACTIONS[stage] }],
		};
		reacting = reacting.then(() => quietly("setMessageReaction", body).then(() => {}));
	};
	// The draft of each round from this chat still open, by requestId; lost on a restart. The entry is made before the
	// input is submitted, so an answer that comes before the submit resolves still ends it.
	type Drafting = {
		/** The message the draft is shown under, once the core has admitted the input. */
		messageId?: number;
		/** The job's topic the input was written in, which the draft shows in; none for the main chat. */
		readonly thread?: number;
		refresh?: ReturnType<typeof setInterval>;
		/** What the draft shows: the newest text of the answer that fits a draft; one empty after trimming is "Thinking…". */
		text: string;
		/** What the last draft taken showed, which the draft keeps when a text is refused. */
		taken: string;
		/** Text drafts refused since the last draft taken, and whether one was reported for the round. */
		refusals: number;
		reported: boolean;
		/**
		 * `DRAFT_REFUSALS` text drafts were refused in a row, or flood control asked for more than `FLOOD_WAIT_MS`: the
		 * round shows only "Thinking…" from then on.
		 */
		refused: boolean;
		/** When its last draft call went, and the call waiting for the interval to pass. */
		last: number;
		waiting?: () => void;
		/** What aborts the draft call in flight, and whether one is wanted once it ends. */
		flight?: AbortController;
		again: boolean;
		closed: boolean;
		/** A press on its stop button is being asked of the core: no draft goes meanwhile, or it would show again. */
		held: boolean;
	};
	const drafts = new Map<string, Drafting>();
	const interval = options.draftIntervalMs ?? DRAFT_INTERVAL_MS;
	// Flood control's wait, which every draft of this chat keeps; the messages do not.
	let floodUntil = Number.NEGATIVE_INFINITY;
	/**
	 * Sends what the round's draft shows, once the interval since its last call has passed and that call has ended: a
	 * text in the markdown the answer goes in, or the "Thinking…" placeholder. One call of a round at a time, so an older
	 * text never lands after a newer one; the round's close aborts it and its outcome is ignored. Never on the `sending`
	 * queue, so a draft neither waits for a message nor holds one back. A call after `signal` aborts is never sent: fetch
	 * takes the signal.
	 */
	const show = (round: Drafting) => {
		if (round.closed || round.held || round.waiting !== undefined || round.messageId === undefined) return;
		if (round.flight !== undefined) {
			round.again = true;
			return;
		}
		const wait = Math.max(round.last + interval, floodUntil) - now();
		if (wait > 0) {
			round.waiting = setTimer(() => {
				round.waiting = undefined;
				show(round);
			}, wait);
			return;
		}
		round.last = now();
		const { text } = round;
		const rich = text.trim() !== "";
		// Every draft offers the stop button, and a press lets the draft go: no `keep_on_stop`.
		const body = { chat_id: chatId, draft_id: round.messageId, can_stop: true, ...inThread(round.thread) };
		const flight = new AbortController();
		round.flight = flight;
		const callSignal = AbortSignal.any([signal, flight.signal]);
		const sent = rich
			? call("sendRichMessageDraft", { ...body, rich_message: { markdown: text } }, callSignal)
			: call("sendMessageDraft", { ...body, text: "" }, callSignal);
		sent
			.then(
				() => {
					if (round.closed) return;
					round.taken = rich ? text : "";
					round.refusals = 0;
				},
				(error: unknown) => {
					if (signal.aborted || round.closed || flight.signal.aborted) return;
					if (error instanceof Refused && error.retryAfter !== undefined) {
						onError(error);
						const wait = error.retryAfter * 1000;
						floodUntil = Math.max(floodUntil, now() + Math.min(wait, FLOOD_WAIT_MS));
						if (wait > FLOOD_WAIT_MS) {
							round.refused = true;
							round.text = "";
						}
						round.again = true;
					} else if (error instanceof Refused && rich) {
						// Reported once a round and skipped: the draft keeps what it showed, and the next text goes.
						if (!round.reported) onError(error);
						round.reported = true;
						round.refusals += 1;
						if (round.refusals >= DRAFT_REFUSALS) {
							round.refused = true;
							round.text = "";
						} else if (round.text === text) round.text = round.taken;
					} else onError(error);
				},
			)
			.then(() => {
				round.flight = undefined;
				if (!round.again) return;
				round.again = false;
				show(round);
			});
	};
	const think = (requestId: string, messageId: number) => {
		const round = drafts.get(requestId);
		if (round === undefined || round.messageId !== undefined) return;
		round.messageId = messageId;
		show(round);
		const until = now() + (options.draftLimitMs ?? DRAFT_LIMIT_MS);
		const refresh = () => (now() > until ? settle(requestId) : show(round));
		round.refresh = setInterval(refresh, options.draftRefreshMs ?? DRAFT_REFRESH_MS);
	};
	// A text longer than one rich message stops the updates, and the draft keeps the last text that fit.
	const stream = (requestId: string, text: string) => {
		const round = drafts.get(requestId);
		if (round === undefined || round.refused || text === round.text || Buffer.byteLength(text) > RICH_LIMIT) return;
		round.text = text;
		show(round);
	};
	const open = (requestId: string) => {
		const thread = inputOf(requestId)?.thread;
		if (!drafts.has(requestId))
			drafts.set(requestId, {
				...(thread !== undefined && { thread }),
				text: "",
				taken: "",
				refusals: 0,
				reported: false,
				refused: false,
				last: Number.NEGATIVE_INFINITY,
				again: false,
				closed: false,
				held: false,
			});
	};
	const close = (round: Drafting) => {
		round.closed = true;
		clearInterval(round.refresh);
		round.waiting?.();
		round.flight?.abort();
	};
	const settle = (requestId: string) => {
		const round = drafts.get(requestId);
		if (round !== undefined) close(round);
		drafts.delete(requestId);
	};

	// A push the core starts: it says whether this chat rings, shows it without a sound, or leaves it to the history.
	// One that carries an item, a decision item or a job's or a foreign agent's question, is recorded with it, buttons or
	// not. One about a job goes to its topic, which keeps its detail as the newest notice there, and one about none that
	// replies to an input written in a job's topic, a question soma's model asked, to that topic.
	const push = (
		text: string,
		delivery: Delivery,
		choices?: Choices,
		job?: NoticeJob,
		thread?: number,
		detail?: string,
	) => {
		if (delivery === "log") return;
		const markup = choices && keyboard(choices);
		const target = replyTarget(choices);
		send(text, markup, {
			silent: delivery === "quiet",
			...(markup && { prompt: choices }),
			...(target && { target }),
			job,
			thread,
			detail,
		});
	};
	/** The topic of the first input from this chat among `requestIds`, when it was written in a job's topic. */
	const topicOfRound = (requestIds: readonly string[] | undefined) =>
		requestIds?.map(inputOf).find((input) => input !== undefined)?.thread;

	// The prefix, not a set of ids sent from here, marks this client's rounds: a round the core finishes after a
	// restart still reaches the chat that started it.
	const unsubscribe = human.subscribe((event) => {
		const mine = "requestId" in event && event.requestId.startsWith(REQUEST_PREFIX);
		if (event.type === "notice") {
			if (event.kind === "forwarded") {
				if (mine) react(event.requestId, "forwarded");
			} else {
				const delivery = deliveryTo(event, ENTRY_KIND);
				const thread = topicOfRound(event.requestIds);
				push(label(event.kind, event.content), delivery, event.choices, event.job, thread, event.detail);
				// A summary that is only its count line says nothing of what it counts: its voice speaks of those.
				if (options.voice === true && delivery === "ring") speak(event.again ?? event.content, event.job, thread);
			}
		} else if (event.type === "said") {
			// Pressed or replied to here or elsewhere: every message here offering that question shows the choice, one
			// already settled as answered elsewhere included. Queued behind the sends, so it sees them.
			const { question } = event;
			sending = sending.then(async () => {
				const messageIds = asked.get(question) ?? [];
				asked.delete(question);
				for (const messageId of messageIds) if (elsewhere.delete(messageId)) settled.delete(messageId);
				await settleShown(messageIds, `已選：${event.label}`);
			});
		} else if (event.type === "items") {
			// Answered elsewhere, or moved past by its agent: the item no longer waits. Queued behind the sends, so it sees
			// them, and the record of what was shown, so it settles them after a restart too.
			waiting = event.open;
			const now = event.open;
			sending = sending.then(() => withdraw(now));
		} else if (event.type === "partial") {
			for (const requestId of event.requestIds)
				if (requestId.startsWith(REQUEST_PREFIX)) stream(requestId, event.content);
		} else if (event.type === "answer") {
			if (mine) {
				settle(event.requestId);
				react(event.requestId, "answered");
				// In the job's topic the input was written in, if it was.
				const { thread } = inputOf(event.requestId) ?? {};
				// A round that asked a question rang with it, and the question is the reply: an answer with no text sends
				// nothing, not the placeholder, and one with text goes without a sound.
				if (event.asked === undefined) send(event.content, undefined, { thread });
				else if (event.content.trim() !== "") send(event.content, undefined, { silent: true, thread });
			} else if (event.class !== undefined) push(label("report", event.content), deliveryTo(event, ENTRY_KIND));
		} else if (event.type === "failure") {
			if (mine) {
				settle(event.requestId);
				react(event.requestId, "failed");
				send(`[失敗] ${event.reason}`, undefined, { thread: inputOf(event.requestId)?.thread });
			} else if (event.class !== undefined)
				push(`[失敗] ${event.requestId} 那一輪：${event.reason}`, deliveryTo(event, ENTRY_KIND));
		} else if (event.type === "stopped") {
			// The human pressed stop: the draft went with the press, and only the reaction says so.
			if (mine) {
				settle(event.requestId);
				react(event.requestId, "stopped");
			}
		} else if (event.type === "replied") {
			// The text of a reply from this chat that waited after the no went, or will not: told as a reply to it, in its
			// topic, which only this process knows; after a restart, Telegram puts a reply to it there all the same.
			const messageId = inputOf(event.requestId)?.messageId;
			if (messageId === undefined) return;
			const thread = waitingIn.get(messageId);
			waitingIn.delete(messageId);
			send(replyText(event.outcome), undefined, { replyTo: messageId, thread });
		}
	});
	/**
	 * A press on the stop button of draft `draftId`: the round whose open draft it is, else the message it names, which
	 * for an input written in a job's topic it cannot, since the press names no topic. One that took ends the draft at
	 * once, so no refresh shows it again while a tool call the round waits on runs; one that stopped nothing changes
	 * nothing.
	 */
	const stopPress = async (draftId: number) => {
		const requestId = [...drafts].find(([, round]) => round.messageId === draftId)?.[0] ?? `${inputPrefix}${draftId}`;
		// The press took the draft off the screen, and a draft sent after it shows there again for up to 30 seconds
		// (seen on a real client on 2026-11-18), so none goes while the core is asked.
		const round = drafts.get(requestId);
		if (round !== undefined) {
			round.held = true;
			round.waiting?.();
			round.waiting = undefined;
			round.flight?.abort();
		}
		let took = false;
		try {
			took = await human.stop(requestId);
		} catch (error) {
			// Thrown back to the poll loop, every update after it would wait.
			if (!signal.aborted) onError(error);
		}
		if (took) settle(requestId);
		else if (round !== undefined) {
			round.held = false;
			show(round);
		}
	};
	type CallbackQuery = NonNullable<z.infer<typeof UpdateSchema>["callback_query"]>;
	const settleOn = async (query: CallbackQuery, messageId: number, result: string) => {
		await quietly("answerCallbackQuery", { callback_query_id: query.id, text: result });
		await settleButtons(messageId, result);
	};
	// A press that can be made again: its buttons stay, unless an event settled the message while it was in flight.
	const reopen = async (query: CallbackQuery, messageId: number, text: string) => {
		const meanwhile = pressing.get(messageId);
		if (meanwhile !== undefined) return settleOn(query, messageId, meanwhile);
		settled.delete(messageId);
		await quietly("answerCallbackQuery", { callback_query_id: query.id, text });
	};
	// The human said an option of a question soma asked: their input, which starts a round as a typed message does.
	// One request id per question, so a press Telegram delivers again after a restart is admitted once. An option a
	// job's agent listed, or a foreign agent's reply offered, goes to that agent instead, and starts no round here.
	const sayPress = async (query: CallbackQuery, messageId: number, pressed: { question: string; option: string }) => {
		const requestId = `${REQUEST_PREFIX}${SAID_PREFIX}${pressed.question}`;
		open(requestId);
		const outcome = await human.say(pressed.question, pressed.option, {
			entry: { kind: ENTRY_KIND, data: { pressed: messageId } },
			requestId,
		});
		if (outcome.said && outcome.job === undefined && outcome.foreignAgent === undefined) think(requestId, messageId);
		else settle(requestId);
		if (!outcome.said && outcome.refusal === "unsent") return reopen(query, messageId, unsentText(outcome.reason));
		const result =
			outcome.said || outcome.refusal === "settled"
				? `已選：${outcome.label}`
				: outcome.refusal === "unsure"
					? PRESS_UNKNOWN
					: `未送出：${SAID_REFUSALS[outcome.refusal]}`;
		await settleOn(query, messageId, result);
	};
	// The human chose to open a given-back session again in rex: no round, and the core tells how it went in a notice
	// too. A refusal opened nothing and leaves the offer standing, so its button stays for a later press.
	const reopenPress = async (query: CallbackQuery, messageId: number, { turn }: { turn: string }) => {
		const outcome = await human.reopen(turn, { entry: { kind: ENTRY_KIND, data: { pressed: messageId } } });
		if (!outcome.opened && outcome.refusal === "refused") return reopen(query, messageId, reopenedText(outcome));
		await settleOn(query, messageId, reopenedText(outcome));
	};
	const answerPress = async (query: CallbackQuery, message: NonNullable<CallbackQuery["message"]>) => {
		const said = parseSaidData(query.data);
		const pressed = parseCallbackData(query.data);
		const foreign = parseForeignData(query.data);
		const reopened = parseReopenData(query.data);
		const known = said ?? pressed ?? foreign ?? reopened;
		if (known === undefined || settled.has(message.message_id))
			return quietly("answerCallbackQuery", { callback_query_id: query.id });
		settled.add(message.message_id);
		pressing.set(message.message_id, undefined);
		try {
			if (said !== undefined) return await sayPress(query, message.message_id, said);
			if (reopened !== undefined) return await reopenPress(query, message.message_id, reopened);
			const answer = pressed?.answer ?? foreign?.answer;
			if (answer === undefined) return;
			const outcome =
				pressed !== undefined
					? await human.respond(pressed.card, pressed.answer)
					: await human.respondForeign(foreign?.key ?? "", answer);
			const button = message.reply_markup?.inline_keyboard.flat().find((each) => each.callback_data === query.data);
			const result = outcome.sent ? `已選：${button?.text ?? answer.option}` : `未送出：${REFUSALS[outcome.refusal]}`;
			await settleOn(query, message.message_id, result);
		} catch (error) {
			// Thrown back to the poll loop, the press would never be confirmed and every update after it would wait. It is
			// reported and answered instead.
			if (!signal.aborted) onError(error);
			// A respond can throw after the keys went, so the message stays settled and says the outcome is unknown.
			if (said === undefined && reopened === undefined) await settleOn(query, message.message_id, PRESS_UNKNOWN);
			// say is idempotent through the questions doc, and an offer once taken opens nothing more, so their buttons stay
			// and the human can press again.
			else await reopen(query, message.message_id, PRESS_FAILED);
		} finally {
			pressing.delete(message.message_id);
		}
	};

	/**
	 * The human's message `messageId` replies to a message carrying `item`: the core sends it to the item's agent with no
	 * round, and the chat is told how it went in a reply to it. A blocked prompt's buttons are held as a press holds them,
	 * and settle on the option the reply chose, the one that says no included; a question's are settled by the core's
	 * `said`. The requestId is the one an input of the message would have, so a reply delivered again after a restart
	 * sends nothing twice. A text that waits for its agent after the no is never waited for here.
	 */
	const itemReply = async (
		messageId: number,
		text: string,
		{ target, buttons }: ItemMessage,
		thread: number | undefined,
	) => {
		const held = !("question" in target) && buttons !== undefined && !settled.has(buttons) ? buttons : undefined;
		if (held !== undefined) {
			settled.add(held);
			pressing.set(held, undefined);
		}
		let outcome: ReplyOutcome;
		try {
			outcome = await human.reply(target, text, {
				entry: { kind: ENTRY_KIND, data: { messageId } },
				requestId: `${inputPrefix}${messageId}`,
			});
		} catch (error) {
			if (!signal.aborted) onError(error);
			outcome = { sent: false, refusal: "unsure" };
		}
		if (held !== undefined) {
			const chosen = "chose" in outcome ? outcome.chose : "declined" in outcome ? outcome.declined : undefined;
			const meanwhile = pressing.get(held);
			pressing.delete(held);
			if (chosen !== undefined || meanwhile !== undefined) {
				await settleButtons(held, chosen === undefined ? (meanwhile ?? "") : `已選：${chosen}`);
			} else settled.delete(held);
		}
		// The text waits for its agent off this loop; its outcome comes as a `replied` event, told then. Told in the topic
		// the reply was written in.
		if (outcome.sent === "pending") {
			if (thread !== undefined) waitingIn.set(messageId, thread);
			react(`${inputPrefix}${messageId}`, "received");
		} else send(replyText(outcome), undefined, { replyTo: messageId, thread });
	};

	type Message = NonNullable<z.infer<typeof UpdateSchema>["message"]>;
	/**
	 * With `topics`, the job whose topic `message` was written in, found by its thread in `jobTopics`, never by its words;
	 * none in the main chat, in a topic no job has, or when the record cannot be read, which is reported.
	 */
	const topicJob = async (message: Message): Promise<(JobTopic & { thread: number }) | undefined> => {
		const thread = message.is_topic_message === true ? message.message_thread_id : undefined;
		if (!topics || thread === undefined || jobTopics === undefined) return undefined;
		try {
			const found = await jobTopics.ofThread(thread);
			return found === undefined ? undefined : { ...found, thread };
		} catch (error) {
			if (!signal.aborted) onError(error);
			return undefined;
		}
	};
	/**
	 * The human's message `message`, typed in the topic of the job `about` names and asking nothing of soma: the core
	 * sends it to the job's agent as its next prompt with no round, and the chat is told how it went in a reply to it in
	 * that topic. Its requestId is the one its input would have had, so a message delivered again after a restart sends
	 * nothing twice.
	 */
	const jobPrompt = async (message: Message & { text: string }, { job, thread }: JobTopic & { thread: number }) => {
		let outcome: PromptOutcome;
		try {
			outcome = await human.prompt(job, message.text, {
				entry: { kind: ENTRY_KIND, data: { messageId: message.message_id, thread, job } },
				requestId: `${inputPrefix}${message.message_id}@${thread}`,
			});
		} catch (error) {
			if (!signal.aborted) onError(error);
			outcome = { sent: false, refusal: "unsure" };
		}
		send(promptText(outcome), undefined, { replyTo: message.message_id, thread });
	};
	/**
	 * The human's message `message`, which carries no item's reply: an input that starts a round, shown as a draft under
	 * it. One written in a job's topic, a reply to the topic's opening message or to any message there but an item's
	 * included, goes to the job's agent instead, unless it starts with `/soma`: then the rest of it is an input about that
	 * job, whose content says so and carries the newest notice sent there, and whose requestId names the topic, which the
	 * round's answer, draft, question and failure go to.
	 */
	const input = async (message: Message & { text: string }, picture?: Picture) => {
		const about = await topicJob(message);
		const asked = about && SOMA_COMMAND.exec(message.text);
		if (about !== undefined && !asked) return jobPrompt(message, about);
		const text = asked ? message.text.slice(asked[0].length).trim() : message.text;
		const requestId = `${inputPrefix}${message.message_id}${about === undefined ? "" : `@${about.thread}`}`;
		open(requestId);
		await human.submit({
			content: about === undefined ? text : topicContent(text, about),
			...(picture !== undefined && { picture }),
			entry: {
				kind: ENTRY_KIND,
				data: {
					messageId: message.message_id,
					...(about !== undefined && { thread: about.thread, job: about.job }),
				},
			},
			requestId,
		});
		react(requestId, "received");
		think(requestId, message.message_id);
	};
	/**
	 * A message from the chat, `message`, which carries no text. Its top-level keys, never their values, are reported,
	 * sorted, so the log shows what it held: on 2026-12-21 two messages typed in topics from the macOS client came with no
	 * text and were dropped unsaid. A service message, which no one wrote (`SERVICE_FIELDS`), is reported as one and
	 * answered nothing. Any other the human wrote, such as a sticker, a voice without `stt` or a document that is no
	 * picture, or one whose words came in a field soma does not read: soma takes nothing from it, and says so as a reply
	 * to it where it was written.
	 */
	const untexted = (message: Message) => {
		const keys = Object.keys(message).sort();
		const service = keys.filter((key) => SERVICE_FIELDS.has(key));
		if (service.length > 0) {
			onError(
				new Error(
					`telegram: message ${message.message_id} is a service message (${service.join(", ")}) with no text, so soma answered nothing; its keys: ${keys.join(", ")}`,
				),
			);
			return;
		}
		onError(
			new Error(
				`telegram: message ${message.message_id} has no text, so soma took nothing from it; its keys: ${keys.join(", ")}`,
			),
		);
		const thread = message.is_topic_message === true ? message.message_thread_id : undefined;
		send(NO_TEXT, undefined, { replyTo: message.message_id, thread });
	};
	/**
	 * With `stt`, a voice message from the chat as the message it would be had its transcript been typed there, the chat
	 * first told what soma heard, as a reply to it, queued before the message is handled; none when the voice was not
	 * taken, which the chat is told there, and `message` as it is otherwise. Inside the update loop, so the order of
	 * messages holds; it throws only once `signal` aborts, leaving the update unconfirmed.
	 */
	const heard = async (message: Message | undefined): Promise<Message | undefined> => {
		const { stt } = options;
		if (stt === undefined || message?.chat.id !== chatId || message.text !== undefined || message.voice === undefined)
			return message;
		const tell = (text: string) =>
			send(text, undefined, {
				replyTo: message.message_id,
				thread: message.is_topic_message === true ? message.message_thread_id : undefined,
			});
		let text: string;
		try {
			text = await hear(
				message.voice,
				{
					stt,
					apiBase: options.apiBase,
					token: options.token,
					getFile: (file_id, bound) => call("getFile", { file_id }, bound),
					...(options.hearingMs !== undefined && { ms: options.hearingMs }),
				},
				signal,
			);
		} catch (error) {
			if (signal.aborted) throw error;
			onError(new Error(`telegram: voice message ${message.message_id} was not taken: ${messageOf(error)}`));
			tell(NOT_TAKEN);
			return undefined;
		}
		tell(text === "" ? NOTHING_HEARD : heardText(text));
		return text === "" ? undefined : { ...message, text };
	};
	/**
	 * A message from the chat with no text, when it carries a picture (`pictureOf`): true once it is handled. In the main
	 * chat the picture is fetched, fitted and submitted with its caption as an input, as the caption alone would be. It
	 * never reaches an agent: a reply to an item's message, checked first, and one in a job's topic are told so where they
	 * were written, with nothing fetched, but a caption in a job's topic starting with `/soma`, whose input about the job
	 * holds the picture. A picture not taken is told there and submits nothing. Inside the update loop, as `heard`.
	 */
	const pictured = async (message: Message): Promise<boolean> => {
		const picture = pictureOf(message);
		if (picture === undefined) return false;
		const tell = (text: string) =>
			send(text, undefined, {
				replyTo: message.message_id,
				thread: message.is_topic_message === true ? message.message_thread_id : undefined,
			});
		const caption = typeof message.caption === "string" ? message.caption : "";
		const repliedTo = message.reply_to_message?.message_id;
		if (repliedTo !== undefined && (await items?.find(repliedTo)) !== undefined) {
			tell(NOT_TO_ITEM);
			return true;
		}
		if ((await topicJob(message)) !== undefined && !SOMA_COMMAND.test(caption)) {
			tell(NOT_TO_AGENT);
			return true;
		}
		let seen: Picture;
		try {
			seen = await see(
				picture,
				{
					apiBase: options.apiBase,
					token: options.token,
					getFile: (file_id, bound) => call("getFile", { file_id }, bound),
					fit: (bytes, mimeType) => human.fitPicture(bytes, mimeType),
					...(options.seeingMs !== undefined && { ms: options.seeingMs }),
				},
				signal,
			);
		} catch (error) {
			if (signal.aborted) throw error;
			onError(new Error(`telegram: picture message ${message.message_id} was not taken: ${messageOf(error)}`));
			tell(NOT_SEEN);
			return true;
		}
		await input({ ...message, text: caption }, seen);
		return true;
	};

	// Telegram failed every poll of this bot for hours on 2026-11-19 and 2026-11-23 while soma ran, and a silent chat
	// looked like a broken soma. An outage starts at the first failed poll and alerts once every poll has failed for
	// `outageAlertMs`: a poll still open when that much time has passed decides, alerting when it fails, and a poll that
	// succeeds ends the outage as of when it was sent, since a long poll Telegram holds open answered all along.
	const timeZone = options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
	let outage: { since: number; due: boolean; alerted: boolean; cancel: () => void } | undefined;
	// When the poll in flight was sent.
	let polling: number | undefined;
	const raise = (current: NonNullable<typeof outage>) => {
		current.alerted = true;
		options.alert?.(outageAlertText(current.since, timeZone)).catch((error: unknown) => {
			if (!signal.aborted) onError(error);
		});
	};
	const pollFailed = () => {
		polling = undefined;
		if (options.alert === undefined || signal.aborted) return;
		if (outage !== undefined) {
			if (outage.due && !outage.alerted) raise(outage);
			return;
		}
		const current = { since: now(), due: false, alerted: false, cancel: () => {} };
		current.cancel = setTimer(() => {
			current.due = true;
			if (polling === undefined) raise(current);
		}, options.outageAlertMs ?? OUTAGE_ALERT_MS);
		outage = current;
	};
	const polled = (sent: number) => {
		polling = undefined;
		if (outage === undefined) return;
		outage.cancel();
		if (outage.alerted) send(outageEndText(outage.since, sent, timeZone));
		outage = undefined;
	};

	const board =
		options.board &&
		jobsBoard({
			...options.board,
			timeZone,
			now,
			post: async (markdown, thread) =>
				messageIdOf(
					await persistently("sendRichMessage", {
						chat_id: chatId,
						rich_message: { markdown },
						...inThread(topics ? thread : undefined),
					}),
				),
			// A board that already shows this, or that the human deleted, needs no edit.
			edit: (messageId, markdown) =>
				persistently("editMessageText", {
					chat_id: chatId,
					message_id: messageId,
					rich_message: { markdown },
				}).catch((error: unknown) => {
					if (!/message is not modified|message to edit not found/.test(messageOf(error))) throw error;
				}),
			onError: (error) => {
				if (!signal.aborted) onError(error);
			},
			...(topics &&
				jobTopics !== undefined && {
					links: topicLinks(async () => (await topicBot()).username, jobTopics),
				}),
		});
	if (board !== undefined)
		void patiently("setMyCommands", {
			commands: [
				{ command: "jobs", description: "看工作看板" },
				...(topics ? [{ command: "soma", description: "在工作的討論串裡問 soma" }] : []),
			],
			scope: { type: "chat", chat_id: chatId },
		}).catch((error: unknown) => {
			if (!signal.aborted) onError(error);
		});

	// With topics, the topic of a job that finished and was quiet for three days is deleted, under `forJob`, so no message
	// of the job looks up its topic meanwhile, and a message still on its way there keeps it.
	const swept =
		topics && jobTopics !== undefined && options.jobs !== undefined
			? sweepTopics({
					jobs: options.jobs,
					topics: {
						...jobTopics,
						forget: async (job, thread) => {
							await jobTopics.forget(job, thread);
							board?.refresh();
						},
					},
					now,
					setTimer,
					signal,
					alone: forJob,
					busy: async (job, thread) =>
						queued.holds(job, thread) ||
						(await (outbox?.pending() ?? Promise.resolve([]))).some(({ extra }) => {
							const { job: about, thread: to } = (extra ?? {}) as PartsExtra;
							return about?.key === job || to === thread;
						}),
					remove: (thread) =>
						patiently("deleteForumTopic", { chat_id: chatId, message_thread_id: thread }).then(
							() => "deleted" as const,
							(error: unknown) => {
								if (error instanceof Refused && TOPIC_GONE.test(error.message)) return "gone" as const;
								throw error;
							},
						),
					dropped: (job, thread) => {
						if (threads.get(job) === thread) threads.delete(job);
					},
					log: (line) => console.error(`[soma] telegram: ${line}`),
					onError,
				})
			: undefined;

	const timeout = options.pollTimeoutSeconds ?? 30;
	let offset: number | undefined;
	try {
		while (!signal.aborted) {
			try {
				const sent = now();
				polling = sent;
				const batch = BatchSchema.safeParse(
					await call(
						"getUpdates",
						{
							offset,
							timeout,
							allowed_updates: ["message", "callback_query", "stopped_message_generation"],
						},
						AbortSignal.any([signal, AbortSignal.timeout(timeout * 1000 + (options.pollGraceMs ?? POLL_GRACE_MS))]),
					).catch((error: unknown) => {
						pollFailed();
						throw error;
					}),
				);
				// An update without an id cannot be confirmed, so the batch is asked for again after the wait.
				if (!batch.success) {
					pollFailed();
					throw new Error(`getUpdates: the result has an unexpected shape: ${wrong(batch.error)}`);
				}
				// Before the batch, so the chat hears of the outage before the answers to what was sent during it.
				polled(sent);
				for (const each of batch.data) {
					const { update_id } = each;
					const update = UpdateSchema.safeParse(each);
					// Asked for again, it would fail again, and every update after it would wait for ever.
					if (!update.success) {
						onError(new Error(`getUpdates: update ${update_id} skipped, unexpected shape: ${wrong(update.error)}`));
						offset = update_id + 1;
						continue;
					}
					const { callback_query, stopped_message_generation: stopped } = update.data;
					const message = await heard(update.data.message);
					// What Telegram says of a message's topic, logged while topics are on: on 2026-12-21 a message the human typed in a
					// job's topic from the macOS client reached soma as a main-chat input, and only the raw fields can tell why.
					if (topics && message?.chat.id === chatId)
						console.error(
							`[soma] telegram: message ${message.message_id} thread ${message.message_thread_id ?? "none"}, is_topic_message ${message.is_topic_message ?? "unset"}, reply to ${message.reply_to_message?.message_id ?? "none"}`,
						);
					// Written or pressed in a topic, a `/soma` question included.
					const at = message?.chat.id === chatId ? message : callback_query?.message;
					if (topics && at?.chat.id === chatId && at.is_topic_message === true) await touched(at.message_thread_id);
					// A reply to a message carrying an item goes to the item's agent; any other text is an input, or in a job's
					// topic goes to the job's agent (`input`).
					const repliedTo = message?.text?.trim() ? message.reply_to_message?.message_id : undefined;
					const item =
						message?.chat.id === chatId && repliedTo !== undefined ? await items?.find(repliedTo) : undefined;
					if (board !== undefined && message?.chat.id === chatId && JOBS_COMMAND.test(message.text ?? ""))
						board.show(message.is_topic_message === true ? message.message_thread_id : undefined);
					else if (message?.text !== undefined && item !== undefined)
						await itemReply(
							message.message_id,
							message.text,
							item,
							message.is_topic_message === true ? message.message_thread_id : undefined,
						);
					else if (message?.text !== undefined && message.chat.id === chatId)
						await input({ ...message, text: message.text });
					else if (message?.chat.id === chatId && !(await pictured(message))) untexted(message);
					// A press delivered again after a restart is safe: once its answer went through, the fingerprint no longer matches.
					if (callback_query?.message?.chat.id === chatId) await answerPress(callback_query, callback_query.message);
					if (stopped?.chat.id === chatId) await stopPress(stopped.draft_id);
					// Confirmed by the next getUpdates, so only once the core has admitted the input.
					offset = update_id + 1;
				}
			} catch (error) {
				if (signal.aborted) break;
				onError(error);
				await sleep(options.retryMs ?? 5_000, undefined, { signal }).catch(() => {});
			}
		}
	} finally {
		outage?.cancel();
		unsubscribe();
		for (const round of drafts.values()) close(round);
		await Promise.all([sending, reacting, voicing, board?.close(), swept?.()]);
	}
}
