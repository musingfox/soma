import type { Context } from "@earendil-works/chord/context";
import { type Conversation, defineDoc } from "@earendil-works/pi-durable";
import type { AgentPort, AgentState, ForeignAgent, ForeignStatusEvent } from "../../../ports/agent.ts";
import {
	type ForeignAction,
	foreignKey,
	observeForeign,
	offered,
	type Recommendation,
	type Recommender,
	stubRecommender,
	type Told,
	toldOf,
} from "../../domain/foreign.ts";
import { clip, screenBlock } from "../../domain/report.ts";
import { noticeEntry } from "../../notice.ts";

/** By foreign agent id, the prompt last told to the human; see `observeForeign`. */
export const ForeignPrompts = defineDoc<{ told: Told }>({
	kind: "soma.foreign",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ told: {} }),
	checkpointWhen: () => false,
});

type Blocked = Extract<AgentState, { state: "blocked" }>;

const where = (agent: ForeignAgent) => `外部 agent ${agent.label}（session ${agent.session}）`;

const WAITS_ON: Record<Exclude<Blocked["kind"], "auth">, string> = { permission: "核准權限", question: "回答問題" };
// What the prompt asks, past which the item's sentence is cut.
const ASKS_LIMIT = 160;

function noticeContent(agent: ForeignAgent, { kind, msg }: Blocked): string {
	const screen = msg ? `\n畫面：\n${screenBlock(clip(msg))}` : "";
	return kind === "auth"
		? `要你處理：${where(agent)}在等登入或憑證。${screen}`
		: `要你決定：${where(agent)}卡住了，kind=${kind}，你不在它的畫面前。${screen}`;
}

/** A blocked prompt the human can answer from soma: one with a fingerprint and options read, other than auth. */
type Answerable = Blocked & { readonly kind: Exclude<Blocked["kind"], "auth">; readonly fingerprint: string };
const answerable = (status: Blocked): status is Answerable =>
	status.kind !== "auth" && status.fingerprint !== undefined && (status.options?.length ?? 0) > 0;

/** What the prompt asks, in one line: its screen text without the option lines, which the buttons offer. */
function asks({ msg = "", options = [] }: Blocked): string {
	const optionLines = new Set(options.map(({ id, label }) => `${id}. ${label}`));
	const text = msg
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "" && !optionLines.has(line))
		.join(" ");
	return text.length > ASKS_LIMIT ? `${text.slice(0, ASKS_LIMIT)}…` : text;
}

/** The decision item's text: where the agent is and what it waits on, then the recommended option and why. */
function itemContent(agent: ForeignAgent, status: Answerable, recommendation: Recommendation | undefined): string {
	const asked = asks(status);
	const head = `要你決定：${where(agent)}在等你${WAITS_ON[status.kind]}${asked === "" ? "" : `：「${asked}」`}。`;
	const chosen = status.options?.find((option) => option.id === recommendation?.option);
	return chosen === undefined || recommendation === undefined
		? head
		: `${head}\n建議選「${chosen.label}」，理由：${recommendation.reason}`;
}

function itemChoices(agent: ForeignAgent, status: Answerable, recommendation: Recommendation | undefined) {
	return {
		foreign: agent.id,
		key: foreignKey(agent.id),
		fingerprint: status.fingerprint,
		options: offered(status.options ?? [], recommendation),
	};
}

/**
 * Host-side rule over foreign agents' statuses (ARCHITECTURE.md "Foreign agents"), outside the model loop. A blocked
 * one is told to the human by a question notice, so the push rule picks the interface that rings, only while the human
 * is not looking at its pane, and once per prompt: the prompt told is kept in `ForeignPrompts`, in the commit of the
 * notice, and forgotten when the agent is seen past it. A prompt with a fingerprint and options read, other than auth,
 * is told as a decision item: what it waits on, the option `recommend` picks and why, and its options as choices the
 * human answers with `HumanPort.respondForeign`. The model is never woken for it: soma answers no prompt for the human
 * (decided 2026-12-13). A handling that failed is retried until the agent reports again or is gone. soma never stops,
 * prompts, defers for or resumes a foreign agent.
 */
export function foreignBridge(
	conversation: Conversation,
	agents: AgentPort,
	context: Context,
	recommend: Recommender = stubRecommender,
) {
	// One event at a time: each reads what was told, acts, then commits it.
	let queue = Promise.resolve();
	// By agent id, the last event whose handling failed; the adapter has recorded its seq as reported, so it will not come
	// again until something changes.
	const failed = new Map<string, ForeignStatusEvent>();

	async function apply({ agent, watched }: ForeignStatusEvent): Promise<void> {
		const { status } = agent;
		// The notice and the prompt told are stored together or not at all, so a crash or a throw leaves nothing, and the
		// retry or the restart is the first and only push.
		await conversation.commit(async (tx) => {
			const doc = await tx.doc(ForeignPrompts, conversation.id);
			// Copied out as JSON: a doc is a live proxy.
			const found = doc.told[agent.id];
			const told = found && (JSON.parse(JSON.stringify(found)) as Told[string]);
			const others = JSON.parse(JSON.stringify(doc.told)) as Told;
			delete others[agent.id];
			const action: ForeignAction = observeForeign(told, status, watched);
			if (action === "none") return;
			if (action === "forget") {
				doc.told = others;
				return;
			}
			if (status.state !== "blocked") return;
			const prompt = toldOf(status);
			doc.told = { ...others, [agent.id]: prompt };
			const foreign = { id: agent.id, told: prompt };
			if (!answerable(status)) {
				await tx.appendEntry(
					conversation.id,
					noticeEntry("question", "action", noticeContent(agent, status), undefined, foreign),
				);
				return;
			}
			const recommendation = recommend(agent, status);
			await tx.appendEntry(
				conversation.id,
				noticeEntry(
					"question",
					"action",
					itemContent(agent, status, recommendation),
					itemChoices(agent, status, recommendation),
					foreign,
				),
			);
		}, context);
	}

	function handle(event: ForeignStatusEvent): Promise<void> {
		// A newer report of the agent replaces a failed one, whether or not it succeeds itself.
		failed.delete(event.agent.id);
		const run = queue.then(() =>
			apply(event).catch((error: unknown) => {
				failed.set(event.agent.id, event);
				throw error;
			}),
		);
		queue = run.catch(() => {});
		return run;
	}

	/**
	 * Handles again each event whose handling failed and whose agent is still listed; its status is the last the agent
	 * side reported, as it reports again on any change. Returns the errors of those that failed once more.
	 */
	async function retry(): Promise<unknown[]> {
		if (failed.size === 0) return [];
		const listed = new Set((await agents.listForeign()).map(({ id }) => id));
		const errors: unknown[] = [];
		for (const [id, event] of [...failed]) {
			if (!listed.has(id)) failed.delete(id);
			else await handle(event).catch((error: unknown) => errors.push(error));
		}
		return errors;
	}

	return {
		handle,
		retry,
		/**
		 * Feeds every foreign status the agent side reports from now on, and every `retryMs` handles again the ones that
		 * failed; returns the unsubscribe.
		 */
		listen(onError: (error: unknown) => void, retryMs = 15_000): () => void {
			const off = agents.onForeignStatus((event) => void handle(event).catch(onError));
			const timer = setInterval(() => void retry().then((errors) => errors.forEach(onError), onError), retryMs);
			timer.unref();
			return () => {
				off();
				clearInterval(timer);
			};
		},
	};
}
