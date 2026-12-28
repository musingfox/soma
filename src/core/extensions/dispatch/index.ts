import { randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import {
	type Conversation,
	type DocumentWatch,
	defineDoc,
	defineExtension,
	defineTask,
	defineTool,
	LiveDoc,
	type LiveState,
	type SubmissionRecord,
	section,
	type TaskRuntime,
	type ToolExecutionApi,
	type Tx,
} from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { type AgentPort, type Answer, PromptRefused } from "../../../ports/agent.ts";
import type { AgentHandover, HandoverOutcome, HandoverRefusal } from "../../../ports/handover.ts";
import type { Choices, HumanAnswerOutcome } from "../../../ports/human.ts";
import { deferCancelled } from "../../domain/defer.ts";
import { type Decision, type Job, jobQuestions, leftUndecided, type Wake } from "../../domain/dispatch.ts";
import { composeLaunchPrompt, composeTicketPrompt } from "../../domain/launch-prompt.ts";
import { cutInWindow, cutSentence, HANDOVER_CUT, turning } from "../../domain/reconcile.ts";
import { clip, screenBlock } from "../../domain/report.ts";
import { homeOf, homeOfCall } from "../../home.ts";
import { aboutJob, cardJob, FORWARDED, failureContent, failureReason, noticeEntry } from "../../notice.ts";
import { Questions } from "../ask/index.ts";
import { Deferrals } from "../defer/deferrals.ts";
import { Stops } from "../stop/index.ts";

/** Entry kind of a turn the bridge recorded as finished; it carries no model message. */
export const JOB_DONE = "soma.dispatch.done";

/** Changes stored as deltas before the next one is stored as a whole base, which drops the deltas before it. */
const DISPATCH_CHECKPOINT_DELTAS = 64;

/** Every job dispatched from this conversation and the ones it is home of; one per card. */
export const Dispatches = defineDoc<{ jobs: Job[] }>({
	kind: "soma.dispatch.jobs",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ jobs: [] }),
	checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= DISPATCH_CHECKPOINT_DELTAS,
});

const text = (value: unknown) => ({ output: [{ type: "text" as const, text: JSON.stringify(value) }] });

// How many of a pane's last lines the screen tool returns when not told, and at most.
export const SCREEN_LINES = 60;
export const SCREEN_LINES_MAX = 400;

/** The last `lines` lines of a pane's text, past the blank ones below what it shows; `more` when some were left out. */
export function tailOf(screen: string, lines: number): { text: string; more?: true } {
	const all = screen.split("\n");
	while (all.length > 0 && all.at(-1)?.trim() === "") all.pop();
	const tail = all.slice(-lines);
	return { text: tail.join("\n"), ...(all.length > tail.length ? { more: true as const } : {}) };
}

/**
 * A job of the name exists for another request, or for a card where this asks for a ticket, or the other way round. A
 * ticket can take another job name; a card cannot, its job being named after its file.
 */
export class JobNameTaken extends Error {
	constructor(card: string, { taken, asked }: { taken: "card" | "ticket"; asked: "card" | "ticket" }) {
		const head = `Not dispatched: the job name ${card} is taken by `;
		super(
			asked === "card"
				? `${head}a ticket job, so the card was not started. Dispatch a card only under its own file name; if the ` +
						"card has the ticket job's name, tell the human."
				: `${head}${taken === "ticket" ? "another ticket" : "a card's job"}, so this ticket was not started. ` +
						"Call dispatch again with the same ticket and a new job name, such as ticket-<topic>.",
		);
	}
}

/**
 * Where `startJobIn` reads and records, for a tool call or for host code with no turn. `sessionId` is the id to start
 * the agent with, stored before it is returned, so a rerun after a crash gets the same one; `recorded` runs in the
 * commit that records the job.
 */
export interface JobLedger {
	readonly conversationId: Conversation["id"];
	commit<T>(change: (tx: Tx) => Promise<T>): Promise<T>;
	sessionId(): Promise<string>;
	recorded?(tx: Tx): Promise<void>;
}

/** A card's job as `startJobIn` left it: `existing` it was recorded before, `started` soma started its agent now. */
export type JobStart = { readonly job: Job; readonly existing: boolean; readonly started: boolean };

// The card's dispatch under way in this process, which the next one of the card waits for: a second one at once would
// find neither a job nor an agent listed yet, and start the agent twice.
const starting = new Map<string, Promise<unknown>>();

/**
 * Starts the card's agent unless the dispatch list or the agents listed already have it. Shared by every tool that
 * dispatches and by host dispatch: a rerun after a crash checks both before it starts anything, and starts the agent
 * with the session id the ledger stored. With a `ticket`, the agent's brief is the human's request for a card it is to
 * write, and no card is read. A recorded job of the name with another request throws `JobNameTaken`: the same call
 * rerun has the same request, so it still gets its own job back. Dispatches of one card run one at a time.
 */
