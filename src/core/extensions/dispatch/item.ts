import { type Conversation, defineExtension, defineTask, type Tx } from "@earendil-works/pi-durable";
import type { AgentPort, AgentState } from "../../../ports/agent.ts";
import { type Decision, type Job, leftUndecided, type Wake } from "../../domain/dispatch.ts";
import { type Judge, offered, type Recommendation, TICKET_RULE } from "../../domain/foreign.ts";
import { clip, screenBlock } from "../../domain/report.ts";
import { aboutJob, cardJob, noticeEntry, withDetail } from "../../notice.ts";
import { type Answerable, itemContent, itemDetail, JUDGE_MS, type Judged, judgePrompt } from "./foreign.ts";
import { Dispatches } from "./index.ts";

type Blocked = Extract<AgentState, { state: "blocked" }>;

/** The reason of the decision soma records on a job whose prompt it handed to the human by config. */
export const HUMAN_ANSWERS = "設定由人回答提示，soma 不代答，交給你決定";

const where = (job: Pick<Job, "agent" | "card">) => `agent ${job.agent}（卡片 ${job.card}）`;

function decision(kind: Blocked["kind"], recommendation?: { label: string }): Decision {
	const recommended = recommendation === undefined ? "" : `（模型建議選「${recommendation.label}」）`;
	return { at: new Date().toISOString(), kind, action: "escalated", reason: `${HUMAN_ANSWERS}${recommended}` };
}

/**
 * When the human answers prompts, a job's blocked prompt with no fingerprint or options read: told as it was read, with
 * no buttons and no judgement, in the commit of its seq, with the decision. `index` is the job's place in the list.
 */
export async function tellUnreadPrompt(
	tx: Tx,
	conversationId: Conversation["id"],
	index: number,
	status: Blocked,
): Promise<void> {
	const doc = await tx.doc(Dispatches, conversationId);
	const job = doc.jobs[index] as Job;
	doc.jobs[index] = { ...job, decisions: [...job.decisions, decision(status.kind)] };
	const head =
		`要你決定：${where(job)}卡在提示上，kind=${status.kind}，讀不出它的選項，所以沒有按鈕；` +
		"soma 依設定不代答提示，到它的畫面回答，或告訴 soma 要選哪個。";
	const screen = (full: boolean) =>
		status.msg ? `\n畫面：\n${screenBlock(full ? status.msg : clip(status.msg))}` : "";
	await tx.appendEntry(
		conversationId,
		aboutJob(
			withDetail(noticeEntry("question", "action", head + screen(false)), head + screen(true)),
			cardJob(job.card),
		),
	);
}

/** A job's prompt being judged for its decision item: the wake's id and prompt, and the prompt as the bridge read it. */
type Item = { requestId: string; wake: Wake; status: Answerable };

/** Whether the job still waits on the item's prompt, with nothing decided on it and no later block of it since. */
const stillHeld = (job: Job | undefined, { requestId, wake }: Item) =>
	job?.heldItem === requestId && leftUndecided(job, wake);

export interface PromptItemsOptions {
	readonly judgeMs?: number;
	/** Where a judgement that gave nothing is told, once per judgement. */
	readonly log?: (message: string) => void;
	/**
	 * Resolves once this process's reconcile has recorded the agents' listing. An item resumed at startup looks at its job
	 * only then: before, the job holds the status from before the restart, still blocked on a prompt the agent may have
	 * gone past while soma was down.
	 */
	readonly ready?: Promise<void>;
}

/**
 * The decision item of a job's blocked prompt when the human answers prompts (ARCHITECTURE.md "Event bridge"): a
 * background task the event bridge creates in the commit of the block's seq, so a resent event, a retry or a restart
 * creates none twice, and no bridge waits on a judgement. It judges the prompt as the foreign bridge does, bounded by
 * `judgeMs`, then in one commit with the job read, tells the human one question whose choices answer the job through
 * `HumanPort.respond`, the recommended option first and marked, and records the decision. A job past the prompt by then,
 * answered since or blocked on it again under a later seq is told nothing for it. A judgement cut by a stop commits
 * nothing, pi-durable fencing an ended invocation's commits, so the run that resumes it after a restart judges again,
 * once `ready` says the job holds what the agent side lists now. Registered always, so an item a soma left pending is told whatever the config says now.
 */
export function promptItems(
	agents: Pick<AgentPort, "readResult">,
	judge: Judge,
	{
		judgeMs = JUDGE_MS,
		log = (message) => console.error(`[soma] job judgement: ${message}`),
		ready = Promise.resolve(),
	}: PromptItemsOptions = {},
) {
	const task = defineTask<Item, { phase: "judge" }, null>({
		name: "soma.dispatch.item",
		version: 1,
		initial: () => ({ phase: "judge" }),
		phases: {
			judge: async (task, runtime, context) => {
				const item = task.input;
				const { wake, status } = item;
				// A stop while it waits ends the invocation, which commits nothing; the next start waits again.
				await new Promise<void>((resolve, reject) => {
					runtime.signal.addEventListener("abort", () => reject(runtime.signal.reason), { once: true });
					ready.then(resolve, reject);
				});
				const found = (await runtime.snapshot(Dispatches, runtime.conversationId, context))?.jobs.find(
					(each) => each.agent === wake.agent,
				);
				const job = found && (JSON.parse(JSON.stringify(found)) as Job);
				let judged: Judged | undefined;
				if (job !== undefined && stillHeld(job, item)) {
					judged = await judgePrompt(
						{ judge, judgeMs, log },
						job.agent,
						status,
						async () => (await agents.readResult(job.agent))?.text,
						(lastReply) => ({
							where: where(job),
							...(job.repo !== undefined && { repo: job.repo }),
							...(job.ticket !== undefined && { rule: TICKET_RULE }),
							kind: status.kind,
							screen: status.msg ?? "",
							options: status.options ?? [],
							...(lastReply !== undefined && { lastReply }),
						}),
						runtime.signal,
					);
				}
				return runtime.commit(async (tx) => {
					if (judged !== undefined) await tellItem(tx, runtime.conversationId, item, judged);
					return { status: "terminal", outcome: { status: "completed", result: null } };
				}, context);
			},
		},
		abort: async (_task, runtime, context) => {
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
		},
	});
	return { task, extension: defineExtension({ name: "soma.dispatch.items", tasks: [task] }) };
}

export type PromptItems = ReturnType<typeof promptItems>;

async function tellItem(
	tx: Tx,
	conversationId: Conversation["id"],
	item: Item,
	{ recommendation, lastReply }: Judged,
): Promise<void> {
	const { status } = item;
	const doc = await tx.doc(Dispatches, conversationId);
	const index = doc.jobs.findIndex((each) => each.agent === item.wake.agent);
	const current = doc.jobs[index];
	if (current === undefined || !stillHeld(current, item)) return;
	const chosen = recommended(status, recommendation);
	doc.jobs[index] = { ...current, decisions: [...current.decisions, decision(status.kind, chosen)] };
	const content = itemContent(where(current), status, recommendation);
	const choices = {
		card: current.card,
		fingerprint: status.fingerprint,
		options: offered(status.options ?? [], recommendation),
	};
	await tx.appendEntry(
		conversationId,
		aboutJob(
			withDetail(noticeEntry("question", "action", content, choices), itemDetail(content, status, lastReply)),
			cardJob(current.card),
		),
	);
}

const recommended = (status: Answerable, recommendation: Recommendation | undefined) =>
	status.options?.find((option) => option.id === recommendation?.option);
