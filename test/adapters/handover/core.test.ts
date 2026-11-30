import { copyFile, mkdir, readFile, realpath, rm, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Conversation, Harness, TaskId } from "@earendil-works/pi-durable";
import { afterEach, expect, test } from "vitest";
import type { AcpAgentPort } from "../../../src/adapters/acp/agent-port.ts";
import { HANDOVER_GRACE_MS } from "../../../src/adapters/handover/agent-port.ts";
import { type createRexAgentPort, LEFT_SESSION, seqOf } from "../../../src/adapters/rex/agent-port.ts";
import { RexRpcError, RexTransportError } from "../../../src/adapters/rex/client.ts";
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
import { type AgentHandover, type HandoverSettling, type Settled, TakeRefused } from "../../../src/ports/handover.ts";
import { cleanUp, codeMode } from "../acp/fake.ts";
import { type Block, fixture, HANGAR } from "../rex/fake.ts";
import { AT_IDLE, alive, fakeClock, sides, sleep } from "./fake.ts";

const context = BACKGROUND_CONTEXT;
// A request id goes with the db: the soma after this one must not get its words back as already said.
let said = 0;
const open: Harness[] = [];
afterEach(async () => {
	for (const harness of open.splice(0)) await harness.close(context);
	await cleanUp();
});

/**
 * The real core over both sides, started as main.ts starts it, with a faux model that takes the human's words: 派 <card>
 * dispatches, 看 <card> shows the job, 回覆 <card> <text> replies, 畫面 <card> reads its screen, 工作 lists the jobs, 外面
 * the foreign agents and 選 <card> <fingerprint> answers a prompt, as a wake it had pending would. It does nothing for a
 * wake itself. `results` holds every tool result the model was handed.
 */
async function core(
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
		wakes: async () => (await entries(AGENT_BLOCKED)).length,
		// Without the question soma hands the human for each wake the model leaves alone, as this model leaves every one:
		// it lands once the wake's round is over, at no fixed point among the notices these tests are about.
		notices: async () =>
			(await entries(NOTICE))
				.map((entry) => (entry.data as { content: string }).content)
				.filter((content) => !content.includes("soma 的模型沒有決定")),
		turns: async () => (await entries(JOB_DONE)).map((entry) => entry.data as { outcome: string; notified: boolean }),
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
			if (!reply.accepted) throw new Error(reply.reason);
			return reply.id;
		},
		/** A Claude Code session's own `soma defer`, as the drop directory hands it to `defer`. */
		handoff: async (session: string, cwd: string, at: string, instruction: string) => {
			const reply = await defers.defer(root, { session, cwd, at, instruction }, context);
			if (!reply.accepted) throw new Error(reply.reason);
			return reply.id;
		},
		/** When the deferral falls due, as its notices name it. */
		due: async (id: string) =>
			new Date(
				((await harness.getTask(Number(id) as TaskId, context))?.input as { at: number } | undefined)?.at ?? 0,
			).toISOString(),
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

type Soma = Awaited<ReturnType<typeof core>>;

/** Dispatches card-a over ACP and waits for its brief's turn to be recorded. */
async function dispatched(soma: Soma) {
	await soma.say("派 card-a");
	await soma.until(async () => (await soma.job())?.outcome !== undefined, "the brief's turn");
}

/** Now, as rex stamps a record: a transcript written after it is written after the turn's end. */
const stamped = (state: string) => ({ state, updated_at: new Date().toISOString().replace("Z", "000+00:00") });

/** The window's claude runs a turn as real claude does: it reports working, then done, and writes its reply a little later. */
async function turn(soma: Soma, reply: string) {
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

test("the human asks to see a job: it moves, they are told once naming the window, and jobs lists it under its name and card", async () => {
	const soma = await core();
	await dispatched(soma);
	const before = await soma.job();
	const { acpSessionId } = await soma.entry();
	expect(before?.sessionId).not.toBe(acpSessionId);

	await soma.say("看 card-a");

	expect(soma.results.at(-1)).toEqual({
		handedOver: true,
		window: "card-a",
		session: "hangar",
		sessionId: acpSessionId,
		ready: true,
	});
	const notices = await soma.notices();
	expect(notices).toEqual([expect.stringContaining("its window is card-a in session hangar")]);
	expect(soma.windowsOpened()).toHaveLength(1);
	expect(await soma.job()).toEqual({
		...before,
		sessionId: acpSessionId,
		status: { state: "idle" },
		seq: seqOf(AT_IDLE),
	});
	await soma.say("工作");
	expect(soma.results.at(-1)).toMatchObject([{ card: "card-a", agent: "card-a", sessionId: acpSessionId }]);

	// Asked again, it is refused and no one is told again.
	await soma.say("看 card-a");
	expect(soma.results.at(-1)).toMatchObject({ handedOver: false, refusal: "not_acp" });
	expect(await soma.notices()).toEqual(notices);
	expect(soma.windowsOpened()).toHaveLength(1);
	soma.off();
});

test("after the handover screen reads the pane, and a reply goes into the pane and its turn is recorded by the bridge", async () => {
	const soma = await core();
	await dispatched(soma);
	await soma.say("看 card-a");
	(soma.blocks[0] as Block).screen = "❯ what the pane shows";

	await soma.say("畫面 card-a");
	expect(soma.results.at(-1)).toEqual({ text: "❯ what the pane shows" });

	await soma.say("回覆 card-a the word again");
	expect(soma.typed()).toEqual(["the word again"]);
	expect(soma.results.at(-1)).toEqual({ sent: true });
	expect((await soma.job())?.decisions).toMatchObject([{ action: "replied", text: "the word again" }]);

	const before = await soma.onRex.readResult("card-a");
	const acpRead = await turn(soma, "結果：完成\nKIWI");
	await soma.until(async () => (await soma.job())?.outcome === "完成", "the reply's turn");

	// The turn's end came before its reply: the ACP side reads the record before it, and the rex side waits for the reply.
	expect(acpRead?.id).toBe(before?.id);
	const result = await soma.agents.readResult("card-a");
	expect(result?.text).toBe("結果：完成\nKIWI");
	expect(result?.id).not.toBe(before?.id);
	expect(await soma.job()).toMatchObject({ status: { state: "done" }, outcome: "完成", resultId: result?.id });
	expect((await soma.turns()).at(-1)).toMatchObject({ outcome: "完成" });
	expect(await soma.pids()).toHaveLength(1);
	soma.off();
});

test("a hand-off job over ACP whose turn ends 完成 with nothing deferred is stopped", async () => {
	const soma = await core();
	await dispatched(soma);
	await soma.handedOff();
	// The fake agent's ASK turn ends 結果：完成 once its permission prompt is answered.
	await soma.say("回覆 card-a ASK");
	await soma.until(async () => (await soma.job())?.status.state === "blocked", "the prompt");
	await soma.say(`選 card-a ${(await blockedOn(soma)).fingerprint}`);
	await soma.until(async () => (await soma.job())?.reclaim?.phase === "stopped", "the hand-off job stopped");
	expect(await soma.job()).toMatchObject({ outcome: "完成" });
	soma.off();
});

test("a hand-off job handed over to a window whose turn ends 完成 with nothing deferred is not stopped", async () => {
	const shown = await core();
	await dispatched(shown);
	await shown.handedOff();
	await shown.say("看 card-a");
	await turn(shown, "結果：完成\nKIWI");
	await shown.until(async () => (await shown.job())?.outcome === "完成", "the window's turn");
	await sleep(100);
	expect(await shown.job()).toMatchObject({ handoff: true, status: { state: "done" } });
	expect((await shown.job())?.reclaim).toBeUndefined();
	expect(shown.hangar.methods()).not.toContain("block.close");
	expect(shown.blocks).toHaveLength(1);
	shown.off();
});

test("a window that reports its first idle and settles records no turn, and sends no brief again", async () => {
	const soma = await core();
	await dispatched(soma);
	const turns = (await soma.turns()).length;

	await soma.say("看 card-a");

	const window = soma.blocks[0] as Block;
	soma.hangar.emit(soma.hangar.status(window.block, AT_IDLE));
	const settled = { state: "idle", updated_at: "2026-10-27T01:02:09.000000+08:00" };
	window.records = [settled];
	soma.hangar.emit(soma.hangar.status(window.block, settled));
	await soma.until(async () => (await soma.job())?.status.state === "idle", "the window's idle");
	await sleep(100);

	expect(await soma.turns()).toHaveLength(turns);
	expect(soma.typed()).toEqual([]);
	soma.off();
});

test("a job that deferred after the handover is stopped and resumed the rex way, and gets its instruction in the new window", async () => {
	const soma = await core();
	await dispatched(soma);
	await soma.say("看 card-a");
	const { acpSessionId } = await soma.entry();
	const pids = await soma.pids();

	const id = await soma.defer("PT1S", "the instruction");
	await soma.until(() => soma.hangar.methods().includes("block.close"), "the reclaim");
	await soma.until(async () => (await soma.job())?.reclaim?.phase === "stopped", "the job stopped");
	expect(soma.blocks).toEqual([]);
	expect(await soma.notices()).toHaveLength(1);

	expect(await soma.outcome(id)).toEqual({ status: "completed", result: "sent" });

	const [first, second, ...more] = soma.windowsOpened();
	expect(more).toEqual([]);
	expect(second?.payload).toEqual(first?.payload);
	expect(JSON.stringify(second?.payload)).toContain(`claude --resume ${acpSessionId} --model 'claude-fake-1'`);
	expect(soma.typed()).toEqual([expect.stringContaining("the instruction")]);
	// No process over ACP came back for it, and no one was told of anything more.
	expect(await soma.pids()).toEqual(pids);
	expect(await readFile(join(soma.acp.cwd, "..", "projects", "loaded"), "utf8").catch(() => "")).toBe("");
	expect(await soma.notices()).toHaveLength(1);
	soma.off();
});

const CLEARED = "7b1f2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

test("a /clear in a moved job's window ends it error, with no notice and no turn, and its deferral types, closes and opens nothing", async () => {
	const soma = await core();
	await dispatched(soma);
	await soma.say("看 card-a");
	const entry = await soma.entry();
	const notices = await soma.notices();
	const turns = await soma.turns();

	await soma.cleared(CLEARED);
	// A turn after the /clear, its reply in the new session's transcript, and one more in the job's own for good measure.
	await turn(soma, "結果：完成\nafter the clear");
	soma.wrote({ ...entry, acpSessionId: CLEARED }, "結果：需要你\nafter the clear");
	await soma.until(async () => (await soma.job())?.status.state === "error", "the job to end");
	await sleep(200);

	expect((await soma.job())?.status).toEqual({ state: "error", msg: LEFT_SESSION });
	expect(await soma.turns()).toEqual(turns);
	expect(await soma.notices()).toEqual(notices);

	const id = await soma.defer("PT1S", "the instruction");
	expect(await soma.outcome(id)).toEqual({ status: "completed", result: "failed" });
	expect(soma.typed()).toEqual([]);
	expect(soma.hangar.methods()).not.toContain("block.close");
	expect(soma.windowsOpened()).toHaveLength(1);
	expect(soma.blocks).toHaveLength(1);
	expect((await soma.job())?.status).toEqual({ state: "error", msg: LEFT_SESSION });
	expect(await soma.turns()).toEqual(turns);
	soma.off();
});

test("a restart with a moved job's window /clear-ed since reports it error again, telling nothing and starting nothing", async () => {
	const first = await core();
	await dispatched(first);
	await first.say("看 card-a");
	await first.until(async () => (await first.job())?.status.state === "idle", "the window's idle");
	const notices = await first.notices();
	const turns = await first.turns();

	// Cleared while soma was down: the window reports nothing new, its record the one the job holds.
	await first.cleared(CLEARED);
	const soma = await again(first);
	await sleep(200);

	expect((await soma.job())?.status).toEqual({ state: "error", msg: LEFT_SESSION });
	expect(await soma.agents.list()).toMatchObject([{ name: "card-a", status: { state: "error", msg: LEFT_SESSION } }]);
	expect(await soma.notices()).toEqual(notices);
	expect(await soma.turns()).toEqual(turns);
	// This soma's rex has seen no call but its own.
	expect(soma.typed()).toEqual([]);
	expect(soma.hangar.methods()).not.toContain("block.close");
	expect(soma.windowsOpened()).toEqual([]);
	expect(soma.blocks).toHaveLength(1);
	soma.off();
});

test("the idle a /clear reports before claude rewrites its pid file records no turn, and the job ends error after it", async () => {
	// Measured on claude 2.1.329: /clear reports an idle, and its pid file names the new session some 30 ms later, by the
	// time the core reads what that idle ended on.
	let clearing = false;
	let soma: Soma | undefined;
	const logged: unknown[] = [];
	soma = await core({
		bridgeErrors: logged,
		to: (port) => ({
			...port,
			readResult: async (agent: string) => {
				if (clearing) await soma?.cleared(CLEARED);
				return port.readResult(agent);
			},
		}),
	});
	await dispatched(soma);
	await soma.say("看 card-a");
	await soma.until(async () => (await soma?.job())?.status.state === "idle", "the window's idle");
	const notices = await soma.notices();
	const turns = await soma.turns();

	clearing = true;
	reports(soma, "idle");
	await soma.until(async () => (await soma?.job())?.status.state === "error", "the job to end");

	expect((await soma.job())?.status).toEqual({ state: "error", msg: LEFT_SESSION });
	expect(await soma.turns()).toEqual(turns);
	expect(await soma.notices()).toEqual(notices);
	// The idle's read is what dropped it, which the soma logs once.
	expect(logged).toEqual([new Error(`rex agent card-a: ${LEFT_SESSION}`)]);
	soma.off();
});

/** A soma whose window's next idle is a /clear's, whose pid file claude rewrites once the core's read of that idle returned. */
async function clearedAfterRead(options: Parameters<typeof core>[0] = {}) {
	let clearing = false;
	let soma: Soma | undefined;
	soma = await core({
		...options,
		to: (port) => ({
			...port,
			readResult: async (agent: string) => {
				const read = await port.readResult(agent);
				if (clearing) await soma?.cleared(CLEARED);
				return read;
			},
		}),
	});
	await dispatched(soma);
	await soma.say("看 card-a");
	await soma.until(async () => (await soma?.job())?.status.state === "idle", "the window's idle");
	const clear = () => {
		clearing = true;
		return reports(soma, "idle");
	};
	return { soma, clear };
}

test("the idle a /clear reports, read before claude rewrites its pid file, is followed within a second by the job's error", async () => {
	const logged: unknown[] = [];
	const { soma, clear } = await clearedAfterRead({ bridgeErrors: logged });
	const notices = await soma.notices();
	const turns = await soma.turns();

	const idle = clear();
	await reached(soma, idle);
	await soma.until(async () => (await soma.job())?.status.state === "error", "the job to end");

	expect(await soma.job()).toMatchObject({ status: { state: "error", msg: LEFT_SESSION }, seq: idle + 0.5 });
	expect(await soma.agents.list()).toMatchObject([{ name: "card-a", status: { state: "error", msg: LEFT_SESSION } }]);
	expect(await soma.turns()).toEqual(turns);
	expect(await soma.notices()).toEqual(notices);
	expect(logged).toEqual([]);
	soma.off();
});

test("while the core still holds a /clear-ed job idle, its deferral's reclaim closes nothing, and its prompt types nothing", async () => {
	// The look at the pid file after the idle comes too late for this test, so the core holds the idle throughout.
	const { soma, clear } = await clearedAfterRead({ clearMs: 60_000 });
	const turns = await soma.turns();
	const idle = clear();
	await reached(soma, idle);
	expect(await soma.agents.list()).toMatchObject([{ name: "card-a", status: { state: "error", msg: LEFT_SESSION } }]);

	const id = await soma.defer("PT1S", "the instruction");
	expect(await soma.outcome(id)).toEqual({ status: "completed", result: "failed" });

	expect(await soma.job()).toMatchObject({ status: { state: "idle" }, seq: idle });
	expect(soma.typed()).toEqual([]);
	expect(soma.hangar.methods()).not.toContain("block.close");
	expect(soma.windowsOpened()).toHaveLength(1);
	expect(soma.blocks).toHaveLength(1);
	expect(await soma.turns()).toEqual(turns);
	soma.off();
});

test("a restart after a re-check went out above the window's record, /clear-ed with no record since, tells nothing", async () => {
	const first = await core();
	await dispatched(first);
	await first.say("看 card-a");
	await first.until(async () => (await first.job())?.status.state === "idle", "the window's idle");
	const window = first.blocks.at(-1) as Block;
	for (const state of ["working", "done", "idle"]) {
		const record = stamped(state);
		window.records = [record];
		first.hangar.emit(first.hangar.status(window.block, record));
		await sleep(5);
	}
	const idle = seqOf(window.records?.[0] as never) as number;
	// Written past replyMs, so the read is cut short and the re-check reports the idle once more, above its record.
	await sleep(180);
	first.wrote(await first.entry(), "結果：完成\nlate reply");
	await first.until(async () => (await first.job())?.seq === idle + 1, "the re-check");
	const notices = await first.notices();
	const turns = await first.turns();

	await first.cleared(CLEARED);
	const soma = await again(first);
	await sleep(200);

	expect(await soma.job()).toMatchObject({ status: { state: "error", msg: LEFT_SESSION }, seq: idle + 0.5 });
	expect(await soma.notices()).toEqual(notices);
	expect(await soma.turns()).toEqual(turns);
	soma.off();
});

test("foreign_agents names the human's panes, never a job over ACP or a job handed over", async () => {
	const human: Block = { name: "mine", block: "block:human", argv0: "claude", cwd: "/home/me", records: [AT_IDLE] };
	const soma = await core({ others: [{ id: "session:work", label: "work", blocks: [human] }] });
	await dispatched(soma);
	const ids = () => (soma.results.at(-1) as { id: string }[]).map((agent) => agent.id);

	await soma.say("外面");
	expect(ids()).toEqual(["block:human"]);
	expect(soma.windowsOpened()).toEqual([]);

	await soma.say("看 card-a");
	await soma.say("外面");
	expect(ids()).toEqual(["block:human"]);
	soma.off();
});

/** card-a has finished its brief, and now runs `prompt`, a turn still going as this returns, in `state`. */
async function busy(soma: Soma, prompt: string, state: "working" | "blocked" = "working") {
	await dispatched(soma);
	const told = await soma.notices();
	const turns = await soma.turns();
	const before = await soma.job();
	await soma.say(`回覆 card-a ${prompt}`);
	await soma.until(async () => (await soma.job())?.status.state === state, `the job ${state}`);
	return { told, turns, before };
}

const blockedOn = async (soma: Soma) => (await soma.job())?.status as Extract<AgentState, { state: "blocked" }>;

const cutTurn = "Its running turn was cut.";
const prompted = "approve touch probe.txt\nCreate probe.txt";

test("a working job: the human asks, its turn is cut and it moves, told once, and nothing of the cut turn is recorded", async () => {
	const soma = await core();
	const { turns, before } = await busy(soma, "SPIN");
	const { acpSessionId } = await soma.entry();

	await soma.say("看 card-a");

	expect(soma.results.at(-1)).toEqual({
		handedOver: true,
		window: "card-a",
		session: "hangar",
		sessionId: acpSessionId,
		ready: true,
		cut: {},
	});
	const notices = await soma.notices();
	expect(notices).toEqual([expect.stringContaining("its window is card-a in session hangar")]);
	expect(notices[0]).toContain(cutTurn);
	expect(notices[0]).toContain("Tell it in the window how to go on");
	expect(notices[0]).not.toContain("will not ask again");
	expect(notices[0]).not.toContain("partial");
	await sleep(100);
	expect(await soma.turns()).toEqual(turns);
	expect(await soma.notices()).toEqual(notices);
	const job = await soma.job();
	expect(job?.outcome).toBe(before?.outcome);
	expect(job?.outcome).toBe("未知");
	expect(job?.sessionId).toBe(acpSessionId);
	expect(job?.resultId).toBe((await soma.agents.readResult("card-a"))?.id);
	expect(job?.resultId).not.toBe(before?.resultId);
	soma.off();
});

test("after the cut, the window's idles record no turn, and jobs lists the window's state", async () => {
	const soma = await core();
	const { turns } = await busy(soma, "SPIN");
	await soma.say("看 card-a");

	const window = soma.blocks[0] as Block;
	const settled = { state: "idle", updated_at: "2026-10-27T01:02:09.000000+08:00" };
	window.records = [settled];
	soma.hangar.emit(soma.hangar.status(window.block, settled));
	await soma.until(async () => (await soma.job())?.seq === seqOf(settled), "the window's idle");
	await sleep(50);

	expect(await soma.turns()).toEqual(turns);
	await soma.say("工作");
	expect(soma.results.at(-1)).toMatchObject([{ card: "card-a", status: { state: "idle" }, seq: seqOf(settled) }]);
	soma.off();
});

test("after the cut, the next turn in the window is recorded as any turn is, told by its reply", async () => {
	const soma = await core();
	const { turns } = await busy(soma, "SPIN");
	await soma.say("看 card-a");

	await soma.say("回覆 card-a go on");
	expect(soma.typed()).toEqual(["go on"]);
	await turn(soma, "結果：完成\nKIWI");

	await soma.until(async () => (await soma.job())?.outcome === "完成", "the window's turn");
	expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "完成" }]);
	expect(await soma.job()).toMatchObject({ status: { state: "done" }, resultId: expect.any(String) });
	soma.off();
});

