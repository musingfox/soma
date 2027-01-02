import type { AgentState, Answer, AnswerOutcome, Choice } from "./agent.ts";

/** A picture fitted to what soma's model takes (`HumanPort.fitPicture`): its bytes in base64, and their type. */
export type Picture = { readonly data: string; readonly mimeType: string };

/**
 * The entry kinds the interfaces submit the human's inputs under. Closed, so what host code submits under a kind of its
 * own, or under none, is never taken for the human's words.
 */
export const INTERFACE_KINDS = ["chat.telegram", "chat.terminal", "chat.web"] as const;
export type InterfaceKind = (typeof INTERFACE_KINDS)[number];

export interface HumanInput {
	readonly content: string;
	readonly entry: { readonly kind: InterfaceKind; readonly data?: unknown };
	readonly requestId: string;
	/** A picture the human sent with `content`, as `HumanPort.fitPicture` gave it; `content` is then its caption. */
	readonly picture?: Picture;
}

/** What a human's input names besides its words: where it came from, and its requestId. */
type InputOf = Omit<HumanInput, "content" | "picture">;

// ARCHITECTURE.md: the core notifies when it needs the human (a question) or has a report ready.
export type NoticeKind = "question" | "report";

/**
 * What a push the core starts is about, which each interface's policy is set by (ARCHITECTURE.md "Whom to push to"):
 * `action` waits on the human, `outcome` is how a piece of work ended, `ambient` is what soma did on its own.
 */
export const MESSAGE_CLASSES = ["action", "outcome", "ambient"] as const;
export type MessageClass = (typeof MESSAGE_CLASSES)[number];

/** What one client does with a push: ring, show it without a sound, or not show it (it stays in the history). */
export type Delivery = "ring" | "quiet" | "log";

/** A blocked prompt handed to the human with everything a client needs to offer its options. */
export type PromptChoices = { readonly card: string; readonly fingerprint: string; readonly options: Choice[] };

/**
 * A question with a few options that names no card: a press means "the human said this option", through
 * `HumanPort.say`. Asked by soma's model, the option is submitted as the human's input. Listed by a job's agent at the
 * end of its 需要你 reply, it names the job's card in `job`, and the option goes to that agent as its next prompt. A job's
 * 需要你 reply that lists none is a question of the job too, with no options, so a reply to it can be checked against
 * the job's turn. A foreign agent's turn end that asks the human names the agent's `ForeignChoices.key` in
 * `foreignAgent`, and is answered as a job's question is, the option or the reply going to that agent as its next
 * prompt; its options are in the order to offer them, the recommended one first, its label marked. An approval of an MCP
 * call names the tool in `approval`; only a press answers it, and no reply.
 */
export type SaidChoices = {
	readonly question: string;
	readonly options: Choice[];
	readonly job?: string;
	readonly foreignAgent?: string;
	readonly approval?: string;
};

/**
 * A foreign agent's blocked prompt handed to the human as a decision item: `foreign` is the agent's id, and `key` the
 * short handle `HumanPort.respondForeign` takes for it, which fits where a button's data is short. The options are in
 * the order to offer them: the recommended one first, its label marked, the others in screen order.
 */
export type ForeignChoices = {
	readonly foreign: string;
	readonly key: string;
	readonly fingerprint: string;
	readonly options: Choice[];
};

/**
 * The offer the report of a hand-off job's turn carries when soma gives the job's session back after it: its one option
 * opens that session again in a window of soma's rex hangar, through `HumanPort.reopen`. `reopen` is the job's card and
 * `turn` the short handle of the reported turn, which names the offer alone and fits where a button's data is short,
 * however long the card. A report, not an item: no reply answers it.
 */
export type ReopenChoices = { readonly reopen: string; readonly turn: string; readonly options: Choice[] };

export type Choices = PromptChoices | SaidChoices | ForeignChoices | ReopenChoices;

export const isPrompt = (choices: Choices): choices is PromptChoices => "card" in choices;
export const isForeignPrompt = (choices: Choices): choices is ForeignChoices => "foreign" in choices;
export const isSaid = (choices: Choices): choices is SaidChoices => "question" in choices;
export const isReopen = (choices: Choices): choices is ReopenChoices => "reopen" in choices;

