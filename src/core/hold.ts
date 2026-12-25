import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	type Conversation,
	defineDoc,
	type EntryId,
	type EntryRecord,
	type Harness,
	InboxDoc,
	LiveDoc,
	type Storage,
	type SubmissionId,
	type SubmissionRecord,
	type Tx,
} from "@earendil-works/pi-durable";
import { type Delivery, isReopen, MESSAGE_CLASSES, PUSHED_ANSWERS, PUSHED_FAILURES } from "../ports/human.ts";
import type { Complete } from "./direct-model.ts";
import { offerStands } from "./domain/defer.ts";
import type { Job } from "./domain/dispatch.ts";
import type { Told } from "./domain/foreign.ts";
import {
	type HeldPush,
	holders,
	type Policies,
	type Presence,
	promptGone,
	summaryDue,
	summaryRings,
} from "./domain/push.ts";
import { SUMMARY_SYSTEM, summaryInput, withAgainLine, withCardLines } from "./domain/report.ts";
import { saidQuestions } from "./extensions/ask/index.ts";
import { ForeignPrompts } from "./extensions/dispatch/foreign.ts";
import { Dispatches } from "./extensions/dispatch/index.ts";
import { Stops } from "./extensions/stop/index.ts";
import { aboutJob, noticeEntry, withDetail } from "./notice.ts";

/**
 * A push as an interface would hold it, before it is keyed, timed and given its holders. `replyTo` names the interfaces
 * it is part of the reply to, which got it at once and never hold it.
 */
export type Push = Omit<HeldPush, "key" | "at" | "to"> & { readonly replyTo?: readonly string[] };

type Settled = Extract<SubmissionRecord, { type: "input"; status: "done" | "unanswered" }>;

type HoldState = {
	held: HeldPush[];
	/** The last notice entry handled: one past it that a crash left unhandled is held at the next start. */
	entry?: number;
	/**
	 * The pushed rounds handled at or past `floor`, below which every one is. Rounds settle in no order of their ids, so
	 * one id cannot say which were handled.
	 */
	rounds?: { floor: number; handled: number[] };
	/** When the last summary that rang went out. */
	rang?: number;
	/** When the last summary attempt ended, sent or failed; the next waits the idle time from it. */
	tried?: number;
	/**
	 * The summary under way and the pushes it covers, pinned before its call. `submission` is only on one a release before
	 * 2026-12-14 left: the root round it admitted, which `retireRootSummary` takes back. `kept` names the covered pushes
	 * kept from the summary's model, which its commit sends again; a round pinned before 2026-12-20 has none until a check
	 * pins it again.
	 */
	round?: { requestId: string; keys: string[]; kept?: string[]; submission?: number };
	/** Summaries sent whose text the root model is yet to see, written into its context once it is idle. */
	said?: { requestId: string; text: string }[];
	/** Summaries begun so far, which numbers each one's requestId. */
	begun?: number;
};

/** Changes stored as deltas before the next one is stored as a whole base, which drops the deltas before it. */
const HOLD_CHECKPOINT_DELTAS = 64;

/** The pushes interfaces hold for their next summary (ARCHITECTURE.md "Whom to push to"). */
export const Holds = defineDoc<HoldState>({
	kind: "soma.hold",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ held: [] }),
	checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= HOLD_CHECKPOINT_DELTAS,
});

/** A round whose failure or answer may be pushed, so its settling must be handled. */
const pushable = (record: SubmissionRecord) =>
	record.type === "input" &&
	record.requestId !== undefined &&
	[...PUSHED_FAILURES, ...PUSHED_ANSWERS].some((source) => record.requestId?.startsWith(source));

const settled = (record: SubmissionRecord): record is Settled =>
	record.type === "input" && (record.status === "done" || record.status === "unanswered");

export const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export const textOf = (entry: EntryRecord) =>
	(entry.model ?? [])
		.flatMap((message) => (message.role === "assistant" ? message.content : []))
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("");

