import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { CompactionEntry, type Harness } from "@earendil-works/pi-durable";
import { imageLimits } from "@earendil-works/pi-durable/tools";
import { afterEach, expect, test, vi } from "vitest";
import { FakeAgentPort } from "../src/adapters/fake-agent/index.ts";
import { type DreamEntry, renderDreamInput } from "../src/core/domain/dream.ts";
import { Facts, memory } from "../src/core/extensions/memory/index.ts";
import { openHarness, openStorage, rootCompaction } from "../src/core/harness.ts";
import { openHumanPort } from "../src/core/human-port.ts";
import { pictureContent, pictureFitter } from "../src/core/pictures.ts";
import { startCore } from "../src/core/startup.ts";
import type { Picture, SomaEvent } from "../src/ports/human.ts";
import { jpeg, png, sizeOf } from "./images.ts";

const context = BACKGROUND_CONTEXT;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const each of cleanup.splice(0).reverse()) await each();
});

const SUMMARY = "## Goal\n- 看了一張截圖（faux 的摘要）";
// About 7000 tokens each at pi-ai's 3.5 characters a token, so the fourth passes a compactAt of 25000.
const filler = (n: number) => `第 ${n} 段：${"今天天氣很好，我們去散步吧。".repeat(1750)}`;
type Block = { type: string; text?: string; data?: string };
const blocks = (content: unknown): Block[] =>
	typeof content === "string" ? [{ type: "text", text: content }] : (content as Block[]);
const textOf = (content: unknown) =>
	blocks(content)
		.map((block) => block.text ?? "")
		.join("");
const images = (request: TranscriptContext | undefined) =>
	(request?.messages ?? []).flatMap((message) =>
		"content" in message ? blocks(message.content).filter((block) => block.type === "image") : [],
	);
const decoded = (picture: Picture | undefined) => sizeOf(Buffer.from(picture?.data ?? "", "base64"));

test("a picture is fitted to the image limits pi-durable states for the root model, with its own means", async () => {
	const models = createModels();
	models.setProvider(anthropicProvider());
	const opus = models.getModel("anthropic", "claude-opus-5-6");
	expect(imageLimits(opus)).toEqual({ maxWidth: 2000, maxHeight: 2000, maxBytes: 4_718_592 });
	const fitPicture = pictureFitter(opus);

	const screenshot = await fitPicture(png(3000, 1500), "image/png");
	const photo = await fitPicture(await jpeg(png(2560, 1920)), "image/jpeg");
	const small = png(40, 30);
	const within = await fitPicture(small, "image/png");
	// A PNG whose base64 would pass 4.5 MiB is re-encoded as a JPEG, the way pi-durable fits it.
	const heavy = await fitPicture(png(1900, 1900, { noise: true }), "image/png");
	// Declared as a JPEG, but its bytes say PNG: the bytes win.
	const mislabelled = await fitPicture(small, "image/jpeg");

	expect([screenshot?.mimeType, await decoded(screenshot)]).toEqual(["image/png", { width: 2000, height: 1000 }]);
	expect([photo?.mimeType, await decoded(photo)]).toEqual(["image/jpeg", { width: 2000, height: 1500 }]);
	expect(within).toEqual({ data: Buffer.from(small).toString("base64"), mimeType: "image/png" });
	expect(heavy?.mimeType).toBe("image/jpeg");
	expect(heavy?.data.length).toBeLessThanOrEqual(4_718_592);
	expect(await decoded(heavy)).toEqual({ width: 1900, height: 1900 });
	expect(mislabelled?.mimeType).toBe("image/png");
	// The limits are the model's own, not pi-durable's defaults.
	const narrow = fauxProvider({
		models: [{ id: "narrow", input: ["text", "image"], inputLimits: { images: { resize: { maxWidth: 500 } } } }],
	});
	const fitted = await pictureFitter(narrow.getModel())(png(3000, 1500), "image/png");
	expect(await decoded(fitted)).toEqual({ width: 500, height: 250 });
});

test("a picture that does not decode is none, and nothing is stored for it", async () => {
	const fitPicture = pictureFitter(undefined);
	const whole = png(40, 30);

	expect(await fitPicture(new Uint8Array(Buffer.from("not a picture")), "image/png")).toBeUndefined();
	expect(await fitPicture(whole.slice(0, whole.byteLength - 30), "image/png")).toBeUndefined();
	expect(await fitPicture(new Uint8Array(0), "image/webp")).toBeUndefined();
});