/**
 * What a reply the human writes to an item's message answers, as the client keeps it with the message: a job's or a
 * foreign agent's blocked prompt, its options in the order the message shows its buttons, or a job's 需要你 question or
 * a foreign agent's turn end that asks, or an approval, which refuses every reply (`press_only`).
 */
export type ReplyTarget = PromptChoices | ForeignChoices | { readonly question: string };

/** What a reply to the message of a notice with `choices` answers; none for a question soma's model asked, or none. */
export function replyTarget(choices: Choices | undefined): ReplyTarget | undefined {
	if (choices === undefined || isReopen(choices)) return undefined;
	if (!isSaid(choices)) return choices;
	return choices.job === undefined && choices.foreignAgent === undefined && choices.approval === undefined
		? undefined
		: { question: choices.question };
}

/**
 * The items an agent still waits on the human for, which an interface may still take an answer to: each job's blocked
 * prompt by its card and fingerprint, each foreign agent's prompt told to the human by its key and fingerprint, and the
 * questions of jobs and of foreign agents' turn ends whose agent still waits on that turn, and the approvals not pressed
 * yet. An item an interface shows that is not among them is settled there.
 */
export type OpenItems = {
	readonly prompts: readonly { readonly card: string; readonly fingerprint: string }[];
	readonly foreign: readonly { readonly key: string; readonly fingerprint: string }[];
	readonly questions: readonly string[];
};

/** Whether the item a reply to `target` answers is among `open`. */
export function itemOpen(open: OpenItems, target: ReplyTarget): boolean {
	if ("question" in target) return open.questions.includes(target.question);
	if ("key" in target)
		return open.foreign.some(({ key, fingerprint }) => key === target.key && fingerprint === target.fingerprint);
	return open.prompts.some(({ card, fingerprint }) => card === target.card && fingerprint === target.fingerprint);
}

/** Names the item `target` answers, as `OpenItems` tells it apart from the others. */
export function itemKey(target: ReplyTarget): string {
	if ("question" in target) return JSON.stringify(["question", target.question]);
	if ("key" in target) return JSON.stringify(["foreign", target.key, target.fingerprint]);
	return JSON.stringify(["prompt", target.card, target.fingerprint]);
}

/**
 * What became of a reply to an item. `chose`: the text named one of the prompt's buttons, and it was pressed. `declined`:
 * the prompt's option that says no went first, and the text after it, when it went. `pending`: the no went, and the text
 * waits for the agent to take input; the reply's final outcome comes later, as a `replied` event. `not_waiting`: the
 * agent no longer waits on the item, so nothing was sent. `no_button`: the text is a number that is no button's
 * position, the item having `buttons` of them, so nothing was sent. `no_decline`: the text named no button and the
 * prompt has no option that says no, so nothing was sent. `blocked`: after the no the agent stopped on another prompt
 * instead of taking input, and `gone`: it went away, so the text was not sent. `unsent`: the agent side refused the
 * text before typing anything, for `reason`. `unsure`: sending failed after some of it may have reached the agent, or a
 * restart found it may have gone. `press_only`: the item is an approval, which only a press answers, so nothing was
 * sent and it still waits.
 */
export type ReplyOutcome =
	| { readonly sent: true; readonly chose: string }
	| { readonly sent: true; readonly declined?: string }
	| { readonly sent: "pending"; readonly declined: string }
	| { readonly sent: false; readonly refusal: "not_waiting" | "no_decline" | "auth" | "unreadable" | "press_only" }
	| { readonly sent: false; readonly refusal: "no_button"; readonly buttons: number }
	| { readonly sent: false; readonly refusal: "blocked" | "gone"; readonly declined: string }
	| { readonly sent: false; readonly refusal: "unsent"; readonly reason: string; readonly declined?: string }
	| { readonly sent: false; readonly refusal: "unsure"; readonly declined?: string };

