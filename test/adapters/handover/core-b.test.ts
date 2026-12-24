import { copyFile, mkdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Conversation } from "@earendil-works/pi-durable";
import { afterEach, expect, test } from "vitest";
import type { AcpAgentPort } from "../../../src/adapters/acp/agent-port.ts";
import { HANDOVER_GRACE_MS } from "../../../src/adapters/handover/agent-port.ts";
import { RexRpcError, RexTransportError } from "../../../src/adapters/rex/client.ts";
import { handoverBridge } from "../../../src/core/extensions/dispatch/bridge.ts";
import type { AgentHandover, HandoverSettling, Settled } from "../../../src/ports/handover.ts";
import { type Block, HANGAR } from "../rex/fake.ts";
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
	gone,
	hangsAfterWindow,
	noWindow,
	onRex,
	prompted,
	type Soma,
	toldOnRexOnce,
	turn,
} from "./core-fixture.ts";
import { AT_IDLE, alive, fakeClock, sides, sleep } from "./fake.ts";

afterEach(closeAll);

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
	expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "未知" }]);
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
	expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "未知" }]);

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
	expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "未知" }]);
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
	expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "未知" }]);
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
	expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "未知" }]);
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
	expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "未知" }]);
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
	expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "未知" }]);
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
	expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "未知" }]);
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
	expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "未知" }]);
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
	expect(await soma.noticeJobs()).toEqual(["card:card-a"]);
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
		expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "未知" }]);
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
	expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "未知" }]);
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
	expect((await soma.turns()).slice(turns.length)).toMatchObject([{ outcome: "未知" }]);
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
	expect(await soma.noticeJobs()).toEqual(["card:card-a"]);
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
