import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, expect, test, vi } from "vitest";
import { FakeAgentPort } from "../src/adapters/fake-agent/index.ts";
import { FakeBotApi } from "../src/adapters/fake-telegram/index.ts";
import { runTelegram } from "../src/adapters/telegram/index.ts";
import { HUMAN_CHOSEN, HUMAN_TYPED, type Job } from "../src/core/domain/dispatch.ts";
import { Questions } from "../src/core/extensions/ask/index.ts";
import { eventBridge, JOB_DONE } from "../src/core/extensions/dispatch/bridge.ts";
import { foreignBridge } from "../src/core/extensions/dispatch/foreign.ts";
import { Dispatches, dispatchExtension } from "../src/core/extensions/dispatch/index.ts";
import { promptItems } from "../src/core/extensions/dispatch/item.ts";
import { openHarness } from "../src/core/harness.ts";
import { openHumanPort } from "../src/core/human-port.ts";
import { NOTICE } from "../src/core/notice.ts";
import { openItemMessages, openOutbox } from "../src/core/outbox.ts";
import {
	type AgentState,
	type Answer,
	type AnswerOptions,
	type AnswerOutcome,
	PromptRefused,
} from "../src/ports/agent.ts";

const context = BACKGROUND_CONTEXT;
const TOKEN = "123:test";
const CHAT = 42;
const TELEGRAM = "chat.telegram";
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

const pause = () => new Promise((resolve) => setTimeout(resolve, 200));

const PERMISSION: AgentState = {
	state: "blocked",
	kind: "permission",
	msg: "Bash command\ntouch probe.txt\n1. Yes\n2. Yes, and don't ask again\n3. No, and tell Claude what to do differently (esc)",
	fingerprint: "0123456789abcdef",
	options: [
		{ id: "1", label: "Yes" },
		{ id: "2", label: "Yes, and don't ask again" },
		{ id: "3", label: "No, and tell Claude what to do differently (esc)" },
	],
};
const NO = "No, and tell Claude what to do differently (esc)";
// What AskUserQuestion shows: no option says no.
const QUESTION: AgentState = {
	state: "blocked",
	kind: "question",
	msg: "Which database?\n1. Postgres\n2. SQLite",
	fingerprint: "fedcba9876543210",
	options: [
		{ id: "1", label: "Postgres" },
		{ id: "2", label: "SQLite" },
	],
};
const ID = `block:${randomUUID()}`;
const PANE = { id: ID, session: "pm-review", label: "Window 2" };

/**
 * An agent side whose claude takes a prompt only at rest, as rex's does, and whose turn ends at a press on the option
 * that says no, as claude's does on rex: the agent turns idle a moment after it. `calls` keeps every answer and prompt,
 * a job's or a foreign agent's, in the order they came.
 */
class RexLike extends FakeAgentPort {
	readonly calls: string[] = [];
	readonly states = new Map<string, AgentState["state"]>();
	/** How long after a no the agent is at rest; never when undefined, as an agent whose turn goes on. */
	restAfterNo: number | undefined = 100;

	override emit(agent: string, status: AgentState, seq?: number): void {
		this.states.set(agent, status.state);
		super.emit(agent, status, seq);
	}

	override async respond(agent: string, answer: Answer, options?: AnswerOptions): Promise<AnswerOutcome> {
		const outcome = await super.respond(agent, answer, options);
		if (outcome.sent) this.calls.push(`respond ${agent} ${answer.option}`);
		if (outcome.sent && answer.option === "3" && this.restAfterNo !== undefined)
			setTimeout(() => this.emit(agent, { state: "idle" }), this.restAfterNo);
		return outcome;
	}

	/** A prompt that never returns once typed, as one whose send hangs. */
	hangPrompt = false;
	/** Refuses the next prompt as busy, as an agent that began a turn after the last look. */
	busyOnce = false;

	override async prompt(agent: string, text: string): Promise<void> {
		const state = this.states.get(agent);
		if (this.busyOnce) {
			this.busyOnce = false;
			throw new PromptRefused(`rex agent ${agent} began a turn`, { busy: true });
		}
		if (state !== "idle" && state !== "done")
			throw new PromptRefused(`rex agent ${agent} is ${state}: a prompt goes only to idle or done`, { busy: true });
		this.calls.push(`prompt ${agent} ${text}`);
		if (this.hangPrompt) await new Promise(() => {});
		await super.prompt(agent, text);
	}

