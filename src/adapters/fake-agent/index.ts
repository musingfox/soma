import {
	type AgentListing,
	type AgentPort,
	type AgentResult,
	type AgentState,
	type AgentStatusEvent,
	type Answer,
	type AnswerOptions,
	type AnswerOutcome,
	type ForeignAgent,
	type ForeignStatusEvent,
	PromptRefused,
	type Reopened,
	type ReopenOutcome,
	type ResumeRequest,
	type StartRequest,
} from "../../ports/agent.ts";

export class FakeAgentPort implements AgentPort {
	readonly prompts: { readonly agent: string; readonly text: string }[] = [];
	/** Answers sent to agents, with `endTurn` when the answer ended the turn (`AnswerOptions`). */
	readonly responses: { readonly agent: string; readonly answer: Answer; readonly endTurn?: true }[] = [];
	/** Answers sent to foreign agents, by id, with `endTurn` as for `responses`. */
	readonly foreignResponses: { readonly id: string; readonly answer: Answer; readonly endTurn?: true }[] = [];
	/** Prompts sent to foreign agents, by id. */
	readonly foreignPrompts: { readonly id: string; readonly text: string }[] = [];
	readonly started: StartRequest[] = [];
	readonly resumed: ResumeRequest[] = [];
	// One entry per call, so a second stop of the same agent shows.
	readonly stopped: string[] = [];
	readonly #listeners = new Set<(event: AgentStatusEvent) => void>();
	readonly #foreignListeners = new Set<(event: ForeignStatusEvent) => void>();
	readonly #results = new Map<string, AgentResult>();
	readonly #states = new Map<string, { status: AgentState; seq: number }>();
	/** What each agent's pane shows, by name, as a test sets it; read at each call, as a pane is. */
	readonly screens = new Map<string, string>();
	/** Agents running beside the dispatched ones, with what each one's transcript ends on and its pane shows. */
	readonly foreign: { agent: ForeignAgent; result?: AgentResult; screen?: string }[] = [];
	#seq = 0;
	#turn = 0;

	async start(request: StartRequest): Promise<void> {
		this.started.push(request);
		this.emit(request.name, { state: "idle" });
	}

	/** Ready at once, as start is; the hangar has no cap here. */
	async resume(request: ResumeRequest): Promise<void> {
		this.resumed.push(request);
		this.emit(request.name, { state: "idle" });
	}

