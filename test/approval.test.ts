import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Harness, JsonObject } from "@earendil-works/pi-durable";
import { afterEach, expect, test, vi } from "vitest";
import { FakeAgentPort } from "../src/adapters/fake-agent/index.ts";
import { APPROVAL_CHARS, approvalText, SENTENCE_CHARS, shownDetails } from "../src/core/approval.ts";
import { Questions } from "../src/core/extensions/ask/index.ts";
import {
	connectStdio,
	mcpExtension,
	mcpTools,
	runsWithoutApproval,
	SENTENCE,
	type ToolClient,
	withoutSentence,
} from "../src/core/extensions/mcp/index.ts";
import { openHarness, openStorage } from "../src/core/harness.ts";
import { openHumanPort } from "../src/core/human-port.ts";
import { NOTICE } from "../src/core/notice.ts";
import type { SomaEvent } from "../src/ports/human.ts";
import { CHECK_MODEL, CHECK_SENTENCE, openCore, slots } from "./checkin-core.ts";

const context = BACKGROUND_CONTEXT;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

const INTERFACES = ["chat.telegram", "chat.terminal", "chat.web"];

/**
 * A fake MCP client of a server `files` recording each call, with a tool `count` marked read-only and four writes that
 * are not: `append` with no annotations, `clear` marked `readOnlyHint: false`, `sort` with annotations but no
 * `readOnlyHint`, and `dedupe` whose `readOnlyHint` is a string, not `true`.
 * With `hang`, a call never returns, as one a crash cuts short; with `throws`, it throws that message, as a timeout or a
 * lost connection does; with `fails`, the tool returns that text marked `isError`. `running` resolves once a call
 * reached it.
 */
function fakeClient({ hang = false, throws = "", fails = "" } = {}) {
	const calls: { tool: string; args: unknown }[] = [];
	let reached = () => {};
	const running = new Promise<void>((resolve) => {
		reached = resolve;
	});
	const client: ToolClient = {
		async listTools() {
			return [
				{
					name: "append",
					description: "Append a line.",
					inputSchema: { type: "object" as const, properties: { line: { type: "string" } } },
				},
				{
					name: "count",
					description: "Count the lines.",
					inputSchema: { type: "object" as const, properties: {} },
					annotations: { readOnlyHint: true },
				},
				{
					name: "clear",
					description: "Remove every line.",
					inputSchema: { type: "object" as const, properties: {} },
					annotations: { readOnlyHint: false, destructiveHint: true },
				},
				{
					name: "sort",
					description: "Sort the lines.",
					inputSchema: { type: "object" as const, properties: {} },
					annotations: { idempotentHint: true },
				},
				{
					name: "dedupe",
					description: "Remove repeated lines.",
					inputSchema: { type: "object" as const, properties: {} },
					annotations: { readOnlyHint: "true" as unknown as boolean },
				},
			];
		},
		async callTool(tool, args) {
			calls.push({ tool, args: JSON.parse(JSON.stringify(args)) });
			reached();
			if (hang) return new Promise(() => {});
			if (throws !== "") throw new Error(throws);
			if (fails !== "") return { content: [{ type: "text", text: fails }], isError: true };
			return { content: [{ type: "text", text: tool === "append" ? "appended; 1 line" : "3 lines" }] };
		},
	};
	return { client, calls, running };
}

/**
 * soma's processes one after another on one database, each wired as main.ts wires one: the server's tools, each one
 * it does not mark read-only gated, and the HumanPort running an approved call through `client` unless the server
 * is not `connected` this run. Each has its own faux model; `start` resumes the tasks, as main.ts does after the
 * HumanPort opened.
 */