test("a window still working as the move ends: jobs reads that, not the status from before", async () => {
	const working = { state: "working", updated_at: "2026-10-27T01:02:05.000000+08:00" };
	const soma = await core({ opened: { records: [working] } });
	await busy(soma, "SPIN");

	await soma.say("看 card-a");

	await soma.until(async () => (await soma.job())?.seq === seqOf(working), "the window's state");
	expect((await soma.job())?.status.state).toBe("working");
	soma.off();
});

test("a window with no claude up as the move ends: the job is no longer working, and the notice says to look", async () => {
	const soma = await core({ opened: { records: [], screen: "$ claude --resume" } });
	await busy(soma, "SPIN");

	await soma.say("看 card-a");

	expect(soma.results.at(-1)).toMatchObject({ handedOver: true, ready: false, cut: {} });
	expect((await soma.job())?.status).toEqual({ state: "idle" });
	const [notice] = await soma.notices();
	expect(notice).toContain(cutTurn);
	expect(notice).toContain("has not reported itself up");
	soma.off();
});

test("a blocked job: the prompt is cancelled and quoted once, the job is no longer blocked, and nothing is recorded of it", async () => {
	const soma = await core();
	const { turns } = await busy(soma, "ASK", "blocked");
	expect(await soma.wakes()).toBe(1);

	await soma.say("看 card-a");

	expect(soma.results.at(-1)).toMatchObject({ handedOver: true, cut: { prompt: expect.stringContaining("touch") } });
	const notices = await soma.notices();
	expect(notices).toEqual([expect.stringContaining("its window is card-a in session hangar")]);
	expect(notices[0]).toContain(`was cancelled, and its turn with it: "${prompted}`);
	expect(notices[0]).not.toContain("1. Yes");
	expect(notices[0]).toContain("will not ask again");
	const job = await soma.job();
	expect(job?.status.state).toBe("idle");
	expect(job?.handedOver).toBeUndefined();
	await sleep(50);
	expect(await soma.turns()).toEqual(turns);
	expect(await soma.notices()).toEqual(notices);
	soma.off();
});

test("the model's pending wake answers nothing into the window: refused not blocked, and no key is pressed", async () => {
	const soma = await core();
	await busy(soma, "ASK", "blocked");
	const { fingerprint } = await blockedOn(soma);
	await soma.say("看 card-a");
	const before = soma.hangar.methods().filter((method) => method === "block.event").length;

	await soma.say(`選 card-a ${fingerprint}`);

	expect(soma.results.at(-1)).toEqual({ sent: false, refusal: "not_blocked" });
	expect(soma.hangar.methods().filter((method) => method === "block.event")).toHaveLength(before);
	expect((await soma.job())?.decisions.filter((each) => each.action === "answered")).toEqual([]);
	soma.off();
});

test("the model's pending wake with another prompt on the window's screen: refused stale, and no key is pressed", async () => {
	const soma = await core();
	await busy(soma, "ASK", "blocked");
	const { fingerprint } = await blockedOn(soma);
	await soma.say("看 card-a");
	const window = soma.blocks[0] as Block;
	window.records = [{ state: "blocked", kind: "permission", updated_at: "2026-10-27T01:02:09.000000+08:00" }];
	window.screen = fixture("claude-bash-prompt-2.1.302.txt");
	const before = soma.hangar.methods().filter((method) => method === "block.event").length;

	await soma.say(`選 card-a ${fingerprint}`);

	expect(soma.results.at(-1)).toEqual({ sent: false, refusal: "stale" });
	expect(soma.hangar.methods().filter((method) => method === "block.event")).toHaveLength(before);
	soma.off();
});

test("a block handed over before the move is forgotten, so an identical prompt in the window is handed over", async () => {
	const soma = await core({ opened: { records: [], screen: "$ claude --resume" } });
	await busy(soma, "ASK", "blocked");
	const status = await blockedOn(soma);
	await soma.say("看 card-a");
	expect(await soma.wakes()).toBe(1);

	await soma.bridge.handle({ agent: "card-a", status, seq: Number.MAX_SAFE_INTEGER });

	expect(await soma.wakes()).toBe(2);
	expect((await soma.job())?.handedOver).toEqual({ fingerprint: status.fingerprint, msg: status.msg });
	soma.off();
});

test("a window blocked as the move ends reaches the model as any block does", async () => {
	const blocked = { state: "blocked", kind: "permission", updated_at: "2026-10-27T01:02:05.000000+08:00" };
	const soma = await core({ opened: { records: [blocked], screen: fixture("claude-bash-prompt-2.1.302.txt") } });
	await busy(soma, "ASK", "blocked");

	await soma.say("看 card-a");

	await soma.until(async () => (await soma.wakes()) === 2, "the window's block to wake the model");
	expect((await soma.job())?.status.state).toBe("blocked");
	soma.off();
});

test("a job in its first turn is handed over: its brief is not sent again, nothing is recorded of it, and the next turn is", async () => {
	const soma = await core({ brief: "QUIET the word is KIWI", fake: { FAKE_ACP_MODEL: "fake-alias" } });
	await soma.say("派 card-a");
	await soma.until(async () => (await soma.job())?.status.state === "working", "the brief to run");
	await soma.until(async () => (await soma.job())?.launch === undefined, "the brief to go");
	await soma.until(async () => (await soma.agents.readResult("card-a")) !== undefined, "the brief to be written");
	const { acpSessionId } = await soma.entry();

	await soma.say("看 card-a");

	expect(soma.results.at(-1)).toMatchObject({ handedOver: true, sessionId: acpSessionId, cut: {} });
	expect(JSON.stringify(soma.windowsOpened()[0]?.payload)).toContain(`--resume ${acpSessionId} --model 'fake-alias'`);
	const notices = await soma.notices();
	expect(notices).toEqual([expect.stringContaining("its window is card-a in session hangar")]);
	expect(notices[0]).toContain(cutTurn);
	await sleep(50);
	const window = soma.blocks[0] as Block;
	const settled = { state: "idle", updated_at: "2026-10-27T01:02:09.000000+08:00" };
	window.records = [settled];
	soma.hangar.emit(soma.hangar.status(window.block, settled));
	await soma.until(async () => (await soma.job())?.seq === seqOf(settled), "the window's idle");
	await sleep(50);
	expect(await soma.turns()).toEqual([]);
	expect(await soma.notices()).toEqual(notices);
	expect(soma.typed()).toEqual([]);
	const job = await soma.job();
	expect(job).toMatchObject({ sessionId: acpSessionId, status: { state: "idle" } });
	expect(job?.launch).toBeUndefined();
	expect(job?.outcome).toBeUndefined();

	await soma.say("回覆 card-a go on");
	expect(soma.typed()).toEqual(["go on"]);
	await turn(soma, "結果：完成\nKIWI");
	await soma.until(async () => (await soma.job())?.outcome === "完成", "the window's turn");
	expect(await soma.turns()).toMatchObject([{ outcome: "完成" }]);
	soma.off();
});