/**
 * What became of a text the human typed for a job, sent to its agent as its next prompt with no item to answer
 * (`HumanPort.prompt`). `working`: the agent is in a turn, and `blocked`: it waits on a prompt, which the human answers
 * with its buttons first; nothing was sent, and nothing is kept to send later. `gone`: the job has no agent now: no job
 * has that card, or no foreign agent that id. `unsent`: the agent side refused the text before typing anything, for
 * `reason`. `unsure`: sending failed after some of it may have reached the agent, or a restart found it may have gone.
 */
export type PromptOutcome =
	| { readonly sent: true }
	| { readonly sent: false; readonly refusal: "working" | "blocked" | "gone" | "unsure" }
	| { readonly sent: false; readonly refusal: "unsent"; readonly reason: string };

/** `no_job`: no job has that card. `gone`: no foreign agent has that key now. */
export type HumanAnswerOutcome = AnswerOutcome | { readonly sent: false; readonly refusal: "no_job" | "gone" };

/**
 * What became of a press on a question's option; a question already answered refuses with the label chosen then. One
 * that went to a job's agent names the job's card in `job`, and one that went to a foreign agent its key in
 * `foreignAgent`: it started no round. `not_waiting`: the job, or the foreign agent, no longer waits on the question, so
 * nothing was sent. `unsent`: the agent side refused the prompt before typing anything, for a reason
 * other than the agent being busy, given in `reason`; the question stays open, so a later press may go through.
 * `unsure`: sending to the agent failed after it may have typed some of the label; the question stays settled, so it is
 * never sent twice.
 */
export type SaidOutcome =
	| { readonly said: true; readonly label: string; readonly job?: string; readonly foreignAgent?: string }
	| { readonly said: false; readonly refusal: "settled" | "unsure"; readonly label: string }
	| { readonly said: false; readonly refusal: "unsent"; readonly reason: string }
	| { readonly said: false; readonly refusal: "no_question" | "unknown_option" | "not_waiting" };

/**
 * What became of a press on the offer to open a given-back session again in rex. opened: its window, and the label of
 * the rex session it is in. `settled`: the offer of this report was taken already, so nothing more was opened. `stale`:
 * the job ran a turn since the report, or is gone. `refused`: nothing was opened, for `reason`, which a notice tells too;
 * the offer stands for a later press. `unsure`: the window may or may not have opened, and the offer is taken.
 */
export type ReopenedOutcome =
	| { readonly opened: true; readonly window: string; readonly session: string }
	| { readonly opened: false; readonly refusal: "settled" | "stale" | "unsure" }
	| { readonly opened: false; readonly refusal: "refused"; readonly reason: string };

/**
 * requestId prefixes of rounds the core starts itself whose failure no client owns, so every client pushes it:
 * schedule, `soma trigger`, and the foreign bridge's wake, which it no longer starts (2026-12-13) but a db from before
 * may still hold. The event bridge's wake for a blocked job (`agent:`) is not among them: the task that looks at the
 * prompt once that round is over tells its failure, in the question it hands the prompt over with when the job still
 * waits on it, so the human gets one message.
 */
export const PUSHED_FAILURES = ["schedule:", "trigger:", "foreign:"] as const;

/**
 * requestId prefixes of rounds the core starts itself whose answer no client asked for, so it is pushed: schedule, and
 * `soma trigger`, whose caller is a program, not an interface.
 */
export const PUSHED_ANSWERS = ["schedule:", "trigger:"] as const;

/**
 * On a push the core starts itself: its class, and by entry kind what each client does with it, which the core decides
 * from the interfaces' policies and the push target; a client it does not name shows it without a sound. `delivery` is
 * absent when the core was given no push options, and then every client rings.
 */
type Pushed = { readonly class: MessageClass; readonly delivery?: Readonly<Record<string, Delivery>> };

/** What the client tagging its inputs `entryKind` does with a push. */
export const deliveryTo = (event: { readonly delivery?: Pushed["delivery"] }, entryKind: string): Delivery =>
	event.delivery === undefined ? "ring" : (event.delivery[entryKind] ?? "quiet");