	override async respondForeign(id: string, answer: Answer, options?: AnswerOptions): Promise<AnswerOutcome> {
		const outcome = await super.respondForeign(id, answer, options);
		if (outcome.sent) this.calls.push(`respondForeign ${answer.option}`);
		const found = this.foreign.find(({ agent }) => agent.id === id);
		if (outcome.sent && answer.option === "3" && found !== undefined && this.restAfterNo !== undefined)
			setTimeout(() => {
				found.agent = { ...found.agent, status: { state: "idle" } };
			}, this.restAfterNo);
		return outcome;
	}

	/** How many of the next listings fail, as a rex server that resets the connection. */
	failListings = 0;

	override async listForeign() {
		if (this.failListings > 0) {
			this.failListings -= 1;
			throw new Error("rex: connection reset");
		}
		return super.listForeign();
	}

	override async promptForeign(id: string, text: string): Promise<void> {
		await super.promptForeign(id, text);
		this.calls.push(`promptForeign ${text}`);
	}
}

async function database() {
	const directory = await mkdtemp(join(tmpdir(), "soma-reply-"));
	cleanup.push(() => rm(directory, { recursive: true, force: true }));
	return join(directory, "soma.sqlite");
}

async function bot() {
	const api = new FakeBotApi(TOKEN);
	const apiBase = await api.listen();
	cleanup.push(() => api.close());
	return { api, apiBase };
}

/**
 * One soma process over `db`, the human answering prompts, with job card-a recorded working: the event bridge with its
 * decision items, the foreign bridge, and Telegram against `apiBase` with its outbox and item messages in the db. Each
 * judgement recommends option 1. `stop` ends it as a restart would.
 */
async function soma(db: string, agents: RexLike, apiBase: string, ready?: Promise<void>) {
	const faux = fauxProvider();
	faux.setResponses(Array.from({ length: 5 }, () => fauxAssistantMessage("好。")));
	const models = createModels();
	models.setProvider(faux.provider);
	const judge = async () => '{"option": "1", "reason": "只是建立一個空檔案。"}';
	const items = promptItems(agents, judge);
	const harness = await openHarness(
		db,
		[dispatchExtension(agents, async (_repo, card) => `# ${card}`, undefined, "human"), items.extension],
		context,
		{ models },
	);
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	await root.commit(async (tx) => {
		const doc = await tx.doc(Dispatches, root.id);
		if (doc.jobs.length > 0) return;
		const job: Job = { card: "card-a", agent: "card-a", sessionId: "s", status: { state: "working" }, decisions: [] };
		doc.jobs.push(job);
	}, context);
	harness.resume();
	const human = await openHumanPort(harness, root, agents, context, {
		replyPollMs: 20,
		...(ready !== undefined && { ready }),
	});
	const bridge = eventBridge(root, agents, context, items);
	const handled: Promise<void>[] = [];
	const unlisten = agents.onStatus((event) => handled.push(bridge.handle(event)));
	const foreign = foreignBridge(root, agents, context, { judge });
	const unlistenForeign = agents.onForeignStatus((event) => handled.push(foreign.handle(event)));
	const controller = new AbortController();
	const running = runTelegram({
		human,
		token: TOKEN,
		chatId: CHAT,
		apiBase,
		signal: controller.signal,
		outbox: openOutbox(root, TELEGRAM, context),
		items: openItemMessages(root, TELEGRAM, context),
	});
	let stopped = false;
	const stop = async () => {
		if (stopped) return;
		stopped = true;
		controller.abort();
		await running;
		unlisten();
		unlistenForeign();
		foreign.stop();
		await human.close();
		await harness.close(context);
	};
	/** Ends it as a crash would: the db goes first, so nothing in flight records its end. */
	const crash = async () => {
		stopped = true;
		unlisten();
		unlistenForeign();
		foreign.stop();
		await harness.close(context);
		controller.abort();
		await running;
		await human.close().catch(() => {});
	};
	cleanup.push(stop);
	return {
		root,
		stop,
		crash,
		/** Every status handled and every item judged and told. */
		settle: async () => {
			await Promise.all(handled);
			await vi.waitFor(async () => {
				const { items: tasks } = await root.commit((tx) => tx.scanTasks({ kind: "soma.dispatch.item" }, 100), context);
				expect(tasks.every((task) => task.state.status === "terminal")).toBe(true);
			});
		},
		job: async () => (await harness.snapshot(Dispatches, root.id, context))?.jobs.find((job) => job.card === "card-a"),
		questions: async () => (await harness.snapshot(Questions, root.id, context))?.questions ?? {},
		/** What reached the root besides notices and recorded turns: inputs and their rounds' entries, and the rounds. */
		rootInputs: async () => ({
			entries: (await root.entries({ order: "ascending" }, 1000, undefined, context)).items
				.filter((entry) => entry.kind !== NOTICE && entry.kind !== JOB_DONE)
				.map((entry) => entry.kind),
			rounds: faux.state.callCount,
		}),
		/** The inputs from the chat the root holds. */
		chatInputs: async () =>
			(await root.entries({ order: "ascending" }, 1000, undefined, context)).items.filter(
				(entry) => entry.kind === TELEGRAM,
			).length,
	};
}

