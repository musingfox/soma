import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface InlineKeyboard {
	readonly inline_keyboard: readonly (readonly { readonly text: string; readonly callback_data?: string }[])[];
}

export interface MessageUpdate {
	readonly update_id: number;
	readonly message: {
		readonly message_id: number;
		readonly chat: { readonly id: number };
		readonly text: string;
		/** The message it replies to, by id only: the real API sends the whole Message. */
		readonly reply_to_message?: { readonly message_id: number; readonly chat: { readonly id: number } };
	};
}

export interface CallbackUpdate {
	readonly update_id: number;
	readonly callback_query: {
		readonly id: string;
		readonly data: string;
		readonly message: {
			readonly message_id: number;
			readonly chat: { readonly id: number };
			readonly reply_markup?: InlineKeyboard;
		};
	};
}

/** A press on a draft's stop button: https://core.telegram.org/bots/api#messagegenerationstopped */
export interface StopUpdate {
	readonly update_id: number;
	readonly stopped_message_generation: {
		readonly chat: { readonly id: number; readonly type: string };
		/** A string of digits, as the real API sends it, though the reference says Integer. */
		readonly draft_id: string;
	};
}

export type FakeUpdate = MessageUpdate | CallbackUpdate | StopUpdate;

/** An update as it is, whatever its fields hold. */
export interface RawUpdate {
	readonly update_id: number;
	readonly [field: string]: unknown;
}

export interface SentMessage {
	readonly chat_id: number;
	readonly text: string;
	readonly reply_markup?: InlineKeyboard;
	/** Present only when the message was sent with a parse mode. */
	readonly parse_mode?: string;
	/** Present only when the message was sent without a sound. */
	readonly disable_notification?: true;
	/** Present only when the message was sent by sendRichMessage; `text` is then its `rich_message.markdown`. */
	readonly rich?: true;
	/** Present only when the message was sent as a reply: the `message_id` of its `reply_parameters`. */
	readonly reply_to?: number;
}

/** A voice message the fake accepted: https://core.telegram.org/bots/api#sendvoice */
export interface SentVoice {
	readonly chat_id: number;
	/** The size of the uploaded file. */
	readonly bytes: number;
	/** The content type the file part was uploaded with. */
	readonly contentType: string;
}

/** A multipart/form-data body as its text fields and its file parts, each file with its content type and bytes. */
function parseMultipart(body: Buffer, boundary: string) {
	const fields: Record<string, string> = {};
	const files: Record<string, { contentType: string; data: Buffer }> = {};
	const delimiter = Buffer.from(`--${boundary}`);
	let from = body.indexOf(delimiter);
	while (from !== -1) {
		const start = from + delimiter.length;
		const next = body.indexOf(delimiter, start);
		if (next === -1) break;
		// Each part is `\r\n headers \r\n\r\n data \r\n` between two delimiters.
		const part = body.subarray(start + 2, next - 2);
		const split = part.indexOf("\r\n\r\n");
		const headers = part.subarray(0, split).toString("utf8");
		const data = part.subarray(split + 4);
		const name = /name="([^"]*)"/.exec(headers)?.[1];
		if (name !== undefined) {
			if (/filename="/.test(headers))
				files[name] = { contentType: /content-type:\s*([^\r\n]+)/i.exec(headers)?.[1] ?? "", data };
			else fields[name] = data.toString("utf8");
		}
		from = next;
	}
	return { fields, files };
}

// A rich message takes up to 32768 UTF-8 characters: https://core.telegram.org/bots/api#rich-message-formatting-options
const RICH_LIMIT = 32768;

