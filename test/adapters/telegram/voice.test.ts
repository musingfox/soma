import { afterEach, describe, expect, test, vi } from "vitest";
import { FakeHumanPort } from "../../../src/adapters/fake-human/index.ts";
import { FakeBotApi } from "../../../src/adapters/fake-telegram/index.ts";
import { runTelegram, type TelegramOptions } from "../../../src/adapters/telegram/index.ts";
import { SPEECH_LIMIT, speechText } from "../../../src/adapters/telegram/voice.ts";
import { screenBlock } from "../../../src/core/domain/report.ts";
import type { Delivery } from "../../../src/ports/human.ts";

const TOKEN = "123:voice";
const CHAT = 42;
const TELEGRAM = "chat.telegram";
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

/** The renderer the tests inject: it records the text it was given and answers with `bytes` bytes. */
function renderer(bytes = 7) {
	const spoken: string[] = [];
	const render = vi.fn(async (text: string) => {
		spoken.push(text);
		return new Uint8Array(bytes).fill(1);
	});
	return { spoken, render };
}

async function run(extra: Partial<TelegramOptions> = {}) {
	const human = new FakeHumanPort();
	const api = new FakeBotApi(TOKEN);
	const apiBase = await api.listen();
	const onError = vi.fn();
	const controller = new AbortController();
	const running = runTelegram({
		human,
		token: TOKEN,
		chatId: CHAT,
		apiBase,
		signal: controller.signal,
		onError,
		voice: true,
		...extra,
	});
	cleanup.push(async () => {
		controller.abort();
		await running;
		await api.close();
	});
	return { human, api, onError };
}

const notice = (content: string, delivery?: Record<string, Delivery>) =>
	({
		type: "notice",
		kind: "report",
		class: "outcome",
		content,
		...(delivery && { delivery }),
	}) as const;

describe("what is spoken", () => {
	test("markdown becomes plain text and a fenced block is left out whole", () => {
		const screen = screenBlock("Allow Bash?\n❯ 1. Yes\n  2. No");
		expect(
			speechText(`## 要批准嗎\n\n**cyris** 的 [claude-code](https://x.test) 在等你\`批准\`權限\n\n${screen}`),
		).toBe("要批准嗎\ncyris 的 claude-code 在等你批准權限");
		// A fence longer than the backtick runs inside it, and one never closed, which runs to the end.
		expect(speechText("before\n````\n```\nnested\n```\n````\nafter")).toBe("before\nafter");
		expect(speechText("before\n~~~\nno end")).toBe("before");
		expect(speechText("- one\n- two\n\n> quoted\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n---")).toBe(
			"one\ntwo\nquoted\na b\n1 2",
		);
	});

	test("nothing is left of a notice that is only a code block or only markup", () => {
		expect(speechText(screenBlock("a screen"))).toBe("");
		expect(speechText("   \n\n")).toBe("");
		expect(speechText("---\n```\ncode\n```")).toBe("");
	});

	test("at most 300 characters, cut after a sentence when one is near and at 300 when none is", () => {
		const sentence = (n: number) => `第${String(n).padStart(2, "0")}句要說的話在這裡，說完了。`;
		const long = Array.from({ length: 40 }, (_, n) => sentence(n)).join("");
		const cutAt = speechText(long);
		expect(cutAt.length).toBeLessThanOrEqual(SPEECH_LIMIT);
		expect(cutAt.length).toBeGreaterThan(SPEECH_LIMIT / 2);
		expect(cutAt.endsWith("說完了。")).toBe(true);
		expect(long.startsWith(cutAt)).toBe(true);

		expect(speechText("a".repeat(500))).toBe("a".repeat(SPEECH_LIMIT));
		// A line end counts, and a dot inside a version number does not.
		const lines = `${"x".repeat(200)}\n${"y".repeat(200)}`;
		expect(speechText(lines)).toBe("x".repeat(200));
		const version = `${"v1.2 ".repeat(100)}`;
		expect(speechText(version).length).toBeLessThanOrEqual(SPEECH_LIMIT);
		// Near means the second half of the limit: a sentence end at 20 is not worth a 20-character voice.
		expect(speechText(`短。${"b".repeat(400)}`)).toBe(`短。${"b".repeat(SPEECH_LIMIT - 2)}`);
		expect(speechText(`${"好".repeat(299)}。好好好`)).toBe(`${"好".repeat(299)}。`);
	});
});

