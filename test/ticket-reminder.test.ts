import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, expect, test, vi } from "vitest";
import { HUMAN_CHOSEN, HUMAN_TYPED, type Job, TICKET_REMINDED, TICKET_REMINDER } from "../src/core/domain/dispatch.ts";
import { eventBridge, JOB_DONE } from "../src/core/extensions/dispatch/bridge.ts";
import { Dispatches, dispatchExtension } from "../src/core/extensions/dispatch/index.ts";
import { promptItems } from "../src/core/extensions/dispatch/item.ts";
import { openHarness } from "../src/core/harness.ts";
import { openHumanPort } from "../src/core/human-port.ts";
import { NOTICE } from "../src/core/notice.ts";
import { Replies } from "../src/core/reply.ts";
import type { AgentState } from "../src/ports/agent.ts";
import type { SomaEvent } from "../src/ports/human.ts";
import { RexLike } from "./rex-like.ts";

// A ticket job whose prompt the human refuses, under `answerPrompts: "human"`: soma sends it its rule by code once it
// takes input, so it goes back to writing its card instead of waiting (card `decision-items`, milestone 10).

const context = BACKGROUND_CONTEXT;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

const pause = (ms = 200) => new Promise((resolve) => setTimeout(resolve, ms));

const PERMISSION: AgentState = {
	state: "blocked",
	kind: "permission",
	msg: "Bash command\ngit commit -am wip\n1. Yes\n2. Yes, and don't ask again\n3. No, and tell Claude what to do differently (esc)",
	fingerprint: "0123456789abcdef",
	options: [
		{ id: "1", label: "Yes" },
		{ id: "2", label: "Yes, and don't ask again" },
		{ id: "3", label: "No, and tell Claude what to do differently (esc)" },
	],
};
const NO = "No, and tell Claude what to do differently (esc)";
const ANSWER_NO = { option: "3", fingerprint: "0123456789abcdef" };
const TARGET = { card: "card-a", fingerprint: "0123456789abcdef", options: PERMISSION.options ?? [] };

async function database() {
	const directory = await mkdtemp(join(tmpdir(), "soma-ticket-reminder-"));
	cleanup.push(() => rm(directory, { recursive: true, force: true }));
	return join(directory, "soma.sqlite");
}

/**
 * One soma process over `db` with job card-a recorded working, a ticket job unless `ticket` is false: the event bridge
 * with its decision items and the HumanPort, prompts answered by `answerPrompts`. Each judgement recommends option 1.
 */
async function soma(
	db: string,
	agents: RexLike,
	{
		ticket = true,
		answerPrompts = "human",
		ready,
	}: { ticket?: boolean; answerPrompts?: "model" | "human"; ready?: Promise<void> } = {},
) {
	const faux = fauxProvider();
	faux.setResponses(Array.from({ length: 5 }, () => fauxAssistantMessage("好。")));
	const models = createModels();
	models.setProvider(faux.provider);
	const items = promptItems(agents, async () => '{"option": "1", "reason": "只是一個指令。"}');
	const harness = await openHarness(
		db,
		[dispatchExtension(agents, async (_repo, card) => `# ${card}`, undefined, answerPrompts), items.extension],
		context,
		{ models },
	);
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	await root.commit(async (tx) => {
		const doc = await tx.doc(Dispatches, root.id);
		if (doc.jobs.length > 0) return;
		const job: Job = {
			card: "card-a",
			agent: "card-a",
			sessionId: "s",
			status: { state: "working" },
			...(ticket && { ticket: "把登入逾時寫成一張卡" }),
			decisions: [],
		};
		doc.jobs.push(job);
	}, context);
	harness.resume();
	const human = await openHumanPort(harness, root, agents, context, {
		replyPollMs: 20,
		answerPrompts,
		...(ready !== undefined && { ready }),
	});
	const events: SomaEvent[] = [];
	const unsubscribe = human.subscribe((event) => events.push(event));
	const bridge = eventBridge(root, agents, context, answerPrompts === "human" ? items : undefined);
	const handled: Promise<void>[] = [];
	const unlisten = agents.onStatus((event) => handled.push(bridge.handle(event)));
	let stopped = false;
	const stop = async () => {
		if (stopped) return;
		stopped = true;
		unlisten();
		unsubscribe();
		await human.close();
		await harness.close(context);
	};
	/** Ends it as a crash would: the db goes first, so nothing in flight records its end. */
	const crash = async () => {
		stopped = true;
		unlisten();
		unsubscribe();
		await harness.close(context);
		await human.close().catch(() => {});
	};
	cleanup.push(stop);
	return {
		human,
		events,
		stop,
		crash,
		settle: async () => {
			await Promise.all(handled);
			await vi.waitFor(async () => {
				const { items: tasks } = await root.commit((tx) => tx.scanTasks({ kind: "soma.dispatch.item" }, 100), context);
				expect(tasks.every((task) => task.state.status === "terminal")).toBe(true);
			});
		},
		decisions: async () =>
			(await harness.snapshot(Dispatches, root.id, context))?.jobs
				.find((job) => job.card === "card-a")
				?.decisions.map(({ action, option, text, reason }) => ({ action, option, text, reason })) ?? [],
		replies: async () => (await harness.snapshot(Replies, root.id, context))?.replies ?? [],
		/** The notices told besides the item, by content. */
		notices: () =>
			events.flatMap((event) =>
				event.type === "notice" && event.kind !== "forwarded" && event.choices === undefined ? [event.content] : [],
			),
		/** What reached the root besides notices and recorded turns: inputs and their rounds' entries, and the rounds. */
		rootInputs: async () => ({
			entries: (await root.entries({ order: "ascending" }, 1000, undefined, context)).items
				.filter((entry) => entry.kind !== NOTICE && entry.kind !== JOB_DONE)
				.map((entry) => entry.kind),
			rounds: faux.state.callCount,
		}),
	};
}

