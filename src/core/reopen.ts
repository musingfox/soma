import type { Context } from "@earendil-works/chord/context";
import type { Conversation, Tx } from "@earendil-works/pi-durable";
import type { AgentPort, Reopened, ReopenOutcome } from "../ports/agent.ts";
import type { HumanInput, ReopenedOutcome } from "../ports/human.ts";
import type { LiveSession } from "../ports/live-session.ts";
import { reopenKey } from "./domain/defer.ts";
import type { Job } from "./domain/dispatch.ts";
import { Deferrals } from "./extensions/defer/deferrals.ts";
import { Dispatches } from "./extensions/dispatch/index.ts";
import { aboutJob, cardJob, noticeEntry } from "./notice.ts";

const named = ({ agent, card }: Pick<Job, "agent" | "card">) => `hand-off job ${agent}（卡片 ${card}）`;
const notReopened = (job: Pick<Job, "agent" | "card">, why: string) =>
	`沒有在 rex 重新打開 ${named(job)} 的 session：${why}`;
const look = (job: Pick<Job, "agent">) => `請到 rex 的 hangar 看有沒有視窗 ${job.agent}。`;

export interface ReopenerOptions {
	readonly root: Conversation;
	readonly context: Context;
	readonly agents: Pick<AgentPort, "reopen">;
	/** The claude that still has a session open; unset, none ever is. */
	readonly liveSession?: LiveSession;
}

/**
 * The human's press on the offer a given-back hand-off's report carries (ARCHITECTURE.md "Hand-off from a session soma
 * did not dispatch", "Afterwards"): the job's session is opened again in a window of the rex hangar, never beside a
 * claude that has it open and never while soma's ACP process of it may still run. The offer is claimed on the job in a
 * commit before the agent side is asked, so two presses, on one interface or two, open one window; a refusal that opened
 * nothing gives the claim back, so the offer stands for a later press, and one whose outcome is not known keeps it. Every
 * refusal but a press on an offer taken or out of date is told in a notice, and so is the window, as a reply to the
 * interface pressed on.
 */
