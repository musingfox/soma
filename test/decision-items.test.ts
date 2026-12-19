import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, expect, test, vi } from "vitest";
import { FakeAgentPort } from "../src/adapters/fake-agent/index.ts";
import { FakeBotApi } from "../src/adapters/fake-telegram/index.ts";
import { runTelegram } from "../src/adapters/telegram/index.ts";
import { foreignKey } from "../src/core/domain/foreign.ts";
import { PRESETS, type Preset, promptGone } from "../src/core/domain/push.ts";
import { foreignBridge } from "../src/core/extensions/dispatch/foreign.ts";
import { Holds } from "../src/core/hold.ts";
import { openHumanPort } from "../src/core/human-port.ts";
import { NOTICE } from "../src/core/notice.ts";
import type { AgentState, AnswerRefusal } from "../src/ports/agent.ts";
import { fauxSummarizer } from "./faux-summarizer.ts";

const context = BACKGROUND_CONTEXT;
const TOKEN = "123:test";
const CHAT = 42;
const TELEGRAM = "chat.telegram";
const MIN = 60_000;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

const pause = () => new Promise((resolve) => setTimeout(resolve, 150));

// A real foreign id is rex's block id, `block:<uuid>`; the fingerprint is claude-dialog's 16 hex.
const ID = `block:${randomUUID()}`;
const FINGERPRINT = "0123456789abcdef";
const KEY = foreignKey(ID);
const PANE = { id: ID, session: "pm-review", label: "Window 2" };
const BLOCKED: AgentState = {
	state: "blocked",
	kind: "permission",
	msg: "Bash command\ntouch probe.txt\n1. Yes\n2. No",
	fingerprint: FINGERPRINT,
	options: [
		{ id: "1", label: "Yes" },
		{ id: "2", label: "No" },
	],
};
const ITEM =
	"[問題] 要你決定：外部 agent Window 2（session pm-review）在等你核准權限：「Bash command touch probe.txt」。\n" +
	"建議選「Yes」，理由：只是建立一個空檔案。";
const KEYBOARD = {
	inline_keyboard: [
		[{ text: "建議：Yes", callback_data: `fa/1/${FINGERPRINT}/${KEY}` }],
		[{ text: "No", callback_data: `fa/2/${FINGERPRINT}/${KEY}` }],
	],
};
const chosen = (text: string) => ({ inline_keyboard: [[{ text, disabled: {} }]] });

/**
 * A core with the foreign bridge over a fake agent side, Telegram as the default target at `preset` against the fake
 * Bot API, on a clock the test moves; a due summary is checked for every 10 ms.
 */
async function itemCore(preset: Preset) {
	const storage = new MemoryStorage();
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const harness = await Harness.open(storage, { models, registry: createRegistry() }, context);
	cleanup.push(() => harness.close(context));
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	harness.resume();
	let clock = 100 * MIN;
	const agents = new FakeAgentPort();
	const human = await openHumanPort(harness, root, agents, context, {
		defaultTarget: TELEGRAM,
		policies: { [TELEGRAM]: PRESETS[preset] },
		now: () => clock,
		checkMs: 10,
		summaryIdleMs: 30 * MIN,
		storage,
		summarizer: fauxSummarizer(models, faux),
	});
	cleanup.push(() => human.close());
	const bridge = foreignBridge(root, agents, context, {
		judge: async () => '{"option": "1", "reason": "只是建立一個空檔案。"}',
	});
	const handled: Promise<void>[] = [];
	agents.onForeignStatus((event) => handled.push(bridge.handle(event)));

	const api = new FakeBotApi(TOKEN);
	const apiBase = await api.listen();
	cleanup.push(() => api.close());
	const controller = new AbortController();
	const running = runTelegram({ human, token: TOKEN, chatId: CHAT, apiBase, signal: controller.signal });
	cleanup.push(() => {
		controller.abort();
		return running;
	});
	const held = () =>
		root.commit(async (tx) => JSON.parse(JSON.stringify((await tx.doc(Holds, root.id)).held)) as unknown[], context);
	const inputs = async () =>
		(await root.entries({ order: "ascending" }, 1000, undefined, context)).items.filter(
			(entry) => entry.kind !== NOTICE,
		);
	return {
		faux,
		agents,
		human,
		api,
		held,
		inputs,
		settle: () => Promise.all(handled),
		advance: (ms: number) => {
			clock += ms;
		},
	};
}

test("at summary, a blocked foreign agent sends nothing until the summary, which offers it as a decision item a press answers", async () => {
	const { faux, agents, api, held, inputs, settle, advance } = await itemCore("summary");
	faux.setResponses([fauxAssistantMessage("不該有任何一輪")]);

	agents.emitForeign(PANE, BLOCKED, 10);
	await settle();
	await vi.waitFor(async () => expect(await held()).toHaveLength(1));
	await pause();
	expect(api.sent).toEqual([]);
	// Nothing was admitted to the model for it.
	expect(await inputs()).toEqual([]);
	expect(faux.state.callCount).toBe(0);

	advance(31 * MIN);
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	// The item follows with its buttons, so no model summarizes it: the summary is the line counting it.
	expect(api.sent[0]).toMatchObject({ text: "[通知] 另有 1 項等你處理，接著逐項送出。" });
	expect(api.sent[1]).toMatchObject({ text: ITEM, disable_notification: true, reply_markup: KEYBOARD });
	for (const button of KEYBOARD.inline_keyboard.flat())
		expect(Buffer.byteLength(button.callback_data)).toBeLessThanOrEqual(64);
	expect(faux.state.callCount).toBe(0);

	api.press(`fa/1/${FINGERPRINT}/${KEY}`, CHAT);
	await vi.waitFor(() => expect(api.calls.at(-1)?.params.reply_markup).toEqual(chosen("已選：建議：Yes")));
	expect(agents.foreignResponses).toEqual([{ id: ID, answer: { option: "1", fingerprint: FINGERPRINT } }]);
	expect(faux.state.callCount).toBe(0);
});