export interface HoldOptions {
	readonly root: Conversation;
	readonly context: Context;
	readonly policies: Policies;
	readonly now: () => number;
	/** The Harness's own storage, read for rounds a crash left unhandled; without it only notices are caught up. */
	readonly storage?: Pick<Storage, "scanSubmissions">;
	/** The push a notice entry makes, if it is one the policies decide on. */
	readonly ofEntry: (entry: EntryRecord) => Push | undefined;
	/** The push a settled round makes, if any. */
	readonly ofRound: (record: Settled, tx: Tx) => Promise<Push | undefined>;
}

/**
 * Keeps each push in the doc for the interfaces that hold its class, once, but not for one it replies to
 * (ARCHITECTURE.md "Whom to push to"). Every
 * notice entry handled moves `entry` past it in the commit that holds it, and every pushed round is marked handled in
 * the commit that holds it; `catchUp`, run before any commit is handled, holds what a crash left between a push's own
 * commit and that one. So no held push is lost or held twice, as if it were written with the push itself.
 */
export function holding({ root, context, policies, now, storage, ofEntry, ofRound }: HoldOptions) {
	const hold = (doc: HoldState, key: string, { replyTo = [], ...push }: Push) => {
		const to = holders(policies, push.class).filter((kind) => !replyTo.includes(kind));
		if (to.length > 0 && !doc.held.some((each) => each.key === key)) doc.held.push({ key, at: now(), ...push, to });
	};

	/** The lowest pushed round not settled yet, else the next id: every pushed round below it is settled. */
	async function floorOf(storage: Pick<Storage, "scanSubmissions">, latest: number) {
		let floor = latest + 1;
		for (const status of ["queued", "placed"] as const) {
			let cursor: Awaited<ReturnType<Storage["scanSubmissions"]>>["next"];
			do {
				const page = await storage.scanSubmissions({ conversationId: root.id, status }, 200, cursor, context);
				for (const record of page.items) if (pushable(record)) floor = Math.min(floor, record.id);
				cursor = page.next;
			} while (cursor !== undefined);
		}
		return floor;
	}

	async function catchUpRounds(tx: Tx, doc: HoldState, storage: Pick<Storage, "scanSubmissions">) {
		const handled = new Set(doc.rounds?.handled);
		let latest = 0;
		let cursor: Awaited<ReturnType<Storage["scanSubmissions"]>>["next"];
		scan: do {
			const page = await storage.scanSubmissions(
				{ conversationId: root.id, order: "descending" },
				200,
				cursor,
				context,
			);
			for (const record of page.items) {
				latest = Math.max(latest, record.id);
				if (doc.rounds === undefined || record.id < doc.rounds.floor) break scan;
				if (!pushable(record) || !settled(record) || handled.has(record.id)) continue;
				const push = await ofRound(record, tx);
				if (push !== undefined) hold(doc, roundKey(record), push);
				handled.add(record.id);
			}
			cursor = page.next;
		} while (cursor !== undefined);
		const floor = await floorOf(storage, latest);
		doc.rounds = { floor, handled: [...handled].filter((id) => id >= floor).sort((a, b) => a - b) };
	}

	return {
		/** Holds the pushes a crash left unheld; a doc that never held starts at the latest entry and round. */
		async catchUp() {
			await root.commit(async (tx) => {
				const doc = await tx.doc(Holds, root.id);
				if (doc.entry === undefined) {
					doc.entry = (await tx.scanEntries({ conversationId: root.id }, 1)).items[0]?.id ?? 0;
				} else {
					let cursor: Awaited<ReturnType<Tx["scanEntries"]>>["next"];
					do {
						const page = await tx.scanEntries(
							{ conversationId: root.id, order: "ascending", minEntryId: (doc.entry + 1) as EntryId },
							200,
							cursor,
						);
						for (const entry of page.items) {
							const push = ofEntry(entry);
							if (push !== undefined) hold(doc, noticeKey(entry.id), push);
							doc.entry = entry.id;
						}
						cursor = page.next;
					} while (cursor !== undefined);
				}
				if (storage !== undefined) await catchUpRounds(tx, doc, storage);
			}, context);
		},
		/** Handles a notice entry: held for the interfaces holding its class, unless handled before. */
		async notice(id: EntryId, push: Push | undefined) {
			await root.commit(async (tx) => {
				const doc = await tx.doc(Holds, root.id);
				if (doc.entry !== undefined && id <= doc.entry) return;
				doc.entry = id;
				if (push !== undefined) hold(doc, noticeKey(id), push);
			}, context);
		},
		/** Handles a settled pushed round: held for the interfaces holding its class, unless handled before. */
		async round(record: Settled, push: Push) {
			await root.commit(async (tx) => {
				const doc = await tx.doc(Holds, root.id);
				const { rounds } = doc;
				if (rounds !== undefined && (record.id < rounds.floor || rounds.handled.includes(record.id))) return;
				rounds?.handled.push(record.id);
				hold(doc, roundKey(record), push);
			}, context);
		},
	};
}