export async function startJobIn(
	agents: AgentPort,
	readCard: (repo: string, card: string) => Promise<string>,
	ledger: JobLedger,
	request: { card: string; repo: string; ticket?: string },
): Promise<JobStart> {
	const before = starting.get(request.card) ?? Promise.resolve();
	const run = before.then(() => startOne(agents, readCard, ledger, request));
	const settled = run.catch(() => {});
	starting.set(request.card, settled);
	void settled.then(() => {
		if (starting.get(request.card) === settled) starting.delete(request.card);
	});
	return run;
}

async function startOne(
	agents: AgentPort,
	readCard: (repo: string, card: string) => Promise<string>,
	ledger: JobLedger,
	{ card, repo, ticket }: { card: string; repo: string; ticket?: string },
): Promise<JobStart> {
	const recorded = await ledger.commit(async (tx) => {
		const found = (await tx.doc(Dispatches, ledger.conversationId)).jobs.find((job) => job.card === card);
		// Copied out as JSON: a doc is a live proxy only valid inside its commit.
		return found && (JSON.parse(JSON.stringify(found)) as Job);
	});
	if (recorded) {
		if (recorded.ticket !== ticket) {
			const kind = (each?: string) => (each === undefined ? "card" : "ticket");
			throw new JobNameTaken(card, { taken: kind(recorded.ticket), asked: kind(ticket) });
		}
		return { job: recorded, existing: true, started: false };
	}

	// Read before anything starts, so a card that does not exist starts nothing.
	const launch = ticket === undefined ? composeLaunchPrompt(await readCard(repo, card)) : composeTicketPrompt(ticket);
	const sessionId = await ledger.sessionId();
	const listed = (await agents.list()).find((agent) => agent.name === card);
	if (listed === undefined) await agents.start({ name: card, card, cwd: repo, sessionId });
	const job: Job = {
		card,
		agent: card,
		sessionId: listed?.sessionId ?? sessionId,
		status: listed?.status ?? { state: "idle" },
		repo,
		createdAt: new Date().toISOString(),
		launch,
		...(ticket === undefined ? {} : { ticket }),
		decisions: [],
		toldDecisions: 0,
	};
	await ledger.commit(async (tx) => {
		(await tx.doc(Dispatches, ledger.conversationId)).jobs.push(job);
		await ledger.recorded?.(tx);
	});
	return { job, existing: false, started: listed === undefined };
}

/** `startJobIn` under a tool call, which memoizes the session id under the call and records the job on its home. */
export async function startJob(
	agents: AgentPort,
	readCard: (repo: string, card: string) => Promise<string>,
	api: ToolExecutionApi,
	request: { card: string; repo: string; ticket?: string },
	context: Context,
): Promise<Job> {
	const ledger: JobLedger = {
		conversationId: await homeOfCall(api, context),
		commit: (change) => api.commit(change, context),
		sessionId: () => api.memo("sessionId", randomUUID(), context),
	};
	return (await startJobIn(agents, readCard, ledger, request)).job;
}

const decide = (job: Job, decision: Omit<Decision, "at" | "kind">): Decision => ({
	at: new Date().toISOString(),
	kind: job.status.state === "blocked" ? job.status.kind : "permission",
	...decision,
});

/** The options a question about the job's prompt offers as buttons. */
function promptChoices({ card, status }: Job): Choices | undefined {
	// Only a prompt the agent side could read into options can be answered by choosing one.
	return status.state === "blocked" && status.fingerprint !== undefined && (status.options?.length ?? 0) > 0
		? { card, fingerprint: status.fingerprint, options: status.options ?? [] }
		: undefined;
}

/** The reason of the decision soma records for a prompt the model's round left undecided. */
export const LEFT_UNDECIDED = "模型這一輪沒有用 respond 代答，也沒有用 escalate 轉給人，soma 轉給人";

/**
 * In the commit that sees the wake's round over: a prompt the round left undecided goes to the human as the question
 * `escalate` writes, stating the prompt as the bridge read it, since the model's own words may be no question at all.
 * Read with the job, so a prompt answered or moved past since is left alone; the decision recorded with the notice makes
 * any later look at the same prompt find it decided. `failure` is why the round failed, which no HumanPort pushes for a
 * wake: the question says it, so the human gets one message, and a round that leaves no question is told as one failed.
 */
async function escalateUndecided(
	tx: Tx,
	conversationId: Conversation["id"],
	{ requestId, wake }: Undecided,
	failure?: string,
): Promise<void> {
	const doc = await tx.doc(Dispatches, conversationId);
	const index = doc.jobs.findIndex((each) => each.agent === wake.agent);
	const current = doc.jobs[index];
	if (!leftUndecided(current, wake)) {
		if (failure !== undefined)
			await tx.appendEntry(conversationId, noticeEntry("report", "outcome", failureContent(requestId, failure)));
		return;
	}
	doc.jobs[index] = {
		...current,
		decisions: [...current.decisions, decide(current, { action: "escalated", reason: LEFT_UNDECIDED })],
	};
	const screen = current.status.msg ? `\n${screenBlock(clip(current.status.msg))}` : "";
	const model = failure === undefined ? "soma 的模型沒有決定" : `soma 的模型這一輪失敗（${failure}），沒有決定`;
	const content = `agent ${current.agent}（卡片 ${current.card}）卡在提示上，kind=${current.status.kind}，${model}，要你決定。${screen}`;
	await tx.appendEntry(
		conversationId,
		aboutJob(noticeEntry("question", "action", content, promptChoices(current)), cardJob(current.card)),
	);
}