describe("a voice message with a ringing notice", () => {
	test("goes to the same chat as the text, with the rendered bytes", async () => {
		const { spoken, render } = renderer(1234);
		const { human, api, onError } = await run({ renderVoice: render });

		human.emit(notice("cyris 分頁的 claude-code 在等你批准權限"));

		// The text and the voice go on queues of their own, so either may reach the Bot API first.
		await vi.waitFor(() => expect(api.voices).toHaveLength(1));
		await vi.waitFor(() => expect(api.sent).toHaveLength(1));
		expect(api.sent.map((message) => message.text)).toEqual(["[通知] cyris 分頁的 claude-code 在等你批准權限"]);
		expect(api.voices).toEqual([{ chat_id: CHAT, bytes: 1234, contentType: "audio/ogg" }]);
		// The raw content, not the label the text carries.
		expect(spoken).toEqual(["cyris 分頁的 claude-code 在等你批准權限"]);
		expect(onError).not.toHaveBeenCalled();
	});

	test("a question rings as a voice too, and one with buttons keeps them on its text", async () => {
		const { spoken, render } = renderer();
		const { human, api } = await run({ renderVoice: render });

		human.emit({
			type: "notice",
			kind: "question",
			class: "action",
			content: "要讓它執行嗎？",
			delivery: { [TELEGRAM]: "ring", "chat.terminal": "log" },
		});

		await vi.waitFor(() => expect(api.voices).toHaveLength(1));
		await vi.waitFor(() => expect(api.sent).toHaveLength(1));
		expect(spoken).toEqual(["要讓它執行嗎？"]);
		expect(api.sent.map((message) => message.text)).toEqual(["[問題] 要讓它執行嗎？"]);
	});

	test("speaks neither the fenced screen of a blocked agent nor more than 300 characters", async () => {
		const { spoken, render } = renderer();
		const { human, api } = await run({ renderVoice: render });
		const screen = screenBlock("Do you want to proceed?\n❯ 1. Yes\n  2. No");

		human.emit(notice(`a 在等你批准權限\n\n${screen}`));
		human.emit(notice("好".repeat(400)));

		await vi.waitFor(() => expect(api.voices).toHaveLength(2));
		await vi.waitFor(() => expect(api.sent).toHaveLength(2));
		expect(spoken).toEqual(["a 在等你批准權限", "好".repeat(SPEECH_LIMIT)]);
		// The text still carries everything.
		expect(api.sent[0]?.text).toContain("Do you want to proceed?");
	});

	test("is not sent when only a code block is left, and the text is", async () => {
		const { spoken, render } = renderer();
		const { human, api } = await run({ renderVoice: render });

		human.emit(notice(screenBlock("only a screen")));
		human.emit(notice("後面的通知"));

		// Voices keep their order, so once the second one is there the first would have been.
		await vi.waitFor(() => expect(api.voices).toHaveLength(1));
		expect(spoken).toEqual(["後面的通知"]);
		await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	});

	test.each(["quiet", "log"] as const)("is not sent for a notice delivered %s", async (how) => {
		const { spoken, render } = renderer();
		const { human, api } = await run({ renderVoice: render });

		human.emit(notice("不響的通知", { [TELEGRAM]: how }));
		// A notice that rings for another client only is quiet here.
		human.emit(notice("別處響的通知", { "chat.terminal": "ring" }));
		human.emit(notice("會響的通知", { [TELEGRAM]: "ring" }));

		await vi.waitFor(() => expect(api.voices).toHaveLength(1));
		expect(spoken).toEqual(["會響的通知"]);
	});

	test("is not sent when voice is off, or left unset", async () => {
		for (const voice of [false, undefined]) {
			const { render } = renderer();
			const { human, api, onError } = await run({ renderVoice: render, ...({ voice } as Partial<TelegramOptions>) });
			human.emit(notice("響的通知"));
			await vi.waitFor(() => expect(api.sent).toHaveLength(1));
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(render).not.toHaveBeenCalled();
			expect(api.voices).toEqual([]);
			expect(api.methods).not.toContain("sendVoice");
			expect(onError).not.toHaveBeenCalled();
		}
	});

	test("is not sent for a forwarded notice, an answer or a failure of a core round", async () => {
		const { spoken, render } = renderer();
		const { human, api } = await run({ renderVoice: render });

		human.emit({ type: "notice", kind: "forwarded", requestId: "telegram:5" });
		human.emit({ type: "answer", requestId: "telegram:9", content: "我的回答" });
		human.emit({ type: "answer", requestId: "schedule:4", content: "提醒你：喝水", class: "outcome" });
		human.emit({ type: "failure", requestId: "telegram:10", reason: "壞了" });
		human.emit({ type: "failure", requestId: "schedule:5", reason: "排程壞了", class: "outcome" });
		human.emit(notice("唯一要說的"));

		await vi.waitFor(() => expect(api.voices).toHaveLength(1));
		await vi.waitFor(() => expect(api.sent).toHaveLength(5));
		expect(spoken).toEqual(["唯一要說的"]);
	});
});