export const noticeKey = (id: EntryId) => `notice:${id}`;
const roundKey = (record: { id: SubmissionId; status: string }) =>
	`${record.status === "done" ? "answer" : "failure"}:${record.id}`;

/** Forgets where holding was, so a later start with an interface at `hold` holds nothing from before it. */
export async function forgetHolding(root: Conversation, context: Context) {
	await root.commit(async (tx) => {
		const doc = await tx.doc(Holds, root.id);
		delete doc.entry;
		delete doc.rounds;
	}, context);
}

/** Entry kind of a summary's text in the root's context, written once the root is idle. */
export const SUMMARY_SAID = "soma.summary.said";
/** How long a summary's model call may take; past it the attempt failed. */
export const SUMMARY_MS = 120_000;
/** A summary is a few short lines a push; this leaves room for many pushes. */
export const SUMMARY_TOKENS = 2_000;

/** The model a summary is written by: one direct, tool-free call, and the model its text is told as in the root. */
export interface Summarizer {
	readonly complete: Complete;
	readonly model: { readonly api: string; readonly provider: string; readonly id: string };
}

export interface SummaryOptions {
	readonly root: Conversation;
	readonly context: Context;
	readonly policies: Policies;
	readonly now: () => number;
	/** When the human last typed on each interface. */
	readonly presence: () => Presence;
	/** How long the human types nowhere before what is held is summarized. */
	readonly idleMs: number;
	/** Without one every attempt that needs a call fails, and what it covers stays held. */
	readonly summarizer?: Summarizer;
	readonly summaryMs?: number;
	readonly log?: (message: string) => void;
}

const delivered = (entry: ReturnType<typeof noticeEntry>, delivery: Record<string, Delivery>) => ({
	kind: entry.kind,
	data: { ...entry.data, delivery },
});

const NO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/**
 * The root model's own message saying what a summary told the human, so it can answer about it on any interface. It
 * reports no usage: the request that wrote it was not the root's, and compaction measures the root's context by the
 * usage its newest assistant message reports.
 */
function saidEntry(
	summarizer: Summarizer | undefined,
	{ requestId, text }: { requestId: string; text: string },
	at: number,
) {
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: `[summary] 你不在時我送出的摘要：\n${text}` }],
		api: summarizer?.model.api ?? "unknown",
		provider: summarizer?.model.provider ?? "unknown",
		model: summarizer?.model.id ?? "unknown",
		usage: NO_USAGE,
		stopReason: "stop",
		timestamp: at,
	};
	return { kind: SUMMARY_SAID, data: { requestId }, model: [message] };
}

/** Whether a write placed now lands between rounds: no run, and nothing queued that the write would start. */
const between = async (tx: Tx, root: Conversation) =>
	(await tx.doc(LiveDoc, root.id)).run === undefined && (await tx.doc(InboxDoc, root.id)).items.length === 0;

