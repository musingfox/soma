import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import { BlockList, isIP } from "node:net";
import { dirname, join } from "node:path";
import type { Duplex } from "node:stream";
import { gzipSync } from "node:zlib";
import { type RawData, WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import type { AgentState } from "../../ports/agent.ts";
import {
	type Choices,
	deliveryTo,
	type HumanAnswerOutcome,
	type HumanPort,
	type OpenItems,
	type ReopenedOutcome,
	type ReplyOutcome,
	replyTarget,
	type SaidOutcome,
	type SomaEvent,
} from "../../ports/human.ts";
import { readableFailure } from "./failure.ts";
import { MAX_INPUT_CHARS, PRESS_UNKNOWN } from "./page/choices.js";

/** Serve mode: soma is behind `tailscale serve`, which terminates HTTPS and says who the caller is. */
export interface ServeConfig {
	/** The page's public origin, such as `https://nick-mac-mini.tail361ef.ts.net:8445`: the only Host and Origin accepted. */
	readonly origin: string;
	/** The one `Tailscale-User-Login` allowed, such as `musingfox@github`. */
	readonly login: string;
}

export interface WebConfig {
	/** An IP literal: the server listens on this one address, never on every interface. Loopback in serve mode. */
	readonly host: string;
	readonly port: number;
	/** Set, the server trusts the login header `tailscale serve` adds, so `host` must be 127.0.0.1. */
	readonly serve?: ServeConfig;
}

export interface WebOptions extends WebConfig {
	readonly human: HumanPort;
	readonly onError?: (error: unknown) => void;
	/** Milliseconds between pings; a page that has not answered the last one by the next is dropped. Default 30 s. */
	readonly heartbeatMs?: number;
}

export interface WebServer {
	/** The port it listens on, which a port of 0 leaves to the system. */
	readonly port: number;
	close(): Promise<void>;
}

const REQUEST_PREFIX = "web:";
/** The entry kind of this client's inputs, by which the core says what the page does with each push. */
export const ENTRY_KIND = "chat.web";
/** What the page shows of what the model writes, told to the model in the system prompt. */
export const ABILITIES = [
	"網頁（狐狸的對話泡泡）：markdown 會顯示成格式：標題、粗體、斜體、刪除線、行內程式碼與程式碼區塊、清單、引用、分隔線、表格（太寬時在泡泡裡橫向捲動），以及 http 或 https 的連結。",
	"原始 HTML 一律當文字顯示，所以 `<details>` 不會折疊；圖片只顯示描述文字，不載入。",
	"文字先逐字出現（最多 4 秒）再換成格式；泡泡依長度停留 6 到 45 秒（頁面在眼前時才計時），點一下或時間到就淡出，頁面上不留紀錄；只有還在等人回答的決定項目、agent「需要你」和外部 agent 的問題，網頁打開或重新連上時會再安靜地顯示一次，摘要和其他通知不會。附選項、還在等人按的泡泡不會自己淡出，選定後才開始計時，點泡泡（按鈕以外）仍會讓它淡出。沒有長度上限，但泡泡不大，長文要捲動。",
	"你用 `ask` 問的問題，選項會在泡泡裡顯示成按鈕，人按一個就是回答。",
	"人在網頁上決定項目、agent「需要你」或外部 agent 在問你的泡泡裡寫回覆時，soma 直接把那段話交給那個 agent，不經過你，你也看不到那段話；送給 job 的會記在 `jobs` 列出的 decisions 裡。",
].join("\n");
export const SOCKET_PATH = "/socket";
/** A larger message closes the connection: typed text is far smaller, and nothing else is buffered without bound. */
export const MAX_MESSAGE_BYTES = 1 << 20;
const HEARTBEAT_MS = 30_000;
/** The header `tailscale serve` sets from the tailnet's own identity, replacing any the client sent. */
export const LOGIN_HEADER = "tailscale-user-login";
export const SERVE_HOST = "127.0.0.1";

const wildcard = new BlockList();
wildcard.addAddress("0.0.0.0", "ipv4");
wildcard.addAddress("::", "ipv6");

/** Throws unless `host` is one IP address: a name may resolve to several, and a wildcard listens on every interface. */
export function checkHost(host: string): void {
	const family = isIP(host);
	if (family === 0) throw new Error(`web host must be an IP address, got "${host}"`);
	if (wildcard.check(host, family === 4 ? "ipv4" : "ipv6")) {
		throw new Error(`web host must not be a wildcard address, got "${host}"`);
	}
}

interface StaticFile {
	readonly type: string;
	readonly body: Buffer;
	readonly gzipped: Buffer;
	readonly etag: string;
}

const staticFile = (type: string, body: Buffer): StaticFile => ({
	type,
	body,
	gzipped: gzipSync(body),
	etag: `"${createHash("sha256").update(body).digest("base64url")}"`,
});
const JS = "text/javascript; charset=utf-8";
/** The page's own ES modules, each served at its name. */
export const PAGE_MODULES = ["page.js", "markdown.js", "choices.js", "scene.js", "fox.js", "room.js", "shapes.js"];
const page = (name: string) => readFileSync(new URL(`./page/${name}`, import.meta.url));
// The package's own published ES modules, served as they are; three.module.js imports ./three.core.js beside it.
const threeBuild = dirname(createRequire(import.meta.url).resolve("three"));
/** Where the page's import map finds three.js. */
export const THREE_PATH = "/vendor/three/";
// marked's ES build, one file with no import of its own; the page's markdown.js lexes with it and builds DOM nodes itself.
const markedBuild = dirname(createRequire(import.meta.url).resolve("marked"));
/** Where the page's import map finds marked. */
export const MARKED_PATH = "/vendor/marked/";

/** Every path the server answers, and nothing else: a URL is looked up whole, never joined onto a directory. */
const FILES = new Map<string, StaticFile>([
	["/", staticFile("text/html; charset=utf-8", page("index.html"))],
	["/house.css", staticFile("text/css; charset=utf-8", page("house.css"))],
	...PAGE_MODULES.map((name): [string, StaticFile] => [`/${name}`, staticFile(JS, page(name))]),
	...["three.module.js", "three.core.js"].map((name): [string, StaticFile] => [
		THREE_PATH + name,
		staticFile(JS, readFileSync(join(threeBuild, name))),
	]),
	[`${MARKED_PATH}marked.esm.js`, staticFile(JS, readFileSync(join(markedBuild, "marked.esm.js")))],
]);

// The page names each message with 128 random bits in hex; a resend keeps the id, so the core admits it once.
const MessageId = z.string().regex(/^[0-9a-f]{32}$/);
const InputSchema = z
	.object({ type: z.literal("input"), id: MessageId, text: z.string().min(1).max(MAX_INPUT_CHARS) })
	.strict();
// A press on an option of a question soma asked; the core knows the question and its labels.
const SaySchema = z
	.object({
		type: z.literal("say"),
		id: MessageId,
		question: z.string().min(1).max(64),
		option: z.string().min(1).max(8),
	})
	.strict();
// A press on an option of a blocked prompt the core offered, sent back as the core gave it. It carries no id: nothing is
// resent, as `respond` may have typed into the agent before an answer is lost.
const RespondSchema = z
	.object({
		type: z.literal("respond"),
		card: z.string().min(1).max(200),
		option: z.string().min(1).max(64),
		fingerprint: z.string().min(1).max(200),
	})
	.strict();
// The same for a foreign agent's prompt, which names the agent by the key the core gave in its choices.
const RespondForeignSchema = z
	.object({
		type: z.literal("respondForeign"),
		key: z.string().min(1).max(64),
		option: z.string().min(1).max(64),
		fingerprint: z.string().min(1).max(200),
	})
	.strict();
// A press on a report's offer to open a given-back session again, naming it as the core gave it: the core finds it by
// its turn, and the card is what the page keys its boxes by. It carries no id and is not resent: the core opens one
// window per offer, and a press it did not answer may be made again by hand.
const ReopenSchema = z
	.object({
		type: z.literal("reopen"),
		card: z.string().min(1).max(200),
		turn: z.string().regex(/^[0-9a-f]{12}$/),
	})
	.strict();
// The options of an item as the core gave them, in the order the page shows them: a reply's number or label names one.
const OptionsSchema = z
	.array(z.object({ id: z.string().min(1).max(64), label: z.string().min(1).max(1000) }).strict())
	.min(1)
	.max(32);
// Words the human wrote to an item the page shows, with the item as the core gave it: a job's or a foreign agent's
// blocked prompt, or a job's 需要你 question or a foreign agent's turn end that asks. Resent with its id until it has a final outcome; the core sends it once.
const ReplySchema = z
	.object({
		type: z.literal("reply"),
		id: MessageId,
		text: z.string().max(100_000).regex(/\S/),
		target: z.union([
			z
				.object({ card: z.string().min(1).max(200), fingerprint: z.string().min(1).max(200), options: OptionsSchema })
				.strict(),
			z
				.object({
					foreign: z.string().min(1).max(500),
					key: z.string().min(1).max(64),
					fingerprint: z.string().min(1).max(200),
					options: OptionsSchema,
				})
				.strict(),
			z.object({ question: z.string().min(1).max(64) }).strict(),
		]),
	})
	.strict();
const PageSchema = z.discriminatedUnion("type", [
	InputSchema,
	SaySchema,
	RespondSchema,
	RespondForeignSchema,
	ReplySchema,
	ReopenSchema,
]);

type RespondRefusal = Extract<HumanAnswerOutcome, { sent: false }>["refusal"];
// Telegram's texts, except that none offers another press: a refused press is never made again from this box.
const RESPOND_REFUSALS: Record<RespondRefusal, string> = {
	not_blocked: "agent 已經不在等回答",
	stale: "提示已經變了",
	unknown_option: "沒有這個選項",
	auth: "憑證要你親自處理",
	unreadable: "畫面讀不出選項，或游標停不到選項上",
	no_job: "派工清單裡沒有這張卡片",
	gone: "這個 agent 已經不在了",
};

const SAY_REFUSALS: Record<
	Exclude<Extract<SaidOutcome, { said: false }>["refusal"], "settled" | "unsure" | "unsent">,
	string
> = {
	no_question: "找不到這個問題",
	unknown_option: "沒有這個選項",
	not_waiting: "agent 已經不在等這個回答",
};

type Pressed = { readonly card: string } | { readonly key: string };

/** What the page shows of a reply to an item, worded as Telegram tells it, under the page's own prefixes. */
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
			return "沒有送出：這個項目已經不在等回答了";
		case "press_only":
			return "沒有送出：這個核准只能按按鈕決定";
		case "no_button":
			return `沒有送出：這個項目只有${outcome.buttons === 1 ? " 1 號按鈕" : ` 1 到 ${outcome.buttons} 號按鈕`}`;
		case "no_decline":
			return "沒有送出：這個提示沒有表示「不」的選項；要選哪個，按按鈕或寫按鈕的編號或文字，或到 agent 的畫面回答";
		case "auth":
			return `沒有送出：${RESPOND_REFUSALS.auth}`;
		case "unreadable":
			return `沒有送出：${RESPOND_REFUSALS.unreadable}，可以再送一次`;
		case "blocked":
			return `${declined ?? ""}agent 停在另一個提示上，沒有接收輸入，你的回覆沒有送出`;
		case "gone":
			return `${declined ?? ""}agent 已經不在了，你的回覆沒有送出`;
		case "unsent":
			return declined === undefined ? `沒有送出：${outcome.reason}` : `${declined}你的回覆沒有送出：${outcome.reason}`;
		case "unsure":
			return declined === undefined
				? PRESS_UNKNOWN
				: `${declined}不確定你的回覆有沒有送出：出錯了，請到 agent 的畫面確認`;
	}
}