const NONE = { entries: [], rounds: 0 };
const chosen = (text: string) => ({ inline_keyboard: [[{ text, disabled: {} }]] });
/** The message id Telegram gave the `index`th message sent. */
const idOf = (api: FakeBotApi, index: number) => api.receipts[index]?.message_id ?? -1;
/** The last edit of message `messageId`'s buttons. */
const buttonsOf = (api: FakeBotApi, messageId: number) =>
	api.calls.findLast((call) => call.method === "editMessageReplyMarkup" && call.params.message_id === messageId)?.params
		.reply_markup;

/** A soma whose job card-a is blocked on `status`, its decision item sent to the chat as message 0. */
async function blockedJob(status: AgentState = PERMISSION) {
	const db = await database();
	const agents = new RexLike();
	const { api, apiBase } = await bot();
	const run = await soma(db, agents, apiBase);
	agents.emit("card-a", status);
	await run.settle();
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	return { db, agents, api, apiBase, run, item: idOf(api, 0) };
}

/** A soma with the foreign agent blocked on `status`, its decision item sent to the chat as message 0. */
async function blockedForeign(status: AgentState = PERMISSION) {
	const agents = new RexLike();
	const { api, apiBase } = await bot();
	const run = await soma(await database(), agents, apiBase);
	agents.emitForeign(PANE, status, 10);
	await run.settle();
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	return { agents, api, run, item: idOf(api, 0) };
}

test("a reply of an option's number to a job's item presses that option as a press would, and tells the chat", async () => {
	const { agents, api, run, item } = await blockedJob();
	expect(api.sent[0]?.reply_markup?.inline_keyboard.flat().map(({ text }) => text)).toEqual([
		"建議：Yes",
		"Yes, and don't ask again",
		NO,
	]);

	const reply = api.deliver("2", CHAT, item);
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	expect(api.sent[1]).toMatchObject({ text: "已選：Yes, and don't ask again", reply_to: reply.message.message_id });
	expect(agents.responses).toEqual([{ agent: "card-a", answer: { option: "2", fingerprint: PERMISSION.fingerprint } }]);
	expect(buttonsOf(api, item)).toEqual(chosen("已選：Yes, and don't ask again"));
	expect((await run.job())?.decisions.at(-1)).toMatchObject({ action: "answered", option: "2", reason: HUMAN_CHOSEN });
	expect(agents.prompts).toEqual([]);
	expect(await run.rootInputs()).toEqual(NONE);
});

