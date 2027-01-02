import {
	AgentDoc,
	type ConversationId,
	defineDoc,
	defineExtension,
	defineTask,
	defineTool,
	type Extension,
	LiveDoc,
	ROOT_CONVERSATION_ID,
	type SubmissionId,
	type TaskId,
	type Tx,
} from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { Agents } from "../../agents.ts";
import {
	type AskedQuestion,
	askDescription,
	type Ending,
	endingText,
	MAIN_AGENT,
	MAX_QUESTIONS,
	type MayAsk,
	notAllowed,
	OVER_LIMIT,
	questionInput,
	renderAnswers,
} from "../../domain/agents.ts";
import { homeOf, homeOfCall } from "../../home.ts";
import { reasonOf, textOf } from "../schedule/recurring.ts";
import { type Stop, Stops } from "../stop/index.ts";

/**
 * soma's own tools an answering run may use, when the asked agent has them: those that only read. A list of what is
 * allowed, so a tool added later stays out until it is put here. `schedule_list` is not: it reads the schedules of the
 * conversation it runs in, and would say there are none.
 */
export const READING_TOOLS: readonly string[] = [
	"recall",
	"memory_history",
	"inspect",
	"agent_answers",
	"web_search",
	"web_fetch",
	"note_search",
	"note_read",
	"skill_read",
	"jobs",
	"deferrals",
	"foreign_agents",
	"foreign_result",
	"screen",
];

/**
 * The questions an agent asked others, oldest first, in its home conversation. `id` is the task that answers, `call`
 * the tool call that asked and `round` the first input of the round it was asked in.
 */
export const Asked = defineDoc<{ questions: (AskedQuestion & { id: TaskId; call: TaskId; round: SubmissionId })[] }>({
	kind: "soma.agents.asked",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ questions: [] }),
	checkpointWhen: () => false,
});

type Question = {
	from: string;
	question: string;
	deadline: number;
	asker: { home: ConversationId; conversationId: ConversationId; call: TaskId; round: SubmissionId };
};

const CUT: Ending = { failure: "提問的這一輪已經停止" };

async function record(tx: Tx, home: ConversationId, id: TaskId, ending: Ending) {
	const asked = (await tx.doc(Asked, home)).questions.find((each) => each.id === id);
	if (asked !== undefined) Object.assign(asked, ending);
}

const text = (value: string, isError = false) => ({ output: [{ type: "text" as const, text: value }], isError });

export interface AskAgentsOptions {
	/** The tools an answering run may use, when the asked agent has them. */
	readonly reading: readonly string[];
	/** How long an agent has to answer. */
	readonly timeoutMs?: number;
}

/**
 * One agent's question to another (ARCHITECTURE.md "Several agents"). `answering` is the task that answers, installed
 * whatever the config says, so a question a restart cut short ends after the config changed too. `asking` is the tools
 * of one agent, by its name and what it may ask.
 */
