import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Conversation, Harness, TaskId } from "@earendil-works/pi-durable";
import { expect } from "vitest";
import { seqOf } from "../../../src/adapters/rex/agent-port.ts";
import { Deferrals, deferExtension } from "../../../src/core/extensions/defer/index.ts";
import {
	AGENT_BLOCKED,
	eventBridge,
	handoverBridge,
	JOB_DONE,
	reconcileDispatches,
} from "../../../src/core/extensions/dispatch/bridge.ts";
import { Dispatches, dispatchExtension } from "../../../src/core/extensions/dispatch/index.ts";
import { reclaimer } from "../../../src/core/extensions/dispatch/reclaim.ts";
import { openHarness } from "../../../src/core/harness.ts";
import { NOTICE } from "../../../src/core/notice.ts";
import type { AgentState } from "../../../src/ports/agent.ts";
import type { AgentHandover } from "../../../src/ports/handover.ts";
import type { ReopenChoices } from "../../../src/ports/human.ts";
import { turnNotice } from "../../turn-notice.ts";
import { cleanUp } from "../acp/fake.ts";
import type { Block } from "../rex/fake.ts";
import { sides, sleep } from "./fake.ts";

export const context = BACKGROUND_CONTEXT;
// A request id goes with the db: the soma after this one must not get its words back as already said.
let said = 0;
/** The harnesses a test left open, which each test file's afterEach closes. */
export const open: Harness[] = [];
/** Closes what a test left open, and the fakes' leftovers. */
export async function closeAll() {
	for (const harness of open.splice(0)) await harness.close(context);
	await cleanUp();
}

/**
 * The real core over both sides, started as main.ts starts it, with a faux model that takes the human's words: 派 <card>
 * dispatches, 看 <card> shows the job, 回覆 <card> <text> replies, 畫面 <card> reads its screen, 工作 lists the jobs, 外面
 * the foreign agents and 選 <card> <fingerprint> answers a prompt, as a wake it had pending would. It does nothing for a
 * wake itself. `results` holds every tool result the model was handed.
 */