/** What the page shows of a press on the offer to open a session again, worded as Telegram tells it. */
function reopenedText(outcome: ReopenedOutcome): string {
	if (outcome.opened) return `已在 rex 打開：視窗 ${outcome.window}`;
	if (outcome.refusal === "refused") return `沒有打開：${outcome.reason}`;
	if (outcome.refusal === "settled") return "已經從這份報告打開過了";
	if (outcome.refusal === "stale") return "這份報告已經過時，沒有打開";
	return "不確定有沒有打開：請到 rex 的 hangar 確認";
}

/** What a page is told of a reply this server cannot take: too long a text, or an item past the protocol's limits. */
export const REPLY_REFUSED = "沒有送出：這則回覆或這個項目超出網頁能送的範圍，請按按鈕或到 agent 的畫面回答";

/** The id of a reply message that failed its schema, when it names one the page keeps it under. */
function rejectedReply(parsed: unknown): string | undefined {
	if (typeof parsed !== "object" || parsed === null || !("type" in parsed) || parsed.type !== "reply") return undefined;
	const id = "id" in parsed ? MessageId.safeParse(parsed.id) : undefined;
	return id?.success ? id.data : undefined;
}

/** Whether nothing went and the item may still take a reply or a press. */
const again = (outcome: ReplyOutcome) =>
	outcome.sent === false &&
	(outcome.refusal === "no_button" ||
		outcome.refusal === "no_decline" ||
		outcome.refusal === "unreadable" ||
		outcome.refusal === "press_only" ||
		(outcome.refusal === "unsent" && outcome.declined === undefined));

