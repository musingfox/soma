import type { Context } from "@earendil-works/chord/context";
import {
	type Conversation,
	type Cursor,
	defineExtension,
	defineTask,
	defineTool,
	section,
	type TaskId,
	type TaskRecord,
	type TaskRuntime,
	type Tx,
} from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { type AgentPort, NotImplemented, PromptRefused } from "../../../ports/agent.ts";
import type { DeferReply, DeferRequest, HandoffRequest } from "../../../ports/defer.ts";
import type { LiveSession } from "../../../ports/live-session.ts";
import {
	type DeferralTask,
	type Deferred,
	deferAt,
	deferNotice,
	deferralRow,
	deferredPrompt,
	givesSessionBack,
	handoffName,
	handoffRefusal,
	heldSession,
	promptOf,
	type SentVia,
} from "../../domain/defer.ts";
import type { Job, Reclaim } from "../../domain/dispatch.ts";
import { INSPECT_DEFAULT_LIMIT, INSPECT_MAX_LIMIT, inRange, window } from "../../domain/inspect.ts";
import { homeOfCall } from "../../home.ts";
import { noticeEntry } from "../../notice.ts";
import { Dispatches } from "../dispatch/index.ts";
import { reclaimer } from "../dispatch/reclaim.ts";
import { Deferrals } from "./deferrals.ts";

export { Deferrals };

/**
 * How a deferral ended: sent, or why it was not, each but `sent` told to the human in one notice: `cancelled`, the
 * move's. `open`: a hand-off whose session another claude still had open.
 */
export type DeferOutcome = "sent" | "gone" | "unresumed" | "unsure" | "failed" | "cancelled" | "open";

/**
 * The result a deferral's task ends with: its ending, and for `sent` how it went out (`SentVia`). A task that ended
 * sent before the field was added holds a bare `"sent"`.
 */
export type DeferResult = Exclude<DeferOutcome, "sent"> | { readonly ending: "sent"; readonly via: SentVia };

/**
 * What the root's model is told of deferrals. They run in host code and a sent one leaves nothing in its transcript, so
 * on 2026-12-18, asked whether it had resumed a session in the background, the model denied what a deferral had done.
 */
export const DEFERRALS_RULE =
	"agent 或人的 Claude Code session 可以用 soma defer 把一個指令延到指定時間，到時由 soma 的主程式直接送回那個 session（必要時先重新啟動它，或打進人開著的 rex 視窗），不會叫醒你，順利送出時也不會在這段對話留下任何紀錄。" +
	"所以被問到有沒有在背景重啟 session、背景跑過什麼時，先用 deferrals 查延後指令的紀錄再回答。";

const NO_DEFERRALS = "沒有任何延後指令：沒有等待中的，也沒有已結束的。";

const DEFER_TASK = "soma.defer";

type Checkpoint =
	| { phase: "wait"; at: number; tries: number; error?: string }
	// Committed before the agent, gone when this fell due, is started again in `session`, its job held `resuming`.
	// `until` bounds the tries to list the agent before it is started; past it, the agent is waited for unstarted.
	| { phase: "resuming"; tries: number; session: string; until: number }
	// Committed once the start went out, or a window of the agent's name was found: a rerun starts nothing. `until`
	// bounds the wait for the agent to be listed at rest, and `readyMs` past it the wait for a listing that answers.
	// `started` when a start returned, so a notice never tells of one that failed or was never made. `via` is what a sent
	// ending records; a checkpoint written before it existed has none.
	| { phase: "ready"; tries: number; until: number; started: boolean; via?: Exclude<SentVia, "typed"> }
	// Committed before the prompt goes out: a rerun that finds it cannot tell whether the agent got it.
	| { phase: "sending"; tries: number };

type Runtime = TaskRuntime<Deferred, Checkpoint, DeferResult, object>;

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Waits `ms` on the task's timer; throws once the run is over, as when soma shuts down. */
async function pause(runtime: Runtime, ms: number): Promise<void> {
	runtime.signal.throwIfAborted();
	await new Promise<void>((resolve) => {
		const done = () => {
			disarm();
			runtime.signal.removeEventListener("abort", done);
			resolve();
		};
		const disarm = runtime.setTimer(done, ms);
		runtime.signal.addEventListener("abort", done);
	});
	runtime.signal.throwIfAborted();
}

/**
 * Marks deferral `id` of `agent` as no longer being sent. Its job, held `sending` while a prompt may go out, is due again
 * once no deferral of the agent is being sent. True when this moved it to `due`.
 */
async function release(tx: Tx, conversation: Conversation["id"], id: string, agent: string): Promise<boolean> {
	const { items } = await tx.doc(Deferrals, conversation);
	const item = items[id];
	if (item?.sending) {
		const { sending: _sent, ...rest } = item;
		items[id] = rest;
	}
	if (Object.values(items).some((each) => each.agent === agent && each.sending)) return false;
	const doc = await tx.doc(Dispatches, conversation);
	const index = doc.jobs.findIndex((job) => job.agent === agent);
	const current = doc.jobs[index];
	if (current?.reclaim?.phase !== "sending") return false;
	doc.jobs[index] = { ...current, reclaim: { phase: "due" } };
	return true;
}

/**
 * The job other than its own that holds a hand-off's session, as one soma dispatched in it, or none. A hand-off job of
 * the session is its own: accept gives every hand-off of a session the name of the hand-off job it has.
 */