test("a job just dispatched whose transcript holds no conversation yet is refused, and its brief goes on as if nothing was asked", async () => {
	const soma = await core({ brief: "UNWRITTEN the word is KIWI", fake: { FAKE_ACP_MODEL: "fake-alias" } });
	await soma.say("派 card-a");
	await soma.until(async () => (await soma.job())?.status.state === "working", "the brief to run");
	const { acpSessionId, cwd } = await soma.entry();
	const written = join(soma.acp.cwd, "..", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${acpSessionId}.jsonl`);
	await soma.until(async () => (await readFile(written, "utf8").catch(() => "")) !== "", "claude's first record");

	await soma.say("看 card-a");

	expect(soma.results.at(-1)).toMatchObject({ handedOver: false, refusal: "cannot_resume" });
	expect(await soma.cancelled()).toBe("");
	expect(soma.windowsOpened()).toEqual([]);
	expect(await soma.notices()).toEqual([]);
	expect((await soma.job())?.status.state).toBe("working");
	soma.off();
});

/** A window's idle that says nothing new, under a seq of its own, as the window's claude settling reports it. */
function settles(soma: Soma, at: string) {
	const window = soma.blocks.at(-1) as Block;
	const settled = { state: "idle", updated_at: `2026-10-27T01:02:${at}.000000+08:00` };
	window.records = [settled];
	soma.hangar.emit(soma.hangar.status(window.block, settled));
	return seqOf(settled);
}

/** Its next `times` reads of the transcript through the window answer `read` instead. */
const readsFail =
	(times: { left: number }, read: () => Promise<undefined>) => (port: ReturnType<typeof createRexAgentPort>) => ({
		...port,
		readResult: (agent: string) => {
			if (times.left === 0) return port.readResult(agent);
			times.left--;
			return read();
		},
	});

/** The conversation as the handover bridge sees it: its next `times` commits fail. */
const commitsFail = (times: { left: number }) => (root: Conversation) =>
	({
		id: root.id,
		commit: (change: never, on: never) =>
			times.left-- > 0 ? Promise.reject(new Error("the db is away")) : root.commit(change, on),
	}) as unknown as Conversation;

test.each([
	["rejects", () => Promise.reject(new Error("rex hiccup"))],
	["answers nothing", () => Promise.resolve(undefined)],
] as const)(
	"a transcript read that %s at the commit: no turn of the cut, no false notice, and the session is the window's",
	async (_name, read) => {
		const times = { left: 0 };
		const soma = await core({ to: readsFail(times, read) });
		const { turns, before } = await busy(soma, "SPIN");
		const { acpSessionId } = await soma.entry();
		times.left = 1;

		await soma.say("看 card-a");

		expect(soma.results.at(-1)).toMatchObject({ handedOver: true, cut: {} });
		expect(times.left).toBe(0);
		await soma.until(async () => (await soma.job())?.resultUnread === undefined, "the window's first idle");
		const job = await soma.job();
		expect(job).toMatchObject({ sessionId: acpSessionId, status: { state: "idle" }, outcome: before?.outcome });
		expect(job?.resultId).toBe((await soma.agents.readResult("card-a"))?.id);
		expect(await soma.turns()).toEqual(turns);
		const notices = await soma.notices();
		expect(notices).toEqual([expect.stringContaining(cutTurn)]);

		// The next idle finds the record it holds, and the next turn is recorded as any is.
		const seq = settles(soma, "09");
		await soma.until(async () => (await soma.job())?.seq === seq, "the settling idle");
		expect(await soma.turns()).toEqual(turns);
		await soma.say("回覆 card-a go on");
		await turn(soma, "結果：完成\nKIWI");
		await soma.until(async () => (await soma.job())?.outcome === "完成", "the window's turn");
		expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "完成" }]);
		soma.off();
	},
);

/** A turn of the window, typed by the human or replied by the model, that states 需要你: recorded with its notice. */
async function needsYou(soma: Soma, turns: number, notices: number) {
	await soma.say("回覆 card-a go on");
	await turn(soma, "結果：需要你\nwhich one do you want");
	await soma.until(async () => (await soma.job())?.outcome === "需要你", "the window's turn");
	expect((await soma.turns()).slice(turns)).toMatchObject([{ outcome: "需要你", notified: true }]);
	expect((await soma.notices()).slice(notices)).toEqual([expect.stringContaining("which one do you want")]);
	expect((await soma.job())?.resultUnread).toBeUndefined();
}

const rejects = () => Promise.reject(new Error("rex hiccup"));

test("a read that fails at the commit of a job at rest: its next real turn is recorded, with its notice", async () => {
	const times = { left: 0 };
	const soma = await core({ to: readsFail(times, rejects) });
	await dispatched(soma);
	const turns = (await soma.turns()).length;
	times.left = 1;

	await soma.say("看 card-a");

	expect(soma.results.at(-1)).toMatchObject({ handedOver: true });
	expect(soma.results.at(-1)).not.toHaveProperty("cut");
	expect(times.left).toBe(0);
	await soma.until(async () => (await soma.job())?.seq === seqOf(AT_IDLE), "the window's idle");
	expect((await soma.job())?.resultUnread).toBe(true);
	expect(await soma.turns()).toHaveLength(turns);

	await needsYou(soma, turns, (await soma.notices()).length);
	soma.off();
});

/** The ACP side's `working` of the turn below never reaches the core, as a status not yet read when the human asks. */
function workingUnseen(gate: { on: boolean; hid?: boolean }) {
	return (port: AcpAgentPort): AcpAgentPort => ({
		...port,
		onStatus: (listener) =>
			port.onStatus((event) => {
				if (gate.on && event.status.state === "working") gate.hid = true;
				else listener(event);
			}),
	});
}

test("a read that fails at the commit of a turn cut unseen: the window's idle takes nothing, and its next real turn is recorded", async () => {
	const gate: { on: boolean; hid?: boolean } = { on: false };
	const times = { left: 0 };
	const soma = await core({ from: workingUnseen(gate), to: readsFail(times, rejects) });
	await dispatched(soma);
	const turns = (await soma.turns()).length;
	gate.on = true;
	await soma.say("回覆 card-a SPIN");
	await soma.until(() => gate.hid === true, "the turn to run");
	expect((await soma.job())?.status.state).toBe("done");
	times.left = 1;

	await soma.say("看 card-a");

	expect(soma.results.at(-1)).toMatchObject({ handedOver: true, cut: {} });
	expect(times.left).toBe(0);
	await soma.until(async () => (await soma.job())?.seq === seqOf(AT_IDLE), "the window's idle");
	expect(await soma.job()).toMatchObject({ status: { state: "idle" }, resultUnread: true });
	const notices = await soma.notices();
	expect(notices).toEqual([expect.stringContaining(cutTurn)]);
	expect(await soma.turns()).toHaveLength(turns);

	await needsYou(soma, turns, notices.length);
	soma.off();
});

test("a read that finds nothing at the commit of a turn cut, or at the window's first idle: its next real turn is recorded", async () => {
	const times = { left: 0 };
	const soma = await core({ to: readsFail(times, () => Promise.resolve(undefined)) });
	const { turns } = await busy(soma, "SPIN");
	times.left = 2;

	await soma.say("看 card-a");

	await soma.until(() => times.left === 0, "the window's first idle to read");
	await sleep(50);
	expect((await soma.job())?.resultUnread).toBe(true);
	const notices = await soma.notices();
	expect(notices).toEqual([expect.stringContaining(cutTurn)]);
	expect(await soma.turns()).toEqual(turns);

	await needsYou(soma, turns.length, notices.length);
	soma.off();
});

test("a read that fails at the commit of a turn cut: the window's idle takes the record, and its next real turn is recorded", async () => {
	const times = { left: 0 };
	const soma = await core({ to: readsFail(times, rejects) });
	const { turns } = await busy(soma, "SPIN");
	times.left = 1;

	await soma.say("看 card-a");

	await soma.until(async () => (await soma.job())?.resultUnread === undefined, "the window's first idle");
	const notices = await soma.notices();
	expect(notices).toEqual([expect.stringContaining(cutTurn)]);
	expect(await soma.turns()).toEqual(turns);

	await needsYou(soma, turns.length, notices.length);
	soma.off();
});

test("a turn the window ran with no working seen, as the commit's read failed: taken as the record, with no turn", async () => {
	const times = { left: 0 };
	const soma = await core({ to: readsFail(times, rejects) });
	await dispatched(soma);
	const turns = (await soma.turns()).length;
	times.left = 1;
	await soma.say("看 card-a");
	await soma.until(async () => (await soma.job())?.seq === seqOf(AT_IDLE), "the window's idle");
	const notices = await soma.notices();

	const window = soma.blocks.at(-1) as Block;
	soma.wrote(await soma.entry(), "結果：需要你\nwhich one do you want");
	const done = stamped("done");
	window.records = [done];
	soma.hangar.emit(soma.hangar.status(window.block, done));

	await soma.until(async () => (await soma.job())?.resultUnread === undefined, "the record to be taken");
	expect(await soma.turns()).toHaveLength(turns);
	expect(await soma.notices()).toEqual(notices);
	soma.off();
});

test("a window read that keeps failing at its first idle records nothing, and its next idle that reads takes the record", async () => {
	const times = { left: 0 };
	const soma = await core({ to: readsFail(times, () => Promise.resolve(undefined)) });
	const { turns } = await busy(soma, "SPIN");
	times.left = 2;

	await soma.say("看 card-a");

	await soma.until(() => times.left === 0, "the window's first idle to read");
	expect((await soma.job())?.resultUnread).toBe(true);
	expect(await soma.turns()).toEqual(turns);
	const seq = settles(soma, "09");
	await soma.until(async () => (await soma.job())?.seq === seq, "the settling idle");
	expect((await soma.job())?.resultUnread).toBeUndefined();
	expect(await soma.turns()).toEqual(turns);
	expect(await soma.notices()).toHaveLength(1);
	soma.off();
});

test("a transcript read that fails as a landing is told at a restart: no turn of the cut, and the session is the window's", async () => {
	const first = await core();
	const { turns } = await busy(first, "SPIN");
	const { acpSessionId } = await first.entry();
	hangsAfterWindow(first);
	void first.agents.handOver("card-a");
	await first.until(() => first.blocks.length === 1, "the window");
	await sleep(50);

	const soma = await again(first, { to: readsFail({ left: 1 }, () => Promise.reject(new Error("rex hiccup"))) });

	await toldOnRexOnce(soma, acpSessionId);
	await sleep(100);
	expect(await soma.turns()).toEqual(turns);
	expect(await soma.notices()).toHaveLength(1);
	soma.off();
});

test("a record that fails: the job takes the window's session and is told once, as moved, with no turn of the cut", async () => {
	const soma = await core();
	const { turns, before } = await busy(soma, "SPIN");
	const { acpSessionId } = await soma.entry();

	const outcome = await soma.agents.handOver("card-a", () => Promise.reject(new Error("the db is away")));

	expect(outcome).toMatchObject({ handedOver: true, cut: {} });
	expect(soma.said).toContain("the db is away");
	await toldOnRexOnce(soma, acpSessionId);
	await sleep(100);
	const [notice] = await soma.notices();
	expect(notice).toContain(cutTurn);
	expect(notice).not.toContain("cut short");
	expect(await soma.notices()).toHaveLength(1);
	expect(await soma.turns()).toEqual(turns);
	expect(await soma.job()).toMatchObject({ status: { state: "idle" }, outcome: before?.outcome });

	await soma.say("回覆 card-a go on");
	await turn(soma, "結果：完成\nKIWI");
	await soma.until(async () => (await soma.job())?.outcome === "完成", "the window's turn");
	const next = await again(soma);
	await sleep(50);
	expect(counted(await next.notices(), onRex)).toBe(1);
	next.off();
});

test("a record that fails, and so do the commits after it: what the window says records nothing, and the next soma tells it once", async () => {
	const soma = await core({ settledOn: commitsFail({ left: 2 }) });
	const { turns, before } = await busy(soma, "SPIN");
	const { acpSessionId } = await soma.entry();

	const outcome = await soma.agents.handOver("card-a", () => Promise.reject(new Error("the db is away")));

	expect(outcome).toMatchObject({ handedOver: true, cut: {} });
	await soma.until(() => soma.said.includes("the db is away") && soma.said.length > 1, "the commit to fail");
	settles(soma, "09");
	await sleep(100);
	expect(await soma.notices()).toEqual([]);
	expect(await soma.turns()).toEqual(turns);
	expect((await soma.job())?.sessionId).toBe(before?.sessionId);
	expect((await soma.agents.list())[0]?.status).toBeUndefined();

	const next = await again(soma);

	await toldOnRexOnce(next, acpSessionId);
	await sleep(100);
	expect(await next.notices()).toHaveLength(1);
	expect(await next.turns()).toEqual(turns);
	next.off();
});

test.each([
	["before the final mark", (first: Soma) => hangsAfterWindow(first)],
	["after the final mark", (first: Soma) => first.off()],
])(
	"a commit that fails as a job killed %s lands at a restart: the reconcile takes no status of it, and the next soma tells it once",
	async (_name, arrange) => {
		const first = await core();
		const { turns } = await busy(first, "SPIN");
		const { acpSessionId } = await first.entry();
		arrange(first);
		const moving = first.agents.handOver("card-a");
		await first.until(() => first.blocks.length === 1, "the window");
		await Promise.race([moving, sleep(50)]);

		const soma = await again(first, { settledOn: commitsFail({ left: 1 }) });

		await sleep(100);
		expect(await soma.notices()).toEqual([]);
		expect(await soma.turns()).toEqual(turns);
		expect((await soma.job())?.status.state).toBe("working");

		const next = await again(soma);

		await toldOnRexOnce(next, acpSessionId);
		await sleep(100);
		expect(await next.notices()).toHaveLength(1);
		expect(await next.turns()).toEqual(turns);
		next.off();
	},
);

/** Rex's next `times` answers to whether a released job's window is there are a rejection. `calls` counts them all. */
const holdsFail =
	(times: { left: number; calls?: number }, gate?: { shut?: Promise<void>; waiting?: boolean }) =>
	(port: ReturnType<typeof createRexAgentPort>) => ({
		...port,
		holds: async (...args: Parameters<typeof port.holds>) => {
			times.calls = (times.calls ?? 0) + 1;
			if (gate?.shut !== undefined) {
				gate.waiting = true;
				await gate.shut;
			}
			if (times.left === 0) return port.holds(...args);
			times.left--;
			throw new Error("rex hiccup");
		},
	});

// Ahead of the clock by a little more each time, so no two reports in one millisecond share a seq.
let reported = 0;

/** The window reports `state` under a seq of its own, and that seq. */
function reports(soma: Soma, state: "working" | "blocked" | "idle") {
	const window = soma.blocks.at(-1) as Block;
	const at = new Date(Date.now() + ++reported).toISOString().replace("Z", "000+00:00");
	const record = { state, updated_at: at };
	window.records = [record];
	soma.hangar.emit(soma.hangar.status(window.block, record));
	return seqOf(record) as number;
}

/** The job has taken the status of this seq: a window that settles may report the same record again above it. */
const reached = (soma: Soma, seq: number) =>
	soma.until(async () => ((await soma.job())?.seq ?? 0) >= seq, "the job to take the status");

const hiccups = (soma: Soma) => soma.said.filter((said) => said === "rex hiccup").length;

/**
 * A soma restarted on card-a, moved and recorded by the one before, with its next `times` looks at rex failing: past that
 * of its startup and that of its status watch's first look, as both have failed.
 */
async function restartedHeld(times: { left: number; calls?: number }, gate?: { shut?: Promise<void> }) {
	const first = await core();
	await dispatched(first);
	await first.say("看 card-a");
	const failing = times.left;
	const soma = await again(first, { to: holdsFail(times, gate) });
	await soma.until(() => hiccups(soma) === Math.min(failing, 2), "the failed looks");
	return soma;
}

test.each([
	["its status watch's first look", 1],
	["the turn's first status", 2],
])(
	"a look that fails at startup on a job moved earlier is tried again by %s, and the job is heard again",
	async (_name, left) => {
		const soma = await restartedHeld({ left });
		const { resultId } = (await soma.job()) as { resultId: string };
		const notices = await soma.notices();
		const turns = (await soma.turns()).length;

		await soma.say("回覆 card-a go on");
		await turn(soma, "結果：需要你\nwhich one do you want");

		await soma.until(async () => (await soma.job())?.outcome === "需要你", "the window's turn");
		expect((await soma.turns()).slice(turns)).toMatchObject([{ outcome: "需要你", notified: true }]);
		expect((await soma.notices()).slice(notices.length)).toEqual([expect.stringContaining("which one do you want")]);
		expect((await soma.job())?.resultId).not.toBe(resultId);

		const seq = reports(soma, "blocked");
		await soma.until(async () => (await soma.wakes()) === 1, "the wake");
		await soma.until(async () => (await soma.job())?.seq === seq, "the block");
		expect((await soma.job())?.status.state).toBe("blocked");
		expect((await soma.agents.list())[0]).toMatchObject({ status: { state: "blocked" }, seq });
		expect(await soma.wakes()).toBe(1);
		soma.off();
	},
);

test("a job blocked as soma restarts, its look failing: the status watch's first look tries again, and the block wakes once", async () => {
	const times = { left: 0 };
	const first = await core();
	await dispatched(first);
	await first.say("看 card-a");
	const window = first.blocks.at(-1) as Block;
	window.records = [{ state: "blocked", kind: "permission", updated_at: "2026-10-27T01:02:05.000000+08:00" }];
	window.screen = fixture("claude-bash-prompt-2.1.302.txt");
	times.left = 1;

	const soma = await again(first, { to: holdsFail(times) });

	await soma.until(async () => (await soma.wakes()) === 1, "the wake");
	expect(times.left).toBe(0);
	expect((await soma.job())?.status.state).toBe("blocked");
	await sleep(50);
	expect(await soma.wakes()).toBe(1);
	soma.off();
});

test("a retry tells a job recorded long since nothing more, and moves nothing it holds", async () => {
	const times = { left: 2 };
	const soma = await restartedHeld(times);
	const before = await soma.job();
	const notices = await soma.notices();
	expect(counted(notices, onRex)).toBe(1);
	const turns = await soma.turns();
	expect((await soma.agents.list())[0]?.status).toBeUndefined();

	const seq = reports(soma, "idle");

	await reached(soma, seq);
	expect(times.left).toBe(0);
	expect(await soma.notices()).toEqual(notices);
	expect(await soma.turns()).toEqual(turns);
	expect(await soma.job()).toEqual({ ...before, status: { state: "idle" }, seq: expect.any(Number) });
	expect((await soma.agents.list())[0]).toMatchObject({ status: { state: "idle" }, seq: expect.any(Number) });
	soma.off();
});

test("a status that arrives as the retry fails stays for the next try, with no try of its own until then", async () => {
	const times: { left: number; calls?: number } = { left: 3 };
	const soma = await restartedHeld(times);

	const blocked = reports(soma, "blocked");
	await soma.until(() => hiccups(soma) === 3, "the retry to fail");
	const tried = times.calls as number;
	await sleep(100);
	expect(await soma.wakes()).toBe(0);
	expect((await soma.job())?.seq).not.toBe(blocked);
	expect((await soma.job())?.status.state).toBe("idle");
	expect((await soma.agents.list())[0]?.status).toBeUndefined();
	expect(times.calls).toBe(tried);
	expect(hiccups(soma)).toBe(3);

	const idle = reports(soma, "idle");

	await soma.until(async () => (await soma.wakes()) === 1, "the status kept to reach the bridge");
	await reached(soma, idle);
	expect(times.calls).toBe(tried + 1);
	expect((await soma.job())?.status.state).toBe("idle");
	expect((await soma.agents.list())[0]).toMatchObject({ status: { state: "idle" }, seq: expect.any(Number) });
	soma.off();
});

test("statuses that arrive with a retry under way try nothing more, and all reach the bridge once, in order, as it lands", async () => {
	const times: { left: number; calls?: number } = { left: 2 };
	const gate: { shut?: Promise<void>; waiting?: boolean } = {};
	const soma = await restartedHeld(times, gate);
	const open = shut(gate);
	const heard: number[] = [];
	const off = soma.agents.onStatus(({ seq }) => void heard.push(seq));
	const tried = times.calls as number;

	const working = reports(soma, "working");
	await soma.until(() => gate.waiting === true, "the retry to look at rex");
	const blocked = reports(soma, "blocked");
	const idle = reports(soma, "idle");
	expect(heard).toEqual([]);

	open();

	await reached(soma, idle);
	expect(times.calls).toBe(tried + 1);
	// Past what its first look said, and any report the window settles with.
	expect(heard.filter((seq) => [working, blocked, idle].includes(seq))).toEqual([working, blocked, idle]);
	expect(await soma.wakes()).toBe(1);
	off();
	soma.off();
});

test("a record that fails with the window at work and silent: what it reports now goes out once, as the landing is recorded", async () => {
	const working = { state: "working", updated_at: "2026-10-27T01:02:05.000000+08:00" };
	const soma = await core({ opened: { records: [working] } });
	await busy(soma, "SPIN");

	await soma.agents.handOver("card-a", () => Promise.reject(new Error("the db is away")));

	await soma.until(async () => (await soma.job())?.seq === seqOf(working), "the window's state");
	expect((await soma.job())?.status.state).toBe("working");
	expect(counted(await soma.notices(), onRex)).toBe(1);
	soma.off();
});

test("a job not recorded whose look fails takes no status until the retry lands its commit, and is told once", async () => {
	const first = await core();
	const { turns } = await busy(first, "SPIN");
	const { acpSessionId } = await first.entry();
	first.off();
	await first.agents.handOver("card-a");
	expect((await first.entry()).handedOver).toBe(true);

	const soma = await again(first, { to: holdsFail({ left: 2 }) });

	await soma.until(() => hiccups(soma) === 2, "the failed looks");
	expect(await soma.notices()).toEqual([]);
	expect((await soma.job())?.status.state).toBe("working");
	expect((await soma.job())?.sessionId).not.toBe(acpSessionId);
	expect((await soma.agents.list())[0]?.status).toBeUndefined();

	const idle = reports(soma, "idle");

	await toldOnRexOnce(soma, acpSessionId);
	await reached(soma, idle);
	expect(await soma.notices()).toHaveLength(1);
	expect(await soma.turns()).toEqual(turns);

	const next = await again(soma);
	await sleep(50);
	expect(counted(await next.notices(), onRex)).toBe(1);
	next.off();
});

test("a job not recorded whose commit fails is tried by no status the listing read, by each new one, and told once", async () => {
	const first = await core();
	const { turns } = await busy(first, "SPIN");
	const { acpSessionId } = await first.entry();
	hangsAfterWindow(first);
	void first.agents.handOver("card-a");
	await first.until(() => first.blocks.length === 1, "the window");
	await sleep(50);

	const commits = { left: 2 };
	const soma = await again(first, { settledOn: commitsFail(commits) });

	await soma.until(() => commits.left === 1, "the first telling to fail");
	await sleep(100);
	expect(commits.left).toBe(1);
	const blocked = reports(soma, "blocked");
	await soma.until(() => commits.left === 0, "the retry to fail");
	await sleep(100);
	expect(await soma.notices()).toEqual([]);
	expect(await soma.wakes()).toBe(0);
	expect((await soma.job())?.status.state).toBe("working");
	expect((await soma.job())?.sessionId).not.toBe(acpSessionId);
	expect((await soma.job())?.seq).not.toBe(blocked);
	expect((await soma.agents.list())[0]?.status).toBeUndefined();

	const idle = reports(soma, "idle");

	await toldOnRexOnce(soma, acpSessionId);
	await reached(soma, idle);
	expect(await soma.wakes()).toBe(1);
	expect(await soma.notices()).toHaveLength(1);
	expect(await soma.turns()).toEqual(turns);

	const next = await again(soma);
	await sleep(50);
	expect(counted(await next.notices(), onRex)).toBe(1);
	next.off();
});

test("a record that fails, and the commit after it: the window's next status lands it, told once, with no turn of the cut", async () => {
	const soma = await core({ settledOn: commitsFail({ left: 1 }) });
	const { turns, before } = await busy(soma, "SPIN");
	const { acpSessionId } = await soma.entry();

	await soma.agents.handOver("card-a", () => Promise.reject(new Error("the db is away")));
	await soma.until(() => soma.said.length > 1, "the commit to fail");
	expect(await soma.notices()).toEqual([]);

	const idle = reports(soma, "idle");

	await toldOnRexOnce(soma, acpSessionId);
	await reached(soma, idle);
	expect(await soma.notices()).toHaveLength(1);
	expect(await soma.turns()).toEqual(turns);
	expect((await soma.job())?.outcome).toBe(before?.outcome);
	soma.off();
});

/** Reads of the transcript through the ACP side wait while `gate.shut` holds one: a slow read of a turn just ended. */
function slowReads(gate: { shut?: Promise<void>; waiting?: boolean }) {
	return (port: AcpAgentPort): AcpAgentPort => ({
		...port,
		readResult: async (agent) => {
			if (gate.shut !== undefined) {
				gate.waiting = true;
				await gate.shut;
			}
			return port.readResult(agent);
		},
	});
}

/** Shuts `gate`, and returns what opens it. */
function shut(gate: { shut?: Promise<void> }) {
	let open = () => {};
	gate.shut = new Promise((resolve) => {
		open = resolve;
	});
	return () => {
		gate.shut = undefined;
		open();
	};
}

test("a bridge apply in flight across a move leaves the move's session id, and the turn that finished is recorded once, saying nothing", async () => {
	const gate: { shut?: Promise<void>; waiting?: boolean } = {};
	const soma = await core({ from: slowReads(gate) });
	await dispatched(soma);
	const { acpSessionId } = await soma.entry();
	await soma.stated("完成");
	const turns = (await soma.turns()).length;
	const open = shut(gate);
	await soma.say("回覆 card-a hello");
	await soma.until(() => gate.waiting === true, "the turn's end to be reading its result");

	await soma.say("看 card-a");

	expect(soma.results.at(-1)).toMatchObject({ handedOver: true, sessionId: acpSessionId });
	const moved = await soma.job();
	expect(moved?.sessionId).toBe(acpSessionId);
	open();
	await soma.until(async () => (await soma.turns()).length === turns + 1, "the turn that finished");
	await sleep(50);
	const job = await soma.job();
	expect(job?.sessionId).toBe(acpSessionId);
	expect(job?.resultId).toBe(moved?.resultId);
	expect(job?.status.state).toBe("idle");
	expect(job?.seq).toBe(seqOf(AT_IDLE));
	expect(job?.outcome).toBe("未知");
	expect((await soma.turns()).slice(turns)).toMatchObject([{ outcome: "未知", notified: false }]);
	expect(await soma.notices()).toEqual([expect.stringContaining(onRex)]);

	const next = await again(soma);
	await sleep(50);
	expect(counted(await next.notices(), onRex)).toBe(1);
	expect((await next.notices()).join()).not.toContain("cut short");
	expect((await next.job())?.sessionId).toBe(acpSessionId);
	next.off();
});

test("a turn's end in flight across a move tells nothing read off what a turn cut since left, and leaves the move's record", async () => {
	const gate: { shut?: Promise<void>; waiting?: boolean } = {};
	const soma = await core({ from: slowReads(gate) });
	const { turns } = await busy(soma, "SPIN");
	const { acpSessionId } = await soma.entry();
	// The end of the turn before this one, still reading its result as this turn is cut.
	const open = shut(gate);
	const handling = soma.bridge.handle({ agent: "card-a", status: { state: "done" }, seq: 1 });
	await soma.until(() => gate.waiting === true, "the status to be reading its result");

	await soma.say("看 card-a");
	const moved = await soma.job();
	expect(moved?.sessionId).toBe(acpSessionId);
	open();
	await handling;

	const job = await soma.job();
	expect(job?.sessionId).toBe(acpSessionId);
	expect(job?.resultId).toBe(moved?.resultId);
	expect(job?.status).toEqual(moved?.status);
	expect(job?.seq).toBe(moved?.seq);
	const seq = settles(soma, "09");
	await soma.until(async () => (await soma.job())?.seq === seq, "the window's idle");
	expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "未知", notified: false }]);
	expect(await soma.notices()).toEqual([expect.stringContaining(cutTurn)]);
	soma.off();
});

test("a brief going out as a job in its first turn moves is not sent again in the window", async () => {
	let hold: Promise<void> | undefined;
	const soma = await core({
		brief: "QUIET the word is KIWI",
		fake: { FAKE_ACP_MODEL: "fake-alias" },
		from: (port) => ({
			...port,
			prompt: async (agent, text) => {
				await port.prompt(agent, text);
				await hold;
			},
		}),
	});
	let open = () => {};
	hold = new Promise((resolve) => {
		open = resolve;
	});
	await soma.say("派 card-a");
	await soma.until(async () => (await soma.agents.readResult("card-a")) !== undefined, "the brief to be written");
	expect((await soma.job())?.launch).toBeDefined();
	const { acpSessionId } = await soma.entry();

	await soma.say("看 card-a");

	expect(soma.results.at(-1)).toMatchObject({ handedOver: true, sessionId: acpSessionId, cut: {} });
	open();
	await sleep(50);
	const seq = settles(soma, "09");
	await soma.until(async () => (await soma.job())?.seq === seq, "the window's idle");
	expect(soma.typed()).toEqual([]);
	expect((await soma.job())?.launch).toBeUndefined();
	expect((await soma.job())?.sessionId).toBe(acpSessionId);
	soma.off();
});

test("a bridge apply in flight as a return is told leaves that return's time, so no restart tells it again", async () => {
	const gate: { shut?: Promise<void>; waiting?: boolean } = {};
	const soma = await core({ from: slowReads(gate) });
	await dispatched(soma);
	failsWindow(soma, new RexRpcError("session.new_window", "refused", "no window for you", 400));
	await soma.say("看 card-a");
	const first = (await soma.job())?.toldBack;
	expect(first).toEqual(expect.any(Number));
	const turns = (await soma.turns()).length;
	const open = shut(gate);
	await soma.say("回覆 card-a hello");
	await soma.until(() => gate.waiting === true, "the turn's end to be reading its result");
	await sleep(5);

	await soma.say("看 card-a");

	const second = (await soma.job())?.toldBack;
	expect(second).toBeGreaterThan(first as number);
	open();
	await soma.until(async () => (await soma.turns()).length === turns + 1, "the turn that finished");
	expect((await soma.job())?.toldBack).toBe(second);
	const told = counted(await soma.notices(), backOnAcp);

	const next = await again(soma);
	await sleep(50);
	expect(counted(await next.notices(), backOnAcp)).toBe(told);
	next.off();
});

test("a turn that does not stop in time: refused with the reason, nothing closed or opened, working, and no notice", async () => {
	const soma = await core({ cutMs: 50 });
	const { turns, told } = await busy(soma, "HANG");
	const [pid] = await soma.pids();

	await soma.say("看 card-a");

	expect(soma.results.at(-1)).toEqual({
		handedOver: false,
		refusal: "not_at_rest",
		reason: expect.stringContaining("did not stop"),
	});
	expect(await soma.closed()).toBe("");
	expect(soma.windowsOpened()).toEqual([]);
	expect(alive(pid as number)).toBe(true);
	expect((await soma.entry()).handingOver).toBeUndefined();
	expect((await soma.job())?.status.state).toBe("working");
	expect(await soma.turns()).toEqual(turns);
	expect(await soma.notices()).toEqual(told);
	soma.off();
});

test("blocked, with a turn that does not stop: refused, and the job is working with the block forgotten, its wake answering nothing", async () => {
	const soma = await core({ cutMs: 50 });
	await busy(soma, "ASKHANG", "blocked");
	const { fingerprint } = await blockedOn(soma);

	await soma.say("看 card-a");

	expect(soma.results.at(-1)).toMatchObject({ handedOver: false, refusal: "not_at_rest" });
	await soma.until(async () => (await soma.job())?.status.state === "working", "the job no longer blocked");
	expect((await soma.job())?.handedOver).toBeUndefined();
	await soma.say(`選 card-a ${fingerprint}`);
	expect(soma.results.at(-1)).toEqual({ sent: false, refusal: "not_blocked" });
	soma.off();
});

test("a cancelled turn that stops after the refusal: idle, recorded with no outcome read off its partial text, and no notice", async () => {
	const soma = await core({ cutMs: 20, fake: { FAKE_ACP_STOP_MS: "150" } });
	const { turns, told } = await busy(soma, "SPIN");

	await soma.say("看 card-a");
	expect(soma.results.at(-1)).toMatchObject({ handedOver: false, refusal: "not_at_rest" });

	await soma.until(async () => (await soma.job())?.status.state === "idle", "the turn to stop");
	await soma.until(async () => (await soma.turns()).length > turns.length, "the turn's end");
	expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "未知", notified: false }]);
	expect((await soma.job())?.outcome).toBe("未知");
	expect(await soma.notices()).toEqual(told);
	soma.off();
});

test("a turn that ends by itself as the cancel goes out: refused, with nothing cut, and recorded with the outcome it states", async () => {
	const soma = await core();
	const { turns } = await busy(soma, "FINISH");

	await soma.say("看 card-a");

	const told = soma.results.at(-1) as object;
	expect(told).toMatchObject({ handedOver: false, refusal: "not_at_rest" });
	expect(told).not.toHaveProperty("cut");
	await soma.until(async () => (await soma.job())?.outcome === "完成", "the turn it finished");
	expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "完成" }]);
	expect(counted(await soma.notices(), "moved to rex")).toBe(0);
	await soma.say("看 card-a");
	expect(soma.results.at(-1)).toMatchObject({ handedOver: true });
	expect(soma.results.at(-1)).not.toHaveProperty("cut");
	soma.off();
});

/** card-a has finished its brief, and its process then exited in the turn of `prompt`. */
async function exitedIn(soma: Soma, prompt = "EXIT") {
	await dispatched(soma);
	const told = await soma.notices();
	const turns = await soma.turns();
	await soma.say(`回覆 card-a ${prompt}`);
	await soma.until(async () => (await soma.job())?.status.state === "error", "the job error");
	return { told, turns };
}

test("a job whose process exited mid-turn is handed over: its window resumes the session, the cut is told once, and nothing of it is recorded", async () => {
	const soma = await core();
	const { told, turns } = await exitedIn(soma);
	const { acpSessionId } = await soma.entry();
	await soma.say("回覆 card-a go on");
	expect(soma.results.at(-1)).toEqual(expect.stringContaining("has exited: a prompt would go nowhere"));

	await soma.say("看 card-a");

	expect(soma.results.at(-1)).toEqual({
		handedOver: true,
		window: "card-a",
		session: "hangar",
		sessionId: acpSessionId,
		ready: true,
		cut: {},
	});
	const [window, ...more] = soma.windowsOpened();
	expect(more).toEqual([]);
	expect(JSON.stringify(window?.payload)).toContain(`claude --resume ${acpSessionId} --model 'claude-fake-1'`);
	const notices = (await soma.notices()).slice(told.length);
	expect(notices).toEqual([expect.stringContaining("its window is card-a in session hangar")]);
	expect(notices[0]).toContain(cutTurn);
	await sleep(50);
	expect(await soma.turns()).toEqual(turns);
	expect(await soma.job()).toMatchObject({ sessionId: acpSessionId, status: { state: "idle" } });

	// Asked again, it is refused and no one is told again; a reply goes into the window.
	await soma.say("看 card-a");
	expect(soma.results.at(-1)).toMatchObject({ handedOver: false, refusal: "not_acp" });
	expect((await soma.notices()).slice(told.length)).toEqual(notices);
	await soma.say("回覆 card-a go on");
	expect(soma.results.at(-1)).toEqual({ sent: true });
	expect(soma.typed()).toEqual(["go on"]);
	soma.off();
});

test("a job whose process exited on a permission prompt is handed over, the prompt quoted once as cancelled", async () => {
	const soma = await core();
	const { told, turns } = await busy(soma, "ASKHANG", "blocked");
	const [pid] = await soma.pids();
	process.kill(pid as number, "SIGKILL");
	await soma.until(async () => (await soma.job())?.status.state === "error", "the job error");

	await soma.say("看 card-a");

	expect(soma.results.at(-1)).toMatchObject({ handedOver: true, cut: { prompt: expect.stringContaining(prompted) } });
	const notices = (await soma.notices()).slice(told.length);
	expect(notices).toEqual([expect.stringContaining("its window is card-a in session hangar")]);
	expect(notices[0]).toContain(prompted);
	expect(notices[0]).not.toContain("1. Yes");
	expect(await soma.turns()).toEqual(turns);
	soma.off();
});

test("a job whose process exited mid-turn and a window rex refuses: the turn is over, told once, and not told again", async () => {
	const soma = await core();
	const { told, turns } = await exitedIn(soma);
	failsWindow(soma, new RexRpcError("session.new_window", "refused", "no window for you", 400));

	await soma.say("看 card-a");

	expect(soma.results.at(-1)).toMatchObject({ handedOver: false, refusal: "cannot_resume", cut: {} });
	const notices = (await soma.notices()).slice(told.length);
	expect(notices).toEqual([expect.stringContaining("no window for you")]);
	expect(notices[0]).toContain(cutTurn);
	expect(await soma.job()).toMatchObject({ status: { state: "done", msg: expect.any(String) }, outcome: "未知" });
	expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "未知", notified: true }]);

	await soma.say("看 card-a");
	expect(soma.results.at(-1)).toMatchObject({ handedOver: false, refusal: "cannot_resume" });
	expect(soma.results.at(-1)).not.toHaveProperty("cut");
	expect(counted(await soma.notices(), cutTurn)).toBe(1);
	expect((await soma.turns()).slice(turns.length)).toHaveLength(1);
	soma.off();
});

test.each([
	["mid-turn, its transcript holding no conversation", "UNWRITTEN", "has written no conversation yet"],
	["at rest, with no transcript", "AUTH", "has no transcript"],
] as const)(
	"a job whose process exited %s is refused as before, with nothing cut or told",
	async (_name, prompt, why) => {
		const soma = await core({ brief: prompt, fake: { FAKE_ACP_MODEL: "fake-alias" } });
		await soma.say("派 card-a");
		const state = prompt === "AUTH" ? "blocked" : "working";
		await soma.until(async () => (await soma.job())?.status.state === state, `the brief ${state}`);
		if (prompt === "UNWRITTEN") {
			const { acpSessionId, cwd } = await soma.entry();
			const written = join(soma.acp.cwd, "..", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${acpSessionId}.jsonl`);
			await soma.until(async () => (await readFile(written, "utf8").catch(() => "")) !== "", "claude's first record");
		}
		const told = await soma.notices();
		const [pid] = await soma.pids();
		process.kill(pid as number, "SIGKILL");
		await soma.until(async () => (await soma.job())?.status.state === "error", "the job error");

		await soma.say("看 card-a");

		expect(soma.results.at(-1)).toEqual({
			handedOver: false,
			refusal: "cannot_resume",
			reason: expect.stringContaining(why),
		});
		expect(soma.windowsOpened()).toEqual([]);
		expect((await soma.entry()).handingOver).toBeUndefined();
		expect(await soma.notices()).toEqual(told);
		expect((await soma.job())?.status.state).toBe("error");
		soma.off();
	},
);

