import type { Context } from "@earendil-works/chord/context";
import { type Conversation, defineDoc } from "@earendil-works/pi-durable";
import type { AgentPort, AgentState, ForeignAgent, ForeignStatusEvent } from "../../../ports/agent.ts";
import {
	type ForeignAction,
	foreignKey,
	type Judge,
	type JudgementInput,
	observeForeign,
	offered,
	parseJudgement,
	type Recommendation,
	samePrompt,
	type Told,
	toldOf,
} from "../../domain/foreign.ts";
import { clip, screenBlock } from "../../domain/report.ts";
import { noticeEntry, withDetail } from "../../notice.ts";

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
/** How long the judgement of a prompt may take, its reading of the agent's last reply included. */
export const JUDGE_MS = 30_000;
/** The item's line when the judgement gave nothing: its options are then in screen order, none marked. */
export const NO_RECOMMENDATION = "這次無法提供建議，選項依畫面順序列出。";

/** The notice of a prompt that is no decision item; `full` keeps its whole screen, for the summary. */
function noticeContent(agent: ForeignAgent, { kind, msg }: Blocked, full = false): string {
	const screen = msg ? `\n畫面：\n${screenBlock(full ? msg : clip(msg))}` : "";
	return kind === "auth"
		? `要你處理：${where(agent)}在等登入或憑證。${screen}`
		: `要你決定：${where(agent)}卡住了，kind=${kind}，你不在它的畫面前。${screen}`;
}

/** A blocked prompt the human can answer from soma: one with a fingerprint and options read, other than auth. */
export type Answerable = Blocked & { readonly kind: Exclude<Blocked["kind"], "auth">; readonly fingerprint: string };
export const answerable = (status: Blocked): status is Answerable =>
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

/**
 * A decision item's text: where the agent is, as `where` names it, and what it waits on, then the recommended option
 * and why.
 */
export function itemContent(where: string, status: Answerable, recommendation: Recommendation | undefined): string {
	const asked = asks(status);
	const head = `要你決定：${where}在等你${WAITS_ON[status.kind]}${asked === "" ? "" : `：「${asked}」`}。`;
	const chosen = status.options?.find((option) => option.id === recommendation?.option);
	return chosen === undefined || recommendation === undefined
		? `${head}\n${NO_RECOMMENDATION}`
		: `${head}\n建議選「${chosen.label}」，理由：${recommendation.reason}`;
}

/** A decision item's full material for the summary: its text, the whole screen and the last reply the judgement read. */
export function itemDetail(content: string, { msg }: Blocked, lastReply?: string): string {
	const screen = msg ? `\n\n畫面全文：\n${screenBlock(msg)}` : "";
	const reply = lastReply?.trim() ? `\n\n它上一輪的回覆：\n${lastReply.trim()}` : "";
	return `${content}${screen}${reply}`;
}

