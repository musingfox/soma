import { afterEach, describe, expect, test, vi } from "vitest";
import { FakeHumanPort } from "../../../src/adapters/fake-human/index.ts";
import { FakeBotApi } from "../../../src/adapters/fake-telegram/index.ts";
import { runTelegram, type TelegramOptions } from "../../../src/adapters/telegram/index.ts";
import {
	SPEECH_LIMIT,
	type Spoken,
	speechPrompt,
	speechText,
	speechWriter,
} from "../../../src/adapters/telegram/voice.ts";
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
	const stop = async () => {
		controller.abort();
		await running;
	};
	return { human, api, onError, stop };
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

	test("inline triple backticks at the start of a line are inline code, not a fence", () => {
		const text = "```npm test``` 失敗了\n要你決定要不要重跑";
		expect(speechText(text)).toBe("npm test 失敗了\n要你決定要不要重跑");
		expect(speechText(`前言\n${text}`)).toBe("前言\nnpm test 失敗了\n要你決定要不要重跑");
		expect(speechPrompt([text]).user).toContain("要你決定要不要重跑");
		// A real fence, with a language name and several lines, is still skipped whole.
		expect(speechText("before\n```ts\nconst a = 1;\nconst b = 2;\n```\nafter")).toBe("before\nafter");
	});

	test("nothing is left of a notice that is only a code block or only markup", () => {
		expect(speechText(screenBlock("a screen"))).toBe("");
		expect(speechText("   \n\n")).toBe("");
		expect(speechText("---\n```\ncode\n```")).toBe("");
	});

	test("of the notices a summary counts, the lines of each in turn, fenced blocks left out, 300 characters in all", () => {
		const screen = screenBlock("Allow Bash?\n❯ 1. Yes");
		expect(speechText([`**a** 在等你批准\n\n${screen}`, "b 問你選 A 還是 B"])).toBe("a 在等你批准\nb 問你選 A 還是 B");
		expect(speechText(["好".repeat(400), "第二項"])).toBe("好".repeat(SPEECH_LIMIT));
		expect(speechText([screen, screen])).toBe("");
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

describe("the script a model writes for a voice", () => {
	test("the prompt states the rules and carries the notice whole, up to its limit", () => {
		const content = `要你決定：外部 agent cyris（session s1）在等你核准權限。\n建議選「Yes」，理由：只是建置。`;
		const { system, user } = speechPrompt(content);
		expect(system).toContain("Traditional Chinese (繁體中文)");
		expect(system).toMatch(/one or two short sentences/);
		expect(system).toMatch(/Say only what the notice says/);
		expect(system).toMatch(/Add nothing of your own: no wait, decision, request, recommendation, reason or fact/);
		expect(system).toMatch(/When it asks\s+nothing, tell it as news/);
		expect(system).toMatch(/when it gives a\s+recommendation, say it too/);
		expect(system).toMatch(/要你決定, 要你回答, 在等你核准, 要你處理 or 要你注意\), say so and what/);
		expect(system).toMatch(/ends in a random suffix of letters and digits, .* is an id/);
		expect(system).not.toMatch(/waiting on/);
		expect(system).toMatch(
			/Never say an id, a hash, .*branch.*a file path, code, .*a URL, or the list of options or buttons/s,
		);
		expect(user).toBe(`The notice:\n<<<\n${content}\n>>>`);
		const long = speechPrompt("長".repeat(5_000)).user;
		expect(long).toContain(`${"長".repeat(4_000)}…`);
		expect(long).not.toContain("長".repeat(4_001));
	});

	test("the writer asks with that prompt and the signal it is given", async () => {
		const complete = vi.fn(async () => "說的話");
		const signal = new AbortController().signal;
		expect(await speechWriter(complete)("通知內容", signal)).toBe("說的話");
		expect(complete).toHaveBeenCalledWith(speechPrompt("通知內容"), signal);
	});

	test("for the notices a summary counts, the prompt carries each without its fenced blocks, and asks a sentence each", () => {
		const screen = screenBlock("Do you want to proceed?\n❯ 1. Yes");
		const { system, user } = speechPrompt([`a 在等你批准\n\n${screen}`, "b 問你選 A 還是 B"]);
		expect(system).toMatch(/one short sentence for each notice/);
		expect(system).toMatch(/Add nothing of your own/);
		// A count-line summary can count reports, so the notices are not said to wait on the human.
		expect(system).not.toMatch(/waiting on/);
		expect(system).toMatch(/Never say an id, a hash/);
		expect(user).toBe("The notices:\n<<<\na 在等你批准\n>>>\n<<<\nb 問你選 A 還是 B\n>>>");
		// One notice is asked for as it always was.
		expect(speechPrompt("a 在等你批准").system).not.toMatch(/for each notice/);
	});

	test("a long first notice leaves the second its share, and a short one leaves the rest of its share to the long", () => {
		const second = "第二項在等你";
		const { user } = speechPrompt(["長".repeat(5_000), second]);
		expect(user).toContain(`<<<\n${second}\n>>>`);
		expect(user).toContain(`${"長".repeat(4_000 - second.length)}…`);
		expect(user).not.toContain("長".repeat(4_000 - second.length + 1));
		const both = speechPrompt(["甲".repeat(5_000), "乙".repeat(5_000)]).user;
		expect(both).toContain(`<<<\n${"甲".repeat(2_000)}…\n>>>\n<<<\n${"乙".repeat(2_000)}…\n>>>`);
	});

	test("for a summary that is only its count line, is written from what it counts, as one voice; a quiet one has none", async () => {
		const { spoken, render } = renderer();
		const writeSpeech = vi.fn(async (_spoken: Spoken, _signal: AbortSignal) => "a 和 b 在等你。");
		const { human, api, onError } = await run({ renderVoice: render, writeSpeech });
		const counted = ["a 在等你批准", "b 問你選 A 還是 B"];

		human.emit({ ...notice("另有 2 項等你處理，接著逐項送出。", { [TELEGRAM]: "quiet" }), again: counted });
		human.emit({ ...notice("另有 2 項等你處理，接著逐項送出。"), again: counted });
		for (const content of counted)
			human.emit({ type: "notice", kind: "question", class: "action", content, delivery: { [TELEGRAM]: "quiet" } });

		await vi.waitFor(() => expect(api.sent).toHaveLength(4));
		await vi.waitFor(() => expect(api.voices).toHaveLength(1));
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(api.voices).toHaveLength(1);
		expect(writeSpeech.mock.calls.map(([each]) => each)).toEqual([counted]);
		expect(spoken).toEqual(["a 和 b 在等你。"]);
		expect(api.sent[1]?.text).toBe("[通知] 另有 2 項等你處理，接著逐項送出。");
		expect(onError).not.toHaveBeenCalled();
	});

	const unwritten: [string, Partial<TelegramOptions>][] = [
		["no writer", {}],
		["a writer that throws", { writeSpeech: async () => Promise.reject(new Error("model down")) }],
		["a writer that returns nothing", { writeSpeech: async () => " " }],
		["a writer too slow", { writeSpeech: () => new Promise<string>(() => {}), speechMs: 50 }],
	];
	test.each(unwritten)(
		"with %s, a summary that is only its count line reads what it counts, not the line",
		async (_how, extra) => {
			const { spoken, render } = renderer();
			const { human, api } = await run({ renderVoice: render, ...extra });
			const screen = screenBlock("Allow Bash?\n❯ 1. Yes");

			human.emit({
				...notice("另有 2 項等你處理，接著逐項送出。"),
				again: [`**a** 在等你批准\n\n${screen}`, "b 問你選 A 還是 B"],
			});

			await vi.waitFor(() => expect(api.voices).toHaveLength(1));
			expect(spoken).toEqual(["a 在等你批准\nb 問你選 A 還是 B"]);
		},
	);

	test("is what the voice speaks, as speechText makes it, and the text is the notice", async () => {
		const { spoken, render } = renderer();
		const writeSpeech = vi.fn(async (_spoken: Spoken, _signal: AbortSignal) => "**cyris** 在等你批准，我建議批准。");
		const { human, api, onError } = await run({ renderVoice: render, writeSpeech });
		const screen = screenBlock("Allow Bash?\n❯ 1. Yes");

		human.emit(notice(`要你決定：cyris 在等你\n\n${screen}`));

		await vi.waitFor(() => expect(api.voices).toHaveLength(1));
		await vi.waitFor(() => expect(api.sent).toHaveLength(1));
		expect(writeSpeech.mock.calls.map(([content]) => content)).toEqual([`要你決定：cyris 在等你\n\n${screen}`]);
		expect(spoken).toEqual(["cyris 在等你批准，我建議批准。"]);
		expect(api.sent[0]?.text).toMatch(/^\[通知\] 要你決定：cyris 在等你\n[\s\S]*Allow Bash\?/);
		expect(api.sent[0]?.text).not.toContain("我建議批准");
		expect(onError).not.toHaveBeenCalled();
	});

	const scripts: [string, () => Promise<string>, RegExp][] = [
		["throws", async () => Promise.reject(new Error("model down")), /^voice: script: model down/],
		["returns only whitespace", async () => " \n\t ", /^voice: script: /],
		["returns only a code fence", async () => "```\nsay this\n```", /^voice: script: /],
	];
	test.each(scripts)("that %s leaves the voice reading the notice, reported once", async (_how, write, message) => {
		const { spoken, render } = renderer();
		const writeSpeech = vi.fn(write);
		const { human, api, onError } = await run({ renderVoice: render, writeSpeech });

		human.emit(notice("**cyris** 在等你批准"));

		await vi.waitFor(() => expect(api.voices).toHaveLength(1));
		expect(spoken).toEqual(["cyris 在等你批准"]);
		expect(onError).toHaveBeenCalledTimes(1);
		expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
		expect(onError.mock.calls[0]?.[0].message).toMatch(message);
		await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	});

	test("not written in time leaves the voice reading the notice, reported once, its signal aborted", async () => {
		const { spoken, render } = renderer();
		const given: AbortSignal[] = [];
		// It heeds no signal, so only the adapter's own bound ends the wait.
		const writeSpeech = vi.fn((_spoken: Spoken, signal: AbortSignal) => {
			given.push(signal);
			return new Promise<string>(() => {});
		});
		const { human, api, onError } = await run({ renderVoice: render, writeSpeech, speechMs: 50 });

		human.emit(notice("cyris 在等你批准"));

		await vi.waitFor(() => expect(api.voices).toHaveLength(1));
		expect(spoken).toEqual(["cyris 在等你批准"]);
		expect(given[0]?.aborted).toBe(true);
		expect(onError).toHaveBeenCalledTimes(1);
		expect(onError.mock.calls[0]?.[0].message).toMatch(/^voice: script: not written in 50 ms/);
	});

	test("a stop while it is written aborts the writer's signal, sends no voice and reports nothing", async () => {
		const { render } = renderer();
		const given: AbortSignal[] = [];
		const writeSpeech = vi.fn((_spoken: Spoken, signal: AbortSignal) => {
			given.push(signal);
			return new Promise<string>(() => {});
		});
		const { human, api, onError, stop } = await run({ renderVoice: render, writeSpeech });

		human.emit(notice("cyris 在等你批准"));
		await vi.waitFor(() => expect(writeSpeech).toHaveBeenCalledTimes(1));
		await vi.waitFor(() => expect(api.sent).toHaveLength(1));
		expect(given[0]?.aborted).toBe(false);

		const stopping = stop();
		// The adapter's signal, not the script's own bound, ends the wait.
		await vi.waitFor(() => expect(given[0]?.aborted).toBe(true), { timeout: 2_000 });
		await stopping;
		expect(render).not.toHaveBeenCalled();
		expect(api.voices).toEqual([]);
		expect(api.methods).not.toContain("sendVoice");
		expect(onError).not.toHaveBeenCalled();
	});

	test("is not asked for a notice with nothing to speak, nor with voice off", async () => {
		const { spoken, render } = renderer();
		const writeSpeech = vi.fn(async (_spoken: Spoken, _signal: AbortSignal) => "會說的話");
		const { human, api } = await run({ renderVoice: render, writeSpeech });
		human.emit(notice(screenBlock("only a screen")));
		human.emit(notice("後面的通知"));
		await vi.waitFor(() => expect(api.voices).toHaveLength(1));
		expect(writeSpeech.mock.calls.map(([content]) => content)).toEqual(["後面的通知"]);
		expect(spoken).toEqual(["會說的話"]);

		const off = renderer();
		const unused = vi.fn(async () => "不該說");
		const quiet = await run({ renderVoice: off.render, writeSpeech: unused, voice: false });
		quiet.human.emit(notice("響的通知"));
		await vi.waitFor(() => expect(quiet.api.sent).toHaveLength(1));
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(unused).not.toHaveBeenCalled();
		expect(quiet.api.voices).toEqual([]);
	});

	test("a slow script holds no text back, and voices keep their order", async () => {
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { spoken, render } = renderer();
		const writeSpeech = vi.fn(async (content: Spoken) => {
			if (content === "慢的") await gate;
			return `說${content}`;
		});
		const { human, api } = await run({ renderVoice: render, writeSpeech });

		human.emit(notice("慢的"));
		human.emit(notice("快的"));
		human.emit({ type: "answer", requestId: "telegram:9", content: "之後的文字" });

		await vi.waitFor(() => expect(api.sent).toHaveLength(3));
		expect(api.sent.map((message) => message.text)).toEqual(["[通知] 慢的", "[通知] 快的", "之後的文字"]);
		expect(api.voices).toEqual([]);
		expect(spoken).toEqual([]);

		release();
		await vi.waitFor(() => expect(api.voices).toHaveLength(2));
		expect(spoken).toEqual(["說慢的", "說快的"]);
	});
});
