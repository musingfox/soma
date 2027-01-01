import { inspect } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, expect, test, vi } from "vitest";
import { FakeAgentPort } from "../../../src/adapters/fake-agent/index.ts";
import { FakeHumanPort } from "../../../src/adapters/fake-human/index.ts";
import { FakeBotApi } from "../../../src/adapters/fake-telegram/index.ts";
import { FILE_LIMIT } from "../../../src/adapters/telegram/files.ts";
import { runTelegram, type TelegramOptions, topicContent } from "../../../src/adapters/telegram/index.ts";
import { pictureOf, see } from "../../../src/adapters/telegram/seeing.ts";
import { openHumanPort } from "../../../src/core/human-port.ts";
import { openItemMessages, openJobTopics } from "../../../src/core/outbox.ts";
import type { Choices, HumanPort, NoticeEvent, NoticeJob } from "../../../src/ports/human.ts";
import { jpeg, png, sizeOf } from "../../images.ts";

const context = BACKGROUND_CONTEXT;
// A secret no stack, path or message would hold by chance, so finding it anywhere in a report is a leak.
const SECRET = "Zq9pictureSECRET";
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
const PICTURE = png(40, 30);
const NOT_SEEN = "soma 沒有收下這張圖片，所以什麼都沒做；可以再傳一次，或用文字打";
const NOT_TO_AGENT =
	"圖片還不會送給 agent，所以這張圖片和它的說明文字都沒有送出；說明文字用 /soma 開頭，就會連同圖片送給 soma";
const NOT_TO_ITEM = "圖片還不會送給 agent，所以這張圖片和它的說明文字都沒有送出；請用文字回覆";
const NO_TEXT = "soma 沒有從這則訊息拿到文字，所以什麼都沒做；請用文字再傳一次";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

async function bot() {
	const api = new FakeBotApi(TOKEN);
	api.hasTopics = true;
	const apiBase = await api.listen();
	cleanup.push(() => api.close());
	return { api, apiBase };
}

/** A root conversation to keep the db records in, as `src/main.ts` keeps them. */
async function db() {
	const models = createModels();
	models.setProvider(fauxProvider().provider);
	const harness = await Harness.open(new MemoryStorage(), { models, registry: createRegistry() }, context);
	cleanup.push(() => harness.close(context));
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	return {
		items: () => openItemMessages(root, TELEGRAM, context),
		jobTopics: () => openJobTopics(root, TELEGRAM, context),
	};
}

function start(apiBase: string, extra: Partial<TelegramOptions> = {}, human: HumanPort = new FakeHumanPort()) {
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
		...extra,
	});
	const stop = () => {
		controller.abort();
		return running;
	};
	cleanup.push(stop);
	return { onError, stop };
}

const faked = (extra: Partial<TelegramOptions> = {}) => {
	const human = new FakeHumanPort();
	return { human, ...start(extra.apiBase ?? "", extra, human) };
};

const notice = (content: string, job?: NoticeJob, choices?: Choices): NoticeEvent => ({
	type: "notice",
	kind: choices === undefined ? "report" : "question",
	class: choices === undefined ? "outcome" : "action",
	content,
	...(choices && { choices }),
	...(job && { job }),
});

const pause = () => new Promise((resolve) => setTimeout(resolve, 50));
const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

const errorsOf = (onError: ReturnType<typeof vi.fn>) =>
	onError.mock.calls.map(([error]) => (error instanceof Error ? error.message : String(error)));

test("a photo is its largest size, and a document a picture only as a JPEG, a PNG or a WebP", () => {
	const size = (file_id: string, width: number, height: number) => ({ file_id, file_unique_id: "u", width, height });

	expect(pictureOf({ photo: [size("s", 90, 60), size("l", 1280, 960), size("m", 320, 240)] })).toEqual({
		file: { file_id: "l", file_size: undefined },
		mimeType: "image/jpeg",
	});
	for (const type of ["image/jpeg", "image/png", "image/webp"])
		expect(pictureOf({ document: { file_id: "d", mime_type: type, file_size: 9 } })).toEqual({
			file: { file_id: "d", file_size: 9 },
			mimeType: type,
		});
	for (const type of ["image/gif", "image/heic", "application/pdf", undefined])
		expect(pictureOf({ document: { file_id: "d", ...(type && { mime_type: type }) } }), type).toBeUndefined();
	expect(pictureOf({ photo: [] })).toBeUndefined();
	expect(pictureOf({ photo: [{ file_id: "no size" }] })).toBeUndefined();
	expect(pictureOf({ sticker: { file_id: "s" } })).toBeUndefined();
});