export async function core(
	options: Parameters<typeof sides>[0] & {
		brief?: string;
		settledOn?: (root: Conversation) => Conversation;
		/** The handover `show_job` is given, over the port's own. */
		handover?: (agents: AgentHandover) => AgentHandover;
		/** Takes what the event bridge fails with, as main.ts logs it, instead of failing the test. */
		bridgeErrors?: unknown[];
	} = {},
) {
	const both = await sides(options);
	const results: unknown[] = [];
	const faux = fauxProvider();
	faux.setResponses(
		Array.from({ length: 30 }, () => (request: { messages: { role: string; content: unknown }[] }) => {
			const last = request.messages.at(-1);
			if (last?.role === "toolResult") {
				const content = last.content as { text: string }[];
				// A tool that threw answers with the error's message, which is no JSON.
				const answer = content[0]?.text ?? "null";
				results.push(/^[[{]|^null$/.test(answer) ? JSON.parse(answer) : answer);
				return fauxAssistantMessage("好。");
			}
			if (JSON.stringify(last?.content ?? "").includes("[bridge]")) return fauxAssistantMessage("好。");
			const [, verb, card = "", rest = ""] =
				/(派|看|回覆|畫面|工作|外面|選) ?([a-z0-9-]*) ?([^"]*)/.exec(JSON.stringify(last?.content ?? "")) ?? [];
			const call = (name: string, args: Record<string, string>) =>
				fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
			if (verb === "派") return call("dispatch", { card, repo: both.acp.cwd });
			if (verb === "看") return call("show_job", { card });
			if (verb === "回覆") return call("reply", { card, text: rest, reason: "the human answered" });
			if (verb === "畫面") return call("screen", { card });
			if (verb === "工作") return call("jobs", {});
			if (verb === "外面") return call("foreign_agents", {});
			if (verb === "選") return call("respond", { card, option: "1", fingerprint: rest, reason: "its wake" });
			return fauxAssistantMessage("好。");
		}),
	);
	const models = createModels();
	models.setProvider(faux.provider);
	let reconciled: () => void = () => {};
	const ready = new Promise<void>((resolve) => {
		reconciled = resolve;
	});
	const defers = deferExtension(both.agents, {
		pollMs: 20,
		readyMs: 5_000,
		retryMs: 50,
		reclaim: (agent) => ready.then(() => reclaimer(root, both.agents, context)(agent)),
	});
	const harness = await openHarness(
		join(both.acp.cwd, "..", "soma.sqlite"),
		[
			dispatchExtension(
				both.agents,
				async (_repo, card) => `# ${card}\n\n${options.brief ?? "the word is KIWI"}`,
				options.handover?.(both.agents) ?? both.agents,
			),
			defers.extension,
		],
		context,
		{ models },
	);
	open.push(harness);
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	harness.resume();
	const quietOnceClosed = (error: unknown) => {
		if (open.includes(harness)) throw error;
	};
	const offSettled = options.settledOn
		? handoverBridge(options.settledOn(root), both.agents, context).listen(() => {})
		: handoverBridge(root, both.agents, context).listen(quietOnceClosed);
	await both.agents.heard();
	await reconcileDispatches(root, both.agents, context, await both.agents.dormant());
	reconciled();
	const bridge = eventBridge(root, both.agents, context);
	const { bridgeErrors } = options;
	const offEvents = bridge.listen(bridgeErrors ? (error) => bridgeErrors.push(error) : quietOnceClosed);
	const off = () => {
		offEvents();
		offSettled();
	};
	const job = async (agent = "card-a") =>
		(await harness.snapshot(Dispatches, root.id, context))?.jobs.find((each) => each.agent === agent);
	const entries = async (kind: string) =>
		(await root.entries({ order: "ascending" }, 1000, undefined, context)).items.filter((entry) => entry.kind === kind);
	return {
		...both,
		off,
		results,
		job,
		bridge,
		root,
		/** The offers to open a session again that the notices carry, in order. */
		offers: async () =>
			(await entries(NOTICE)).flatMap((entry) => {
				const { choices } = entry.data as { choices?: ReopenChoices };
				return choices?.reopen === undefined ? [] : [choices];
			}),
		wakes: async () => (await entries(AGENT_BLOCKED)).length,
		// Without the question soma hands the human for each wake the model leaves alone, as this model leaves every one:
		// it lands once the wake's round is over, at no fixed point among the notices these tests are about. Without the
		// outcome notice of each turn recorded too, which `turnNotices` lists: a 需要你 question stays.
		notices: async () =>
			(await entries(NOTICE))
				.filter((entry) => !turnNotice(entry.data))
				.map((entry) => (entry.data as { content: string }).content)
				.filter((content) => !content.includes("soma 的模型沒有決定")),
		/** The key of the job each of `notices` is about, in the same order. */
		noticeJobs: async () =>
			(await entries(NOTICE))
				.map((entry) => entry.data as { content: string; job?: { key: string } })
				.filter((data) => !turnNotice(data) && !data.content.includes("soma 的模型沒有決定"))
				.map((data) => data.job?.key),
		turnNotices: async () =>
			(await entries(NOTICE))
				.filter((entry) => turnNotice(entry.data))
				.map((entry) => (entry.data as { content: string }).content),
		turns: async () => (await entries(JOB_DONE)).map((entry) => entry.data as { outcome: string }),
		say: async (content: string) => {
			const submission = await root.submit({ type: "input", content, requestId: `t:${said++}` }, context);
			expect((await submission.wait(context)).status).toBe("done");
			await root.waitForIdle(context);
		},
		until: async (ok: () => boolean | Promise<boolean>, what = "the condition") => {
			for (const deadline = Date.now() + 8_000; !(await ok()); await sleep(10)) {
				if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
			}
		},
		defer: async (at: string, instruction: string, agent = "card-a") => {
			const reply = await defers.defer(root, { agent, at, instruction }, context);
			// Whatever reclaim it started after replying, done.
			await defers.reclaiming();
			if (!reply.accepted) throw new Error(reply.reason);
			return reply.id;
		},
		outcome: async (id: string) => (await harness.waitForTask(Number(id) as TaskId, context)).state.outcome,
		deferrals: async () => (await harness.snapshot(Deferrals, root.id, context))?.items ?? {},
		/** The job's reclaim is in this phase, as a deferral's task or a failed stop would have left it. */
		reclaims: (phase: "failed" | "sending") =>
			root.commit(async (tx) => {
				const doc = await tx.doc(Dispatches, root.id);
				doc.jobs = doc.jobs.map((each) => ({ ...each, reclaim: { phase } }));
			}, context),
		/** The job's last finished turn stated this. */
		stated: (outcome: "完成") =>
			root.commit(async (tx) => {
				const doc = await tx.doc(Dispatches, root.id);
				doc.jobs = doc.jobs.map((each) => ({ ...each, outcome }));
			}, context),
		/** The job is a session handed off with `soma defer`, as one a hand-off's fire recorded. */
		handedOff: () =>
			root.commit(async (tx) => {
				const doc = await tx.doc(Dispatches, root.id);
				doc.jobs = doc.jobs.map((each) => ({ ...each, handoff: true as const }));
			}, context),
		/** The job's status becomes `idle`, as after a cancelled turn: one a reconcile would report gone if it is not listed. */
		rest: () =>
			root.commit(async (tx) => {
				const doc = await tx.doc(Dispatches, root.id);
				doc.jobs = doc.jobs.map((each) => ({ ...each, status: { state: "idle" } }));
			}, context),
		/** Ends this soma as a kill would for what the next one finds: its agents gone, its db closed. */
		end: async () => {
			off();
			await both.acp.end();
			open.splice(open.indexOf(harness), 1);
			await harness.close(context);
		},
	};
}

export type Soma = Awaited<ReturnType<typeof core>>;

/** Dispatches card-a over ACP and waits for its brief's turn to be recorded. */
export async function dispatched(soma: Soma) {
	await soma.say("派 card-a");
	await soma.until(async () => (await soma.job())?.outcome !== undefined, "the brief's turn");
}

/** Now, as rex stamps a record: a transcript written after it is written after the turn's end. */
export const stamped = (state: string) => ({ state, updated_at: new Date().toISOString().replace("Z", "000+00:00") });

/** The window's claude runs a turn as real claude does: it reports working, then done, and writes its reply a little later. */
export async function turn(soma: Soma, reply: string) {
	const window = soma.blocks.at(-1) as Block;
	const working = stamped("working");
	window.records = [working];
	soma.hangar.emit(soma.hangar.status(window.block, working));
	await sleep(5);
	const done = stamped("done");
	window.records = [done];
	soma.hangar.emit(soma.hangar.status(window.block, done));
	const entry = await soma.entry();
	// What the ACP side would read now: the transcript's last record, the turn before this one.
	const before = await soma.acp.port.readResult("card-a");
	await sleep(30);
	soma.wrote(entry, reply);
	return before;
}

/** card-a has finished its brief, and now runs `prompt`, a turn still going as this returns, in `state`. */
export async function busy(soma: Soma, prompt: string, state: "working" | "blocked" = "working") {
	await dispatched(soma);
	const told = await soma.notices();
	const turns = await soma.turns();
	const before = await soma.job();
	await soma.say(`回覆 card-a ${prompt}`);
	await soma.until(async () => (await soma.job())?.status.state === state, `the job ${state}`);
	return { told, turns, before };
}

export const blockedOn = async (soma: Soma) => (await soma.job())?.status as Extract<AgentState, { state: "blocked" }>;

export const cutTurn = "Its running turn was cut.";
export const prompted = "approve touch probe.txt\nCreate probe.txt";

/** A window's idle that says nothing new, under a seq of its own, as the window's claude settling reports it. */
export function settles(soma: Soma, at: string) {
	const window = soma.blocks.at(-1) as Block;
	const settled = { state: "idle", updated_at: `2026-10-27T01:02:${at}.000000+08:00` };
	window.records = [settled];
	soma.hangar.emit(soma.hangar.status(window.block, settled));
	return seqOf(settled);
}

/** The conversation as the handover bridge sees it: its next `times` commits fail. */
export const commitsFail = (times: { left: number }) => (root: Conversation) =>
	({
		id: root.id,
		commit: (change: never, on: never) =>
			times.left-- > 0 ? Promise.reject(new Error("the db is away")) : root.commit(change, on),
	}) as unknown as Conversation;

export const rejects = () => Promise.reject(new Error("rex hiccup"));

// Ahead of the clock by a little more each time, so no two reports in one millisecond share a seq.
export let reported = 0;

/** The window reports `state` under a seq of its own, and that seq. */
export function reports(soma: Soma, state: "working" | "blocked" | "idle") {
	const window = soma.blocks.at(-1) as Block;
	const at = new Date(Date.now() + ++reported).toISOString().replace("Z", "000+00:00");
	const record = { state, updated_at: at };
	window.records = [record];
	soma.hangar.emit(soma.hangar.status(window.block, record));
	return seqOf(record) as number;
}

/** The job has taken the status of this seq: a window that settles may report the same record again above it. */
export const reached = (soma: Soma, seq: number) =>
	soma.until(async () => ((await soma.job())?.seq ?? 0) >= seq, "the job to take the status");

/** The rex side refuses the window plainly, or as a client that gave up on it, with nothing opened. */
export function failsWindow(soma: Soma, failure: Error) {
	const original = soma.hangar.client.call.bind(soma.hangar.client);
	soma.hangar.client.call = async (method, payload, schema) => {
		if (method === "session.new_window") throw failure;
		return original(method, payload, schema);
	};
}

/** Rex answers no `session.new_window` from now on, and opens its window all the same. */
export function hangsAfterWindow(soma: Soma): void {
	const original = soma.hangar.client.call.bind(soma.hangar.client);
	soma.hangar.client.call = async (method, payload, schema) => {
		const reply = await original(method, payload, schema);
		if (method === "session.new_window") await new Promise(() => {});
		return reply;
	};
}

export const onRex = "its window is card-a in session hangar";
export const backOnAcp = "is back on ACP";
export const counted = (notices: string[], text: string) => notices.filter((notice) => notice.includes(text)).length;

/** The next soma on what `soma` left, after a kill: its agents gone, its db closed. */
export async function again(soma: Soma, options: Parameters<typeof core>[0] = {}) {
	await soma.end();
	return core({ restartOf: soma.acp.cwd, blocks: soma.blocks, ...options });
}

/** One notice names the window and its session, and block label, listing and job all hold the claude session. */
export async function toldOnRexOnce(soma: Soma, acpSessionId: string) {
	await soma.until(async () => counted(await soma.notices(), onRex) === 1, "the notice of the move");
	await soma.until(async () => (await soma.job())?.sessionId === acpSessionId, "the job to take the session");
	expect(soma.blocks.at(-1)?.label).toBe(acpSessionId);
	expect(await soma.agents.list()).toMatchObject([{ name: "card-a", sessionId: acpSessionId }]);
}

export const gone = "不見了";
export const noWindow = "no window of it is open now";
