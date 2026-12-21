import type { Context } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import type { AgentPort, AgentState, AgentStatusEvent } from "../../../ports/agent.ts";
import type { HandoverSettling, Settled } from "../../../ports/handover.ts";
import { complete, observe } from "../../domain/bridge.ts";
import { givesSessionBack, reopenOffer } from "../../domain/defer.ts";
import { type Decision, type Job, TICKET_REMINDER, untoldDecisions, type Wake } from "../../domain/dispatch.ts";
import { listedOptions } from "../../domain/options.ts";
import {
	CUT,
	cutInWindow,
	cutOf,
	cutSentence,
	dormantNotice,
	reconcile,
	turning,
	unfinished,
} from "../../domain/reconcile.ts";
import { clip, judgementLines, resultDetail, resultNotice, screenBlock } from "../../domain/report.ts";
import { dispatchSignal, reblockSignal } from "../../domain/signal.ts";
import { aboutJob, cardJob, noticeEntry, withDetail } from "../../notice.ts";
import { askForJob } from "../ask/index.ts";
import { Deferrals } from "../defer/deferrals.ts";
import { recordFact } from "../memory/index.ts";
import { answerable } from "./foreign.ts";
import { commitCut, commitMove, commitRefusal, Dispatches, JOB_DONE, UndecidedPrompt } from "./index.ts";
import { type PromptItems, tellUnreadPrompt } from "./item.ts";
import { reclaimer, releaser } from "./reclaim.ts";

export { JOB_DONE };

/** Entry kind of the input that wakes the model for a blocked agent. */
export const AGENT_BLOCKED = "soma.dispatch.blocked";

export const blockedRequestId = (agent: string, seq: number) => `agent:${agent}:${seq}`;

function wakeContent(job: Job, status: Extract<AgentState, { state: "blocked" }>): string {
	const { kind, msg, fingerprint } = status;
	const head = `[bridge] agent ${job.agent}（卡片 ${job.card}）卡住了，kind=${kind}。`;
	// A ticket job's brief forbids code changes in prose only; the permission prompt is where soma can hold it to that.
	// claude takes a "no" as the user interrupting: its turn ends with no reply and it waits, so the refusal needs a reply.
	const ticket =
		job.ticket === undefined
			? ""
			: "\nThis is a ticket job: its agent must only write one task card in the vault, and change no code. Refuse " +
				"an Edit or Write of any file outside the vault, and any command that changes code, commits or dispatches: " +
				"answer with the option that says no. A refused agent stops and waits, so right after refusing, use the " +
				`reply tool (card=${job.card}) to send it: "${TICKET_REMINDER}"`;
	const screen = msg ? `\n畫面：\n${msg}\n` : "\n";
	const how =
		fingerprint === undefined
			? "畫面讀不出選項，無法代答：用 escalate 工具轉給人並寫下理由。"
			: `用 respond 工具代答（card=${job.card}、fingerprint=${fingerprint}、option 填選項編號、寫下理由），` +
				"或用 escalate 工具轉給人並寫下理由。";
	return head + ticket + screen + how;
}

/**
 * Host-side rules over agent status, outside the model loop (ARCHITECTURE.md "Event bridge").
 * A finished turn is committed to the dispatch list and the transcript with the outcome its
 * reply's first line states, which starts no run, and with a notice to the human; only a blocked agent submits an input, and a
 * kind=auth block not even that: it is committed as a notice to the human together with the
 * decision, so the model never sees it to answer. The input's requestId carries the observation's
 * seq, so a resent event, from a repeated snapshot or a restarted core, is admitted once. A turn is
 * recorded once per last transcript record: the same record under a new seq is the same turn.
 * An idle or done agent with a deferral pending is stopped after its turn is recorded (`reclaimer`), and a hand-off's
 * job is looked at after each status recorded (`releaser`), which stops it at rest with none pending and no window; a
 * job soma stopped takes no more statuses: what its closed window reports is no news. The report of a hand-off's turn
 * after which it is given back offers to open its session again in rex (`reopenOffer`), where the agent side can.
 *
 * Given `items`, the human answers prompts (config `answerPrompts: "human"`): a block the model would be woken for
 * submits no input and creates no `UndecidedPrompt`. One with a fingerprint and options read creates, in the commit of
 * its seq, the task that judges it and tells it as a decision item (`promptItems`), so no event waits on a judgement;
 * one without is told as it was read, in that same commit, with the decision.
 */
