import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { type Conversation, defineDoc, type Tx } from "@earendil-works/pi-durable";
import { type AgentPort, type Answer, PromptRefused } from "../ports/agent.ts";
import type {
	ForeignChoices,
	HumanAnswerOutcome,
	PromptChoices,
	ReplyOutcome,
	ReplyTarget,
	SaidOutcome,
	SomaEvent,
} from "../ports/human.ts";
import { awaitsAnswer, HUMAN_CHOSEN, HUMAN_TYPED } from "./domain/dispatch.ts";
import { foreignKey } from "./domain/foreign.ts";
import { declineOf, isNumber, namedOption } from "./domain/reply.ts";
import { type Asked, answered, Questions } from "./extensions/ask/index.ts";
import { answerJob, Dispatches, recordReply, replyTarget } from "./extensions/dispatch/index.ts";

type Stored = { requestId: string; declined?: string; outcome?: JsonValue };

/**
 * The replies to items, by the requestId of the message that carried each: claimed before anything goes to an agent,
 * with the option that says no once it went, and the outcome once known. The newest `REPLIES_KEPT` are kept.
 */
export const Replies = defineDoc<{ replies: Stored[] }>({
	kind: "soma.replies",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ replies: [] }),
	checkpointWhen: () => false,
});

/** An update is delivered again only while it is among the last few unconfirmed; these many replies are far more. */
export const REPLIES_KEPT = 200;
/** How long a text waits, after the no, for the agent to take input: rex's claude takes it at once, ACP's once its turn ends. */
export const REPLY_WAIT_MS = 60_000;
const REPLY_POLL_MS = 1_000;
/** How much of a reply's text the `said` event settles a question's buttons with. */
const SAID_LABEL = 40;

export interface ReplyOptions {
	readonly root: Conversation;
	readonly context: Context;
	readonly agents: Pick<AgentPort, "respond" | "prompt" | "listForeign" | "respondForeign" | "promptForeign">;
	readonly emit: (event: SomaEvent) => void;
	readonly waitMs?: number;
	readonly pollMs?: number;
}

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** A respond's refusal as a reply's: a prompt answered, changed or gone, or an agent gone, no longer waits. */
function refusalOf(outcome: Extract<HumanAnswerOutcome, { sent: false }>): ReplyOutcome {
	const { refusal } = outcome;
	if (refusal === "auth" || refusal === "unreadable") return { sent: false, refusal };
	return { sent: false, refusal: "not_waiting" };
}

/** What a send that ended `sent` says of a reply after the no `declined`, when one went. */
type Sent = { readonly sent: true } | Extract<ReplyOutcome, { sent: false; refusal: "busy" | "unsent" | "unsure" }>;

/**
 * The paths a human's answer takes to an agent without a model round, other than a press on a blocked prompt: a press
 * on a job's question, and a reply to an item's message (`HumanPort.say`, `HumanPort.reply`).
 */
