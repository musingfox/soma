import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { Harness, Tx } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, test } from "vitest";
import { FakeAgentPort } from "../src/adapters/fake-agent/index.ts";
import {
	foreignKey,
	parseTurn,
	RECOMMENDED,
	type TurnInput,
	type TurnJudge,
	turnPrompt,
} from "../src/core/domain/foreign.ts";
import { promptGone } from "../src/core/domain/push.ts";
import { Questions, saidQuestions } from "../src/core/extensions/ask/index.ts";
import { ForeignPrompts, foreignBridge } from "../src/core/extensions/dispatch/foreign.ts";
import { dispatchExtension } from "../src/core/extensions/dispatch/index.ts";
import { modelTurnJudge } from "../src/core/extensions/dispatch/judge.ts";
import { openHarness } from "../src/core/harness.ts";
import { openHumanPort } from "../src/core/human-port.ts";
import { NOTICE } from "../src/core/notice.ts";
import type { AgentResult, AgentState } from "../src/ports/agent.ts";
import type { NoticeJob, SaidChoices } from "../src/ports/human.ts";

const context = BACKGROUND_CONTEXT;
const open: Harness[] = [];
const directories: string[] = [];
afterEach(async () => {
	for (const harness of open.splice(0)) await harness.close(context);
	for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function database() {
	const directory = await mkdtemp(join(tmpdir(), "soma-foreign-turn-"));
	directories.push(directory);
	return join(directory, "soma.sqlite");
}

const PANE = { id: "block:pane-1", session: "work", label: "Window 1", cwd: "/repo/one" };
const IDLE: AgentState = { state: "idle" };
const WORKING: AgentState = { state: "working" };
const REPLY = "我改好了 migration。舊的 0003 要刪掉還是保留？\n1. 刪掉\n2. 保留";
const ASKS = JSON.stringify({
	asks: true,
	question: "舊的 migration 0003 要刪掉還是保留？",
	answer: "2. 保留",
	reason: "其他分支可能還在用，保留比較安全。",
	options: ["1. 刪掉", "2. 保留"],
});
const NOTHING = '{"asks": false}';

/** A judge that answers `text`, and the inputs it was given. */
function judging(text: string | (() => Promise<string>)) {
	const inputs: TurnInput[] = [];
	const judge: TurnJudge = async (input) => {
		inputs.push(input);
		return typeof text === "string" ? text : text();
	};
	return { judge, inputs };
}

/**
 * One core process over `db`: a harness, the human port and the foreign bridge with `turnJudge`, fed every foreign
 * status `agents` reports. A commit that appends a notice fails while `failing` says so, as a crash would.
 */
async function core(
	db: string,
	agents: FakeAgentPort,
	turnJudge: TurnJudge,
	{ judgeMs, failing, gate }: { judgeMs?: number; failing?: () => boolean; gate?: { held?: Promise<void> } } = {},
) {
	const faux = fauxProvider();
	faux.setResponses(Array.from({ length: 5 }, () => fauxAssistantMessage("好。")));
	const models = createModels();
	models.setProvider(faux.provider);
	const harness = await openHarness(db, [dispatchExtension(agents, async (_repo, card) => `# ${card}`)], context, {
		models,
	});
	open.push(harness);
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	harness.resume();
	const flaky = new Proxy(root, {
		get(target, key) {
			const value = Reflect.get(target, key, target);
			if (key !== "commit") return typeof value === "function" ? value.bind(target) : value;
			return async (change: (tx: Tx) => Promise<unknown>, ctx: Context) => {
				await gate?.held;
				return root.commit(async (tx) => {
					let appended = false;
					const append = tx.appendEntry.bind(tx);
					tx.appendEntry = ((...args: Parameters<Tx["appendEntry"]>) => {
						appended = true;
						return append(...args);
					}) as Tx["appendEntry"];
					const result = await change(tx);
					if (appended && failing?.()) throw new Error("the commit failed");
					return result;
				}, ctx);
			};
		},
	});
	const human = await openHumanPort(harness, root, agents, context);
	const logged: string[] = [];
	const bridge = foreignBridge(flaky, agents, context, {
		judge: async () => "",
		turnJudge,
		log: (line) => logged.push(line),
		...(judgeMs !== undefined && { judgeMs }),
	});
	const handled: Promise<void>[] = [];
	const unlisten = agents.onForeignStatus((event) => handled.push(bridge.handle(event).catch(() => {})));
	return {
		root,
		human,
		bridge,
		logged,
		rootCalls: () => faux.state.callCount,
		settle: async () => {
			await Promise.all(handled);
			await root.waitForIdle(context);
		},
		stop: async () => {
			unlisten();
			bridge.stop();
			await human.close();
			await harness.close(context);
			open.splice(open.indexOf(harness), 1);
		},
		notices: async () =>
			(await root.entries({ order: "ascending" }, 1000, undefined, context)).items
				.filter((entry) => entry.kind === NOTICE)
				.map((entry) => entry.data as { content: string; choices?: SaidChoices; detail?: string; job?: NoticeJob }),
		inputs: async () =>
			(await root.entries({ order: "ascending" }, 1000, undefined, context)).items.filter(
				(entry) => entry.kind !== NOTICE,
			),
		asked: async () => (await harness.snapshot(ForeignPrompts, root.id, context))?.asked ?? {},
		said: () => root.commit((tx) => saidQuestions(tx, root.id), context),
		question: async (id: string) => (await harness.snapshot(Questions, root.id, context))?.questions[id],
	};
}

/** Lists the pane with `status` and its transcript ending on `result`, and reports it under `seq`. */
function show(agents: FakeAgentPort, status: AgentState, seq: number, result?: AgentResult, watched = false) {
	const found = agents.foreign.find((each) => each.agent.id === PANE.id);
	if (found === undefined) agents.foreign.push({ agent: { ...PANE, status }, ...(result && { result }) });
	else if (result === undefined) delete found.result;
	else found.result = result;
	agents.emitForeign(PANE, status, seq, watched);
}

/** The pane seen working, then ending a turn on `text` under the record `id`. */
async function turn(
	agents: FakeAgentPort,
	settle: () => Promise<void>,
	{
		id = "r2",
		text = REPLY,
		seq = 2,
		watched = false,
	}: { id?: string; text?: string; seq?: number; watched?: boolean } = {},
) {
	show(agents, WORKING, seq - 1, { id: `u${seq}` });
	await settle();
	show(agents, IDLE, seq, { id, text }, watched);
	await settle();
}

describe("a foreign agent's turn end", () => {
	test("a reply that asks is told once, as a question with soma's recommended answer first, and wakes no model", async () => {
		const agents = new FakeAgentPort();
		const { judge, inputs } = judging(ASKS);
		const soma = await core(await database(), agents, judge);
		await turn(agents, soma.settle);

		const notices = await soma.notices();
		expect(notices).toHaveLength(1);
		const [item] = notices;
		expect(item?.content).toBe(
			"要你回答：外部 agent Window 1（session work）這一輪結束時在問你：「舊的 migration 0003 要刪掉還是保留？」\n" +
				"建議回答：「2. 保留」，理由：其他分支可能還在用，保留比較安全。",
		);
		expect(item?.choices).toEqual({
			question: expect.stringMatching(/^[0-9a-f]{16}$/),
			options: [
				{ id: "2", label: `${RECOMMENDED}2. 保留` },
				{ id: "1", label: "1. 刪掉" },
			],
			foreignAgent: foreignKey(PANE.id),
		});
		expect(item?.detail).toContain(REPLY);
		// About the pane's job, named as the notice names the agent.
		expect(item?.job).toEqual({ key: `foreign:${PANE.id}`, name: "外部 agent Window 1（session work）" });
		expect(inputs).toEqual([{ where: "外部 agent Window 1（session work）", cwd: "/repo/one", reply: REPLY }]);
		expect(await soma.asked()).toEqual({ [PANE.id]: item?.choices?.question });
		expect(await soma.inputs()).toEqual([]);
		expect(soma.rootCalls()).toBe(0);
		expect(soma.logged).toEqual([]);
	});

	test("a reply that asks with no choices is told with no buttons, its recommended answer in the text", async () => {
		const agents = new FakeAgentPort();
		const answer = { ...JSON.parse(ASKS), options: [], answer: "保留就好" };
		const soma = await core(await database(), agents, judging(JSON.stringify(answer)).judge);
		await turn(agents, soma.settle);

		const [item] = await soma.notices();
		expect(item?.content).toContain("建議回答：「保留就好」");
		expect(item?.choices?.options).toEqual([]);
		expect(item?.choices?.foreignAgent).toBe(foreignKey(PANE.id));
	});

	test("a reply that asks nothing gives no item and logs nothing", async () => {
		const agents = new FakeAgentPort();
		const { judge, inputs } = judging(NOTHING);
		const soma = await core(await database(), agents, judge);
		await turn(agents, soma.settle, { text: "都改好了，測試也過了。" });

		expect(inputs).toHaveLength(1);
		expect(await soma.notices()).toEqual([]);
		expect(soma.logged).toEqual([]);
	});

	test("a turn end the human is looking at is never told, even once they look away", async () => {
		const agents = new FakeAgentPort();
		const { judge, inputs } = judging(ASKS);
		const soma = await core(await database(), agents, judge);
		await turn(agents, soma.settle, { watched: true });
		// The same record, re-sent once the human looked away.
		show(agents, IDLE, 2, { id: "r2", text: REPLY }, false);
		await soma.settle();

		expect(inputs).toEqual([]);
		expect(await soma.notices()).toEqual([]);
	});

	test("an agent first seen idle has its last reply taken as seen, unjudged; its next turn end is judged", async () => {
		const agents = new FakeAgentPort();
		const { judge, inputs } = judging(ASKS);
		const soma = await core(await database(), agents, judge);
		show(agents, IDLE, 1, { id: "r1", text: REPLY });
		await soma.settle();
		expect(inputs).toEqual([]);
		expect(await soma.notices()).toEqual([]);

		await turn(agents, soma.settle, { seq: 3, id: "r3" });
		expect(inputs).toHaveLength(1);
		expect(await soma.notices()).toHaveLength(1);
	});

	test("a turn end seen without a working state between, by a new reply id, is judged", async () => {
		const agents = new FakeAgentPort();
		const { judge, inputs } = judging(ASKS);
		const soma = await core(await database(), agents, judge);
		show(agents, IDLE, 1, { id: "r1", text: "上一輪" });
		await soma.settle();
		show(agents, IDLE, 2, { id: "r2", text: REPLY });
		await soma.settle();

		expect(inputs.map(({ reply }) => reply)).toEqual([REPLY]);
		expect(await soma.notices()).toHaveLength(1);
	});

	test("a turn that ended on the user, with no reply, is not judged", async () => {
		const agents = new FakeAgentPort();
		const { judge, inputs } = judging(ASKS);
		const soma = await core(await database(), agents, judge);
		show(agents, WORKING, 1, { id: "u1" });
		await soma.settle();
		show(agents, IDLE, 2, { id: "u2" });
		await soma.settle();

		expect(inputs).toEqual([]);
		expect(await soma.notices()).toEqual([]);
	});

	test("the same turn end re-sent, under its seq or another, is judged and told once", async () => {
		const agents = new FakeAgentPort();
		const { judge, inputs } = judging(ASKS);
		const soma = await core(await database(), agents, judge);
		show(agents, WORKING, 1, { id: "u1" });
		await soma.settle();
		show(agents, IDLE, 2, { id: "r2", text: REPLY });
		show(agents, IDLE, 2, { id: "r2", text: REPLY });
		await soma.settle();
		show(agents, IDLE, 3, { id: "r2", text: REPLY });
		await soma.settle();

		expect(inputs).toHaveLength(1);
		expect(await soma.notices()).toHaveLength(1);
	});

	test("a restart tells no turn end again, and keeps the question open while the agent still waits on it", async () => {
		const db = await database();
		const agents = new FakeAgentPort();
		const first = await core(db, agents, judging(ASKS).judge);
		await turn(agents, first.settle);
		const asked = await first.asked();
		await first.stop();

		const { judge, inputs } = judging(ASKS);
		const second = await core(db, agents, judge);
		show(agents, IDLE, 2, { id: "r2", text: REPLY });
		await second.settle();

		expect(inputs).toEqual([]);
		expect(await second.notices()).toHaveLength(1);
		expect(await second.asked()).toEqual(asked);
		expect(await second.said()).toEqual(new Set());
	});

	test("a restart during the judgement tells nothing twice: the stopped bridge's judgement is aborted", async () => {
		const db = await database();
		const agents = new FakeAgentPort();
		let aborted = false;
		const held: TurnJudge = (_input, signal) =>
			new Promise((_, reject) =>
				signal.addEventListener("abort", () => {
					aborted = true;
					reject(signal.reason);
				}),
			);
		const first = await core(db, agents, held);
		show(agents, WORKING, 1, { id: "u1" });
		await first.settle();
		show(agents, IDLE, 2, { id: "r2", text: REPLY });
		await new Promise((resolve) => setTimeout(resolve, 20));
		await first.stop();
		expect(aborted).toBe(true);

		const second = await core(db, agents, judging(ASKS).judge);
		show(agents, IDLE, 2, { id: "r2", text: REPLY });
		await second.settle();
		expect(await second.notices()).toEqual([]);
		expect(first.logged).toEqual([]);
	});

	test("a commit that failed is retried, and the turn end told once", async () => {
		const agents = new FakeAgentPort();
		const { judge, inputs } = judging(ASKS);
		let failures = 1;
		const soma = await core(await database(), agents, judge, { failing: () => failures-- > 0 });
		await turn(agents, soma.settle);
		expect(await soma.notices()).toEqual([]);

		expect(await soma.bridge.retry()).toEqual([]);
		await soma.settle();
		expect(await soma.notices()).toHaveLength(1);
		expect(await soma.bridge.retry()).toEqual([]);
		show(agents, IDLE, 2, { id: "r2", text: REPLY });
		await soma.settle();
		expect(await soma.notices()).toHaveLength(1);
		expect(inputs).toHaveLength(2);
	});

	test.each([
		["a failure", async () => Promise.reject(new Error("overloaded")), "overloaded"],
		["prose", async () => "這一輪在問你要不要刪檔。", "no judgement in"],
		[
			"an English question",
			async () => ASKS.replace("舊的 migration 0003 要刪掉還是保留？", "Delete it?"),
			"no judgement",
		],
		["no answer", async () => JSON.stringify({ ...JSON.parse(ASKS), answer: "" }), "no judgement"],
	])("%s gives no item and is logged once", async (_name, answer, line) => {
		const agents = new FakeAgentPort();
		const soma = await core(await database(), agents, judging(answer).judge);
		await turn(agents, soma.settle);

		expect(await soma.notices()).toEqual([]);
		expect(soma.logged).toEqual([expect.stringContaining(line)]);
		expect(soma.logged[0]).toMatch(new RegExp(`^${PANE.id}: `));
	});

	test("a judgement past its bound gives no item, is logged, and its signal is aborted", async () => {
		const agents = new FakeAgentPort();
		let aborted = false;
		const slow: TurnJudge = (_input, signal) =>
			new Promise((resolve) => {
				signal.addEventListener("abort", () => {
					aborted = true;
				});
				setTimeout(() => resolve(ASKS), 500);
			});
		const soma = await core(await database(), agents, slow, { judgeMs: 30 });
		await turn(agents, soma.settle);

		expect(aborted).toBe(true);
		expect(await soma.notices()).toEqual([]);
		expect(soma.logged).toEqual([`${PANE.id}: timed out after 30 ms`]);
	});

	test("an agent that works again while its turn end is judged gets no item", async () => {
		const agents = new FakeAgentPort();
		let release: (text: string) => void = () => {};
		const held: TurnJudge = () => new Promise((resolve) => (release = resolve));
		const soma = await core(await database(), agents, held);
		show(agents, WORKING, 1, { id: "u1" });
		await soma.settle();
		show(agents, IDLE, 2, { id: "r2", text: REPLY });
		await new Promise((resolve) => setTimeout(resolve, 20));
		show(agents, WORKING, 3, { id: "u3" });
		release(ASKS);
		await soma.settle();

		expect(await soma.notices()).toEqual([]);
	});

	test("a re-send that only says the human now looks does not cut the judgement short: the turn end is told", async () => {
		const agents = new FakeAgentPort();
		const judged: string[] = [];
		let release: (text: string) => void = () => {};
		const held: TurnJudge = (input) => {
			judged.push(input.reply);
			return new Promise((resolve) => (release = resolve));
		};
		const soma = await core(await database(), agents, held);
		show(agents, WORKING, 1, { id: "u1" });
		await soma.settle();
		show(agents, IDLE, 2, { id: "r2", text: REPLY });
		await new Promise((resolve) => setTimeout(resolve, 20));
		show(agents, IDLE, 2, { id: "r2", text: REPLY }, true);
		release(ASKS);
		await soma.settle();

		expect(judged).toHaveLength(1);
		expect(await soma.notices()).toHaveLength(1);
	});

	test("a turn end reported again under a new seq while its item commits is judged and told once", async () => {
		const agents = new FakeAgentPort();
		const { judge, inputs } = judging(ASKS);
		let reported = false;
		// While the item's commit is under way, done settles into idle: a new record over the same transcript end.
		const settling = () => {
			if (!reported) {
				reported = true;
				show(agents, IDLE, 3, { id: "r2", text: REPLY });
			}
			return false;
		};
		const soma = await core(await database(), agents, judge, { failing: settling });
		show(agents, WORKING, 1, { id: "u1" });
		await soma.settle();
		show(agents, { state: "done" }, 2, { id: "r2", text: REPLY });
		await soma.settle();
		await soma.settle();

		expect(reported).toBe(true);
		expect(inputs).toHaveLength(1);
		expect(await soma.notices()).toHaveLength(1);
	});

	test("a turn end whose judgement a later report of it cut short is judged again with that report", async () => {
		const agents = new FakeAgentPort();
		const judged: string[] = [];
		const held: TurnJudge = (input, signal) => {
			judged.push(input.reply);
			return judged.length === 1
				? new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))
				: Promise.resolve(ASKS);
		};
		const soma = await core(await database(), agents, held);
		show(agents, WORKING, 1, { id: "u1" });
		await soma.settle();
		show(agents, IDLE, 2, { id: "r2", text: REPLY });
		await new Promise((resolve) => setTimeout(resolve, 20));
		// Another record of the same turn end, as when claude reports its status again.
		show(agents, IDLE, 3, { id: "r2", text: REPLY });
		await soma.settle();

		expect(judged).toHaveLength(2);
		expect(await soma.notices()).toHaveLength(1);
		expect(soma.logged).toEqual([]);
	});

	test("an agent that works again while its item's commit waits gets no item", async () => {
		const agents = new FakeAgentPort();
		const gate: { held?: Promise<void> } = {};
		let open: () => void = () => {};
		let judged: () => void = () => {};
		const asked = new Promise<void>((resolve) => (judged = resolve));
		const soma = await core(
			await database(),
			agents,
			async () => {
				gate.held = new Promise((resolve) => (open = resolve));
				judged();
				return ASKS;
			},
			{ gate },
		);
		show(agents, WORKING, 1, { id: "u1" });
		await soma.settle();
		show(agents, IDLE, 2, { id: "r2", text: REPLY });
		await asked;
		await new Promise((resolve) => setTimeout(resolve, 20));
		show(agents, WORKING, 3, { id: "u3" });
		open();
		await soma.settle();

		expect(await soma.notices()).toEqual([]);
		expect(await soma.asked()).toEqual({});
	});

	test("the question closes once the agent works, ends another turn, or is gone, and a held push of it drops", async () => {
		for (const moveOn of ["working", "another turn", "gone"] as const) {
			const agents = new FakeAgentPort();
			const soma = await core(await database(), agents, judging(ASKS).judge);
			await turn(agents, soma.settle);
			const [item] = await soma.notices();
			const choices = item?.choices as SaidChoices;
			expect(promptGone({ choices }, [], {}, await soma.said())).toBe(false);

			if (moveOn === "working") show(agents, WORKING, 3, { id: "u3" });
			if (moveOn === "another turn") show(agents, IDLE, 3, { id: "r3", text: "都好了。" });
			if (moveOn === "gone") agents.foreign.splice(0);
			await soma.settle();
			if (moveOn === "gone") expect(await soma.bridge.retry()).toEqual([]);

			expect(Object.values(await soma.asked()), moveOn).not.toContain(choices.question);
			expect((await soma.question(choices.question))?.closed, moveOn).toBe(true);
			expect(promptGone({ choices }, [], {}, await soma.said()), moveOn).toBe(true);
			await soma.stop();
		}
	});
});

