import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { Conversation, Harness, Tx } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, test, vi } from "vitest";
import { FakeAgentPort } from "../src/adapters/fake-agent/index.ts";
import { foreignKey, type Judge, observeForeign } from "../src/core/domain/foreign.ts";
import {
	type ForeignBridgeOptions,
	ForeignPrompts,
	foreignBridge,
	NO_RECOMMENDATION,
} from "../src/core/extensions/dispatch/foreign.ts";
import { dispatchExtension } from "../src/core/extensions/dispatch/index.ts";
import { openHarness } from "../src/core/harness.ts";
import { openHumanPort } from "../src/core/human-port.ts";
import { NOTICE } from "../src/core/notice.ts";
import type { AgentState } from "../src/ports/agent.ts";
import type { SomaEvent } from "../src/ports/human.ts";
import { ringing } from "./ringing.ts";

const context = BACKGROUND_CONTEXT;
const open: Harness[] = [];
const directories: string[] = [];
afterEach(async () => {
	for (const harness of open.splice(0)) await harness.close(context);
	for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function database() {
	const directory = await mkdtemp(join(tmpdir(), "soma-foreign-"));
	directories.push(directory);
	return join(directory, "soma.sqlite");
}

const REASON = "只是建立一個空檔案，沒有風險。";
/** A judgement that recommends the first option. */
const wise: Judge = async () => `{"option": "1", "reason": "${REASON}"}`;

/**
 * One core process over `db`, with a faux root model whose request count is the root's model-call count, and the
 * bridge judging with `judge`; what it logs is kept.
 */
async function core(
	db: string,
	agents: FakeAgentPort,
	failing?: { next: () => boolean },
	judge: Judge = wise,
	options: Omit<ForeignBridgeOptions, "judge" | "log"> = {},
) {
	const faux = fauxProvider();
	faux.setResponses(Array.from({ length: 20 }, () => fauxAssistantMessage("好。")));
	const models = createModels();
	models.setProvider(faux.provider);
	const harness = await openHarness(db, [dispatchExtension(agents, async (_repo, card) => `# ${card}`)], context, {
		models,
	});
	open.push(harness);
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	harness.resume();
	// A commit that appended a notice may be made to fail, as a crash would: the callback ran, nothing of it is stored.
	const flaky = new Proxy(root, {
		get(target, key) {
			const value = Reflect.get(target, key, target);
			if (key !== "commit") return typeof value === "function" ? value.bind(target) : value;
			return (change: (tx: Tx) => Promise<unknown>, ctx: Context) =>
				root.commit(async (tx) => {
					let appended = false;
					const append = tx.appendEntry.bind(tx);
					tx.appendEntry = ((...args: Parameters<Tx["appendEntry"]>) => {
						appended = true;
						return append(...args);
					}) as Tx["appendEntry"];
					const result = await change(tx);
					if (appended && failing?.next()) throw new Error("the commit failed");
					return result;
				}, ctx);
		},
	});
	const logged: string[] = [];
	const bridge = foreignBridge(flaky, agents, context, { judge, log: (line) => logged.push(line), ...options });
	const handled: Promise<void>[] = [];
	const unlisten = agents.onForeignStatus((event) => handled.push(bridge.handle(event).catch(() => {})));
	return {
		harness,
		root,
		bridge,
		logged,
		calls: () => faux.state.callCount,
		settle: async () => {
			await Promise.all(handled);
			await root.waitForIdle(context);
		},
		stop: async () => {
			unlisten();
			bridge.stop();
			await harness.close(context);
			open.splice(open.indexOf(harness), 1);
		},
		told: async () => (await harness.snapshot(ForeignPrompts, root.id, context))?.told,
		// Every entry that is not a notice: an input admitted to the model would be one.
		inputs: async () =>
			(await root.entries({ order: "ascending" }, 1000, undefined, context)).items.filter(
				(entry) => entry.kind !== NOTICE,
			),
	};
}

async function entriesOf(root: Conversation, kind: string) {
	return (await root.entries({ order: "ascending" }, 1000, undefined, context)).items.filter(
		(entry) => entry.kind === kind,
	);
}

const PANE = { id: "pane-1", session: "work", label: "Window 1" };
// The job its notices are about: the pane, by its id, named as they name it.
const PANE_JOB = { key: "foreign:pane-1", name: "外部 agent Window 1（session work）" };
const bash: AgentState = {
	state: "blocked",
	kind: "permission",
	msg: "approve Bash: touch probe.txt",
	fingerprint: "f00d",
	options: [
		{ id: "1", label: "Yes" },
		{ id: "2", label: "No" },
	],
};

const ITEM = `要你決定：外部 agent Window 1（session work）在等你核准權限：「approve Bash: touch probe.txt」。\n建議選「Yes」，理由：${REASON}`;

test("a blocked foreign agent the human is away from is told once as a decision item, and the model is not woken", async () => {
	const agents = new FakeAgentPort();
	const soma = await core(await database(), agents);

	agents.emitForeign(PANE, bash, 10);
	// Seen again: the same observation, and the same prompt under a new seq.
	agents.emitForeign(PANE, bash, 10);
	agents.emitForeign(PANE, bash, 11);
	await soma.settle();

	const notices = await entriesOf(soma.root, NOTICE);
	expect(notices.map((entry) => entry.data)).toEqual([
		{
			kind: "question",
			class: "action",
			content: ITEM,
			choices: {
				foreign: "pane-1",
				key: foreignKey("pane-1"),
				fingerprint: "f00d",
				options: [
					{ id: "1", label: "建議：Yes" },
					{ id: "2", label: "No" },
				],
			},
			foreign: { id: "pane-1", told: { fingerprint: "f00d", msg: "approve Bash: touch probe.txt" } },
			detail: `${ITEM}\n\n畫面全文：\n\`\`\`\napprove Bash: touch probe.txt\n\`\`\``,
			job: PANE_JOB,
		},
	]);
	expect(await soma.inputs()).toEqual([]);
	expect(soma.calls()).toBe(0);
	expect(await soma.told()).toEqual({ "pane-1": { fingerprint: "f00d", msg: "approve Bash: touch probe.txt" } });
});

test("the judgement's option leads the item's options, marked, with its reason, and it read the prompt and the agent", async () => {
	const agents = new FakeAgentPort();
	const seen: unknown[] = [];
	const judge: Judge = async (input) => {
		seen.push(input);
		return '好的。\n{"option": "2", "reason": "它只建立一個空檔案。"}';
	};
	const soma = await core(await database(), agents, undefined, judge);
	const three: AgentState = {
		...bash,
		msg: "Bash command\ntouch probe.txt\n1. Yes\n2. Yes, and don't ask again\n3. No",
		options: [
			{ id: "1", label: "Yes" },
			{ id: "2", label: "Yes, and don't ask again" },
			{ id: "3", label: "No" },
		],
	};
	agents.foreign.push({
		agent: { ...PANE, cwd: "/repo", status: three },
		result: { id: "r9", text: "I will create probe.txt." },
	});

	agents.emitForeign({ ...PANE, cwd: "/repo" }, three, 10);
	await soma.settle();

	const [notice] = (await entriesOf(soma.root, NOTICE)).map(
		(entry) => entry.data as { content: string; choices: { options: unknown }; detail?: string },
	);
	expect(seen).toEqual([
		{
			where: "外部 agent Window 1（session work）",
			cwd: "/repo",
			kind: "permission",
			screen: three.msg,
			options: three.state === "blocked" ? three.options : [],
			lastReply: "I will create probe.txt.",
		},
	]);
	expect(notice?.content).toBe(
		"要你決定：外部 agent Window 1（session work）在等你核准權限：「Bash command touch probe.txt」。\n" +
			"建議選「Yes, and don't ask again」，理由：它只建立一個空檔案。",
	);
	expect(notice?.choices.options).toEqual([
		{ id: "2", label: "建議：Yes, and don't ask again" },
		{ id: "1", label: "Yes" },
		{ id: "3", label: "No" },
	]);
	// The summary reads the whole screen and the reply the judgement read, kept with the item.
	expect(notice?.detail).toBe(
		`${notice?.content}\n\n畫面全文：\n\`\`\`\n${three.msg}\n\`\`\`\n\n它上一輪的回覆：\nI will create probe.txt.`,
	);
	expect(soma.logged).toEqual([]);
});

test("a prompt with no options read keeps its whole screen as the notice's detail when the notice clips it", async () => {
	const agents = new FakeAgentPort();
	const soma = await core(await database(), agents);
	const msg = `${"line of a long screen\n".repeat(40)}the end of the screen`;

	agents.emitForeign(PANE, { state: "blocked", kind: "permission", msg, fingerprint: "f00d" }, 10);
	await soma.settle();

	const [notice] = (await entriesOf(soma.root, NOTICE)).map(
		(entry) => entry.data as { content: string; detail?: string },
	);
	expect(notice?.content).not.toContain("the end of the screen");
	expect(notice?.detail).toBe(
		`要你決定：外部 agent Window 1（session work）卡住了，kind=permission，你不在它的畫面前。\n畫面：\n\`\`\`\n${msg}\n\`\`\``,
	);
});

const UNAVAILABLE = `要你決定：外部 agent Window 1（session work）在等你核准權限：「approve Bash: touch probe.txt」。\n${NO_RECOMMENDATION}`;

/** The one notice told for `bash` with `judge`, and what the bridge logged. */
async function itemWith(judge: Judge, options: Omit<ForeignBridgeOptions, "judge" | "log"> = {}) {
	const agents = new FakeAgentPort();
	const soma = await core(await database(), agents, undefined, judge, options);
	agents.emitForeign(PANE, bash, 10);
	await soma.settle();
	const notices = (await entriesOf(soma.root, NOTICE)).map(
		(entry) => entry.data as { content: string; choices: { options: unknown } },
	);
	return { notices, logged: soma.logged, soma, agents };
}

describe("a judgement that gives nothing leaves the item without a recommendation, its options in screen order", () => {
	const unmarked = bash.state === "blocked" ? bash.options : [];
	test.each([
		["an option not offered", '{"option": "3", "reason": "可以。"}'],
		["an empty reason", '{"option": "1", "reason": "  "}'],
		["no reason", '{"option": "1"}'],
		["no option", '{"reason": "可以。"}'],
		["unparsable text", "I think you should press Yes."],
		["broken JSON", '{"option": "1", "reason": "可以'],
		["a reason not in Chinese", '{"option": "1", "reason": "It only writes a file."}'],
		["a reason past the limit", `{"option": "1", "reason": "${"很長".repeat(101)}"}`],
		["nothing", ""],
	])("%s", async (_name, said) => {
		const { notices, logged } = await itemWith(async () => said);
		expect(notices).toHaveLength(1);
		expect(notices[0]?.content).toBe(UNAVAILABLE);
		expect(notices[0]?.choices.options).toEqual(unmarked);
		expect(logged).toHaveLength(1);
	});

	test("a failure, logged once", async () => {
		const { notices, logged } = await itemWith(async () => {
			throw new Error("401 invalid x-api-key");
		});
		expect(notices.map((notice) => notice.content)).toEqual([UNAVAILABLE]);
		expect(notices[0]?.choices.options).toEqual(unmarked);
		expect(logged).toEqual(["pane-1: 401 invalid x-api-key"]);
	});

	test("a timeout, which aborts the judgement and is logged once", async () => {
		let aborted: AbortSignal | undefined;
		const started = Date.now();
		const { notices, logged } = await itemWith(
			(_input, signal) => {
				aborted = signal;
				return new Promise(() => {});
			},
			{ judgeMs: 100 },
		);
		expect(Date.now() - started).toBeLessThan(2_000);
		expect(notices.map((notice) => notice.content)).toEqual([UNAVAILABLE]);
		expect(notices[0]?.choices.options).toEqual(unmarked);
		expect(aborted?.aborted).toBe(true);
		expect(logged).toEqual(["pane-1: timed out after 100 ms"]);
	});

	test("an agent whose last reply cannot be read is judged all the same", async () => {
		const agents = new FakeAgentPort();
		const seen: unknown[] = [];
		const soma = await core(await database(), agents, undefined, async (input) => {
			seen.push(input);
			return '{"option": "1", "reason": "可以。"}';
		});
		agents.readForeignResult = async () => {
			throw new Error("no transcript");
		};
		agents.emitForeign(PANE, bash, 10);
		await soma.settle();
		expect(seen).toEqual([expect.not.objectContaining({ lastReply: expect.anything() })]);
		expect((await entriesOf(soma.root, NOTICE)).map((entry) => (entry.data as { content: string }).content)).toEqual([
			ITEM.replace(REASON, "可以。"),
		]);
	});
});

/** A judgement held until the test lets it answer, with the signal it was given. */
function heldJudgement(answer = `{"option": "1", "reason": "${REASON}"}`) {
	const calls: { signal: AbortSignal; release: () => void }[] = [];
	const judge: Judge = (_input, signal) =>
		new Promise((resolve) => {
			calls.push({ signal, release: () => resolve(answer) });
		});
	return { judge, calls };
}

test("a status re-sent while the prompt is judged, and a retry after a failed commit, tell it once", async () => {
	const agents = new FakeAgentPort();
	let failures = 0;
	const held = heldJudgement();
	const soma = await core(await database(), agents, { next: () => failures-- > 0 }, held.judge);
	const contents = async () =>
		(await entriesOf(soma.root, NOTICE)).map((entry) => (entry.data as { content: string }).content);

	agents.emitForeign(PANE, bash, 10);
	await vi.waitFor(() => expect(held.calls).toHaveLength(1));
	agents.emitForeign(PANE, bash, 10);
	agents.emitForeign(PANE, bash, 11);
	held.calls[0]?.release();
	await soma.settle();
	expect(await contents()).toEqual([ITEM]);
	expect(held.calls).toHaveLength(1);

	// Past it, then a new block whose judged item fails to commit: nothing is stored, the event is kept for the retry.
	agents.emitForeign(PANE, { state: "working" }, 12);
	failures = 1;
	agents.emitForeign(PANE, bash, 13);
	await vi.waitFor(() => expect(held.calls).toHaveLength(2));
	held.calls[1]?.release();
	await soma.settle();
	expect(await contents()).toEqual([ITEM]);

	const retried = soma.bridge.retry();
	await vi.waitFor(() => expect(held.calls).toHaveLength(3));
	// Re-sent while the retry judges.
	agents.emitForeign(PANE, bash, 13);
	held.calls[2]?.release();
	expect(await retried).toEqual([]);
	await soma.settle();

	expect(await contents()).toEqual([ITEM, ITEM]);
	expect(held.calls).toHaveLength(3);
	expect(await soma.bridge.retry()).toEqual([]);
	expect(await contents()).toEqual([ITEM, ITEM]);
});

test("an event that fails after a newer report of its agent came is not retried", async () => {
	const agents = new FakeAgentPort();
	let failures = 1;
	const soma = await core(await database(), agents, { next: () => failures-- > 0 });

	agents.emitForeign(PANE, { state: "blocked", kind: "permission", msg: "approve?" }, 10);
	agents.emitForeign(PANE, { state: "working" }, 11);
	await soma.settle();

	expect(await soma.bridge.retry()).toEqual([]);
	expect(await entriesOf(soma.root, NOTICE)).toEqual([]);
});

test("a restart while the prompt is judged tells it once, by the judgement made after the restart", async () => {
	const db = await database();
	const agents = new FakeAgentPort();
	const held = heldJudgement('{"option": "2", "reason": "重啟前的判斷。"}');
	const first = await core(db, agents, undefined, held.judge);
	agents.emitForeign(PANE, bash, 10);
	await vi.waitFor(() => expect(held.calls).toHaveLength(1));
	await first.stop();
	expect(held.calls[0]?.signal.aborted).toBe(true);

	const second = await core(db, agents);
	agents.emitForeign(PANE, bash, 10);
	await second.settle();
	// The judgement from before the restart answers late, into a stopped bridge.
	held.calls[0]?.release();
	await new Promise((resolve) => setTimeout(resolve, 50));

	expect((await entriesOf(second.root, NOTICE)).map((entry) => (entry.data as { content: string }).content)).toEqual([
		ITEM,
	]);
});

describe("an agent seen past its prompt while it is judged", () => {
	test.each([
		["working", { state: "working" } as AgentState, []],
		[
			"on another prompt",
			{ ...bash, fingerprint: "beef", msg: "approve Bash: rm probe.txt" } as AgentState,
			[{ fingerprint: "beef", msg: "approve Bash: rm probe.txt" }],
		],
	])("%s: no notice for the old prompt", async (_name, next, toldAfter) => {
		const agents = new FakeAgentPort();
		const held = heldJudgement();
		const soma = await core(await database(), agents, undefined, held.judge);

		agents.emitForeign(PANE, bash, 10);
		await vi.waitFor(() => expect(held.calls).toHaveLength(1));
		agents.emitForeign(PANE, next, 11);
		expect(held.calls[0]?.signal.aborted).toBe(true);
		held.calls[0]?.release();
		await vi.waitFor(() => expect(held.calls.length).toBe(toldAfter.length + 1));
		held.calls[1]?.release();
		await soma.settle();

		const notices = (await entriesOf(soma.root, NOTICE)).map(
			(entry) => (entry.data as { foreign: { told: unknown } }).foreign.told,
		);
		expect(notices).toEqual(toldAfter);
		expect(soma.logged).toEqual([]);
		expect(Object.values((await soma.told()) ?? {})).toEqual(toldAfter);
	});

	test("one only looked at since, on the same prompt, is not past it", async () => {
		const agents = new FakeAgentPort();
		const held = heldJudgement();
		const soma = await core(await database(), agents, undefined, held.judge);

		agents.emitForeign(PANE, bash, 10);
		await vi.waitFor(() => expect(held.calls).toHaveLength(1));
		agents.emitForeign(PANE, bash, 10, true);
		expect(held.calls[0]?.signal.aborted).toBe(false);
		held.calls[0]?.release();
		await soma.settle();
		expect(await entriesOf(soma.root, NOTICE)).toHaveLength(1);
	});
});

test("one agent's slow judgement holds up no other agent's event, on the retry or on its report", async () => {
	const agents = new FakeAgentPort();
	const OTHER = { id: "pane-2", session: "other", label: "Window 2" };
	const slow = heldJudgement();
	let fails = 2;
	const judge: Judge = (input, signal) =>
		input.where.includes("Window 1") ? slow.judge(input, signal) : wise(input, signal);
	const soma = await core(await database(), agents, { next: () => fails-- > 0 }, judge, { judgeMs: 10_000 });
	const told = async () => (await soma.told()) ?? {};

	// pane-1's item, then pane-2's, fail to commit, so the retry handles both, pane-1 first.
	agents.emitForeign(PANE, bash, 10);
	await vi.waitFor(() => expect(slow.calls).toHaveLength(1));
	slow.calls[0]?.release();
	await vi.waitFor(() => expect(fails).toBe(1));
	agents.emitForeign(OTHER, bash, 20);
	await soma.settle();
	expect(await told()).toEqual({});

	const retried = soma.bridge.retry();
	await vi.waitFor(() => expect(slow.calls).toHaveLength(2));
	await vi.waitFor(async () => expect(Object.keys(await told())).toEqual(["pane-2"]), { timeout: 1_000 });

	// While pane-1 is still judged, pane-2 moves on to another prompt: told at once.
	agents.emitForeign(OTHER, { ...bash, fingerprint: "beef", msg: "approve Bash: ls" }, 21);
	await vi.waitFor(
		async () => expect((await told())["pane-2"]).toEqual({ fingerprint: "beef", msg: "approve Bash: ls" }),
		{ timeout: 1_000 },
	);
	expect(await entriesOf(soma.root, NOTICE)).toHaveLength(2);

	slow.calls[1]?.release();
	expect(await retried).toEqual([]);
	await soma.settle();
	expect(Object.keys(await told()).sort()).toEqual(["pane-1", "pane-2"]);
	expect(await entriesOf(soma.root, NOTICE)).toHaveLength(3);
});

test("a blocked foreign agent whose screen gave no options keeps today's notice: its screen, no buttons", async () => {
	const agents = new FakeAgentPort();
	const soma = await core(await database(), agents);

	agents.emitForeign(PANE, { state: "blocked", kind: "permission", msg: "approve?", fingerprint: "f00d" }, 10);
	await soma.settle();

	expect((await entriesOf(soma.root, NOTICE)).map((entry) => entry.data)).toEqual([
		{
			kind: "question",
			class: "action",
			content:
				"要你決定：外部 agent Window 1（session work）卡住了，kind=permission，你不在它的畫面前。\n畫面：\n```\napprove?\n```",
			foreign: { id: "pane-1", told: { fingerprint: "f00d", msg: "approve?" } },
			job: PANE_JOB,
		},
	]);
	expect(soma.calls()).toBe(0);
});

test("a blocked foreign agent the human is looking at pushes nothing and wakes nothing, until they look away", async () => {
	const agents = new FakeAgentPort();
	const soma = await core(await database(), agents);

	agents.emitForeign(PANE, bash, 10, true);
	await soma.settle();
	expect(await entriesOf(soma.root, NOTICE)).toEqual([]);
	expect(soma.calls()).toBe(0);
	expect(await soma.told()).toEqual({});

	// Answered while looked at: never told.
	agents.emitForeign(PANE, { state: "working" }, 12);
	agents.emitForeign(PANE, { ...bash, fingerprint: "beef", msg: "approve Bash: rm probe.txt" }, 13, true);
	await soma.settle();
	expect(await entriesOf(soma.root, NOTICE)).toEqual([]);

	// The human looked away while the prompt waits: told now, under the observation's own seq.
	agents.emitForeign(PANE, { ...bash, fingerprint: "beef", msg: "approve Bash: rm probe.txt" }, 13, false);
	await soma.settle();
	expect(await entriesOf(soma.root, NOTICE)).toHaveLength(1);
	expect(await soma.inputs()).toEqual([]);
	expect(soma.calls()).toBe(0);
});

test("the same dialog is not told twice across a restart, and a new one after it is", async () => {
	const db = await database();
	const agents = new FakeAgentPort();
	const first = await core(db, agents);
	agents.emitForeign(PANE, bash, 10);
	await first.settle();
	await first.stop();

	const second = await core(db, agents);
	// The restarted watch's first look reports the same prompt, under its seq and under a later one.
	agents.emitForeign(PANE, bash, 10);
	agents.emitForeign(PANE, bash, 11);
	await second.settle();
	expect(await entriesOf(second.root, NOTICE)).toHaveLength(1);
	expect(second.calls()).toBe(0);

	// Past it, and stopped at the same prompt again: a new block, told once more.
	agents.emitForeign(PANE, { state: "working" }, 12);
	agents.emitForeign(PANE, bash, 13);
	await second.settle();
	expect(await entriesOf(second.root, NOTICE)).toHaveLength(2);
	expect(second.calls()).toBe(0);
});

test("an auth prompt of a foreign agent is told to the human and never wakes the model", async () => {
	const agents = new FakeAgentPort();
	const soma = await core(await database(), agents);

	agents.emitForeign(PANE, { state: "blocked", kind: "auth", msg: "login" }, 10);
	await soma.settle();

	expect((await entriesOf(soma.root, NOTICE)).map((entry) => entry.data)).toEqual([
		{
			kind: "question",
			class: "action",
			content: "要你處理：外部 agent Window 1（session work）在等登入或憑證。\n畫面：\n```\nlogin\n```",
			foreign: { id: "pane-1", told: { msg: "login" } },
			job: PANE_JOB,
		},
	]);
	expect(await soma.inputs()).toEqual([]);
	expect(soma.calls()).toBe(0);
});

test("a prompt whose screen gave no fingerprint keeps today's notice, with no buttons", async () => {
	const agents = new FakeAgentPort();
	const soma = await core(await database(), agents);

	agents.emitForeign(
		PANE,
		{ state: "blocked", kind: "question", msg: "answer: which?", options: [{ id: "1", label: "A" }] },
		10,
	);
	await soma.settle();

	expect((await entriesOf(soma.root, NOTICE)).map((entry) => entry.data)).toEqual([
		expect.objectContaining({
			content:
				"要你決定：外部 agent Window 1（session work）卡住了，kind=question，你不在它的畫面前。\n畫面：\n```\nanswer: which?\n```",
		}),
	]);
	expect((await entriesOf(soma.root, NOTICE))[0]?.data).not.toHaveProperty("choices");
	expect(soma.calls()).toBe(0);
});

test("a foreign push reaches the human side through the push rule, which picks the interface that rings", async () => {
	const agents = new FakeAgentPort();
	const soma = await core(await database(), agents);
	const human = await openHumanPort(soma.harness, soma.root, agents, context, { defaultTarget: "chat.telegram" });
	const seen: SomaEvent[] = [];
	human.subscribe((event) => seen.push(event));

	agents.emitForeign(PANE, bash, 10);
	await soma.settle();

	await vi.waitFor(() =>
		expect(seen.filter((event) => event.type === "notice")).toEqual([
			expect.objectContaining({ kind: "question", class: "action", delivery: { "chat.telegram": "ring" } }),
		]),
	);
	await human.close();
});

test("observeForeign pushes a new prompt only while unwatched, and forgets the prompt told once past it", () => {
	const told = { fingerprint: "f00d", msg: "approve Bash: touch probe.txt" };
	expect(observeForeign(undefined, bash, false)).toBe("push");
	expect(observeForeign(undefined, bash, true)).toBe("none");
	expect(observeForeign(told, bash, false)).toBe("none");
	expect(observeForeign(told, { ...bash, fingerprint: "beef" }, false)).toBe("push");
	expect(observeForeign(told, { state: "working" }, false)).toBe("forget");
	// Another prompt, looked at: the agent is past the one told, so its pending push must not outlive it.
	expect(observeForeign(told, { ...bash, fingerprint: "beef" }, true)).toBe("forget");
	expect(observeForeign(told, bash, true)).toBe("none");
	expect(observeForeign(undefined, { state: "idle" }, false)).toBe("none");
});

describe("a foreign push that escalates", () => {
	const MIN = 60_000;
	const TERMINAL = "chat.terminal";
	const TELEGRAM = "chat.telegram";

	/** The human typed at the terminal, so the notice goes there first, and a clock the test moves. */
	async function escalating() {
		const agents = new FakeAgentPort();
		const soma = await core(await database(), agents);
		let clock = 100 * MIN;
		const human = await openHumanPort(soma.harness, soma.root, agents, context, {
			defaultTarget: TELEGRAM,
			now: () => clock,
			checkMs: 10,
		});
		const seen: SomaEvent[] = [];
		human.subscribe((event) => seen.push(event));
		await human.submit({ content: "嗨", entry: { kind: TERMINAL }, requestId: "terminal:1" });
		await soma.root.waitForIdle(context);
		clock += MIN;
		const questions = () =>
			seen.flatMap((event) => (event.type === "notice" && event.kind === "question" ? [ringing(event)] : []));
		return {
			agents,
			soma,
			human,
			questions,
			advance: (ms: number) => {
				clock += ms;
			},
			settle: () => new Promise((resolve) => setTimeout(resolve, 60)),
		};
	}

	test("one still at its prompt after 15 minutes is pushed to the default interface once", async () => {
		const { agents, soma, human, questions, advance } = await escalating();
		agents.emitForeign(PANE, bash, 10);
		await soma.settle();
		await vi.waitFor(() => expect(questions()).toEqual([TERMINAL]));

		advance(16 * MIN);
		await vi.waitFor(() => expect(questions()).toEqual([TERMINAL, TELEGRAM]));
		await human.close();
	});

	test("one answered since, at its pane or by respond, is not pushed again", async () => {
		const { agents, soma, human, questions, advance, settle } = await escalating();
		agents.emitForeign(PANE, bash, 10);
		await soma.settle();
		await vi.waitFor(() => expect(questions()).toEqual([TERMINAL]));

		agents.emitForeign(PANE, { state: "working" }, 11);
		await soma.settle();
		advance(16 * MIN);
		await settle();
		expect(questions()).toEqual([TERMINAL]);
		await human.close();
	});

	test("one now at another prompt, looked at, is not pushed for the old one", async () => {
		const { agents, soma, human, questions, advance, settle } = await escalating();
		agents.emitForeign(PANE, bash, 10);
		await soma.settle();
		await vi.waitFor(() => expect(questions()).toEqual([TERMINAL]));

		agents.emitForeign(PANE, { ...bash, fingerprint: "beef", msg: "approve Bash: rm probe.txt" }, 11, true);
		await soma.settle();
		advance(16 * MIN);
		await settle();
		expect(questions()).toEqual([TERMINAL]);
		await human.close();
	});
});

test("a push whose commit failed leaves neither notice nor prompt told", async () => {
	const agents = new FakeAgentPort();
	const soma = await core(await database(), agents, { next: () => true });

	agents.emitForeign(PANE, bash, 10);
	await soma.settle();

	expect(await entriesOf(soma.root, NOTICE)).toEqual([]);
	expect((await soma.told()) ?? {}).toEqual({});
});

test("a push that failed is retried, and then told once", async () => {
	const agents = new FakeAgentPort();
	let failures = 1;
	const soma = await core(await database(), agents, { next: () => failures-- > 0 });

	agents.emitForeign(PANE, bash, 10);
	await soma.settle();
	expect(await entriesOf(soma.root, NOTICE)).toEqual([]);

	expect(await soma.bridge.retry()).toEqual([]);
	await soma.settle();
	expect(await entriesOf(soma.root, NOTICE)).toHaveLength(1);

	// Nothing is left to retry, and the dialog is not told again.
	expect(await soma.bridge.retry()).toEqual([]);
	await soma.settle();
	expect(await entriesOf(soma.root, NOTICE)).toHaveLength(1);
	expect(soma.calls()).toBe(0);
});

test("a failed push is dropped, not retried, once the agent reports again or is no longer listed", async () => {
	const agents = new FakeAgentPort();
	let failing = true;
	const soma = await core(await database(), agents, { next: () => failing });

	agents.emitForeign(PANE, bash, 10);
	await soma.settle();
	// It moved on, and the report of that replaced the failed one.
	agents.emitForeign(PANE, { state: "working" }, 11);
	await soma.settle();
	failing = false;
	expect(await soma.bridge.retry()).toEqual([]);
	await soma.settle();
	expect(await entriesOf(soma.root, NOTICE)).toEqual([]);

	// Closed while blocked, before the retry.
	failing = true;
	agents.emitForeign(PANE, bash, 12);
	await soma.settle();
	agents.foreign.length = 0;
	failing = false;
	expect(await soma.bridge.retry()).toEqual([]);
	await soma.settle();
	expect(await entriesOf(soma.root, NOTICE)).toEqual([]);
	expect(soma.calls()).toBe(0);
});

test("listen retries a failed push by itself on its interval", async () => {
	const agents = new FakeAgentPort();
	// core() listens too, so the one report is handled twice, and both fail.
	let failures = 2;
	const errors: unknown[] = [];
	const soma = await core(await database(), agents, { next: () => failures-- > 0 });
	const unlisten = soma.bridge.listen((error) => errors.push(error), 20);

	agents.emitForeign(PANE, bash, 10);
	await vi.waitFor(async () => expect(await entriesOf(soma.root, NOTICE)).toHaveLength(1));
	unlisten();
	await soma.settle();

	expect(errors).toHaveLength(1);
	expect(await entriesOf(soma.root, NOTICE)).toHaveLength(1);
});

test("a long screen is clipped in the notice and kept whole in what was told", async () => {
	const agents = new FakeAgentPort();
	const soma = await core(await database(), agents);
	const screen = "x".repeat(700);

	agents.emitForeign(PANE, { state: "blocked", kind: "auth", msg: screen }, 10);
	await soma.settle();

	const [notice] = (await entriesOf(soma.root, NOTICE)).map((entry) => entry.data as { content: string });
	expect(notice?.content).toBe(
		`要你處理：外部 agent Window 1（session work）在等登入或憑證。\n畫面：\n\`\`\`\n${"x".repeat(600)}…\n\`\`\``,
	);
	expect(await soma.told()).toEqual({ "pane-1": { msg: screen } });
});
