import type { Context } from "@earendil-works/chord/context";
import {
	type Conversation,
	type ConversationId,
	configure,
	defineDoc,
	defineExtension,
	defineSignal,
	defineTask,
	type EntryRecord,
	type ModelRef,
	type SubmissionRecord,
	type TaskId,
} from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { checkinHead, checkinPrompt, isNothing, nextCheckTime } from "../../domain/checkin.ts";
import { noticeEntry } from "../../notice.ts";

export const DAY_MS = 24 * 60 * 60_000;

/** The check's input in its own conversation: one per window, so a rerun after a crash finds the one it submitted. */
export const checkinRequestId = (until: number) => `checkin:${until}`;

/** Tool rounds one check takes at most, so a model that keeps calling tools ends as a failed check. */
export const CHECKIN_MAX_TURNS = 8;

export type CheckOutcome = "nothing" | "told" | "failed";

/** One check as the record keeps it; times in epoch milliseconds. */
export type CheckRecord = {
	readonly since: number;
	readonly until: number;
	/** When the check's outcome was committed. */
	readonly at: number;
	readonly outcome: CheckOutcome;
	/** Why a `failed` check failed. */
	readonly reason?: string;
	/** The check's own conversation; none when no tool was there to make one with. */
	readonly conversationId?: number;
	/** `submission:<id>` of the check's input, else `entry:<id>` of the notice that told its failure. */
	readonly evidence: string;
};

/** The root's one check-in task, so a restart finds it instead of starting another, and every check it made. */
export const Checkins = defineDoc<{ taskId?: number; checks: CheckRecord[] }>({
	kind: "soma.checkin",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ checks: [] }),
	checkpointWhen: () => false,
});

/** Delivered at every start to the task's sleep, so the next time is computed again from the current `times`. */
const Started = defineSignal({ name: "soma.checkin.started", version: 1, schema: obj({}) });

type Checkpoint = {
	phase: "tick";
	/** The window under way starts here: the last check's end, or 24 hours before the task was created. */
	since: number;
	/** The next time is the first configured time after this: the last check's end, or when the task was created. */
	from: number;
	/** The next time as last computed; never trusted alone, as it is computed again at every start. */
	next: number;
	/** Counts the sleeps, so each waits for `Started` under a key of its own. */
	sleeps: number;
	// Pinned before the model is called, so a rerun after a crash asks about the same window in the same conversation,
	// and finds the input it submitted there instead of submitting one more.
	until?: number;
	conversationId?: number;
	/** Why no check could be made, pinned with `until` instead of a conversation. */
	missing?: string;
};

export interface CheckinOptions {
	model: ModelRef;
	/** `checkin.times`, local `HH:MM`. */
	times: readonly string[];
	/** `checkin.tools`, as the MCP extensions expose them. */
	tools: readonly string[];
	/** The BCP 47 tag of the human's language, which the check answers in. */
	language: string;
	timeZone?: string;
	/** The first time of `times` after a time; tests replace it to make a check due in milliseconds. */
	nextTime?: (times: readonly string[], after: number) => number;
}

const textOf = (entry: EntryRecord | undefined) =>
	(entry?.model ?? [])
		.flatMap((message) => (message.role === "assistant" ? message.content : []))
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("");

const reasonOf = (record: Extract<SubmissionRecord, { status: "unanswered" }>) => {
	const { reason, detail } = record;
	const text = typeof detail === "string" ? detail : detail === undefined ? "" : JSON.stringify(detail);
	return text === "" ? reason : `${reason}：${text}`;
};

/**
 * A check of the human's calendar and mail at the configured local times (ARCHITECTURE.md "Check-in"), a background
 * task shaped like the dream's. When a time comes the tick pins the window's end and makes the conversation the check
 * runs in: owned by this task, on the check-in model, with only the MCP extensions that provide `tools` and only those
 * tools, so no section and nothing of the root's. It commits the answer as an ambient `notice` on the root, unless it is
 * `NOTHING`, with the check's record and the next checkpoint. The root's model is never woken.
 */