export function eventBridge(conversation: Conversation, agents: AgentPort, context: Context, items?: PromptItems) {
	// One event at a time: each reads the job, acts, then commits what it saw.
	let queue = Promise.resolve();
	const reclaim = reclaimer(conversation, agents, context);
	const release = releaser(conversation, agents, context);

	async function apply(event: AgentStatusEvent): Promise<void> {
		// A doc is a live proxy only valid inside its commit, so the job is copied out as the JSON it is stored as.
		const job = await conversation.commit(async (tx) => {
			const found = (await tx.doc(Dispatches, conversation.id)).jobs.find(
				(candidate) => candidate.agent === event.agent,
			);
			return found && (JSON.parse(JSON.stringify(found)) as Job);
		}, context);
		if (job === undefined || job.reclaim?.phase === "stopped") return;
		const observed = observe(job, event.status, event.seq);
		if (observed.job === job) return;
		const result = observed.action === "complete" ? await agents.readResult(job.agent) : undefined;
		const { job: next, action } = complete(observed, result);
		// A turn that ends without a reply, or with a blank one, is told apart by its id but says nothing, as an unreadable one.
		const reply = result?.text?.trim() ? result.text : undefined;

		// Taken before the wake goes out, so every decision the model's round makes on it is recorded after it.
		const wake: Wake | undefined =
			action === "wake" && event.status.state === "blocked"
				? {
						agent: job.agent,
						card: job.card,
						...(event.status.fingerprint === undefined
							? event.status.msg === undefined
								? {}
								: { msg: event.status.msg }
							: { fingerprint: event.status.fingerprint }),
						at: new Date().toISOString(),
					}
				: undefined;
		// Each side effect precedes the commit of its seq, so a crash in between redoes it on restart:
		// the requestId makes the second submit return the first.
		if (action === "wake" && event.status.state === "blocked" && items === undefined) {
			const { kind } = event.status;
			await conversation.submit(
				{
					type: "input",
					content: wakeContent(job, event.status),
					whenBusy: "followUp",
					entry: { kind: AGENT_BLOCKED, data: { agent: job.agent, card: job.card, kind, seq: event.seq } },
					requestId: blockedRequestId(job.agent, event.seq),
				},
				context,
			);
		}
		if (action === "launch" && job.launch !== undefined) await agents.prompt(job.agent, job.launch);
		// Asked before the commit, as the releaser asks it: a hand-off's report offers to open its session again only where
		// the agent side has a window to open it in and the job runs in none.
		const offers =
			action === "complete" &&
			job.handoff === true &&
			agents.reopen !== undefined &&
			((await agents.windowless?.(job.agent).catch(() => false)) ?? false);

		const recorded = await conversation.commit(async (tx) => {
			const doc = await tx.doc(Dispatches, conversation.id);
			const index = doc.jobs.findIndex((candidate) => candidate.agent === event.agent);
			const current = doc.jobs[index];
			if (current === undefined || current.seq === event.seq) return false;
			// Decisions come from the current job, not the one read above: a respond tool may have added one since, and
			// so may the reclaim, which a defer may have armed since, and the time of a return, the id of a refusal or the
			// judgements told since. A job that moved since is the window's: of what was read, only that a turn finished is
			// still true of it, and its reply cannot be told from what a turn cut since left, so it says nothing.
			const moved = current.sessionId !== job.sessionId;
			const { launch: _held, handedOver: _handed, resultUnread: _unread, ...kept } = current;
			const {
				decisions: _read,
				reclaim: _armed,
				toldBack: _told,
				toldRefusal: _refused,
				toldDecisions: _listed,
				...fields
			} = next;
			const outcome = moved ? "未知" : (next.outcome ?? "未知");
			const written = moved ? { ...current, ...(action === "complete" ? { outcome } : {}) } : { ...kept, ...fields };
			doc.jobs[index] = written;
			if (action === "escalate") {
				const decision: Decision = {
					at: new Date().toISOString(),
					kind: "auth",
					action: "escalated",
					reason: "kind=auth 一律轉給人，事件橋沒有叫醒模型",
				};
				doc.jobs[index] = { ...written, decisions: [...kept.decisions, decision] };
				const msg = event.status.msg ? `\n${screenBlock(event.status.msg)}` : "";
				await tx.appendEntry(
					conversation.id,
					aboutJob(
						noticeEntry(
							"question",
							"action",
							`agent ${next.agent}（卡片 ${next.card}）在等登入或憑證，需要你處理。${msg}`,
						),
						cardJob(next.card),
					),
				);
			}
			// Signals commit with the seq, so a resent event records none twice.
			if (action === "wake") {
				const signal = reblockSignal(current, event.status, event.seq, Date.now());
				if (signal !== undefined) await recordFact(tx, signal);
			}
			// With the seq too, so a resent event or a restart waits on the wake's round once, or judges its item once.
			if (wake !== undefined && event.status.state === "blocked") {
				const requestId = blockedRequestId(job.agent, event.seq);
				const task = {
					ownership: { kind: "conversation" as const },
					conversationId: conversation.id,
					background: true,
				};
				const { status } = event;
				if (items === undefined) await tx.createTask(UndecidedPrompt, { requestId, wake }, task);
				else if (answerable(status)) {
					doc.jobs[index] = { ...(doc.jobs[index] as Job), heldItem: requestId };
					const read = JSON.parse(JSON.stringify(status)) as typeof status;
					await tx.createTask(items.task, { requestId, wake, status: read }, task);
				} else await tellUnreadPrompt(tx, conversation.id, index, status);
			}
			if (action === "complete") {
				// Told now, in the commit of its seq, so a resent event or a restart tells it once. A moved job's reply is
				// not its turn's. A turn with no reply read tells nothing: on rex one whose reply is not written yet is
				// recorded so, and the re-check or a re-stamp records its real outcome with a notice of its own, which lists
				// the judgements this one leaves untold.
				const read = moved ? undefined : reply;
				// With the judgements made on the job since its last result notice, so the human can check them afterwards.
				const judged = judgementLines(untoldDecisions(current));
				if (read !== undefined)
					doc.jobs[index] = { ...(doc.jobs[index] as Job), toldDecisions: current.decisions.length };
				// Options a 需要你 reply lists in the launch rules' form go as the question's buttons, and out of its text. One
				// that lists none is a question of the job too, with no buttons, so a reply to it is checked against this turn.
				const needsYou = read !== undefined && outcome === "需要你";
				const listed = needsYou ? (listedOptions(read) ?? { text: read, options: [] }) : undefined;
				if (listed !== undefined && next.resultId !== undefined) {
					const text = clip(listed.text.trim());
					const asked = { card: next.card, turn: next.resultId, at: new Date().toISOString(), text };
					const choices = await askForJob(tx, conversation.id, asked, listed.options);
					await tx.appendEntry(
						conversation.id,
						aboutJob(
							withDetail(
								noticeEntry("question", "action", resultNotice(next, listed.text) + judged, choices),
								resultDetail(next, read ?? listed.text) + judged,
							),
							cardJob(next.card),
						),
					);
				} else if (read !== undefined) {
					// A turn after which the session goes back to the human, as the releaser gives it back below: at rest, with
					// nothing deferred of it. Its report offers to open the session again in rex.
					const { resultId } = next;
					const offer =
						offers &&
						resultId !== undefined &&
						givesSessionBack(doc.jobs[index] as Job) &&
						!Object.values((await tx.doc(Deferrals, conversation.id)).items).some((item) => item.agent === job.agent)
							? reopenOffer(next.card, resultId)
							: undefined;
					await tx.appendEntry(
						conversation.id,
						aboutJob(
							withDetail(
								outcome === "需要你"
									? noticeEntry("question", "action", resultNotice(next, read) + judged)
									: noticeEntry("report", "outcome", resultNotice(next, read) + judged, offer),
								resultDetail(next, read) + judged,
							),
							cardJob(next.card),
						),
					);
				}
				const done = await tx.appendEntry(conversation.id, {
					kind: JOB_DONE,
					data: { agent: next.agent, card: next.card, state: next.status.state, outcome, seq: event.seq },
				});
				const signal = dispatchSignal(next, outcome, event.seq, done.id, Date.now());
				if (signal !== undefined) await recordFact(tx, signal);
			}
			return true;
		}, context);
		if (event.status.state === "idle" || event.status.state === "done") await reclaim(job.agent);
		// A hand-off's session is the human's once its job is at rest with nothing deferred: its process is stopped as a
		// reclaim stops one at rest, so a `claude --resume` by hand is no second writer. Looked at on every status
		// recorded, so a turn recorded while a deferral still held the job is stopped at the next look.
		if (recorded && job.handoff === true) await release(job.agent);
	}

	function handle(event: AgentStatusEvent): Promise<void> {
		const run = queue.then(() => apply(event));
		queue = run.catch(() => {});
		return run;
	}

	return {
		handle,
		/** Feeds every status the agent side reports from now on; returns the unsubscribe. */
		listen(onError: (error: unknown) => void): () => void {
			return agents.onStatus((event) => void handle(event).catch(onError));
		},
	};
}