export function reopener({ root, context, agents, liveSession = async () => undefined }: ReopenerOptions) {
	const tell = (tx: Tx, kind: string, job: Pick<Job, "card">, content: string) =>
		tx.appendEntry(
			root.id,
			aboutJob(noticeEntry("report", "outcome", content, undefined, undefined, [kind]), cardJob(job.card)),
		);

	/** Why the job's session is not to be opened now, its record and its deferrals read in `tx`; none when it is. */
	async function held(tx: Tx, job: Job): Promise<string | undefined> {
		const phase = job.reclaim?.phase;
		const { items } = await tx.doc(Deferrals, root.id);
		if (Object.values(items).some((item) => item.agent === job.agent) || phase === "resuming" || phase === "sending") {
			return "它有延後的指令還沒送出，soma 會在那時自己恢復這個 session。";
		}
		if (phase === "failed") {
			return `soma 沒能停掉它的 ACP process（${job.reclaim?.error ?? "原因不明"}），它可能還開著這個 session，兩個 claude 不會同時寫同一份對話紀錄。`;
		}
		if (phase !== "stopped") {
			return "soma 還沒停掉它的 ACP process，兩個 claude 不會同時寫同一份對話紀錄；等它停下來再按一次。";
		}
		return undefined;
	}

	/**
	 * The job the press names, copied out, or what refuses it; with `claim`, the offer is taken in the same commit. The
	 * turn alone names it: the hand-off job whose offer of that turn was taken, or whose latest turn it is.
	 */
	const check = (turn: string, kind: string, claim: boolean) =>
		root.commit(async (tx): Promise<{ job: Job } | { outcome: ReopenedOutcome }> => {
			const doc = await tx.doc(Dispatches, root.id);
			const index = doc.jobs.findIndex(
				(each) =>
					each.handoff === true &&
					(each.reopened === turn || (each.resultId !== undefined && reopenKey(each.resultId) === turn)),
			);
			const job = doc.jobs[index];
			if (job === undefined) return { outcome: { opened: false, refusal: "stale" } };
			if (job.reopened === turn) return { outcome: { opened: false, refusal: "settled" } };
			const why = await held(tx, job);
			if (why !== undefined) {
				await tell(tx, kind, job, notReopened(job, why));
				return { outcome: { opened: false, refusal: "refused", reason: why } };
			}
			if (claim) doc.jobs[index] = { ...job, reopened: turn };
			// Copied out as JSON: a doc is a live proxy only valid inside its commit.
			return { job: JSON.parse(JSON.stringify(job)) as Job };
		}, context);

	const refuse = async (job: Job, kind: string, why: string): Promise<ReopenedOutcome> => {
		await root.commit((tx) => tell(tx, kind, job, notReopened(job, why)), context);
		return { opened: false, refusal: "refused", reason: why };
	};

	/** The job is in its window, the session given back no more, in the commit that tells the human; before its statuses. */
	const record = (job: Job, kind: string, outcome: Reopened) =>
		root.commit(async (tx) => {
			const doc = await tx.doc(Dispatches, root.id);
			const index = doc.jobs.findIndex((each) => each.agent === job.agent);
			const current = doc.jobs[index];
			if (current !== undefined) {
				const { reclaim: _given, ...rest } = current;
				doc.jobs[index] = rest;
			}
			const content =
				outcome.opened === true
					? `${named(job)} 的 session 已在 rex 重新打開：視窗 ${outcome.window}，在 session ${outcome.session}，你可以在那裡看它、打字給它。它在同一段對話裡繼續，之後的每一輪照樣回報。` +
						(outcome.ready ? "" : "claude 還沒在視窗裡回報自己起來了，請看一下視窗。")
					: `${named(job)} 的 session 可能已在 rex 重新打開，也可能沒有：${outcome.reason}。這個 session 從現在起歸 rex，soma 不會再用 ACP 恢復它；${look(job)}`;
			await tell(tx, kind, job, content);
		}, context);

	return async function reopen(turn: string, { entry }: Pick<HumanInput, "entry">): Promise<ReopenedOutcome> {
		const { kind } = entry;
		const first = await check(turn, kind, false);
		if ("outcome" in first) return first.outcome;
		if (agents.reopen === undefined) return refuse(first.job, kind, "這個 soma 沒有 rex hangar 可以打開它。");
		let open: Awaited<ReturnType<LiveSession>>;
		try {
			open = await liveSession(first.job.sessionId);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return refuse(first.job, kind, `soma 查不出這個 session 是否還開在別處（${message}），所以沒有打開它。`);
		}
		if (open !== undefined) {
			const where = `pid ${open.pid}${open.cwd === undefined ? "" : `，在 ${open.cwd}`}`;
			return refuse(
				first.job,
				kind,
				`這個 session 還開在一個不是 soma 開的 claude 裡（${where}），soma 不在別的 process 開著的 session 旁邊再開一個。`,
			);
		}
		const claimed = await check(turn, kind, true);
		if ("outcome" in claimed) return claimed.outcome;
		const { job } = claimed;
		let outcome: ReopenOutcome;
		try {
			// Checked above; called on `agents`, which an adapter's method may need.
			outcome = await (agents.reopen as NonNullable<AgentPort["reopen"]>).call(agents, job.agent, (moved) =>
				record(job, kind, moved),
			);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			await root.commit(
				(tx) =>
					tell(
						tx,
						kind,
						job,
						`不確定有沒有在 rex 重新打開 ${named(job)} 的 session：${message}。soma 不會再打開一次；${look(job)}`,
					),
				context,
			);
			return { opened: false, refusal: "unsure" };
		}
		if (outcome.opened === "unknown") return { opened: false, refusal: "unsure" };
		if (outcome.opened) return { opened: true, window: outcome.window, session: outcome.session };
		const { reason } = outcome;
		// Nothing was opened: the offer stands again.
		await root.commit(async (tx) => {
			const doc = await tx.doc(Dispatches, root.id);
			const index = doc.jobs.findIndex((each) => each.agent === job.agent);
			const current = doc.jobs[index];
			if (current?.reopened === turn) {
				const { reopened: _taken, ...rest } = current;
				doc.jobs[index] = rest;
			}
			await tell(tx, kind, job, notReopened(job, reason));
		}, context);
		return { opened: false, refusal: "refused", reason };
	};
}