/** Why the wake's round failed, or undefined when it answered or the human stopped it (`HumanPort.stop`). */
async function failureOf(tx: Tx, conversationId: Conversation["id"], record: SubmissionRecord) {
	if (record.status !== "unanswered") return undefined;
	if (record.reason === "aborted") {
		const { stops } = await tx.doc(Stops, conversationId);
		if (stops.some((stop) => stop.inputs.includes(record.id))) return undefined;
	}
	return failureReason(record.reason, record.detail);
}

type Undecided = { requestId: string; wake: Wake };
type UndecidedRuntime = TaskRuntime<Undecided, { phase: "wait" }, null, object>;

/** Resolves at the next change of the run the conversation is in, or once the task's invocation is aborted. */
function nextRound(runtime: UndecidedRuntime, watch: DocumentWatch<LiveState> | undefined) {
	let round = watch?.value.run?.inputs.join();
	let resolve = () => {};
	watch?.start(async (call) => {
		if (call.kind !== "value") return;
		const next = call.value.run?.inputs.join();
		if (next === round) return;
		round = next;
		resolve();
	});
	runtime.signal.addEventListener("abort", () => resolve());
	return () =>
		new Promise<void>((settle) => {
			resolve = settle;
			if (runtime.signal.aborted) settle();
		});
}

/**
 * Created by the event bridge with each wake, in the commit of its seq, so a resent event or a restart makes none twice.
 * It waits for the wake's input to be answered: a run's inputs settle in the commit that ends it, by which time every call
 * the model made in that round has committed its decision. A round that failed or was stopped is looked at too, and a
 * failed one's failure is told here, in the same commit, since the HumanPort does not push it. Background, so no idle
 * wait and no stop of the conversation waits for it.
 */
export const UndecidedPrompt = defineTask<Undecided, { phase: "wait" }, null>({
	name: "soma.dispatch.undecided",
	version: 1,
	initial: () => ({ phase: "wait" }),
	phases: {
		wait: async (task, runtime, context) => {
			const { requestId } = task.input;
			// Watched before the first look, so a round that ends between the look and the wait is not missed.
			const watch = await runtime.watchDoc(LiveDoc, runtime.conversationId, context);
			const changed = nextRound(runtime, watch);
			try {
				for (;;) {
					runtime.signal.throwIfAborted();
					const next = changed();
					let over = false;
					await runtime.commit(async (tx) => {
						const record = await tx.submissionByRequest(runtime.conversationId, requestId);
						if (record !== undefined && record.status !== "done" && record.status !== "unanswered") return undefined;
						over = true;
						if (record !== undefined) {
							const failure = await failureOf(tx, runtime.conversationId, record);
							await escalateUndecided(tx, runtime.conversationId, task.input, failure);
						}
						return { status: "terminal", outcome: { status: "completed", result: null } };
					}, context);
					if (over) return;
					await next;
				}
			} finally {
				await watch?.stop();
			}
		},
	},
	abort: async (_task, runtime, context) => {
		await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
	},
});

/**
 * Sends `answer` to the card's blocked agent and, once sent, records the decision with `reason`. Shared by the respond
 * tool and the human choosing an option themselves, which goes through no model round. `endTurn`: the agent's turn ends
 * at the answer (`AnswerOptions`), as for the no of a reply whose text is the agent's next input. `recorded` runs in
 * the commit of the decision, given its position among the job's decisions.
 */
export async function answerJob(
	agents: Pick<AgentPort, "respond">,
	commit: <T>(change: (tx: Tx) => Promise<T>) => Promise<T>,
	conversationId: Conversation["id"],
	{
		card,
		answer,
		reason,
		endTurn = false,
		recorded,
	}: {
		card: string;
		answer: Answer;
		reason: string;
		endTurn?: boolean;
		recorded?: (tx: Tx, decision: number) => Promise<void>;
	},
): Promise<HumanAnswerOutcome> {
	// Copied out as JSON: a doc is a live proxy only valid inside its commit.
	const job = await commit(async (tx) => {
		const found = (await tx.doc(Dispatches, conversationId)).jobs.find((each) => each.card === card);
		return found && (JSON.parse(JSON.stringify(found)) as Job);
	});
	if (job === undefined) return { sent: false, refusal: "no_job" };
	const outcome = endTurn
		? await agents.respond(job.agent, answer, { endTurn })
		: await agents.respond(job.agent, answer);
	if (outcome.sent) {
		const decision = decide(job, { action: "answered", ...answer, reason });
		await commit(async (tx) => {
			const doc = await tx.doc(Dispatches, conversationId);
			const index = doc.jobs.findIndex((each) => each.card === card);
			const current = doc.jobs[index];
			if (current === undefined) return;
			doc.jobs[index] = { ...current, decisions: [...current.decisions, decision] };
			await recorded?.(tx, current.decisions.length);
		});
	}
	return outcome;
}

