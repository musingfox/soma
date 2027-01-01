import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, expect, test, vi } from "vitest";
import { FakeHumanPort } from "../../../src/adapters/fake-human/index.ts";
import { FakeBotApi, parseMultipart } from "../../../src/adapters/fake-telegram/index.ts";
import { FILE_LIMIT } from "../../../src/adapters/telegram/files.ts";
import { hear, oneLine } from "../../../src/adapters/telegram/hearing.ts";
import { runTelegram, type TelegramOptions } from "../../../src/adapters/telegram/index.ts";
import { openItemMessages, openJobTopics } from "../../../src/core/outbox.ts";
import type { Choices, NoticeEvent, NoticeJob } from "../../../src/ports/human.ts";

const context = BACKGROUND_CONTEXT;
// A secret no stack, path or message would hold by chance, so finding it anywhere in a report is a leak.
const SECRET = "Zq9voiceSECRET";
const TOKEN = `123:${SECRET}`;
const CHAT = 42;
const TELEGRAM = "chat.telegram";
const PICK: NoticeJob = { key: "card:pick", name: "pick" };
const PROMPT: Choices = {
	card: "pick",
	fingerprint: "f00d",
	options: [
		{ id: "1", label: "Yes" },
		{ id: "2", label: "No" },
	],
};
const OGG = new Uint8Array(Buffer.from("OggS\u0000 fake opus voice"));
// What the service answered the voice of 2027-01-02.
const SAID = "請幫我看一下 …\n現在有哪些工作在等我回覆\n";
const HEARD = "請幫我看一下 … 現在有哪些工作在等我回覆";
const NOT_TAKEN = "soma 沒有收下這則語音，所以什麼都沒做；可以再傳一次，或用文字打";
const NOTHING_HEARD = "soma 在這則語音裡沒有聽到話，所以什麼都沒做；可以再傳一次，或用文字打";
const NO_TEXT = "soma 沒有從這則訊息拿到文字，所以什麼都沒做；請用文字再傳一次";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