/**
 * The one job a notice is about, a job soma dispatched or a foreign agent, so a client can show each job's notices
 * apart, as Telegram's topics do: `key` names the job for as long as it lives (`card:<card>`, `foreign:<agent id>`),
 * and `name` is how the human knows it, as the notices name it.
 */
export type NoticeJob = { readonly key: string; readonly name: string };

/** A notice the core told, with its class and what each client did with it. */
export type NoticeEvent = {
	readonly type: "notice";
	readonly kind: NoticeKind;
	readonly content: string;
	readonly choices?: Choices;
	// The job a job's question or report, or a foreign agent's prompt or turn end, is about; none on any other notice,
	// a summary included, though a notice it sends again keeps its own.
	readonly job?: NoticeJob;
	// The full material the content was cut from (a job's whole reply, a prompt's whole screen), when the notice has it,
	// so a client can keep what the job last said whole, as Telegram keeps a job topic's newest notice.
	readonly detail?: string;
	// On a summary that is only the line counting the notices its commit sends again: their contents, in the order they
	// follow, so a client can tell what the line counts without reading its words.
	readonly again?: string[];
	// On a notice that is part of the reply to the running round's inputs, a question soma's model asked with `ask`: the
	// requestIds of those inputs, the one that started the round first, so a client can show it where that was written.
	readonly requestIds?: string[];
} & Pushed;

export type SomaEvent =
	// Pushed when a round the core started answered (`PUSHED_ANSWERS`). `asked`: the round asked the human a question in
	// reply to this input, which rang where it replied, so this answer does not ring, and one with no text shows nothing.
	| ({
			readonly type: "answer";
			readonly requestId: string;
			readonly content: string;
			readonly asked?: true;
	  } & Partial<Pushed>)
	// The answer of the running round as the model writes it: the requestIds of the round's inputs, and the whole text
	// so far of the current generation, never a delta; a new generation of the round starts over from empty. Sent only
	// when the text changed, never stored and never replayed: the round still ends with its `answer` or `failure`.
	| { readonly type: "partial"; readonly requestIds: readonly string[]; readonly content: string }
	// The round ended without an answer: a provider error, no model, an abort or a fault. Pushed for `PUSHED_FAILURES`.
	| ({ readonly type: "failure"; readonly requestId: string; readonly reason: string } & Partial<Pushed>)
	// The round ended because the human asked to stop it (`HumanPort.stop`): not a failure, and nothing for reflection.
	// No partial follows it; the inputs queued behind the round run next.
	| { readonly type: "stopped"; readonly requestId: string }
	| NoticeEvent
	// A round's words went on to a worker agent: progress on the input with this requestId, nothing to show as text.
	| { readonly type: "notice"; readonly kind: "forwarded"; readonly requestId: string }
	// A question's option was pressed on some interface: every client settles that question's options on `label`.
	| { readonly type: "said"; readonly question: string; readonly label: string }
	| { readonly type: "job"; readonly card: string; readonly agent: string; readonly status: AgentState }
	// The items still waiting, whenever they change, and to a new subscriber first: every client settles an item it shows
	// that is not among them. Emitted before the notices of the commit that changed them, so a notice's item is among
	// the last ones emitted while it still waits.
	| { readonly type: "items"; readonly open: OpenItems }
	// To a new subscriber, after the held notices, when any item still waiting was told: the last notice of each, its
	// `delivery` the widest of the notices told of that item, so a client that was not there when they were pushed shows
	// what it would have shown, held notices it got just before left out.
	| { readonly type: "waiting"; readonly notices: readonly NoticeEvent[] }
	// The final outcome of the reply with this requestId, whose text waited for its agent after the no (`pending`).
	| { readonly type: "replied"; readonly requestId: string; readonly outcome: ReplyOutcome }
	// soma's own run: working while a round of the root conversation runs, whoever started it.
	| { readonly type: "run"; readonly state: "working" | "idle" };