	async list(): Promise<readonly AgentListing[]> {
		return [...this.#states].map(([name, { status, seq }]) => ({ name, status, seq }));
	}

	async prompt(agent: string, text: string): Promise<void> {
		this.prompts.push({ agent, text });
		this.emit(agent, { state: "working" });
	}

	onStatus(listener: (event: AgentStatusEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	async readResult(agent: string): Promise<AgentResult | undefined> {
		return this.#results.get(agent);
	}

	async readScreen(agent: string): Promise<string> {
		const screen = this.screens.get(agent);
		if (screen === undefined) throw new Error(`no pane of agent ${agent}`);
		return screen;
	}

	/** Sends only to the blocked status last emitted, matched by fingerprint, as the rex adapter does. */
	async respond(agent: string, answer: Answer, options?: AnswerOptions): Promise<AnswerOutcome> {
		const status = this.#states.get(agent)?.status;
		if (status?.state !== "blocked") return { sent: false, refusal: "not_blocked" };
		if (status.kind === "auth") return { sent: false, refusal: "auth" };
		if (status.fingerprint !== answer.fingerprint) return { sent: false, refusal: "stale" };
		this.responses.push({ agent, answer, ...(options?.endTurn === true && { endTurn: true as const }) });
		this.emit(agent, { state: "working" });
		return { sent: true };
	}

	async stop(agent: string): Promise<void> {
		this.stopped.push(agent);
		this.#states.delete(agent);
	}

	async listForeign(): Promise<readonly ForeignAgent[]> {
		return this.foreign.map(({ agent }) => agent);
	}

	async readForeignResult(id: string): Promise<AgentResult | undefined> {
		const found = this.foreign.find(({ agent }) => agent.id === id);
		if (found === undefined) throw new Error(`no foreign agent ${id}`);
		return found.result;
	}

	async readForeignScreen(id: string): Promise<string> {
		const found = this.foreign.find(({ agent }) => agent.id === id);
		if (found === undefined) throw new Error(`no foreign agent ${id}`);
		return found.screen ?? "";
	}

	/** As respond, against the foreign agent's listed status; it turns working once answered. */
	async respondForeign(id: string, answer: Answer, options?: AnswerOptions): Promise<AnswerOutcome> {
		const found = this.foreign.find(({ agent }) => agent.id === id);
		if (found === undefined) throw new Error(`no foreign agent ${id}`);
		const { status } = found.agent;
		if (status?.state !== "blocked") return { sent: false, refusal: "not_blocked" };
		if (status.kind === "auth") return { sent: false, refusal: "auth" };
		if (status.fingerprint !== answer.fingerprint) return { sent: false, refusal: "stale" };
		this.foreignResponses.push({ id, answer, ...(options?.endTurn === true && { endTurn: true as const }) });
		found.agent = { ...found.agent, status: { state: "working" } };
		return { sent: true };
	}

	/** As the rex adapter's, against the foreign agent's listed status; it turns working once sent. */
	async promptForeign(id: string, text: string): Promise<void> {
		const found = this.foreign.find(({ agent }) => agent.id === id);
		if (found === undefined) throw new PromptRefused(`no foreign agent ${id}`);
		const state = found.agent.status?.state;
		if (state !== "idle" && state !== "done") {
			throw new PromptRefused(
				`foreign agent ${id} is ${state ?? "without a status"}: a prompt goes only to idle or done`,
				{ busy: state === "working" || state === "blocked" },
			);
		}
		this.foreignPrompts.push({ id, text });
		found.agent = { ...found.agent, status: { state: "working" } };
	}

	/** The foreign agents' Claude Code sessions, by session id, as a test sets them; and an error to throw instead. */
	readonly foreignSessions = new Map<string, string>();
	foreignSessionError: Error | undefined;
	readonly foreignSessionLooks: string[] = [];

	async findForeignSession(sessionId: string): Promise<string | undefined> {
		this.foreignSessionLooks.push(sessionId);
		if (this.foreignSessionError !== undefined) throw this.foreignSessionError;
		return this.foreignSessions.get(sessionId);
	}

	/** Agents a test has put in a window the human works in, as one handed over to rex; every other runs windowless. */
	readonly windows = new Set<string>();

	async windowless(agent: string): Promise<boolean> {
		return !this.windows.has(agent);
	}

	/** One entry per window `reopen` opened; and what the next `reopen` answers instead, when a test sets it. */
	readonly reopened: string[] = [];
	reopenOutcome: ReopenOutcome | undefined;

	/**
	 * As the two-sided port's: an agent stopped, so no longer listed, goes on in a window from then on, listed idle once
	 * the move is recorded; one still listed, or in a window already, is refused.
	 */
	async reopen(agent: string, record?: (outcome: Reopened) => Promise<void>): Promise<ReopenOutcome> {
		const set = this.reopenOutcome;
		if (set !== undefined) {
			if (set.opened !== false) await record?.(set);
			return set;
		}
		if (this.#states.has(agent)) return { opened: false, reason: `${agent} still runs` };
		if (this.windows.has(agent)) return { opened: false, reason: `${agent} is in a window already` };
		const outcome = { opened: true, window: agent, session: "hangar", ready: true } as const;
		this.reopened.push(agent);
		this.windows.add(agent);
		await record?.(outcome);
		this.emit(agent, { state: "idle" });
		return outcome;
	}

	onForeignStatus(listener: (event: ForeignStatusEvent) => void): () => void {
		this.#foreignListeners.add(listener);
		return () => this.#foreignListeners.delete(listener);
	}

	/** Lists the foreign agent with `status` and reports it, under `seq`, with whether the human is looking at it. */
	emitForeign(agent: Omit<ForeignAgent, "status">, status: AgentState, seq: number, watched = false): void {
		const listed = { ...agent, status };
		const index = this.foreign.findIndex((each) => each.agent.id === agent.id);
		if (index === -1) this.foreign.push({ agent: listed });
		else this.foreign[index] = { ...this.foreign[index], agent: listed };
		const event = { agent: listed, seq, watched };
		for (const listener of this.#foreignListeners) listener(event);
	}

	/** The agent's window closed by hand: no longer listed, and no stop recorded. */
	close(agent: string): void {
		this.#states.delete(agent);
	}

	/** `seq` defaults to the next one; passing the last one again replays an observation. */
	emit(agent: string, status: AgentState, seq = ++this.#seq): void {
		this.#states.set(agent, { status, seq });
		const event = { agent, status, seq };
		for (const listener of this.#listeners) listener(event);
	}

	/** Each call is a new turn, with a message id of its own. */
	finish(agent: string, result: string): void {
		this.#results.set(agent, { id: `msg_${++this.#turn}`, text: result });
		this.emit(agent, { state: "done" });
	}
}