const NONE = { entries: [], rounds: 0 };

/** A soma whose job card-a is blocked on the Bash prompt, its decision item told. */
async function blocked(options: Parameters<typeof soma>[2] = {}) {
	const db = await database();
	const agents = new RexLike();
	const run = await soma(db, agents, options);
	agents.emit("card-a", PERMISSION);
	await run.settle();
	return { db, agents, run };
}

const answered = { action: "answered", option: "3", text: undefined, reason: HUMAN_CHOSEN };
const reminded = { action: "replied", option: undefined, text: TICKET_REMINDER, reason: TICKET_REMINDED };

test("a press of no on a ticket job ends its turn, then sends the reminder once it takes input, once", async () => {
	const { agents, run } = await blocked();

	expect(await run.human.respond("card-a", ANSWER_NO)).toEqual({ sent: true });
	expect(agents.responses).toEqual([{ agent: "card-a", answer: ANSWER_NO, endTurn: true }]);
	await vi.waitFor(() => expect(agents.calls).toEqual(["respond card-a 3", `prompt card-a ${TICKET_REMINDER}`]));
	await vi.waitFor(async () => expect(await run.decisions()).toEqual([expect.anything(), answered, reminded]));
	// Waited on: the reminder goes once, and it is told by the decisions alone.
	agents.emit("card-a", { state: "idle" });
	await pause(300);
	expect(agents.calls).toHaveLength(2);
	expect(await run.replies()).toEqual([
		{ requestId: "remind:card-a:0123456789abcdef:1", declined: NO, outcome: { sent: true, declined: NO } },
	]);
	expect(run.events.filter((event) => event.type === "replied")).toEqual([]);
	expect(run.notices()).toEqual([]);
	expect(await run.rootInputs()).toEqual(NONE);
});

test("a press of yes on a ticket job sends no reminder and leaves its turn alone", async () => {
	const { agents, run } = await blocked();

	expect(await run.human.respond("card-a", { option: "1", fingerprint: ANSWER_NO.fingerprint })).toEqual({
		sent: true,
	});
	agents.emit("card-a", { state: "idle" });
	await pause(300);
	expect(agents.responses).toEqual([{ agent: "card-a", answer: { option: "1", fingerprint: ANSWER_NO.fingerprint } }]);
	expect(agents.calls).toEqual(["respond card-a 1"]);
	expect(await run.replies()).toEqual([]);
});

test("a reply naming the no presses it as a button would, and the reminder follows", async () => {
	const { agents, run } = await blocked();

	expect(await run.human.reply(TARGET, "3", { requestId: "web:a", entry: { kind: "chat.web" } })).toEqual({
		sent: true,
		chose: NO,
	});
	expect(agents.responses).toEqual([{ agent: "card-a", answer: ANSWER_NO, endTurn: true }]);
	await vi.waitFor(() => expect(agents.calls).toEqual(["respond card-a 3", `prompt card-a ${TICKET_REMINDER}`]));
});

test("free text refusing a ticket job's prompt is sent with the reminder as its last paragraph, each its own decision", async () => {
	const { agents, run } = await blocked();

	const outcome = await run.human.reply(TARGET, "不要 commit", { requestId: "web:b", entry: { kind: "chat.web" } });
	expect(outcome).toEqual({ sent: "pending", declined: NO });
	await vi.waitFor(() =>
		expect(agents.calls).toEqual(["respond card-a 3", `prompt card-a 不要 commit\n\n${TICKET_REMINDER}`]),
	);
	await vi.waitFor(async () =>
		expect(await run.decisions()).toEqual([
			expect.anything(),
			answered,
			{ action: "replied", option: undefined, text: "不要 commit", reason: HUMAN_TYPED },
			reminded,
		]),
	);
	await vi.waitFor(() =>
		expect(run.events).toContainEqual({ type: "replied", requestId: "web:b", outcome: { sent: true, declined: NO } }),
	);
	expect(await run.rootInputs()).toEqual(NONE);
});