export interface HumanPort {
	submit(input: HumanInput): Promise<void>;
	/**
	 * The picture in `bytes`, declared as `mimeType`, decoded and fitted to what soma's model takes, for an input's
	 * `picture`; none when it does not decode or cannot be made to fit. Stores nothing.
	 */
	fitPicture(bytes: Uint8Array, mimeType: string): Promise<Picture | undefined>;
	subscribe(listener: (event: SomaEvent) => void): () => void;
	notify(content: string, kind: NoticeKind, messageClass: MessageClass): Promise<void>;
	// The human's own choice on a blocked prompt: sent to the card's agent without a model round. When the human answers
	// prompts, a ticket job's option that says no ends the agent's turn, and the ticket rule's reminder follows by code.
	respond(card: string, answer: Answer): Promise<HumanAnswerOutcome>;
	// The human's own choice on a foreign agent's blocked prompt, the agent named by its `ForeignChoices.key`: sent to
	// it once without a model round.
	respondForeign(key: string, answer: Answer): Promise<HumanAnswerOutcome>;
	/**
	 * The human's press on an option of a question soma asked: the option's label is submitted to the root conversation
	 * as their input, as `submit` would, and the question is settled, so a second press says nothing. On a question a
	 * job's agent listed, the label goes to that agent as its next prompt instead, while the job still waits on it; on a
	 * foreign agent's turn end that asks, to that agent, while it still waits on that turn. On an approval, allow runs the
	 * stored MCP call once by host code and deny runs nothing; either way the model is told under `requestId`, so the
	 * round answers on the interface pressed on.
	 */
	say(question: string, option: string, input: InputOf): Promise<SaidOutcome>;
	/**
	 * The human's reply to an item's message, sent by code to the item's agent with no model round and no root input. On
	 * a blocked prompt, a text that names a button (its position, 1 at the top, or its label) presses it; any other text
	 * presses the option that says no, ending the agent's turn there, and is `pending`: the text goes to the agent as its
	 * next input once it takes one, kept in soma's db until then, and the reply's final outcome comes as a `replied`
	 * event under `requestId`. On a job's 需要你 question the text goes to the job as its next prompt, while the job still
	 * waits on that turn, and on a foreign agent's turn end that asks, to that agent, while it still waits on that turn:
	 * listed, idle or done, and its transcript still ending on it. An approval takes no reply (`press_only`). Once per
	 * `requestId`: a reply delivered again gets the first one's outcome, or `pending`, and sends nothing.
	 */
	reply(target: ReplyTarget, text: string, input: InputOf): Promise<ReplyOutcome>;
	/**
	 * The human's text typed for the job `job` names (`NoticeJob.key`), with no item to answer, as in the job's Telegram
	 * topic: sent by code to its agent as its next prompt, with no model round and no root input, as the `reply` tool
	 * sends a dispatched job's, recorded on it as a decision, and as `foreign_prompt` sends a foreign agent's. Only to an
	 * agent between turns: one working or on a prompt gets nothing, and nothing is kept to send later. Once per
	 * `requestId`, as `reply`.
	 */
	prompt(job: string, text: string, input: InputOf): Promise<PromptOutcome>;
	/**
	 * The human's press on the offer of `ReopenChoices`, named by its `turn`: the job's session, which soma gave back once
	 * that turn was over, is opened again in a window of the rex hangar, with no model round, and the job goes on there. Once per report:
	 * a press on an offer taken, on any interface, opens nothing. Refused, opening nothing and telling why in a notice
	 * as well: soma has not stopped the job's ACP process yet, a deferred instruction of it is pending, a claude soma
	 * did not start has the session open, or the agent side cannot open it.
	 */
	reopen(turn: string, input: Pick<HumanInput, "entry">): Promise<ReopenedOutcome>;
	/**
	 * The human asks to stop the round the input with `requestId` belongs to; says whether it took. It takes only while
	 * that input is among the running round's, so a late or repeated ask, or one for a queued or settled input, stops
	 * nothing. The model is stopped at once; a tool call running is let finish, and the round ends before the model is
	 * asked again. Each of the round's inputs then gets a `stopped` event.
	 */
	stop(requestId: string): Promise<boolean>;
}
