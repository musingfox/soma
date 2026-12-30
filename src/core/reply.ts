import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { type Conversation, defineDoc, type Tx } from "@earendil-works/pi-durable";
import { type AgentPort, type AgentState, type Answer, type Choice, PromptRefused } from "../ports/agent.ts";
import type {
	ForeignChoices,
	HumanAnswerOutcome,
	PromptChoices,
	PromptOutcome,
	ReplyOutcome,
	ReplyTarget,
	SaidOutcome,
	SomaEvent,
} from "../ports/human.ts";
import {
	awaitsAnswer,
	HUMAN_CHOSEN,
	HUMAN_TYPED,
	type Job,
	TICKET_REMINDED,
	TICKET_REMINDER,
} from "./domain/dispatch.ts";
import { type ForeignTurn, foreignKey } from "./domain/foreign.ts";
import { declineOf, isNumber, namedOption } from "./domain/reply.ts";
import { type Asked, answered, Questions } from "./extensions/ask/index.ts";
import { answerJob, Dispatches, recordReply, replyTarget } from "./extensions/dispatch/index.ts";
import { aboutJob, cardJob, noticeEntry } from "./notice.ts";

/**
 * The text of a reply waiting, after the no, for the agent to take input: a job's, by its card, or a foreign agent's.
 * `remind`: a ticket job's, followed by the ticket rule's reminder, which is all a press of its no leaves (`text` empty).
 */
type Pending = { text: string; fingerprint: string; remind?: true } & ({ card: string } | { foreign: string });

/** What goes to the agent: the reply's text, and a ticket job's reminder as its last paragraph. */
const sentText = ({ text, remind }: Pending) =>
	remind !== true ? text : text === "" ? TICKET_REMINDER : `${text}\n\n${TICKET_REMINDER}`;

/**
 * The option that says no on the prompt `answer` was decided on, when it is the one pressed on a ticket job's prompt:
 * its agent is then reminded of its rule.
 */
function ticketNo(job: Job | undefined, answer: Answer): Choice | undefined {
	if (job?.ticket === undefined || job.status.state !== "blocked") return undefined;
	if (job.status.fingerprint !== answer.fingerprint) return undefined;
	const no = declineOf(job.status.options ?? []);
	return no?.id === answer.option ? no : undefined;
}

/**
 * What the human is told when a press's reminder did not go, or may not have, in a notice: its press has no message to
 * reply to. One that may have been typed is told unsure, so the human looks before sending the rule again.
 */
function unreminded(job: Pick<Job, "agent" | "card"> | undefined, card: string, outcome: ReplyOutcome): string {
	const who = `agent ${job?.agent ?? card}（卡片 ${card}）`;
	const declined = "declined" in outcome && outcome.declined !== undefined ? `你選了「${outcome.declined}」，` : "";
	const why =
		outcome.sent !== false
			? ""
			: outcome.refusal === "blocked"
				? "但 agent 停在另一個提示上，沒有接收輸入，"
				: outcome.refusal === "gone"
					? "但 agent 已經不在了，"
					: outcome.refusal === "unsent"
						? `但 agent 那邊拒收（${outcome.reason}），`
						: undefined;
	if (why === undefined)
		return `${who}：${declined}但不確定依 ticket 規則提醒它只寫卡片的那段話有沒有送出，請到 agent 的畫面確認。`;
	return `${who}：${declined}${why}依 ticket 規則提醒它只寫卡片的那段話沒有送出，它可能停著等指示。`;
}

type Stored = { requestId: string; declined?: string; pending?: Pending; sending?: true; outcome?: JsonValue };

/**
 * The replies to items, by the requestId of the message that carried each: claimed before anything goes to an agent;
 * with the option that says no and the text still to send, `pending`, in the commit after the no went; `sending` while
 * the text may be going; and the outcome once known. The texts typed for a job (`HumanPort.prompt`) are claimed here
 * too, and keep only their outcome. The newest `REPLIES_KEPT` are kept. Every reply writes at least two changes, so a
 * base is stored every `CHECKPOINT_DELTAS` changes, as for `Outboxes`, and the list is changed in place (`remember`), so
 * a change stores the reply it adds or drops and not the whole list.
 */
export const Replies = defineDoc<{ replies: Stored[] }>({
	kind: "soma.replies",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ replies: [] }),
	checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= CHECKPOINT_DELTAS,
});

