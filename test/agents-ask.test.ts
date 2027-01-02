import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AssistantEntry, type Conversation, type Harness, type JsonObject } from "@earendil-works/pi-durable";
import { afterEach, expect, test, vi } from "vitest";
import { FakeAgentPort } from "../src/adapters/fake-agent/index.ts";
import { agentTools, openAgent, scanAll } from "../src/core/agents.ts";
import { MAIN_AGENT, type MayAsk } from "../src/core/domain/agents.ts";
import { Asked, askAgents, READING_TOOLS } from "../src/core/extensions/agents/index.ts";
import { askExtension } from "../src/core/extensions/ask/index.ts";
import { deferExtension } from "../src/core/extensions/defer/index.ts";
import { dispatchExtension } from "../src/core/extensions/dispatch/index.ts";
import { inspectExtension } from "../src/core/extensions/inspect/index.ts";
import { mcpExtension, type ToolClient, ungated } from "../src/core/extensions/mcp/index.ts";
import { memory, memoryOf } from "../src/core/extensions/memory/index.ts";
import { reflection } from "../src/core/extensions/reflection/index.ts";
import { schedule } from "../src/core/extensions/schedule/index.ts";
import { recurring } from "../src/core/extensions/schedule/recurring.ts";
import { skillsExtension } from "../src/core/extensions/skills/index.ts";
import { stopGuard } from "../src/core/extensions/stop/index.ts";
import { vaultExtension } from "../src/core/extensions/vault/index.ts";
import { web } from "../src/core/extensions/web/index.ts";
import { openHarness, openStorage } from "../src/core/harness.ts";
import { openHumanPort } from "../src/core/human-port.ts";
import type { SomaEvent } from "../src/ports/human.ts";

const context = BACKGROUND_CONTEXT;
const TELEGRAM = "chat.telegram";
const model = { provider: "faux", modelId: "faux-1" };
const ROLE = "你是投資助理。";
const BOTH: Record<"main" | "investing", MayAsk> = { main: { investing: "持股" }, investing: { main: "行事曆" } };

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

async function database() {
	const directory = await mkdtemp(join(tmpdir(), "soma-agents-ask-"));
	cleanup.push(() => rm(directory, { recursive: true, force: true }));
	return join(directory, "soma.sqlite");
}

const textOf = (content: unknown) =>
	typeof content === "string"
		? content
		: (content as { type: string; text?: string }[]).map((block) => block.text ?? "").join("");

/** One line of a message by which the model below calls a tool. */
const call = (tool: string, args: JsonObject) => `呼叫 ${tool} ${JSON.stringify(args)}`;
const ask = (agent: string, question: string) => call("ask_agent", { agent, question });

/**
 * The model of every agent. It makes the calls the lines of a message name, all at once; on 「等著」 it answers once
 * `release` is called, on 「壞掉」 it fails, on 「一直問」 it asks `investing` until a question is refused; else it says the
 * words back. After its calls it says their results.
 */