test("at summary, a decision item whose agent moved past its prompt is dropped before the summary", async () => {
	const { faux, agents, api, held, settle, advance } = await itemCore("summary");
	faux.setResponses([fauxAssistantMessage("不該有摘要")]);

	agents.emitForeign(PANE, BLOCKED, 10);
	await settle();
	await vi.waitFor(async () => expect(await held()).toHaveLength(1));
	agents.emitForeign(PANE, { state: "working" }, 11);
	await settle();

	advance(31 * MIN);
	await vi.waitFor(async () => expect(await held()).toEqual([]));
	await pause();
	expect(api.sent).toEqual([]);
	expect(faux.state.callCount).toBe(0);
});

test("at instant, a decision item is pushed at once with its buttons, ringing", async () => {
	const { faux, agents, api, settle } = await itemCore("instant");

	agents.emitForeign(PANE, BLOCKED, 10);
	await settle();
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	expect(api.sent[0]).toMatchObject({ text: ITEM, reply_markup: KEYBOARD });
	expect(api.sent[0]).not.toHaveProperty("disable_notification");
	expect(faux.state.callCount).toBe(0);
});

const refusals: [string, (agents: FakeAgentPort) => void, string][] = [
	[
		"no longer blocked",
		(agents) => {
			agents.foreign[0] = { agent: { ...PANE, status: { state: "working" } } };
		},
		"未送出：agent 已經不在等回答",
	],
	[
		"blocked on another prompt",
		(agents) => {
			agents.foreign[0] = { agent: { ...PANE, status: { ...BLOCKED, fingerprint: "fedcba9876543210" } } };
		},
		"未送出：提示已經變了",
	],
	[
		"at an auth prompt",
		(agents) => {
			agents.foreign[0] = { agent: { ...PANE, status: { state: "blocked", kind: "auth", msg: "login" } } };
		},
		"未送出：憑證要你親自處理",
	],
	[
		"gone",
		(agents) => {
			agents.foreign.length = 0;
		},
		"未送出：這個 agent 已經不在了",
	],
];

test.each(refusals)(
	"a press on an item whose agent is %s is refused with its text, and nothing is sent",
	async (_name, change, text) => {
		const { agents, api, settle } = await itemCore("instant");
		agents.emitForeign(PANE, BLOCKED, 10);
		await settle();
		await vi.waitFor(() => expect(api.sent).toHaveLength(1));

		change(agents);
		api.press(`fa/1/${FINGERPRINT}/${KEY}`, CHAT);
		await vi.waitFor(() => expect(api.calls.at(-1)?.params.reply_markup).toEqual(chosen(text)));
		expect(agents.foreignResponses).toEqual([]);
	},
);

test("a press the agent side cannot read the screen for is refused as unreadable", async () => {
	const { agents, api, settle } = await itemCore("instant");
	agents.emitForeign(PANE, BLOCKED, 10);
	await settle();
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));

	const refusal: AnswerRefusal = "unreadable";
	const respondForeign = vi.spyOn(agents, "respondForeign").mockResolvedValue({ sent: false, refusal });
	api.press(`fa/2/${FINGERPRINT}/${KEY}`, CHAT);
	await vi.waitFor(() =>
		expect(api.calls.at(-1)?.params.reply_markup).toEqual(
			chosen("未送出：畫面讀不出選項，或游標停不到選項上，可以再按一次"),
		),
	);
	expect(respondForeign.mock.calls).toEqual([[ID, { option: "2", fingerprint: FINGERPRINT }]]);
});

test("respondForeign sends once by key; after it went, a press elsewhere is refused, and an unknown key is gone", async () => {
	const { agents, human, settle } = await itemCore("instant");
	agents.emitForeign(PANE, BLOCKED, 10);
	await settle();

	const answer = { option: "1", fingerprint: FINGERPRINT };
	expect(await human.respondForeign(KEY, answer)).toEqual({ sent: true });
	expect(await human.respondForeign(KEY, answer)).toEqual({ sent: false, refusal: "not_blocked" });
	expect(await human.respondForeign(foreignKey("block:other"), answer)).toEqual({ sent: false, refusal: "gone" });
	expect(agents.foreignResponses).toEqual([{ id: ID, answer }]);
});

test("promptGone reads a decision item by its choices: gone once the prompt told for its agent is another", () => {
	const choices = { foreign: ID, key: KEY, fingerprint: FINGERPRINT, options: [] };
	const told = { [ID]: { fingerprint: FINGERPRINT, msg: "m" } };
	expect(promptGone({ choices }, [], told)).toBe(false);
	expect(promptGone({ choices }, [], { [ID]: { fingerprint: "fedcba9876543210", msg: "m" } })).toBe(true);
	expect(promptGone({ choices }, [], {})).toBe(true);
});
