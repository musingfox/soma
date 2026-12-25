import { createHash } from "node:crypto";
import type { AgentState, Choice } from "../../ports/agent.ts";
import type { HandedOver } from "./dispatch.ts";
import { optionsRefusal } from "./options.ts";

/**
 * By foreign agent id, the prompt last told to the human, until a status other than blocked is seen for that agent: the
 * same prompt observed again is not told twice. The one rule `Job.handedOver` keeps for a job.
 */
export type Told = Record<string, HandedOver>;

/** push: tell the human of the prompt on screen. forget: the agent is past the prompt it was told of. */
export type ForeignAction = "none" | "push" | "forget";

/**
 * Folds one observation of a foreign agent into what was told of it (ARCHITECTURE.md "Foreign agents"). A blocked
 * agent is pushed only while the human is not looking at its pane, and only for a prompt other than the one told; one
 * the human is looking at is left untold, so it is pushed if they look away while it waits. Any other status, and
 * another prompt seen while looked at, forgets the prompt told, so the agent's next block is a new one.
 */
export function observeForeign(told: HandedOver | undefined, status: AgentState, watched: boolean): ForeignAction {
	if (status.state !== "blocked") return told === undefined ? "none" : "forget";
	if (told !== undefined && samePrompt(told, status)) return "none";
	// Another prompt than the one told, looked at: the agent is past the one told, so it is forgotten, and a pending push
	// for it (`escalation`) is dropped as for any answered prompt.
	if (watched) return told === undefined ? "none" : "forget";
	return "push";
}

/** Whether a blocked status shows the prompt that was told: the same fingerprint and the same screen text. */
export function samePrompt(
	told: HandedOver,
	status: { readonly fingerprint?: string; readonly msg?: string },
): boolean {
	return told.fingerprint === status.fingerprint && told.msg === status.msg;
}

/** What `Told` keeps of a blocked status, without undefined members: it is stored as JSON. */
export function toldOf(status: Extract<AgentState, { state: "blocked" }>): HandedOver {
	const { fingerprint, msg } = status;
	return { ...(fingerprint === undefined ? {} : { fingerprint }), ...(msg === undefined ? {} : { msg }) };
}

type Blocked = Extract<AgentState, { state: "blocked" }>;

/**
 * The short key a decision item names its foreign agent by (`ForeignChoices.key`), so a button's data stays within
 * Telegram's 64 bytes where the id, `block:<uuid>`, would not; the core finds the agent whose id gives it.
 */
export const foreignKey = (id: string) => createHash("sha256").update(id, "utf8").digest("hex").slice(0, 12);

/** The option of a blocked prompt to recommend to the human, by its id, and why. */
export type Recommendation = { readonly option: string; readonly reason: string };

/**
 * What the judgement of a blocked prompt reads: where the agent is, what it last said, the prompt, and for a job the repo
 * it was dispatched into and any rule it works under.
 */
export type JudgementInput = {
	/** How the item names the agent. */
	readonly where: string;
	readonly cwd?: string;
	/** A job's repo, of which its agent runs in a worktree, when its working directory is not known. */
	readonly repo?: string;
	/** A rule the agent works under, which the recommendation must keep (`TICKET_RULE`). */
	readonly rule?: string;
	readonly kind: Blocked["kind"];
	readonly screen: string;
	readonly options: readonly Choice[];
	/** The agent's last assistant reply, when its transcript could be read. */
	readonly lastReply?: string;
};

/**
 * Asks the model to judge a blocked foreign prompt and resolves to its text, which `parseJudgement` reads. It only
 * recommends: whatever it returns reaches the human's item and nothing else, and it can act on no agent.
 */
export type Judge = (input: JudgementInput, signal: AbortSignal) => Promise<string>;

/**
 * A ticket job's rule: its brief forbids code changes in prose only, and its permission prompt is where soma can hold it
 * to that.
 */
export const TICKET_RULE =
	"This is a ticket job: its agent must only write one task card in the vault, and change no code. An Edit or Write " +
	"of any file outside the vault, and any command that changes code, commits or dispatches, should be refused: the " +
	"option that says no.";

// Room for the two sentences the prompt asks for; a longer reason is not the answer asked for.
export const REASON_LIMIT = 200;
// The screen and the reply as the judgement reads them, past which their start is cut: their end is what matters.
const SCREEN_LIMIT = 3_000;
const REPLY_LIMIT = 2_000;