/** An update is delivered again only while it is among the last few unconfirmed; these many replies are far more. */
export const REPLIES_KEPT = 200;
/** Changes stored as deltas before the next one is stored as a whole base, which drops the deltas before it. */
const CHECKPOINT_DELTAS = 64;

/** Adds `record` to the end of the list in place, and drops the oldest past `REPLIES_KEPT` off its front. */
function remember(replies: Stored[], record: Stored): void {
	replies.push(record);
	if (replies.length > REPLIES_KEPT) replies.splice(0, replies.length - REPLIES_KEPT);
}
/** How often a text waiting after the no looks whether its agent takes input. */
const REPLY_POLL_MS = 1_000;
/** How much of a reply's text the `said` event settles a question's buttons with. */
const SAID_LABEL = 40;

export interface ReplyOptions {
	readonly root: Conversation;
	readonly context: Context;
	readonly agents: Pick<
		AgentPort,
		"respond" | "prompt" | "listForeign" | "readForeignResult" | "respondForeign" | "promptForeign"
	>;
	readonly emit: (event: SomaEvent) => void;
	readonly pollMs?: number;
	/** Resolves once the job statuses hold what the agent side lists now; the texts a restart left waiting wait for it. */
	readonly ready?: Promise<void>;
	/** Under `"human"`, a ticket job refused at its prompt is reminded of its rule (config `answerPrompts`). */
	readonly answerPrompts?: "model" | "human";
}

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** A respond's refusal as a reply's: a prompt answered, changed or gone, or an agent gone, no longer waits. */
function refusalOf(outcome: Extract<HumanAnswerOutcome, { sent: false }>): ReplyOutcome {
	const { refusal } = outcome;
	if (refusal === "auth" || refusal === "unreadable") return { sent: false, refusal };
	return { sent: false, refusal: "not_waiting" };
}

/**
 * The paths a human's answer takes to an agent without a model round, other than a press on a blocked prompt: a press
 * on a job's question, a reply to an item's message, and a text typed for a job (`HumanPort.say`, `HumanPort.reply`,
 * `HumanPort.prompt`).
 */