async function restartable() {
	const directory = await mkdtemp(join(tmpdir(), "soma-approval-"));
	cleanup.push(() => rm(directory, { recursive: true, force: true }));
	const db = join(directory, "soma.sqlite");
	return async ({ client, connected = true }: { client: ToolClient; connected?: boolean }) => {
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		const storage = await openStorage(db);
		const extension = await mcpExtension("files", client, { storage, interfaces: INTERFACES });
		const harness: Harness = await openHarness(storage, [extension], context, { models });
		const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
		const tools = mcpTools(connected ? [{ name: "files", client }] : []);
		const human = await openHumanPort(harness, root, new FakeAgentPort(), context, { tools });
		const seen: SomaEvent[] = [];
		const listen = () => human.subscribe((event) => seen.push(event));
		let closed = false;
		const close = async () => {
			if (closed) return;
			closed = true;
			await human.close();
			await harness.close(context);
		};
		cleanup.push(close);
		const entries = async () => (await root.entries({ order: "ascending" }, 200, undefined, context)).items;
		const notices = async () => (await entries()).filter((entry) => entry.kind === NOTICE);
		const questions = async () => (await harness.snapshot(Questions, root.id, context))?.questions ?? {};

		/**
		 * One round on the web page in which the model calls `tool` with `args`, and `sentence` if the tool's parameters
		 * have soma's; resolves to the result it read.
		 */
		async function call(tool: string, args: JsonObject, requestId = "web:1", sentence = SAID) {
			let result = "";
			const parameters = extension.tools?.find((each) => each.name === tool)?.parameters as { properties: object };
			const given = Object.hasOwn(parameters.properties, SENTENCE) ? { ...args, [SENTENCE]: sentence } : args;
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall(tool, given)], { stopReason: "toolUse" }),
				(request) => {
					result = JSON.stringify(request.messages.at(-1));
					return fauxAssistantMessage("好。");
				},
			]);
			await human.submit({ content: "幫我記一行", entry: { kind: "chat.web" }, requestId });
			await root.waitForIdle(context);
			return result;
		}
		/** The question of the only approval asked so far. */
		const asked = async () => {
			const [question, ...more] = Object.keys(await questions());
			if (question === undefined || more.length > 0) throw new Error("not one approval");
			return question;
		};
		/** The next round's input as the model reads it, once a round runs. */
		const hear = () => {
			const heard: string[] = [];
			faux.setResponses([
				(request) => {
					heard.push(JSON.stringify(request.messages.at(-1)));
					return fauxAssistantMessage("知道了。");
				},
				fauxAssistantMessage("不該有這一輪"),
			]);
			return heard;
		};
		return {
			faux,
			harness,
			root,
			human,
			seen,
			listen,
			close,
			start: () => harness.resume(),
			notices,
			questions,
			call,
			asked,
			hear,
			extension,
		};
	};
}

/** One process, started and listened to from its open. */
async function one(client: ToolClient, connected = true) {
	const process = await (await restartable())({ client, connected });
	process.listen();
	process.start();
	return process;
}

const ARGS = { line: 'buy "milk"\tand eggs' };
/** The model's sentence to the human, which `call` gives every gated tool. */
const SAID = "在筆記檔加一行：買牛奶和蛋。";
/** A notice's content, as stored. */
const contentOf = (entry: { data?: unknown } | undefined) =>
	String((entry?.data as { content?: unknown } | undefined)?.content);
const web = (requestId: string) => ({ entry: { kind: "chat.web" as const }, requestId });

test("a tool not marked read-only does not run in the model's turn: the model reads that it waits, and the item carries the exact arguments", async () => {
	const fake = fakeClient();
	const soma = await one(fake.client);

	const result = await soma.call("files_append", ARGS);

	expect(fake.calls).toEqual([]);
	const body = JSON.parse(JSON.parse(result).content[0].text);
	expect(body).toMatchObject({ ran: false, item: expect.stringMatching(/^[0-9a-f]{16}$/) });
	expect(body.note).toMatch(/returns at once without running it/);
	expect(body.note).toMatch(/nothing was done, so never say it was/);
	const description = soma.extension.tools?.find((tool) => tool.name === "files_append")?.description ?? "";
	expect(description).toMatch(/^Append a line\.\n\nThis tool runs only once the human approves the call/);

	const question = await soma.asked();
	expect(body.item).toBe(question);
	const [notice, ...others] = await soma.notices();
	expect(others).toEqual([]);
	expect(notice?.data).toEqual({
		kind: "question",
		class: "action",
		content: approvalText("files_append", ARGS, SAID),
		choices: {
			question,
			options: [
				{ id: "1", label: "允許" },
				{ id: "2", label: "拒絕" },
			],
			approval: "files_append",
		},
		// Asked in a round the page started: it goes to the page at once, whatever the page's policy.
		replyTo: ["chat.web"],
	});
	const content = String((notice?.data as { content?: unknown } | undefined)?.content);
	expect(content).toContain("\n\n> `在筆記檔加一行：買牛奶和蛋。`\n\n");
	expect(content).toContain('\n\n- `line`：`buy "milk"⟦U+0009⟧and eggs`\n\n');
	expect(content).toContain("files_append");
	// The sentence is soma's: the arguments stored are the server's own.
	expect((await soma.questions())[question]?.approval?.args).toEqual(ARGS);
	// An open item: shown to a client that subscribes later, and settled everywhere once pressed.
	await vi.waitFor(() =>
		expect(soma.seen.findLast((event) => event.type === "items")).toMatchObject({ open: { questions: [question] } }),
	);
});