test("an input's picture reaches the model with its caption, is sent again each round until compaction cuts it, and is stored once", async () => {
	const directory = await mkdtemp(join(tmpdir(), "soma-pictures-"));
	cleanup.push(() => rm(directory, { recursive: true, force: true }));
	const faux = fauxProvider({ models: [{ id: "faux-vision", input: ["text", "image"] }] });
	const models = createModels();
	models.setProvider(faux.provider);
	const requests: TranscriptContext[] = [];
	const summarized: TranscriptContext[] = [];
	faux.setResponses(
		Array.from({ length: 20 }, () => (request: TranscriptContext) => {
			const first = request.messages[0];
			if (first?.role === "system" && textOf(first.content).includes("context summarization assistant")) {
				summarized.push(request);
				return fauxAssistantMessage(SUMMARY);
			}
			requests.push(request);
			// Slow enough that the picture sent after it waits in the inbox.
			if (textOf(request.messages.at(-1)?.content) === "還在嗎")
				return new Promise((resolve) => setTimeout(() => resolve(fauxAssistantMessage("在。")), 300));
			return fauxAssistantMessage("好。");
		}),
	);
	const db = join(directory, "soma.sqlite");
	const storage = await openStorage(db);
	const settings = rootCompaction(25_000, faux.getModel());
	const harness: Harness = await openHarness(storage, [], context, {
		models,
		...(settings !== undefined && { settings: { compaction: settings } }),
	});
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-vision" } } });
	const human = await startCore(harness, () => openHumanPort(harness, root, new FakeAgentPort(), context));
	const seen: SomaEvent[] = [];
	human.subscribe((event) => seen.push(event));
	const answered = (requestId: string) =>
		vi.waitFor(() => expect(seen).toContainEqual(expect.objectContaining({ type: "answer", requestId })));
	const say = async (content: string, requestId: string, picture?: Picture) =>
		human.submit({ content, entry: { kind: "chat.telegram" }, requestId, ...(picture && { picture }) });
	// Noise, so each is its own and the db holds it at its size.
	const first = await human.fitPicture(png(200, 150, { noise: true, seed: 1 }), "image/png");
	const second = await human.fitPicture(png(200, 150, { noise: true, seed: 2 }), "image/png");
	if (first === undefined || second === undefined) throw new Error("the test pictures did not fit");

	await say("看這張截圖", "telegram:1", first);
	await answered("telegram:1");
	// The second arrives while a round runs, so it waits in the inbox document first.
	await say("還在嗎", "telegram:2");
	await vi.waitFor(() => expect(requests).toHaveLength(2));
	await say("", "telegram:3", second);
	expect(seen).not.toContainEqual(expect.objectContaining({ type: "answer", requestId: "telegram:2" }));
	await answered("telegram:3");
	await root.waitForIdle(context);

	const last = requests[0]?.messages.at(-1);
	expect(last?.role === "user" && last.content).toEqual([
		{ type: "image", data: first.data, mimeType: "image/png" },
		{ type: "text", text: "[圖片] 看這張截圖" },
	]);
	expect(requests.at(-1)?.messages.at(-1)).toMatchObject({
		content: [
			{ type: "image", data: second.data },
			{ type: "text", text: "[圖片]" },
		],
	});
	// Every later request carries every earlier picture again.
	expect(requests.map((request) => images(request).map((image) => image.data))).toEqual([
		[first.data],
		[first.data],
		[first.data, second.data],
	]);

	for (const n of [4, 5, 6, 7]) {
		await say(filler(n), `telegram:${n}`);
		await answered(`telegram:${n}`);
		await root.waitForIdle(context);
	}
	await vi.waitFor(
		async () => expect((await root.context(context)).entries.some((entry) => CompactionEntry.is(entry))).toBe(true),
		{ timeout: 5_000 },
	);
	const before = requests.length;
	await say("剛剛那張圖呢", "telegram:8");
	await answered("telegram:8");
	await root.waitForIdle(context);

	// The summarizer got the pictures' text, not the pictures, and the next request has neither picture.
	expect(summarized).toHaveLength(1);
	expect(images(summarized[0])).toEqual([]);
	const serialized = JSON.stringify(summarized[0]?.messages);
	expect(serialized).toContain("[User]: [圖片] 看這張截圖");
	expect(serialized).toContain("[User]: [圖片]\\n");
	expect(images(requests[before - 1]).length).toBe(2);
	expect(images(requests[before])).toEqual([]);
	expect(JSON.stringify(requests[before]?.messages)).toContain(JSON.stringify(SUMMARY).slice(1, -1));

	await human.close();
	await harness.close(context);
	const sqlite = new DatabaseSync(db, { readOnly: true });
	cleanup.push(async () => sqlite.close());
	const tables = (
		sqlite.prepare("select name from sqlite_master where type = 'table'").all() as { name: string }[]
	).map(({ name }) => name);
	/** Each row of the db that holds `picture`'s base64, by its table. */
	const holding = (picture: Picture) =>
		tables.flatMap((table) =>
			(sqlite.prepare(`select * from "${table}"`).all() as Record<string, unknown>[])
				.filter((row) =>
					Object.values(row).some((value) =>
						(value instanceof Uint8Array ? Buffer.from(value).toString("latin1") : String(value)).includes(
							picture.data.slice(1000, 1200),
						),
					),
				)
				.map(() => table),
		);
	// Stored in its input's entry, compaction or not; one that waited in the inbox is not kept there as well.
	expect(holding(first)).toEqual(["entries"]);
	expect(holding(second)).toEqual(["entries"]);
});

