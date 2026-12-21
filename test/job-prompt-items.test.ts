import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { Conversation, Harness, Tx } from "@earendil-works/pi-durable";
import { afterEach, expect, test, vi } from "vitest";
import { FakeAgentPort } from "../src/adapters/fake-agent/index.ts";
import { HUMAN_CHOSEN, type Job } from "../src/core/domain/dispatch.ts";
import { type JudgementInput, judgementPrompt, TICKET_RULE } from "../src/core/domain/foreign.ts";
import { AGENT_BLOCKED, eventBridge, JOB_DONE, reconcileDispatches } from "../src/core/extensions/dispatch/bridge.ts";
import { NO_RECOMMENDATION } from "../src/core/extensions/dispatch/foreign.ts";
import { answerJob, Dispatches, dispatchExtension, RELAY_ONLY } from "../src/core/extensions/dispatch/index.ts";
import { HUMAN_ANSWERS, promptItems } from "../src/core/extensions/dispatch/item.ts";
import { openHarness } from "../src/core/harness.ts";
import { openHumanPort } from "../src/core/human-port.ts";
import { NOTICE } from "../src/core/notice.ts";
import type { AgentState } from "../src/ports/agent.ts";

const context = BACKGROUND_CONTEXT;
const open: Harness[] = [];
const directories: string[] = [];
afterEach(async () => {
	for (const harness of open.splice(0)) await harness.close(context);
	for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function database() {
	const directory = await mkdtemp(join(tmpdir(), "soma-items-"));
	directories.push(directory);
	return join(directory, "soma.sqlite");
}

const options = [
	{ id: "1", label: "Yes" },
	{ id: "2", label: "Yes, and don't ask again" },
	{ id: "3", label: "No" },
];
const prompt = {
	state: "blocked",
	kind: "permission",
	msg: "Bash command\nrm -rf build\n1. Yes\n2. Yes, and don't ask again\n3. No",
	fingerprint: "f00d",
	options,
} as const satisfies AgentState;
const NO = '{"option": "3", "reason": "會刪掉整個目錄，不是它的任務該做的事。"}';

/** The judge a core is given: each call is recorded with what it read, and answered by `answer`. */
type Answer = (input: JudgementInput, signal: AbortSignal) => Promise<string>;

/**
 * One core process over `db`, the human answering prompts, with card-a (and card-b) recorded working; `ticket` makes
 * card-a a ticket job. The faux root model's call count is every root round.
 */
async function core(
	db: string,
	agents: FakeAgentPort,
	answer: Answer,
	{ ticket = false, judgeMs = 5_000, ready }: { ticket?: boolean; judgeMs?: number; ready?: Promise<void> } = {},
) {
	const faux = fauxProvider();
	faux.setResponses(Array.from({ length: 5 }, () => fauxAssistantMessage("好。")));
	const models = createModels();
	models.setProvider(faux.provider);
	const judged: JudgementInput[] = [];
	const logged: string[] = [];
	const items = promptItems(
		agents,
		(input, signal) => {
			judged.push(input);
			return answer(input, signal);
		},
		{ judgeMs, log: (message) => logged.push(message), ...(ready !== undefined && { ready }) },
	);
	const harness = await openHarness(
		db,
		[dispatchExtension(agents, async (_repo, card) => `# ${card}`, undefined, "human"), items.extension],
		context,
		{ models },
	);
	open.push(harness);
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	await root.commit(async (tx) => {
		const doc = await tx.doc(Dispatches, root.id);
		if (doc.jobs.length > 0) return;
		const job = (card: string): Job => ({
			card,
			agent: card,
			sessionId: `s-${card}`,
			status: { state: "working" },
			repo: "/repo",
			decisions: [],
			toldDecisions: 0,
		});
		doc.jobs.push({ ...job("card-a"), ...(ticket && { ticket: "open a card for the login bug" }) }, job("card-b"));
	}, context);
	harness.resume();
	const bridge = eventBridge(root, agents, context, items);
	const handled: Promise<void>[] = [];
	agents.onStatus((event) => handled.push(bridge.handle(event)));
	const tasks = (kind: string) => root.commit(async (tx) => (await tx.scanTasks({ kind }, 100)).items, context);
	return {
		harness,
		root,
		items,
		bridge,
		judged,
		logged,
		calls: () => faux.state.callCount,
		tasks,
		handled: () => Promise.all(handled),
		/** Every status handled and every item judged and told. */
		settle: async () => {
			await Promise.all(handled);
			await vi.waitFor(async () =>
				expect((await tasks("soma.dispatch.item")).every((task) => task.state.status === "terminal")).toBe(true),
			);
		},
		job: async (card = "card-a") =>
			(await harness.snapshot(Dispatches, root.id, context))?.jobs.find((job) => job.card === card),
		notices: async () =>
			(await root.entries({ order: "ascending" }, 1000, undefined, context)).items
				.filter((entry) => entry.kind === NOTICE)
				.map(
					(entry) => entry.data as { kind: string; class: string; content: string; detail?: string; choices?: unknown },
				),
	};
}

/** No input reached the root: no wake entry, no round, no UndecidedPrompt. */
async function noRootRound(soma: Awaited<ReturnType<typeof core>>) {
	const entries = (await soma.root.entries({}, 1000, undefined, context)).items;
	expect(entries.filter((entry) => entry.kind === AGENT_BLOCKED)).toEqual([]);
	expect(entries.filter((entry) => entry.kind !== NOTICE && entry.kind !== JOB_DONE)).toEqual([]);
	expect(soma.calls()).toBe(0);
	expect(await soma.tasks("soma.dispatch.undecided")).toEqual([]);
}

async function stop(soma: { harness: Harness }) {
	await soma.harness.close(context);
	open.splice(open.indexOf(soma.harness), 1);
}

/** A judge that waits until `release` is called, or until its signal aborts. */
function gated(text = NO) {
	let release = () => {};
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	let entered = () => {};
	const started = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const answer: Answer = async (_input, signal) => {
		entered();
		await Promise.race([
			released,
			new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
		]);
		return text;
	};
	return { answer, release, started };
}

test("a blocked job reaches the human as one decision item, the model's option first with its reason, and no root round", async () => {
	const agents = new FakeAgentPort();
	const soma = await core(await database(), agents, async () => NO);

	agents.finish("card-a", "我要先清掉舊的 build 目錄。");
	agents.emit("card-a", prompt);
	await soma.settle();

	await noRootRound(soma);
	const notices = (await soma.notices()).filter((notice) => notice.kind === "question");
	expect(notices).toEqual([
		{
			kind: "question",
			class: "action",
			content:
				"要你決定：agent card-a（卡片 card-a）在等你核准權限：「Bash command rm -rf build」。\n" +
				"建議選「No」，理由：會刪掉整個目錄，不是它的任務該做的事。",
			detail: expect.stringContaining("我要先清掉舊的 build 目錄。"),
			choices: {
				card: "card-a",
				fingerprint: "f00d",
				options: [
					{ id: "3", label: "建議：No" },
					{ id: "1", label: "Yes" },
					{ id: "2", label: "Yes, and don't ask again" },
				],
			},
			job: { key: "card:card-a", name: "card-a" },
		},
	]);
	expect(notices[0]?.detail).toContain(prompt.msg);
	expect(soma.judged).toEqual([
		{
			where: "agent card-a（卡片 card-a）",
			repo: "/repo",
			kind: "permission",
			screen: prompt.msg,
			options,
			lastReply: "我要先清掉舊的 build 目錄。",
		},
	]);
	expect((await soma.job())?.decisions).toEqual([
		{ at: expect.any(String), kind: "permission", action: "escalated", reason: `${HUMAN_ANSWERS}（模型建議選「No」）` },
	]);

	// The press answers the job through HumanPort.respond, as escalate's buttons do.
	const human = await openHumanPort(soma.harness, soma.root, agents, context);
	expect(await human.respond("card-a", { option: "3", fingerprint: "f00d" })).toEqual({ sent: true });
	await human.close();
	expect(agents.responses).toEqual([{ agent: "card-a", answer: { option: "3", fingerprint: "f00d" } }]);
	expect((await soma.job())?.decisions.at(-1)).toMatchObject({ action: "answered", option: "3", reason: HUMAN_CHOSEN });
	await soma.settle();
	expect(soma.calls()).toBe(0);
});

test.each([
	["fails", async () => Promise.reject(new Error("overloaded")), "overloaded"],
	["answers no JSON", async () => "選 No 吧", "no recommendation"],
	["names no option on screen", async () => '{"option": "9", "reason": "不存在的選項。"}', "no recommendation"],
	["answers in English", async () => '{"option": "3", "reason": "It deletes a directory."}', "no recommendation"],
	[
		"times out",
		(_input: JudgementInput, signal: AbortSignal) => gated().answer(_input, signal),
		"timed out after 50 ms",
	],
] as const)(
	"a judgement that %s gives the item with the fallback line and the options in screen order",
	async (_name, answer, log) => {
		const agents = new FakeAgentPort();
		const soma = await core(await database(), agents, answer, { judgeMs: 50 });

		agents.emit("card-a", prompt);
		await soma.settle();

		await noRootRound(soma);
		const items = (await soma.notices()).filter((notice) => notice.kind === "question");
		expect(items).toEqual([
			expect.objectContaining({
				content: `要你決定：agent card-a（卡片 card-a）在等你核准權限：「Bash command rm -rf build」。\n${NO_RECOMMENDATION}`,
				choices: { card: "card-a", fingerprint: "f00d", options },
			}),
		]);
		expect(soma.logged).toEqual([expect.stringContaining(log)]);
		expect((await soma.job())?.decisions).toEqual([
			{ at: expect.any(String), kind: "permission", action: "escalated", reason: HUMAN_ANSWERS },
		]);
	},
);

test("a ticket job's judgement is told the ticket rule, and another job's is not", async () => {
	const agents = new FakeAgentPort();
	const soma = await core(await database(), agents, async () => NO, { ticket: true });

	agents.emit("card-a", { ...prompt, msg: "Edit file\nsrc/main.ts\n1. Yes\n2. Yes, and don't ask again\n3. No" });
	agents.emit("card-b", prompt);
	await soma.settle();

	expect(soma.judged).toHaveLength(2);
	expect(soma.judged.find((input) => input.where.includes("card-a"))?.rule).toBe(TICKET_RULE);
	expect(soma.judged.find((input) => input.where.includes("card-b"))).not.toHaveProperty("rule");
	// What the model reads: the rule, and the option that says no is what it is told to favour.
	const { user } = judgementPrompt(soma.judged.find((input) => input.where.includes("card-a")) as JudgementInput);
	expect(user).toContain(`The agent's rule, which your recommendation must keep: ${TICKET_RULE}`);
	expect(TICKET_RULE).toContain("the option that says no");
	expect(user).toContain("Repository: /repo");
	await noRootRound(soma);
});

test.each([
	["no fingerprint", { state: "blocked", kind: "question", msg: "Which branch should I use?" }],
	[
		"a fingerprint but no options",
		{ state: "blocked", kind: "permission", msg: "Which branch should I use?", fingerprint: "beef" },
	],
] as const)("a prompt with %s is told as it was read, with no buttons and no judgement", async (_name, status) => {
	const agents = new FakeAgentPort();
	const soma = await core(await database(), agents, async () => NO);

	agents.emit("card-a", status);
	await soma.settle();

	await noRootRound(soma);
	expect(soma.judged).toEqual([]);
	const notices = await soma.notices();
	expect(notices).toEqual([
		{
			kind: "question",
			class: "action",
			content: expect.stringContaining(`要你決定：agent card-a（卡片 card-a）卡在提示上，kind=${status.kind}`),
			job: { key: "card:card-a", name: "card-a" },
		},
	]);
	expect(notices[0]?.content).toContain("Which branch should I use?");
	expect(notices[0]?.content).not.toContain("沒有決定");
	expect(await soma.tasks("soma.dispatch.item")).toEqual([]);
	expect((await soma.job())?.decisions).toEqual([
		{ at: expect.any(String), kind: status.kind, action: "escalated", reason: HUMAN_ANSWERS },
	]);
});

test("kind=auth is escalated as before, with no item and no judgement", async () => {
	const agents = new FakeAgentPort();
	const soma = await core(await database(), agents, async () => NO);

	agents.emit("card-a", { state: "blocked", kind: "auth", msg: "Please run /login" });
	await soma.settle();

	await noRootRound(soma);
	expect(soma.judged).toEqual([]);
	expect(await soma.notices()).toEqual([
		expect.objectContaining({ content: expect.stringContaining("在等登入或憑證，需要你處理") }),
	]);
	expect(await soma.tasks("soma.dispatch.item")).toEqual([]);
});

test("one blocked prompt gives one item under a resent event and the same prompt re-stamped", async () => {
	const agents = new FakeAgentPort();
	const soma = await core(await database(), agents, async () => NO);

	agents.emit("card-a", prompt, 7);
	agents.emit("card-a", prompt, 7);
	await soma.settle();
	agents.emit("card-a", prompt, 8);
	await soma.settle();

	expect((await soma.notices()).filter((notice) => notice.kind === "question")).toHaveLength(1);
	expect(soma.judged).toHaveLength(1);
	await noRootRound(soma);
});

/** `conversation`, whose `failing`th commit runs its change and then throws, so nothing of it is stored. */
function failingCommit(conversation: Conversation, failing: number): Conversation {
	let count = 0;
	return new Proxy(conversation, {
		get(target, key) {
			if (key === "commit") {
				return (change: (tx: Tx) => Promise<unknown>, ctx: Context) => {
					count += 1;
					if (count !== failing) return target.commit(change, ctx);
					return target.commit(async (tx) => {
						await change(tx);
						throw new Error("disk full");
					}, ctx);
				};
			}
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

test("an event whose commit failed and comes again gives one item", async () => {
	const agents = new FakeAgentPort();
	const soma = await core(await database(), agents, async () => NO);
	// The second commit is the one that records the seq and creates the item's task.
	const bridge = eventBridge(failingCommit(soma.root, 2), agents, context, soma.items);

	await expect(bridge.handle({ agent: "card-a", status: prompt, seq: 5 })).rejects.toThrow("disk full");
	expect(await soma.tasks("soma.dispatch.item")).toEqual([]);
	await bridge.handle({ agent: "card-a", status: prompt, seq: 5 });
	await bridge.handle({ agent: "card-a", status: prompt, seq: 5 });
	await soma.settle();

	expect((await soma.notices()).filter((notice) => notice.kind === "question")).toHaveLength(1);
	expect(soma.judged).toHaveLength(1);
});

test("a restart during the judgement judges again and tells the item once; the startup's listing adds none", async () => {
	const db = await database();
	const agents = new FakeAgentPort();
	const slow = gated();
	const first = await core(db, agents, slow.answer);

	agents.emit("card-a", prompt, 11);
	await first.handled();
	await slow.started;
	await stop(first);
	expect(first.judged).toHaveLength(1);

	const second = await core(db, agents, async () => NO);
	await reconcileDispatches(second.root, agents, context, [], second.items);
	await second.settle();

	const items = (await second.notices()).filter((notice) => notice.kind === "question");
	expect(items).toHaveLength(1);
	expect(items[0]?.content).toContain("建議選「No」");
	expect(second.judged).toHaveLength(1);
	await noRootRound(second);
});

test("an item resumed at a restart tells nothing of a prompt the agent went past while soma was down", async () => {
	const db = await database();
	const agents = new FakeAgentPort();
	const slow = gated();
	const first = await core(db, agents, slow.answer);
	agents.emit("card-a", prompt, 31);
	await first.handled();
	await slow.started;
	await stop(first);

	// While soma is down the prompt is answered at the pane: the listing says working, and reads as slowly as rex's does.
	const later = new FakeAgentPort();
	later.emit("card-a", { state: "working" }, 32);
	later.emit("card-b", { state: "working" }, 33);
	const listing = later.list.bind(later);
	later.list = async () => {
		await delay(200);
		return listing();
	};
	let reconciled = () => {};
	const ready = new Promise<void>((resolve) => {
		reconciled = resolve;
	});
	const second = await core(db, later, async () => NO, { ready });
	await reconcileDispatches(second.root, later, context, [], second.items);
	reconciled();
	await second.settle();

	expect(await second.notices()).toEqual([]);
	expect(second.judged).toEqual([]);
	expect((await second.job())?.status).toEqual({ state: "working" });
	expect((await second.job())?.decisions).toEqual([]);
});

test("main.ts holds the items it resumes until its reconcile is done", () => {
	const main = readFileSync(join(import.meta.dirname, "../src/main.ts"), "utf8");

	expect(main).toContain("const items = promptItems(agents, judge, { ready });");
	expect(main.indexOf("const ready = new Promise")).toBeLessThan(main.indexOf("promptItems(agents, judge, { ready })"));
	expect(main.indexOf("\nreconciled();")).toBeGreaterThan(main.indexOf("await reconcileDispatches("));
});

test("the startup's reconcile waits on no judgement, and the live bridge after it adds no item", async () => {
	const db = await database();
	const agents = new FakeAgentPort();
	const slow = gated();
	const soma = await core(db, agents, slow.answer);
	// Reported while soma was down: only the listing has it.
	const listed = new FakeAgentPort();
	listed.emit("card-a", prompt, 21);
	listed.emit("card-b", prompt, 22);
	const reconciled = reconcileDispatches(soma.root, listed, context, [], soma.items);
	// Both jobs' items are judged by their own tasks: the reconcile is done while both judgements wait.
	await expect(
		Promise.race([reconciled.then(() => "done"), new Promise((r) => setTimeout(() => r("held"), 1_000))]),
	).resolves.toBe("done");
	await vi.waitFor(() => expect(soma.judged).toHaveLength(2));

	await soma.bridge.handle({ agent: "card-a", status: prompt, seq: 21 });
	slow.release();
	await soma.settle();

	expect((await soma.notices()).filter((notice) => notice.kind === "question")).toHaveLength(2);
	expect(soma.judged).toHaveLength(2);
	await noRootRound(soma);
});

test("a slow judgement holds no other job's event", async () => {
	const agents = new FakeAgentPort();
	const slow = gated();
	const soma = await core(await database(), agents, slow.answer);

	agents.emit("card-a", prompt);
	await slow.started;
	agents.finish("card-b", "結果：完成\n做完了。");
	await soma.handled();

	expect((await soma.job("card-b"))?.outcome).toBe("完成");
	expect((await soma.notices()).map((notice) => notice.content)).toEqual([
		"agent card-b（卡片 card-b）這一輪結束了：\n結果：完成\n做完了。",
	]);
	slow.release();
	await soma.settle();
	expect((await soma.notices()).filter((notice) => notice.kind === "question")).toHaveLength(1);
});

test("a job that moves past the prompt while it is judged is told nothing of it", async () => {
	const agents = new FakeAgentPort();
	const slow = gated();
	const soma = await core(await database(), agents, slow.answer);

	agents.emit("card-a", prompt);
	await slow.started;
	agents.emit("card-a", { state: "working" });
	await soma.handled();
	slow.release();
	await soma.settle();

	expect(await soma.notices()).toEqual([]);
	expect((await soma.job())?.decisions).toEqual([]);
});

test("a job blocked on the same prompt again while the first is judged is told once, for the later block", async () => {
	const agents = new FakeAgentPort();
	const first = gated('{"option": "1", "reason": "第一次的判斷。"}');
	const second = gated('{"option": "3", "reason": "第二次的判斷。"}');
	const soma = await core(await database(), agents, (input, signal) =>
		soma.judged.length === 1 ? first.answer(input, signal) : second.answer(input, signal),
	);

	agents.emit("card-a", prompt);
	await first.started;
	agents.emit("card-a", { state: "working" });
	agents.emit("card-a", prompt);
	await soma.handled();
	await second.started;
	// The first judgement ends while the second runs: its block is past, though the screen shows the same prompt.
	first.release();
	await vi.waitFor(async () =>
		expect((await soma.tasks("soma.dispatch.item")).filter((task) => task.state.status === "terminal")).toHaveLength(1),
	);
	expect(await soma.notices()).toEqual([]);
	second.release();
	await soma.settle();

	const notices = await soma.notices();
	expect(notices).toHaveLength(1);
	expect(notices[0]?.content).toContain("第二次的判斷。");
	expect((await soma.job())?.decisions).toHaveLength(1);
});

test("a prompt answered in chat while it was judged is told nothing, though the screen still shows it", async () => {
	const agents = new FakeAgentPort();
	const slow = gated();
	const soma = await core(await database(), agents, slow.answer);

	agents.emit("card-a", prompt);
	await slow.started;
	// As the respond tool relays "job card-a 選 1": sent, and the agent not seen past the prompt yet.
	const sent = await answerJob(
		{ respond: async () => ({ sent: true }) },
		(change) => soma.root.commit(change, context),
		soma.root.id,
		{ card: "card-a", answer: { option: "1", fingerprint: "f00d" }, reason: "人在對話裡說選 1" },
	);
	expect(sent).toEqual({ sent: true });
	slow.release();
	await soma.settle();

	expect(await soma.notices()).toEqual([]);
	expect((await soma.job())?.decisions).toMatchObject([{ action: "answered", option: "1" }]);
});

test("respond says, when the human answers prompts, that it only carries out an option the human stated", () => {
	const description = (answerPrompts?: "model" | "human") =>
		Object.fromEntries(
			(dispatchExtension(new FakeAgentPort(), async () => "", undefined, answerPrompts).tools ?? []).map((tool) => [
				tool.name,
				tool.description,
			]),
		);

	for (const tools of [description(), description("model")]) {
		expect(tools.respond).not.toContain(RELAY_ONLY);
		expect(tools.respond).toContain("Never for kind=auth.");
		expect(tools.foreign_agents).not.toContain("the human stated");
		expect(tools.escalate).toBe(
			"Hand a blocked agent's prompt to the human instead of answering it, with the reason why.",
		);
	}
	const human = description("human");
	expect(human.respond).toContain(RELAY_ONLY);
	expect(RELAY_ONLY).toContain("only to carry out an option the human stated in this conversation");
	expect(RELAY_ONLY).toContain("never on your own judgement");
	expect(human.foreign_agents).toContain("only with an option the human stated for it");
	expect(human.escalate).toContain("already reaches the human as a decision item");
});