describe("answering a foreign agent's turn end", () => {
	async function asked() {
		const agents = new FakeAgentPort();
		const soma = await core(await database(), agents, judging(ASKS).judge);
		await turn(agents, soma.settle);
		const [item] = await soma.notices();
		return { agents, soma, choices: item?.choices as SaidChoices };
	}
	const input = { entry: { kind: "chat.telegram" as const }, requestId: "chat.telegram:1" };

	test("a press sends the option's own text, unmarked, as the agent's next prompt, once, and starts no round", async () => {
		const { agents, soma, choices } = await asked();
		const [recommended] = choices.options;

		const outcome = await soma.human.say(choices.question, recommended?.id ?? "", input);
		expect(outcome).toEqual({ said: true, label: "2. 保留", foreignAgent: foreignKey(PANE.id) });
		expect(agents.foreignPrompts).toEqual([{ id: PANE.id, text: "2. 保留" }]);

		expect(await soma.human.say(choices.question, "1", { ...input, requestId: "chat.telegram:2" })).toEqual({
			said: false,
			refusal: "settled",
			label: "2. 保留",
		});
		expect(agents.foreignPrompts).toHaveLength(1);
		await soma.settle();
		expect(await soma.inputs()).toEqual([]);
		expect(soma.rootCalls()).toBe(0);
	});

	test("a typed reply sends the human's text as the agent's next prompt, once", async () => {
		const { agents, soma, choices } = await asked();

		const outcome = await soma.human.reply({ question: choices.question }, "  先保留，下週再刪  ", input);
		expect(outcome).toEqual({ sent: true });
		expect(agents.foreignPrompts).toEqual([{ id: PANE.id, text: "先保留，下週再刪" }]);
		// Delivered again, as Telegram may after a restart: the first outcome, nothing sent.
		expect(await soma.human.reply({ question: choices.question }, "先保留，下週再刪", input)).toEqual({ sent: true });
		expect(agents.foreignPrompts).toHaveLength(1);
		await soma.settle();
		expect(await soma.inputs()).toEqual([]);
	});

	test("a reply or a press after the agent moved on is refused, and nothing is sent", async () => {
		const cases = [
			[
				"a new reply not yet reported",
				(agents: FakeAgentPort) => void (agents.foreign[0] as { result?: AgentResult }).result,
			],
			["working", (agents: FakeAgentPort) => show(agents, WORKING, 3, { id: "u3" })],
			["another turn", (agents: FakeAgentPort) => show(agents, IDLE, 3, { id: "r3", text: "都好了。" })],
			["gone", (agents: FakeAgentPort) => void agents.foreign.splice(0)],
		] as const;
		for (const [name, moveOn] of cases) {
			const { agents, soma, choices } = await asked();
			if (name === "a new reply not yet reported") {
				const found = agents.foreign[0];
				if (found !== undefined) found.result = { id: "r9", text: "已經在做別的了。" };
			} else moveOn(agents);
			await soma.settle();

			expect(await soma.human.reply({ question: choices.question }, "保留", input), name).toEqual({
				sent: false,
				refusal: "not_waiting",
			});
			expect(await soma.human.say(choices.question, "2", { ...input, requestId: "chat.telegram:2" }), name).toEqual({
				said: false,
				refusal: "not_waiting",
			});
			expect(agents.foreignPrompts, name).toEqual([]);
			await soma.stop();
		}
	});
});