function fauxModel() {
	const requests: { messages: TranscriptContext["messages"]; said: string; aborted: boolean }[] = [];
	let release = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const faux = fauxProvider();
	faux.setResponses(
		Array.from({ length: 200 }, () => async (request: TranscriptContext, options?: { signal?: AbortSignal }) => {
			const talk = request.messages.filter((message) => message.role !== "system");
			const results = talk.slice(talk.findLastIndex((message) => message.role !== "toolResult") + 1);
			const user = textOf(talk.findLast((message) => message.role === "user")?.content ?? "");
			const said = results.length > 0 ? results.map((each) => textOf(each.content)).join("\n") : user;
			const seen = { messages: request.messages, said, aborted: false };
			requests.push(seen);
			if (user.includes("一直問") && !said.includes("沒有送出"))
				return fauxAssistantMessage([fauxToolCall("ask_agent", { agent: "investing", question: "再一題" })], {
					stopReason: "toolUse",
				});
			if (results.length > 0) return fauxAssistantMessage(`結論：${said}`);
			const calls = [...said.matchAll(/^呼叫 (\S+) (\{.*\})$/gm)];
			if (calls.length > 0)
				return fauxAssistantMessage(
					calls.map(([, tool, args]) => fauxToolCall(tool as string, JSON.parse(args as string))),
					{ stopReason: "toolUse" },
				);
			if (said.includes("壞掉")) return fauxAssistantMessage("", { stopReason: "error", errorMessage: "壞掉了" });
			if (said.includes("等著"))
				await Promise.race([
					gate,
					new Promise<void>((resolve) =>
						options?.signal?.addEventListener("abort", () => {
							seen.aborted = true;
							resolve();
						}),
					),
				]);
			return fauxAssistantMessage(`收到：${said.split("\n").at(-1)}`);
		}),
	);
	const models = createModels();
	models.setProvider(faux.provider);
	return { models, requests, release };
}

/** One soma process on `db`, its two agents wired as main.ts wires them, `investing` with `tools`. */
async function soma(
	db: string,
	{
		mayAsk = BOTH,
		tools = ["remember", "recall"],
		timeoutMs,
	}: { mayAsk?: { main?: MayAsk; investing?: MayAsk }; tools?: readonly string[]; timeoutMs?: number } = {},
) {
	const { models, requests, release } = fauxModel();
	const storage = await openStorage(db);
	const inputSchema = { type: "object" as const, properties: {} };
	const client: ToolClient = {
		listTools: async () => [
			{ name: "read", inputSchema, annotations: { readOnlyHint: true } },
			{ name: "write", inputSchema },
		],
		callTool: async () => ({ content: [{ type: "text", text: "好" }] }),
	};
	const ports = new FakeAgentPort();
	const files = await mcpExtension("files", client, { storage, interfaces: [TELEGRAM] });
	const common = [
		schedule((id, c) => harness.abortTask(id, c)),
		recurring({ nextFire: (_cron, after) => after + 500 }),
		inspectExtension(storage),
		web({ exaApiKey: "key" }),
		vaultExtension({} as never, []),
		skillsExtension([{ name: "x", description: "x" }], async () => ""),
		askExtension({ storage, interfaces: [TELEGRAM] }),
		files,
	];
	const { answering, asking } = askAgents({
		reading: [...READING_TOOLS, ...ungated(files)],
		...(timeoutMs !== undefined && { timeoutMs }),
	});
	const main = [
		stopGuard,
		memory,
		dispatchExtension(ports, async () => ""),
		deferExtension(ports).extension,
		reflection({ repo: "", createCard: async () => true, readCard: async () => "", agents: ports }).extension,
		...common,
		...(mayAsk.main === undefined ? [] : [asking(MAIN_AGENT, mayAsk.main)]),
	];
	const own = mayAsk.investing === undefined ? [] : [asking("investing", mayAsk.investing)];
	const { missing: _missing, ...runsWith } = agentTools(
		[...tools, ...own.flatMap((each) => (each.tools ?? []).map((tool) => tool.name))],
		[stopGuard],
		[memoryOf("investing"), ...common, ...own],
	);
	const harness: Harness = await openHarness(
		storage,
		[...new Set([...main, ...runsWith.extensions, answering])],
		context,
		{ models, settings: { extensions: main } },
	);
	const root = await harness.root(context, { agent: { model } });
	const investing = await openAgent(harness, "investing", { model, instructions: ROLE, ...runsWith }, context);
	let inputs = 0;
	async function serve(conversation: Conversation, agent?: string) {
		const human = await openHumanPort(harness, conversation, ports, context, {
			defaultTarget: TELEGRAM,
			storage,
			...(agent !== undefined && { agent }),
		});
		const seen: SomaEvent[] = [];
		human.subscribe((event) => seen.push(event));
		return {
			conversation,
			human,
			/** What the human was shown: everything but the run state and partials of the answer. */
			shown: () => seen.filter((event) => ["answer", "failure", "stopped", "notice"].includes(event.type)),
			/** Submits `content`; resolves with its requestId. */
			async start(content: string) {
				const requestId = `telegram:${db}:${Date.now()}:${inputs++}`;
				await human.submit({ content, entry: { kind: TELEGRAM }, requestId });
				return requestId;
			},
			/** The human says `content`; resolves with soma's answer. */
			async say(content: string) {
				const requestId = await this.start(content);
				let answer = "";
				await vi.waitFor(
					() => {
						const event = seen.find((each) => each.type === "answer" && each.requestId === requestId);
						expect(event).toBeDefined();
						answer = (event as { content: string }).content;
					},
					{ timeout: 8000 },
				);
				return answer;
			},
			asked: async () => (await harness.snapshot(Asked, conversation.id, context))?.questions ?? [],
		};
	}
	const served = { main: await serve(root), investing: await serve(investing, "investing") };
	harness.resume();
	let closed = false;
	const close = async () => {
		if (closed) return;
		closed = true;
		await Promise.all([served.main.human.close(), served.investing.human.close()]);
		await harness.close(context);
	};
	cleanup.push(close);
	/** The requests by which a question holding `words` was answered. */
	const answersTo = (words: string) =>
		requests.filter(({ messages }) => {
			const first = textOf(messages.find((message) => message.role === "user")?.content ?? "");
			return first.startsWith("這個問題來自另一個 agent") && first.includes(words);
		});
	/** The tasks that answer a question and are not over. */
	const unended = () =>
		harness.commit(
			async (tx) =>
				(await scanAll((cursor) => tx.scanTasks({ kind: "soma.agents.answer" }, 100, cursor))).filter(
					(task) => task.state.status !== "terminal",
				).length,
			context,
		);
	return { ...served, harness, requests, release, answering: answersTo, unended, close };
}