/**
 * In the commit of the move, so the human is told once. The session id is what the window runs and a later resume names;
 * the brief, had it not gone, would be sent again at the window's first idle, and its transcript says it did. `lastRecord`
 * is what that transcript ends on, whatever a cut turn left there, so the window's first idle records no turn, and with
 * none read a `complete` before the window's next `working` takes what it reads as the same (`resultUnread`); a block
 * handed over before the move is forgotten, so the same prompt in the window is handed over; and a status from before is
 * no longer true of a job that was in a turn: the window's own reaches the bridge once this is committed. `show_job`
 * refuses a job a deferral holds, so a deferral due now was armed as the job moved, by the turn being cut: its reclaim
 * would close the window the human is being told to watch, so it is cancelled here, its task ending when it next wakes,
 * and the notice says what it was.
 */
export async function commitMove(
	tx: Tx,
	conversationId: Conversation["id"],
	{ agent, card }: Pick<Job, "agent" | "card">,
	{
		window,
		session,
		sessionId,
		lastRecord,
	}: { window: string; session: string; sessionId: string; lastRecord?: string },
	after: string,
): Promise<void> {
	const doc = await tx.doc(Dispatches, conversationId);
	const index = doc.jobs.findIndex((each) => each.agent === agent);
	const current = doc.jobs[index];
	let cancelled = "";
	if (current !== undefined) {
		const { launch: _sent, handedOver: _forgotten, reclaim, ...rest } = current;
		const armed = reclaim?.phase === "due" || reclaim?.phase === "sending";
		if (armed) {
			const { items } = await tx.doc(Deferrals, conversationId);
			for (const [id, item] of Object.entries(items)) {
				if (item.agent !== agent) continue;
				cancelled += deferCancelled(item);
				delete items[id];
			}
		}
		doc.jobs[index] = {
			...rest,
			...(armed || reclaim === undefined ? {} : { reclaim }),
			sessionId,
			...(turning(current.status) ? { status: { state: "idle" as const } } : {}),
			...(lastRecord === undefined ? { resultUnread: true as const } : { resultId: lastRecord }),
		};
	}
	await tx.appendEntry(
		conversationId,
		aboutJob(
			noticeEntry(
				"report",
				"outcome",
				`agent ${agent} (card ${card}) moved to rex: its window is ${window} in session ${session}, ` +
					`where you can watch it and type into it. It goes on in the same conversation.${after}${cancelled}`,
			),
			cardJob(card),
		),
	);
}

/** The turn a handover cut on a job that did not land is over, with no outcome: told by a notice the caller appends with it. */
export async function commitCut(
	tx: Tx,
	conversationId: Conversation["id"],
	{ agent, card }: Pick<Job, "agent" | "card">,
): Promise<void> {
	const doc = await tx.doc(Dispatches, conversationId);
	const index = doc.jobs.findIndex((each) => each.agent === agent);
	const current = doc.jobs[index];
	if (current === undefined) return;
	const { handedOver: _forgotten, ...rest } = current;
	doc.jobs[index] = { ...rest, status: HANDOVER_CUT, outcome: "未知" };
	await tx.appendEntry(conversationId, {
		kind: JOB_DONE,
		data: { agent, card, state: "done", outcome: "未知" },
	});
}

/**
 * A handover that did not land and cut a turn or gave the job back, in one commit: a soma killed before the tool's result
 * still told the human, and the next tells it no more. `show_job` commits it, or the handover bridge when that failed.
 */
export async function commitRefusal(
	tx: Tx,
	conversationId: Conversation["id"],
	job: Pick<Job, "agent" | "card">,
	outcome: Extract<HandoverOutcome, { handedOver: false }>,
): Promise<void> {
	if (outcome.cut !== undefined) await commitCut(tx, conversationId, job);
	const cut = outcome.cut === undefined ? "" : `${cutSentence(outcome.cut)} `;
	await tx.appendEntry(
		conversationId,
		aboutJob(
			noticeEntry(
				"report",
				outcome.cut === undefined ? "outcome" : "action",
				`agent ${job.agent} (card ${job.card}): ${cut}Its handover did not land: ${outcome.reason}`,
			),
			cardJob(job.card),
		),
	);
	if (outcome.back === undefined) return;
	const doc = await tx.doc(Dispatches, conversationId);
	const index = doc.jobs.findIndex((each) => each.agent === job.agent);
	const current = doc.jobs[index];
	if (current !== undefined) doc.jobs[index] = { ...current, toldBack: outcome.back };
}