test("a job blocked on a login is refused, with nothing cancelled and the human's question standing", async () => {
	const soma = await core();
	await busy(soma, "AUTH", "blocked");
	const before = await soma.job();

	await soma.say("看 card-a");

	expect(soma.results.at(-1)).toMatchObject({
		handedOver: false,
		refusal: "not_at_rest",
		reason: expect.stringContaining("is blocked on a login"),
	});
	expect(await soma.cancelled()).toBe("");
	expect(await soma.job()).toEqual(before);
	soma.off();
});

test("a working job a deferral holds is refused, with nothing cancelled, and goes on over ACP", async () => {
	const soma = await core();
	await busy(soma, "SPIN");
	await soma.defer("PT1H", "later");

	await soma.say("看 card-a");

	expect(soma.results.at(-1)).toMatchObject({ handedOver: false, refusal: "not_at_rest" });
	expect(await soma.cancelled()).toBe("");
	expect(soma.windowsOpened()).toEqual([]);
	expect((await soma.job())?.status.state).toBe("working");
	soma.off();
});

/** The rex side refuses the window plainly, or as a client that gave up on it, with nothing opened. */
function failsWindow(soma: Soma, failure: Error) {
	const original = soma.hangar.client.call.bind(soma.hangar.client);
	soma.hangar.client.call = async (method, payload, schema) => {
		if (method === "session.new_window") throw failure;
		return original(method, payload, schema);
	};
}