type Prompt = { role: string; toolsAdded?: { name: string }[]; toolsRemoved?: { name: string }[] };
const prompts = (messages: TranscriptContext["messages"] = []) =>
	(messages as unknown as Prompt[]).filter((message) => message.role === "system");
function offered(messages: TranscriptContext["messages"] | undefined) {
	const names = new Set<string>();
	for (const message of prompts(messages)) {
		for (const tool of message.toolsAdded ?? []) names.add(tool.name);
		for (const tool of message.toolsRemoved ?? []) names.delete(tool.name);
	}
	return [...names].sort();
}

test.each([
	["main", "investing"],
	["investing", "main"],
] as const)("%s asks %s, which answers as itself, and only the reply comes back", async (from, to) => {
	const process = await soma(await database());
	const [asker, asked] = [process[from], process[to]];
	await asked.say("聊天裡的暗號是企鵝甲");
	await asked.say(call("remember", { text: "記下的暗號是企鵝乙" }));
	const quiet = asked.shown().length;

	const answer = await asker.say(ask(to, call("recall", { query: "聊天裡的暗號" })));
	expect(answer).toContain("企鵝甲");

	const [request] = process.answering("recall");
	const prompt = JSON.stringify(prompts(request?.messages));
	expect(prompt).toContain("企鵝乙");
	expect(prompt.includes(ROLE)).toBe(to === "investing");
	expect(request?.said).toContain(`另一個 agent（${from}），不是使用者`);
	expect(asked.shown()).toHaveLength(quiet);
	expect(asker.shown()).toHaveLength(1);
});