/** What says whether an item still waits: the jobs, the foreign prompts told, and the questions soma asked that were said. */
type Prompts = { readonly jobs: readonly Job[]; readonly told: Told; readonly said: ReadonlySet<string> };

/**
 * Whether a push a summary covers comes again after it with its buttons: a question whose prompt is still up, or a
 * report whose offer to open a given-back session again still stands. Such a push is kept from the summary's model when
 * the summary is pinned, and its commit sends it again: the one rule for both, so the summary never tells what follows it.
 */
function standing(push: HeldPush, { jobs, told, said }: Prompts): boolean {
	const { choices } = push;
	if (choices !== undefined && isReopen(choices)) return offerStands(choices, jobs);
	return push.kind === "question" && !promptGone(push, jobs, told, said);
}

const keptOf = (pushes: readonly HeldPush[], prompts: Prompts) =>
	pushes.flatMap((push) => (standing(push, prompts) ? [push.key] : []));

/**
 * The summary of what interfaces hold (ARCHITECTURE.md "Whom to push to"). Once everything held is past the wait, the
 * held questions whose prompt is gone leave the doc, and they do not count towards what is due: the summary waits for
 * the rest. Once that is due, one commit pins what it covers, and keeps from the summary's model each push that comes
 * again with its buttons (`standing`): a question whose prompt is still up, and a report whose offer to open a
 * given-back session again still stands (`offerStands`). One direct, tool-free model call writes the summary from each
 * other covered push's full material (`summaryInput`); with none, no call is made. Nothing is admitted to the root, so
 * nothing the summary's model writes can act on an agent. A restart during the call pins nothing new and calls again.
 * When it answers, one commit writes the summary, with each `卡片：` line of what the model was given that it left out
 * (`withCardLines`) and a last line counting what the commit sends again (`withAgainLine`); a summary that is that line
 * alone carries the contents of what it counts (`again`), which a voice speaks from. It rings on the interfaces
 * holding what it covers unless one rang since the human last typed; the commit sends each kept question still waiting there
 * again with its buttons and no sound, and so each kept report, with its offer while that still stands and without it
 * once it does not; and it stops holding what it covered. A question whose prompt went during the call is neither
 * summarized nor sent again, and with nothing to summarize nor send again no summary is sent. A call that fails or
 * passes `summaryMs` keeps everything held. Either way the end of the attempt is kept, and the next summary waits the
 * idle time from it. The summary's text goes into the root's context as the root model's own message once no round
 * runs (`said`), so it never lands inside a round.
 */