// The tags parse_mode HTML takes: https://core.telegram.org/bots/api#html-style
const HTML_TAGS = new Set([
	"b",
	"strong",
	"i",
	"em",
	"u",
	"ins",
	"s",
	"strike",
	"del",
	"a",
	"code",
	"pre",
	"blockquote",
	"tg-spoiler",
	"span",
	"tg-emoji",
]);
const HTML_ENTITIES = /^&(?:lt|gt|amp|quot|#\d+|#x[\da-f]+);/i;

/** What Telegram would refuse in HTML text: a stray `<` or `&`, an unknown tag, or tags that do not nest. */
function htmlProblem(html: string): string | undefined {
	const open: string[] = [];
	for (let at = 0; at < html.length; ) {
		const char = html[at];
		if (char === "&") {
			const entity = HTML_ENTITIES.exec(html.slice(at, at + 12));
			if (entity === null) return `unescaped & at byte offset ${at}`;
			at += entity[0].length;
		} else if (char === "<") {
			const tag = /^<(\/?)([a-z-]+)(?:\s+[a-z-]+="[^"<>]*")*>/.exec(html.slice(at));
			if (tag === null) return `unsupported start tag at byte offset ${at}`;
			const [whole, closing, name = ""] = tag;
			if (!HTML_TAGS.has(name)) return `unsupported start tag "${name}" at byte offset ${at}`;
			if (closing === "") open.push(name);
			else if (open.pop() !== name) return `unmatched end tag at byte offset ${at}`;
			at += whole.length;
		} else at += 1;
	}
	return open.length > 0 ? `can't find end tag corresponding to start tag "${open.at(-1)}"` : undefined;
}

/** The text Telegram shows for valid HTML: tags dropped, entities decoded. */
function htmlToText(html: string): string {
	return html
		.replace(/<[^>]*>/g, "")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&amp;/g, "&");
}

// A draft's stop button and whether a press keeps the draft: https://core.telegram.org/bots/api#sendmessagedraft
const stopping = (params: Record<string, unknown>) => ({
	...(params.can_stop === true && { can_stop: true as const }),
	...(params.keep_on_stop === true && { keep_on_stop: true as const }),
});

/** The message a send replies to: https://core.telegram.org/bots/api#replyparameters */
const replyOf = (params: Record<string, unknown>) => {
	const messageId = (params.reply_parameters as { message_id?: unknown } | undefined)?.message_id;
	return typeof messageId === "number" ? { reply_to: messageId } : {};
};

const badButtonData = (markup: InlineKeyboard | undefined) =>
	markup?.inline_keyboard.flat().some((button) => {
		const bytes = Buffer.byteLength(button.callback_data ?? "");
		return bytes < 1 || bytes > 64;
	});

/**
 * A local stand-in for the Telegram Bot API (getUpdates long polling, sendMessage and sendRichMessage with inline buttons, and the
 * answerCallbackQuery and editMessageReplyMarkup calls a button press leads to, setMessageReaction, sendMessageDraft and sendRichMessageDraft,
 * and sendVoice, which takes multipart/form-data) for one bot token, so the
 * client runs over real HTTP without a bot. A message from the human may reply to one sent (`deliver`'s `replyTo`), and a
 * message sent as a reply records its `reply_parameters` (`reply_to`). A draft's stop button is pressed with `stopGeneration`; getUpdates delivers
 * only the update types its `allowed_updates` names. An update stays queued until a getUpdates offset above its id
 * confirms it, as Telegram does; `redeliver` puts one back, as Telegram does when a confirmation was lost. A network
 * failure is a call cut before it is handled (`dropping`) or after (`cutting`), or the whole API `unreachable`.
 */