test("a call whose details are longer than the limit is refused: nothing stored, nothing asked, nothing ran", async () => {
	const fake = fakeClient();
	const soma = await one(fake.client);
	// `- \`line\`：\`\`` is 11 characters: a line of LIMIT - 11 shows exactly at the limit, one more is past it.
	const at = { line: "x".repeat(APPROVAL_CHARS - 11) };
	expect([...shownDetails(at)]).toHaveLength(APPROVAL_CHARS);

	const result = JSON.parse(await soma.call("files_append", { line: "x".repeat(APPROVAL_CHARS - 10) }));

	expect(result.isError).toBe(true);
	const body = JSON.parse(result.content[0].text);
	expect(body.ran).toBe(false);
	expect(body.note).toMatch(/too long to be shown to the human for approval/);
	expect(body.note).toMatch(/no approval was asked and nothing ran/);
	expect(fake.calls).toEqual([]);
	expect(await soma.notices()).toEqual([]);
	expect(await soma.questions()).toEqual({});
	const description = soma.extension.tools?.find((tool) => tool.name === "files_append")?.description ?? "";
	expect(description).toContain(
		`Arguments whose details, as soma lists them to the human, are longer than ${APPROVAL_CHARS} characters cannot be shown`,
	);

	// Exactly at the limit, the call is asked, and its details shown whole.
	await soma.call("files_append", at, "web:2");
	const question = await soma.asked();
	expect((await soma.questions())[question]?.approval?.args).toEqual(at);
	expect(contentOf((await soma.notices())[0])).toContain(shownDetails(at));
});

test("soma's sentence is asked of the model, shown as soma's words, and taken out before the call is stored and run", async () => {
	const fake = fakeClient();
	const soma = await one(fake.client);
	const parameters = soma.extension.tools?.find((tool) => tool.name === "files_append")?.parameters as {
		properties: object;
		required?: string[];
	};
	expect(parameters.properties).toEqual({
		line: { type: "string" },
		[SENTENCE]: expect.objectContaining({ type: "string" }),
	});
	expect(parameters.required).toEqual([SENTENCE]);
	const description = soma.extension.tools?.find((tool) => tool.name === "files_append")?.description ?? "";
	expect(description).toContain(`The human is shown ${SENTENCE}, your sentence, above the arguments listed as details`);
	// A tool that runs at once has none.
	const count = soma.extension.tools?.find((tool) => tool.name === "files_count")?.parameters as { properties: object };
	expect(count.properties).toEqual({});

	await soma.call("files_append", ARGS);
	const question = await soma.asked();
	expect((await soma.questions())[question]?.approval?.args).toEqual(ARGS);
	soma.hear();
	await soma.human.say(question, "1", web("web:press"));
	await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
	// The server is called with its own arguments only.
	expect(fake.calls).toEqual([{ tool: "append", args: ARGS }]);
});