export function summaries({
	root,
	context,
	policies,
	now,
	presence,
	idleMs,
	summarizer,
	summaryMs = SUMMARY_MS,
	log = (message) => console.error(`[soma] ${message}`),
}: SummaryOptions) {
	const prompts = async (tx: Tx) => ({
		jobs: copy((await tx.doc(Dispatches, root.id)).jobs),
		told: copy((await tx.doc(ForeignPrompts, root.id)).told) as Told,
		said: await saidQuestions(tx, root.id),
	});

	/**
	 * What the summary covers of `pushes`: those `kept` from its model, and those `summaryInput` lists of the rest, with
	 * the model's input when there are any.
	 */
	const cover = (pushes: readonly HeldPush[], kept: readonly string[]) => {
		const told = pushes.filter((push) => !kept.includes(push.key));
		const keep = pushes.flatMap((push) => (kept.includes(push.key) ? [push.key] : []));
		if (told.length === 0) return { keys: keep, kept: keep, user: undefined };
		const { user, covered } = summaryInput(told);
		return { keys: [...covered, ...keep], kept: keep, user };
	};

	/** The summary to write: one pinned before, a restart having cut its call short, or one pinned now if due. */
	const pin = () =>
		root.commit(async (tx) => {
			const doc = await tx.doc(Holds, root.id);
			if (doc.round !== undefined) {
				const { requestId, keys, kept } = doc.round;
				const pinned = copy(doc.held).filter((push) => keys.includes(push.key));
				const round = cover(pinned, kept ?? keptOf(pinned, await prompts(tx)));
				doc.round = { requestId, keys: round.keys, kept: round.kept };
				return { requestId, ...round };
			}
			const held = copy(doc.held);
			if (!summaryDue(held, presence(), doc.tried, now(), idleMs)) return undefined;
			const state = await prompts(tx);
			const live = held.filter((push) => !promptGone(push, state.jobs, state.told, state.said));
			if (live.length !== held.length) doc.held = live;
			if (!summaryDue(live, presence(), doc.tried, now(), idleMs)) return undefined;
			const begun = (doc.begun ?? 0) + 1;
			const requestId = `summary:${begun}`;
			const round = cover(live, keptOf(live, state));
			doc.begun = begun;
			doc.round = { requestId, keys: round.keys, kept: round.kept };
			return { requestId, ...round };
		}, context);

	/** The call, bounded by `summaryMs`; a close aborts it through `stopping`. */
	async function write(user: string, stopping: AbortSignal): Promise<string> {
		if (summarizer === undefined) throw new Error("no model to write it");
		const bound = AbortSignal.any([stopping, AbortSignal.timeout(summaryMs)]);
		const gaveUp = new Promise<never>((_, reject) =>
			bound.addEventListener("abort", () => reject(new Error(`timed out after ${summaryMs} ms`)), { once: true }),
		);
		return Promise.race([summarizer.complete({ system: SUMMARY_SYSTEM, user }, bound), gaveUp]);
	}

	const send = (round: { requestId: string; keys: string[]; kept: string[] }, summary: string) =>
		root.commit(async (tx) => {
			const doc = await tx.doc(Holds, root.id);
			if (doc.round?.requestId !== round.requestId) return;
			const covered = copy(doc.held).filter((push) => round.keys.includes(push.key));
			const told = covered.filter((push) => !round.kept.includes(push.key));
			const state = await prompts(tx);
			// What was kept from the model comes again: a question while its prompt is still up, and a report always, with
			// its offer to open a given-back session again while that stands, so an outcome is never lost.
			const again = covered.flatMap((push): HeldPush[] => {
				if (!round.kept.includes(push.key)) return [];
				if (standing(push, state)) return [push];
				const { choices: _gone, ...plain } = push;
				return push.choices !== undefined && isReopen(push.choices) ? [plain] : [];
			});
			const to = [...new Set(covered.flatMap((push) => push.to))];
			const kinds = [...new Set([...Object.keys(policies), ...to])];
			const only = (shown: readonly string[], how: Delivery) =>
				Object.fromEntries(kinds.map((kind) => [kind, shown.includes(kind) ? how : "log"]));
			const rings = summaryRings(presence(), doc.rang);
			if (told.length > 0 || again.length > 0) {
				const messageClass = MESSAGE_CLASSES.find((each) => covered.some((push) => push.class === each)) ?? "ambient";
				// A ticket's card name reaches the human by code, not by the model copying it; a push sent again carries its own.
				const written = withCardLines(
					summary,
					told.map((push) => push.content),
				);
				const content = withAgainLine(written, again.length);
				const said = { requestId: round.requestId, text: content };
				// Admitted before the commit's table writes, as an admission must be.
				if (await between(tx, root)) await root.admit(tx, { type: "write", entry: saidEntry(summarizer, said, now()) });
				else doc.said = [...copy(doc.said ?? []), said];
				const notice = noticeEntry("report", messageClass, content);
				// A summary that is only the line counting what follows says nothing of it: it carries what it counts.
				const counted = written.trim() === "" && again.length > 0;
				const data = { ...notice.data, ...(counted && { again: again.map((push) => push.content) }) };
				await tx.appendEntry(root.id, delivered({ kind: notice.kind, data }, only(to, rings ? "ring" : "quiet")));
				if (rings) doc.rang = now();
			}
			// Each with the job it is about, so it goes where that job's notices go, and its detail; the summary is about none.
			for (const push of again) {
				const entry = noticeEntry(push.kind, push.class, push.content, push.choices, push.foreign);
				const notice = push.detail === undefined ? entry : withDetail(entry, push.detail);
				const about = push.job === undefined ? notice : aboutJob(notice, push.job);
				await tx.appendEntry(root.id, delivered(about, only(push.to, "quiet")));
			}
			doc.held = copy(doc.held).filter((push) => !round.keys.includes(push.key));
			delete doc.round;
			doc.tried = now();
		}, context);

	/** Writes the summaries the root model is yet to see into its context, one a commit, while no round runs. */
	async function tell() {
		for (;;) {
			const left = await root.commit(async (tx) => {
				const doc = await tx.doc(Holds, root.id);
				const [next, ...rest] = copy(doc.said ?? []);
				if (next === undefined || !(await between(tx, root))) return 0;
				await root.admit(tx, { type: "write", entry: saidEntry(summarizer, next, now()) });
				if (rest.length > 0) doc.said = rest;
				else delete doc.said;
				return rest.length;
			}, context);
			if (left === 0) return;
		}
	}

	const stop = new AbortController();
	let running = false;
	return {
		/** Summarizes what is held once that is due, or finishes a summary a restart cut short. */
		async check() {
			if (running || stop.signal.aborted) return;
			running = true;
			try {
				await tell();
				const round = await pin();
				if (round === undefined) return;
				let summary = "";
				try {
					// With every covered push sent again, there is nothing for a model to write.
					if (round.user !== undefined) summary = await write(round.user, stop.signal);
				} catch (error) {
					// A close is no failure: the next start calls again.
					if (stop.signal.aborted) return;
					log(
						`summary ${round.requestId} failed (${error instanceof Error ? error.message : String(error)}); what it covers stays held`,
					);
					await root.commit(async (tx) => {
						const doc = await tx.doc(Holds, root.id);
						if (doc.round?.requestId !== round.requestId) return;
						delete doc.round;
						doc.tried = now();
					}, context);
					return;
				}
				if (stop.signal.aborted) return;
				await send(round, summary);
			} catch (error) {
				console.error("[soma] summary:", error);
			} finally {
				running = false;
			}
		},
		/** Writes what the root model is yet to see of the summaries sent, now that a round may have ended. */
		async idle() {
			await tell().catch((error: unknown) => console.error("[soma] summary said:", error));
		},
		/** Aborts a call under way; it is made again at the next start. */
		close() {
			stop.abort();
		},
	};
}

