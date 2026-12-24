import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { AcpAgentPort } from "../../../src/adapters/acp/agent-port.ts";
import { type createRexAgentPort, LEFT_SESSION, seqOf } from "../../../src/adapters/rex/agent-port.ts";
import { RexRpcError } from "../../../src/adapters/rex/client.ts";
import { reopener } from "../../../src/core/reopen.ts";
import { type Block, fixture } from "../rex/fake.ts";
import {
	again,
	backOnAcp,
	blockedOn,
	busy,
	closeAll,
	commitsFail,
	context,
	core,
	counted,
	cutTurn,
	dispatched,
	failsWindow,
	hangsAfterWindow,
	onRex,
	prompted,
	reached,
	rejects,
	reports,
	type Soma,
	settles,
	stamped,
	toldOnRexOnce,
	turn,
} from "./core-fixture.ts";
import { AT_IDLE, alive, sleep } from "./fake.ts";

afterEach(closeAll);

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

test("a hand-off job given back offers to reopen its session: one press opens one window, where its next turn is reported", async () => {
	const soma = await core();
	await dispatched(soma);
	await soma.handedOff();
	await soma.say("回覆 card-a ASK");
	await soma.until(async () => (await soma.job())?.status.state === "blocked", "the prompt");
	await soma.say(`選 card-a ${(await blockedOn(soma)).fingerprint}`);
	await soma.until(async () => (await soma.job())?.reclaim?.phase === "stopped", "the hand-off job stopped");
	const pids = await soma.pids();
	expect(pids.filter(alive)).toEqual([]);
	const [offer, ...more] = await soma.offers();
	expect(more).toEqual([]);
	if (offer === undefined) throw new Error("no offer");
	const reopen = reopener({ root: soma.root, context, agents: soma.agents });

	expect(await reopen(offer.turn, { entry: { kind: "chat.web" } })).toEqual({
		opened: true,
		window: "card-a",
		session: "hangar",
	});
	expect(soma.windowsOpened()).toHaveLength(1);
	// No process over ACP started again.
	expect(await soma.pids()).toEqual(pids);
	expect((await soma.job())?.reclaim).toBeUndefined();
	expect(await soma.notices()).toContainEqual(expect.stringContaining("的 session 已在 rex 重新打開：視窗 card-a"));
	expect(await reopen(offer.turn, { entry: { kind: "chat.web" } })).toEqual({
		opened: false,
		refusal: "settled",
	});
	expect(soma.windowsOpened()).toHaveLength(1);

	// The job goes on in its window: its turn there is recorded and told, and it is not stopped, its window being the human's.
	const told = (await soma.turnNotices()).length;
	await turn(soma, "結果：完成\nKIWI again");
	await soma.until(async () => (await soma.turnNotices()).length > told, "the window's turn");
	expect((await soma.turnNotices()).at(-1)).toContain("KIWI again");
	await sleep(100);
	expect((await soma.job())?.reclaim).toBeUndefined();
	expect(soma.hangar.methods()).not.toContain("block.close");
	expect(await soma.offers()).toEqual([offer]);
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

	expect(await soma.outcome(id)).toEqual({ status: "completed", result: { ending: "sent", via: "resumed" } });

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
	expect((await soma.turns()).slice(turns)).toMatchObject([{ outcome: "需要你" }]);
	expect((await soma.notices()).slice(notices)).toEqual([expect.stringContaining("which one do you want")]);
	expect((await soma.job())?.resultUnread).toBeUndefined();
}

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
		expect((await soma.turns()).slice(turns)).toMatchObject([{ outcome: "需要你" }]);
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
	const told = (await soma.turnNotices()).length;
	open();
	await soma.until(async () => (await soma.turns()).length === turns + 1, "the turn that finished");
	await sleep(50);
	const job = await soma.job();
	expect(job?.sessionId).toBe(acpSessionId);
	expect(job?.resultId).toBe(moved?.resultId);
	expect(job?.status.state).toBe("idle");
	expect(job?.seq).toBe(seqOf(AT_IDLE));
	expect(job?.outcome).toBe("未知");
	expect((await soma.turns()).slice(turns)).toMatchObject([{ outcome: "未知" }]);
	expect(await soma.notices()).toEqual([expect.stringContaining(onRex)]);
	// A turn with no reply read tells nothing.
	expect(await soma.turnNotices()).toHaveLength(told);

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
	const told = (await soma.turnNotices()).length;
	open();
	await handling;

	const job = await soma.job();
	expect(job?.sessionId).toBe(acpSessionId);
	expect(job?.resultId).toBe(moved?.resultId);
	expect(job?.status).toEqual(moved?.status);
	expect(job?.seq).toBe(moved?.seq);
	const seq = settles(soma, "09");
	await soma.until(async () => (await soma.job())?.seq === seq, "the window's idle");
	expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "未知" }]);
	expect(await soma.notices()).toEqual([expect.stringContaining(cutTurn)]);
	// A turn with no reply read tells nothing.
	expect(await soma.turnNotices()).toHaveLength(told);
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