/** A cut that answers only once `arm` is called: what happens as a turn is cut, whatever the machine's load. */
function heldCut() {
	let arm = () => {};
	const armed = new Promise<void>((resolve) => {
		arm = resolve;
	});
	const from = (port: AcpAgentPort): AcpAgentPort => ({
		...port,
		cut: async (agent) => {
			const cut = await port.cut(agent);
			await armed;
			return cut;
		},
	});
	return { from, arm };
}

/** A deferral the turn arms as `show_job` is cutting it. `moves` lets the move go on, and waits for `show_job`'s end. */
async function armedInTheCut(soma: Soma, arm: () => void, at: string, instruction: string) {
	await busy(soma, "SPIN");
	const showing = soma.say("看 card-a");
	await soma.until(async () => (await soma.cancelled()) !== "", "the cancel");
	const id = await soma.defer(at, instruction);
	const due = (await soma.deferrals())[id]?.at as number;
	return {
		id,
		due,
		moves: () => {
			arm();
			return showing;
		},
	};
}

const cancelledDeferral = "A deferred instruction it set as it moved was cancelled";

test("a deferral armed during the cut is cancelled in the commit of the move, told with its time and instruction, and closes nothing", async () => {
	const { from, arm } = heldCut();
	const soma = await core({ from });
	const { due, moves } = await armedInTheCut(soma, arm, "PT1H", "write the report");
	expect((await soma.job())?.reclaim).toEqual({ phase: "due" });

	await moves();

	expect(soma.results.at(-1)).toMatchObject({ handedOver: true, cut: {} });
	const notices = await soma.notices();
	expect(notices).toEqual([expect.stringContaining(onRex)]);
	expect(notices[0]).toContain(cutTurn);
	expect(notices[0]).toContain(cancelledDeferral);
	expect(notices[0]).toContain(new Date(due).toISOString());
	expect(notices[0]).toContain("write the report");
	expect((await soma.job())?.reclaim).toBeUndefined();
	expect(await soma.deferrals()).toEqual({});
	await sleep(100);
	expect(soma.blocks).toHaveLength(1);
	expect(soma.hangar.methods()).not.toContain("block.close");
	expect(await soma.notices()).toEqual(notices);
	soma.off();
});

test("a deferral cancelled by the move sends nothing when it falls due, restarts nothing and tells nothing more", async () => {
	const { from, arm } = heldCut();
	const soma = await core({ from });
	const { id, moves } = await armedInTheCut(soma, arm, "PT1S", "write the report");
	await moves();
	const notices = await soma.notices();
	const pids = await soma.pids();

	expect(await soma.outcome(id)).toEqual({ status: "completed", result: "cancelled" });

	expect(soma.typed()).toEqual([]);
	expect(soma.windowsOpened()).toHaveLength(1);
	expect(soma.hangar.methods()).not.toContain("block.close");
	expect(await soma.notices()).toEqual(notices);
	expect(await soma.pids()).toEqual(pids);
	expect((await soma.job())?.reclaim).toBeUndefined();
	soma.off();
});

test("a deferral whose prompt is going out as the move commits is cancelled too", async () => {
	const { from, arm } = heldCut();
	const soma = await core({ from });
	const { moves } = await armedInTheCut(soma, arm, "PT1H", "write the report");
	await soma.reclaims("sending");

	await moves();

	expect((await soma.notices())[0]).toContain(cancelledDeferral);
	expect((await soma.job())?.reclaim).toBeUndefined();
	expect(await soma.deferrals()).toEqual({});
	soma.off();
});

test("a deferral left from a stop that failed is left alone by the move", async () => {
	const soma = await core();
	await busy(soma, "SPIN");
	const id = await soma.defer("PT1H", "write the report");
	await soma.reclaims("failed");

	await soma.say("看 card-a");

	expect(soma.results.at(-1)).toMatchObject({ handedOver: true });
	expect((await soma.notices())[0]).not.toContain(cancelledDeferral);
	expect((await soma.job())?.reclaim).toEqual({ phase: "failed" });
	expect(Object.keys(await soma.deferrals())).toEqual([id]);
	soma.off();
});

test("a deferral of another job is left alone by the move of this one", async () => {
	const { from, arm } = heldCut();
	const soma = await core({ from });
	await soma.say("派 card-b");
	await soma.until(async () => (await soma.job("card-b"))?.outcome !== undefined, "card-b's brief");
	const other = await soma.defer("PT1H", "card-b's own", "card-b");
	const { moves } = await armedInTheCut(soma, arm, "PT1H", "write the report");

	await moves();

	const [notice] = await soma.notices();
	expect(notice).toContain("write the report");
	expect(notice).not.toContain("card-b's own");
	expect(Object.keys(await soma.deferrals())).toEqual([other]);
	soma.off();
});

/** A `show_job` whose record of the handover waits for `open`: the window between the port's step and the core's commit. */
function heldRecord() {
	let open = () => {};
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	let reached = false;
	const handover = (agents: AgentHandover): AgentHandover => ({
		handOver: (agent, record) =>
			agents.handOver(
				agent,
				record &&
					(async (outcome) => {
						reached = true;
						await opened;
						await record(outcome);
					}),
			),
	});
	return { handover, open, reached: () => reached };
}

test("a listing as the move is being recorded holds no status of the window, and a deferral armed then is cancelled by the move", async () => {
	const held = heldRecord();
	const soma = await core({ handover: held.handover });
	await busy(soma, "SPIN");
	const showing = soma.say("看 card-a");
	await soma.until(held.reached, "the move's record");

	const listed = (await soma.agents.list()).find((each) => each.name === "card-a");
	expect(listed).toBeDefined();
	expect(listed?.status).toBeUndefined();
	expect(listed?.seq).toBeUndefined();
	const id = await soma.defer("PT1S", "write the report");
	expect((await soma.job())?.reclaim).toEqual({ phase: "due" });
	held.open();
	await showing;

	expect(soma.results.at(-1)).toMatchObject({ handedOver: true, cut: {} });
	expect((await soma.notices())[0]).toContain(cancelledDeferral);
	expect(await soma.deferrals()).toEqual({});
	expect(await soma.outcome(id)).toEqual({ status: "completed", result: "cancelled" });
	expect(soma.typed()).toEqual([]);
	expect(soma.hangar.methods()).not.toContain("block.close");
	expect((await soma.job())?.reclaim).toBeUndefined();
	soma.off();
});

test("a deferral armed during the cut of a job killed with its window open: the next soma cancels it, tells it, and stops nothing", async () => {
	const first = await core();
	await busy(first, "SPIN");
	hangsAfterWindow(first);
	const moving = first.agents.handOver("card-a");
	await first.until(() => first.blocks.length === 1, "the window");
	await Promise.race([moving, sleep(50)]);
	await first.defer("PT1H", "write the report");
	expect((await first.job())?.reclaim).toEqual({ phase: "due" });

	const soma = await again(first);

	await soma.until(async () => (await soma.notices()).length === 1, "the notice of the move");
	const [notice] = await soma.notices();
	expect(notice).toContain(onRex);
	expect(notice).toContain(cancelledDeferral);
	expect(notice).toContain("write the report");
	await sleep(100);
	expect((await soma.job())?.reclaim).toBeUndefined();
	expect(await soma.deferrals()).toEqual({});
	expect(soma.blocks).toHaveLength(1);
	expect(soma.hangar.methods()).not.toContain("block.close");
	soma.off();
});

test("a turn cut and a window rex refuses: the turn is over, told once with why, and the job goes on on ACP", async () => {
	const soma = await core();
	const { turns } = await busy(soma, "SPIN");
	failsWindow(soma, new RexRpcError("session.new_window", "refused", "no window for you", 400));

	await soma.say("看 card-a");

	const told = soma.results.at(-1) as object;
	expect(told).toMatchObject({ handedOver: false, refusal: "cannot_resume", cut: {} });
	expect(told).not.toHaveProperty("back");
	const notices = await soma.notices();
	expect(notices).toHaveLength(1);
	expect(notices[0]).toContain(cutTurn);
	expect(notices[0]).toContain("no window for you");
	expect(notices[0]).toContain("stays on ACP");
	expect(await soma.job()).toMatchObject({ status: { state: "done", msg: expect.any(String) }, outcome: "未知" });
	expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "未知", notified: true }]);
	await soma.say("回覆 card-a RECALL");
	expect(soma.results.at(-1)).toEqual({ sent: true });

	const next = await again(soma);
	await sleep(50);
	expect(counted(await next.notices(), backOnAcp)).toBe(0);
	next.off();
});

test("a turn cut and a take that gave up: told once, then where the job ended without telling the cut again", async () => {
	const clock = fakeClock();
	const soma = await core({ clock });
	const { turns } = await busy(soma, "SPIN");
	failsWindow(soma, new RexTransportError("no response within 10000 ms"));

	await soma.say("看 card-a");

	expect(soma.results.at(-1)).toMatchObject({
		handedOver: false,
		cut: {},
		reason: expect.stringContaining("undecided"),
	});
	expect(await soma.notices()).toEqual([expect.stringContaining(cutTurn)]);
	expect((await soma.job())?.status.state).toBe("done");
	clock.advance(60_000);
	await soma.agents.list();

	await soma.until(async () => counted(await soma.notices(), backOnAcp) === 1, "the notice of the return");
	expect(counted(await soma.notices(), cutTurn)).toBe(1);
	expect((await soma.turns()).slice(turns.length)).toHaveLength(1);
	soma.off();
});

test("a turn cut and a mark that will not write: the turn is over, told once with why, and the job sits idle on ACP", async () => {
	const soma = await core();
	const { turns } = await busy(soma, "SPIN");
	const [pid] = await soma.pids();
	await mkdir(`${soma.acp.sessionsFile}.tmp`);

	await soma.say("看 card-a");

	expect(soma.results.at(-1)).toMatchObject({ handedOver: false, refusal: "cannot_resume", cut: {} });
	const notices = await soma.notices();
	expect(notices).toHaveLength(1);
	expect(notices[0]).toContain(cutTurn);
	expect(notices[0]).toContain("could not be recorded");
	expect(alive(pid as number)).toBe(true);
	expect(await soma.closed()).toBe("");
	expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "未知", notified: true }]);
	await soma.until(async () => (await soma.job())?.status.state === "idle", "the idle the turn ended on");
	await sleep(50);
	expect(await soma.notices()).toEqual(notices);
	expect((await soma.turns()).slice(turns.length)).toHaveLength(1);
	await rmdir(`${soma.acp.sessionsFile}.tmp`);
	soma.off();
});

test("a job whose process exited mid-turn and a mark that will not write: told once, dormant on ACP, and a reply wakes it", async () => {
	const soma = await core();
	const { told, turns } = await exitedIn(soma);
	const { acpSessionId } = await soma.entry();
	await mkdir(`${soma.acp.sessionsFile}.tmp`);

	await soma.say("看 card-a");

	expect(soma.results.at(-1)).toMatchObject({
		handedOver: false,
		refusal: "cannot_resume",
		reason: expect.stringContaining("dormant, since its process had exited: its next prompt starts it again"),
		cut: {},
	});
	const notices = (await soma.notices()).slice(told.length);
	expect(notices).toEqual([expect.stringContaining("could not be recorded")]);
	expect(notices[0]).toContain(cutTurn);
	expect(notices[0]).toContain("its next prompt starts it again in its session");
	expect(soma.windowsOpened()).toEqual([]);
	expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "未知", notified: true }]);
	await rmdir(`${soma.acp.sessionsFile}.tmp`);

	await soma.say("回覆 card-a RECALL");
	expect(soma.results.at(-1)).toEqual({ sent: true });
	const loaded = join(soma.acp.cwd, "..", "projects", "loaded");
	expect(await readFile(loaded, "utf8")).toContain(acpSessionId);
	await soma.until(async () => (await soma.turns()).length === turns.length + 2, "the reply's turn");

	// Handed over from there, nothing more was cut, and the exit's cut stays told once.
	await soma.say("看 card-a");
	expect(soma.results.at(-1)).toMatchObject({ handedOver: true });
	expect(soma.results.at(-1)).not.toHaveProperty("cut");
	expect(counted(await soma.notices(), cutTurn)).toBe(1);
	soma.off();
});

test("a turn cut, a window rex refuses and a record that fails, then a commit: the job is done and back, the cut told once", async () => {
	const times = { left: 0 };
	const soma = await core({ settledOn: commitsFail(times), relookMs: 30 });
	const { turns } = await busy(soma, "SPIN");
	failsWindow(soma, new RexRpcError("session.new_window", "refused", "no window for you", 400));
	times.left = 1;

	const outcome = await soma.agents.handOver("card-a", () => Promise.reject(new Error("the db is away")));

	expect(outcome).toMatchObject({ handedOver: false, refusal: "cannot_resume", cut: {}, back: expect.any(Number) });
	expect(soma.said).toContain("the db is away");
	expect(await soma.agents.list()).toEqual([{ name: "card-a", sessionId: expect.any(String) }]);
	await soma.until(async () => (await soma.notices()).length > 0, "the refusal's notice");
	await sleep(100);
	const notices = await soma.notices();
	expect(notices).toEqual([expect.stringContaining("no window for you")]);
	expect(notices[0]).toContain(cutTurn);
	expect(notices[0]).toContain("stays on ACP");
	expect(await soma.job()).toMatchObject({
		status: { state: "done", msg: expect.stringContaining("did not land") },
		outcome: "未知",
		toldBack: outcome.handedOver ? undefined : outcome.back,
	});
	expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "未知", notified: true }]);
	await soma.say("回覆 card-a RECALL");
	expect(soma.results.at(-1)).toEqual({ sent: true });

	const next = await again(soma);
	await sleep(50);
	expect(counted(await next.notices(), backOnAcp)).toBe(0);
	expect(counted(await next.notices(), cutTurn)).toBe(1);
	next.off();
});

test("a turn cut, a mark that will not write and a record that fails: the human is told the cut once, the job idle on ACP", async () => {
	const times = { left: 0 };
	const soma = await core({ settledOn: commitsFail(times), relookMs: 30 });
	const { turns } = await busy(soma, "SPIN");
	const [pid] = await soma.pids();
	await mkdir(`${soma.acp.sessionsFile}.tmp`);
	times.left = 1;

	const outcome = await soma.agents.handOver("card-a", () => Promise.reject(new Error("the db is away")));

	expect(outcome).toMatchObject({ handedOver: false, refusal: "cannot_resume", cut: {} });
	expect(outcome).not.toHaveProperty("back");
	await expect(soma.agents.prompt("card-a", "RECALL")).rejects.toThrow("not recorded yet");
	await soma.until(async () => (await soma.job())?.status.state === "idle", "the idle the turn ended on");
	await sleep(100);
	const notices = await soma.notices();
	expect(notices).toEqual([expect.stringContaining("could not be recorded")]);
	expect(notices[0]).toContain(cutTurn);
	expect(alive(pid as number)).toBe(true);
	expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "未知", notified: true }]);
	await rmdir(`${soma.acp.sessionsFile}.tmp`);
	soma.off();
});

/** A handover bridge whose first commit once armed fails and whose next ones wait for `open`, each counted. */
function heldBridge() {
	let open = () => {};
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	const held = { armed: false, calls: 0, waiting: false, open };
	const settledOn = (root: Conversation) =>
		({
			id: root.id,
			commit: async (change: never, on: never) => {
				if (!held.armed) return root.commit(change, on);
				held.calls++;
				if (held.calls === 1) throw new Error("the db is away");
				held.waiting = true;
				await opened;
				return root.commit(change, on);
			},
		}) as unknown as Conversation;
	return { held, settledOn };
}

test("a refusal held while its retry is under way: no status, every call refused, one try at a time, the cut told once", async () => {
	const { held, settledOn } = heldBridge();
	const soma = await core({ settledOn, relookMs: 30 });
	const { turns, before } = await busy(soma, "SPIN");
	const [pid] = await soma.pids();
	await mkdir(`${soma.acp.sessionsFile}.tmp`);
	held.armed = true;

	const outcome = await soma.agents.handOver("card-a", () => Promise.reject(new Error("the db is away")));

	expect(outcome).toMatchObject({ handedOver: false, refusal: "cannot_resume", cut: {} });
	await soma.until(() => held.waiting, "the retry under way");
	const notRecorded = "how it ended is not recorded yet";
	expect(await soma.agents.list()).toEqual([{ name: "card-a", sessionId: expect.any(String) }]);
	await expect(soma.agents.prompt("card-a", "RECALL")).rejects.toThrow(notRecorded);
	await expect(soma.agents.readScreen("card-a")).rejects.toThrow(notRecorded);
	await expect(soma.agents.stop("card-a")).rejects.toThrow(notRecorded);
	const resume = { name: "card-a", card: "card-a", sessionId: before?.sessionId as string };
	await expect(soma.agents.resume(resume)).rejects.toThrow(notRecorded);
	expect(await soma.agents.respond("card-a", { option: "1", fingerprint: "any" })).toEqual({
		sent: false,
		refusal: "not_blocked",
		reason: expect.stringContaining(notRecorded),
	});
	expect(await soma.agents.handOver("card-a")).toEqual({
		handedOver: false,
		refusal: "cannot_resume",
		reason: expect.stringContaining(notRecorded),
	});
	expect(alive(pid as number)).toBe(true);
	// Its process exits while the job is held: ACP reports it, and none of it reaches the core until the refusal lands.
	process.kill(pid as number, "SIGKILL");
	await soma.until(
		async () => (await soma.acp.port.list()).some((agent) => agent.status?.state === "error"),
		"ACP to report the exit",
	);
	await sleep(100);
	expect((await soma.job())?.status.state).toBe("working");
	expect(await soma.notices()).toEqual([]);

	held.open();

	await soma.until(async () => (await soma.notices()).length > 0, "the refusal's notice");
	await soma.until(async () => (await soma.job())?.status.state === "error", "the exit, passed on once it landed");
	await sleep(100);
	expect(held.calls).toBe(2);
	const notices = await soma.notices();
	expect(notices).toEqual([expect.stringContaining("could not be recorded")]);
	expect(notices[0]).toContain(cutTurn);
	expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "未知", notified: true }]);
	await rmdir(`${soma.acp.sessionsFile}.tmp`);
	soma.off();
});