export class FakeBotApi {
	readonly sent: SentMessage[] = [];
	/** The message id it answered each accepted sendMessage and sendRichMessage with, beside its text, in the same order as `sent`. */
	readonly receipts: { readonly message_id: number; readonly text: string }[] = [];
	/** The method of every call but getUpdates, refused ones included, in the order they came. */
	readonly methods: string[] = [];
	/** answerCallbackQuery and editMessageReplyMarkup, in the order they came. */
	readonly calls: { readonly method: string; readonly params: Record<string, unknown> }[] = [];
	/** Each setMessageReaction as the message and its one emoji, in the order they came. */
	readonly reactions: { readonly message_id: number; readonly emoji: string }[] = [];
	/**
	 * Each sendMessageDraft and sendRichMessageDraft it accepted, in the order they came; `text` as sent, absent when it
	 * was left out, and for a rich draft its `rich_message.markdown`, marked `rich`. `can_stop` and `keep_on_stop` are
	 * present only when sent as true.
	 */
	readonly drafts: {
		readonly chat_id: number;
		readonly draft_id: number;
		readonly text?: string;
		readonly rich?: true;
		readonly can_stop?: true;
		readonly keep_on_stop?: true;
	}[] = [];
	/** Each sendVoice it accepted, in the order they came. */
	readonly voices: SentVoice[] = [];
	/** Refuse every message that asks for a parse mode, as Telegram does for entities it cannot place. */
	refuseEntities = false;
	/** Methods answered with a 400, as Telegram answers a callback query that is too old. */
	readonly failing = new Set<string>();
	/** Methods whose next calls, this many of them, are answered with a 400, as Telegram refuses a text it cannot parse. */
	readonly refusing = new Map<string, number>();
	/** Methods whose connection is cut without an answer, as a network failure looks to the client. */
	readonly dropping = new Set<string>();
	/**
	 * Methods whose next calls, this many of them, are handled and then cut without an answer, as a connection reset after
	 * Telegram took a message looks to the client: the message is sent all the same.
	 */
	readonly cutting = new Map<string, number>();
	/**
	 * Methods whose next calls are answered with a 429 and these `retry_after`s in seconds, one each, as flood control
	 * answers: https://core.telegram.org/bots/api#responseparameters
	 */
	readonly flooding = new Map<string, number[]>();
	/**
	 * Methods whose next calls are answered with a 200 and these bodies, one each, a string as it is and anything else
	 * as JSON, as a Bot API whose answer the client does not expect would.
	 */
	readonly answering = new Map<string, unknown[]>();
	/** The update ids each getUpdates answered with, in the order they came. */
	readonly batches: (readonly number[])[] = [];
	/** Methods whose calls wait unanswered until `release`, as a slow network looks to the client. */
	readonly stalling = new Set<string>();
	/** Each held call whose client closed the connection before `release`, by method; it is never handled. */
	readonly aborted: string[] = [];
	#held: (() => void)[] = [];
	readonly #markups = new Map<number, InlineKeyboard>();
	readonly #token: string;
	#queue: (FakeUpdate | RawUpdate)[] = [];
	/** The update types the last getUpdates that named them asked for; none named means every type. */
	#allowed: readonly string[] = [];
	#nextUpdate = 1;
	#nextMessage = 1;
	#wake = new Set<() => void>();
	#server: Server | undefined;
	#port: number | undefined;

	constructor(token: string) {
		this.#token = token;
	}