export function replies({ root, context, agents, emit, waitMs = REPLY_WAIT_MS, pollMs = REPLY_POLL_MS }: ReplyOptions) {
	const commit = <T>(change: (tx: Tx) => Promise<T>) => root.commit(change, context);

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
			await root.commit(async (tx) => {
				const doc = await tx.doc(Questions, root.id);
				const asked = doc.questions[question];
				if (asked === undefined) return;
				const { said: _unsaid, replied: _unreplied, ...rest } = copy(asked);
				doc.questions[question] = rest;
			}, context);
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

	/** The foreign agent a decision item's key names now, by the listing. */
	const foreignOf = async (key: string) => (await agents.listForeign()).find(({ id }) => foreignKey(id) === key);

	/** As `HumanPort.respondForeign`: a key no agent listed now gives is refused before anything is sent. */
	const respondForeign = async (key: string, answer: Answer): Promise<HumanAnswerOutcome> => {
		const agent = await foreignOf(key);
		if (agent === undefined) return { sent: false, refusal: "gone" };
		return agents.respondForeign(agent.id, answer);
	};

	/**
	 * Sends a text once the agent takes input: a refusal for being busy, which typed nothing, is tried again every
	 * `pollMs` until `waitMs` passed. Any other refusal is final, and a failure may have typed some of it.
	 */
	async function whenTaken(send: () => Promise<void>, declined: string): Promise<Sent> {
		const until = Date.now() + waitMs;
		for (;;) {
			try {
				await send();
				return { sent: true };
			} catch (error) {
				if (!(error instanceof PromptRefused)) {
					console.error("[soma] reply after a no:", error);
					return { sent: false, refusal: "unsure", declined };
				}
				if (!error.busy) return { sent: false, refusal: "unsent", reason: error.message, declined };
				if (Date.now() >= until) return { sent: false, refusal: "busy", declined };
			}
			await new Promise((resolve) => setTimeout(resolve, pollMs));
		}
	}

	/** Keeps on the reply's record that the option that says no went, so a reply delivered again can say so. */
	const noted = (requestId: string, declined: string) =>
		root.commit(async (tx) => {
			const doc = await tx.doc(Replies, root.id);
			const index = doc.replies.findIndex((each) => each.requestId === requestId);
			const found = doc.replies[index];
			if (found !== undefined) doc.replies[index] = { ...copy(found), declined };
		}, context);

	async function toJob(target: PromptChoices, text: string, requestId: string): Promise<ReplyOutcome> {
		const { card, fingerprint, options } = target;
		const named = namedOption(options, text);
		if (named !== undefined) {
			const answer = { option: named.id, fingerprint };
			const outcome = await answerJob(agents, commit, root.id, { card, answer, reason: HUMAN_CHOSEN });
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
		await noted(requestId, no.label);
		const sent = await whenTaken(() => agents.prompt(job.agent, text), no.label);
		if (!sent.sent) return sent;
		await root
			.commit((tx) => recordReply(tx, root.id, card, text, HUMAN_TYPED), context)
			.catch((error: unknown) => console.error("[soma] reply decision:", error));
		return { sent: true, declined: no.label };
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
		await noted(requestId, no.label);
		const sent = await whenTaken(() => agents.promptForeign(agent.id, text), no.label);
		return sent.sent ? { sent: true, declined: no.label } : sent;
	}

	/** A job's question, settled with the text in the commit that finds the job waiting on it, as a press settles it. */
	async function toQuestion(question: string, text: string): Promise<ReplyOutcome> {
		const claimed = await root.commit(async (tx) => {
			const doc = await tx.doc(Questions, root.id);
			// Own keys only: an id such as __proto__ or toString would otherwise find the prototype's.
			const asked: Asked | undefined = Object.hasOwn(doc.questions, question) ? doc.questions[question] : undefined;
			if (asked?.job === undefined || answered(asked)) return undefined;
			const { job } = asked;
			const found = (await tx.doc(Dispatches, root.id)).jobs.find((each) => each.card === job.card);
			if (found === undefined || !awaitsAnswer(found, job)) return undefined;
			doc.questions[question] = { ...copy(asked), replied: text };
			return { card: found.card, agent: found.agent };
		}, context);
		if (claimed === undefined) return { sent: false, refusal: "not_waiting" };
		const sent = await promptJob(question, claimed.card, claimed.agent, text, HUMAN_TYPED);
		if (sent === undefined) {
			const label = [...text].length <= SAID_LABEL ? text : `${[...text].slice(0, SAID_LABEL - 1).join("")}…`;
			emit({ type: "said", question, label });
			return { sent: true };
		}
		if (sent.said || sent.refusal === "not_waiting") return { sent: false, refusal: "not_waiting" };
		if (sent.refusal === "unsent") return { sent: false, refusal: "unsent", reason: sent.reason };
		return { sent: false, refusal: "unsure" };
	}

	/**
	 * `HumanPort.reply`. Claimed under its requestId before anything is sent, so a reply delivered again after a restart
	 * returns the outcome the first one recorded, or, when the first one was cut short before it recorded one, is unsure,
	 * and sends nothing either way.
	 */
	async function reply(target: ReplyTarget, typed: string, requestId: string): Promise<ReplyOutcome> {
		const text = typed.trim();
		const first = await root.commit(async (tx) => {
			const doc = await tx.doc(Replies, root.id);
			const found = doc.replies.find((each) => each.requestId === requestId);
			if (found !== undefined) return copy(found);
			doc.replies = [...doc.replies.slice(-(REPLIES_KEPT - 1)), { requestId }];
			return undefined;
		}, context);
		if (first !== undefined) {
			const declined = first.declined === undefined ? {} : { declined: first.declined };
			return (first.outcome as ReplyOutcome | undefined) ?? { sent: false, refusal: "unsure", ...declined };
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
		await root
			.commit(async (tx) => {
				const doc = await tx.doc(Replies, root.id);
				const index = doc.replies.findIndex((each) => each.requestId === requestId);
				const found = doc.replies[index];
				if (found !== undefined) doc.replies[index] = { ...copy(found), outcome: copy(outcome) as JsonValue };
			}, context)
			.catch((error: unknown) => console.error("[soma] reply outcome:", error));
		return outcome;
	}

	return { promptJob, respondForeign, reply };
}