test("a reply of an option's number or its exact label to a foreign agent's item presses that option", async () => {
	const { agents, api, run, item } = await blockedForeign();

	const reply = api.deliver(" 1 ", CHAT, item);
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	expect(api.sent[1]).toMatchObject({ text: "已選：建議：Yes", reply_to: reply.message.message_id });
	expect(agents.foreignResponses).toEqual([{ id: ID, answer: { option: "1", fingerprint: PERMISSION.fingerprint } }]);
	expect(buttonsOf(api, item)).toEqual(chosen("已選：建議：Yes"));

	// A new prompt, answered by the label its button shows without the recommendation's mark.
	agents.emitForeign(PANE, { ...PERMISSION, fingerprint: "1111111111111111" }, 11);
	await run.settle();
	await vi.waitFor(() => expect(api.sent).toHaveLength(3));
	api.deliver("Yes", CHAT, idOf(api, 2));
	await vi.waitFor(() => expect(api.sent).toHaveLength(4));
	expect(api.sent[3]?.text).toBe("已選：建議：Yes");
	expect(agents.foreignResponses.at(-1)).toEqual({ id: ID, answer: { option: "1", fingerprint: "1111111111111111" } });
	expect(agents.foreignPrompts).toEqual([]);
	expect(await run.rootInputs()).toEqual(NONE);
});

test("a label in another case or with its mark presses that button; a number that is no button's position sends nothing", async () => {
	const { agents, api, run, item } = await blockedJob();

	const wrong = api.deliver("4", CHAT, item);
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	expect(api.sent[1]).toMatchObject({ text: "未送出：這個項目只有 1 到 3 號按鈕", reply_to: wrong.message.message_id });
	expect(agents.calls).toEqual([]);
	// Its buttons stay, for a press or another reply.
	expect(buttonsOf(api, item)).toBeUndefined();

	api.deliver(" 建議：YES ", CHAT, item);
	await vi.waitFor(() => expect(api.sent).toHaveLength(3));
	expect(api.sent[2]?.text).toBe("已選：建議：Yes");
	expect(agents.calls).toEqual(["respond card-a 1"]);
	expect(await run.rootInputs()).toEqual(NONE);
});

test("free text in reply to a job's blocked item presses its no, then sends the text once the agent takes input", async () => {
	const { agents, api, run, item } = await blockedJob();

	const reply = api.deliver("改成只讀 README，不要建檔", CHAT, item);
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	expect(api.sent[1]).toMatchObject({ text: `已選：${NO}，並送出你的回覆`, reply_to: reply.message.message_id });
	expect(agents.calls).toEqual(["respond card-a 3", "prompt card-a 改成只讀 README，不要建檔"]);
	// The no ends the agent's turn, so the text is the next thing it sees, whatever agent side it runs on.
	expect(agents.responses).toEqual([
		{ agent: "card-a", answer: { option: "3", fingerprint: PERMISSION.fingerprint }, endTurn: true },
	]);
	expect(buttonsOf(api, item)).toEqual(chosen(`已選：${NO}`));
	expect((await run.job())?.decisions.slice(-2)).toEqual([
		expect.objectContaining({ action: "answered", option: "3", reason: HUMAN_CHOSEN }),
		expect.objectContaining({ action: "replied", text: "改成只讀 README，不要建檔", reason: HUMAN_TYPED }),
	]);
	expect(await run.rootInputs()).toEqual(NONE);
});

test("free text in reply to a foreign agent's blocked item presses its no, then sends the text once it takes input", async () => {
	const { agents, api, run, item } = await blockedForeign();

	api.deliver("先別建檔，告訴我你要做什麼", CHAT, item);
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	expect(api.sent[1]?.text).toBe(`已選：${NO}，並送出你的回覆`);
	expect(agents.calls).toEqual(["respondForeign 3", "promptForeign 先別建檔，告訴我你要做什麼"]);
	expect(agents.foreignResponses).toEqual([
		{ id: ID, answer: { option: "3", fingerprint: PERMISSION.fingerprint }, endTurn: true },
	]);
	expect(await run.rootInputs()).toEqual(NONE);
});

/** The chat's reply to the human's message `messageId`, once there is one. */
const answerTo = async (api: FakeBotApi, messageId: number, timeout = 2_000) => {
	await vi.waitFor(() => expect(api.sent.some((sent) => sent.reply_to === messageId)).toBe(true), { timeout });
	return api.sent.filter((sent) => sent.reply_to === messageId);
};