const holderOf = (jobs: readonly Job[], session: string) =>
	jobs.find((job) => job.sessionId === session && job.handoff !== true);

/**
 * The job a hand-off's session becomes, held as `reclaim` says. Recorded only once its agent is there, so a resume that
 * fails leaves no job behind.
 */
const handoffJob = (item: Deferred, session: string, at: number, reclaim: Reclaim): Job => ({
	card: item.agent,
	agent: item.agent,
	sessionId: session,
	...(item.cwd !== undefined && { repo: item.cwd }),
	status: { state: "idle" },
	createdAt: new Date(at).toISOString(),
	decisions: [],
	toldDecisions: 0,
	handoff: true,
	reclaim,
});

/** `job` with `before`, the reclaim it had before a deferral held it `resuming`, absent when it had none. */
function unheld(job: Job, before: Reclaim | undefined): Job {
	const { reclaim: _held, ...rest } = job;
	return before === undefined ? rest : { ...rest, reclaim: before };
}

/**
 * Releases `agent`'s job from a hold `resuming` when no deferral that holds it is live: one whose task ended without
 * settling, as one faulted or rolled back to a release without the phase, never releases it. Such a deferral's item,
 * left pending, goes too. Called as the agent runs `soma defer`, so it is open: the job is left with no reclaim, not
 * the one it had before the hold, which may be `stopped`.
 */
async function unhold(tx: Tx, conversation: Conversation["id"], agent: string): Promise<void> {
	const doc = await tx.doc(Dispatches, conversation);
	const index = doc.jobs.findIndex((job) => job.agent === agent);
	const current = doc.jobs[index];
	if (current?.reclaim?.phase !== "resuming") return;
	const { items } = await tx.doc(Deferrals, conversation);
	for (const [id, item] of Object.entries(items)) {
		if (item.agent !== agent || item.resuming !== true) continue;
		const status = (await tx.task(Number(id) as TaskId))?.state.status;
		if (status !== undefined && status !== "completing" && status !== "terminal") return;
		delete items[id];
	}
	doc.jobs[index] = unheld(current, undefined);
}

/**
 * Takes deferral `id` of `agent` off the pending ones. With none of the agent's left, its job is no longer due to be
 * stopped, so an agent that got its instruction while still open is not stopped when that turn ends, and a failed stop
 * is forgotten; a stopped one stays stopped. With some left, it is due again unless one is being sent: true when this
 * made it due. A job this deferral held `resuming` gets back the reclaim it had before when the agent is `gone` again,
 * so it is `stopped` only if soma had stopped it, and is otherwise taken as one a prompt went to.
 */
async function settle(
	tx: Tx,
	conversation: Conversation["id"],
	id: string,
	agent: string,
	gone = false,
): Promise<boolean> {
	const { items } = await tx.doc(Deferrals, conversation);
	const own = items[id];
	const before = own?.before && { ...own.before };
	delete items[id];
	const doc = await tx.doc(Dispatches, conversation);
	const index = doc.jobs.findIndex((job) => job.agent === agent);
	const held = doc.jobs[index];
	if (own?.resuming === true && held?.reclaim?.phase === "resuming") {
		doc.jobs[index] = gone ? unheld(held, before) : { ...held, reclaim: { phase: "sending" } };
	}
	if (Object.values(items).some((item) => item.agent === agent)) return release(tx, conversation, id, agent);
	const current = doc.jobs[index];
	const phase = current?.reclaim?.phase;
	if (current === undefined || (phase !== "due" && phase !== "sending" && phase !== "failed")) return false;
	const { reclaim: _disarmed, ...rest } = current;
	doc.jobs[index] = rest;
	return false;
}

/**
 * Arms the reclaim of `agent`'s hand-off job when a deferral that ended unsent leaves it at rest with none of the agent's
 * pending (`givesSessionBack`): no turn's end follows to arm it, as the event bridge does for one that ends. True when
 * this armed it.
 */
async function giveBack(tx: Tx, conversation: Conversation["id"], agent: string): Promise<boolean> {
	const { items } = await tx.doc(Deferrals, conversation);
	if (Object.values(items).some((item) => item.agent === agent)) return false;
	const doc = await tx.doc(Dispatches, conversation);
	const index = doc.jobs.findIndex((job) => job.agent === agent);
	const current = doc.jobs[index];
	if (current === undefined || !givesSessionBack(current)) return false;
	doc.jobs[index] = { ...current, reclaim: { phase: "due" } };
	return true;
}

export interface DeferOptions {
	/** How long after a prompt that failed, say to a busy agent, it is tried again. */
	readonly retryMs?: number;
	/** Prompts tried, the first included, before the human is told it was not sent. */
	readonly tries?: number;
	/** How long an agent started again may take to be listed at rest before the human is told it was not sent. */
	readonly readyMs?: number;
	/** Pause between listings while an agent started again is not at rest yet. */
	readonly pollMs?: number;
	/**
	 * Stops `agent` if its job is due and it is listed at rest, as `reclaimer` does; called when a rerun has made a job
	 * due again, which no status event may follow. The host runs it only after its reconcile, so it never takes a stop
	 * the reconcile has under way for one a crash cut short, nor the other way round.
	 */
	readonly reclaim?: (agent: string) => Promise<void>;
	/**
	 * The level check that stops a hand-off job at rest with nothing deferred, as `releaser` does; called once a deferral
	 * ended sent. The host runs it only after its reconcile, as `reclaim`.
	 */
	readonly release?: (agent: string) => Promise<void>;
	/**
	 * The git repo root a hand-off's directory is in, which names its job, or undefined outside any repo; main.ts gives
	 * the file system's. Unset, every directory is taken as outside any repo.
	 */
	readonly repoRoot?: (cwd: string) => Promise<string | undefined>;
	/**
	 * The claude that still has a session open, looked for before a hand-off's session is resumed; main.ts gives the one
	 * that reads claude's pid files. Unset, no session is ever open.
	 */
	readonly liveSession?: LiveSession;
}