/**
 * What the agent side settled with no `show_job` to record it: a handover cut short, or one whose soma died before its
 * commit. Listening before the reconcile, as main.ts does, the reconcile finds each move recorded. A job on rex takes the
 * session its window runs and the human is told, in one commit, so a job that already holds that session has been told,
 * by `show_job` or by this, in this soma or one before. A job given back is told by its return's time, kept with the job
 * in the commit of the notice: unfinished at a startup, by the restart's notice, which never names a done one. A
 * job whose window closed before its move was recorded takes the session too, with no claim of a window: one the
 * reconcile will report gone is told by that, and a done one, which it leaves alone, is told here. A commit that fails
 * fails the listener, so the agent side holds what that job's window says until a later commit, which its next status tries.
 * A refusal `show_job` could not record is committed as it would have committed it.
 */
export function handoverBridge(conversation: Conversation, settling: HandoverSettling, context: Context) {
	async function apply(settled: Settled): Promise<void> {
		await conversation.commit(async (tx) => {
			const doc = await tx.doc(Dispatches, conversation.id);
			const index = doc.jobs.findIndex((each) => each.agent === settled.agent);
			const job = doc.jobs[index];
			if (job === undefined) return;
			const { agent, card } = job;
			const report = (content: string) =>
				tx.appendEntry(conversation.id, aboutJob(noticeEntry("report", "outcome", content), cardJob(card)));
			// Said for a `show_job` whose record failed, so it is that record as it would have landed, kept with its id.
			if (settled.onto === "refused") {
				if (job.toldRefusal === settled.id) return;
				doc.jobs[index] = { ...job, toldRefusal: settled.id };
				return commitRefusal(tx, conversation.id, { agent, card }, settled.outcome);
			}
			if (settled.onto === "acp") {
				if (job.toldBack === settled.at) return;
				const cut = cutOf(job.status);
				const startedUnfinished = settled.startup && unfinished(job.status);
				doc.jobs[index] = { ...job, toldBack: settled.at };
				if (startedUnfinished) return;
				if (cut !== undefined) await commitCut(tx, conversation.id, { agent, card });
				await report(
					`agent ${agent} (card ${card}) is back on ACP: its handover was cut short and no window of it opened. ` +
						`${cut === undefined ? "" : `${cutSentence(cut)} `}A reply goes on in the same session.`,
				);
				return;
			}
			if (job.sessionId === settled.sessionId) return;
			if (settled.onto === "gone") {
				const { launch: _sent, ...rest } = job;
				doc.jobs[index] = { ...rest, sessionId: settled.sessionId };
				if (!unfinished(job.status)) {
					await report(
						`agent ${agent} (card ${card}) was handed over to rex, and no window of it is open now: it is gone.`,
					);
				}
				return;
			}
			const cut = cutOf(job.status);
			const what = cut === undefined ? "" : cutInWindow(cut);
			const after = settled.answered ? what : ` Its handover was cut short and ended there.${what}`;
			await commitMove(tx, conversation.id, { agent, card }, settled, after);
		}, context);
	}
	let queue = Promise.resolve();
	return {
		/** Feeds every job the agent side settles from now on, and those it settled before; returns the unsubscribe. */
		listen(onError: (error: unknown) => void): () => void {
			return settling.onSettled((settled) => {
				const run = queue.then(() => apply(settled));
				queue = run.catch(onError);
				return run;
			});
		},
	};
}