describe("the turn-end judgement", () => {
	test("parseTurn reads the first JSON object whatever follows it", () => {
		expect(parseTurn(`${NOTHING}\n說明 {x}`)).toBe("none");
		expect(parseTurn(`${ASKS} ${NOTHING}`)).toEqual(parseTurn(ASKS));
		expect(parseTurn(`${NOTHING} ${ASKS}`)).toBe("none");
		expect(
			parseTurn(JSON.stringify({ asks: true, question: "要用 } 嗎？", answer: "1", reason: "需要確認。" })),
		).toMatchObject({
			question: "要用 } 嗎？",
		});
		expect(parseTurn("說明 {x} 與 {y}")).toBeUndefined();
	});

	test("parseTurn reads asks nothing, a question, and refuses anything else", () => {
		expect(parseTurn(NOTHING)).toBe("none");
		expect(parseTurn(`好的：${ASKS}`)).toEqual({
			question: "舊的 migration 0003 要刪掉還是保留？",
			answer: "2. 保留",
			reason: "其他分支可能還在用，保留比較安全。",
			options: ["1. 刪掉", "2. 保留"],
		});
		const asks = JSON.parse(ASKS);
		for (const bad of [
			"",
			"no",
			"{broken",
			'{"asks": "yes"}',
			JSON.stringify({ ...asks, question: "Delete it?" }),
			JSON.stringify({ ...asks, reason: "safer" }),
			JSON.stringify({ ...asks, reason: "很".repeat(201) }),
			JSON.stringify({ ...asks, question: "問".repeat(201) }),
			JSON.stringify({ ...asks, answer: " " }),
			JSON.stringify({ ...asks, answer: undefined }),
		])
			expect(parseTurn(bad), bad).toBeUndefined();
		// Lines collapsed, so nothing draws lines of its own into the item.
		expect(parseTurn(JSON.stringify({ ...asks, reason: "其他分支\n還在用。" }))).toMatchObject({
			reason: "其他分支 還在用。",
		});
		// Options a button cannot take are dropped, leaving the question.
		for (const options of [["只有一個"], ["a", "b", "c", "d", "e"], ["x".repeat(41), "y"], ["同", "同"], "1. 刪掉"])
			expect(parseTurn(JSON.stringify({ ...asks, options }))).toMatchObject({ options: [] });
	});

	test("turnPrompt gives the model where the agent is and its reply's end, and asks for Chinese", () => {
		const { system, user } = turnPrompt({
			where: "外部 agent w（session s）",
			cwd: "/repo",
			reply: `${"x".repeat(3000)}END`,
		});
		expect(system).toContain('{"asks": false}');
		expect(system).toContain("Traditional Chinese");
		expect(system).toContain("cannot answer the agent");
		expect(user).toContain("Agent: 外部 agent w（session s）");
		expect(user).toContain("Working directory: /repo");
		expect(user).toContain("END");
		expect(user.length).toBeLessThan(2_200);
	});

	test("modelTurnJudge makes one direct request with no tool, carrying the reply and the caller's signal", async () => {
		const faux = fauxProvider();
		const requests: { context: TranscriptContext; options: SimpleStreamOptions | undefined }[] = [];
		faux.setResponses([
			(request: TranscriptContext, options: SimpleStreamOptions | undefined) => {
				requests.push({ context: request, options });
				return fauxAssistantMessage(NOTHING);
			},
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const judge = modelTurnJudge(models, faux.getModel(), "faux-1");
		const signal = new AbortController().signal;

		expect(await judge({ where: "外部 agent w（session s）", reply: REPLY }, signal)).toBe(NOTHING);
		expect(requests).toHaveLength(1);
		const messages = requests[0]?.context.messages ?? [];
		expect(messages.flatMap((message) => (message.role === "system" ? (message.toolsAdded ?? []) : []))).toEqual([]);
		expect(messages.map((message) => message.role)).toEqual(["system", "user"]);
		const user = messages[1]?.role === "user" ? messages[1].content : "";
		expect(user).toContain("舊的 0003");
		expect(requests[0]?.options?.signal).toBe(signal);
	});

	test("a turn-end request that ends in an error throws", async () => {
		const faux = fauxProvider();
		faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded" })]);
		const models = createModels();
		models.setProvider(faux.provider);
		const judge = modelTurnJudge(models, faux.getModel(), "faux-1");
		await expect(judge({ where: "w", reply: REPLY }, new AbortController().signal)).rejects.toThrow("overloaded");
	});
});