export function replies({
	root,
	context,
	agents,
	emit,
	pollMs = REPLY_POLL_MS,
	ready = Promise.resolve(),
	answerPrompts = "model",
}: ReplyOptions) {
	const commit = <T>(change: (tx: Tx) => Promise<T>) => root.commit(change, context);

	/** Clears the press or reply that settled `question`, which went nowhere: a later one may go. */
	const unsettle = (question: string) =>
		root.commit(async (tx) => {
			const doc = await tx.doc(Questions, root.id);
			const asked = doc.questions[question];
			if (asked === undefined) return;
			const { said: _unsaid, replied: _unreplied, ...rest } = copy(asked);
			doc.questions[question] = rest;
		}, context);

	/**
	 * Sends `text`, the label pressed or the text replied to a job's question already settled, to its agent as the
	 * `reply` tool does, and records it as a reply the human gave, for `reason`. A refusal before anything was typed leaves
	 * the question unsettled: for an agent busy with a turn or a prompt, the job no longer waits on it; for any other
	 * reason, the agent may still, and a later press or reply may go.
	 */
	const promptJob = async (
		question: string,
		card: string,
		agent: string,
		text: string,
		reason: string,
	): Promise<SaidOutcome | undefined> => {
		try {
			await agents.prompt(agent, text);
		} catch (error) {
			if (!(error instanceof PromptRefused)) {
				console.error(`[soma] prompt of ${agent} with the human's answer:`, error);
				return { said: false, refusal: "unsure", label: text };
			}
			await unsettle(question);
			return error.busy
				? { said: false, refusal: "not_waiting" }
				: { said: false, refusal: "unsent", reason: error.message };
		}
		await root
			.commit((tx) => recordReply(tx, root.id, card, text, reason), context)
			// The text went: a lost record must not read as a send that failed.
			.catch((error: unknown) => console.error("[soma] reply decision:", error));
		return undefined;
	};

	/**
	 * Sends `text`, the label pressed or the text replied to a foreign agent's turn-end question already settled, to the
	 * agent as its next prompt, while it still waits on that turn: listed, its transcript still ending on the turn's
	 * record, and idle or done, which `promptForeign` checks just before it types. Nothing is recorded: a foreign agent
	 * has no job. A refusal before anything was typed leaves the question unsettled, as `promptJob` does.
	 */
	const promptTurn = async (question: string, turn: ForeignTurn, text: string): Promise<SaidOutcome | undefined> => {
		let refused: SaidOutcome;
		try {
			const listed = (await agents.listForeign()).some(({ id }) => id === turn.id);
			if (!listed || (await agents.readForeignResult(turn.id))?.id !== turn.reply) {
				refused = { said: false, refusal: "not_waiting" };
			} else {
				try {
					await agents.promptForeign(turn.id, text);
					return undefined;
				} catch (error) {
					if (!(error instanceof PromptRefused)) {
						console.error(`[soma] prompt of foreign agent ${turn.id} with the human's answer:`, error);
						return { said: false, refusal: "unsure", label: text };
					}
					refused = error.busy
						? { said: false, refusal: "not_waiting" }
						: { said: false, refusal: "unsent", reason: error.message };
				}
			}
		} catch (error) {
			// The look before the prompt failed: nothing was typed.
			refused = { said: false, refusal: "unsent", reason: error instanceof Error ? error.message : String(error) };
		}
		await unsettle(question);
		return refused;
	};

	/** The foreign agent a decision item's key names now, by the listing. */
	const foreignOf = async (key: string) => (await agents.listForeign()).find(({ id }) => foreignKey(id) === key);

	/** As `HumanPort.respondForeign`: a key no agent listed now gives is refused before anything is sent. */
	const respondForeign = async (key: string, answer: Answer): Promise<HumanAnswerOutcome> => {
		const agent = await foreignOf(key);
		if (agent === undefined) return { sent: false, refusal: "gone" };
		return agents.respondForeign(agent.id, answer);
	};

	/** Changes the record of the reply `requestId`, as a copy; one gone from the doc is left so. */
	const change = (requestId: string, update: (record: Stored) => Stored) =>
		root.commit(async (tx) => {
			const doc = await tx.doc(Replies, root.id);
			const index = doc.replies.findIndex((each) => each.requestId === requestId);
			const found = doc.replies[index];
			if (found !== undefined) doc.replies[index] = update(copy(found));
		}, context);

	const read = (requestId: string) =>
		root.commit(async (tx) => {
			const found = (await tx.doc(Replies, root.id)).replies.find((each) => each.requestId === requestId);
			return found && copy(found);
		}, context);

	/**
	 * The final outcome of a reply whose text waited: recorded, the text no longer pending, then told. A press's reminder
	 * has no reply to tell it to: one that did not go is told, in the same commit, by a notice, and one that went by the
	 * job's decisions alone.
	 */
	async function finish(requestId: string, outcome: ReplyOutcome): Promise<void> {
		const pressed = await root.commit(async (tx) => {
			const doc = await tx.doc(Replies, root.id);
			const index = doc.replies.findIndex((each) => each.requestId === requestId);
			const found = doc.replies[index];
			if (found === undefined) return false;
			const { pending, sending: _done, ...rest } = copy(found);
			doc.replies[index] = { ...rest, outcome: copy(outcome) as JsonValue };
			if (pending === undefined || !("card" in pending) || pending.text !== "") return false;
			if (outcome.sent !== true) {
				const job = (await tx.doc(Dispatches, root.id)).jobs.find((each) => each.card === pending.card);
				await tx.appendEntry(
					root.id,
					aboutJob(noticeEntry("report", "action", unreminded(job, pending.card, outcome)), cardJob(pending.card)),
				);
			}
			return true;
		}, context);
		if (!pressed) emit({ type: "replied", requestId, outcome });
	}

	type Look = "ready" | "wait" | Extract<ReplyOutcome, { sent: false }>;

	/**
	 * Whether the agent of a text waiting after the no takes input now: a job by the dispatch list, a foreign agent by
	 * the listing. One still shown on the item's prompt has not been seen past it yet, and one working is in the turn
	 * the no is ending; one on another prompt, gone, or ended in error will not take it.
	 */
	async function look(pending: Pending, declined: string): Promise<Look> {
		const status =
			"card" in pending
				? await root.commit(async (tx) => {
						const { job, refused } = await replyTarget(tx, root.id, pending.card);
						return refused === undefined ? job?.status : { refused };
					}, context)
				: (await agents.listForeign()).find(({ id }) => id === pending.foreign)?.status;
		if (status !== undefined && "refused" in status)
			return { sent: false, refusal: "unsent", reason: status.refused, declined };
		if (status === undefined || status.state === "error") return { sent: false, refusal: "gone", declined };
		if (status.state === "idle" || status.state === "done") return "ready";
		if (status.state === "blocked" && status.fingerprint !== pending.fingerprint)
			return { sent: false, refusal: "blocked", declined };
		return "wait";
	}

	const stop = new AbortController();
	const pause = () =>
		new Promise<void>((resolve) => {
			const wake = () => {
				clearTimeout(timer);
				stop.signal.removeEventListener("abort", wake);
				resolve();
			};
			const timer = setTimeout(wake, pollMs);
			stop.signal.addEventListener("abort", wake, { once: true });
		});
	// By requestId, the texts this process is delivering.
	const delivering = new Set<string>();

	/** `finish`, tried again after each failure to record it, until it is recorded or a close stops it. */
	async function told(requestId: string, outcome: ReplyOutcome): Promise<void> {
		for (;;) {
			try {
				return await finish(requestId, outcome);
			} catch (error) {
				if (stop.signal.aborted) return;
				console.error(`[soma] reply ${requestId} after a no, its outcome tried again:`, error);
				await pause();
			}
		}
	}

	/**
	 * Sends the text a reply left waiting after the no once its agent takes input, however long that is, off every
	 * caller's path. The record is `sending` while the prompt may be typing, and back to waiting after a refusal for
	 * being busy, which typed nothing; so a restart that finds it `sending` tells the reply unsure and sends nothing, and
	 * one that finds it waiting goes on waiting. A look at the record or the agent that fails, as a listing the agent side
	 * cannot give, is a wait too: tried again until a close. A close stops the wait; a prompt under way is left to end on
	 * its own.
	 */
	async function deliver(requestId: string): Promise<void> {
		if (delivering.has(requestId)) return;
		delivering.add(requestId);
		try {
			await ready;
			// The `sending` mark this loop last set is known to have typed nothing: a busy refusal whose clearing failed.
			let untyped = false;
			for (;;) {
				if (stop.signal.aborted) return;
				let due: { pending: Pending; declined: string; agent?: string } | undefined;
				try {
					const record = await read(requestId);
					const { pending, declined = "" } = record ?? {};
					if (pending === undefined || record?.outcome !== undefined) return;
					if (record?.sending === true && !untyped)
						return await told(requestId, { sent: false, refusal: "unsure", declined });
					const seen = await look(pending, declined);
					if (seen !== "wait" && seen !== "ready") return await told(requestId, seen);
					if (seen === "ready") {
						const job =
							"card" in pending
								? (await root.commit((tx) => replyTarget(tx, root.id, pending.card), context)).job
								: undefined;
						if ("card" in pending && job === undefined)
							return await told(requestId, { sent: false, refusal: "gone", declined });
						if (stop.signal.aborted) return;
						await change(requestId, (each) => ({ ...each, sending: true }));
						untyped = false;
						due = { pending, declined, ...(job !== undefined && { agent: job.agent }) };
					}
				} catch (error) {
					if (stop.signal.aborted) return;
					console.error(`[soma] reply ${requestId} after a no, looked at again:`, error);
				}
				if (due === undefined) {
					await pause();
					continue;
				}
				const { pending, declined, agent } = due;
				try {
					if (agent !== undefined) await agents.prompt(agent, sentText(pending));
					else if ("foreign" in pending) await agents.promptForeign(pending.foreign, pending.text);
				} catch (error) {
					if (error instanceof PromptRefused && error.busy) {
						untyped = true;
						await change(requestId, ({ sending: _not, ...rest }) => rest).catch((failed: unknown) =>
							console.error(`[soma] reply ${requestId} after a no:`, failed),
						);
						await pause();
						continue;
					}
					if (error instanceof PromptRefused)
						return await told(requestId, { sent: false, refusal: "unsent", reason: error.message, declined });
					console.error("[soma] reply after a no:", error);
					return await told(requestId, { sent: false, refusal: "unsure", declined });
				}
				if ("card" in pending)
					await root
						.commit(async (tx) => {
							if (pending.text !== "") await recordReply(tx, root.id, pending.card, pending.text, HUMAN_TYPED);
							if (pending.remind === true)
								await recordReply(tx, root.id, pending.card, TICKET_REMINDER, TICKET_REMINDED);
						}, context)
						.catch((error: unknown) => console.error("[soma] reply decision:", error));
				return await told(requestId, { sent: true, declined });
			}
		} catch (error) {
			if (!stop.signal.aborted) console.error(`[soma] reply ${requestId} after a no:`, error);
		} finally {
			delivering.delete(requestId);
		}
	}

	/** The no went: the text waits in the reply's record, in one commit, and is delivered from there. */
	async function waiting(requestId: string, declined: string, pending: Pending): Promise<ReplyOutcome> {
		await change(requestId, (record) => ({ ...record, declined, pending }));
		void deliver(requestId);
		return { sent: "pending", declined };
	}

	/**
	 * The human's press on a job's blocked prompt, a button's or a reply's naming it. When the human answers prompts, a
	 * press of a ticket job's option that says no ends the agent's turn there, and the commit of its decision keeps the
	 * ticket rule's reminder waiting in the replies, under a key of its own (`remind:<card>:<fingerprint>:<decision>`,
	 * a press having no requestId), delivered from there as a reply's text is.
	 */
	async function press(card: string, answer: Answer): Promise<HumanAnswerOutcome> {
		const job =
			answerPrompts === "human" ? (await root.commit((tx) => replyTarget(tx, root.id, card), context)).job : undefined;
		const no = ticketNo(job, answer);
		if (no === undefined) return answerJob(agents, commit, root.id, { card, answer, reason: HUMAN_CHOSEN });
		let reminder: string | undefined;
		const outcome = await answerJob(agents, commit, root.id, {
			card,
			answer,
			reason: HUMAN_CHOSEN,
			endTurn: true,
			recorded: async (tx, decision) => {
				reminder = `remind:${card}:${answer.fingerprint}:${decision}`;
				const pending: Pending = { card, fingerprint: answer.fingerprint, text: "", remind: true };
				const doc = await tx.doc(Replies, root.id);
				remember(doc.replies, { requestId: reminder, declined: no.label, pending });
			},
		});
		if (reminder !== undefined) void deliver(reminder);
		return outcome;
	}

	async function toJob(target: PromptChoices, text: string, requestId: string): Promise<ReplyOutcome> {
		const { card, fingerprint, options } = target;
		const named = namedOption(options, text);
		if (named !== undefined) {
			const outcome = await press(card, { option: named.id, fingerprint });
			return outcome.sent ? { sent: true, chose: named.label } : refusalOf(outcome);
		}
		if (isNumber(text)) return { sent: false, refusal: "no_button", buttons: options.length };
		const no = declineOf(options);
		if (no === undefined) return { sent: false, refusal: "no_decline" };
		const { job, refused } = await root.commit((tx) => replyTarget(tx, root.id, card), context);
		if (job === undefined) return { sent: false, refusal: "not_waiting" };
		if (refused !== undefined) return { sent: false, refusal: "unsent", reason: refused };
		// The turn ends at the no, so the text is the next thing the agent sees, on whatever agent side it runs.
		const answer = { option: no.id, fingerprint };
		const pressed = await answerJob(agents, commit, root.id, { card, answer, reason: HUMAN_CHOSEN, endTurn: true });
		if (!pressed.sent) return refusalOf(pressed);
		const remind = answerPrompts === "human" && job.ticket !== undefined;
		return waiting(requestId, no.label, { card, fingerprint, text, ...(remind && { remind: true as const }) });
	}

	async function toForeign(target: ForeignChoices, text: string, requestId: string): Promise<ReplyOutcome> {
		const { key, fingerprint, options } = target;
		const named = namedOption(options, text);
		if (named !== undefined) {
			const outcome = await respondForeign(key, { option: named.id, fingerprint });
			return outcome.sent ? { sent: true, chose: named.label } : refusalOf(outcome);
		}
		if (isNumber(text)) return { sent: false, refusal: "no_button", buttons: options.length };
		const no = declineOf(options);
		if (no === undefined) return { sent: false, refusal: "no_decline" };
		const agent = await foreignOf(key);
		if (agent === undefined) return { sent: false, refusal: "not_waiting" };
		const pressed = await agents.respondForeign(agent.id, { option: no.id, fingerprint }, { endTurn: true });
		if (!pressed.sent) return refusalOf(pressed);
		return waiting(requestId, no.label, { foreign: agent.id, fingerprint, text });
	}

	/**
	 * A job's question, settled with the text in the commit that finds the job waiting on it, as a press settles it; or a
	 * foreign agent's turn-end question, settled in the commit that finds it open, and sent while the agent still waits
	 * on that turn. An approval takes no reply: only a press decides it.
	 */
	async function toQuestion(question: string, text: string): Promise<ReplyOutcome> {
		type Claimed = { foreign: ForeignTurn } | { card: string; agent: string } | "press_only" | undefined;
		const claimed = await root.commit(async (tx): Promise<Claimed> => {
			const doc = await tx.doc(Questions, root.id);
			// Own keys only: an id such as __proto__ or toString would otherwise find the prototype's.
			const asked: Asked | undefined = Object.hasOwn(doc.questions, question) ? doc.questions[question] : undefined;
			if (asked === undefined || answered(asked)) return undefined;
			if (asked.approval !== undefined) return "press_only";
			const { job, foreign } = asked;
			if (foreign !== undefined) {
				if (asked.closed === true) return undefined;
				doc.questions[question] = { ...copy(asked), replied: text };
				return { foreign: copy(foreign) };
			}
			if (job === undefined) return undefined;
			const found = (await tx.doc(Dispatches, root.id)).jobs.find((each) => each.card === job.card);
			if (found === undefined || !awaitsAnswer(found, job)) return undefined;
			doc.questions[question] = { ...copy(asked), replied: text };
			return { card: found.card, agent: found.agent };
		}, context);
		if (claimed === undefined) return { sent: false, refusal: "not_waiting" };
		if (claimed === "press_only") return { sent: false, refusal: "press_only" };
		const sent =
			"foreign" in claimed
				? await promptTurn(question, claimed.foreign, text)
				: await promptJob(question, claimed.card, claimed.agent, text, HUMAN_TYPED);
		if (sent === undefined) {
			const label = [...text].length <= SAID_LABEL ? text : `${[...text].slice(0, SAID_LABEL - 1).join("")}…`;
			emit({ type: "said", question, label });
			return { sent: true };
		}
		if (sent.said || sent.refusal === "not_waiting") return { sent: false, refusal: "not_waiting" };
		if (sent.refusal === "unsent") return { sent: false, refusal: "unsent", reason: sent.reason };
		return { sent: false, refusal: "unsure" };
	}

	/** Claims `requestId` before anything is sent: none on its first delivery, else what the first one recorded. */
	const claim = (requestId: string) =>
		root.commit(async (tx) => {
			const doc = await tx.doc(Replies, root.id);
			const found = doc.replies.find((each) => each.requestId === requestId);
			if (found !== undefined) return copy(found);
			remember(doc.replies, { requestId });
			return undefined;
		}, context);

	/**
	 * `HumanPort.reply`. Claimed under its requestId before anything is sent, so a reply delivered again after a restart
	 * returns the outcome the first one recorded, or `pending` while its text waits, delivered from the record, or, when
	 * the first one was cut short before it recorded either, is unsure, and sends nothing in any case.
	 */
	async function reply(target: ReplyTarget, typed: string, requestId: string): Promise<ReplyOutcome> {
		const text = typed.trim();
		const first = await claim(requestId);
		if (first !== undefined) {
			const declined = first.declined === undefined ? {} : { declined: first.declined };
			if (first.outcome !== undefined) return first.outcome as ReplyOutcome;
			if (first.pending !== undefined && first.declined !== undefined) {
				void deliver(requestId);
				return { sent: "pending", declined: first.declined };
			}
			return { sent: false, refusal: "unsure", ...declined };
		}
		let outcome: ReplyOutcome;
		try {
			outcome =
				"question" in target
					? await toQuestion(target.question, text)
					: "key" in target
						? await toForeign(target, text, requestId)
						: await toJob(target, text, requestId);
		} catch (error) {
			console.error("[soma] reply to an item:", error);
			const declined = await root
				.commit(
					async (tx) => (await tx.doc(Replies, root.id)).replies.find((each) => each.requestId === requestId)?.declined,
					context,
				)
				.catch(() => undefined);
			outcome = { sent: false, refusal: "unsure", ...(declined !== undefined && { declined }) };
		}
		if (outcome.sent === "pending") return outcome;
		await change(requestId, (record) => ({ ...record, outcome: copy(outcome) as JsonValue })).catch((error: unknown) =>
			console.error("[soma] reply outcome:", error),
		);
		return outcome;
	}

	/**
	 * Sends `text` to the agent of the job `key` names as its next prompt, while it is between turns: a dispatched job's
	 * as the `reply` tool does, recorded on it as the human's text, and a foreign agent's as `foreign_prompt` does. One
	 * the dispatch list or the listing shows working or on a prompt gets nothing; any other is left to the agent side,
	 * which types only into one idle or done and refuses the rest before typing, a refusal for being busy meaning a turn
	 * began since the look.
	 */
	async function toAgent(key: string, text: string): Promise<PromptOutcome> {
		const [, shape, id = ""] = /^(card|foreign):(.+)$/s.exec(key) ?? [];
		let status: AgentState | undefined;
		let send: () => Promise<void>;
		try {
			if (shape === "card") {
				const { job, refused } = await commit((tx) => replyTarget(tx, root.id, id));
				if (job === undefined) return { sent: false, refusal: "gone" };
				if (refused !== undefined) return { sent: false, refusal: "unsent", reason: refused };
				status = job.status;
				send = () => agents.prompt(job.agent, text);
			} else if (shape === "foreign") {
				const agent = (await agents.listForeign()).find((each) => each.id === id);
				if (agent === undefined) return { sent: false, refusal: "gone" };
				status = agent.status;
				send = () => agents.promptForeign(id, text);
			} else return { sent: false, refusal: "gone" };
		} catch (error) {
			// The look failed: nothing was typed.
			return { sent: false, refusal: "unsent", reason: error instanceof Error ? error.message : String(error) };
		}
		if (status?.state === "working") return { sent: false, refusal: "working" };
		if (status?.state === "blocked") return { sent: false, refusal: "blocked" };
		try {
			await send();
		} catch (error) {
			if (error instanceof PromptRefused)
				return error.busy
					? { sent: false, refusal: "working" }
					: { sent: false, refusal: "unsent", reason: error.message };
			console.error(`[soma] prompt of ${key} with the human's text:`, error);
			return { sent: false, refusal: "unsure" };
		}
		if (shape === "card")
			await commit((tx) => recordReply(tx, root.id, id, text, HUMAN_TYPED))
				// The text went: a lost record must not read as a send that failed.
				.catch((error: unknown) => console.error("[soma] reply decision:", error));
		return { sent: true };
	}

	/**
	 * `HumanPort.prompt`. Claimed under its requestId before anything is sent, as a reply is, so a text delivered again
	 * after a restart returns the outcome the first one recorded, or, when the first one was cut short before it did, is
	 * unsure, and sends nothing in either case. Nothing waits: an agent busy now is told so, and the text is dropped.
	 */
	async function prompt(key: string, typed: string, requestId: string): Promise<PromptOutcome> {
		const first = await claim(requestId);
		if (first !== undefined) return (first.outcome as PromptOutcome | undefined) ?? { sent: false, refusal: "unsure" };
		let outcome: PromptOutcome;
		try {
			outcome = await toAgent(key, typed.trim());
		} catch (error) {
			console.error("[soma] prompt of a job's agent:", error);
			outcome = { sent: false, refusal: "unsure" };
		}
		await change(requestId, (record) => ({ ...record, outcome: copy(outcome) as JsonValue })).catch((error: unknown) =>
			console.error("[soma] prompt outcome:", error),
		);
		return outcome;
	}

	/** Delivers every text a restart left waiting in the doc, each once the job statuses are caught up (`ready`). */
	async function resume(): Promise<void> {
		const left = await root.commit(
			async (tx) =>
				(await tx.doc(Replies, root.id)).replies
					.filter((each) => each.pending !== undefined && each.outcome === undefined)
					.map((each) => each.requestId),
			context,
		);
		for (const requestId of left) void deliver(requestId);
	}

	return {
		press,
		promptJob,
		promptTurn,
		respondForeign,
		reply,
		prompt,
		resume,
		/** Stops every wait; a prompt under way ends on its own, and its record tells the next start. */
		close: () => stop.abort(),
	};
}