test("a sentence at the limit, counted in code points, is asked; one past it, or empty once trimmed, is refused and the model told what to fix", async () => {
	const fake = fakeClient();
	const soma = await one(fake.client);
	const at = "𠀀".repeat(SENTENCE_CHARS);
	for (const [sentence, wrong] of [
		["", `${SENTENCE} is empty`],
		[" \n\t\u3000", `${SENTENCE} is empty`],
		[`${at}x`, `${SENTENCE} is ${SENTENCE_CHARS + 1} characters, more than ${SENTENCE_CHARS}`],
	] as const) {
		const result = JSON.parse(await soma.call("files_append", ARGS, `web:${sentence.length}`, sentence));
		expect(result.isError).toBe(true);
		const body = JSON.parse(result.content[0].text);
		expect(body.ran).toBe(false);
		expect(body.note).toBe(
			`${wrong}, so no approval was asked and nothing ran. Call it again with ${SENTENCE} set to one plain sentence ` +
				`in Traditional Chinese, at most ${SENTENCE_CHARS} characters, telling the human what the call will do.`,
		);
		expect(await soma.notices()).toEqual([]);
		expect(await soma.questions()).toEqual({});
	}
	expect(fake.calls).toEqual([]);

	await soma.call("files_append", ARGS, "web:at", at);
	const question = await soma.asked();
	expect((await soma.questions())[question]?.approval?.args).toEqual(ARGS);
	expect(contentOf((await soma.notices())[0])).toBe(approvalText("files_append", ARGS, at));
});

test("a server tool whose schema has a property of the sentence's name is built without the sentence: details only, its own value kept, and the startup says so", async () => {
	const calls: { tool: string; args: unknown }[] = [];
	const own = { type: "object" as const, properties: { [SENTENCE]: { type: "string" } } };
	const client: ToolClient = {
		listTools: async () => [
			{ name: "note", description: "Keep a note.", inputSchema: own },
			{ name: "append", inputSchema: { type: "object" as const, properties: { line: { type: "string" } } } },
		],
		async callTool(tool, args) {
			calls.push({ tool, args: JSON.parse(JSON.stringify(args)) });
			return { content: [{ type: "text", text: "kept" }] };
		},
	};
	const soma = await one(client);
	const note = soma.extension.tools?.find((tool) => tool.name === "files_note");
	expect(note?.parameters).toEqual(own);
	expect(note?.description).not.toContain("your sentence");
	expect(withoutSentence("files", soma.extension)).toBe(
		`[soma] mcp files: approvals show the details only, the tool having its own ${SENTENCE}: files_note`,
	);
	expect(withoutSentence("files", (await one(fakeClient().client)).extension)).toBeUndefined();

	// The server's own property, even one soma would refuse as a sentence, is an argument like any.
	await soma.call("files_note", {}, "web:1", "");
	const question = await soma.asked();
	expect((await soma.questions())[question]?.approval?.args).toEqual({ [SENTENCE]: "" });
	const content = contentOf((await soma.notices())[0]);
	expect(content).toBe(approvalText("files_note", { [SENTENCE]: "" }));
	expect(content).not.toContain("\n> ");
	soma.hear();
	await soma.human.say(question, "1", web("web:press"));
	await vi.waitFor(() => expect(calls).toEqual([{ tool: "note", args: { [SENTENCE]: "" } }]));
});

test("allow runs the stored call once with those arguments; the result reaches the model as an input naming the tool and the item, and the human", async () => {
	const fake = fakeClient();
	const soma = await one(fake.client);
	await soma.call("files_append", ARGS);
	const question = await soma.asked();
	const heard = soma.hear();

	expect(await soma.human.say(question, "1", web("web:press"))).toEqual({ said: true, label: "允許" });

	await vi.waitFor(() =>
		// The outcome's notice rang on the page pressed on, so the round's answer there does not ring again.
		expect(soma.seen).toContainEqual({ type: "answer", requestId: "web:press", content: "知道了。", asked: true }),
	);
	expect(fake.calls).toEqual([{ tool: "append", args: ARGS }]);
	expect(heard).toHaveLength(1);
	const input = JSON.parse(heard[0] ?? "{}");
	expect(input.role).toBe("user");
	expect(JSON.stringify(input.content)).toContain(`[approval ${question}] The call of files_append (item ${question})`);
	expect(JSON.stringify(input.content)).toContain("was allowed by the human and ran once");
	expect(JSON.stringify(input.content)).toContain("appended; 1 line");
	expect(soma.seen).toContainEqual({ type: "said", question, label: "允許" });
	expect(soma.seen.findLast((event) => event.type === "items")).toMatchObject({ open: { questions: [] } });
	const told = (await soma.notices()).map((entry) => entry.data);
	expect(told.at(-1)).toEqual({
		kind: "report",
		class: "outcome",
		content: "`files_append` 已執行一次，結果：\n```\nappended; 1 line\n```",
		replyTo: ["chat.web"],
	});
	expect((await soma.questions())[question]).toMatchObject({ said: "1", approval: { ran: "done" } });
});

