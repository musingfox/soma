import type { Answer } from "../../ports/agent.ts";
import type {
	HumanAnswerOutcome,
	HumanInput,
	HumanPort,
	MessageClass,
	NoticeKind,
	Picture,
	PromptOutcome,
	ReopenedOutcome,
	ReplyOutcome,
	ReplyTarget,
	SaidOutcome,
	SomaEvent,
} from "../../ports/human.ts";

export class FakeHumanPort implements HumanPort {
	readonly inputs: HumanInput[] = [];
	readonly answers: { readonly card: string; readonly answer: Answer }[] = [];
	readonly foreignAnswers: { readonly key: string; readonly answer: Answer }[] = [];
	/** What the next `respond` or `respondForeign` returns. */
	outcome: HumanAnswerOutcome = { sent: true };
	readonly said: { readonly question: string; readonly option: string; readonly input: Omit<HumanInput, "content"> }[] =
		[];
	/** What the next `say` returns. */
	saidOutcome: SaidOutcome = { said: true, label: "" };
	readonly replies: {
		readonly target: ReplyTarget;
		readonly text: string;
		readonly input: Omit<HumanInput, "content">;
	}[] = [];
	/** What the next `reply` returns. */
	replyOutcome: ReplyOutcome = { sent: true };
	readonly stops: string[] = [];
	/** What the next `stop` returns. */
	stopOutcome = true;
	readonly #listeners = new Set<(event: SomaEvent) => void>();

	async submit(input: HumanInput): Promise<void> {
		if (this.inputs.some((seen) => seen.requestId === input.requestId)) return;
		this.inputs.push(input);
	}

	/** Each picture given to `fitPicture`, in the order they came. */
	readonly fitted: { readonly bytes: Uint8Array; readonly mimeType: string }[] = [];

	/** The picture as it came, in base64, unless a test replaces it. */
	async fitPicture(bytes: Uint8Array, mimeType: string): Promise<Picture | undefined> {
		this.fitted.push({ bytes, mimeType });
		return { data: Buffer.from(bytes).toString("base64"), mimeType };
	}

	subscribe(listener: (event: SomaEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	async notify(content: string, kind: NoticeKind, messageClass: MessageClass): Promise<void> {
		this.emit({ type: "notice", kind, class: messageClass, content });
	}

	async respond(card: string, answer: Answer): Promise<HumanAnswerOutcome> {
		this.answers.push({ card, answer });
		return this.outcome;
	}

	async respondForeign(key: string, answer: Answer): Promise<HumanAnswerOutcome> {
		this.foreignAnswers.push({ key, answer });
		return this.outcome;
	}

	async say(question: string, option: string, input: Omit<HumanInput, "content">): Promise<SaidOutcome> {
		this.said.push({ question, option, input });
		return this.saidOutcome;
	}

	async reply(target: ReplyTarget, text: string, input: Omit<HumanInput, "content">): Promise<ReplyOutcome> {
		this.replies.push({ target, text, input });
		return this.replyOutcome;
	}

	readonly prompts: { readonly job: string; readonly text: string; readonly input: Omit<HumanInput, "content"> }[] = [];
	/** What the next `prompt` returns. */
	promptOutcome: PromptOutcome = { sent: true };

	async prompt(job: string, text: string, input: Omit<HumanInput, "content">): Promise<PromptOutcome> {
		this.prompts.push({ job, text, input });
		return this.promptOutcome;
	}

	readonly reopens: { readonly turn: string; readonly input: Pick<HumanInput, "entry"> }[] = [];
	/** What the next `reopen` returns. */
	reopenOutcome: ReopenedOutcome = { opened: true, window: "w", session: "hangar" };

	async reopen(turn: string, input: Pick<HumanInput, "entry">): Promise<ReopenedOutcome> {
		this.reopens.push({ turn, input });
		return this.reopenOutcome;
	}

	async stop(requestId: string): Promise<boolean> {
		this.stops.push(requestId);
		return this.stopOutcome;
	}

	emit(event: SomaEvent): void {
		for (const listener of this.#listeners) listener(event);
	}
}