export function checkin({ model, times, tools, language, timeZone, nextTime = nextCheckTime }: CheckinOptions) {
	const zone = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;

	const Checkin = defineTask<{ since: number; from: number }, Checkpoint, null>({
		name: "soma.checkin",
		version: 1,
		initial: ({ since, from }) => ({ phase: "tick", since, from, next: nextTime(times, from), sleeps: 0 }),
		phases: {
			tick: async (task, runtime, context) => {
				const checkpoint = task.state.checkpoint;
				let pinned = checkpoint;
				if (checkpoint.until === undefined) {
					// From the current `times`, never from the checkpoint alone: a time already past (soma was down) is due at
					// once, and that one check covers the whole gap.
					const next = nextTime(times, checkpoint.from);
					if (runtime.now() < next) {
						const sleeps = checkpoint.sleeps + 1;
						return runtime.commit(
							() => ({
								status: "sleeping",
								until: next,
								signals: [Started.key(String(sleeps))],
								checkpoint: { ...checkpoint, next, sleeps },
							}),
							context,
						);
					}
					await runtime.commit(async (tx, current) => {
						const until = runtime.now();
						const found = runtime.registry.tools().filter(({ tool }) => tools.includes(tool.name));
						if (found.length === 0) {
							pinned = { ...checkpoint, next, until, missing: `check-in 的工具都不在：${tools.join("、")}` };
							return { status: "running", checkpoint: pinned };
						}
						const created = await tx.createConversation({ ownership: { kind: "task", taskId: current.id } });
						// Only the extensions that provide the listed tools, and only those tools: no section, and no tool of the
						// root's, so text in a mail or an event can make the model do nothing but read.
						const extensions = [...new Set(found.map(({ extension }) => extension))];
						await configure(tx, created.id, {
							model,
							extensions,
							tools: found.map(({ tool }) => tool),
							maxTurns: CHECKIN_MAX_TURNS,
						});
						pinned = { ...checkpoint, next, until, conversationId: created.id };
						return { status: "running", checkpoint: pinned };
					}, context);
				}
				const until = pinned.until as number;
				const window = { since: pinned.since, until, timeZone: zone };

				let answer = "";
				let failure = pinned.missing;
				let submissionId: number | undefined;
				if (pinned.conversationId !== undefined) {
					const conversationId = pinned.conversationId as ConversationId;
					const child = await runtime.conversation(conversationId, context);
					// A rerun finds the input it submitted by its request id, and waits for it instead of submitting another.
					const submission = await child?.submit(
						{ type: "input", content: checkinPrompt(window, language), requestId: checkinRequestId(until) },
						context,
					);
					const settled = await submission?.wait(context);
					submissionId = settled?.id;
					if (settled?.type === "input" && settled.status === "done") {
						const id = settled.answer;
						await runtime.commit(async (tx) => {
							answer = textOf(await tx.entry(id));
						}, context);
					}
					// A failed call is told, and its window is not asked about again. An empty answer is such a failure.
					failure =
						settled?.type === "input" && settled.status === "done"
							? answer.trim() === ""
								? "check-in 的模型回了空的答案"
								: undefined
							: settled?.status === "unanswered"
								? reasonOf(settled as Extract<SubmissionRecord, { status: "unanswered" }>)
								: "找不到 check-in 的對話";
				}
				const head = checkinHead(window.since, until, zone);
				const outcome: CheckOutcome = failure !== undefined ? "failed" : isNothing(answer) ? "nothing" : "told";
				await runtime.commit(async (tx, current) => {
					const doc = await tx.doc(Checkins, current.conversationId);
					let evidence = submissionId === undefined ? undefined : `submission:${submissionId}`;
					if (outcome !== "nothing") {
						const told =
							failure === undefined
								? `${head}\n\n${answer}`
								: `${head}\n\ncheck-in 沒有完成（${failure}）。這段時間不會再看，下一次從這次之後開始。`;
						const entry = await tx.appendEntry(current.conversationId, noticeEntry("report", "ambient", told));
						evidence ??= `entry:${entry.id}`;
					}
					doc.checks.push({
						since: window.since,
						until,
						at: runtime.now(),
						outcome,
						...(failure !== undefined && { reason: failure }),
						...(pinned.conversationId !== undefined && { conversationId: pinned.conversationId }),
						evidence: evidence ?? "",
					});
					return {
						status: "running",
						checkpoint: {
							phase: "tick",
							since: until,
							from: until,
							next: nextTime(times, until),
							sleeps: pinned.sleeps,
						},
					};
				}, context);
				console.error(
					`[soma] check-in ${new Date(until).toISOString()}: ${outcome}` +
						(pinned.conversationId === undefined ? "" : ` in conversation ${pinned.conversationId}`) +
						(failure === undefined ? "" : ` (${failure})`),
				);
			},
		},
		abort: async (_task, runtime, context) => {
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
		},
	});

	/**
	 * Starts the conversation's check-in task unless it has one; the first check covers the 24 hours before it. A task a
	 * db already holds that sleeps is woken, so its next time is computed again from the current `times`.
	 */
	async function startCheckin(conversation: Conversation, context: Context): Promise<void> {
		await conversation.commit(async (tx) => {
			const doc = await tx.doc(Checkins, conversation.id);
			if (doc.taskId === undefined) {
				const now = Date.now();
				doc.taskId = await tx.createTask(
					Checkin,
					{ since: now - DAY_MS, from: now },
					{ ownership: { kind: "conversation" }, background: true },
				);
				return;
			}
			const task = await tx.task(doc.taskId as TaskId);
			if (task?.state.status !== "sleeping") return;
			for (const { key } of task.state.signals ?? []) await tx.signal(task.id, Started, key, {});
		}, context);
	}

	return { extension: defineExtension({ name: "soma.checkin", tasks: [Checkin] }), startCheckin };
}