test("the text waits off the update loop for as long as the agent works, and goes once it takes input", async () => {
	const { agents, api, run, item } = await blockedJob();
	agents.restAfterNo = undefined;

	const reply = api.deliver("改做別的", CHAT, item);
	await vi.waitFor(() => expect(agents.calls).toEqual(["respond card-a 3"]));
	// Told received, and the no on the item's buttons, while the text waits.
	await vi.waitFor(() => expect(api.reactions).toContainEqual({ message_id: reply.message.message_id, emoji: "👀" }));
	expect(buttonsOf(api, item)).toEqual(chosen(`已選：${NO}`));
	// Other updates go on meanwhile.
	api.deliver("你好", CHAT);
	await vi.waitFor(async () => expect(await run.chatInputs()).toBe(1), { timeout: 1_000 });
	await pause();
	expect(api.sent.some((sent) => sent.reply_to === reply.message.message_id)).toBe(false);

	// Seen at rest, it still refuses the first try as busy, which typed nothing: the text goes at a later one.
	agents.busyOnce = true;
	agents.emit("card-a", { state: "idle" });
	expect(await answerTo(api, reply.message.message_id)).toMatchObject([{ text: `已選：${NO}，並送出你的回覆` }]);
	expect(agents.busyOnce).toBe(false);
	expect(agents.calls).toEqual(["respond card-a 3", "prompt card-a 改做別的"]);
});

test("a look at the agent that fails while the text waits is tried again, and the text still goes", async () => {
	const { agents, api, run, item } = await blockedForeign();
	agents.restAfterNo = undefined;
	const reply = api.deliver("先別建檔", CHAT, item);
	await vi.waitFor(() => expect(agents.calls).toEqual(["respondForeign 3"]));

	agents.failListings = 2;
	await vi.waitFor(() => expect(agents.failListings).toBe(0));
	const found = agents.foreign.find(({ agent }) => agent.id === ID);
	if (found !== undefined) found.agent = { ...found.agent, status: { state: "idle" } };
	expect(await answerTo(api, reply.message.message_id)).toMatchObject([{ text: `已選：${NO}，並送出你的回覆` }]);
	expect(agents.calls).toEqual(["respondForeign 3", "promptForeign 先別建檔"]);
	expect(await run.rootInputs()).toEqual(NONE);
});

test("a stop is not held by a text waiting for its agent", async () => {
	const { agents, api, run, item } = await blockedJob();
	agents.restAfterNo = undefined;
	api.deliver("改做別的", CHAT, item);
	await vi.waitFor(() => expect(agents.calls).toEqual(["respond card-a 3"]));

	const started = Date.now();
	await run.stop();
	expect(Date.now() - started).toBeLessThan(1_000);
});

test("after the no, an agent on another prompt or gone gets no text, and the chat is told the no went and why", async () => {
	const { agents, api, item } = await blockedJob();
	agents.restAfterNo = undefined;
	const reply = api.deliver("改做別的", CHAT, item);
	await vi.waitFor(() => expect(agents.calls).toEqual(["respond card-a 3"]));
	agents.emit("card-a", { ...PERMISSION, fingerprint: "2222222222222222" });
	expect(await answerTo(api, reply.message.message_id)).toMatchObject([
		{ text: `已選：${NO}，但agent 停在另一個提示上，沒有接收輸入，你的回覆未送出` },
	]);

	const foreign = await blockedForeign();
	foreign.agents.restAfterNo = undefined;
	const other = foreign.api.deliver("改做別的", CHAT, foreign.item);
	await vi.waitFor(() => expect(foreign.agents.calls).toEqual(["respondForeign 3"]));
	foreign.agents.foreign.length = 0;
	expect(await answerTo(foreign.api, other.message.message_id)).toMatchObject([
		{ text: `已選：${NO}，但agent 已經不在了，你的回覆未送出` },
	]);
	expect([...agents.calls, ...foreign.agents.calls]).toEqual(["respond card-a 3", "respondForeign 3"]);
});

test("free text in reply to a prompt with no option that says no sends nothing and says why", async () => {
	const { agents, api, run, item } = await blockedJob(QUESTION);

	api.deliver("用 MySQL", CHAT, item);
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	expect(api.sent[1]?.text).toBe(
		"未送出：這個提示沒有表示「不」的選項；要選哪個，回覆按鈕的編號或文字，或到 agent 的畫面回答",
	);
	expect(agents.calls).toEqual([]);
	// Its buttons stay, for a press.
	expect(buttonsOf(api, item)).toBeUndefined();
	expect(await run.rootInputs()).toEqual(NONE);
});