const tail = (text: string, limit: number) => (text.length > limit ? `…${text.slice(-limit)}` : text);

/** The judgement's instructions and its one user message. */
export function judgementPrompt({ where, cwd, repo, rule, kind, screen, options, lastReply }: JudgementInput): {
	system: string;
	user: string;
} {
	const system = [
		"A coding agent (Claude Code) running in a terminal is stopped on a prompt and waits for a human.",
		"You advise that human: recommend the one option they should pick, from the options listed.",
		"You cannot answer the prompt or act on the agent; the human decides.",
		"Judge from what the agent was doing and what the prompt asks: favour what is plainly part of its task and",
		"harmless, and decline what is destructive, irreversible, outside its task or unclear.",
		'Reply with one JSON object and nothing else: {"option": "<the option\'s id>", "reason": "<why>"}.',
		"Write the reason in Traditional Chinese (繁體中文), never in English: one or two short sentences, at most 80",
		"characters, for the human to read at a glance.",
		'For example, on a prompt to delete a directory: {"option": "3", "reason": "這會刪掉整個目錄且無法復原，不是它的任務該做的事。"}',
	].join(" ");
	const user = [
		`Agent: ${where}`,
		...(cwd === undefined ? [] : [`Working directory: ${cwd}`]),
		...(repo === undefined ? [] : [`Repository: ${repo} (the agent works in a worktree of it)`]),
		...(rule === undefined ? [] : [`The agent's rule, which your recommendation must keep: ${rule}`]),
		`Prompt kind: ${kind}`,
		...(lastReply === undefined || lastReply.trim() === ""
			? ["The agent's last reply could not be read."]
			: ["The agent's last reply before the prompt:", "<<<", tail(lastReply.trim(), REPLY_LIMIT), ">>>"]),
		"The screen:",
		"<<<",
		tail(screen, SCREEN_LIMIT),
		">>>",
		"Options:",
		...options.map(({ id, label }) => `${id}: ${label}`),
	].join("\n");
	return { system, user };
}

/**
 * The first JSON value the text holds from its first `{`: the shortest piece from there up to a `}` that parses, so
 * words after the object, braces included, or a second object do not spoil it. Undefined when no piece parses.
 */
function firstJsonObject(text: string): unknown {
	const start = text.indexOf("{");
	if (start === -1) return undefined;
	for (let end = text.indexOf("}", start); end !== -1; end = text.indexOf("}", end + 1)) {
		try {
			return JSON.parse(text.slice(start, end + 1));
		} catch {}
	}
	return undefined;
}

/**
 * The recommendation the model's text gives: the first JSON object in it, naming one of `options` by its id and a
 * reason in Chinese of at most `REASON_LIMIT` characters, its whitespace collapsed to single spaces. Anything else is
 * no recommendation.
 */
export function parseJudgement(text: string, options: readonly Choice[]): Recommendation | undefined {
	const value = firstJsonObject(text);
	if (typeof value !== "object" || value === null) return undefined;
	const { option, reason } = value as Record<string, unknown>;
	const id = typeof option === "number" ? String(option) : option;
	if (typeof id !== "string" || !options.some((each) => each.id === id)) return undefined;
	if (typeof reason !== "string") return undefined;
	// On one line, so a reason cannot draw lines of its own into the item.
	const said = reason.replace(/\s+/g, " ").trim();
	return !/\p{Script=Han}/u.test(said) || said.length > REASON_LIMIT ? undefined : { option: id, reason: said };
}

export const RECOMMENDED = "建議：";

/**
 * The options in the order a decision item offers them: the recommended one first, its label marked, then the others
 * in screen order. A recommendation naming no option on screen recommends none.
 */
export function offered(options: readonly Choice[], recommendation: Recommendation | undefined): Choice[] {
	const chosen = options.find((option) => option.id === recommendation?.option);
	if (chosen === undefined) return [...options];
	return [{ id: chosen.id, label: `${RECOMMENDED}${chosen.label}` }, ...options.filter((option) => option !== chosen)];
}

/** A foreign agent's turn end, by the agent's id and the id of the last record its transcript ended the turn on. */
export type ForeignTurn = { readonly id: string; readonly reply: string };