/**
 * Startup step after `harness.resume()`: catch the dispatch list up with what changed while the
 * core was down. A listing with a seq goes through the bridge like any event, so a turn that
 * finished in the gap is recorded and a block that was already handed to the model is not handed
 * over again. A job left `stopping` by the last process is settled, and one `due` whose agent is at
 * rest is stopped, so a reclaim a crash cut short neither leaves its window open nor reads as a vanished agent.
 * Last, every hand-off job is looked at as the bridge looks at one (`releaser`), so one left at rest and running is stopped.
 * `dormant` names the agents the agent side lists with no process, since they ended with soma, and no status, so their
 * jobs keep the last one soma recorded. A job among them that was in a turn lost it: the turn is recorded over, once,
 * as one with no outcome. The human is told once of those that were not done or failed, with which had a turn cut.
 * `items` is the event bridge's: given, a block found is a decision item whose judgement no step here waits for.
 */
export async function reconcileDispatches(
	conversation: Conversation,
	agents: AgentPort,
	context: Context,
	dormant: readonly string[] = [],
	items?: PromptItems,
) {
	// Only jobs the listing could have seen: one dispatched while it ran is missing from it, not gone.
	const known = await conversation.commit(async (tx) => {
		const doc = await tx.doc(Dispatches, conversation.id);
		// A job recorded before result notices listed judgements starts at its count: the digest listed those it had.
		if (doc.jobs.some((job) => job.toldDecisions === undefined)) {
			doc.jobs = doc.jobs.map((job) =>
				job.toldDecisions === undefined ? { ...job, toldDecisions: job.decisions.length } : job,
			);
		}
		return new Set(doc.jobs.map((job) => job.agent));
	}, context);
	const listed = await agents.list();
	const bridge = eventBridge(conversation, agents, context, items);
	for (const { name, status, seq } of listed) {
		if (status !== undefined && seq !== undefined) await bridge.handle({ agent: name, status, seq });
	}
	const { armed, handoffs } = await conversation.commit(async (tx) => {
		const doc = await tx.doc(Dispatches, conversation.id);
		const before = doc.jobs.map((job) => job.status.state);
		const reconciled = reconcile(doc.jobs, listed);
		doc.jobs = doc.jobs.map((job, index) => (known.has(job.agent) ? (reconciled[index] ?? job) : job));
		// Told in the commit that marks it, so a restart finds the job already failed and tells it no more.
		for (const [index, job] of doc.jobs.entries()) {
			if (job.status.state !== "error" || before[index] === "error" || before[index] === "done") continue;
			const judged = judgementLines(untoldDecisions(job));
			doc.jobs[index] = { ...job, toldDecisions: job.decisions.length };
			await tx.appendEntry(
				conversation.id,
				aboutJob(
					noticeEntry("report", "outcome", `agent ${job.agent}（卡片 ${job.card}）不見了，這件工作沒有做完。${judged}`),
					cardJob(job.card),
				),
			);
			await tx.appendEntry(conversation.id, {
				kind: JOB_DONE,
				data: { agent: job.agent, card: job.card, state: "error", outcome: "失敗" },
			});
		}
		// In the same commit, so the restart tells it once, and the next one finds the cut turn over and records no more.
		const asleep = doc.jobs
			.filter((job) => known.has(job.agent) && dormant.includes(job.agent) && unfinished(job.status))
			.map((job) => ({ agent: job.agent, card: job.card, cut: turning(job.status) }));
		const cut = asleep.filter((job) => job.cut);
		for (const { agent, card } of cut) {
			const index = doc.jobs.findIndex((job) => job.agent === agent);
			const { handedOver: _forgotten, ...rest } = doc.jobs[index] as Job;
			doc.jobs[index] = { ...rest, status: CUT, outcome: "未知" };
			// Told by the notice below, which names it cut.
			await tx.appendEntry(conversation.id, {
				kind: JOB_DONE,
				data: { agent, card, state: "done", outcome: "未知" },
			});
		}
		if (asleep.length > 0) {
			await tx.appendEntry(
				conversation.id,
				noticeEntry("report", cut.length > 0 ? "action" : "ambient", dormantNotice(asleep, cut)),
			);
		}
		return {
			armed: doc.jobs
				.filter((job) => job.reclaim?.phase === "due" || job.reclaim?.phase === "stopping")
				.map((job) => job.agent),
			handoffs: doc.jobs.filter((job) => job.handoff === true).map((job) => job.agent),
		};
	}, context);
	const reclaim = reclaimer(conversation, agents, context);
	for (const agent of armed) await reclaim(agent, true);
	// A hand-off job a soma left at rest and running, as one that stopped between recording a turn and the next look, or
	// whose look saw a deferral that then ended, is given back now: no status of it may come again.
	const release = releaser(conversation, agents, context);
	for (const agent of handoffs) await release(agent);
}