/** A soma whose job card-a ended a turn with `reply`, its notice sent to the chat as message 0. */
async function askingJob(reply: string) {
	const agents = new RexLike();
	const { api, apiBase } = await bot();
	const run = await soma(await database(), agents, apiBase);
	agents.emit("card-a", { state: "working" });
	agents.finish("card-a", reply);
	await run.settle();
	await vi.waitFor(() => expect(api.sent).toHaveLength(1));
	return { agents, api, run, item: idOf(api, 0) };
}

test("a reply to a job's 需要你 question that lists options goes to the job as its next prompt, and a press after it is refused", async () => {
	const { agents, api, run, item } = await askingJob("結果：需要你\n選 A 還是 B？\n選項：\n1. A\n2. B");
	const data = api.sent[0]?.reply_markup?.inline_keyboard[0]?.[0]?.callback_data ?? "";

	api.deliver("兩個都不要，改用 C", CHAT, item);
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	expect(api.sent[1]?.text).toBe("已送出你的回覆");
	expect(agents.prompts).toEqual([{ agent: "card-a", text: "兩個都不要，改用 C" }]);
	await vi.waitFor(() => expect(buttonsOf(api, item)).toEqual(chosen("已選：兩個都不要，改用 C")));
	expect((await run.job())?.decisions.at(-1)).toMatchObject({
		action: "replied",
		text: "兩個都不要，改用 C",
		reason: HUMAN_TYPED,
	});

	// From a client that still shows the buttons: the question is settled on the reply.
	const press = api.press(data, CHAT, item + 100);
	await vi.waitFor(() =>
		expect(api.calls).toContainEqual({
			method: "answerCallbackQuery",
			params: { callback_query_id: press.callback_query.id, text: "已選：兩個都不要，改用 C" },
		}),
	);
	expect(agents.prompts).toHaveLength(1);
	expect(await run.rootInputs()).toEqual(NONE);
});

test("a reply to a job's 需要你 question without options goes as its next prompt, and is refused once the job moved on", async () => {
	const { agents, api, run, item } = await askingJob("結果：需要你\n要用哪個 server？");
	expect(api.sent[0]?.reply_markup).toBeUndefined();

	// Unanswered, the job moves on to another turn, prompted at its pane, which asks again.
	agents.emit("card-a", { state: "working" });
	agents.finish("card-a", "結果：需要你\n要部署到哪裡？");
	await run.settle();
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));

	api.deliver("用 staging", CHAT, item);
	await vi.waitFor(() => expect(api.sent).toHaveLength(3));
	expect(api.sent[2]?.text).toBe("未送出：這個項目已經不在等回答了");
	api.deliver("部署到 staging", CHAT, idOf(api, 1));
	await vi.waitFor(() => expect(api.sent).toHaveLength(4));
	expect(api.sent[3]?.text).toBe("已送出你的回覆");
	expect(agents.prompts).toEqual([{ agent: "card-a", text: "部署到 staging" }]);
	expect(Object.values(await run.questions())).toEqual([
		expect.not.objectContaining({ replied: expect.anything() }),
		expect.objectContaining({ options: [], replied: "部署到 staging" }),
	]);
	expect((await run.job())?.decisions.at(-1)).toMatchObject({ action: "replied", text: "部署到 staging" });
	expect(await run.rootInputs()).toEqual(NONE);
});

test("a reply to an item whose agent no longer waits on it sends nothing and says so", async () => {
	const { agents, api, run, item } = await blockedJob();
	// Answered at its pane: the agent works on.
	agents.emit("card-a", { state: "working" });
	await run.settle();

	api.deliver("1", CHAT, item);
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	expect(api.sent[1]?.text).toBe("未送出：這個項目已經不在等回答了");
	api.deliver("別做了", CHAT, item);
	await vi.waitFor(() => expect(api.sent).toHaveLength(3));
	expect(api.sent[2]?.text).toBe("未送出：這個項目已經不在等回答了");
	expect(agents.calls).toEqual([]);
	expect(await run.rootInputs()).toEqual(NONE);
});