test("a photo in the main chat starts a round as a text does: its largest size fitted and submitted with its caption", async () => {
	const { api, apiBase } = await bot();
	const { human, onError } = faked({ apiBase });
	human.submit = async (input) => {
		human.inputs.push(input);
		human.emit({ type: "answer", requestId: input.requestId, content: "是一張截圖" });
	};
	const [small, large, medium] = [png(9, 6), PICTURE, png(20, 15)].map((bytes) => api.addFile(bytes, "photo"));

	const photo = api.deliverPhoto(
		[
			{ fileId: small ?? "", width: 90, height: 60 },
			{ fileId: large ?? "", width: 1280, height: 960 },
			{ fileId: medium ?? "", width: 320, height: 240 },
		],
		CHAT,
		{ caption: "這是什麼" },
	);
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	const bare = api.deliverPhoto([{ fileId: api.addFile(PICTURE, "photo"), width: 40, height: 30 }], CHAT);
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));

	const [id, bareId] = [photo.message.message_id, bare.message.message_id];
	expect(api.downloads).toEqual([`photos/${large}.jpg`, expect.stringMatching(/^photos\//)]);
	expect(human.fitted).toEqual([
		{ bytes: PICTURE, mimeType: "image/jpeg" },
		{ bytes: PICTURE, mimeType: "image/jpeg" },
	]);
	const picture = { data: base64(PICTURE), mimeType: "image/jpeg" };
	expect(human.inputs).toEqual([
		{
			content: "這是什麼",
			picture,
			entry: { kind: TELEGRAM, data: { messageId: id } },
			requestId: `telegram:123/${id}`,
		},
		{
			content: "",
			picture,
			entry: { kind: TELEGRAM, data: { messageId: bareId } },
			requestId: `telegram:123/${bareId}`,
		},
	]);
	expect(api.sent).toEqual([
		{ chat_id: CHAT, text: "是一張截圖", rich: true },
		{ chat_id: CHAT, text: "是一張截圖", rich: true },
	]);
	expect(new Set(api.reactions.map(({ message_id }) => message_id))).toEqual(new Set([id, bareId]));
	expect(onError).not.toHaveBeenCalled();
});

test("a JPEG, PNG or WebP sent as a document is taken as a photo is; any other document keeps today's answer, unfetched", async () => {
	const { api, apiBase } = await bot();
	const { human, onError } = faked({ apiBase });

	const taken = ["image/jpeg", "image/png", "image/webp"].map((type) =>
		api.deliverDocument(api.addFile(PICTURE, "document"), type, CHAT, { caption: type }),
	);
	const left = ["image/gif", "application/pdf"].map((type) =>
		api.deliverDocument(api.addFile(PICTURE, "document"), type, CHAT, { caption: type }),
	);
	api.deliver("之後打的字", CHAT);
	await vi.waitFor(() => expect(human.inputs).toHaveLength(4));
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	await pause();

	expect(human.inputs.map(({ content, picture, requestId }) => [content, picture?.mimeType, requestId])).toEqual([
		...taken.map(({ message }) => [
			message.document.mime_type,
			message.document.mime_type,
			`telegram:123/${message.message_id}`,
		]),
		["之後打的字", undefined, expect.any(String)],
	]);
	expect(api.downloads).toHaveLength(3);
	expect(api.sent).toEqual(
		left.map(({ message }) => ({ chat_id: CHAT, text: NO_TEXT, rich: true, reply_to: message.message_id })),
	);
	expect(errorsOf(onError)).toEqual(
		left.map(
			({ message }) =>
				`telegram: message ${message.message_id} has no text, so soma took nothing from it; its keys: caption, chat, document, message_id`,
		),
	);
});

test("through the core, soma's model gets the picture, fitted, and the caption as text, and soma answers as it does a text", async () => {
	const { api, apiBase } = await bot();
	const faux = fauxProvider({ models: [{ id: "faux-vision", input: ["text", "image"] }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const requests: TranscriptContext[] = [];
	faux.setResponses([
		(request: TranscriptContext) => {
			requests.push(request);
			return fauxAssistantMessage("一張全黑的照片。");
		},
	]);
	const harness = await Harness.open(new MemoryStorage(), { models, registry: createRegistry() }, context);
	cleanup.push(() => harness.close(context));
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-vision" } } });
	harness.resume();
	const human = await openHumanPort(harness, root, new FakeAgentPort(), context);
	cleanup.push(() => human.close());
	const { onError } = start(apiBase, {}, human);
	const photo = await jpeg(png(2560, 1920));

	const sent = api.deliverPhoto([{ fileId: api.addFile(photo, "photo"), width: 2560, height: 1920 }], CHAT, {
		caption: "看一下",
	});
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));

	const last = requests[0]?.messages.at(-1);
	const [image, caption] = last?.role === "user" && Array.isArray(last.content) ? last.content : [];
	expect(image?.type === "image" && image.mimeType).toBe("image/jpeg");
	expect(await sizeOf(Buffer.from(image?.type === "image" ? image.data : "", "base64"))).toEqual({
		width: 2000,
		height: 1500,
	});
	expect(caption).toEqual({ type: "text", text: "[圖片] 看一下" });
	expect(api.sent).toEqual([{ chat_id: CHAT, text: "一張全黑的照片。", rich: true }]);
	expect(api.reactions.map(({ message_id }) => message_id)).toContain(sent.message.message_id);
	expect(onError).not.toHaveBeenCalled();
});

test("in a job's topic a picture reaches no agent and nothing is fetched, but one whose caption starts with /soma goes to soma about the job", async () => {
	const { api, apiBase } = await bot();
	const store = await db();
	const { human, onError } = faked({ apiBase, topics: true, jobTopics: store.jobTopics(), items: store.items() });
	human.emit(notice("pick 做完了", PICK));
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	const thread = api.topics[0]?.message_thread_id;

	const plain = api.deliverPhoto([{ fileId: api.addFile(PICTURE, "photo"), width: 40, height: 30 }], CHAT, {
		thread,
		caption: "給 agent 看",
	});
	const bare = api.deliverDocument(api.addFile(PICTURE, "document"), "image/png", CHAT, { thread });
	await vi.waitFor(() => expect(api.sent).toHaveLength(3));
	expect(api.downloads).toEqual([]);
	const asked = api.deliverPhoto([{ fileId: api.addFile(PICTURE, "photo"), width: 40, height: 30 }], CHAT, {
		thread,
		caption: "/soma 這張圖跟 pick 有關嗎",
	});
	await vi.waitFor(() => expect(human.inputs).toHaveLength(1));

	const inTopic = { rich: true, thread, message_thread_id: thread } as const;
	expect(api.sent.slice(1)).toEqual([
		{ chat_id: CHAT, text: NOT_TO_AGENT, reply_to: plain.message.message_id, ...inTopic },
		{ chat_id: CHAT, text: NOT_TO_AGENT, reply_to: bare.message.message_id, ...inTopic },
	]);
	expect(human.prompts).toEqual([]);
	const id = asked.message.message_id;
	expect(human.inputs).toEqual([
		{
			content: topicContent("這張圖跟 pick 有關嗎", { job: PICK.key, name: PICK.name, notice: "[通知] pick 做完了" }),
			picture: { data: base64(PICTURE), mimeType: "image/jpeg" },
			entry: { kind: TELEGRAM, data: { messageId: id, thread, job: PICK.key } },
			requestId: `telegram:123/${id}@${thread}`,
		},
	]);
	expect(api.downloads).toHaveLength(1);
	expect(onError).not.toHaveBeenCalled();
});

test("a picture replying to an item's message reaches no agent, its caption not even with /soma, and nothing is fetched", async () => {
	const { api, apiBase } = await bot();
	const store = await db();
	const { human, onError } = faked({ apiBase, topics: true, jobTopics: store.jobTopics(), items: store.items() });
	human.emit(notice("pick 卡在提示上", PICK, PROMPT));
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	const shown = api.receipts[0]?.message_id;

	const replies = ["1", "/soma 這是什麼", undefined].map((caption) =>
		api.deliverPhoto([{ fileId: api.addFile(PICTURE, "photo"), width: 40, height: 30 }], CHAT, {
			replyTo: shown,
			...(caption !== undefined && { caption }),
		}),
	);
	await vi.waitFor(() => expect(api.sent).toHaveLength(4));
	await pause();

	const thread = api.topics[0]?.message_thread_id;
	expect(api.sent.slice(1)).toEqual(
		replies.map(({ message }) => ({
			chat_id: CHAT,
			text: NOT_TO_ITEM,
			reply_to: message.message_id,
			rich: true,
			thread,
			message_thread_id: thread,
		})),
	);
	expect(api.downloads).toEqual([]);
	expect(human.replies).toEqual([]);
	expect(human.prompts).toEqual([]);
	expect(human.inputs).toEqual([]);
	expect(human.answers).toEqual([]);
	expect(onError).not.toHaveBeenCalled();
});

/** No report may hold the bot's token or a URL naming it, the file download's included, nor a cause that does. */
function expectNoToken(onError: ReturnType<typeof vi.fn>) {
	for (const [error] of onError.mock.calls) {
		const shown = inspect(error, { depth: 10 });
		expect(shown).not.toContain(SECRET);
		expect(shown).not.toContain("/file/bot");
	}
}

const REPORT = /^telegram: picture message (\d+) was not taken: /;

test("a failure whose own message names the download's URL is reported with the token taken out", async () => {
	const seeing = see(
		{ file: { file_id: "f" }, mimeType: "image/jpeg" },
		{
			// A port no URL can have, so fetch refuses the download's URL, naming it.
			apiBase: "http://127.0.0.1:99999",
			token: TOKEN,
			getFile: async () => ({ file_path: "photos/f.jpg" }),
			fit: async () => undefined,
		},
		new AbortController().signal,
	);

	const error = await seeing.then(
		() => undefined,
		(thrown: unknown) => thrown,
	);
	expect(error).toBeInstanceOf(Error);
	expect(inspect(error, { depth: 10 })).not.toContain(SECRET);
	expect((error as Error).message).toBe(
		"Failed to parse URL from http://127.0.0.1:99999/file/bot<token>/photos/f.jpg (ERR_INVALID_URL)",
	);
});

test("a picture that cannot be taken submits nothing, is reported with no token, and is told where it was sent; the loop goes on", async () => {
	const { api, apiBase } = await bot();
	const store = await db();
	const { human, onError } = faked({ apiBase, topics: true, jobTopics: store.jobTopics() });
	const photo = (fileId: string, extra: Parameters<FakeBotApi["deliverPhoto"]>[2] = {}, size?: number) =>
		api.deliverPhoto([{ fileId, width: 40, height: 30, ...(size !== undefined && { size }) }], CHAT, extra);
	const cases: [string, () => void, string][] = [
		["getFile refused", () => photo("file-none"), "getFile: Bad Request: invalid file_id"],
		[
			"a photo over 20 MB",
			() => photo(api.addFile(PICTURE, "photo"), {}, FILE_LIMIT + 1),
			`the file is ${FILE_LIMIT + 1} bytes, over the ${FILE_LIMIT} getFile takes`,
		],
		[
			"a document over 20 MB that getFile refuses",
			() =>
				api.deliverDocument(api.addFile(new Uint8Array(FILE_LIMIT + 1), "document"), "image/png", CHAT, { size: 1 }),
			"getFile: Bad Request: file is too big",
		],
		[
			"a download refused",
			() => {
				api.answering.set("getFile", [{ ok: true, result: { file_id: "x", file_path: "photos/gone.jpg" } }]);
				photo(api.addFile(PICTURE, "photo"));
			},
			"download: 404",
		],
		[
			"a picture that does not decode",
			() => {
				human.fitPicture = async () => undefined;
				photo(api.addFile(new Uint8Array(Buffer.from("not a picture")), "photo"));
			},
			"the picture (image/jpeg) does not decode or cannot be fitted",
		],
	];

	for (const [at, [name, deliver, reason]] of cases.entries()) {
		deliver();
		await vi.waitFor(() => expect(api.sent, name).toHaveLength(at + 1));
		const [report] = errorsOf(onError).slice(at);
		expect(report?.replace(REPORT, ""), name).toBe(reason);
		expect(api.sent.at(-1)?.reply_to, name).toBe(Number(REPORT.exec(report ?? "")?.[1]));
	}
	// In a job's topic, a /soma caption is fetched, and its failure told there.
	human.emit(notice("pick 做完了", PICK));
	await vi.waitFor(() => expect(api.topics).toHaveLength(1));
	const thread = api.topics[0]?.message_thread_id;
	const inTopic = photo("file-none", { thread, caption: "/soma 看這張" });
	api.deliver("之後打的字", CHAT);
	await vi.waitFor(() => expect(human.inputs).toHaveLength(1));
	await vi.waitFor(() => expect(api.sent).toHaveLength(cases.length + 2));

	expect(api.sent.filter(({ text }) => text !== "[通知] pick 做完了").map(({ text }) => text)).toEqual(
		Array(cases.length + 1).fill(NOT_SEEN),
	);
	expect(api.sent.at(-1)).toMatchObject({ reply_to: inTopic.message.message_id, message_thread_id: thread });
	expect(human.inputs.map(({ content }) => content)).toEqual(["之後打的字"]);
	expect(human.prompts).toEqual([]);
	expect(onError).toHaveBeenCalledTimes(cases.length + 1);
	expectNoToken(onError);
});

test("fetching and fitting a picture are given up together past their time, told as not taken, and the loop goes on", async () => {
	const { api, apiBase } = await bot();
	const { human, onError } = faked({ apiBase, seeingMs: 300 });
	// Fitting never ends, so only the time limit ends it.
	human.fitPicture = () => new Promise(() => {});

	const photo = api.deliverPhoto([{ fileId: api.addFile(PICTURE, "photo"), width: 40, height: 30 }], CHAT);
	api.deliver("之後打的字", CHAT);
	await vi.waitFor(() => expect(human.inputs).toHaveLength(1));
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));

	expect(errorsOf(onError)).toEqual([
		`telegram: picture message ${photo.message.message_id} was not taken: not fetched and fitted within 0.3 s`,
	]);
	expect(api.sent).toEqual([{ chat_id: CHAT, text: NOT_SEEN, rich: true, reply_to: photo.message.message_id }]);
	expect(human.inputs.map(({ content }) => content)).toEqual(["之後打的字"]);
});