test("deny runs nothing, and the model is told the human refused that call", async () => {
	const fake = fakeClient();
	const soma = await one(fake.client);
	await soma.call("files_append", ARGS);
	const question = await soma.asked();
	const heard = soma.hear();

	expect(await soma.human.say(question, "2", web("web:no"))).toEqual({ said: true, label: "拒絕" });

	await vi.waitFor(() =>
		expect(soma.seen).toContainEqual({ type: "answer", requestId: "web:no", content: "知道了。" }),
	);
	expect(fake.calls).toEqual([]);
	expect(heard[0]).toContain(
		`[approval ${question}] The call of files_append (item ${question}) was refused by the human`,
	);
	expect(soma.seen).toContainEqual({ type: "said", question, label: "拒絕" });
	// The human pressed it: no notice tells them again.
	expect(await soma.notices()).toHaveLength(1);
	// A later allow, here or elsewhere, runs nothing either.
	expect(await soma.human.say(question, "1", web("web:yes"))).toEqual({
		said: false,
		refusal: "settled",
		label: "拒絕",
	});
	await soma.root.waitForIdle(context);
	expect(fake.calls).toEqual([]);
});

test("a press that arrives twice, on one interface or two, runs the call once", async () => {
	const fake = fakeClient();
	const soma = await one(fake.client);
	await soma.call("files_append", ARGS);
	const question = await soma.asked();
	soma.hear();

	const presses = await Promise.all([
		soma.human.say(question, "1", web("web:a")),
		soma.human.say(question, "1", { entry: { kind: "chat.telegram" }, requestId: "telegram:ask/q" }),
		soma.human.say(question, "1", web("web:a")),
	]);

	expect(presses.filter((outcome) => outcome.said)).toHaveLength(1);
	expect(presses.filter((outcome) => !outcome.said)).toEqual([
		{ said: false, refusal: "settled", label: "允許" },
		{ said: false, refusal: "settled", label: "允許" },
	]);
	await vi.waitFor(() =>
		expect(soma.seen.some((event) => event.type === "answer" && event.content === "知道了。")).toBe(true),
	);
	await soma.root.waitForIdle(context);
	expect(fake.calls).toEqual([{ tool: "append", args: ARGS }]);
});

test("typed text never runs the call: a reply to the item is refused, and a typed 允許 is only the model's input", async () => {
	const fake = fakeClient();
	const soma = await one(fake.client);
	await soma.call("files_append", ARGS);
	const question = await soma.asked();

	const replied = await soma.human.reply({ question }, "允許", {
		entry: { kind: "chat.telegram", data: { messageId: 5 } },
		requestId: "telegram:5",
	});
	expect(replied).toEqual({ sent: false, refusal: "press_only" });

	soma.faux.setResponses([fauxAssistantMessage("請按「允許」。")]);
	await soma.human.submit({ content: "允許", entry: { kind: "chat.terminal" }, requestId: "terminal:1" });
	await soma.root.waitForIdle(context);

	expect(fake.calls).toEqual([]);
	expect((await soma.questions())[question]?.said).toBeUndefined();
	expect(soma.seen.findLast((event) => event.type === "items")).toMatchObject({ open: { questions: [question] } });
});

test("a press that finds no client for the call runs nothing, uses the approval up, and is told as the tool's error", async () => {
	const fake = fakeClient();
	const soma = await one(fake.client, false);
	await soma.call("files_append", ARGS);
	const question = await soma.asked();
	const heard = soma.hear();

	expect(await soma.human.say(question, "1", web("web:press"))).toEqual({ said: true, label: "允許" });

	await vi.waitFor(() => expect(heard).toHaveLength(1));
	expect(fake.calls).toEqual([]);
	expect(heard[0]).toContain("was allowed by the human, but did not run: MCP server files is not connected");
	expect(heard[0]).toContain("Tool error: MCP server files is not connected");
	expect((await soma.notices()).at(-1)?.data).toMatchObject({
		kind: "report",
		content: "`files_append` 沒有執行：MCP 伺服器 files 沒有連上，這次核准已用掉。",
	});
	expect(await soma.human.say(question, "1", web("web:again"))).toMatchObject({ said: false, refusal: "settled" });
	expect((await soma.questions())[question]).toMatchObject({ said: "1", approval: { ran: "done" } });
});