/** What the judgement of a foreign agent's turn end reads: where the agent is, and the reply it ended the turn on. */
export type TurnInput = {
	/** How the item names the agent. */
	readonly where: string;
	readonly cwd?: string;
	readonly reply: string;
};

/**
 * Asks the model whether a foreign agent's last reply asks the human anything, and resolves to its text, which
 * `parseTurn` reads. It only recommends: soma answers nothing for the human.
 */
export type TurnJudge = (input: TurnInput, signal: AbortSignal) => Promise<string>;

/** What a reply that asks the human something asks, the answer soma recommends and why, and its choices if it offers some. */
export type TurnQuestion = {
	readonly question: string;
	readonly answer: string;
	readonly reason: string;
	/** The choices the reply offers, each the text to send the agent to pick it; none when it offers none. */
	readonly options: readonly string[];
};

// What the reply asks, in one line; past it the summary is not the one asked for.
export const QUESTION_LIMIT = 200;
// The answer the human would send the agent: a few sentences at most.
export const ANSWER_LIMIT = 500;

/** The turn-end judgement's instructions and its one user message. */
export function turnPrompt({ where, cwd, reply }: TurnInput): { system: string; user: string } {
	const system = [
		"A coding agent (Claude Code) running in a terminal just ended a turn with the reply below, and waits for a human.",
		"Decide whether the reply asks the human anything: a question, a decision, a confirmation or a choice they must",
		"give before the agent can go on. A report of work done, a summary or an offer of further help asks nothing.",
		'If it asks nothing, reply with exactly {"asks": false}.',
		"If it asks something, you advise the human: you cannot answer the agent; the human decides. Reply with one JSON",
		'object and nothing else: {"asks": true, "question": "<what it asks>", "answer": "<the answer you recommend>",',
		'"reason": "<why>", "options": ["<choice>", ...]}.',
		"Write the question and the reason in Traditional Chinese (繁體中文), never in English: the question in one",
		"sentence, the reason in one or two short sentences of at most 80 characters, for the human to read at a glance.",
		"Write the answer as the human would send it to the agent, in the reply's language, a sentence or two at most.",
		"options: only when the reply offers a closed set of choices, 2 to 4 of them, each at most 40 characters, written",
		"as the text to send the agent to pick it (keep its number or name); otherwise []. When there are options, the",
		"answer is one of them, word for word.",
		'For example: {"asks": true, "question": "要刪掉舊的 migration 檔，還是保留？", "answer": "2. 保留", "reason":',
		'"舊檔還有其他分支在用，刪掉會壞掉。", "options": ["1. 刪掉", "2. 保留"]}',
	].join(" ");
	const user = [
		`Agent: ${where}`,
		...(cwd === undefined ? [] : [`Working directory: ${cwd}`]),
		"The agent's last reply:",
		"<<<",
		tail(reply.trim(), REPLY_LIMIT),
		">>>",
	].join("\n");
	return { system, user };
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * What the model's text says of a turn end: `"none"` when the first JSON object in it says the reply asks nothing; a
 * `TurnQuestion` when it says it asks, with a question and a reason in Chinese, the reason at most `REASON_LIMIT`
 * characters, and an answer, each on one line; undefined for anything else. Options that `optionsRefusal` refuses are
 * dropped, leaving the question with none.
 */
export function parseTurn(text: string): TurnQuestion | "none" | undefined {
	const value = firstJsonObject(text);
	if (typeof value !== "object" || value === null) return undefined;
	const { asks, question, answer, reason, options } = value as Record<string, unknown>;
	if (asks === false) return "none";
	if (asks !== true || typeof question !== "string" || typeof answer !== "string" || typeof reason !== "string")
		return undefined;
	const [asked, answered, why] = [oneLine(question), oneLine(answer), oneLine(reason)];
	const han = /\p{Script=Han}/u;
	if (!han.test(asked) || asked.length > QUESTION_LIMIT) return undefined;
	if (answered === "" || answered.length > ANSWER_LIMIT) return undefined;
	if (!han.test(why) || why.length > REASON_LIMIT) return undefined;
	const labels =
		Array.isArray(options) && options.every((each) => typeof each === "string") ? options.map(oneLine) : [];
	return {
		question: asked,
		answer: answered,
		reason: why,
		options: labels.length === 0 || optionsRefusal(labels) !== undefined ? [] : labels,
	};
}