/** What `reply` returns for a hand-off job soma stopped once its turn was over, sending nothing. */
export const releasedSession = (card: string) =>
	`Not sent: job ${card} is a hand-off whose session was released after its last turn: soma stopped its agent and ` +
	"gave the Claude Code session back to the human, so nothing runs to take a reply. To give it more work, hand off " +
	"from that session again (soma defer in it), or dispatch a new job. deferrals lists what became of the session's " +
	"deferred instructions.";

/** What `reply` returns for a hand-off job soma stopped with a deferral of its agent pending, the first due at `at`. */
export const awaitsDeferral = (card: string, at: number) =>
	`Not sent: soma stopped the agent of hand-off job ${card} while a deferred instruction of it is pending, so nothing ` +
	`runs to take a reply now, and this one is not delivered. At ${new Date(at).toISOString()} soma resumes the job's ` +
	"session and gives it the deferred instruction; a reply can go to it once it is running again. deferrals lists it.";

/**
 * The card's job as a reply to it finds it, copied out, and why a reply cannot go to it now, if it cannot: a hand-off
 * soma stopped has no process left to take it. A deferral pending resumes it in its session when it falls due, and
 * without one the session is the human's again, which only a new hand-off or dispatch reaches.
 */
export async function replyTarget(
	tx: Tx,
	conversationId: Conversation["id"],
	card: string,
): Promise<{ job?: Job; refused?: string }> {
	const found = (await tx.doc(Dispatches, conversationId)).jobs.find((each) => each.card === card);
	if (found === undefined) return {};
	// Copied out as JSON: a doc is a live proxy only valid inside its commit.
	const job = JSON.parse(JSON.stringify(found)) as Job;
	if (job.handoff !== true || job.reclaim?.phase !== "stopped") return { job };
	const { items } = await tx.doc(Deferrals, conversationId);
	const pending = Object.values(items).filter((item) => item.agent === job.agent);
	const due = pending.length === 0 ? undefined : Math.min(...pending.map((item) => item.at));
	return { job, refused: due === undefined ? releasedSession(job.card) : awaitsDeferral(job.card, due) };
}

/** Records on the card's job that `text` went to its agent as its next prompt, for `reason`. */
export async function recordReply(
	tx: Tx,
	conversationId: Conversation["id"],
	card: string,
	text: string,
	reason: string,
): Promise<void> {
	const decision: Decision = { at: new Date().toISOString(), kind: "question", action: "replied", text, reason };
	const doc = await tx.doc(Dispatches, conversationId);
	const index = doc.jobs.findIndex((each) => each.card === card);
	const current = doc.jobs[index];
	if (current !== undefined) doc.jobs[index] = { ...current, decisions: [...current.decisions, decision] };
}

/** A soma given no handover has no rex hangar to hand over to. */
const NO_HANGAR: AgentHandover = {
	handOver: async () => ({
		handedOver: false,
		refusal: "no_hangar",
		reason: "no rex hangar is configured: rex.sessionId names one",
	}),
};

/**
 * What `respond` says of when to use it when the human answers prompts (config `answerPrompts: "human"`): soma answers no
 * prompt for them, so it only carries out an option they stated. A rule in words: no code checks the human's intent.
 */
export const RELAY_ONLY =
	"soma answers no prompt for the human: every blocked prompt, a job's or a foreign agent's, goes to them as a " +
	"decision item with its options as buttons. Use this tool only to carry out an option the human stated in this " +
	'conversation for that prompt, such as "job X 選 2", never on your own judgement or on what an agent or a screen ' +
	"says; when it is not plain which prompt or option they meant, ask them.";

/**
 * `readCard` returns the card's markdown, read from wherever the repo's cards live. `handover` moves a job to where the
 * human can see it, which the agent side alone knows how to do. `answerPrompts` is who answers a blocked prompt, as the
 * config sets it: under "human" the tools say the model answers none on its own judgement.
 */