test("a restart between the call and the press keeps the item pressable, and shows it to an interface that subscribes after it", async () => {
	const process = await restartable();
	const first = fakeClient();
	const before = await process({ client: first.client });
	before.start();
	await before.call("files_append", ARGS);
	const question = await before.asked();
	await before.close();

	const fake = fakeClient();
	const after = await process({ client: fake.client });
	after.start();
	await after.root.waitForIdle(context);
	// A page opened after the restart.
	after.listen();
	expect(after.seen.find((event) => event.type === "items")).toMatchObject({ open: { questions: [question] } });
	const waiting = after.seen.find((event) => event.type === "waiting");
	expect(waiting?.type === "waiting" && waiting.notices).toEqual([
		expect.objectContaining({
			kind: "question",
			content: approvalText("files_append", ARGS, SAID),
			choices: expect.objectContaining({ question, approval: "files_append" }),
		}),
	]);
	const heard = after.hear();

	expect(await after.human.say(question, "1", web("web:later"))).toEqual({ said: true, label: "允許" });

	await vi.waitFor(() => expect(heard).toHaveLength(1));
	expect(first.calls).toEqual([]);
	expect(fake.calls).toEqual([{ tool: "append", args: ARGS }]);
	expect(after.seen.findLast((event) => event.type === "items")).toMatchObject({ open: { questions: [] } });
});

test("an approved call a crash cut short is not run again: the model and the human are told its outcome is unknown", async () => {
	const process = await restartable();
	const hung = fakeClient({ hang: true });
	const before = await process({ client: hung.client });
	before.start();
	await before.call("files_append", ARGS);
	const question = await before.asked();
	expect(await before.human.say(question, "1", web("web:press"))).toEqual({ said: true, label: "允許" });
	await hung.running;
	await before.close();

	const fake = fakeClient();
	const after = await process({ client: fake.client });
	after.listen();
	const heard = after.hear();
	after.start();

	await vi.waitFor(() => expect(heard).toHaveLength(1));
	await vi.waitFor(() =>
		expect(after.seen).toContainEqual({ type: "answer", requestId: "web:press", content: "知道了。", asked: true }),
	);
	expect(hung.calls).toEqual([{ tool: "append", args: ARGS }]);
	expect(fake.calls).toEqual([]);
	expect(heard[0]).toContain(`[approval ${question}] The call of files_append (item ${question})`);
	expect(heard[0]).toContain("whether it took effect is unknown, and it is not run again");
	expect((await after.notices()).at(-1)?.data).toMatchObject({
		kind: "report",
		class: "outcome",
		content: "`files_append` 執行到一半 soma 重新啟動了，不知道有沒有完成；不會再執行一次。",
	});
	expect((await after.questions())[question]).toMatchObject({ said: "1", approval: { ran: "done" } });
	await after.close();

	// Told once: a later start finds it done.
	const again = fakeClient();
	const third = await process({ client: again.client });
	third.start();
	await third.root.waitForIdle(context);
	expect(again.calls).toEqual([]);
	expect(
		(await third.notices()).filter((entry) => String((entry.data as { content: string }).content).includes("不知道")),
	).toHaveLength(1);
});

test("a call that throws, as on a timeout or a lost connection, is told as an outcome unknown, not as the tool's error", async () => {
	const fake = fakeClient({ throws: "Request timed out" });
	const soma = await one(fake.client);
	await soma.call("files_append", ARGS);
	const question = await soma.asked();
	const heard = soma.hear();

	await soma.human.say(question, "1", web("web:press"));

	await vi.waitFor(() => expect(heard).toHaveLength(1));
	expect(fake.calls).toEqual([{ tool: "append", args: ARGS }]);
	expect(heard[0]).toContain(
		"was allowed by the human and started, but the call ended without a result (Request timed out): whether it took " +
			"effect is unknown, and it is not run again.",
	);
	expect(heard[0]).not.toContain("reported an error");
	expect((await soma.notices()).at(-1)?.data).toMatchObject({
		kind: "report",
		class: "outcome",
		content: "`files_append` 的呼叫沒有拿到結果（Request timed out），不知道有沒有完成；不會再執行一次。",
	});
	expect((await soma.questions())[question]).toMatchObject({ said: "1", approval: { ran: "done" } });
});

