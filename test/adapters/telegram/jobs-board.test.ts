import { afterEach, expect, test, vi } from "vitest";
import { FakeHumanPort } from "../../../src/adapters/fake-human/index.ts";
import { FakeBotApi } from "../../../src/adapters/fake-telegram/index.ts";
import { runTelegram } from "../../../src/adapters/telegram/index.ts";

const TOKEN = "123:test";
const CHAT = 42;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

async function start(renderJobsBoard?: () => Promise<Uint8Array>) {
	const api = new FakeBotApi(TOKEN);
	const apiBase = await api.listen();
	cleanup.push(() => api.close());
	const human = new FakeHumanPort();
	const controller = new AbortController();
	const onError = vi.fn();
	const running = runTelegram({
		human,
		token: TOKEN,
		chatId: CHAT,
		apiBase,
		signal: controller.signal,
		onError,
		...(renderJobsBoard && { renderJobsBoard }),
	});
	cleanup.push(() => {
		controller.abort();
		return running;
	});
	return { api, human, onError };
}

// What a reply that should not have come would have shown by now: the fake answers within a few milliseconds.
const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

test("/jobs sends one photo of the board and submits nothing", async () => {
	const render = vi.fn(async () => PNG);
	const { api, human, onError } = await start(render);

	api.deliver("/jobs", CHAT);
	await vi.waitFor(() => expect(api.photos).toHaveLength(1));
	await settle();

	expect(api.photos).toEqual([{ chat_id: CHAT, filename: "jobs.png", bytes: PNG }]);
	expect(render).toHaveBeenCalledTimes(1);
	expect(api.sent).toEqual([]);
	expect(human.inputs).toEqual([]);
	expect(api.reactions).toEqual([]);
	expect(onError).not.toHaveBeenCalled();
});

test("/jobs@botname is the same request", async () => {
	const { api, human } = await start(async () => PNG);

	api.deliver("/jobs@soma_bot", CHAT);
	await vi.waitFor(() => expect(api.photos).toHaveLength(1));
	await settle();

	expect(api.sent).toEqual([]);
	expect(human.inputs).toEqual([]);
});

test("without a renderer, /jobs says the board is not configured, in one text and no photo", async () => {
	const { api, human } = await start();

	api.deliver("/jobs", CHAT);
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	await settle();

	expect(api.sent).toHaveLength(1);
	expect(api.sent[0]?.text).toMatch(/not configured/);
	expect(api.photos).toEqual([]);
	expect(human.inputs).toEqual([]);
});

test("a board that cannot be drawn is one text with the reason, no photo, and the polling goes on", async () => {
	const { api, human, onError } = await start(async () => {
		throw new Error("loomc timed out after 10 s");
	});

	api.deliver("/jobs", CHAT);
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	await settle();

	expect(api.sent).toHaveLength(1);
	expect(api.sent[0]?.text).toMatch(/could not be drawn: loomc timed out after 10 s/);
	expect(api.photos).toEqual([]);
	expect(human.inputs).toEqual([]);
	expect(onError).toHaveBeenCalledTimes(1);

	api.deliver("hello", CHAT);
	await vi.waitFor(() => expect(human.inputs.map((input) => input.content)).toEqual(["hello"]));
});

test("a renderer that throws something that is not an Error is still told in one text", async () => {
	const { api } = await start(() => Promise.reject("no good"));

	api.deliver("/jobs", CHAT);
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));

	expect(api.sent[0]?.text).toMatch(/could not be drawn: no good/);
	expect(api.photos).toEqual([]);
});

test("a photo Telegram refuses is one text saying so, and no photo", async () => {
	const { api, onError } = await start(async () => PNG);
	api.failing.add("sendPhoto");

	api.deliver("/jobs", CHAT);
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	await settle();

	expect(api.sent).toHaveLength(1);
	expect(api.sent[0]?.text).toMatch(/could not be sent/);
	expect(api.photos).toEqual([]);
	expect(onError).toHaveBeenCalledTimes(1);
});

test("other text still goes to the core, and the board is not drawn for it", async () => {
	const render = vi.fn(async () => PNG);
	const { api, human } = await start(render);
	const texts = ["/jobsx", "/jobs now", "jobs", " /jobs", "/job", "/jobs@", "/jobs@a b"];

	for (const text of texts) api.deliver(text, CHAT);
	await vi.waitFor(() => expect(human.inputs.map((input) => input.content)).toEqual(texts));
	await settle();

	expect(render).not.toHaveBeenCalled();
	expect(api.photos).toEqual([]);
	expect(api.sent).toEqual([]);
});

test("/jobs from another chat is dropped as any message from it is", async () => {
	const render = vi.fn(async () => PNG);
	const { api, human } = await start(render);

	api.deliver("/jobs", CHAT + 1);
	api.deliver("hello", CHAT);
	await vi.waitFor(() => expect(human.inputs).toHaveLength(1));
	await settle();

	expect(render).not.toHaveBeenCalled();
	expect(api.photos).toEqual([]);
	expect(api.sent).toEqual([]);
});