test("a stop while a picture is fetched ends at once and leaves its update unconfirmed, so the next start takes it", async () => {
	const { api, apiBase } = await bot();
	api.stalling.add("getFile");
	const first = faked({ apiBase });
	const photo = api.deliverPhoto([{ fileId: api.addFile(PICTURE, "photo"), width: 40, height: 30 }], CHAT);
	await vi.waitFor(() => expect(api.methods).toContain("getFile"));

	const stopped = Date.now();
	await first.stop();
	expect(Date.now() - stopped).toBeLessThan(1_000);
	expect(api.offsets).not.toContain(photo.update_id + 1);
	api.stalling.delete("getFile");
	const second = faked({ apiBase });
	await vi.waitFor(() => expect(second.human.inputs).toHaveLength(1));

	expect(first.human.inputs).toEqual([]);
	expect(first.onError).not.toHaveBeenCalled();
	expect(api.sent).toEqual([]);
	expect(second.human.inputs[0]?.requestId).toBe(`telegram:123/${photo.message.message_id}`);
});

test("a picture delivered again keeps its requestId, so the core takes it once; an album's pictures are each an input", async () => {
	const { api, apiBase } = await bot();
	const { human } = faked({ apiBase });
	const album = [1, 2].map((seed) => {
		const update = api.deliverPhoto(
			[{ fileId: api.addFile(png(40, 30, { seed }), "photo"), width: 40, height: 30 }],
			CHAT,
			seed === 1 ? { caption: "兩張一起看" } : {},
		);
		return update;
	});
	await vi.waitFor(() => expect(human.inputs).toHaveLength(2));

	// Until the client confirms it, a second copy is dropped with the first.
	await vi.waitFor(() => expect(api.offsets).toContain((album[1]?.update_id ?? 0) + 1));
	api.redeliver(album[0] as (typeof album)[number]);
	await vi.waitFor(() => expect(api.downloads).toHaveLength(3));
	await pause();

	expect(human.inputs.map(({ content, requestId }) => [content, requestId])).toEqual(
		album.map(({ message }, at) => [at === 0 ? "兩張一起看" : "", `telegram:123/${message.message_id}`]),
	);
	expect(human.inputs[0]?.picture?.data).not.toBe(human.inputs[1]?.picture?.data);
});

test("another chat's picture is not fetched", async () => {
	const { api, apiBase } = await bot();
	const { human, onError } = faked({ apiBase });

	api.deliverPhoto([{ fileId: api.addFile(PICTURE, "photo"), width: 40, height: 30 }], 7, { caption: "別的聊天" });
	api.deliverDocument(api.addFile(PICTURE, "document"), "image/png", 7);
	api.deliver("之後打的字", CHAT);
	await vi.waitFor(() => expect(human.inputs).toHaveLength(1));
	await pause();

	expect(api.methods).not.toContain("getFile");
	expect(api.downloads).toEqual([]);
	expect(api.sent).toEqual([]);
	expect(human.inputs.map(({ content }) => content)).toEqual(["之後打的字"]);
	expect(onError).not.toHaveBeenCalled();
});