/** A stand-in for the human's speech-to-text service: each request recorded, answered by `answer`, or held. */
class FakeStt {
	readonly requests: { model?: string; contentType?: string; data?: Buffer }[] = [];
	answer: { status: number; body: string } = { status: 200, body: JSON.stringify({ text: SAID }) };
	/** Requests wait unanswered while this is set, until their client gives up. */
	stalling = false;
	/** How long each answer waits. */
	delayMs = 0;
	readonly #server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const boundary = /boundary=(?:"([^"]+)"|([^;]+))/.exec(request.headers["content-type"] ?? "");
		const { fields, files } = parseMultipart(Buffer.concat(chunks), boundary?.[1] ?? boundary?.[2] ?? "");
		this.requests.push({ model: fields.model, contentType: files.file?.contentType, data: files.file?.data });
		if (this.stalling) return;
		const { status, body } = this.answer;
		if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
		response.writeHead(status, { "content-type": "application/json" }).end(body);
	});

	async listen(): Promise<string> {
		await new Promise<void>((resolve) => this.#server.listen(0, "127.0.0.1", resolve));
		cleanup.push(async () => {
			this.#server.closeAllConnections();
			await new Promise((resolve) => this.#server.close(resolve));
		});
		return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}/v1/audio/transcriptions`;
	}
}

async function services() {
	const api = new FakeBotApi(TOKEN);
	api.hasTopics = true;
	const apiBase = await api.listen();
	cleanup.push(() => api.close());
	const stt = new FakeStt();
	const url = await stt.listen();
	return { api, apiBase, stt, url };
}

/** A root conversation to keep the db records in, as `src/main.ts` keeps them. */
async function db() {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const harness = await Harness.open(new MemoryStorage(), { models, registry: createRegistry() }, context);
	cleanup.push(() => harness.close(context));
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	return {
		items: () => openItemMessages(root, TELEGRAM, context),
		jobTopics: () => openJobTopics(root, TELEGRAM, context),
	};
}

function start(apiBase: string, url: string | undefined, extra: Partial<TelegramOptions> = {}) {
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
		...(url !== undefined && { stt: { url, model: "breeze" } }),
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

const errorsOf = (onError: ReturnType<typeof vi.fn>) =>
	onError.mock.calls.map(([error]) => (error instanceof Error ? error.message : String(error)));

test("a transcript is one line: its ends trimmed and each line break inside one space", () => {
	expect(oneLine(SAID)).toBe(HEARD);
	expect(oneLine(" \t甲\r\n乙\r丙\n\n丁 \n")).toBe("甲 乙 丙  丁");
});

test("hearing a voice ends at once when its signal aborts, throwing what aborted it rather than a failure of its own", async () => {
	const { stt, url } = await services();
	stt.stalling = true;
	const controller = new AbortController();
	const hearing = hear(
		{ file_id: "f" },
		{
			stt: { url, model: "breeze" },
			apiBase: "http://127.0.0.1:1",
			token: TOKEN,
			getFile: async () => ({ file_path: "voice/f.oga" }),
		},
		controller.signal,
	);
	controller.abort(new Error("stopping"));

	await expect(hearing).rejects.toThrow("stopping");
});

test("without telegram.stt a voice is answered as any message with no text, and nothing is fetched", async () => {
	const { api, apiBase, stt } = await services();
	const { human, onError } = start(apiBase, undefined);

	const voice = api.deliverVoice(api.addFile(OGG), CHAT);
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	await pause();

	expect(api.sent).toEqual([{ chat_id: CHAT, text: NO_TEXT, rich: true, reply_to: voice.message.message_id }]);
	expect(errorsOf(onError)).toEqual([
		`telegram: message ${voice.message.message_id} has no text, so soma took nothing from it; its keys: chat, message_id, voice`,
	]);
	expect(api.methods).not.toContain("getFile");
	expect(api.downloads).toEqual([]);
	expect(stt.requests).toEqual([]);
	expect(human.inputs).toEqual([]);
});

test("a voice in the main chat is transcribed and is an input of its transcript, what soma heard told as a reply to it before soma's own texts", async () => {
	const { api, apiBase, stt, url } = await services();
	const { human, onError } = start(apiBase, url);
	// The round answers at once, so an echo queued after the input would come after the answer.
	human.submit = async (input) => {
		human.inputs.push(input);
		human.emit({ type: "answer", requestId: input.requestId, content: "兩件在等你" });
	};

	const voice = api.deliverVoice(api.addFile(OGG), CHAT, { caption: "說明文字不算" });
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	await pause();

	const id = voice.message.message_id;
	expect(stt.requests).toEqual([{ model: "breeze", contentType: "audio/ogg", data: Buffer.from(OGG) }]);
	expect(human.inputs).toEqual([
		{ content: HEARD, entry: { kind: TELEGRAM, data: { messageId: id } }, requestId: `telegram:123/${id}` },
	]);
	expect(api.sent).toEqual([
		{ chat_id: CHAT, text: `聽到：${HEARD}`, rich: true, reply_to: id },
		{ chat_id: CHAT, text: "兩件在等你", rich: true },
	]);
	expect(api.reactions.map(({ message_id }) => message_id)).toContain(id);
	expect(onError).not.toHaveBeenCalled();
});

test("what soma heard is not waited for: a Telegram that does not answer holds neither the voice's handling nor the loop", async () => {
	const { api, apiBase, url } = await services();
	api.stalling.add("sendRichMessage");
	const { human } = start(apiBase, url);

	const voice = api.deliverVoice(api.addFile(OGG), CHAT);
	api.deliver("後打的", CHAT);
	await vi.waitFor(() => expect(human.inputs).toHaveLength(2));

	expect(api.holding).toBeGreaterThan(0);
	expect(api.sent).toEqual([]);
	api.stalling.delete("sendRichMessage");
	api.release();
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	expect(api.sent).toEqual([{ chat_id: CHAT, text: `聽到：${HEARD}`, rich: true, reply_to: voice.message.message_id }]);
});

test("voices and texts are handled in the order they were sent, however long a transcription takes", async () => {
	const { api, apiBase, stt, url } = await services();
	stt.answer = { status: 200, body: JSON.stringify({ text: "先說的" }) };
	stt.delayMs = 200;
	const { human } = start(apiBase, url);

	api.deliverVoice(api.addFile(OGG), CHAT);
	api.deliver("後打的", CHAT);
	await vi.waitFor(() => expect(human.inputs).toHaveLength(2));

	expect(human.inputs.map(({ content }) => content)).toEqual(["先說的", "後打的"]);
});

test("a voice in a job's topic is a prompt to the job's agent, told in that topic; one replying to an item is the human's reply to it", async () => {
	const { api, apiBase, url } = await services();
	const store = await db();
	const { human, onError } = start(apiBase, url, {
		topics: true,
		jobTopics: store.jobTopics(),
		items: store.items(),
	});
	human.emit(notice("pick 卡在提示上", PICK, PROMPT));
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	const thread = api.topics[0]?.message_thread_id;
	const shown = api.receipts[0]?.message_id;

	const spoken = api.deliverVoice(api.addFile(OGG), CHAT, { thread });
	await vi.waitFor(() => expect(api.sent).toHaveLength(3));
	human.replyOutcome = { sent: true, chose: "Yes" };
	const answered = api.deliverVoice(api.addFile(OGG), CHAT, { replyTo: shown });
	await vi.waitFor(() => expect(api.sent).toHaveLength(5));

	const inTopic = { rich: true, thread, message_thread_id: thread } as const;
	const [prompted, replied] = [spoken.message.message_id, answered.message.message_id];
	expect(api.sent.slice(1)).toEqual([
		{ chat_id: CHAT, text: `聽到：${HEARD}`, reply_to: prompted, ...inTopic },
		{ chat_id: CHAT, text: "已送給 agent", reply_to: prompted, ...inTopic },
		{ chat_id: CHAT, text: `聽到：${HEARD}`, reply_to: replied, ...inTopic },
		{ chat_id: CHAT, text: "已選：Yes", reply_to: replied, ...inTopic },
	]);
	expect(human.prompts.map(({ job, text, input }) => [job, text, input.requestId])).toEqual([
		[PICK.key, HEARD, `telegram:123/${prompted}@${thread}`],
	]);
	expect(human.replies.map(({ text, input }) => [text, input.requestId])).toEqual([[HEARD, `telegram:123/${replied}`]]);
	expect(human.inputs).toEqual([]);
	expect(onError).not.toHaveBeenCalled();
});

test("a voice delivered again after a restart keeps its requestId, so the core takes it once", async () => {
	const { api, apiBase, url } = await services();
	const { human } = start(apiBase, url);
	const voice = api.deliverVoice(api.addFile(OGG), CHAT);
	await vi.waitFor(() => expect(human.inputs).toHaveLength(1));
	const sent = human.inputs.length;

	// Until the client confirms it, a second copy is dropped with the first.
	await vi.waitFor(() => expect(api.offsets).toContain(voice.update_id + 1));
	api.redeliver(voice);
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	await pause();

	expect(sent).toBe(1);
	expect(human.inputs).toHaveLength(1);
	expect(api.sent.map(({ text }) => text)).toEqual([`聽到：${HEARD}`, `聽到：${HEARD}`]);
});

/** No report may hold the bot's token or a URL naming it, the file download's included, nor a cause that does. */
function expectNoToken(onError: ReturnType<typeof vi.fn>) {
	for (const [error] of onError.mock.calls) {
		const shown = inspect(error, { depth: 10 });
		expect(shown).not.toContain(SECRET);
		expect(shown).not.toContain("/file/bot");
	}
}

const REPORT = /^telegram: voice message (\d+) was not taken: /;

test("a voice that cannot be heard submits nothing, is reported with no token, and is told where it was said; the loop goes on", async () => {
	const { api, apiBase, stt, url } = await services();
	const voice = (extra?: Parameters<FakeBotApi["deliverVoice"]>[2]) => api.deliverVoice(api.addFile(OGG), CHAT, extra);
	const answering = (status: number, body: string) => () => {
		stt.answer = { status, body };
		voice();
	};
	const cases: [string, () => void, string][] = [
		["getFile refused", () => api.deliverVoice("file-none", CHAT), "getFile: Bad Request: invalid file_id"],
		[
			"a voice over 20 MB",
			() => voice({ size: FILE_LIMIT + 1 }),
			`the file is ${FILE_LIMIT + 1} bytes, over the ${FILE_LIMIT} getFile takes`,
		],
		[
			"a download over 20 MB that getFile did not size",
			() => {
				const big = api.addFile(new Uint8Array(FILE_LIMIT + 1));
				api.answering.set("getFile", [{ ok: true, result: { file_id: big, file_path: `voice/${big}.oga` } }]);
				api.deliverVoice(big, CHAT, { size: 1 });
			},
			`the file is ${FILE_LIMIT + 1} bytes, over the ${FILE_LIMIT} getFile takes`,
		],
		[
			"a download refused",
			() => {
				api.answering.set("getFile", [{ ok: true, result: { file_id: "x", file_path: "voice/gone.oga" } }]);
				voice();
			},
			"download: 404",
		],
		["the service refusing", answering(503, "model\nloading "), "stt: 503: model loading"],
		[
			"an unknown model",
			answering(404, JSON.stringify({ error: { message: "model not found" } })),
			'stt: 404: {"error":{"message":"model not found"}}',
		],
		["an answer that is not JSON", answering(200, "ok"), "stt: the answer is not JSON"],
		["an answer of another shape", answering(200, JSON.stringify({ result: SAID })), "stt: the answer has no text"],
	];
	const { human, onError } = start(apiBase, url, { topics: true });

	for (const [at, [name, deliver, reason]] of cases.entries()) {
		deliver();
		await vi.waitFor(() => expect(api.sent, name).toHaveLength(at + 1));
		const [report] = errorsOf(onError).slice(at);
		expect(report?.replace(REPORT, ""), name).toBe(reason);
		expect(api.sent.at(-1)?.reply_to, name).toBe(Number(REPORT.exec(report ?? "")?.[1]));
	}
	stt.answer = { status: 503, body: "asleep" };
	api.addTopic(CHAT, 77, "別的討論串");
	const inTopic = voice({ thread: 77 });
	api.deliver("之後打的字", CHAT);
	await vi.waitFor(() => expect(human.inputs).toHaveLength(1));
	await vi.waitFor(() => expect(api.sent).toHaveLength(cases.length + 1));

	expect(api.sent.map(({ text }) => text)).toEqual(Array(cases.length + 1).fill(NOT_TAKEN));
	expect(api.sent.at(-1)).toMatchObject({ reply_to: inTopic.message.message_id, message_thread_id: 77 });
	expect(human.inputs.map(({ content }) => content)).toEqual(["之後打的字"]);
	expect(human.prompts).toEqual([]);
	expect(onError).toHaveBeenCalledTimes(cases.length + 1);
	expectNoToken(onError);
});

test("a service that cannot be reached is reported as such, with no token", async () => {
	const { api, apiBase } = await services();
	const closed = new FakeStt();
	const url = await closed.listen();
	// Closed before any request, so its port refuses the connection.
	await cleanup.pop()?.();
	const { human, onError } = start(apiBase, url);

	const voice = api.deliverVoice(api.addFile(OGG), CHAT);
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));

	expect(errorsOf(onError)).toEqual([
		`telegram: voice message ${voice.message.message_id} was not taken: fetch failed (ECONNREFUSED)`,
	]);
	expect(api.sent).toEqual([{ chat_id: CHAT, text: NOT_TAKEN, rich: true, reply_to: voice.message.message_id }]);
	expect(human.inputs).toEqual([]);
	expectNoToken(onError);
});

test("fetching and transcribing a voice are given up together past their time, told as not taken, and the loop goes on", async () => {
	const { api, apiBase, stt, url } = await services();
	stt.stalling = true;
	const { human, onError } = start(apiBase, url, { hearingMs: 300 });

	const voice = api.deliverVoice(api.addFile(OGG), CHAT);
	api.deliver("之後打的字", CHAT);
	await vi.waitFor(() => expect(human.inputs).toHaveLength(1));
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));

	expect(errorsOf(onError)).toEqual([
		`telegram: voice message ${voice.message.message_id} was not taken: not transcribed within 0.3 s`,
	]);
	expect(api.sent.map(({ text }) => text)).toEqual([NOT_TAKEN]);
	expect(human.inputs.map(({ content }) => content)).toEqual(["之後打的字"]);
});

test("a voice in which nothing was heard is told so and submits nothing", async () => {
	const { api, apiBase, stt, url } = await services();
	stt.answer = { status: 200, body: JSON.stringify({ text: " \n " }) };
	const { human, onError } = start(apiBase, url);

	const voice = api.deliverVoice(api.addFile(OGG), CHAT);
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	await pause();

	expect(api.sent).toEqual([{ chat_id: CHAT, text: NOTHING_HEARD, rich: true, reply_to: voice.message.message_id }]);
	expect(human.inputs).toEqual([]);
	expect(onError).not.toHaveBeenCalled();
});

test("a stop while a voice is being transcribed ends at once and leaves its update unconfirmed, so the next start hears it", async () => {
	const { api, apiBase, stt, url } = await services();
	stt.stalling = true;
	const first = start(apiBase, url);
	const voice = api.deliverVoice(api.addFile(OGG), CHAT);
	await vi.waitFor(() => expect(stt.requests).toHaveLength(1));

	const stopped = Date.now();
	await first.stop();
	expect(Date.now() - stopped).toBeLessThan(1_000);
	expect(api.offsets).not.toContain(voice.update_id + 1);
	stt.stalling = false;
	const second = start(apiBase, url);
	await vi.waitFor(() => expect(second.human.inputs).toHaveLength(1));
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));

	expect(first.human.inputs).toEqual([]);
	expect(first.onError).not.toHaveBeenCalled();
	expect(second.human.inputs[0]?.requestId).toBe(`telegram:123/${voice.message.message_id}`);
	expect(api.sent.map(({ text }) => text)).toEqual([`聽到：${HEARD}`]);
});

test("another chat's voice is neither fetched nor transcribed; audio files and video notes keep today's answer", async () => {
	const { api, apiBase, stt, url } = await services();
	const { human, onError } = start(apiBase, url);
	const raw = (message_id: number, fields: Record<string, unknown>) =>
		api.deliverRaw({ message: { message_id, chat: { id: CHAT, type: "private" }, date: 1, ...fields } });

	api.deliverVoice(api.addFile(OGG), 7);
	raw(900, { audio: { file_id: api.addFile(OGG), file_unique_id: "a", duration: 3 } });
	raw(901, { video_note: { file_id: api.addFile(OGG), file_unique_id: "v", length: 1, duration: 3 } });
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	await pause();

	expect(api.sent).toEqual([
		{ chat_id: CHAT, text: NO_TEXT, rich: true, reply_to: 900 },
		{ chat_id: CHAT, text: NO_TEXT, rich: true, reply_to: 901 },
	]);
	expect(errorsOf(onError)).toEqual([
		"telegram: message 900 has no text, so soma took nothing from it; its keys: audio, chat, date, message_id",
		"telegram: message 901 has no text, so soma took nothing from it; its keys: chat, date, message_id, video_note",
	]);
	expect(api.methods).not.toContain("getFile");
	expect(api.downloads).toEqual([]);
	expect(stt.requests).toEqual([]);
	expect(human.inputs).toEqual([]);
});
