import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Conversation, Extension, Harness, JsonObject } from "@earendil-works/pi-durable";
import { afterEach, expect, test, vi } from "vitest";
import { FakeAgentPort } from "../src/adapters/fake-agent/index.ts";
import { FakeBotApi } from "../src/adapters/fake-telegram/index.ts";
import { recordsClient, runTelegram } from "../src/adapters/telegram/index.ts";
import { Agents, agentTools, openAgent } from "../src/core/agents.ts";
import { askExtension } from "../src/core/extensions/ask/index.ts";
import { dispatchExtension } from "../src/core/extensions/dispatch/index.ts";
import { inspectExtension } from "../src/core/extensions/inspect/index.ts";
import { mcpExtension, mcpTools, SENTENCE, type ToolClient } from "../src/core/extensions/mcp/index.ts";
import { AgentCurated, AgentFacts, Curated, Facts, memory, memoryOf } from "../src/core/extensions/memory/index.ts";
import { schedule } from "../src/core/extensions/schedule/index.ts";
import { recurring } from "../src/core/extensions/schedule/recurring.ts";
import { openHarness, openStorage } from "../src/core/harness.ts";
import { openHumanPort } from "../src/core/human-port.ts";
import { openItemMessages, openOutbox } from "../src/core/outbox.ts";

const context = BACKGROUND_CONTEXT;
const CHAT = 42;
const TELEGRAM = "chat.telegram";
const model = { provider: "faux", modelId: "faux-1" };
const ROLE = "你是投資助理。";
const MEMORY = [
	"remember",
	"revise_memory",
	"forget_memory",
	"memory_history",
	"restore_memory",
	"recall",
	"mark_denied",
] as const;
const INSPECTED = ["failures", "usage", "decisions", "jobs", "checkins"] as const;
const TOOLS = [...MEMORY, "inspect", "ask", "files_append", "schedule_recurring"];

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

const textOf = (content: unknown) =>
	typeof content === "string"
		? content
		: (content as { type: string; text?: string }[]).map((block) => block.text ?? "").join("");

/**
 * The model of both agents: on 「呼叫 <tool> <json args>」 it calls the tool, on 「壞掉」 it
 * fails with those words, and else it says the words back, since `recall` finds them in its answer. Each request is kept as the model saw it.
 */
function fauxModel() {
	const requests: TranscriptContext[] = [];
	const faux = fauxProvider();
	faux.setResponses(
		Array.from({ length: 400 }, () => (request: TranscriptContext) => {
			requests.push(request);
			const last = request.messages.findLast((message) => message.role !== "system");
			const said = textOf(last?.content ?? "");
			// Not the result itself outside a rule's run: `recall` would find the query in the answer.
			if (last?.role === "toolResult")
				return fauxAssistantMessage(JSON.stringify(request.messages).includes("Scheduled run of") ? said : "完成。");
			if (said.includes("壞掉")) return fauxAssistantMessage("", { stopReason: "error", errorMessage: said });
			const call = /呼叫 (\S+) (\{.*\})/s.exec(said);
			if (call?.[1] === undefined || call[2] === undefined) return fauxAssistantMessage(`收到：${said}`);
			return fauxAssistantMessage([fauxToolCall(call[1], JSON.parse(call[2]))], { stopReason: "toolUse" });
		}),
	);
	const models = createModels();
	models.setProvider(faux.provider);
	return { models, requests };
}

/** The two bots, which outlive a process: their update ids go on, and soma takes no update twice. */
async function openBots() {
	const open = async (token: string) => {
		const api = new FakeBotApi(token);
		cleanup.push(() => api.close());
		return { token, api, apiBase: await api.listen() };
	};
	return { main: await open("111:main"), other: await open("222:investing") };
}
type Bots = Awaited<ReturnType<typeof openBots>>;