describe("a voice that goes wrong", () => {
	test("a renderer that throws is reported as voice: and drops the voice, and the text is sent", async () => {
		const render = vi
			.fn<(text: string) => Promise<Uint8Array>>()
			.mockRejectedValueOnce(new Error("say: not found"))
			.mockResolvedValue(new Uint8Array(9));
		const { human, api, onError } = await run({ renderVoice: render });

		human.emit(notice("第一則"));
		human.emit(notice("第二則"));

		await vi.waitFor(() => expect(api.sent).toHaveLength(2));
		await vi.waitFor(() => expect(api.voices).toHaveLength(1));
		expect(onError).toHaveBeenCalledTimes(1);
		expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
		expect(onError.mock.calls[0]?.[0].message).toBe("voice: say: not found");
		expect(render.mock.calls.map(([text]) => text)).toEqual(["第一則", "第二則"]);
		expect(api.sent.map((message) => message.text)).toEqual(["[通知] 第一則", "[通知] 第二則"]);
	});

	test("a renderer that throws sends no voice at all", async () => {
		const render = vi.fn(async (_text: string): Promise<Uint8Array> => {
			throw new Error("ffmpeg: not found");
		});
		const { human, api, onError } = await run({ renderVoice: render });

		human.emit(notice("只有文字"));

		await vi.waitFor(() =>
			expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/^voice: /) })),
		);
		expect(api.sent.map((message) => message.text)).toEqual(["[通知] 只有文字"]);
		expect(api.voices).toEqual([]);
		expect(api.methods).not.toContain("sendVoice");
	});

	test("a sendVoice Telegram refuses is reported as voice: and the voices after it still go", async () => {
		const { render } = renderer();
		const { human, api, onError } = await run({ renderVoice: render });
		api.refusing.set("sendVoice", 1);

		human.emit(notice("被拒的"));
		human.emit(notice("接著的"));

		await vi.waitFor(() => expect(api.voices).toHaveLength(1));
		expect(onError).toHaveBeenCalledTimes(1);
		expect(onError.mock.calls[0]?.[0].message).toMatch(/^voice: sendVoice: /);
		await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	});

	test("the text does not wait for the renderer, and voices keep their order", async () => {
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const order: string[] = [];
		const render = vi.fn(async (text: string) => {
			if (text === "慢的") await gate;
			order.push(text);
			return new Uint8Array(text === "慢的" ? 1 : 2);
		});
		const { human, api } = await run({ renderVoice: render });

		human.emit(notice("慢的"));
		human.emit(notice("快的"));
		human.emit({ type: "answer", requestId: "telegram:9", content: "之後的文字" });

		await vi.waitFor(() => expect(api.sent).toHaveLength(3));
		expect(api.voices).toEqual([]);
		expect(order).toEqual([]);

		release();
		await vi.waitFor(() => expect(api.voices).toHaveLength(2));
		expect(order).toEqual(["慢的", "快的"]);
		expect(api.voices.map((voice) => voice.bytes)).toEqual([1, 2]);
	});
});