test("a refusal said twice to the handover bridge is told once: the second finds its id on the job", async () => {
	let conversation: Conversation | undefined;
	const soma = await core({
		settledOn: (root) => {
			conversation = root;
			return root;
		},
	});
	const { turns } = await busy(soma, "SPIN");
	let say: (settled: Settled) => void | Promise<void> = () => {};
	const settling: HandoverSettling = {
		onSettled: (listener) => {
			say = listener;
			return () => {};
		},
		heard: async () => {},
	};
	handoverBridge(conversation as Conversation, settling, context).listen(() => {});
	const outcome = { handedOver: false, refusal: "cannot_resume", reason: "no window for you", cut: {} } as const;
	const refused = { agent: "card-a", onto: "refused", id: "refusal-1", outcome } as const;

	await say(refused);
	await say(refused);

	const notices = await soma.notices();
	expect(notices).toEqual([expect.stringContaining("no window for you")]);
	expect(notices[0]).toContain(cutTurn);
	expect(await soma.job()).toMatchObject({ status: { state: "done" }, outcome: "未知", toldRefusal: "refusal-1" });
	expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "未知", notified: true }]);
	await say({ ...refused, id: "refusal-2" });
	expect(await soma.notices()).toHaveLength(2);
	soma.off();
});

test("a turn cut, a take that gave up and a record whose retry fails as the job is given back: the cut is told once", async () => {
	const clock = fakeClock();
	const times = { left: 0 };
	// Due 5 s of this clock after the failed try, so the retry waits on the clock, which moves only past the look below.
	const soma = await core({ clock, settledOn: commitsFail(times), relookMs: 5_000 });
	const { turns } = await busy(soma, "SPIN");
	failsWindow(soma, new RexTransportError("no response within 10000 ms"));
	times.left = 1;

	const outcome = await soma.agents.handOver("card-a", () => Promise.reject(new Error("the db is away")));
	await soma.until(
		() => soma.said.filter((said) => said === "the db is away").length === 2,
		"the bridge's try to fail",
	);
	expect(await soma.notices()).toEqual([]);
	// The look gives the job back and tells the return before the retry is due; its end sets the timer for the retry.
	clock.advance(60_000);
	await soma.agents.list();

	expect(outcome).toMatchObject({ handedOver: false, cut: {}, reason: expect.stringContaining("undecided") });
	await soma.until(async () => counted(await soma.notices(), backOnAcp) === 1, "the notice of the return");
	await sleep(100);
	expect(counted(await soma.notices(), cutTurn)).toBe(1);
	expect(await soma.notices()).toHaveLength(2);
	expect((await soma.turns()).slice(turns.length)).toHaveLength(1);
	expect((await soma.job())?.status.state).toBe("done");
	soma.off();
});

test("a cut that does not stop, then an exit: the next show_job quotes the cancelled prompt, once", async () => {
	const soma = await core({ cutMs: 50 });
	const { told, turns } = await busy(soma, "ASKHANG", "blocked");
	await soma.say("看 card-a");
	expect(soma.results.at(-1)).toMatchObject({ handedOver: false, refusal: "not_at_rest" });
	await soma.until(async () => (await soma.job())?.status.state === "working", "the job no longer blocked");
	const [pid] = await soma.pids();
	process.kill(pid as number, "SIGKILL");
	await soma.until(async () => (await soma.job())?.status.state === "error", "the job error");

	await soma.say("看 card-a");

	expect(soma.results.at(-1)).toMatchObject({ handedOver: true, cut: { prompt: expect.stringContaining(prompted) } });
	const notices = (await soma.notices()).slice(told.length);
	expect(notices).toEqual([expect.stringContaining("its window is card-a in session hangar")]);
	expect(notices[0]).toContain(prompted);
	expect(await soma.turns()).toEqual(turns);
	soma.off();
});

const didNotLand = "Its handover did not land";

test("a plain refusal gives a done job back, told by a notice in the commit of its return: no restart tells it again", async () => {
	const soma = await core();
	await dispatched(soma);
	failsWindow(soma, new RexRpcError("session.new_window", "refused", "no window for you", 400));

	await soma.say("看 card-a");

	expect(soma.results.at(-1)).toMatchObject({
		handedOver: false,
		reason: expect.stringContaining("stays on ACP"),
	});
	const notices = await soma.notices();
	expect(notices).toEqual([expect.stringContaining(didNotLand)]);
	expect(notices[0]).toContain("no window for you");
	expect(notices[0]).not.toContain("cut");
	const next = await again(soma);
	await sleep(50);
	expect(await next.notices()).toEqual(notices);
	next.off();
});

test("a plain refusal killed after its record and before the tool's result: its notice stands, and no restart tells it again", async () => {
	let hang = false;
	let release: () => void = () => {};
	const soma = await core({
		from: (port) => ({
			...port,
			list: async () => {
				if (hang) await new Promise<void>((resolve) => (release = resolve));
				return port.list();
			},
			reinstate: async (agent) => {
				await port.reinstate(agent);
				hang = true;
			},
		}),
	});
	await dispatched(soma);
	failsWindow(soma, new RexRpcError("session.new_window", "refused", "no window for you", 400));
	const saying = soma.say("看 card-a");
	await soma.until(async () => (await soma.job())?.toldBack !== undefined, "the record");
	// The db as a kill at this moment leaves it, the tool's result not yet committed.
	const path = join(soma.acp.cwd, "..", "soma.sqlite");
	const copy = `${path}.killed`;
	const db = new DatabaseSync(path, { readOnly: true });
	db.exec(`VACUUM INTO '${copy}'`);
	db.close();
	hang = false;
	release();
	await saying;
	await soma.end();
	for (const suffix of ["", "-wal", "-shm"]) await rm(path + suffix, { force: true });
	await copyFile(copy, path);

	const next = await core({ restartOf: soma.acp.cwd, blocks: soma.blocks });

	await next.until(() => next.results.length > 0, "the model to hear of the interrupted call");
	const notices = await next.notices();
	expect(notices).toEqual([expect.stringContaining(didNotLand)]);
	const last = await again(next);
	await sleep(50);
	expect(await last.notices()).toEqual(notices);
	last.off();
});

test("a mark ahead of the clock given back by a later look is told once, and a next restart tells nothing", async () => {
	const clock = fakeClock();
	const first = await core({ clock, to: (port) => ({ ...port, take: () => new Promise(() => {}) }) });
	await dispatched(first);
	first.off();
	void first.agents.handOver("card-a");
	await first.until(async () => (await first.entry()).handingOver === true, "the mark");
	const ahead = clock.now() + 3_600_000;
	const entry = { ...(await first.entry()), handingOverAt: ahead };
	await writeFile(first.acp.sessionsFile, `${JSON.stringify({ "card-a": entry })}\n`);

	const second = await again(first, { clock, to: (port) => port });
	expect(await second.notices()).toEqual([]);
	clock.advance(HANDOVER_GRACE_MS);
	await second.agents.list();
	await second.until(async () => counted(await second.notices(), backOnAcp) === 1, "the notice of the return");
	expect((await second.entry()).givenBack).toBe(ahead);
	expect((await second.job())?.toldBack).toBe(ahead);

	const third = await again(second, { clock });
	await sleep(50);
	expect(counted(await third.notices(), backOnAcp)).toBe(1);
	third.off();
});

test("a plain refusal whose soma dies before anything records it: the next one tells the return, once", async () => {
	const soma = await core();
	await dispatched(soma);
	failsWindow(soma, new RexRpcError("session.new_window", "refused", "no window for you", 400));
	soma.off();
	await soma.agents.handOver("card-a");

	const next = await again(soma);

	expect(await next.notices()).toEqual([expect.stringContaining(backOnAcp)]);
	const last = await again(next);
	await sleep(50);
	expect(await last.notices()).toEqual([expect.stringContaining(backOnAcp)]);
	last.off();
});

const interrupted = "被重啟打斷";

test.each([
	["working", "SPIN", "working"],
	["blocked", "ASK", "blocked"],
] as const)(
	"a job %s killed after the cancel and before the mark: dormant with a cut turn, told by the restart's notice",
	async (_name, prompt, state) => {
		const first = await core({ from: (port) => ({ ...port, release: () => new Promise(() => {}) }) });
		const { turns, before } = await busy(first, prompt, state);
		const from = first.acp.events.length;
		void first.agents.handOver("card-a");
		await first.acp.until("idle", from);
		await sleep(50);
		// What the cancelled turn emitted reached the core as nothing.
		expect((await first.job())?.status.state).toBe(state);
		expect(await first.cancelled()).not.toBe("");
		expect((await first.entry()).handingOver).toBeUndefined();

		const soma = await again(first, { from: (port) => port });

		const notices = await soma.notices();
		expect(notices).toEqual([expect.stringContaining(interrupted)]);
		expect(await soma.agents.dormant()).toEqual(["card-a"]);
		expect(await soma.agents.list()).toEqual([{ name: "card-a", sessionId: before?.sessionId }]);
		expect(await soma.pids()).toEqual([]);
		expect(await soma.job()).toMatchObject({ status: { state: "done", msg: expect.any(String) }, outcome: "未知" });
		expect((await soma.job())?.handedOver).toBeUndefined();
		expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "未知", notified: true }]);
		expect(soma.windowsOpened()).toEqual([]);
		await soma.say("回覆 card-a RECALL");
		expect(soma.results.at(-1)).toEqual({ sent: true });
		soma.off();
	},
);

test("a job killed after the mark with no window, past the grace period: dormant with a cut turn, told once by the restart's notice", async () => {
	const first = await core({ to: (port) => ({ ...port, take: () => new Promise(() => {}) }) });
	const { turns } = await busy(first, "SPIN");
	void first.agents.handOver("card-a");
	await first.until(async () => (await first.entry()).handingOver === true, "the mark");

	const soma = await again(first, { to: (port) => port });

	expect(await soma.notices()).toEqual([expect.stringContaining(interrupted)]);
	expect((await soma.entry()).handingOver).toBeUndefined();
	expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "未知", notified: true }]);
	const next = await again(soma);
	await sleep(50);
	expect(counted(await next.notices(), backOnAcp)).toBe(0);
	next.off();
});

test("a job killed after the mark with no window, within the grace period: undecided, then back on ACP with its cut told once", async () => {
	const clock = fakeClock();
	const first = await core({ clock, to: (port) => ({ ...port, take: () => new Promise(() => {}) }) });
	const { turns } = await busy(first, "SPIN");
	void first.agents.handOver("card-a");
	await first.until(async () => (await first.entry()).handingOver === true, "the mark");

	const soma = await again(first, { clock, to: (port) => port });

	expect(await soma.notices()).toEqual([]);
	expect((await soma.entry()).handingOver).toBe(true);
	clock.advance(60_000);
	await soma.agents.list();
	await soma.until(async () => counted(await soma.notices(), backOnAcp) === 1, "the notice of the return");
	const notices = await soma.notices();
	expect(notices).toHaveLength(1);
	expect(notices[0]).toContain(cutTurn);
	expect(await soma.job()).toMatchObject({ status: { state: "done", msg: expect.any(String) }, outcome: "未知" });
	expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "未知", notified: true }]);
	soma.off();
});

test.each([
	["before the final mark", (first: Soma) => hangsAfterWindow(first)],
	["after the final mark, before the commit", (first: Soma) => first.off()],
])(
	"a job killed with its window open, %s: on rex, told once with the cut, and no turn recorded of it",
	async (_name, arrange) => {
		const first = await core();
		const { turns, before } = await busy(first, "SPIN");
		const { acpSessionId } = await first.entry();
		arrange(first);
		const moving = first.agents.handOver("card-a");
		await first.until(() => first.blocks.length === 1, "the window");
		await Promise.race([moving, sleep(50)]);
		expect((await first.job())?.status.state).toBe("working");

		const soma = await again(first);

		await toldOnRexOnce(soma, acpSessionId);
		const notices = await soma.notices();
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("Its handover was cut short and ended there");
		expect(notices[0]).toContain(cutTurn);
		await sleep(50);
		expect(await soma.turns()).toEqual(turns);
		const job = await soma.job();
		expect(job?.outcome).toBe(before?.outcome);
		expect(job?.status.state).toBe("idle");
		expect(job?.resultId).toBe((await soma.agents.readResult("card-a"))?.id);
		await soma.say("回覆 card-a go on");
		await turn(soma, "結果：完成\nKIWI");
		await soma.until(async () => (await soma.job())?.outcome === "完成", "the window's turn");
		soma.off();
	},
);

test("a blocked job killed with its window open: told once, with the cancelled prompt quoted from what it was last recorded", async () => {
	const first = await core();
	await busy(first, "ASK", "blocked");
	hangsAfterWindow(first);
	void first.agents.handOver("card-a");
	await first.until(() => first.blocks.length === 1, "the window");

	const soma = await again(first);

	await soma.until(async () => (await soma.notices()).length === 1, "the notice of the move");
	const [notice] = await soma.notices();
	expect(notice).toContain("its window is card-a");
	expect(notice).toContain(prompted);
	expect(notice).not.toContain("1. Yes");
	expect((await soma.job())?.handedOver).toBeUndefined();
	soma.off();
});

test("a job never handed over reaches rex in no way when a handover of another job cuts its turn", async () => {
	const soma = await core();
	await busy(soma, "SPIN");
	await soma.say("派 card-b");
	await soma.until(async () => (await soma.job("card-b"))?.outcome !== undefined, "the brief's turn");

	await soma.say("看 card-a");

	expect(soma.results.at(-1)).toMatchObject({ handedOver: true });
	expect(soma.windowsOpened()).toHaveLength(1);
	expect((await soma.entry("card-b")).handingOver).toBeUndefined();
	expect((await soma.entry("card-b")).handedOver).toBeUndefined();
	expect(await soma.cancelled()).toBe(`${(await soma.entry()).acpSessionId}\n`);
	await soma.say("回覆 card-b over ACP");
	expect(soma.results.at(-1)).toEqual({ sent: true });
	expect(soma.typed()).toEqual([]);
	soma.off();
});

/** Rex answers no `session.new_window` from now on, and opens its window all the same. */
function hangsAfterWindow(soma: Soma): void {
	const original = soma.hangar.client.call.bind(soma.hangar.client);
	soma.hangar.client.call = async (method, payload, schema) => {
		const reply = await original(method, payload, schema);
		if (method === "session.new_window") await new Promise(() => {});
		return reply;
	};
}

/**
 * A soma that went down with the job's handover in progress: the entry marked and the ACP process gone. `window`: its
 * window opened first.
 */
async function leftMidHandover(
	window: boolean,
	mark: Record<string, unknown> = { handingOver: true },
	{ rested = true }: { rested?: boolean } = {},
) {
	const soma = await core();
	await dispatched(soma);
	if (rested) await soma.rest();
	const entry = await soma.entry();
	await writeFile(soma.acp.sessionsFile, `${JSON.stringify({ "card-a": { ...entry, ...mark } })}\n`);
	await soma.end();
	if (window) {
		soma.blocks.push({
			name: "card-a",
			block: "block:left",
			label: entry.acpSessionId,
			argv0: "claude",
			cwd: entry.cwd,
			records: [AT_IDLE],
		});
	}
	return { cwd: soma.acp.cwd, blocks: soma.blocks, entry };
}

test("a restart that finds a handover cut short with no window has the job dormant on ACP: named once, not gone, and it goes on", async () => {
	const { cwd, blocks } = await leftMidHandover(false);

	const soma = await core({ restartOf: cwd, blocks });

	expect(await soma.job()).toMatchObject({ status: { state: "idle" } });
	expect(await soma.notices()).toEqual([expect.stringContaining("agent card-a（卡片 card-a）")]);
	expect(await soma.pids()).toEqual([]);
	await soma.say("回覆 card-a RECALL");
	expect(soma.results.at(-1)).toEqual({ sent: true });
	await soma.until(
		async () => (await soma.agents.readResult("card-a"))?.text?.startsWith("recall:") === true,
		"the turn",
	);
	expect(soma.windowsOpened()).toEqual([]);
	expect(soma.typed()).toEqual([]);
	soma.off();
});

test("a restart that finds a handover cut short with its window open has the job on rex: not gone, no ACP process, and a reply goes into the pane", async () => {
	const { cwd, blocks, entry } = await leftMidHandover(true);

	const soma = await core({ restartOf: cwd, blocks });

	expect((await soma.entry()).handedOver).toBe(true);
	expect(await soma.job()).toMatchObject({ status: { state: "idle" } });
	expect(await soma.agents.list()).toMatchObject([{ name: "card-a", sessionId: entry.acpSessionId }]);
	await soma.say("回覆 card-a the word again");
	expect(soma.results.at(-1)).toEqual({ sent: true });
	expect(soma.typed()).toEqual(["the word again"]);
	expect(await soma.pids()).toEqual([]);
	soma.off();
});