export function askAgents({ reading, timeoutMs = 180_000 }: AskAgentsOptions) {
	/**
	 * A background task of the asked agent's conversation, so by the home rule (`home.ts`) the conversation it makes is
	 * the asked agent's: its memory and records, and none of the asker's. Nothing of the asker owns it, so it ends itself
	 * when the asking call ended or its round was stopped: the stop lets a running tool call finish, this one's included.
	 */
	const Answering = defineTask<Question, { phase: "answer"; conversationId?: ConversationId }, null>({
		name: "soma.agents.answer",
		version: 1,
		initial: () => ({ phase: "answer" }),
		phases: {
			answer: async (task, runtime, context) => {
				const { from, question, deadline, asker } = task.input;
				const { conversationId } = task.state.checkpoint;
				if (conversationId === undefined) {
					const { tools } = await runtime.agent(context);
					await runtime.commit(async (tx, current) => {
						const created = await tx.createConversation({ ownership: { kind: "task", taskId: current.id } });
						// It starts as a copy of the asked agent's own: its model, instructions and extensions.
						(await tx.doc(AgentDoc, created.id)).tools = tools
							.map((tool) => tool.name)
							.filter((name) => reading.includes(name));
						return { status: "running", checkpoint: { phase: "answer", conversationId: created.id } };
					}, context);
					return;
				}
				const child = await runtime.conversation(conversationId, context);
				if (child === undefined) throw new Error(`conversation ${conversationId} is missing`);
				const submission = await child.submit(
					{
						type: "input",
						content: questionInput(from, question),
						// Not a user entry: `recall` would give it back as what the human said.
						entry: { kind: "soma.agents.question" },
						requestId: `agent:${task.id}`,
					},
					context,
				);
				const stops = await runtime.watchDoc(Stops, asker.conversationId, context);
				const isStopped = (value: { readonly stops: readonly Stop[] } | undefined) =>
					value?.stops.some((stop) => stop.round === asker.round) === true;
				const settled = await Promise.race([
					submission.wait(context),
					runtime.waitForTask(asker.call, context).then(() => CUT),
					new Promise<Ending>((resolve) => {
						if (isStopped(stops?.value)) resolve(CUT);
						stops?.start(async (call) => {
							if (call.kind === "value" && isStopped(call.value)) resolve(CUT);
						});
					}),
					new Promise<Ending>((resolve) => {
						runtime.setTimer(
							() => resolve({ failure: `超過 ${Math.round(timeoutMs / 1000)} 秒還沒有答完` }),
							Math.max(0, deadline - runtime.now()),
						);
					}),
				]);
				await runtime.commit(async (tx) => {
					let ending: Ending;
					if (!("status" in settled)) ending = settled;
					else if (settled.type === "input" && settled.status === "done") {
						const reply = textOf(await tx.entry(settled.answer));
						ending = reply.trim() === "" ? { failure: "它的回答沒有文字" } : { reply };
					} else ending = { failure: settled.status === "unanswered" ? reasonOf(settled) : settled.status };
					await record(tx, asker.home, task.id, ending);
					// An aborted outcome ends the answering run first, when it still runs.
					return {
						status: "terminal",
						outcome:
							"reply" in ending ? { status: "completed", result: null } : { status: "aborted", reason: ending.failure },
					};
				}, context);
			},
		},
		abort: async (task, runtime, context) => {
			await runtime.commit(async (tx) => {
				await record(tx, task.input.asker.home, task.id, CUT);
				return { status: "terminal", outcome: { status: "aborted" } };
			}, context);
		},
	});

	function asking(from: string, mayAsk: MayAsk): Extension {
		const askAgent = defineTool({
			name: "ask_agent",
			description: askDescription(mayAsk),
			parameters: obj({
				agent: str({ description: "要問的 agent 的名稱" }),
				question: str({ description: "完整的問題，含回答所需要的一切" }),
			}),
			// A rerun after a restart finds the question its first run stored and waits for the same answer.
			replay: "safe",
			execute: async ({ agent, question }, api, context) => {
				if (!Object.hasOwn(mayAsk, agent)) return text(notAllowed(agent, mayAsk), true);
				const now = api.now();
				const asked = await api.commit(async (tx) => {
					const home = await homeOf(tx, api.conversationId);
					const { questions } = await tx.doc(Asked, home);
					const before = questions.find((each) => each.call === api.taskId);
					if (before !== undefined) return { id: before.id, home };
					// A running tool call is always in a run, and a run always has the input that started it.
					const round = (await tx.doc(LiveDoc, api.conversationId)).run?.inputs[0] as SubmissionId;
					if (questions.filter((each) => each.round === round).length >= MAX_QUESTIONS) return undefined;
					const conversationId =
						agent === MAIN_AGENT
							? ROOT_CONVERSATION_ID
							: (await tx.doc(Agents)).agents.find((each) => each.name === agent)?.conversationId;
					if (conversationId === undefined) throw new Error(`agent ${agent} has no conversation`);
					const id = await tx.createTask(
						Answering,
						{
							from,
							question,
							deadline: now + timeoutMs,
							asker: { home, conversationId: api.conversationId, call: api.taskId, round },
						},
						{ ownership: { kind: "conversation" }, conversationId, background: true },
					);
					questions.push({ id, call: api.taskId, round, at: now, to: agent, question });
					return { id, home };
				}, context);
				if (asked === undefined) return text(OVER_LIMIT, true);
				await api.waitForTask(asked.id, context);
				const ended = (await api.snapshot(Asked, asked.home, context))?.questions.find((each) => each.id === asked.id);
				return ended?.reply === undefined
					? text(endingText(agent, { failure: ended?.failure ?? "執行出錯" }), true)
					: text(endingText(agent, { reply: ended.reply }));
			},
		});

		const answers = defineTool({
			name: "agent_answers",
			description:
				"查你問過其他 agent 的問題和它們的回答，最新的在前。使用者追問某個結論的理由，而這段對話裡看不到當時的回答時，用它查。",
			parameters: obj({
				query: opt(str({ description: "以空白分隔的關鍵詞，每個詞都要出現在問題或回答裡；不填就列出最新的幾筆" })),
			}),
			replay: "safe",
			execute: async ({ query }, api, context) => {
				const home = await homeOfCall(api, context);
				return text(renderAnswers((await api.snapshot(Asked, home, context))?.questions ?? [], query));
			},
		});

		return defineExtension({ name: `soma.agents.ask.${from}`, tools: [askAgent, answers] });
	}

	return { answering: defineExtension({ name: "soma.agents.answer", tasks: [Answering] }), asking };
}