/**
 * A summary a release before 2026-12-14 left pinned as a root round (`round.submission`, input `summary:<n>`), which
 * must never run as a round with tools: a queued one is withdrawn, and a running one is stopped as the human's stop
 * stops a round, so no tool call starts in it and it is aborted once none runs. What it covered stays pinned, without
 * the round, so the next check summarizes it by the tool-free call. Run before the HumanPort reads the stops.
 */
export async function retireRootSummary(
	harness: Pick<Harness, "abortSubmission" | "snapshot">,
	root: Conversation,
	context: Context,
	now: () => number,
) {
	const pinned = await harness.snapshot(Holds, root.id, context);
	const submission = pinned?.round?.submission as SubmissionId | undefined;
	if (submission === undefined) return;
	const withdrawn = await harness.abortSubmission(submission, context, root.id);
	await root.commit(async (tx) => {
		const doc = await tx.doc(Holds, root.id);
		if (doc.round?.submission !== submission) return;
		const { run } = await tx.doc(LiveDoc, root.id);
		const round = run?.inputs[0];
		if (withdrawn === "already_placed" && run !== undefined && round !== undefined && run.inputs.includes(submission)) {
			const stops = await tx.doc(Stops, root.id);
			if (!stops.stops.some((stop) => stop.settled === undefined && stop.round === round))
				stops.stops.push({ round, inputs: [...run.inputs], at: now() });
		}
		const { submission: _gone, ...rest } = copy(doc.round);
		doc.round = rest;
	}, context);
}