test("show_job on a take that gave up tells the model the job is undecided and why, not that it stays on ACP", async () => {
	const soma = await core({ clock: fakeClock() });
	await dispatched(soma);
	const original = soma.hangar.client.call.bind(soma.hangar.client);
	soma.hangar.client.call = async (method, payload, schema) => {
		if (method === "session.new_window") throw new RexTransportError("session.new_window: no response within 10000 ms");
		return original(method, payload, schema);
	};

	await soma.say("看 card-a");

	const told = soma.results.at(-1) as { handedOver: boolean; refusal: string; reason: string };
	expect(told).toMatchObject({ handedOver: false, refusal: "cannot_resume" });
	expect(told.reason).toContain("no response within 10000 ms");
	expect(told.reason).toContain("the job is undecided");
	expect(told.reason).toContain("its window may still open");
	expect(told.reason).toContain("grace period");
	expect(told.reason).not.toContain("stays on ACP");
	expect(await soma.notices()).toEqual([]);
	expect(await soma.job()).toMatchObject({ status: { state: "done" } });
	soma.off();
});

test("a labelled block in no window, through the listing and the real core: undecided, never gone, then its window", async () => {
	const { cwd, blocks, entry } = await leftMidHandover(true);
	(blocks[0] as Block).detached = true;

	const soma = await core({ restartOf: cwd, blocks });

	const left = await soma.entry();
	expect(left.handedOver).toBeUndefined();
	expect(left.handingOver).toBe(true);
	expect(await soma.agents.list()).toEqual([{ name: "card-a", sessionId: (await soma.job())?.sessionId }]);
	expect(await soma.job()).toMatchObject({ status: { state: "idle" } });
	expect(await soma.notices()).toEqual([]);
	expect((await soma.turns()).filter((turn) => turn.outcome === "失敗")).toEqual([]);
	await soma.say("回覆 card-a too soon");
	expect(soma.results.at(-1)).toEqual(expect.stringContaining("in no window a listing reads"));

	(blocks[0] as Block).detached = false;
	expect(await soma.agents.list()).toMatchObject([{ name: "card-a", sessionId: entry.acpSessionId }]);
	expect((await soma.entry()).handedOver).toBe(true);
	await soma.say("回覆 card-a now");
	expect(soma.typed()).toEqual(["now"]);
	soma.off();
});

test("a labelled block in no window, gone by the next look, through the listing and the real core: back on ACP, never gone", async () => {
	const { cwd, blocks } = await leftMidHandover(true);
	(blocks[0] as Block).detached = true;
	const soma = await core({ restartOf: cwd, blocks });
	blocks.length = 0;

	expect(await soma.agents.list()).toEqual([{ name: "card-a", sessionId: (await soma.job())?.sessionId }]);

	const entry = await soma.entry();
	expect(entry.handedOver).toBeUndefined();
	expect(entry.handingOver).toBeUndefined();
	expect(await soma.job()).toMatchObject({ status: { state: "idle" } });
	expect((await soma.turns()).filter((turn) => turn.outcome === "失敗")).toEqual([]);
	soma.off();
});

test.each([
	["with no window", false],
	["with its window open", true],
])(
	"a restart with rex down keeps the job undecided %s, not gone, then the right side once rex answers",
	async (_name, window) => {
		const { cwd, blocks } = await leftMidHandover(window);

		const soma = await core({ restartOf: cwd, blocks, rexDown: true });

		expect(await soma.job()).toMatchObject({ status: { state: "idle" } });
		expect(await soma.notices()).toEqual([]);
		expect((await soma.turns()).filter((turn) => turn.outcome === "失敗")).toEqual([]);
		await soma.say("回覆 card-a too soon");
		expect(soma.results.at(-1)).toEqual(expect.stringContaining("being handed over"));
		expect(await soma.pids()).toEqual([]);

		soma.rexUp();
		const before = soma.hangar.calls.length;
		await soma.say("工作");
		expect(soma.results.at(-1)).toMatchObject([{ card: "card-a", status: { state: "idle" } }]);
		expect(soma.hangar.calls.length).toBe(before);

		await soma.say("回覆 card-a now");
		expect(soma.results.at(-1)).toEqual({ sent: true });
		expect(soma.typed()).toEqual(window ? ["now"] : []);
		expect(await soma.pids()).toHaveLength(window ? 0 : 1);
		soma.off();
	},
);

test("a window whose reply was lost is handed over all the same: the core tells the human once, and the job takes its session", async () => {
	const soma = await core();
	await dispatched(soma);
	const { acpSessionId } = await soma.entry();
	const original = soma.hangar.client.call.bind(soma.hangar.client);
	soma.hangar.client.call = async (method, payload, schema) => {
		const reply = await original(method, payload, schema);
		if (method === "session.new_window") throw new Error("session.new_window: no response within 10000 ms");
		return reply;
	};

	await soma.say("看 card-a");

	expect(soma.results.at(-1)).toEqual({
		handedOver: true,
		window: "card-a",
		session: "hangar",
		sessionId: acpSessionId,
		ready: true,
	});
	expect(await soma.notices()).toEqual([expect.stringContaining("its window is card-a in session hangar")]);
	expect((await soma.job())?.sessionId).toBe(acpSessionId);
	await soma.say("回覆 card-a go on");
	expect(soma.typed()).toEqual(["go on"]);
	soma.off();
});

const onRex = "its window is card-a in session hangar";
const backOnAcp = "is back on ACP";
const counted = (notices: string[], text: string) => notices.filter((notice) => notice.includes(text)).length;

/** The next soma on what `soma` left, after a kill: its agents gone, its db closed. */
async function again(soma: Soma, options: Parameters<typeof core>[0] = {}) {
	await soma.end();
	return core({ restartOf: soma.acp.cwd, blocks: soma.blocks, ...options });
}

/** One notice names the window and its session, and block label, listing and job all hold the claude session. */
async function toldOnRexOnce(soma: Soma, acpSessionId: string) {
	await soma.until(async () => counted(await soma.notices(), onRex) === 1, "the notice of the move");
	await soma.until(async () => (await soma.job())?.sessionId === acpSessionId, "the job to take the session");
	expect(soma.blocks.at(-1)?.label).toBe(acpSessionId);
	expect(await soma.agents.list()).toMatchObject([{ name: "card-a", sessionId: acpSessionId }]);
}

test("a crash landing on rex found at startup tells the human once, across restarts, and the job takes the session", async () => {
	const { cwd, blocks, entry } = await leftMidHandover(true);

	const soma = await core({ restartOf: cwd, blocks });

	await toldOnRexOnce(soma, entry.acpSessionId);
	expect(await soma.notices()).toEqual([expect.stringContaining("Its handover was cut short and ended there")]);

	const next = await again(soma);
	await sleep(50);
	expect(counted(await next.notices(), onRex)).toBe(1);
	expect((await next.job())?.sessionId).toBe(entry.acpSessionId);
	const last = await again(next);
	await sleep(50);
	expect(counted(await last.notices(), onRex)).toBe(1);
	last.off();
});

test("a soma killed after the final mark and before the commit: the next one tells the human, once", async () => {
	const { cwd, blocks, entry } = await leftMidHandover(true, { handedOver: true });

	const soma = await core({ restartOf: cwd, blocks });

	await toldOnRexOnce(soma, entry.acpSessionId);
	const next = await again(soma);
	await sleep(50);
	expect(counted(await next.notices(), onRex)).toBe(1);
	next.off();
});

test("a window found by a later look, with rex back: the human is told once and the job takes the session", async () => {
	const { cwd, blocks, entry } = await leftMidHandover(true);
	const soma = await core({ restartOf: cwd, blocks, rexDown: true });
	expect(await soma.notices()).toEqual([]);
	soma.rexUp();

	await soma.say("回覆 card-a go on");

	expect(soma.typed()).toEqual(["go on"]);
	await toldOnRexOnce(soma, entry.acpSessionId);
	await soma.agents.list();
	await sleep(50);
	expect(counted(await soma.notices(), onRex)).toBe(1);

	const next = await again(soma);
	await sleep(50);
	expect(counted(await next.notices(), onRex)).toBe(1);
	next.off();
});

/** A running soma whose show_job on card-a gave up on `session.new_window`, whose window has not opened. */
async function showGaveUp(options: Parameters<typeof core>[0] = {}) {
	const soma = await core(options);
	await dispatched(soma);
	const entry = await soma.entry();
	const original = soma.hangar.client.call.bind(soma.hangar.client);
	soma.hangar.client.call = async (method, payload, schema) => {
		if (method === "session.new_window") throw new RexTransportError("no response within 10000 ms");
		return original(method, payload, schema);
	};
	await soma.say("看 card-a");
	expect(soma.results.at(-1)).toMatchObject({ handedOver: false, reason: expect.stringContaining("undecided") });
	return { soma, entry };
}

const lateWindow = (soma: Soma, { acpSessionId, cwd }: { acpSessionId: string; cwd: string }) =>
	soma.blocks.push({
		name: "card-a",
		block: "block:late",
		label: acpSessionId,
		argv0: "claude",
		cwd,
		records: [AT_IDLE],
	});

test("a window that opens within the grace period, in a running soma: the next reply goes to it, and the human is told once", async () => {
	const clock = fakeClock();
	const { soma, entry } = await showGaveUp({ clock });
	clock.advance(59_000);
	lateWindow(soma, entry);

	await soma.say("回覆 card-a go on");

	expect(soma.typed()).toEqual(["go on"]);
	await toldOnRexOnce(soma, entry.acpSessionId);
	expect(counted(await soma.notices(), backOnAcp)).toBe(0);
	soma.off();
});

test("a window that never opens, in a running soma: back on ACP at the next look past the end, the human told once", async () => {
	const clock = fakeClock();
	const { soma, entry } = await showGaveUp({ clock });
	clock.advance(60_000);

	await soma.agents.list();

	await soma.until(async () => counted(await soma.notices(), backOnAcp) === 1, "the notice of the return");
	expect(await soma.notices()).toEqual([expect.stringContaining("agent card-a (card card-a) is back on ACP")]);
	expect((await soma.job())?.sessionId).not.toBe(entry.acpSessionId);
	await soma.agents.list();
	await soma.say("回覆 card-a RECALL");
	expect(soma.results.at(-1)).toEqual({ sent: true });
	await soma.until(async () => (await soma.pids()).length === 2, "ACP to start again");
	expect(counted(await soma.notices(), backOnAcp)).toBe(1);

	const next = await again(soma);
	await sleep(50);
	expect(counted(await next.notices(), backOnAcp)).toBe(1);
	next.off();
});

test("a look while show_job records a cut that left the job undecided lands nothing until that commits: the cut is told once", async () => {
	const held = heldRecord();
	const soma = await core({ clock: fakeClock(), handover: held.handover });
	await busy(soma, "SPIN");
	const entry = await soma.entry();
	failsWindow(soma, new RexTransportError("no response within 10000 ms"));
	const showing = soma.say("看 card-a");
	await soma.until(held.reached, "the cut's record");
	lateWindow(soma, entry);

	await soma.agents.list();
	await sleep(100);

	expect(await soma.notices()).toEqual([]);
	expect((await soma.job())?.sessionId).not.toBe(entry.acpSessionId);
	held.open();
	await showing;
	expect(soma.results.at(-1)).toMatchObject({ handedOver: false, cut: {} });
	await soma.agents.list();
	await toldOnRexOnce(soma, entry.acpSessionId);
	expect(counted(await soma.notices(), cutTurn)).toBe(1);
	expect(await soma.notices()).toHaveLength(2);
	soma.off();
});

test("a grace period that ends while show_job records the cut: the look it missed is made once that commits, the cut told once", async () => {
	const held = heldRecord();
	const soma = await core({ graceMs: 40, handover: held.handover });
	await busy(soma, "SPIN");
	const entry = await soma.entry();
	failsWindow(soma, new RexTransportError("no response within 10000 ms"));
	const showing = soma.say("看 card-a");
	await soma.until(held.reached, "the cut's record");
	lateWindow(soma, entry);

	await sleep(100);

	expect(await soma.notices()).toEqual([]);
	held.open();
	await showing;
	await toldOnRexOnce(soma, entry.acpSessionId);
	expect(counted(await soma.notices(), cutTurn)).toBe(1);
	soma.off();
});

test("with no one asking, the end of the grace period tells the human where the job is: back on ACP", async () => {
	const { soma } = await showGaveUp({ graceMs: 40 });

	await soma.until(async () => counted(await soma.notices(), backOnAcp) === 1, "the notice of the return");
	soma.off();
});

test("with no one asking, the end of the grace period tells the human where the job is: on rex", async () => {
	const clock = fakeClock();
	const { soma, entry } = await showGaveUp({ clock, graceMs: 40 });
	lateWindow(soma, entry);
	clock.advance(40);

	await toldOnRexOnce(soma, entry.acpSessionId);
	soma.off();
});

test("a job waiting out the rest of the grace period at a restart is not gone, and its return is told once", async () => {
	const clock = fakeClock();
	const { cwd, blocks } = await leftMidHandover(false, {
		handingOver: true,
		hangar: HANGAR,
		handingOverAt: clock.now(),
	});

	const soma = await core({ restartOf: cwd, blocks, clock });

	expect(await soma.notices()).toEqual([]);
	expect(await soma.job()).toMatchObject({ status: { state: "idle" } });
	expect((await soma.turns()).filter((turn) => turn.outcome === "失敗")).toEqual([]);
	await soma.say("回覆 card-a too soon");
	expect(soma.results.at(-1)).toEqual(expect.stringContaining("grace period"));
	clock.advance(60_000);

	await soma.say("回覆 card-a RECALL");

	expect(soma.results.at(-1)).toEqual({ sent: true });
	await soma.until(async () => counted(await soma.notices(), backOnAcp) === 1, "the notice of the return");
	soma.off();
});

test("a startup look that gives the job back tells once, by the reconcile, and not again as a return", async () => {
	const { cwd, blocks } = await leftMidHandover(false);

	const soma = await core({ restartOf: cwd, blocks });

	await sleep(50);
	const notices = await soma.notices();
	expect(notices).toEqual([expect.stringContaining("agent card-a（卡片 card-a）")]);
	expect(counted(notices, backOnAcp)).toBe(0);
	soma.off();
});

const gone = "不見了";
const noWindow = "no window of it is open now";

test("a crash between the final mark and the commit, the window closed since: the job is gone, with no claim of a window", async () => {
	const { cwd, blocks, entry } = await leftMidHandover(false, { handedOver: true });

	const soma = await core({ restartOf: cwd, blocks });

	expect(await soma.notices()).toEqual([expect.stringContaining(gone)]);
	expect(await soma.agents.list()).toEqual([]);
	expect((await soma.job())?.sessionId).toBe(entry.acpSessionId);
	expect((await soma.job())?.status.state).toBe("error");

	const next = await again(soma);
	await sleep(50);
	expect(await next.notices()).toEqual([expect.stringContaining(gone)]);
	next.off();
});

test("the same for a job done by a real turn, which the reconcile leaves alone: told once, with no claim of a window", async () => {
	const { cwd, blocks } = await leftMidHandover(false, { handedOver: true }, { rested: false });

	const soma = await core({ restartOf: cwd, blocks });

	expect(await soma.notices()).toEqual([expect.stringContaining(noWindow)]);
	expect(counted(await soma.notices(), onRex)).toBe(0);
	expect((await soma.job())?.status.state).toBe("done");

	const next = await again(soma);
	await sleep(50);
	expect(await next.notices()).toEqual([expect.stringContaining(noWindow)]);
	next.off();
});

test("a later look gives a done job back and soma dies before the commit: the next one tells it, once, across restarts", async () => {
	const clock = fakeClock();
	const { soma } = await showGaveUp({ clock });
	expect((await soma.job())?.status.state).toBe("done");
	soma.off();
	clock.advance(60_000);
	await soma.agents.list();
	expect((await soma.entry()).handingOver).toBeUndefined();
	expect(counted(await soma.notices(), backOnAcp)).toBe(0);

	const next = await again(soma, { clock });

	expect(counted(await next.notices(), backOnAcp)).toBe(1);
	const last = await again(next, { clock });
	await sleep(50);
	expect(counted(await last.notices(), backOnAcp)).toBe(1);
	expect(await last.notices()).toHaveLength(1);
	last.off();
});

test("a startup past the grace period gives a done job back: told once, across restarts, and not named as a restart's", async () => {
	const { cwd, blocks } = await leftMidHandover(false, { handingOver: true }, { rested: false });

	const soma = await core({ restartOf: cwd, blocks });

	expect(await soma.job()).toMatchObject({ status: { state: "done" } });
	expect(await soma.notices()).toEqual([expect.stringContaining(backOnAcp)]);
	const next = await again(soma);
	await sleep(50);
	expect(await next.notices()).toEqual([expect.stringContaining(backOnAcp)]);
	next.off();
});