test("a job that is no ticket is refused as before: no reminder after a press or a reply", async () => {
	const { agents, run } = await blocked({ ticket: false });

	await run.human.respond("card-a", ANSWER_NO);
	await pause(300);
	expect(agents.responses).toEqual([{ agent: "card-a", answer: ANSWER_NO }]);
	expect(agents.calls).toEqual(["respond card-a 3"]);

	agents.emit("card-a", PERMISSION);
	await run.settle();
	await run.human.reply(TARGET, "不要 commit", { requestId: "web:c", entry: { kind: "chat.web" } });
	await vi.waitFor(() => expect(agents.calls.at(-1)).toBe("prompt card-a 不要 commit"));
	expect(await run.decisions()).not.toContainEqual(expect.objectContaining({ reason: TICKET_REMINDED }));
});

test("when the model answers prompts, a ticket job's refusal by the human, a press or a reply, sends no reminder", async () => {
	const db = await database();
	const agents = new RexLike();
	const run = await soma(db, agents, { answerPrompts: "model" });
	agents.emit("card-a", { state: "working" });
	await run.settle();
	agents.emit("card-a", PERMISSION);
	await run.settle();

	await run.human.respond("card-a", ANSWER_NO);
	await pause(300);
	expect(agents.responses).toEqual([{ agent: "card-a", answer: ANSWER_NO }]);
	expect(agents.calls).toEqual(["respond card-a 3"]);

	agents.emit("card-a", PERMISSION);
	await run.settle();
	await run.human.reply(TARGET, "不要 commit", { requestId: "web:m", entry: { kind: "chat.web" } });
	await vi.waitFor(() =>
		expect(agents.calls).toEqual(["respond card-a 3", "respond card-a 3", "prompt card-a 不要 commit"]),
	);
	await pause(300);
	expect(agents.calls).toHaveLength(3);
	expect(await run.decisions()).not.toContainEqual(expect.objectContaining({ reason: TICKET_REMINDED }));
});

test("a reminder a crash left waiting is sent by the next start once its jobs are caught up, once", async () => {
	const { db, agents, run } = await blocked();
	agents.restAfterNo = undefined;
	await run.human.respond("card-a", ANSWER_NO);
	await vi.waitFor(async () => expect(await run.replies()).toHaveLength(1));
	await run.crash();

	let reconciled = () => {};
	const again = await soma(db, agents, { ready: new Promise<void>((resolve) => (reconciled = resolve)) });
	agents.emit("card-a", { state: "idle" });
	await pause();
	expect(agents.calls).toEqual(["respond card-a 3"]);
	reconciled();
	await vi.waitFor(() => expect(agents.calls).toEqual(["respond card-a 3", `prompt card-a ${TICKET_REMINDER}`]));
	await again.stop();

	// A third start finds it sent and sends nothing.
	const third = await soma(db, agents);
	await pause(300);
	expect(agents.calls).toHaveLength(2);
	expect(await third.decisions()).toEqual([expect.anything(), answered, reminded]);
});

test("a reminder that cannot go, its agent on another prompt, is told by a notice", async () => {
	const { agents, run } = await blocked();
	agents.restAfterNo = undefined;
	await run.human.respond("card-a", ANSWER_NO);
	await vi.waitFor(async () => expect(await run.replies()).toHaveLength(1));
	agents.emit("card-a", { ...PERMISSION, fingerprint: "2222222222222222" });

	await vi.waitFor(() =>
		expect(run.notices()).toEqual([
			`agent card-a（卡片 card-a）：你選了「${NO}」，但 agent 停在另一個提示上，沒有接收輸入，` +
				"依 ticket 規則提醒它只寫卡片的那段話沒有送出，它可能停著等指示。",
		]),
	);
	expect(agents.calls).toEqual(["respond card-a 3"]);
	// About the job, as its item was.
	const told = run.events.findLast((event) => event.type === "notice" && event.kind !== "forwarded");
	expect(told).toMatchObject({ kind: "report", job: { key: "card:card-a", name: "card-a" } });
	expect(await run.decisions()).not.toContainEqual(expect.objectContaining({ reason: TICKET_REMINDED }));
	expect(run.events.filter((event) => event.type === "replied")).toEqual([]);
});

test("a reminder a crash cut off while it may have been typing is told unsure, not as unsent, and not sent again", async () => {
	const { db, agents, run } = await blocked();
	agents.hangPrompt = true;
	await run.human.respond("card-a", ANSWER_NO);
	await vi.waitFor(() => expect(agents.calls).toEqual(["respond card-a 3", `prompt card-a ${TICKET_REMINDER}`]));
	await run.crash();

	agents.hangPrompt = false;
	const again = await soma(db, agents);
	agents.emit("card-a", { state: "idle" });
	await vi.waitFor(() =>
		expect(again.notices()).toEqual([
			`agent card-a（卡片 card-a）：你選了「${NO}」，但不確定依 ticket 規則提醒它只寫卡片的那段話有沒有送出，` +
				"請到 agent 的畫面確認。",
		]),
	);
	expect(agents.calls).toHaveLength(2);
});

test("main.ts gives the human port who answers prompts, so the reminder follows its setting", () => {
	const main = readFileSync(join(import.meta.dirname, "../src/main.ts"), "utf8");
	const port = main.slice(main.indexOf("openHumanPort(harness, root, agents, context, {"));

	expect(port.slice(0, port.indexOf("\n\t\t}),"))).toContain("answerPrompts: config.answerPrompts,");
});
