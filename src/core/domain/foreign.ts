import { createHash } from "node:crypto";
import type { AgentState, Choice } from "../../ports/agent.ts";
import type { HandedOver } from "./dispatch.ts";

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
 * The recommendation the model's text gives: the first JSON object in it, naming one of `options` by its id and a
 * reason in Chinese of at most `REASON_LIMIT` characters, its whitespace collapsed to single spaces. Anything else is
 * no recommendation.
 */
export function parseJudgement(text: string, options: readonly Choice[]): Recommendation | undefined {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start === -1 || end < start) return undefined;
	let value: unknown;
	try {
		value = JSON.parse(text.slice(start, end + 1));
	} catch {
		return undefined;
	}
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