/**
 * Deferrals an agent asks for with `soma defer` (ARCHITECTURE.md "Event bridge": host code, not the model). Each is a
 * background task of the root conversation that sleeps until `at` and then prompts the agent through `agents`,
 * submitting nothing to the conversation. The prompt goes out at most once: the task commits `sending` before it, so a
 * crash between the prompt and the terminal commit ends the rerun with a notice instead of a second prompt. An accepted
 * defer arms its job's reclaim, and stops an agent already at rest. The `sending` commit also moves a due job to
 * `sending`, after checking its phase in the same commit, so a reclaim and a prompt never both go ahead: an idle the
 * agent reports between the prompt and its end stops nothing. An agent gone at fire time, stopped by soma or closed by
 * hand, is started again in its session (`resume`, past the hangar cap) under the `resuming` checkpoint, and prompted
 * once it is listed at rest, as a dispatched agent's launch prompt waits for its first idle; one soma was stopping
 * takes the gone path, since the listing cannot tell a stop that never went out, and so does one on an agent side
 * whose `resume` throws NotImplemented. A Claude Code session soma did not dispatch hands itself over the same way: at
 * fire time it becomes a job, resumed in the directory it sent and prompted with the launch rules before the
 * instruction.
 */
export function deferExtension(
	// Without the foreign calls, no hand-off's session is ever found open in a pane soma can type into; without
	// `windowless`, every agent is in a window, and no deferral that ends unsent stops one; without `sleeping`, every
	// agent listed has its process.
	agents: Pick<AgentPort, "list" | "prompt" | "resume" | "stop" | "windowless"> &
		Partial<Pick<AgentPort, "findForeignSession" | "promptForeign" | "sleeping">>,
	options: DeferOptions = {},
) {
	const retryMs = options.retryMs ?? 30_000;
	const tries = options.tries ?? 20;
	const readyMs = options.readyMs ?? 120_000;
	const pollMs = options.pollMs ?? 1_000;
	const repoRoot = options.repoRoot ?? (async () => undefined);
	const liveSession = options.liveSession ?? (async () => undefined);

	const listing = async (agent: string) => (await agents.list()).find((each) => each.name === agent);
	// The reclaims `defer` started after its reply that are still under way.
	const reclaims = new Set<Promise<void>>();
	// Deferrals whose `resuming` checkpoint this process committed: one a rerun finds there was begun by a soma before, and
	// a window listed then may be the one that soma's start made.
	const begun = new Set<string>();

	/**
	 * Whether `agent` runs with no window and is listed at rest, looked at before a deferral of it ends unsent: only then
	 * may that ending arm its stop (`giveBack`). A look that fails is doubt, and the agent keeps running.
	 */
	const restsUnseen = async (agent: string): Promise<boolean> => {
		try {
			if (!((await agents.windowless?.(agent)) ?? false)) return false;
			const state = (await listing(agent))?.status?.state;
			return state === "idle" || state === "done";
		} catch {
			return false;
		}
	};

	/** A deferral whose job's move took it off the pending ones ends so when it wakes, doing nothing and telling nothing. */
	const cancelled = {
		status: "terminal" as const,
		outcome: { status: "completed" as const, result: "cancelled" as const },
	};

	/** What every phase of deferral `id` does to end, to try again later, and to send its prompt, `tried` times tried. */
	function steps(id: string, item: Deferred, tried: number, runtime: Runtime, context: Context) {
		// Set by an ending that armed the job's stop, which goes out once that ending has committed.
		let armed = false;
		const ending = async (tx: Tx, outcome: DeferResult, notice?: string, gone = false, rests = false) => {
			await settle(tx, runtime.conversationId, id, item.agent, gone);
			armed = rests && (await giveBack(tx, runtime.conversationId, item.agent));
			if (notice !== undefined) await tx.appendEntry(runtime.conversationId, noticeEntry("report", "outcome", notice));
			return { status: "terminal" as const, outcome: { status: "completed" as const, result: outcome } };
		};
		// A hand-off's agent this leaves at rest with nothing deferred is stopped, as its turn's end would have stopped it.
		// Not awaited: the task has ended, and a stop that hangs must not hold it. A sent one takes away the deferral that
		// held back the bridge's look at a turn recorded meanwhile, after which no status may come: it is looked at again.
		const end = async (outcome: DeferResult, notice?: string, gone = false) => {
			const sent = typeof outcome === "object";
			const rests = !sent && (await restsUnseen(item.agent));
			const ended = await runtime.commit((tx) => ending(tx, outcome, notice, gone, rests), context);
			if (armed) void options.reclaim?.(item.agent).catch(() => {});
			if (sent) void options.release?.(item.agent).catch(() => {});
			return ended;
		};
		// A hand-off that found its session open elsewhere held nothing for it, so its ending touches no job: one an
		// earlier resume left stays as it was, its reclaim included, which `settle` would disarm.
		// So does one typed into a pane of the human's.
		const left = (outcome: DeferResult, notice?: string) =>
			runtime.commit(async (tx) => {
				const { items } = await tx.doc(Deferrals, runtime.conversationId);
				delete items[id];
				if (notice !== undefined)
					await tx.appendEntry(runtime.conversationId, noticeEntry("report", "outcome", notice));
				return { status: "terminal" as const, outcome: { status: "completed" as const, result: outcome } };
			}, context);
		const retry = (error: unknown) => {
			const message = errorText(error);
			const count = tried + 1;
			if (count >= tries) return end("failed", deferNotice.failed(id, item, count, message));
			const until = runtime.now() + retryMs;
			return runtime.commit(async (tx) => {
				// A prompt refused before it typed holds the job no longer: it may be stopped while this waits.
				await release(tx, runtime.conversationId, id, item.agent);
				return { status: "sleeping", until, checkpoint: { phase: "wait", at: until, tries: count, error: message } };
			}, context);
		};
		// Another deferral of the agent holds its job while it starts the agent again or prompts it.
		const busy = () => new Error(`agent ${item.agent} is being started again for another deferred instruction`);

		/** Prompts the listed agent, at most once, its job held `sending` from the commit before; `via` is how it got there. */
		async function send(via: Exclude<SentVia, "typed">): Promise<void> {
			let sending = false;
			let held = false;
			await runtime.commit(async (tx) => {
				const { items } = await tx.doc(Deferrals, runtime.conversationId);
				const own = items[id];
				if (own === undefined) return cancelled;
				const doc = await tx.doc(Dispatches, runtime.conversationId);
				const index = doc.jobs.findIndex((each) => each.agent === item.agent);
				const current = doc.jobs[index];
				const phase = current?.reclaim?.phase;
				// A reclaim that committed `stopping` since the listing wins, and nothing is sent.
				if (phase === "stopping") return ending(tx, "gone", deferNotice.stopping(id, item));
				// Its own resume checked this already, in the commit that held the job.
				const holder = item.session === undefined || own.resuming ? undefined : holderOf(doc.jobs, item.session);
				if (holder !== undefined) return ending(tx, "unresumed", deferNotice.taken(id, item, holder.card));
				if (phase === "resuming" && !own.resuming) {
					held = true;
					return undefined;
				}
				// A stopped one listed again was reopened by the human: it is the agent, and the bridge sees it from now on.
				if (current !== undefined && (phase === "due" || phase === "stopped" || phase === "resuming")) {
					doc.jobs[index] = { ...current, reclaim: { phase: "sending" } };
				}
				// A hand-off's agent listed with no job yet, as one whose resume threw but is there: it is the job from now on.
				if (current === undefined && item.session !== undefined) {
					doc.jobs.push(handoffJob(item, item.session, runtime.now(), { phase: "sending" }));
				}
				const { resuming: _started, before: _held, ...rest } = own;
				items[id] = { ...rest, sending: true };
				sending = true;
				return { status: "running", checkpoint: { phase: "sending", tries: tried } };
			}, context);
			if (held) return retry(busy());
			if (!sending) return;
			try {
				await agents.prompt(item.agent, promptOf(id, item));
			} catch (error) {
				// Tried again only when the adapter refused before it typed, as rex does for a busy agent: any other
				// failure may come after the text reached the agent, and the prompt goes out at most once.
				if (error instanceof PromptRefused) return retry(error);
				return end("unsure", deferNotice.unsure(id, item, errorText(error)));
			}
			await end({ ending: "sent", via });
		}

		/** Holds the job `resuming` for this deferral, unless another holds it, and moves on to starting the agent. */
		async function resume(): Promise<void> {
			let held = false;
			await runtime.commit(async (tx) => {
				const { items } = await tx.doc(Deferrals, runtime.conversationId);
				const own = items[id];
				if (own === undefined) return cancelled;
				const doc = await tx.doc(Dispatches, runtime.conversationId);
				const index = doc.jobs.findIndex((each) => each.agent === item.agent);
				const current = doc.jobs[index];
				const phase = current?.reclaim?.phase;
				// Accept refused a session a job held then; one may have come to hold it since, as a handover's move does.
				const holder = item.session === undefined ? undefined : holderOf(doc.jobs, item.session);
				if (holder !== undefined) return ending(tx, "unresumed", deferNotice.taken(id, item, holder.card));
				// A hand-off's session has no job until its resume returns (`ready`'s commit records it): the item holds the
				// name meanwhile, which another live hand-off of the session waits on, as on a job held `resuming`.
				if (current === undefined && item.session !== undefined) {
					for (const [other, each] of Object.entries(items)) {
						if (other === id || each.agent !== item.agent || each.resuming !== true) continue;
						const status = (await tx.task(Number(other) as TaskId))?.state.status;
						if (status !== undefined && status !== "completing" && status !== "terminal") {
							held = true;
							return undefined;
						}
					}
					items[id] = { ...own, resuming: true };
					begun.add(id);
					return {
						status: "running",
						checkpoint: { phase: "resuming", tries: tried, session: item.session, until: runtime.now() + readyMs },
					};
				}
				if (current === undefined) return ending(tx, "gone", deferNotice.gone(id, item));
				if (phase === "stopping") return ending(tx, "gone", deferNotice.stopping(id, item));
				if (phase === "resuming" || phase === "sending") {
					held = true;
					return undefined;
				}
				doc.jobs[index] = { ...current, reclaim: { phase: "resuming" } };
				const before = current.reclaim && { ...current.reclaim };
				items[id] = { ...own, resuming: true, ...(before && { before }) };
				const until = runtime.now() + readyMs;
				begun.add(id);
				return {
					status: "running",
					checkpoint: { phase: "resuming", tries: tried, session: current.sessionId, until },
				};
			}, context);
			if (held) await retry(busy());
		}

		/**
		 * Types a hand-off's instruction into `pane`, the foreign agent whose claude is in its session, at most once: the
		 * commit before marks it `sending`, so a rerun that finds that tells the human instead. The pane's claude reads the
		 * sentence as the human's next prompt, so it gets no unattended rules, and nothing is resumed or recorded as a job.
		 */
		async function typeIn(pane: string): Promise<void> {
			let sending = false;
			await runtime.commit(async (tx) => {
				const { items } = await tx.doc(Deferrals, runtime.conversationId);
				const own = items[id];
				if (own === undefined) return cancelled;
				items[id] = { ...own, sending: true };
				sending = true;
				return { status: "running", checkpoint: { phase: "sending", tries: tried } };
			}, context);
			if (!sending) return;
			try {
				if (agents.promptForeign === undefined) throw new PromptRefused("this agent side types into no foreign pane");
				await agents.promptForeign(pane, deferredPrompt(id, item));
			} catch (error) {
				// Nothing was typed, as into a pane at work or closed since the look: looked for again from the start.
				if (error instanceof PromptRefused) return retry(error);
				return left("unsure", deferNotice.unsure(id, item, errorText(error)));
			}
			await left({ ending: "sent", via: "typed" });
		}

		return { end, left, retry, send, resume, typeIn };
	}

	const Deferral = defineTask<Deferred, Checkpoint, DeferResult>({
		name: DEFER_TASK,
		version: 1,
		initial: ({ at }) => ({ phase: "wait", at, tries: 0 }),
		phases: {
			wait: async (task, runtime, context) => {
				const checkpoint = task.state.checkpoint;
				if (runtime.now() < checkpoint.at) return runtime.sleepUntil(checkpoint.at, checkpoint, context);
				const id = String(task.id);
				const { end, left, retry, send, resume, typeIn } = steps(id, task.input, checkpoint.tries, runtime, context);
				const pending = await runtime.snapshot(Deferrals, runtime.conversationId, context);
				if (pending?.items[id] === undefined) return runtime.commit(() => cancelled, context);
				const job = (await runtime.snapshot(Dispatches, runtime.conversationId, context))?.jobs.find(
					(each) => each.agent === task.input.agent,
				);
				// soma was stopping the agent: the listing cannot tell a stop that never went out.
				if (job?.reclaim?.phase === "stopping") return end("gone", deferNotice.stopping(id, task.input));
				let found: Awaited<ReturnType<typeof listing>>;
				try {
					found = await listing(task.input.agent);
				} catch (error) {
					return retry(error);
				}
				// A hand-off's session is resumed only when no claude has it open, which is looked for before anything is held
				// for the resume: never two writers on one transcript. A look that fails is doubt, never "closed".
				const { session } = task.input;
				// Open in a pane of the agent side, it is typed into there instead. Looked for first: that pane's claude has a
				// pid file too, which the look below would take for a session soma cannot reach.
				if (found === undefined && session !== undefined && agents.findForeignSession !== undefined) {
					let pane: string | undefined;
					try {
						pane = await agents.findForeignSession(session);
					} catch (error) {
						return retry(error);
					}
					if (pane !== undefined) return typeIn(pane);
				}
				if (found === undefined && session !== undefined) {
					let open: Awaited<ReturnType<LiveSession>>;
					try {
						open = await liveSession(session);
					} catch (error) {
						return retry(error);
					}
					if (open !== undefined) return left("open", deferNotice.open(id, task.input, open.pid, open.cwd));
				}
				// A dormant agent has no process: its prompt starts one again. A look that fails leaves no evidence either way.
				if (found !== undefined) {
					let asleep: boolean | undefined;
					try {
						asleep = (await agents.sleeping?.(task.input.agent)) ?? false;
					} catch {
						asleep = undefined;
					}
					return send(asleep === undefined ? "unknown" : asleep ? "resumed" : "live");
				}
				// Gone, as soma stopped it or the human closed its window: it is started again in its session first.
				return resume();
			},
			// Listed first, so a rerun never starts an agent again that a start a crash cut short has started already. A
			// listing that fails is no sign the agent is gone: past `until` it is left to `ready`, which starts nothing.
			resuming: async (task, runtime, context) => {
				const { tries: tried, session, until } = task.state.checkpoint;
				const id = String(task.id);
				const { end } = steps(id, task.input, tried, runtime, context);
				const unresumed = (error: unknown) =>
					end("unresumed", deferNotice.unresumed(id, task.input, errorText(error)), true);
				let started = false;
				// Nothing started by this run: a window listed was opened by another hand, unless a soma before began this.
				let via: Exclude<SentVia, "typed"> = begun.delete(id) ? "live" : "unknown";
				let listed: boolean | undefined;
				for (;;) {
					try {
						listed = (await listing(task.input.agent)) !== undefined;
					} catch {
						if (runtime.now() >= until) break;
						await pause(runtime, pollMs);
						continue;
					}
					if (!listed) {
						try {
							const { cwd } = task.input;
							await agents.resume({
								name: task.input.agent,
								card: task.input.card,
								sessionId: session,
								...(cwd !== undefined && { cwd }),
							});
							started = true;
							via = "resumed";
						} catch (error) {
							// A side that cannot start an agent again ends this as it did before it could.
							if (error instanceof NotImplemented)
								return end("gone", deferNotice.gone(id, task.input, errorText(error)), true);
							// A window of the name made since, by the human or by this start before it failed, is the agent; one
							// a listing that fails cannot rule out is looked for by `ready`.
							const after = await listing(task.input.agent).then(
								(found) => found !== undefined,
								() => undefined,
							);
							if (after === false) return unresumed(error);
							via = "resumed";
						}
					}
					break;
				}
				// Timed from the start, so a start a crash cut short long ago still gets the whole wait.
				const ready = {
					status: "running" as const,
					checkpoint: { phase: "ready" as const, tries: tried, until: runtime.now() + readyMs, started, via },
				};
				const item = task.input;
				// A hand-off's session becomes soma's job once its resume returned, or once a rerun finds its agent listed,
				// as after a crash between the two: then this commit, never a second resume, records it. Its `before` is
				// `stopped`, so a deferral that ends without the agent leaves a job no reconcile takes for one that vanished.
				if (item.session === undefined || !(started || listed === true)) return runtime.commit(() => ready, context);
				return runtime.commit(async (tx) => {
					const { items } = await tx.doc(Deferrals, runtime.conversationId);
					const own = items[id];
					if (own === undefined) return cancelled;
					const doc = await tx.doc(Dispatches, runtime.conversationId);
					if (!doc.jobs.some((each) => each.agent === item.agent)) {
						doc.jobs.push(handoffJob(item, session, runtime.now(), { phase: "resuming" }));
						items[id] = { ...own, before: { phase: "stopped" } };
					}
					return ready;
				}, context);
			},
			// The agent's window is up: it is prompted once it is listed idle or done, which is when claude takes a prompt.
			// Only a listing that answers decides, past `until` too: one that fails is no sign of the agent either way. Listings
			// that still fail `readyMs` past `until`, as rex's do while two windows share the name, end this in doubt.
			ready: async (task, runtime, context) => {
				const { tries: tried, until, started, via } = task.state.checkpoint;
				const id = String(task.id);
				const { end, send } = steps(id, task.input, tried, runtime, context);
				for (; ; await pause(runtime, pollMs)) {
					let state: string;
					try {
						const found = await listing(task.input.agent);
						if (found === undefined) return end("gone", deferNotice.closed(id, task.input, started), true);
						state = found.status?.state ?? "without a status";
					} catch (error) {
						if (runtime.now() < until + readyMs) continue;
						return end("failed", deferNotice.unlisted(id, task.input, (2 * readyMs) / 1000, errorText(error)));
					}
					if (state === "idle" || state === "done") return send(via ?? (started ? "resumed" : "unknown"));
					if (runtime.now() >= until)
						return end("failed", deferNotice.unready(id, task.input, readyMs / 1000, state, started));
				}
			},
			// Reached only by a rerun: the run that committed `sending` went on to prompt without ending.
			sending: async (task, runtime, context) => {
				const id = String(task.id);
				let due = false;
				const rests = await restsUnseen(task.input.agent);
				await runtime.commit(async (tx) => {
					due = await settle(tx, runtime.conversationId, id, task.input.agent);
					due ||= rests && (await giveBack(tx, runtime.conversationId, task.input.agent));
					await tx.appendEntry(
						runtime.conversationId,
						noticeEntry("report", "outcome", deferNotice.unsure(id, task.input)),
					);
					return { status: "terminal", outcome: { status: "completed", result: "unsure" } };
				}, context);
				// The process that typed the prompt, if it did, is dead: an agent the listing shows at rest now is not one
				// just pasted to. Not awaited: the task has ended, and a stop that hangs must not hold it.
				if (due) void options.reclaim?.(task.input.agent).catch(() => {});
			},
		},
		abort: async (task, runtime, context) => {
			const rests = await restsUnseen(task.input.agent);
			let armed = false;
			await runtime.commit(async (tx) => {
				await settle(tx, runtime.conversationId, String(task.id), task.input.agent);
				armed = rests && (await giveBack(tx, runtime.conversationId, task.input.agent));
				return { status: "terminal", outcome: { status: "aborted" } };
			}, context);
			if (armed) void options.reclaim?.(task.input.agent).catch(() => {});
		},
	});

	/**
	 * Accepts `request` when its agent names a job of the conversation's dispatch list, and creates its task in the same
	 * commit, with the job due to be stopped; refuses it with a reason the agent can read otherwise. An agent the listing
	 * shows idle or done already is stopped right after the reply, as one at work is when its turn ends: the reply waits
	 * for no stop, which on ACP may take longer than the `soma defer` client waits (`reclaiming` waits for it). One that
	 * runs `soma defer` itself is at work, so it is not stopped under its own command. A job held `resuming` by a deferral
	 * no longer live is released first, so the new one is not held back by it for good.
	 */
	async function defer(conversation: Conversation, request: DeferRequest, context: Context): Promise<DeferReply> {
		if ("session" in request) return handoff(conversation, request, context);
		const setAt = Date.now();
		let at: number;
		try {
			at = deferAt(request.at, setAt);
		} catch (error) {
			return { accepted: false, reason: (error as Error).message };
		}
		const instruction = request.instruction.trim();
		if (instruction === "") return { accepted: false, reason: "the instruction is empty" };
		// Agents rex lists now, none when the listing fails: the defer goes ahead either way.
		const shown = await agents.list().then(
			(listed) => new Set(listed.map((each) => each.name)),
			() => new Set<string>(),
		);
		let rearmed = false;
		const { reply, agent } = await conversation.commit(async (tx) => {
			const doc = await tx.doc(Dispatches, conversation.id);
			const index = doc.jobs.findIndex((each) => each.card === request.agent);
			const job = doc.jobs[index];
			if (job === undefined) {
				const reply: DeferReply = {
					accepted: false,
					reason: `soma dispatched no agent for card "${request.agent}" (SOMA_AGENT); it defers instructions only for agents it dispatched`,
				};
				return { reply, agent: undefined };
			}
			await unhold(tx, conversation.id, job.agent);
			const item: Deferred = { agent: job.agent, card: job.card, instruction, at, setAt };
			const id = await tx.createTask(Deferral, item, { ownership: { kind: "conversation" }, background: true });
			(await tx.doc(Deferrals, conversation.id)).items[String(id)] = item;
			// A failed stop is tried once more for a new deferral, and a stopped agent that defers is open again, its window
			// reopened since, when rex lists it; one rex does not, as a forged SOMA_AGENT or a child that outlived the
			// window, stays stopped, so no reconcile takes it for a vanished agent. One under way is left as it is. A stop
			// that commits after that listing is caught by the listing after this commit.
			const current = doc.jobs[index] ?? job;
			const phase = current.reclaim?.phase;
			if (phase === undefined || phase === "failed" || (phase === "stopped" && shown.has(job.agent))) {
				doc.jobs[index] = { ...current, reclaim: { phase: "due" } };
				rearmed = phase === "stopped";
			}
			const reply: DeferReply = { accepted: true, id: String(id), at: new Date(at).toISOString() };
			return { reply, agent: job.agent };
		}, context);
		// A stop may have committed between the first listing and the commit above, and left a stopped job armed with no
		// window open. Only a listing that answers and lacks the agent says so; a failed one is doubt, not absence.
		if (agent !== undefined && rearmed) {
			const gone = await agents.list().then(
				(listed) => !listed.some((each) => each.name === agent),
				() => false,
			);
			if (gone) await restop(conversation, request.agent, context);
		}
		// The defer is committed whatever the reclaim meets: a job left due is stopped at its next idle or done, or by the
		// next restart's reconcile. Not awaited: the reply says only that, and a stop may take longer than the client waits.
		if (agent !== undefined) {
			const reclaim = reclaimer(conversation, agents, context)(agent).catch(() => {});
			reclaims.add(reclaim);
			void reclaim.finally(() => reclaims.delete(reclaim));
		}
		return reply;
	}

	/**
	 * Accepts a hand-off from a Claude Code session soma did not dispatch: one commit creates the deferral and its item,
	 * named for the job the session becomes when it falls due (`handoffName`), and nothing else happens until then: no
	 * job, no listing, no reclaim, no stop. A session that already has a hand-off job, or a waiting hand-off, gets that
	 * name again; any other name a job or a waiting deferral holds is another session's. A session any other job holds,
	 * as one soma dispatched that the human resumed by hand, is refused: never two writers on one transcript. A request
	 * the drop directory read again, as after a crash or a reply it could not write, carries the `request` of a waiting
	 * deferral and gets that one's reply with nothing created. One read late, as while soma was down, counts from its own
	 * `setAt` and is refused once that time has passed, since its session expected it then.
	 */
	async function handoff(conversation: Conversation, request: HandoffRequest, context: Context): Promise<DeferReply> {
		const setAt = request.setAt ?? Date.now();
		let at: number;
		try {
			at = deferAt(request.at, setAt);
		} catch (error) {
			return { accepted: false, reason: (error as Error).message };
		}
		const instruction = request.instruction.trim();
		if (instruction === "") return { accepted: false, reason: "the instruction is empty" };
		const { session, cwd } = request;
		const refusal = handoffRefusal(session, cwd);
		if (refusal !== undefined) return { accepted: false, reason: refusal };
		// A directory that cannot be read is named as one outside any repo: the name only has to be the job's own.
		const root = (await repoRoot(cwd).catch(() => undefined)) ?? cwd;
		return conversation.commit(async (tx): Promise<DeferReply> => {
			const deferrals = await tx.doc(Deferrals, conversation.id);
			if (request.request !== undefined) {
				const made = Object.entries(deferrals.items).find(([, each]) => each.request === request.request);
				if (made !== undefined) return { accepted: true, id: made[0], at: new Date(made[1].at).toISOString() };
			}
			if (request.setAt !== undefined && at <= Date.now()) {
				return {
					accepted: false,
					reason: `its time, ${new Date(at).toISOString()}, had passed when soma read the request`,
				};
			}
			const { jobs } = await tx.doc(Dispatches, conversation.id);
			const holder = holderOf(jobs, session);
			if (holder !== undefined) return { accepted: false, reason: heldSession(session, holder.card) };
			const waiting = Object.values(deferrals.items);
			const agent =
				jobs.find((each) => each.handoff === true && each.sessionId === session)?.agent ??
				waiting.find((each) => each.session === session)?.agent ??
				handoffName(
					root,
					session,
					(name) =>
						jobs.some((each) => each.agent === name || each.card === name) ||
						waiting.some((each) => each.agent === name),
				);
			const item: Deferred = {
				agent,
				card: agent,
				instruction,
				at,
				setAt,
				session,
				cwd,
				...(request.request === undefined ? {} : { request: request.request }),
			};
			const id = await tx.createTask(Deferral, item, { ownership: { kind: "conversation" }, background: true });
			deferrals.items[String(id)] = item;
			return { accepted: true, id: String(id), at: new Date(at).toISOString() };
		}, context);
	}

	/** Moves the job of `card` from `due` back to `stopped`; a job in any other phase by now is left to whoever changed it. */
	async function restop(conversation: Conversation, card: string, context: Context): Promise<void> {
		await conversation
			.commit(async (tx) => {
				const doc = await tx.doc(Dispatches, conversation.id);
				const index = doc.jobs.findIndex((each) => each.card === card);
				const job = doc.jobs[index];
				if (job?.reclaim?.phase === "due") doc.jobs[index] = { ...job, reclaim: { phase: "stopped" } };
			}, context)
			.catch(() => {});
	}

	/** Waits for every reclaim `defer` started after its reply, those they overlap included. */
	async function reclaiming(): Promise<void> {
		while (reclaims.size > 0) await Promise.all(reclaims);
	}

	/**
	 * Lists the deferrals of the caller's home conversation, pending and ended, from their tasks: a finished one has left
	 * the pending items, and its task's result is what is known of it. It reads, in a commit that writes nothing, since
	 * only `Tx` scans tasks; it has no id or action to create, change or cancel one.
	 */
	const deferrals = defineTool({
		name: "deferrals",
		description:
			"唯讀列出延後指令（agent 或 Claude Code session 用 soma defer 交給 soma 的指令），等待中與已結束的都列，到期時間最新的在前。" +
			"延後指令由 soma 的主程式在到期時送出，不經過你，所以這段對話裡看不到它們。" +
			"每筆有 id、agent（收指令的 agent 名稱）、at（到期時間）、instruction、state（pending 還沒結束，phase 是進行到哪一步：wait 等到期、resuming 正在重新啟動 session、ready 等它可以接指令、sending 正在送；ended 已結束）與 ending：" +
			"sent 已送出；open 該 session 還開在 soma 沒啟動的 claude 裡，所以沒送；unresumed 無法重新啟動；gone agent 已經不在；unsure 可能沒送到；failed 重試用盡；cancelled 是它的工作用 show_job 移到 rex 視窗時被取消；aborted 或 faulted 是任務本身被中止或出錯，error 是原因。" +
			"sent 的 via 說的是到期時那個 session 有沒有 claude 在跑：typed 是在人自己的 rex 視窗裡跑，soma 把指令打進去；live 是在 soma 管的視窗或程序裡跑，soma 直接送出、沒有啟動任何東西；resumed 是 soma 為了送這個指令啟動或喚醒了一個 claude；unknown 是 soma 沒有證據，例如較早沒記錄的，或當機重來時找到之前啟動留下的視窗。" +
			"從別的 Claude Code session 交接來的另有 session（Claude Code session id）與 cwd。這個工具不能新增、修改或取消延後指令。",
		parameters: obj({
			since: opt(str({ description: "ISO 8601 時間，只列到期時間在這一刻或之後的；不填就不設下限" })),
			until: opt(str({ description: "ISO 8601 時間，只列到期時間在這一刻或之前的；不填就不設上限" })),
			limit: opt(
				int({ minimum: 1, maximum: INSPECT_MAX_LIMIT, description: `最多回傳幾筆，預設 ${INSPECT_DEFAULT_LIMIT}` }),
			),
		}),
		replay: "safe",
		execute: async (args, api, context) => {
			const text = (value: string) => ({ output: [{ type: "text" as const, text: value }] });
			const range: { since?: number; until?: number } = {};
			for (const bound of ["since", "until"] as const) {
				const value = args[bound];
				if (value === undefined) continue;
				const at = Date.parse(value);
				if (Number.isNaN(at)) return text(JSON.stringify({ error: `${bound} is not an ISO 8601 time: ${value}` }));
				range[bound] = at;
			}
			const home = await homeOfCall(api, context);
			const tasks = await api.commit(async (tx) => {
				const found: TaskRecord<unknown, unknown, unknown>[] = [];
				let cursor: Cursor | undefined;
				do {
					const page = await tx.scanTasks({ conversationId: home, kind: DEFER_TASK }, 100, cursor);
					found.push(...page.items);
					cursor = page.next;
				} while (cursor !== undefined);
				return found;
			}, context);
			if (tasks.length === 0) return text(NO_DEFERRALS);
			const rows = tasks
				.map((task) => deferralRow(task as unknown as DeferralTask))
				.filter((row) => inRange(Date.parse(row.at), range))
				.sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || Number(b.id) - Number(a.id));
			return text(JSON.stringify(window(rows, args.limit ?? INSPECT_DEFAULT_LIMIT)));
		},
	});

	return {
		extension: defineExtension({
			name: "soma.defer",
			tasks: [Deferral],
			tools: [deferrals],
			sections: [section("deferrals", () => DEFERRALS_RULE)],
		}),
		defer,
		reclaiming,
	};
}