/** One soma process on `db` with the main agent and, unless `tools` is undefined, `investing`, wired as main.ts wires them. */
async function soma(db: string, tools: readonly string[] | undefined = TOOLS, bots?: Bots) {
	const { models, requests } = fauxModel();
	const storage = await openStorage(db);
	const calls: unknown[] = [];
	const client: ToolClient = {
		async listTools() {
			const inputSchema = { type: "object" as const, properties: { line: { type: "string" } } };
			return [{ name: "append", description: "Append a line.", inputSchema }];
		},
		async callTool(_tool, args) {
			calls.push(JSON.parse(JSON.stringify(args)));
			return { content: [{ type: "text", text: "appended" }] };
		},
	};
	const ports = new FakeAgentPort();
	const files = await mcpExtension("files", client, { storage, interfaces: [TELEGRAM] });
	const common: Extension[] = [
		schedule((id, c) => harness.abortTask(id, c)),
		// A rule is due half a second after it is made, and then not again within a test.
		recurring({ nextFire: (_cron, after) => after + (fired++ === 0 ? 500 : 3_600_000) }),
		inspectExtension(storage),
		askExtension({ storage, interfaces: [TELEGRAM] }),
		files,
	];
	let fired = 0;
	const main = [memory, dispatchExtension(ports, async (_repo, card) => `# ${card}`), ...common];
	const { missing, ...runsWith } = agentTools(tools ?? [], [], [memoryOf("investing"), ...common]);
	const harness: Harness = await openHarness(storage, [...new Set([...main, ...runsWith.extensions])], context, {
		models,
		settings: { extensions: main },
	});
	const root = await harness.root(context, { agent: { model } });
	const investing =
		tools === undefined
			? undefined
			: await openAgent(harness, "investing", { model, instructions: ROLE, ...runsWith }, context);

	async function serve(conversation: Conversation, { token, api, apiBase }: Bots["main"], agent?: string) {
		const human = await openHumanPort(harness, conversation, ports, context, {
			defaultTarget: TELEGRAM,
			storage,
			tools: mcpTools([{ name: "files", client }]),
			...(agent !== undefined && { agent }),
		});
		const controller = new AbortController();
		const running = runTelegram({
			human,
			token,
			chatId: CHAT,
			apiBase,
			signal: controller.signal,
			onError: vi.fn(),
			outbox: openOutbox(conversation, recordsClient(token), context),
			items: openItemMessages(conversation, recordsClient(token), context),
		});
		return {
			api,
			conversation,
			/** The human says `text` to this bot; resolves with its answer. */
			async say(text: string) {
				const before = api.sent.length;
				api.deliver(text, CHAT);
				await vi.waitFor(() => expect(api.sent.length).toBeGreaterThan(before), { timeout: 5000 });
				await conversation.waitForIdle(context);
				return api.sent
					.slice(before)
					.map((each) => each.text)
					.join("\n");
			},
			/** The last result of the tool, called in a round of this agent's. */
			async call(tool: string, args: JsonObject = {}) {
				const before = requests.length;
				const sent = api.sent.length;
				api.deliver(`呼叫 ${tool} ${JSON.stringify(args)}`, CHAT);
				let result: string | undefined;
				await vi.waitFor(
					() => {
						const message = requests
							.slice(before)
							.map((request) => request.messages.findLast((each) => each.role !== "system"))
							.find((each) => each?.role === "toolResult");
						expect(message).toBeDefined();
						result = textOf(message?.content ?? "");
					},
					{ timeout: 5000 },
				);
				await conversation.waitForIdle(context);
				await vi.waitFor(() => expect(api.sent.length).toBeGreaterThan(sent), { timeout: 5000 });
				return result ?? "";
			},
			async close() {
				controller.abort();
				await running;
				await human.close();
			},
		};
	}
	const served = bots ?? (await openBots());
	const mainBot = await serve(root, served.main);
	const otherBot = investing && (await serve(investing, served.other, "investing"));
	harness.resume();
	let closed = false;
	const close = async () => {
		if (closed) return;
		closed = true;
		await Promise.all([mainBot.close(), otherBot?.close()]);
		await harness.close(context);
	};
	cleanup.push(close);
	return { harness, main: mainBot, other: otherBot as typeof mainBot, requests, missing, calls, close };
}

async function database() {
	const directory = await mkdtemp(join(tmpdir(), "soma-agents-"));
	cleanup.push(() => rm(directory, { recursive: true, force: true }));
	return join(directory, "soma.sqlite");
}

type Prompt = { role: string; content: unknown; toolsAdded?: { name: string }[]; toolsRemoved?: { name: string }[] };
const prompts = (request: TranscriptContext | undefined) =>
	((request?.messages ?? []) as unknown as Prompt[]).filter((message) => message.role === "system");
/** The sections a request states, every change of them included. */
const system = (request: TranscriptContext | undefined) => JSON.stringify(prompts(request));
/** The tools a request offers, its system messages replayed in order. */
function offered(request: TranscriptContext | undefined) {
	const names = new Set<string>();
	for (const message of prompts(request)) {
		for (const tool of message.toolsAdded ?? []) names.add(tool.name);
		for (const tool of message.toolsRemoved ?? []) names.delete(tool.name);
	}
	return [...names].sort();
}

test("each bot's message is answered by that bot only, and the instructions reach the second agent only", async () => {
	const { main, other, requests } = await soma(await database());

	await main.say("你好");
	expect(system(requests.at(-1))).not.toContain(ROLE);
	expect([main.api.sent.length, other.api.sent.length]).toEqual([1, 0]);

	await other.say("你好");
	expect(system(requests.at(-1))).toContain(ROLE);
	expect([main.api.sent.length, other.api.sent.length]).toEqual([1, 1]);
});