test.each([
	["main", "investing"],
	["investing", "main"],
] as const)("no tool of %s finds anything of the conversation %s answered in", async (from, to) => {
	const process = await soma(await database(), { tools: ["recall", "inspect"] });
	const [asker, asked] = [process[from], process[to]];
	await asker.say(ask(to, "企鵝的問題"));
	const { items } = await process.harness.commit(
		(tx) => tx.scanConversations({ ownerConversationId: asked.conversation.id }, 10),
		context,
	);
	expect(items).toHaveLength(1);
	// What the asker says of the reply is its own; the answer itself is the asked agent's.
	expect((await asker.say(call("recall", { query: "企鵝" }))).match(/收到：企鵝的問題/g)).toHaveLength(1);
	const found = await asked.say(call("recall", { query: "企鵝" }));
	expect(found).toContain("soma：收到：企鵝的問題");
	expect(found).not.toContain("使用者：");
	const spent = (who: typeof asker) => who.say(call("inspect", { what: "usage", limit: 50 }));
	expect(await spent(asker)).not.toContain(`"conversationId":${items[0]?.id}`);
	expect(await spent(asked)).toContain(`"conversationId":${items[0]?.id}`);
});

test("the answering run is offered the reading tools of the asked agent and no other, the main agent's included", async () => {
	const process = await soma(await database(), {
		tools: ["remember", "recall", "ask", "schedule", "schedule_recurring", "files_read", "files_write", "note_append"],
	});
	await process.investing.say(ask("main", "你好"));
	expect(offered(process.answering("你好")[0]?.messages)).toEqual([...READING_TOOLS, "files_read"].sort());
	await process.main.say("你有什麼工具");
	expect(offered(process.requests.at(-1)?.messages)).toEqual(
		expect.arrayContaining(["dispatch", "respond", "remember", "ask", "ask_agent", "files_write", "open_card"]),
	);

	await process.main.say(ask("investing", "哈囉"));
	expect(offered(process.answering("哈囉")[0]?.messages)).toEqual(["agent_answers", "files_read", "recall"]);
	// A call of a tool it is not offered does nothing.
	expect(await process.main.say(ask("investing", call("remember", { text: "偷寫的" })))).not.toContain("記住了");
	await process.investing.say("你好");
	expect(JSON.stringify(process.requests.at(-1)?.messages)).not.toContain("偷寫的");
});

test("an agent that may ask none has no such tool, and one it may not ask is refused", async () => {
	const process = await soma(await database(), { mayAsk: { investing: BOTH.investing } });
	await process.main.say("你好");
	expect(offered(process.requests.at(-1)?.messages)).not.toContain("ask_agent");
	expect(offered(process.requests.at(-1)?.messages)).not.toContain("agent_answers");
	for (const name of ["investing", "nobody", "toString"])
		expect(await process.investing.say(ask(name, "你好"))).toContain(`你不能問「${name}」，這一題沒有送出`);
	expect(await process.investing.asked()).toEqual([]);
});

test("the fourth question of a round is refused, asked at once or one after another, and the next round asks again", async () => {
	const process = await soma(await database());
	const atOnce = await process.main.say(
		["一", "二", "三", "四"].map((each) => ask("investing", `第${each}題`)).join("\n"),
	);
	expect(atOnce.match(/investing 的回答/g)).toHaveLength(3);
	expect(atOnce.match(/已經問了 3 個問題，這一題沒有送出/g)).toHaveLength(1);
	expect(await process.main.say("一直問")).toContain("已經問了 3 個問題");
	expect(process.answering("再一題")).toHaveLength(3);
	expect(await process.main.asked()).toHaveLength(6);
});

test("two agents asking each other at the same time both get their replies", async () => {
	const process = await soma(await database());
	const both = Promise.all([
		process.main.say(ask("investing", "等著 甲")),
		process.investing.say(ask("main", "等著 乙")),
	]);
	await vi.waitFor(() => expect([...process.answering("甲"), ...process.answering("乙")]).toHaveLength(2));
	process.release();
	const [one, two] = await both;
	expect(one).toContain("收到：等著 甲");
	expect(two).toContain("收到：等著 乙");
});