function itemChoices(agent: ForeignAgent, status: Answerable, recommendation: Recommendation | undefined) {
	return {
		foreign: agent.id,
		key: foreignKey(agent.id),
		fingerprint: status.fingerprint,
		options: offered(status.options ?? [], recommendation),
	};
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** What a judgement gave: the model's recommendation, if any, and the agent's last reply it read, if it got that far. */
export type Judged = { readonly recommendation?: Recommendation; readonly lastReply?: string };

/**
 * The model's recommendation on `status`, or none when the judgement failed, timed out after `judgeMs`, was aborted by
 * `signal` or said anything else; `read` gives the agent's last reply, which `inputOf` puts in what the judge reads, and
 * counts against the same bound. A judgement that gave nothing is told to `log` under `name`, unless it was aborted.
 */
export async function judgePrompt(
	{ judge, judgeMs, log }: { judge: Judge; judgeMs: number; log: (message: string) => void },
	name: string,
	status: Answerable,
	read: () => Promise<string | undefined>,
	inputOf: (lastReply: string | undefined) => JudgementInput,
	signal: AbortSignal,
): Promise<Judged> {
	let lastReply: string | undefined;
	const bound = AbortSignal.any([signal, AbortSignal.timeout(judgeMs)]);
	const gaveUp = new Promise<never>((_, reject) =>
		bound.addEventListener("abort", () => reject(bound.reason), { once: true }),
	);
	const judged = (async () => {
		lastReply = await read().catch(() => undefined);
		return judge(inputOf(lastReply), bound);
	})();
	try {
		const text = await Promise.race([judged, gaveUp]);
		const recommendation = parseJudgement(text, status.options ?? []);
		if (recommendation === undefined) log(`${name}: no recommendation in ${JSON.stringify(text.slice(0, 300))}`);
		return { ...(recommendation && { recommendation }), ...(lastReply !== undefined && { lastReply }) };
	} catch (error) {
		if (!signal.aborted) log(`${name}: ${bound.aborted ? `timed out after ${judgeMs} ms` : messageOf(error)}`);
		return lastReply === undefined ? {} : { lastReply };
	}
}

export interface ForeignBridgeOptions {
	/** The model's judgement of a decision item's prompt; see `modelJudge`. */
	readonly judge: Judge;
	readonly judgeMs?: number;
	/** Where a judgement that gave nothing is told, once per judgement. */
	readonly log?: (message: string) => void;
}

/**
 * Host-side rule over foreign agents' statuses (ARCHITECTURE.md "Foreign agents"), outside the model loop. A blocked
 * one is told to the human by a question notice, so the push rule picks the interface that rings, only while the human
 * is not looking at its pane, and once per prompt: the prompt told is kept in `ForeignPrompts`, in the commit of the
 * notice, and forgotten when the agent is seen past it. A prompt with a fingerprint and options read, other than auth,
 * is told as a decision item: what it waits on, the option the model's judgement recommends and why, and its options
 * as choices the human answers with `HumanPort.respondForeign`. The judgement runs before that commit, bounded by
 * `judgeMs`, and only recommends; one that gives nothing leaves the item without a recommendation. The root model is
 * never woken for it: soma answers no prompt for the human (decided 2026-12-13). A handling that failed is retried
 * until the agent reports again or is gone. soma never stops, prompts, defers for or resumes a foreign agent.
 */
export function foreignBridge(
	conversation: Conversation,
	agents: AgentPort,
	context: Context,
	{
		judge,
		judgeMs = JUDGE_MS,
		log = (message) => console.error(`[soma] foreign judgement: ${message}`),
	}: ForeignBridgeOptions,
) {
	// The commits one at a time: each reads what was told, acts, then commits it.
	let commits = Promise.resolve();
	// By agent id, its events one after another, so one agent's judgement holds up no other agent.
	const chains = new Map<string, Promise<void>>();
	// By agent id, the events not yet handled and their aborts: a status that is not their prompt aborts them.
	const pending = new Map<string, Set<{ status: AgentState; abort: AbortController }>>();
	// By agent id, the last event whose handling failed; the adapter has recorded its seq as reported, so it will not come
	// again until something changes.
	const failed = new Map<string, ForeignStatusEvent>();
	// By agent id, the last event handed to `handle`: an older one that fails is not kept for the retry.
	const latest = new Map<string, ForeignStatusEvent>();
	let stopped = false;

	function serially<T>(run: () => Promise<T>): Promise<T> {
		const result = commits.then(run);
		commits = result.then(
			() => {},
			() => {},
		);
		return result;
	}

	const recommend = (agent: ForeignAgent, status: Answerable, signal: AbortSignal) =>
		judgePrompt(
			{ judge, judgeMs, log },
			agent.id,
			status,
			async () => (await agents.readForeignResult(agent.id))?.text,
			(lastReply) => ({
				where: where(agent),
				...(agent.cwd !== undefined && { cwd: agent.cwd }),
				kind: status.kind,
				screen: status.msg ?? "",
				options: status.options ?? [],
				...(lastReply !== undefined && { lastReply }),
			}),
			signal,
		);

	async function apply({ agent, watched }: ForeignStatusEvent, signal: AbortSignal): Promise<void> {
		const { status } = agent;
		let judged: Judged = {};
		if (status.state === "blocked" && answerable(status)) {
			const told = await serially(() =>
				conversation.commit(async (tx) => {
					const found = (await tx.doc(ForeignPrompts, conversation.id)).told[agent.id];
					return found && (JSON.parse(JSON.stringify(found)) as Told[string]);
				}, context),
			);
			if (observeForeign(told, status, watched) === "push") {
				if (signal.aborted) return;
				judged = await recommend(agent, status, signal);
				// The agent moved past the prompt, or the bridge stopped, while it was judged: nothing is told of it.
				if (signal.aborted) return;
			}
		}
		// The notice and the prompt told are stored together or not at all, so a crash or a throw leaves nothing, and the
		// retry or the restart is the first and only push.
		await serially(() =>
			conversation.commit(async (tx) => {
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
						withDetail(
							noticeEntry("question", "action", noticeContent(agent, status), undefined, foreign),
							noticeContent(agent, status, true),
						),
					);
					return;
				}
				const { recommendation, lastReply } = judged;
				const content = itemContent(where(agent), status, recommendation);
				await tx.appendEntry(
					conversation.id,
					withDetail(
						noticeEntry("question", "action", content, itemChoices(agent, status, recommendation), foreign),
						itemDetail(content, status, lastReply),
					),
				);
			}, context),
		);
	}

	function handle(event: ForeignStatusEvent): Promise<void> {
		const { id, status } = event.agent;
		// A newer report of the agent replaces a failed one, whether or not it succeeds itself.
		failed.delete(id);
		latest.set(id, event);
		const waiting = pending.get(id) ?? new Set();
		pending.set(id, waiting);
		for (const each of waiting) {
			const same =
				status.state === "blocked" && each.status.state === "blocked" && samePrompt(toldOf(each.status), status);
			if (!same) each.abort.abort();
		}
		const mine = { status, abort: new AbortController() };
		if (stopped) mine.abort.abort();
		waiting.add(mine);
		const run = (chains.get(id) ?? Promise.resolve())
			.then(() => apply(event, mine.abort.signal))
			.catch((error: unknown) => {
				if (latest.get(id) === event) failed.set(id, event);
				throw error;
			})
			.finally(() => {
				waiting.delete(mine);
				if (waiting.size === 0 && pending.get(id) === waiting) pending.delete(id);
			});
		const settled = run.catch(() => {});
		chains.set(id, settled);
		void settled.then(() => {
			if (chains.get(id) === settled) chains.delete(id);
		});
		return run;
	}

	/**
	 * Handles again each event whose handling failed and whose agent is still listed, each agent apart from the others;
	 * its status is the last the agent side reported, as it reports again on any change. Returns the errors of those
	 * that failed once more.
	 */
	async function retry(): Promise<unknown[]> {
		if (failed.size === 0) return [];
		const listed = new Set((await agents.listForeign()).map(({ id }) => id));
		const errors: unknown[] = [];
		await Promise.all(
			[...failed].map(([id, event]) => {
				if (listed.has(id)) return handle(event).catch((error: unknown) => void errors.push(error));
				failed.delete(id);
				return undefined;
			}),
		);
		return errors;
	}

	/** Aborts every judgement under way and any to come, so nothing is told after it. */
	function stop() {
		stopped = true;
		for (const waiting of pending.values()) for (const each of waiting) each.abort.abort();
	}

	return {
		handle,
		retry,
		stop,
		/**
		 * Feeds every foreign status the agent side reports from now on, and every `retryMs` handles again the ones that
		 * failed; returns the unsubscribe, which also stops the bridge.
		 */
		listen(onError: (error: unknown) => void, retryMs = 15_000): () => void {
			const off = agents.onForeignStatus((event) => void handle(event).catch(onError));
			const timer = setInterval(() => void retry().then((errors) => errors.forEach(onError), onError), retryMs);
			timer.unref();
			return () => {
				off();
				clearInterval(timer);
				stop();
			};
		},
	};
}