test("whatever reads an input as text reads the marker and the caption of one holding a picture, never the picture", async () => {
	const picture: Picture = { data: Buffer.from(png(40, 30)).toString("base64"), mimeType: "image/png" };
	const now = Date.now();
	const input = (id: number, caption: string): DreamEntry => ({
		id,
		kind: "chat.telegram",
		model: [{ role: "user", timestamp: now - 1000, content: pictureContent(caption, picture) }],
	});

	const dream = renderDreamInput({
		since: now - 60_000,
		until: now,
		timeZone: "UTC",
		entries: [input(1, "看這張截圖"), input(2, "")],
		unanswered: new Map(),
		stopped: new Set(),
		facts: [],
		memory: { lines: [], revisions: [] },
	});

	expect(dream).toContain("entry:1");
	expect(dream).toMatch(/entry:1 \S+ \S+ 人（telegram）：\[圖片\] 看這張截圖\n/);
	expect(dream).toMatch(/entry:2 \S+ \S+ 人（telegram）：\[圖片\]\n/);
	expect(dream).not.toContain(picture.data.slice(0, 40));
});

test("mark_denied counts a picture sent with no caption as the human's input that denied the answer before it", async () => {
	const faux = fauxProvider({ models: [{ id: "faux-vision", input: ["text", "image"] }] });
	const models = createModels();
	models.setProvider(faux.provider);
	faux.setResponses([
		fauxAssistantMessage("現在三點。"),
		fauxAssistantMessage([fauxToolCall("mark_denied", {})], { stopReason: "toolUse" }),
		fauxAssistantMessage("抱歉，我看錯了。"),
	]);
	const directory = await mkdtemp(join(tmpdir(), "soma-pictures-"));
	cleanup.push(() => rm(directory, { recursive: true, force: true }));
	const harness = await openHarness(join(directory, "soma.sqlite"), [memory], context, { models });
	cleanup.push(() => harness.close(context));
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-vision" } } });
	const human = await startCore(harness, () => openHumanPort(harness, root, new FakeAgentPort(), context));
	cleanup.push(() => human.close());
	const picture = await human.fitPicture(png(40, 30), "image/png");
	if (picture === undefined) throw new Error("the test picture did not fit");

	await human.submit({ content: "現在幾點", entry: { kind: "chat.telegram" }, requestId: "telegram:1" });
	await vi.waitFor(async () => expect(faux.state.callCount).toBe(1));
	await root.waitForIdle(context);
	await human.submit({ content: "", picture, entry: { kind: "chat.telegram" }, requestId: "telegram:2" });
	await vi.waitFor(async () => expect(faux.state.callCount).toBe(3));
	await root.waitForIdle(context);

	const entries = (await root.context(context)).entries;
	const answer = entries.find((entry) => textOf(entry.model?.[0]?.content).includes("現在三點"));
	const denying = entries.find((entry) => textOf(entry.model?.[0]?.content) === "[圖片]");
	const facts = await harness.snapshot(Facts, context);
	expect(answer).toBeDefined();
	expect(denying).toBeDefined();
	expect(facts?.rows.map((row) => row.text)).toEqual([
		`模型判斷使用者在紀錄 ${denying?.id} 的輸入否定了紀錄 ${answer?.id} 的回答。`,
	]);
});