/** The page's message of what became of its reply `id`. */
const repliedMessage = (id: string, outcome: ReplyOutcome): WebMessage => ({
	type: "replied",
	id,
	text: replyText(outcome),
	sent: outcome.sent !== false,
	...(outcome.sent === "pending" && { pending: true }),
	...(again(outcome) && { again: true }),
});

/** A notice as the page shows it; `loud` is false on a push the core meant for another interface. */
export type WebNotice = {
	readonly type: "notice";
	readonly kind: "question" | "report";
	readonly text: string;
	readonly loud: boolean;
	// The options of a question soma, a job's agent or a foreign agent's reply asked, or of a blocked prompt (with a
	// card, or a foreign agent's with a key), or a report's offer to open a given-back session again (with `reopen`),
	// offered as buttons.
	readonly choices?: Choices;
	// A job's 需要你 question, or a foreign agent's turn end that asks, that lists no options, which `choices`
	// leaves out: a reply here answers it.
	readonly reply?: { readonly question: string };
};

/** What the page receives. */
export type WebMessage =
	| { readonly type: "accepted"; readonly id: string }
	// `asked`: the round asked a question in reply here, which rang: the answer does not, and with no text shows nothing.
	| { readonly type: "answer"; readonly id: string; readonly text: string; readonly asked?: true }
	// `again`: the page's press was not sent and may be made again, so its options take presses once more.
	| {
			readonly type: "failure";
			readonly id?: string;
			readonly text: string;
			readonly loud: boolean;
			readonly again?: true;
	  }
	| WebNotice
	// To a page that just opened, after `items`: the notices of the items still waiting that the page would have shown
	// had it been open when they were pushed, quiet. A page shows each it does not show already; an old page ignores it.
	| { readonly type: "waiting"; readonly notices: readonly WebNotice[] }
	// A question's option was said, here or elsewhere; `id` names this page's press the core found already settled.
	| { readonly type: "said"; readonly question: string; readonly label: string; readonly id?: string }
	// A dispatched job's status changed, or is told to a page that just opened. `fingerprint` is the blocked prompt's,
	// when read.
	| { readonly type: "job"; readonly card: string; readonly state: AgentState["state"]; readonly fingerprint?: string }
	// The items still waiting, whenever they change, and first to a page that just opened: a box of an item not among
	// them is settled, a job's or a foreign agent's prompt by its card or key and fingerprint, a job's or a foreign
	// agent's question by its id.
	| ({ readonly type: "items" } & OpenItems)
	// What became of this page's press on a prompt's option: sent, or not, with the text its box shows. `refusal` is absent
	// when the outcome is unknown. The prompt is named as the press named it: a job's by `card`, a foreign agent's by `key`.
	| ({ readonly type: "responded"; readonly fingerprint: string; readonly sent: true } & Pressed)
	| ({
			readonly type: "responded";
			readonly fingerprint: string;
			readonly sent: false;
			readonly text: string;
			readonly refusal?: RespondRefusal;
	  } & Pressed)
	// What became of this page's reply to an item, or, for a final outcome after it waited, of any page's: `pending`, the
	// no went and the text waits for the agent, a final message following; `again`, nothing went and the item may take
	// another reply or press; `sent` false, the text did not reach the agent.
	| {
			readonly type: "replied";
			readonly id: string;
			readonly text: string;
			readonly sent: boolean;
			readonly pending?: true;
			readonly again?: true;
	  }
	// What became of this page's press on a report's offer to open a session again, with the text its box shows; `again`,
	// nothing was opened and the offer takes a press again.
	| {
			readonly type: "reopened";
			readonly card: string;
			readonly turn: string;
			readonly opened: boolean;
			readonly text: string;
			readonly again?: true;
	  }
	| { readonly type: "run"; readonly state: "working" | "idle" }
	| { readonly type: "error"; readonly text: string };