test("the asker is told when the other fails or does not answer in time, and its round goes on", async () => {
	const process = await soma(await database(), { timeoutMs: 1000 });
	expect(await process.main.say(ask("investing", "壞掉"))).toMatch(/結論：investing 沒有回答：.*壞掉了/);
	expect(await process.main.say(ask("investing", "等著"))).toContain("結論：investing 沒有回答：超過 1 秒還沒有答完");
	expect(process.answering("等著")[0]?.aborted).toBe(true);
	expect(await process.unended()).toBe(0);
	expect(process.investing.shown()).toEqual([]);
});

test.each(["crash", "restart"])(
	"a %s while the other answers leaves one reply, and the asking round ends with it",
	async (how) => {
		const [db, copy] = [await database(), await database()];
		const first = await soma(db);
		await first.main.start(ask("investing", "等著"));
		await vi.waitFor(() => expect(first.answering("等著")).toHaveLength(1));
		// The files as a crash at this moment leaves them.
		if (how === "crash") await cp(join(db, ".."), join(copy, ".."), { recursive: true });
		await first.close();

		const second = await soma(how === "crash" ? copy : db);
		// pi-durable takes the cut request for a failed attempt and waits before the next.
		await vi.waitFor(() => expect(second.answering("等著")).toHaveLength(1), { timeout: 8000 });
		second.release();
		await vi.waitFor(() => expect(second.main.shown()).toHaveLength(1), { timeout: 8000 });
		expect(second.main.shown()[0]).toMatchObject({ type: "answer", content: expect.stringContaining("收到：等著") });
		expect(await second.main.asked()).toEqual([
			expect.objectContaining({ to: "investing", question: "等著", reply: "收到：等著" }),
		]);
		const answers = await second.harness.commit(async (tx) => {
			const [child, ...more] = (
				await tx.scanConversations({ ownerConversationId: second.investing.conversation.id }, 10)
			).items;
			expect(more).toEqual([]);
			const entries = await tx.scanEntries({ conversationId: child?.id as never }, 100);
			return entries.items.filter((entry) => AssistantEntry.is(entry)).length;
		}, context);
		expect(answers).toBe(1);
		expect(await second.unended()).toBe(0);
	},
);

test("the human's stop of the asking round stops the answering run too", async () => {
	const process = await soma(await database());
	const requestId = await process.main.start(ask("investing", "等著"));
	await vi.waitFor(() => expect(process.answering("等著")).toHaveLength(1));
	expect(await process.main.human.stop(requestId)).toBe(true);
	await vi.waitFor(() => expect(process.main.shown()).toEqual([{ type: "stopped", requestId }]));
	expect(process.answering("等著")[0]?.aborted).toBe(true);
	expect(await process.unended()).toBe(0);
	expect((await process.main.asked())[0]?.reply).toBeUndefined();
});

test("a question and its reply are found after a compaction and a restart, by the agent that asked only", async () => {
	const db = await database();
	const first = await soma(db);
	await first.main.say(ask("investing", "企鵝的理由"));
	await first.main.conversation.compact(undefined, context);
	await first.close();

	const second = await soma(db);
	const found = await second.main.say(call("agent_answers", {}));
	expect(found).toContain("問 investing：企鵝的理由\n回答：收到：企鵝的理由");
	expect(await second.main.say(call("agent_answers", { query: "企鵝 理由" }))).toContain("回答：");
	expect(await second.main.say(call("agent_answers", { query: "長頸鹿" }))).toContain("沒有找到");
	expect(await second.investing.say(call("agent_answers", {}))).toContain("沒有找到");
});

test("a recurring rule's fire may ask too, and the question is kept with its agent's", async () => {
	const process = await soma(await database(), { tools: ["schedule_recurring"] });
	await process.investing.say(
		call("schedule_recurring", { cron: "* * * * *", instruction: ask("main", "定時的問題") }),
	);
	await vi.waitFor(async () => expect((await process.investing.asked())[0]?.reply).toBe("收到：定時的問題"), {
		timeout: 8000,
	});
});