	/** Listen on a free local port; resolves to the base URL for `TELEGRAM_API_BASE`. */
	async listen(): Promise<string> {
		const server = createServer(async (request, response) => {
			const chunks: Buffer[] = [];
			for await (const chunk of request) chunks.push(chunk as Buffer);
			const raw = Buffer.concat(chunks);
			let cut = false;
			const reply = (status: number, value: object) => {
				if (cut) return void response.destroy();
				response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
			};
			const [, token, method] = /^\/bot([^/]+)\/(\w+)$/.exec(request.url ?? "") ?? [];
			if (token !== this.#token) return reply(401, { ok: false, error_code: 401, description: "Unauthorized" });
			const boundary = /^multipart\/form-data;\s*boundary=(?:"([^"]+)"|([^;]+))/i.exec(
				request.headers["content-type"] ?? "",
			);
			const form = boundary === null ? undefined : parseMultipart(raw, boundary[1] ?? boundary[2] ?? "");
			const params = (form === undefined ? JSON.parse(raw.toString("utf8") || "{}") : form.fields) as Record<
				string,
				unknown
			>;
			if (method !== undefined && method !== "getUpdates") this.methods.push(method);
			if (method !== undefined && this.dropping.has(method)) return void response.destroy();
			const cuts = method === undefined ? undefined : this.cutting.get(method);
			if (method !== undefined && cuts !== undefined) {
				if (cuts <= 1) this.cutting.delete(method);
				else this.cutting.set(method, cuts - 1);
				cut = true;
			}
			if (method !== undefined && this.stalling.has(method)) {
				const closed = await new Promise<boolean>((resolve) => {
					this.#held.push(() => resolve(false));
					response.on("close", () => resolve(true));
				});
				if (closed) return void this.aborted.push(method);
			}
			const answers = method === undefined ? undefined : this.answering.get(method);
			if (answers !== undefined && answers.length > 0) {
				const answer = answers.shift();
				return void response
					.writeHead(200, { "content-type": "application/json" })
					.end(typeof answer === "string" ? answer : JSON.stringify(answer));
			}
			const retryAfter = method === undefined ? undefined : this.flooding.get(method)?.shift();
			if (method !== undefined && retryAfter !== undefined) {
				return reply(429, {
					ok: false,
					error_code: 429,
					description: `Too Many Requests: retry after ${retryAfter}`,
					parameters: { retry_after: retryAfter },
				});
			}
			const refusals = method === undefined ? undefined : this.refusing.get(method);
			if (method !== undefined && refusals !== undefined) {
				if (refusals <= 1) this.refusing.delete(method);
				else this.refusing.set(method, refusals - 1);
				return reply(400, { ok: false, error_code: 400, description: "Bad Request: can't parse rich message" });
			}
			if (method !== undefined && this.failing.has(method))
				return reply(400, { ok: false, error_code: 400, description: "Bad Request: query is too old" });
			if (method === "getUpdates") return reply(200, { ok: true, result: await this.#updates(params) });
			if (method === "sendMessage") {
				const markup = params.reply_markup as InlineKeyboard | undefined;
				const message = { chat_id: params.chat_id as number, text: params.text as string };
				const parseMode = params.parse_mode as string | undefined;
				if (typeof message.text !== "string")
					return reply(400, { ok: false, error_code: 400, description: "Bad Request: message text is invalid" });
				if (parseMode !== undefined) {
					const problem = this.refuseEntities ? "refused by the fake" : htmlProblem(message.text);
					if (problem !== undefined)
						return reply(400, {
							ok: false,
							error_code: 400,
							description: `Bad Request: can't parse entities: ${problem}`,
						});
				}
				// The limit counts the text after its entities are parsed.
				const shown = parseMode === undefined ? message.text : htmlToText(message.text);
				if (shown.length < 1 || shown.length > 4096)
					return reply(400, { ok: false, error_code: 400, description: "Bad Request: message text is invalid" });
				if (badButtonData(markup))
					return reply(400, { ok: false, error_code: 400, description: "Bad Request: BUTTON_DATA_INVALID" });
				const silent = params.disable_notification === true ? { disable_notification: true as const } : {};
				const mode = parseMode === undefined ? {} : { parse_mode: parseMode };
				const replyTo = replyOf(params);
				this.sent.push(
					markup === undefined
						? { ...message, ...mode, ...silent, ...replyTo }
						: { ...message, reply_markup: markup, ...mode, ...silent, ...replyTo },
				);
				const messageId = this.#nextMessage++;
				this.receipts.push({ message_id: messageId, text: message.text });
				if (markup !== undefined) this.#markups.set(messageId, markup);
				return reply(200, { ok: true, result: { message_id: messageId, chat: { id: message.chat_id } } });
			}
			// Only the markdown form of InputRichMessage, which takes exactly one of html, markdown or blocks:
			// https://core.telegram.org/bots/api#inputrichmessage. Empty markdown is refused as sendMessage refuses empty
			// text; the docs give no minimum.
			if (method === "sendRichMessage") {
				const markup = params.reply_markup as InlineKeyboard | undefined;
				const rich = (params.rich_message ?? {}) as Record<string, unknown>;
				const forms = ["html", "markdown", "blocks"].filter((field) => field in rich);
				const markdown = rich.markdown;
				if (forms.length !== 1 || typeof markdown !== "string" || markdown === "" || [...markdown].length > RICH_LIMIT)
					return reply(400, { ok: false, error_code: 400, description: "Bad Request: rich message is invalid" });
				if (badButtonData(markup))
					return reply(400, { ok: false, error_code: 400, description: "Bad Request: BUTTON_DATA_INVALID" });
				const silent = params.disable_notification === true ? { disable_notification: true as const } : {};
				const message = { chat_id: params.chat_id as number, text: markdown, rich: true as const };
				const replyTo = replyOf(params);
				this.sent.push(
					markup === undefined
						? { ...message, ...silent, ...replyTo }
						: { ...message, reply_markup: markup, ...silent, ...replyTo },
				);
				const messageId = this.#nextMessage++;
				this.receipts.push({ message_id: messageId, text: message.text });
				if (markup !== undefined) this.#markups.set(messageId, markup);
				return reply(200, { ok: true, result: { message_id: messageId, chat: { id: message.chat_id } } });
			}
			// chat_id and a voice file, as multipart/form-data. The docs ask for OGG encoded with OPUS; the content type is
			// recorded, not judged.
			if (method === "sendVoice") {
				const chatId = Number(params.chat_id);
				const voice = form?.files.voice;
				if (!Number.isInteger(chatId) || voice === undefined || voice.data.length === 0)
					return reply(400, { ok: false, error_code: 400, description: "Bad Request: wrong file or chat_id" });
				this.voices.push({ chat_id: chatId, bytes: voice.data.length, contentType: voice.contentType });
				return reply(200, { ok: true, result: { message_id: this.#nextMessage++, chat: { id: chatId } } });
			}
			if (method === "answerCallbackQuery" || method === "editMessageReplyMarkup") {
				this.calls.push({ method, params });
				if (method === "editMessageReplyMarkup")
					this.#markups.set(params.message_id as number, params.reply_markup as InlineKeyboard);
				return reply(200, { ok: true, result: true });
			}
			if (method === "setMessageReaction") {
				const [reaction] = params.reaction as { emoji: string }[];
				this.reactions.push({ message_id: params.message_id as number, emoji: reaction?.emoji ?? "" });
				return reply(200, { ok: true, result: true });
			}
			// draft_id must be non-zero and text 0-4096 characters: https://core.telegram.org/bots/api#sendmessagedraft
			if (method === "sendMessageDraft") {
				const { chat_id, draft_id, text } = params;
				if (!Number.isInteger(draft_id) || draft_id === 0)
					return reply(400, { ok: false, error_code: 400, description: "Bad Request: invalid draft_id" });
				if (text !== undefined && (typeof text !== "string" || text.length > 4096))
					return reply(400, { ok: false, error_code: 400, description: "Bad Request: message text is invalid" });
				this.drafts.push({
					chat_id: chat_id as number,
					draft_id: draft_id as number,
					text: text as string | undefined,
					...stopping(params),
				});
				return reply(200, { ok: true, result: true });
			}
			// The rich form of a draft takes draft_id as sendMessageDraft and rich_message as sendRichMessage:
			// https://core.telegram.org/bots/api#sendrichmessagedraft. Only the markdown form, as for sendRichMessage, with
			// its limit of 32768 characters. The docs state no other limit for a draft and no minimum; empty markdown is
			// refused as sendRichMessage refuses it, the stricter reading, so a client that sends one finds out.
			if (method === "sendRichMessageDraft") {
				const { chat_id, draft_id } = params;
				if (!Number.isInteger(draft_id) || draft_id === 0)
					return reply(400, { ok: false, error_code: 400, description: "Bad Request: invalid draft_id" });
				const rich = (params.rich_message ?? {}) as Record<string, unknown>;
				const forms = ["html", "markdown", "blocks"].filter((field) => field in rich);
				const markdown = rich.markdown;
				if (forms.length !== 1 || typeof markdown !== "string" || markdown === "" || [...markdown].length > RICH_LIMIT)
					return reply(400, { ok: false, error_code: 400, description: "Bad Request: rich message is invalid" });
				this.drafts.push({
					chat_id: chat_id as number,
					draft_id: draft_id as number,
					text: markdown,
					rich: true,
					...stopping(params),
				});
				return reply(200, { ok: true, result: true });
			}
			reply(404, { ok: false, error_code: 404, description: "Not Found" });
		});
		this.#server = server;
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		this.#port = (server.address() as AddressInfo).port;
		return `http://127.0.0.1:${this.#port}`;
	}

	/**
	 * Stops listening and cuts every open connection, so a call fails before it is made, as an unreachable Bot API looks
	 * to the client; `reachable` listens again on the same port.
	 */
	async unreachable(): Promise<void> {
		const server = this.#server;
		if (server === undefined) return;
		const closed = new Promise((resolve) => server.close(resolve));
		server.closeAllConnections();
		await closed;
	}

	async reachable(): Promise<void> {
		const server = this.#server;
		if (server === undefined || server.listening) return;
		await new Promise<void>((resolve) => server.listen(this.#port, "127.0.0.1", resolve));
	}

	/** Queue a text message from `chatId` as a new update; with `replyTo`, a reply to that message. */
	deliver(text: string, chatId: number, replyTo?: number): MessageUpdate {
		const update = {
			update_id: this.#nextUpdate++,
			message: {
				message_id: this.#nextMessage++,
				chat: { id: chatId },
				text,
				...(replyTo !== undefined && { reply_to_message: { message_id: replyTo, chat: { id: chatId } } }),
			},
		};
		this.redeliver(update);
		return update;
	}

	/**
	 * Queue a press on the button carrying `data`, on the last message that shows it, as seen from `chatId`; or on message
	 * `messageId` whatever it shows now, as a client that has not yet seen the message's buttons change would press it.
	 */
	press(data: string, chatId: number, messageId?: number): CallbackUpdate {
		const shown =
			messageId === undefined
				? [...this.#markups].findLast(([, markup]) =>
						markup.inline_keyboard.flat().some((button) => button.callback_data === data),
					)
				: ([messageId, this.#markups.get(messageId)] as const);
		const update = {
			update_id: this.#nextUpdate++,
			callback_query: {
				id: `cb${this.#nextUpdate}`,
				data,
				message: { message_id: shown?.[0] ?? 0, chat: { id: chatId }, reply_markup: shown?.[1] },
			},
		};
		this.redeliver(update);
		return update;
	}

	/** Queue a press on the stop button of draft `draftId`, as seen from `chatId`. */
	stopGeneration(draftId: number, chatId: number): StopUpdate {
		const update = {
			update_id: this.#nextUpdate++,
			stopped_message_generation: { chat: { id: chatId, type: "private" }, draft_id: String(draftId) },
		};
		this.redeliver(update);
		return update;
	}

	/** Queue an update holding `fields` as they are, such as one the client cannot parse. */
	deliverRaw(fields: Record<string, unknown>): RawUpdate {
		const update = { ...fields, update_id: this.#nextUpdate++ };
		this.redeliver(update);
		return update;
	}

	redeliver(update: FakeUpdate | RawUpdate): void {
		this.#queue.push(update);
		for (const wake of this.#wake) wake();
	}

	/** How many calls `stalling` holds now. */
	get holding(): number {
		return this.#held.length;
	}

	/** Handles every call `stalling` holds, in the order they came. */
	release(): void {
		for (const handle of this.#held.splice(0)) handle();
	}

	async close(): Promise<void> {
		this.release();
		for (const wake of this.#wake) wake();
		this.#server?.closeAllConnections();
		if (this.#server?.listening) await new Promise((resolve) => this.#server?.close(resolve));
	}

	async #updates(params: Record<string, unknown>): Promise<(FakeUpdate | RawUpdate)[]> {
		const offset = typeof params.offset === "number" ? params.offset : undefined;
		if (offset !== undefined) this.#queue = this.#queue.filter((update) => update.update_id >= offset);
		// An empty list asks for every type, and none given keeps the last setting: https://core.telegram.org/bots/api#getupdates.
		// An update of a type not asked for is dropped, never delivered.
		if (Array.isArray(params.allowed_updates)) this.#allowed = params.allowed_updates as string[];
		const allowed = this.#allowed;
		const wanted = (update: FakeUpdate | RawUpdate) =>
			allowed.length === 0 || Object.keys(update).some((type) => type !== "update_id" && allowed.includes(type));
		this.#queue = this.#queue.filter(wanted);
		if (this.#queue.length === 0 && typeof params.timeout === "number" && params.timeout > 0) {
			await new Promise<void>((resolve) => {
				const wake = () => {
					clearTimeout(timer);
					this.#wake.delete(wake);
					resolve();
				};
				const timer = setTimeout(wake, (params.timeout as number) * 1000);
				this.#wake.add(wake);
			});
		}
		this.#queue = this.#queue.filter(wanted);
		this.batches.push(this.#queue.map((update) => update.update_id));
		return [...this.#queue];
	}
}