test("no memory tool, recall or inspect of either agent returns anything of the other, before or after a restart", async () => {
	const db = await database();
	const secrets = { main: "企鵝", other: "長頸鹿" } as const;
	const bots = await openBots();
	const first = await soma(db, TOOLS, bots);
	for (const who of ["main", "other"] as const) {
		await first[who].say(`聊天裡的暗號是${secrets[who]}甲`);
		await first[who].call("remember", { text: `記下的暗號是${secrets[who]}乙` });
		// A failed round is a run record `inspect` lists, and a fact `recall` finds by its kind.
		first[who].api.deliver(`壞掉 ${secrets[who]}丙`, CHAT);
		await vi.waitFor(() => expect(first[who].api.sent.at(-1)?.text).toContain("丙"), { timeout: 5000 });
		await first[who].call("revise_memory", {
			line: 1,
			text: `改過的暗號是${secrets[who]}丁`,
			reason: `${secrets[who]}戊`,
			evidence: ["entry:1"],
		});
	}

	// The word of the other looked for differs each time: the call that looks is itself what the human typed here.
	const check = async (process: Awaited<ReturnType<typeof soma>>, foreign: (secret: string) => string) => {
		for (const [who, foe] of [
			["main", "other"],
			["other", "main"],
		] as const) {
			const mine = process[who];
			const theirs = process[foe].conversation.id;
			const own = await mine.call("recall", { query: "暗號" });
			expect(own).toContain(`使用者：聊天裡的暗號是${secrets[who]}甲`);
			const results = [
				own,
				await mine.call("recall", { query: "model_error" }),
				await mine.call("memory_history", { line: 1 }),
				await mine.call("revise_memory", { line: 1, text: "x", reason: "r", evidence: [] }),
				await mine.call("restore_memory", { line: 1, version: 9, reason: "r", evidence: ["entry:1"] }),
				await mine.call("forget_memory", { line: 99, reason: "r", evidence: ["entry:1"] }),
			];
			// The one failed round of its own, and not the other's.
			expect(results[1]?.match(/model_error/g)).toHaveLength(1);
			expect(results[2]).toContain(`${secrets[who]}乙`);
			for (const what of INSPECTED) {
				const rows = await mine.call("inspect", { what, limit: 50 });
				results.push(rows);
				for (const row of (JSON.parse(rows) as { items: { conversationId?: number }[] }).items)
					expect(row.conversationId).not.toBe(theirs);
			}
			expect(results.join("\n")).toContain(`壞掉 ${secrets[who]}丙`);
			expect(results.join("\n")).not.toContain(secrets[foe]);
			const query = foreign(secrets[foe]);
			expect(await mine.call("recall", { query })).toBe(`沒有找到符合「${query}」的紀錄。`);
			const prompt = system(process.requests.at(-1));
			expect(prompt).toContain(`改過的暗號是${secrets[who]}丁`);
			expect(prompt).not.toContain(secrets[foe]);
		}
		// Each round that failed is a fact of its own agent's, and of no other's.
		const facts = {
			main: (await process.harness.snapshot(Facts, context))?.rows ?? [],
			other: (await process.harness.snapshot(AgentFacts, "investing", context))?.rows ?? [],
		};
		expect([facts.main.length, facts.other.length]).toEqual([1, 1]);
		expect(facts.main[0]?.refs?.submission).not.toBe(facts.other[0]?.refs?.submission);
	};
	await check(first, (secret) => secret);
	const conversation = first.other.conversation.id;
	await first.close();

	const second = await soma(db, TOOLS, bots);
	expect(second.other.conversation.id).toBe(conversation);
	await check(second, (secret) => `${secret}甲`);
}, 60_000);

test("the second agent is offered exactly the tools its config lists, a dispatch tool never", async () => {
	const { other, main, requests, missing } = await soma(await database(), [
		"recall",
		"dispatch",
		"ask",
		"jobs",
		"nope",
	]);

	expect(missing).toEqual(["dispatch", "jobs", "nope"]);
	expect((await other.conversation.agent(context)).tools.map((tool) => tool.name)).toEqual(["recall", "ask"]);
	await other.say("你好");
	expect(offered(requests.at(-1))).toEqual(["ask", "recall"]);
	await main.say("你好");
	expect(offered(requests.at(-1))).toContain("dispatch");
});

test("a tool taken out of the config is gone at the next start", async () => {
	const db = await database();
	await (await soma(db, ["recall", "ask"])).close();
	const { other } = await soma(db, ["recall"]);
	expect((await other.conversation.agent(context)).tools.map((tool) => tool.name)).toEqual(["recall"]);
});