test("a reply to any other message, and a message that replies to nothing, are inputs as before", async () => {
	const { agents, api, run } = await blockedJob();
	const plain = api.deliver("你好", CHAT);
	await vi.waitFor(async () => expect(await run.chatInputs()).toBe(1));
	// The answer to it is message 1, which carries no item.
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	api.deliver("3", CHAT, idOf(api, 1));
	api.deliver("2", CHAT, plain.message.message_id);
	await vi.waitFor(async () => expect(await run.chatInputs()).toBe(3));
	await pause();
	expect(agents.calls).toEqual([]);
});

test("the same reply delivered again after a restart sends nothing twice, and tells the first outcome again", async () => {
	const { db, agents, api, apiBase, run, item } = await blockedJob();

	const reply = api.deliver("不要建檔", CHAT, item);
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	await run.stop();

	api.redeliver(reply);
	const again = await soma(db, agents, apiBase);
	await vi.waitFor(() => expect(api.sent).toHaveLength(3));
	expect(api.sent[2]).toMatchObject({ text: `已選：${NO}，並送出你的回覆`, reply_to: reply.message.message_id });
	expect(agents.calls).toEqual(["respond card-a 3", "prompt card-a 不要建檔"]);
	expect(await again.rootInputs()).toEqual(NONE);
});

test("a text a crash left waiting is sent by the next start once its agent takes input, once", async () => {
	const { db, agents, api, apiBase, run, item } = await blockedJob();
	agents.restAfterNo = undefined;
	const reply = api.deliver("不要建檔", CHAT, item);
	await vi.waitFor(() => expect(api.reactions).toContainEqual({ message_id: reply.message.message_id, emoji: "👀" }));
	// The next poll confirmed the update, so it is not delivered again: only the db holds the text.
	await pause();
	await run.crash();

	// The job's status is the one from before the restart until the reconcile: the text waits for it.
	let reconciled = () => {};
	const again = await soma(db, agents, apiBase, new Promise<void>((resolve) => (reconciled = resolve)));
	agents.emit("card-a", { state: "idle" });
	await pause();
	expect(agents.calls).toEqual(["respond card-a 3"]);
	reconciled();
	expect(await answerTo(api, reply.message.message_id)).toMatchObject([{ text: `已選：${NO}，並送出你的回覆` }]);
	await pause();
	expect(agents.calls).toEqual(["respond card-a 3", "prompt card-a 不要建檔"]);
	expect(await again.rootInputs()).toEqual(NONE);
});

test("a text a crash cut short while it may have been typing is told unsure by the next start, and not sent again", async () => {
	const { db, agents, api, apiBase, run, item } = await blockedJob();
	agents.hangPrompt = true;
	const reply = api.deliver("不要建檔", CHAT, item);
	await vi.waitFor(() => expect(agents.calls).toEqual(["respond card-a 3", "prompt card-a 不要建檔"]));
	await run.crash();
	agents.hangPrompt = false;

	api.redeliver(reply);
	await soma(db, agents, apiBase);
	await answerTo(api, reply.message.message_id);
	await pause();
	// The update delivered again may find the outcome recorded and tell it once more: never anything else.
	const told = api.sent.filter((sent) => sent.reply_to === reply.message.message_id).map(({ text }) => text);
	expect(new Set(told)).toEqual(new Set([`已選：${NO}，但不確定你的回覆有沒有送出：出錯了，請到 agent 的畫面確認`]));
	expect(agents.calls).toEqual(["respond card-a 3", "prompt card-a 不要建檔"]);
});

test("a restart between the item and the reply still finds the item: the reply reaches its agent", async () => {
	const { db, agents, api, apiBase, run, item } = await blockedJob();
	await run.stop();

	const again = await soma(db, agents, apiBase);
	api.deliver("3", CHAT, item);
	await vi.waitFor(() => expect(api.sent).toHaveLength(2));
	expect(api.sent[1]?.text).toBe(`已選：${NO}`);
	expect(agents.calls).toEqual(["respond card-a 3"]);
	expect(await again.rootInputs()).toEqual(NONE);
});

test("a reply to an item from another chat is ignored", async () => {
	const { agents, api, run, item } = await blockedJob();
	api.deliver("1", CHAT + 1, item);
	await pause();
	expect(api.sent).toHaveLength(1);
	expect(agents.calls).toEqual([]);
	expect(await run.rootInputs()).toEqual(NONE);
});