test("a startup that gives a done job back and dies before anything is committed: the next one tells it, once", async () => {
	const { cwd, blocks } = await leftMidHandover(false, { handingOver: true }, { rested: false });
	const between = await sides({ restartOf: cwd, blocks });
	expect(await between.agents.dormant()).toEqual(["card-a"]);
	await between.acp.end();

	const soma = await core({ restartOf: cwd, blocks });

	expect(await soma.notices()).toEqual([expect.stringContaining(backOnAcp)]);
	soma.off();
});

test("a job told by the restart's notice is not told again as a return, by this restart or the next", async () => {
	const { cwd, blocks } = await leftMidHandover(false);

	const soma = await core({ restartOf: cwd, blocks });

	expect(counted(await soma.notices(), backOnAcp)).toBe(0);
	await sleep(50);
	const next = await again(soma);
	await sleep(50);
	expect(counted(await next.notices(), backOnAcp)).toBe(0);
	next.off();
});

test("a job never handed over gets nothing new at a restart, done by a real turn or not", async () => {
	const first = await core();
	await dispatched(first);
	expect((await first.job())?.status.state).toBe("done");

	const soma = await again(first);

	await sleep(50);
	expect(await soma.notices()).toEqual([]);
	expect((await soma.job())?.toldBack).toBeUndefined();
	expect((await soma.entry()).givenBack).toBeUndefined();
	soma.off();
});

test("a new mark takes the last return off: one never told is not told after the job has landed", async () => {
	// A bridge that answers the refusal its record failed to keep and writes nothing: a return never told.
	const drops = { left: 0 };
	const soma = await core({
		settledOn: (root) =>
			({
				id: root.id,
				commit: (change: never, on: never) => (drops.left-- > 0 ? Promise.resolve() : root.commit(change, on)),
			}) as unknown as Conversation,
	});
	await dispatched(soma);
	const call = soma.hangar.client.call;
	failsWindow(soma, new RexRpcError("session.new_window", "refused", "no window for you", 400));
	drops.left = 1;
	await soma.agents.handOver("card-a", () => Promise.reject(new Error("the db is away")));
	expect((await soma.entry()).givenBack).toEqual(expect.any(Number));
	expect(await soma.notices()).toEqual([]);
	soma.hangar.client.call = call;

	await soma.say("看 card-a");

	expect(soma.results.at(-1)).toMatchObject({ handedOver: true });
	expect((await soma.entry()).givenBack).toBeUndefined();
	const next = await again(soma);
	await sleep(50);
	expect(counted(await next.notices(), onRex)).toBe(1);
	expect(counted(await next.notices(), backOnAcp)).toBe(0);
	next.off();
});

test("a job moved by show_job is told once, and no restart tells it again", async () => {
	const soma = await core();
	await dispatched(soma);
	await soma.say("看 card-a");
	const { acpSessionId } = await soma.entry();
	expect(counted(await soma.notices(), onRex)).toBe(1);

	const next = await again(soma);

	await sleep(50);
	expect(counted(await next.notices(), onRex)).toBe(1);
	expect((await next.job())?.sessionId).toBe(acpSessionId);
	next.off();
});

test("a job never handed over reaches rex in no way at startup, through the real core, whatever bears its label", async () => {
	const first = await core();
	await dispatched(first);
	const { acpSessionId } = await first.entry();
	first.blocks.push({ name: "card-a", block: "block:namesake", label: acpSessionId, argv0: "claude" });

	const soma = await again(first);

	await sleep(50);
	// The status watch reads the hangar, as it does for any soma, and drops what it finds: nothing looks for the job or acts.
	const methods = soma.hangar.methods();
	for (const method of ["session.list_blocks", "session.attach_all", "session.new_window", "block.event"]) {
		expect(methods).not.toContain(method);
	}
	expect(methods).not.toContain("com.superlogical.terminal.write");
	expect(await soma.agents.list()).toEqual([{ name: "card-a", sessionId: (await soma.job())?.sessionId }]);
	expect(counted(await soma.notices(), onRex)).toBe(0);
	expect((await soma.job())?.sessionId).not.toBe(acpSessionId);
	soma.off();
});

const HANDED = "7e33597b-e33d-4c6d-a700-e21b2f54223e";
const HANDED_JOB = "soma-repo-7e33";

/**
 * The transcript a Claude Code session left in the soma's repo, which the human closed after its `soma defer`: one turn,
 * its reply naming its model. Returns the directory it ran in.
 */
async function leftBy(soma: Pick<Soma, "acp">, session: string) {
	const cwd = await realpath(soma.acp.cwd);
	const directory = join(soma.acp.cwd, "..", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
	await mkdir(directory, { recursive: true });
	const base = { parentUuid: null, sessionId: session, cwd };
	const user = { ...base, type: "user", uuid: "u-1", message: { role: "user", content: "the word is FIG" } };
	const reply = { role: "assistant", id: "m-1", model: "claude-fake-1", content: [{ type: "text", text: "noted" }] };
	const assistant = { ...base, type: "assistant", uuid: "a-1", message: reply };
	await writeFile(join(directory, `${session}.jsonl`), `${JSON.stringify(user)}\n${JSON.stringify(assistant)}\n`);
	return cwd;
}

/** The hand-off's window runs a turn as real claude does: working, then done, its reply written a little later. */
async function windowTurn(soma: Soma, cwd: string, reply: string) {
	const window = soma.blocks.find((block) => block.label === HANDED) as Block;
	const working = stamped("working");
	window.records = [working];
	soma.hangar.emit(soma.hangar.status(window.block, working));
	await sleep(5);
	const done = stamped("done");
	window.records = [done];
	soma.hangar.emit(soma.hangar.status(window.block, done));
	await sleep(30);
	soma.wrote({ acpSessionId: HANDED, cwd }, reply);
}

test("a hand-off ACP refuses to load for Code Mode goes on in a rex window with Code Mode on, typed into once, and ends sent", async () => {
	// Whether each process ACP ran for the session was gone as the window was asked for.
	const goneAtTake: boolean[] = [];
	const soma: Soma = await core({
		fake: { FAKE_ACP_LOAD_FAIL: codeMode("<session>") },
		to: (port) => ({
			...port,
			take: async (...args) => {
				for (const pid of await soma.pids()) goneAtTake.push(!alive(pid));
				return port.take(...args);
			},
		}),
	});
	const cwd = await leftBy(soma, HANDED);

	const id = await soma.handoff(HANDED, cwd, "PT1S", "tell me the word");

	expect(await soma.outcome(id)).toEqual({ status: "completed", result: "sent" });
	const [window, ...more] = soma.windowsOpened();
	expect(more).toEqual([]);
	expect(window?.payload).toMatchObject({
		window_label: HANDED_JOB,
		layout: {
			block: {
				label: HANDED,
				options: {
					cwd,
					initial_input:
						`SOMA_SOCKET='/run/soma.sock' CLAUDE_CODE_EXPERIMENTAL_CODE_MODE='1' SOMA_AGENT='${HANDED_JOB}' ` +
						`PATH='/opt/soma/bin':"$PATH" claude --resume ${HANDED} --model 'claude-fake-1'\n`,
				},
			},
		},
	});
	// The one load ACP tried, refused, had ended with its children before the window was asked for.
	expect(goneAtTake).toEqual([true]);
	const [typed, ...again] = soma.typed();
	expect(again).toEqual([]);
	expect(typed).toContain("tell me the word");
	expect(await soma.notices()).toEqual([]);
	expect(await soma.job(HANDED_JOB)).toMatchObject({ handoff: true, sessionId: HANDED });
	expect(await soma.entry(HANDED_JOB)).toMatchObject({ acpSessionId: HANDED, cwd, handedOver: true, codeMode: true });

	// A rex job from now on: its window's turn is recorded, and the listing is the window's.
	await windowTurn(soma, cwd, "結果：完成\nFIG");
	await soma.until(async () => (await soma.turns()).length === 1, "the window's turn");
	expect(await soma.job(HANDED_JOB)).toMatchObject({ outcome: "完成", status: { state: "done" } });
	expect(await soma.agents.list()).toMatchObject([{ name: HANDED_JOB, sessionId: HANDED, status: { state: "done" } }]);
	expect(await soma.pids()).toHaveLength(1);
	soma.off();
});

test("a Code Mode hand-off resumed in a window stays there across a restart: a reply goes into the window, and ACP wakes nothing", async () => {
	const first = await core({ fake: { FAKE_ACP_LOAD_FAIL: codeMode("<session>") } });
	const cwd = await leftBy(first, HANDED);
	const id = await first.handoff(HANDED, cwd, "PT1S", "tell me the word");
	expect(await first.outcome(id)).toEqual({ status: "completed", result: "sent" });
	await windowTurn(first, cwd, "結果：完成\nFIG");
	await first.until(async () => (await first.turns()).length === 1, "the window's turn");
	const notices = await first.notices();

	const soma = await again(first, { fake: { FAKE_ACP_LOAD_FAIL: codeMode("<session>") } });
	expect(await soma.agents.list()).toMatchObject([{ name: HANDED_JOB, sessionId: HANDED, status: { state: "done" } }]);
	await soma.say(`回覆 ${HANDED_JOB} and the colour`);

	expect(soma.typed()).toEqual(["and the colour"]);
	expect(soma.windowsOpened()).toEqual([]);
	// This soma's ACP side ran no process: nothing loaded the session beside the window's claude.
	expect(await soma.pids()).toEqual([]);
	expect(await soma.notices()).toEqual(notices);
	soma.off();
});

const OTHER = "a1b2c3d4-5e6f-4a7b-8c9d-0e1f2a3b4c5d";

test("only a refusal for Code Mode goes to rex: a hand-off whose load fails otherwise ends unresumed as before, and opens no window", async () => {
	const soma = await core({
		fake: { FAKE_ACP_LOAD_FAIL: codeMode("<session>"), FAKE_ACP_LOAD_AUTH: "soma-repo-a1b2" },
	});
	const cwd = await leftBy(soma, OTHER);
	await leftBy(soma, HANDED);

	const other = await soma.handoff(OTHER, cwd, "PT1S", "tell me the word");
	expect(await soma.outcome(other)).toEqual({ status: "completed", result: "unresumed" });
	expect(await soma.notices()).toEqual([
		`Deferred instruction ${other} for agent soma-repo-a1b2 (Claude Code session ${OTHER} in ${cwd}) was not sent: ` +
			`the agent was gone when it fell due at ${await soma.due(other)}, and soma could not start it again: session/load ` +
			`of ACP session ${OTHER} in ${cwd} failed: -32000 Authentication required. The instruction was: tell me the word`,
	]);
	expect(soma.windowsOpened()).toEqual([]);
	expect(await soma.job("soma-repo-a1b2")).toBeUndefined();

	// The same soma takes a Code Mode one to rex, so what kept the other off it was its reason.
	const handed = await soma.handoff(HANDED, cwd, "PT1S", "tell me the word");
	expect(await soma.outcome(handed)).toEqual({ status: "completed", result: "sent" });
	expect(soma.windowsOpened()).toHaveLength(1);
	expect(await soma.agents.list()).toMatchObject([{ name: HANDED_JOB }]);
	soma.off();
});

test("a Code Mode hand-off whose window rex refuses ends unresumed naming both refusals, and ACP keeps it stopped", async () => {
	const soma = await core({
		fake: { FAKE_ACP_LOAD_FAIL: codeMode("<session>") },
		to: (port) => ({ ...port, take: () => Promise.reject(new TakeRefused("rex refused the window")) }),
	});
	const cwd = await leftBy(soma, HANDED);

	const id = await soma.handoff(HANDED, cwd, "PT1S", "tell me the word");

	expect(await soma.outcome(id)).toEqual({ status: "completed", result: "unresumed" });
	expect(await soma.notices()).toEqual([
		`Deferred instruction ${id} for agent ${HANDED_JOB} (Claude Code session ${HANDED} in ${cwd}) was not sent: ` +
			`the agent was gone when it fell due at ${await soma.due(id)}, and soma could not start it again: session/load ` +
			`of ACP session ${HANDED} in ${cwd} failed: -32603 Internal error: ${codeMode(HANDED)}; it was started in Code ` +
			"Mode, which claude goes on with only in an interactive terminal, and soma could not resume it in a window of " +
			`rex hangar ${HANGAR}: rex refused the window. The instruction was: tell me the word`,
	]);
	expect(await soma.job(HANDED_JOB)).toBeUndefined();
	// Neither listed nor marked: no restart wakes it over ACP, and a resume tries again.
	expect(await soma.agents.list()).toEqual([]);
	const entry = await soma.entry(HANDED_JOB);
	expect(entry).toMatchObject({ codeMode: true, stopped: true });
	expect(entry.handingOver).toBeUndefined();
	expect(entry.handedOver).toBeUndefined();
	expect(await soma.acp.port.dormant()).toEqual([]);
	soma.off();
});

test("a restart that finds a Code Mode session's take cut short with no window tells it stopped, not back on ACP, and lists it nowhere", async () => {
	const { cwd, blocks } = await leftMidHandover(false, { handingOver: true, codeMode: true });

	const soma = await core({ restartOf: cwd, blocks });

	const [told, ...more] = await soma.notices();
	expect(more).toEqual([]);
	expect(told).toBe(
		"agent card-a (card card-a) is stopped: its handover to a window was cut short and no window of it opened, and " +
			"its session was started in Code Mode, which claude goes on with only in an interactive terminal, so it does " +
			"not go on over ACP. A reply does not reach it: it goes on only when soma resumes it in a window, as a deferred " +
			"instruction of it does.",
	);
	// Stopped as a reclaim leaves it: not vanished, and no restart wakes it over ACP.
	expect(await soma.job()).toMatchObject({ status: { state: "idle" }, reclaim: { phase: "stopped" } });
	expect(await soma.agents.dormant()).toEqual([]);
	expect(await soma.agents.list()).toEqual([]);
	expect(await soma.entry()).toMatchObject({ codeMode: true, stopped: true });
	expect(await soma.pids()).toEqual([]);
	expect(soma.windowsOpened()).toEqual([]);

	// Told once: the next soma says nothing more of it.
	const notices = await soma.notices();
	const next = await again(soma);
	expect(await next.notices()).toEqual(notices);
	expect(await next.agents.dormant()).toEqual([]);
	next.off();
});

test("a Code Mode hand-off on rex that defers after a restart is stopped and resumed in a new window, Code Mode still on", async () => {
	const first = await core({ fake: { FAKE_ACP_LOAD_FAIL: codeMode("<session>") } });
	const cwd = await leftBy(first, HANDED);
	expect(await first.outcome(await first.handoff(HANDED, cwd, "PT1S", "tell me the word"))).toEqual({
		status: "completed",
		result: "sent",
	});
	await windowTurn(first, cwd, "結果：完成\nFIG");
	await first.until(async () => (await first.turns()).length === 1, "the window's turn");

	// The session's Code Mode is known after the restart only from what the ACP side wrote.
	const soma = await again(first, { fake: { FAKE_ACP_LOAD_FAIL: codeMode("<session>") } });
	const id = await soma.defer("PT1S", "the next instruction", HANDED_JOB);
	await soma.until(() => soma.hangar.methods().includes("block.close"), "the reclaim");

	expect(await soma.outcome(id)).toEqual({ status: "completed", result: "sent" });
	const [window, ...more] = soma.windowsOpened();
	expect(more).toEqual([]);
	expect(window?.payload).toMatchObject({
		window_label: HANDED_JOB,
		layout: {
			block: {
				label: HANDED,
				options: {
					cwd,
					initial_input:
						`SOMA_SOCKET='/run/soma.sock' CLAUDE_CODE_EXPERIMENTAL_CODE_MODE='1' SOMA_AGENT='${HANDED_JOB}' ` +
						`PATH='/opt/soma/bin':"$PATH" claude --resume ${HANDED} --model 'claude-fake-1'\n`,
				},
			},
		},
	});
	expect(soma.typed()).toEqual([expect.stringContaining("the next instruction")]);
	// Resumed on rex alone: this soma's ACP side ran no process.
	expect(await soma.pids()).toEqual([]);
	soma.off();
});

test("a Code Mode take whose window may still open, and none does, is given back stopped: told as Code Mode, and not dormant", async () => {
	const both = await sides({
		fake: { FAKE_ACP_LOAD_FAIL: codeMode("<session>") },
		to: (port) => ({ ...port, take: () => Promise.reject(new Error("rex's reply was lost")) }),
	});
	const cwd = await leftBy(both, HANDED);
	const settled: Settled[] = [];
	both.agents.onSettled((each) => {
		settled.push(each);
	});
	await both.agents.heard();

	const failure = await both.agents
		.resume({ name: HANDED_JOB, card: HANDED_JOB, sessionId: HANDED, cwd })
		.catch((error: Error) => error);

	expect((failure as Error).message).toContain("rex's reply was lost, and whether its window opened is not known yet");
	for (const deadline = Date.now() + 5_000; settled.length === 0 && Date.now() < deadline; ) await sleep(10);
	expect(settled).toEqual([{ agent: HANDED_JOB, onto: "acp", at: expect.any(Number), startup: false, codeMode: true }]);
	expect(both.said).toContain(
		`${HANDED_JOB} was left mid-handover and no window of it is open: it is stopped on ACP, since its session was ` +
			"started in Code Mode, which ACP cannot go on with",
	);
	expect(await both.agents.dormant()).toEqual([]);
	expect(await both.agents.list()).toEqual([]);
	expect(await both.entry(HANDED_JOB)).toMatchObject({ codeMode: true, stopped: true });
});