test("a recurring rule of the second agent fires with its tools only, and recalls its own conversations only", async () => {
	const { main, other, requests } = await soma(await database(), ["recall", "schedule_recurring"]);
	await main.say("主要的暗號是企鵝");
	await other.say("投資的暗號是長頸鹿");
	const before = requests.length;
	await other.call("schedule_recurring", { cron: "* * * * *", instruction: '呼叫 recall {"query":"暗號"}' });

	await vi.waitFor(() => expect(other.api.sent.at(-1)?.text).toMatch(/^\[通知\] \[schedule \d+/), { timeout: 10_000 });
	const told = other.api.sent.at(-1)?.text ?? "";
	expect(told).toContain("長頸鹿");
	expect(told).not.toContain("企鵝");
	// The rule's own input holds the query too, and no human typed it.
	expect(told).toContain("使用者：投資的暗號是長頸鹿");
	expect(told).not.toContain("Scheduled run of");
	const fire = requests
		.slice(before)
		.filter((request) => JSON.stringify(request.messages).includes("Scheduled run of"));
	expect(offered(fire[0])).toEqual(["recall"]);
	expect(main.api.sent).toHaveLength(1);
}, 20_000);

test("an approval and a question show in the asking agent's bot only, and only a press there settles them", async () => {
	const { main, other, calls } = await soma(await database());
	const buttons = (bot: typeof main) =>
		bot.api.sent
			.flatMap((each) => each.reply_markup?.inline_keyboard.flat() ?? [])
			.map((each) => each.callback_data ?? "");
	for (const [asking, idle] of [
		[other, main],
		[main, other],
	] as const) {
		const quiet = idle.api.sent.length;
		const ran = calls.length;
		const seen = buttons(asking).length;
		await asking.call("files_append", { line: "買進", [SENTENCE]: "在檔案加一行。" });
		await vi.waitFor(() => expect(buttons(asking).length).toBe(seen + 2));
		const allow = buttons(asking)[seen] as string;

		// The same press seen by the other bot finds no such question there.
		idle.api.press(allow, CHAT, 1);
		await vi.waitFor(() =>
			expect(idle.api.calls).toContainEqual({
				method: "answerCallbackQuery",
				params: expect.objectContaining({ text: expect.stringContaining("找不到這個問題") }),
			}),
		);
		expect(calls).toHaveLength(ran);

		asking.api.press(allow, CHAT);
		await vi.waitFor(() => expect(calls).toHaveLength(ran + 1));
		expect(calls.at(-1)).toEqual({ line: "買進" });
		await vi.waitFor(() => expect(asking.api.sent.some((each) => each.text.includes("已執行一次"))).toBe(true));
		await asking.conversation.waitForIdle(context);
		// Its outcome went to the model under the interface's kind, and no human typed it.
		const found = await asking.call("recall", { query: "files_append" });
		expect(found).toContain("使用者：呼叫 files_append");
		expect(found).not.toContain("使用者：[approval");

		const asked = buttons(asking).length;
		await asking.call("ask", { question: "要現在看嗎？", options: ["現在", "晚點"] });
		await vi.waitFor(() => expect(buttons(asking).length).toBe(asked + 2));
		const sent = asking.api.sent.length;
		asking.api.press(buttons(asking)[asked] as string, CHAT);
		await vi.waitFor(() => expect(asking.api.sent.length).toBeGreaterThan(sent));
		expect(idle.api.sent).toHaveLength(quiet);
	}
}, 30_000);

test("a db from before there were agents keeps every line, revision and fact for the main agent, the second starting empty", async () => {
	const db = await database();
	const before = await soma(db, undefined);
	await before.main.call("remember", { text: "早上喝黑咖啡" });
	await before.main.call("remember", { text: "週三開會" });
	await before.main.call("revise_memory", { line: 1, text: "早上喝茶", reason: "改了", evidence: ["entry:1"] });
	before.main.api.deliver("壞掉", CHAT);
	await vi.waitFor(async () => expect((await before.harness.snapshot(Facts, context))?.rows).toHaveLength(1));
	const kept = {
		curated: await before.harness.snapshot(Curated, context),
		facts: await before.harness.snapshot(Facts, context),
	};
	expect([kept.curated?.lines.length, kept.curated?.history.length]).toEqual([2, 1]);
	await before.close();

	const after = await soma(db);
	expect(await after.harness.snapshot(Curated, context)).toEqual(kept.curated);
	expect(await after.harness.snapshot(Facts, context)).toEqual(kept.facts);
	await after.other.call("remember", { text: "只看大盤" });
	expect((await after.harness.snapshot(AgentCurated, "investing", context))?.lines.map((each) => each.id)).toEqual([1]);
	expect(await after.harness.snapshot(Curated, context)).toEqual(kept.curated);
	expect((await after.harness.snapshot(Agents, context))?.agents).toEqual([
		{ name: "investing", conversationId: after.other.conversation.id },
	]);
});