export function dispatchExtension(
	agents: AgentPort,
	readCard: (repo: string, card: string) => Promise<string>,
	handover: AgentHandover = NO_HANGAR,
	answerPrompts: "model" | "human" = "model",
) {
	const human = answerPrompts === "human";
	const dispatch = defineTool({
		name: "dispatch",
		description:
			"Start a coding agent on an obw task card, in a fleet/<card> worktree of the repo. " +
			"A card that already has a job, or a running agent named after it, is not started again. " +
			"When the human asks for a ticket, card or task to be opened or written, call this with ticket set to their " +
			"request: the agent writes the card, and its name comes to the human once it is written. Never write that " +
			"card yourself, and never ask the human for evidence ids or a format; ask only which repo, when no repo " +
			"you know fits.",
		parameters: obj({
			card: str({
				pattern: "^[a-z0-9][a-z0-9-]*$",
				description: "The card's file name, without .md; with ticket, a new name for the job, such as ticket-<topic>",
			}),
			repo: str({ description: "Absolute path of the git repository the card belongs to" }),
			ticket: opt(
				str({
					pattern: "\\S",
					description:
						"The human's request for a new ticket, word for word, as the agent's brief instead of an existing card",
				}),
			),
		}),
		// A rerun after a crash checks the dispatch list, then the agents listed, before it starts anything.
		replay: "safe",
		execute: async ({ card, repo, ticket }, api, context) => {
			try {
				return text(
					await startJob(agents, readCard, api, { card, repo, ...(ticket === undefined ? {} : { ticket }) }, context),
				);
			} catch (error) {
				if (error instanceof JobNameTaken) return text({ dispatched: false, reason: error.message });
				throw error;
			}
		},
	});

	const jobs = defineTool({
		name: "jobs",
		description:
			"List every job soma dispatched, with its card, agent, session id, status and outcome. status.state is the " +
			"agent's current state, as the agent side last reported it: working while it runs a turn, blocked on a prompt, " +
			"idle or done between turns. outcome is the result of its last finished turn only, and stays as it was while a " +
			"later turn runs, so an outcome that needs the human may already be answered: judge where an agent is now by " +
			"status.state, never by outcome, and read what its pane shows now with screen. " +
			"Only soma's own: every other agent running is listed by foreign_agents.",
		parameters: obj({}),
		replay: "safe",
		execute: async (_args, api, context) =>
			text(
				await api.commit(async (tx) => {
					const { jobs } = await tx.doc(Dispatches, await homeOf(tx, api.conversationId));
					return JSON.parse(JSON.stringify(jobs)) as Job[];
				}, context),
			),
	});

	const card = str({ description: "The blocked job's card" });
	const reason = str({ description: "Why: recorded on the job and shown to the human with its next result" });
	// Under "human" no wake hands the model a prompt: jobs lists a job's options and fingerprint.
	const lister = human ? "jobs" : "the wake";
	const respond = defineTool({
		name: "respond",
		description:
			"Answer a blocked agent's prompt by choosing one of its options: a job's, named by its card, or a foreign " +
			"agent's, named by its id. The agent's screen is read again first: if it no longer shows the prompt the " +
			"fingerprint names, nothing is chosen and the refusal is returned. On unreadable the prompt may still wait: read " +
			`the screen and try again. Never for kind=auth.${human ? ` ${RELAY_ONLY}` : ""}`,
		parameters: obj({
			card: opt(card),
			foreign: opt(str({ description: "The foreign agent's id, as foreign_agents listed it, instead of card" })),
			option: str({
				description: `The option's number as ${lister}, or foreign_agents for a foreign agent, listed it`,
			}),
			fingerprint: str({
				description: `The fingerprint ${lister}, or foreign_agents for a foreign agent, gave for this prompt`,
			}),
			reason: human
				? str({ description: "Where the human stated the option: recorded on the job and shown with its next result" })
				: reason,
		}),
		// Not replayed: a crash mid-call reports it interrupted rather than pressing keys a second time.
		replay: "unsafe",
		execute: async ({ card, foreign, option, fingerprint, reason }, api, context) => {
			const answer = { option, fingerprint };
			if ((card === undefined) === (foreign === undefined)) {
				return text({ sent: false, error: "name either card, for a job, or foreign, for a foreign agent" });
			}
			// A foreign agent has no job, so the reason stays in this call only.
			if (foreign !== undefined) {
				return text(
					await agents.respondForeign(foreign, answer).catch((error: Error) => ({ sent: false, error: error.message })),
				);
			}
			const home = await homeOfCall(api, context);
			const outcome = await answerJob(agents, (change) => api.commit(change, context), home, {
				card: card as string,
				answer,
				reason,
			});
			return text(
				!outcome.sent && outcome.refusal === "no_job" ? { sent: false, error: `no job for card ${card}` } : outcome,
			);
		},
	});

	const escalate = defineTool({
		name: "escalate",
		description:
			"Hand a blocked agent's prompt to the human instead of answering it, with the reason why." +
			(human
				? " Every blocked prompt already reaches the human as a decision item: use this only when they ask to have " +
					"one put to them again."
				: ""),
		parameters: obj({
			card,
			question: str({ description: "What the human needs to decide, in their language" }),
			reason,
		}),
		replay: "unsafe",
		execute: async (args, api, context) => {
			const escalated = await api.commit(async (tx) => {
				const home = await homeOf(tx, api.conversationId);
				const doc = await tx.doc(Dispatches, home);
				const index = doc.jobs.findIndex((each) => each.card === args.card);
				const current = doc.jobs[index];
				if (current === undefined) return false;
				doc.jobs[index] = {
					...current,
					decisions: [...current.decisions, decide(current, { action: "escalated", reason: args.reason })],
				};
				await tx.appendEntry(
					home,
					aboutJob(
						noticeEntry(
							"question",
							"action",
							`agent ${current.agent}（卡片 ${current.card}）：${args.question}`,
							promptChoices(current),
						),
						cardJob(current.card),
					),
				);
				return true;
			}, context);
			return text(escalated ? { escalated: true } : { escalated: false, error: `no job for card ${args.card}` });
		},
	});

	const reply = defineTool({
		name: "reply",
		description:
			"Send the human's answer to an agent whose result was 需要你, as its next prompt. " +
			"Its next result reaches the human like any other: a notice of its own, which the push levels may hold for a summary.",
		parameters: obj({
			card: str({ description: "The card of the job that asked" }),
			text: str({ description: "What to send the agent: the human's answer, in their words" }),
			reason,
		}),
		// Not replayed: a crash mid-call reports it interrupted rather than sending the answer a second time.
		replay: "unsafe",
		execute: async (args, api, context) => {
			const home = await homeOfCall(api, context);
			const { job, refused } = await api.commit((tx) => replyTarget(tx, home, args.card), context);
			if (job === undefined) return text({ sent: false, error: `no job for card ${args.card}` });
			if (refused !== undefined) return text({ sent: false, refused });
			await agents.prompt(job.agent, args.text);
			await api.commit((tx) => recordReply(tx, home, args.card, args.text, args.reason), context);
			return { ...text({ sent: true }), details: FORWARDED };
		},
	});

	const foreignAgents = defineTool({
		name: "foreign_agents",
		description:
			"List every claude agent running now that soma did not dispatch: each terminal pane, in any session, " +
			"with claude in the foreground and no job of soma's in it, the human's own sessions included. " +
			"Each has an id, its session's label, the pane's label, its state (idle, working, blocked, done or error; " +
			"absent when it cannot be told; a blocked one with its prompt's options and fingerprint when its screen could be " +
			"read) and its cwd. A blocked one's prompt can be answered with respond, by its id as foreign, never for " +
			`kind=auth${human ? ", and only with an option the human stated for it" : ""}; an idle or done one can be ` +
			"sent a new prompt with foreign_prompt; what any one's pane shows now is " +
			"read with screen, by its id as foreign. soma never stops or resumes these. The jobs soma dispatched are listed " +
			"by jobs, not here.",
		parameters: obj({}),
		replay: "safe",
		execute: async () => text(await agents.listForeign()),
	});

	const foreignResult = defineTool({
		name: "foreign_result",
		description:
			"Read what a foreign agent's claude transcript ends on: id names its last record, and text is its last reply, " +
			"absent while the transcript ends awaiting one. An error when the id names no foreign agent now, or none of " +
			"its transcript can be read. What its pane shows now, as while it works, is read with screen.",
		parameters: obj({ id: str({ description: "The agent's id as foreign_agents listed it" }) }),
		replay: "safe",
		execute: async ({ id }) => {
			try {
				return text(
					(await agents.readForeignResult(id)) ?? { error: `no transcript of foreign agent ${id} can be read` },
				);
			} catch (error) {
				return text({ error: (error as Error).message });
			}
		},
	});

	const screen = defineTool({
		name: "screen",
		description:
			"Read what an agent's terminal pane shows now: the last lines of its screen and the output above it, as plain " +
			"text, read off the pane at this call, never from a status or result read before. Name a job by its card, as " +
			"jobs lists it, or a foreign agent by its id, as foreign_agents lists it; exactly one. Use it to see what an " +
			"agent is doing, asking or has printed, whatever jobs, foreign_agents or foreign_result last said of it. " +
			"more: true means earlier lines were left out; ask for more lines to see them. Read only: nothing is typed.",
		parameters: obj({
			card: opt(str({ description: "The job's card, as jobs listed it" })),
			foreign: opt(str({ description: "The foreign agent's id, as foreign_agents listed it, instead of card" })),
			lines: opt(
				int({
					minimum: 1,
					maximum: SCREEN_LINES_MAX,
					description: `How many of the pane's last lines to read; ${SCREEN_LINES} when left out`,
				}),
			),
		}),
		replay: "safe",
		execute: async ({ card, foreign, lines = SCREEN_LINES }, api, context) => {
			if ((card === undefined) === (foreign === undefined)) {
				return text({ error: "name either card, for a job, or foreign, for a foreign agent" });
			}
			try {
				if (foreign !== undefined) return text(tailOf(await agents.readForeignScreen(foreign), lines));
				const agent = await api.commit(async (tx) => {
					const { jobs } = await tx.doc(Dispatches, await homeOf(tx, api.conversationId));
					return jobs.find((each) => each.card === card)?.agent;
				}, context);
				if (agent === undefined) return text({ error: `no job for card ${card}` });
				return text(tailOf(await agents.readScreen(agent), lines));
			} catch (error) {
				return text({ error: (error as Error).message });
			}
		},
	});

	const foreignPrompt = defineTool({
		name: "foreign_prompt",
		description:
			"Send a foreign agent a new prompt, as if typed at its pane: only one that is idle or done. Its state is read " +
			"again just before sending, and one that is working or blocked is refused with the reason, so the text never " +
			"lands in the middle of a turn or answers a dialog. No notice comes to you when its turn ends: read its reply with " +
			"foreign_result, or its pane with screen. A reply that asks the human something is told to them as an item they " +
			'answer without you. sent: "unknown" means sending failed after some of the text may have ' +
			"reached the agent; look with foreign_agents and screen before sending again.",
		parameters: obj({
			id: str({ description: "The agent's id as foreign_agents listed it" }),
			text: str({ description: "The prompt to send" }),
		}),
		// Not replayed: a crash mid-call reports it interrupted rather than sending the prompt a second time.
		replay: "unsafe",
		execute: async ({ id, text: prompt }) => {
			try {
				await agents.promptForeign(id, prompt);
			} catch (error) {
				const message = (error as Error).message;
				return text(
					error instanceof PromptRefused ? { sent: false, refused: message } : { sent: "unknown", error: message },
				);
			}
			return { ...text({ sent: true }), details: FORWARDED };
		},
	});

	const showJob = defineTool({
		name: "show_job",
		description:
			"Hand a job soma runs over ACP over to a window of soma's rex hangar, where the human can watch it and type " +
			"into it. It interrupts a running job, cutting its turn where it stands, and cancels a pending prompt, which the " +
			"window will not ask again, so use it only when the human asks to see, show or take over a job. A job over ACP " +
			"has no terminal pane until this is called. Its ACP session is closed and the same conversation goes on in the " +
			"window, for good: it cannot be handed back. Afterwards jobs, screen, reply and respond work on it under the same " +
			"card, and what runs in it may have more tools than it had. Refused, with nothing done and the reason: an unknown " +
			"card, a job not on ACP (one already handed over or on another agent side), one blocked on a login, waking, with " +
			"no session open yet, no conversation written yet or waiting on a deferred instruction, which deferrals lists, and " +
			"any job when no rex hangar is configured. A deferred instruction the job sets as it moves is cancelled, and the " +
			"human told. Refused with its turn cancelled: a turn that does not stop in time, which leaves the job on ACP with " +
			"nothing closed. On success the human has been told in a notice naming the window and what was cut, and on a " +
			"refusal that cut a turn or says the job stays on ACP with its process ended, in a notice quoting the reason: do " +
			"not repeat either.",
		parameters: obj({ card: str({ description: "The job's card, as jobs lists it" }) }),
		// Not replayed: a crash mid-call reports it interrupted rather than moving the job a second time.
		replay: "unsafe",
		execute: async ({ card: name }, api, context) => {
			const refuse = (refusal: HandoverRefusal, reason: string) => text({ handedOver: false, refusal, reason });
			const home = await homeOfCall(api, context);
			// Copied out as JSON: a doc is a live proxy only valid inside its commit.
			const job = await api.commit(async (tx) => {
				const found = (await tx.doc(Dispatches, home)).jobs.find((each) => each.card === name);
				return found && (JSON.parse(JSON.stringify(found)) as Job);
			}, context);
			if (job === undefined) return refuse("unknown", `no job for card ${name}`);
			// A deferral has this job's stop or restart in hand. A stop that failed is over: the agent stays as it was.
			const phase = job.reclaim?.phase;
			if (phase !== undefined && phase !== "failed") {
				return refuse("not_at_rest", `a deferred instruction holds ${name} (${phase}): ask again once it has gone out`);
			}
			// Inside the move, so nothing the window or the cut turn reports reaches the bridge before this is committed.
			const record = async (outcome: HandoverOutcome) => {
				if (outcome.handedOver) {
					const last = await agents.readResult(job.agent).catch(() => undefined);
					const after =
						(outcome.cut === undefined ? "" : cutInWindow(outcome.cut)) +
						(outcome.ready ? "" : " claude has not reported itself up in the window yet, so look at the window.");
					const lastRecord = last === undefined ? {} : { lastRecord: last.id };
					await api.commit((tx) => commitMove(tx, home, job, { ...outcome, ...lastRecord }, after), context);
					return;
				}
				if (outcome.cut === undefined && outcome.back === undefined) return;
				await api.commit((tx) => commitRefusal(tx, home, job, outcome), context);
			};
			let moved: HandoverOutcome;
			try {
				moved = await handover.handOver(job.agent, record);
			} catch (error) {
				return refuse("cannot_resume", (error as Error).message);
			}
			if (moved.handedOver) return text(moved);
			const { back: _recorded, ...answer } = moved;
			return text(answer);
		},
	});

	return defineExtension({
		name: "soma.dispatch",
		tools: [dispatch, jobs, respond, escalate, reply, foreignAgents, foreignResult, screen, foreignPrompt, showJob],
		tasks: [UndecidedPrompt],
		sections: [
			section("job_questions", async (input, context) => {
				const asked = (await input.read.snapshot(Questions, input.conversationId, context))?.questions ?? {};
				const listed = (await input.read.snapshot(Dispatches, input.conversationId, context))?.jobs ?? [];
				return jobQuestions(Object.values(asked), listed);
			}),
		],
	});
}