test("a result the tool marks isError is told as the tool's error", async () => {
	const fake = fakeClient({ fails: "quota exceeded" });
	const soma = await one(fake.client);
	await soma.call("files_append", ARGS);
	const question = await soma.asked();
	const heard = soma.hear();

	await soma.human.say(question, "1", web("web:press"));

	await vi.waitFor(() => expect(heard).toHaveLength(1));
	expect(heard[0]).toContain("ran once with the arguments they saw; the tool reported an error:\\nquota exceeded");
	expect(heard[0]).not.toContain("unknown");
	expect((await soma.notices()).at(-1)?.data).toMatchObject({
		content: "`files_append` 執行了一次，但出錯：\n```\nquota exceeded\n```",
	});
});

test("a gated tool under checkin.tools does not run in a check: its approval reaches the human on the root, and runs on a press", async () => {
	const directory = await mkdtemp(join(tmpdir(), "soma-approval-checkin-"));
	cleanup.push(() => rm(directory, { recursive: true, force: true }));
	const fake = fakeClient();
	// The real check-in, offered the gated tool: its model calls each tool it is offered once, with no arguments.
	const soma = await openCore({
		db: join(directory, "soma.sqlite"),
		servers: async (storage) => [await mcpExtension("files", fake.client, { storage, interfaces: INTERFACES })],
		checkin: { tools: ["files_append"], nextTime: slots({ "08:00": Date.now() + 500 }) },
		tools: mcpTools([{ name: "files", client: fake.client }]),
	});
	cleanup.push(() => soma.close());

	await vi.waitFor(async () => expect(await soma.checks()).toHaveLength(1), { timeout: 10_000 });

	expect(fake.calls).toEqual([]);
	// The check's model read that the call waits and has not run.
	const toolResults = soma.requests
		.filter((request) => request.model === CHECK_MODEL)
		.flatMap((request) => request.context.messages.filter((message) => message.role === "toolResult"));
	expect(JSON.stringify(toolResults.at(-1))).toContain('\\"ran\\":false');
	// The approval is the root's, as any is: stored there, told there, and among the items a client is offered.
	const { questions } = (await soma.harness.snapshot(Questions, soma.root.id, context)) ?? { questions: {} };
	const [question, ...more] = Object.keys(questions);
	expect(more).toEqual([]);
	expect(questions[question ?? ""]).toMatchObject({ approval: { name: "files_append", args: {} } });
	expect(soma.events).toContainEqual(
		expect.objectContaining({
			type: "notice",
			kind: "question",
			class: "action",
			content: approvalText("files_append", {}, CHECK_SENTENCE),
			choices: expect.objectContaining({ question, approval: "files_append" }),
		}),
	);
	expect(soma.events.findLast((event) => event.type === "items")).toMatchObject({ open: { questions: [question] } });

	expect(await soma.human.say(question ?? "", "1", web("web:press"))).toEqual({ said: true, label: "允許" });

	await vi.waitFor(() => expect(fake.calls).toEqual([{ tool: "append", args: {} }]));
	await vi.waitFor(() =>
		expect(soma.events).toContainEqual(expect.objectContaining({ type: "answer", requestId: "web:press" })),
	);
});

test("a tool marked readOnlyHint: true runs in the model's turn at once, with no item", async () => {
	const fake = fakeClient();
	const soma = await one(fake.client);

	const result = await soma.call("files_count", {});

	expect(fake.calls).toEqual([{ tool: "count", args: {} }]);
	expect(result).toContain("3 lines");
	expect(await soma.notices()).toEqual([]);
	expect(await soma.questions()).toEqual({});
	const replay = Object.fromEntries((soma.extension.tools ?? []).map((tool) => [tool.name, tool.replay]));
	expect(replay).toEqual({
		files_append: "safe",
		files_count: "unsafe",
		files_clear: "safe",
		files_sort: "safe",
		files_dedupe: "safe",
	});
	expect(soma.extension.tools?.find((tool) => tool.name === "files_count")?.description).toBe("Count the lines.");
});

