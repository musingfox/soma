import { FakeAgentPort } from "../src/adapters/fake-agent/index.ts";
import {
	type AgentState,
	type Answer,
	type AnswerOptions,
	type AnswerOutcome,
	PromptRefused,
} from "../src/ports/agent.ts";

/**
 * An agent side whose claude takes a prompt only at rest, as rex's does, and whose turn ends at a press on the option
 * that says no, as claude's does on rex: the agent turns idle a moment after it. `calls` keeps every answer and prompt,
 * a job's or a foreign agent's, in the order they came.
 */
export class RexLike extends FakeAgentPort {
	readonly calls: string[] = [];
	readonly states = new Map<string, AgentState["state"]>();
	/** How long after a no the agent is at rest; never when undefined, as an agent whose turn goes on. */
	restAfterNo: number | undefined = 100;

	override emit(agent: string, status: AgentState, seq?: number): void {
		this.states.set(agent, status.state);
		super.emit(agent, status, seq);
	}

	override async respond(agent: string, answer: Answer, options?: AnswerOptions): Promise<AnswerOutcome> {
		const outcome = await super.respond(agent, answer, options);
		if (outcome.sent) this.calls.push(`respond ${agent} ${answer.option}`);
		if (outcome.sent && answer.option === "3" && this.restAfterNo !== undefined)
			setTimeout(() => this.emit(agent, { state: "idle" }), this.restAfterNo);
		return outcome;
	}

	/** A prompt that never returns once typed, as one whose send hangs. */
	hangPrompt = false;
	/** Refuses the next prompt as busy, as an agent that began a turn after the last look. */
	busyOnce = false;

	override async prompt(agent: string, text: string): Promise<void> {
		const state = this.states.get(agent);
		if (this.busyOnce) {
			this.busyOnce = false;
			throw new PromptRefused(`rex agent ${agent} began a turn`, { busy: true });
		}
		if (state !== "idle" && state !== "done")
			throw new PromptRefused(`rex agent ${agent} is ${state}: a prompt goes only to idle or done`, { busy: true });
		this.calls.push(`prompt ${agent} ${text}`);
		if (this.hangPrompt) await new Promise(() => {});
		await super.prompt(agent, text);
	}

	override async respondForeign(id: string, answer: Answer, options?: AnswerOptions): Promise<AnswerOutcome> {
		const outcome = await super.respondForeign(id, answer, options);
		if (outcome.sent) this.calls.push(`respondForeign ${answer.option}`);
		const found = this.foreign.find(({ agent }) => agent.id === id);
		if (outcome.sent && answer.option === "3" && found !== undefined && this.restAfterNo !== undefined)
			setTimeout(() => {
				found.agent = { ...found.agent, status: { state: "idle" } };
			}, this.restAfterNo);
		return outcome;
	}

	/** How many of the next listings fail, as a rex server that resets the connection. */
	failListings = 0;

	override async listForeign() {
		if (this.failListings > 0) {
			this.failListings -= 1;
			throw new Error("rex: connection reset");
		}
		return super.listForeign();
	}

	override async promptForeign(id: string, text: string): Promise<void> {
		await super.promptForeign(id, text);
		this.calls.push(`promptForeign ${text}`);
	}
}