/**
 * The web client: one page and a WebSocket on one address. Each message the page sends is an input, typed or the press
 * of an option of a question soma asked, or the press of a blocked prompt's option, which goes to `HumanPort.respond` (`respondForeign` for a foreign agent's)
 * and is answered to that page alone, or a reply to an item, which goes to `HumanPort.reply` and is answered so too, or
 * the press of a report's offer to open a given-back session again, which goes to `HumanPort.reopen`, answered so too;
 * answers and failures of the page's inputs, failures of rounds the core started, notices, the options said, job
 * statuses, the items still waiting and the final outcomes of the pages' replies that waited go to every page open
 * then; a page that opens is also sent, quiet, the notices of the items still waiting it would have been shown. A push
 * the core meant for another interface is shown without ringing, as the terminal does. The `web:` prefix, not a set of ids sent from here, marks this
 * client's rounds, so a round the core finishes after a restart still reaches the page.
 * A page that stops answering pings is dropped and unsubscribed; closing the server drops every page at once, so a page
 * left open cannot hold shutdown. Resolves once listening.
 */
export async function startWeb(options: WebOptions): Promise<WebServer> {
	const { human, host, serve } = options;
	checkHost(host);
	// The login header is trusted only because `tailscale serve` strips the client's and sets its own, which holds when
	// serve is the one connecting: serve mode listens on loopback and nowhere else.
	if (serve !== undefined && host !== SERVE_HOST) {
		throw new Error(`web serve mode must listen on ${SERVE_HOST}, got "${host}"`);
	}
	const serveAuthority = serve === undefined ? undefined : new URL(serve.origin).host;
	/** In serve mode, whether the Host is the origin's and the login is the configured one; always true otherwise. */
	const permitted = (request: IncomingMessage) =>
		serve === undefined || (request.headers[LOGIN_HEADER] === serve.login && request.headers.host === serveAuthority);
	const onError = options.onError ?? ((error) => console.error("[soma] web:", error));
	const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
	// Binary frames are refused and extensions are not offered, so a page sends plain text frames only.
	const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
	/** Whether each page answered the last ping. */
	const alive = new WeakMap<WebSocket, boolean>();
	const sendTo = (socket: WebSocket, message: WebMessage) => {
		if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
	};

	/** What one page is sent of an event, if anything. A push the core leaves to the history here is not sent. */
	const toMessage = (event: SomaEvent): WebMessage | undefined => {
		const mine = "requestId" in event && event.requestId.startsWith(REQUEST_PREFIX);
		const id = mine ? event.requestId.slice(REQUEST_PREFIX.length) : "";
		if (event.type === "run") return { type: "run", state: event.state };
		if (event.type === "notice") {
			if (event.kind === "forwarded") return undefined;
			const delivery = deliveryTo(event, ENTRY_KIND);
			// A job's or a foreign agent's question that lists no options has nothing to press here, only words to reply with.
			const unlisted = event.choices?.options.length === 0;
			const choices = unlisted ? undefined : event.choices;
			const target = unlisted ? replyTarget(event.choices) : undefined;
			return delivery === "log"
				? undefined
				: {
						type: "notice",
						kind: event.kind,
						text: event.content,
						loud: delivery === "ring",
						...(choices !== undefined && { choices }),
						...(target !== undefined && "question" in target && { reply: { question: target.question } }),
					};
		}
		if (event.type === "said") return { type: "said", question: event.question, label: event.label };
		if (event.type === "items") return { type: "items", ...event.open };
		if (event.type === "waiting") {
			const notices = event.notices.flatMap((notice) => {
				const shown = toMessage(notice);
				return shown?.type === "notice" ? [{ ...shown, loud: false }] : [];
			});
			return notices.length > 0 ? { type: "waiting", notices } : undefined;
		}
		// The final outcome of a page's reply whose text waited, to every page: the one that sent it may be gone.
		if (event.type === "replied") return mine ? repliedMessage(id, event.outcome) : undefined;
		if (event.type === "job") {
			const { card, status } = event;
			const fingerprint = status.state === "blocked" ? status.fingerprint : undefined;
			return { type: "job", card, state: status.state, ...(fingerprint !== undefined && { fingerprint }) };
		}
		if (event.type === "answer") {
			if (mine) return { type: "answer", id, text: event.content, ...(event.asked && { asked: true }) };
			const delivery = deliveryTo(event, ENTRY_KIND);
			if (event.class !== undefined && delivery !== "log")
				return { type: "notice", kind: "report", text: event.content, loud: delivery === "ring" };
		} else if (event.type === "stopped") {
			// Stopped by the human: the page shows nothing, and `run` going idle ends the work it shows.
			return undefined;
		} else if (event.type === "failure") {
			if (mine) return { type: "failure", id, text: readableFailure(event.reason), loud: true };
			const delivery = deliveryTo(event, ENTRY_KIND);
			if (event.class !== undefined && delivery !== "log")
				return {
					type: "failure",
					text: `${event.requestId} 那一輪：${readableFailure(event.reason)}`,
					loud: delivery === "ring",
				};
		}
		return undefined;
	};

	// The core's answer to the press, or, when the call throws, an outcome unknown: the keys may have gone already.
	const respond = async (
		socket: WebSocket,
		message: z.infer<typeof RespondSchema> | z.infer<typeof RespondForeignSchema>,
	) => {
		const { option, fingerprint } = message;
		const pressed: Pressed = message.type === "respond" ? { card: message.card } : { key: message.key };
		const reply = { type: "responded", fingerprint, ...pressed } as const;
		try {
			const outcome =
				message.type === "respond"
					? await human.respond(message.card, { option, fingerprint })
					: await human.respondForeign(message.key, { option, fingerprint });
			if (outcome.sent) return sendTo(socket, { ...reply, sent: true });
			const text = `沒有送出：${RESPOND_REFUSALS[outcome.refusal]}`;
			sendTo(socket, { ...reply, sent: false, text, refusal: outcome.refusal });
		} catch (error) {
			onError(error);
			sendTo(socket, { ...reply, sent: false, text: PRESS_UNKNOWN });
		}
	};

	/**
	 * A reply to an item, sent by the core to the item's agent with no round, under the page's id, so a resend after a
	 * reconnect gets the first outcome, or `pending`, and sends nothing twice. Answered to the replying page alone; a
	 * text that waited is told to every page by the core's `replied` event.
	 */
	const reply = async (socket: WebSocket, { id, text, target }: z.infer<typeof ReplySchema>) => {
		let outcome: ReplyOutcome;
		try {
			outcome = await human.reply(target, text, { entry: { kind: ENTRY_KIND }, requestId: REQUEST_PREFIX + id });
		} catch (error) {
			onError(error);
			outcome = { sent: false, refusal: "unsure" };
		}
		sendTo(socket, repliedMessage(id, outcome));
	};

	/** A press on a report's offer to open a session again, answered to the pressing page alone, as a respond is. */
	const reopen = async (socket: WebSocket, { card, turn }: z.infer<typeof ReopenSchema>) => {
		const reply = { type: "reopened", card, turn } as const;
		try {
			const outcome = await human.reopen(turn, { entry: { kind: ENTRY_KIND } });
			const again = !outcome.opened && outcome.refusal === "refused";
			sendTo(socket, { ...reply, opened: outcome.opened, text: reopenedText(outcome), ...(again && { again }) });
		} catch (error) {
			// Once taken, an offer opens nothing more, so a press again is safe.
			onError(error);
			sendTo(socket, { ...reply, opened: false, text: "沒有打開：出錯了，可以再按一次", again: true });
		}
	};

	const receive = async (socket: WebSocket, text: string) => {
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			return sendTo(socket, { type: "error", text: "not JSON" });
		}
		const message = PageSchema.safeParse(parsed);
		if (!message.success) {
			// A reply the page would resend on every reconnect is settled under its id, so the page stops resending it.
			const rejected = rejectedReply(parsed);
			if (rejected !== undefined)
				return sendTo(socket, { type: "replied", id: rejected, text: REPLY_REFUSED, sent: false });
			return sendTo(socket, { type: "error", text: "not an input" });
		}
		if (message.data.type === "respond" || message.data.type === "respondForeign") return respond(socket, message.data);
		if (message.data.type === "reply") return reply(socket, message.data);
		if (message.data.type === "reopen") return reopen(socket, message.data);
		const { id } = message.data;
		const requestId = REQUEST_PREFIX + id;
		try {
			if (message.data.type === "input") {
				await human.submit({ content: message.data.text, entry: { kind: ENTRY_KIND }, requestId });
				return sendTo(socket, { type: "accepted", id });
			}
			const { question, option } = message.data;
			const outcome = await human.say(question, option, { entry: { kind: ENTRY_KIND }, requestId });
			// One that went to a job's or a foreign agent starts no round, so the page waits for no answer.
			if (outcome.said && outcome.job === undefined && outcome.foreignAgent === undefined)
				return sendTo(socket, { type: "accepted", id });
			if (outcome.said || outcome.refusal === "settled")
				return sendTo(socket, { type: "said", question, label: outcome.label, id });
			if (outcome.refusal === "unsent") {
				const text = `沒有送出：${outcome.reason.trim() || "出錯了"}，可以再按一次`;
				return sendTo(socket, { type: "failure", id, text, loud: true, again: true });
			}
			const text =
				outcome.refusal === "unsure"
					? "不確定有沒有送出：出錯了，請到 agent 的畫面確認"
					: `沒有送出：${SAY_REFUSALS[outcome.refusal]}`;
			sendTo(socket, { type: "failure", id, text, loud: true });
		} catch (error) {
			onError(error);
			sendTo(socket, { type: "failure", id, text: `沒有送出：${(error as Error).message}`, loud: true });
		}
	};

	const server = createServer((request, response) => {
		const file = FILES.get(request.url ?? "");
		if (!permitted(request)) {
			response.writeHead(403, { "content-type": "text/plain; charset=utf-8" }).end("forbidden\n");
		} else if (request.method !== "GET" && request.method !== "HEAD") {
			response.writeHead(405, { allow: "GET, HEAD" }).end();
		} else if (file === undefined) {
			response.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("not found\n");
		} else {
			// Revalidated on every load, so a release's new page is never mixed with an old one, while an unchanged
			// three.js, two megabytes unzipped, is not sent to the phone again.
			const headers = {
				"cache-control": "no-cache",
				etag: file.etag,
				vary: "accept-encoding",
				"x-content-type-options": "nosniff",
			};
			if (request.headers["if-none-match"] === file.etag) {
				response.writeHead(304, headers).end();
				return;
			}
			const gzip = /\bgzip\b/.test(request.headers["accept-encoding"] ?? "");
			const body = gzip ? file.gzipped : file.body;
			response.writeHead(200, {
				...headers,
				"content-type": file.type,
				"content-length": body.length,
				...(gzip && { "content-encoding": "gzip" }),
			});
			response.end(request.method === "HEAD" ? undefined : body);
		}
	});

	let authority = "";
	// A browser opens a WebSocket to any address a page names, whatever site the page came from: only the page served
	// here, under the address configured, may open one. A client without an Origin is not a browser page.
	const allowed = (request: IncomingMessage) =>
		request.url === SOCKET_PATH &&
		permitted(request) &&
		request.headers.host === (serveAuthority ?? authority) &&
		(request.headers.origin === undefined || request.headers.origin === (serve?.origin ?? `http://${authority}`));
	let closing = false;
	server.on("upgrade", (request: IncomingMessage, raw: Duplex, head: Buffer) => {
		if (closing) {
			raw.destroy();
		} else if (!allowed(request)) {
			raw.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
		} else {
			// A request that is not a WebSocket version 13 one gets a 400 from handleUpgrade.
			sockets.handleUpgrade(request, raw, head, (socket) => {
				alive.set(socket, true);
				socket.on("pong", () => alive.set(socket, true));
				// The close event follows an error and does the cleanup; a failed page needs no log line.
				socket.on("error", () => {});
				socket.on("message", (data: RawData, isBinary: boolean) => {
					if (isBinary) return socket.close(1003);
					void receive(socket, (data as Buffer).toString("utf8"));
				});
				// Each open page is a subscriber of its own, so it gets soma's run state at once, and the notices the core
				// held for its first subscriber go to an interface that was there at startup, not to a page that may never open.
				const unsubscribe = human.subscribe((event) => {
					const message = toMessage(event);
					if (message !== undefined) sendTo(socket, message);
				});
				socket.once("close", unsubscribe);
			});
		}
	});

	// A peer that vanished without a close (the phone left the network) keeps its TCP connection for hours: ping every
	// page, and drop the one that has not answered the last ping.
	const heartbeat = setInterval(() => {
		for (const socket of sockets.clients) {
			if (alive.get(socket) === false) {
				socket.terminate();
			} else {
				alive.set(socket, false);
				socket.ping();
			}
		}
	}, heartbeatMs);

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen({ host, port: options.port, exclusive: true }, () => {
			server.off("error", reject);
			resolve();
		});
	});
	server.on("error", onError);
	const address = server.address();
	const port = typeof address === "object" && address !== null ? address.port : options.port;
	authority = isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`;

	let closed: Promise<void> | undefined;
	return {
		port,
		// close() would wait for each page to answer its close frame, and a page that is gone never does.
		close: () => {
			closed ??= new Promise<void>((resolve) => {
				closing = true;
				clearInterval(heartbeat);
				for (const socket of sockets.clients) socket.terminate();
				sockets.close();
				server.close(() => resolve());
				server.closeAllConnections();
			});
			return closed;
		},
	};
}