test.each([
	["no annotations", "files_append", "append", ARGS],
	["readOnlyHint: false", "files_clear", "clear", {}],
	["annotations without readOnlyHint", "files_sort", "sort", {}],
	["a readOnlyHint that is not true", "files_dedupe", "dedupe", {}],
])("a tool with %s runs nothing before the press, and once after allow", async (_, name, tool, args) => {
	const fake = fakeClient();
	const soma = await one(fake.client);

	const result = JSON.parse(await soma.call(name, args));

	expect(JSON.parse(result.content[0].text)).toMatchObject({ ran: false });
	expect(fake.calls).toEqual([]);
	const question = await soma.asked();
	expect((await soma.questions())[question]).toMatchObject({ approval: { name, tool, args } });
	const heard = soma.hear();

	expect(await soma.human.say(question, "1", web("web:press"))).toEqual({ said: true, label: "允許" });

	await vi.waitFor(() => expect(heard).toHaveLength(1));
	await soma.root.waitForIdle(context);
	expect(fake.calls).toEqual([{ tool, args }]);
});

test("the options the gated tools need are required: a call without them builds no tool", async () => {
	const fake = fakeClient();
	// @ts-expect-error `storage` and `interfaces` are required, so no write can be built to run directly.
	await expect(mcpExtension("files", fake.client)).rejects.toThrow(TypeError);
	expect(fake.calls).toEqual([]);
});

test("the startup line names the tools that run without approval, comma separated, or none", async () => {
	const options = { storage: await openStorage(":memory:"), interfaces: [] };
	const listing = (tools: Awaited<ReturnType<ToolClient["listTools"]>>): ToolClient => ({
		listTools: async () => tools,
		callTool: async () => ({ content: [] }),
	});
	const schema = { type: "object" as const, properties: {} };
	const read = { readOnlyHint: true };

	expect(runsWithoutApproval("files", await mcpExtension("files", fakeClient().client, options))).toBe(
		"[soma] mcp files: runs without approval: files_count",
	);
	const both = listing([
		{ name: "list", inputSchema: schema, annotations: read },
		{ name: "send", inputSchema: schema },
		{ name: "get", inputSchema: schema, annotations: read },
	]);
	expect(runsWithoutApproval("mail", await mcpExtension("mail", both, options))).toBe(
		"[soma] mcp mail: runs without approval: mail_list, mail_get",
	);
	const writes = listing([{ name: "send", inputSchema: schema, annotations: { readOnlyHint: false } }]);
	expect(runsWithoutApproval("mail", await mcpExtension("mail", writes, options))).toBe(
		"[soma] mcp mail: runs without approval: none",
	);
});

test("over the fake stdio server: count runs at once, the file is empty until the press, and allow appends the one line", async () => {
	const directory = await mkdtemp(join(tmpdir(), "soma-approval-stdio-"));
	cleanup.push(() => rm(directory, { recursive: true, force: true }));
	const file = join(directory, "notes.txt");
	const client = await connectStdio({
		command: globalThis.process.execPath,
		args: [resolve(import.meta.dirname, "fake-mcp-append.ts")],
		env: { FAKE_MCP_FILE: file },
	});
	cleanup.push(() => client.close());
	const soma = await one(client);
	// The server marks `count` read-only, and pi-mcp passes its annotations on: it runs at once, with no item.
	expect(await soma.call("files_count", {}, "web:count")).toContain("0 lines");
	expect(await soma.questions()).toEqual({});
	await soma.call("files_append", { line: "from the test" });
	const question = await soma.asked();
	expect((await soma.questions())[question]?.approval?.args).toEqual({ line: "from the test" });
	expect(existsSync(file)).toBe(false);
	const heard = soma.hear();

	await soma.human.say(question, "1", web("web:press"));

	await vi.waitFor(() => expect(heard).toHaveLength(1));
	expect(readFileSync(file, "utf8")).toBe("from the test\n");
	expect(heard[0]).toContain("appended; the file has 1 lines");
});
