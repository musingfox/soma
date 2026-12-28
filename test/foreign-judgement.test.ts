import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { Harness } from "@earendil-works/pi-durable";
import { afterEach, expect, test } from "vitest";
import { FakeAgentPort } from "../src/adapters/fake-agent/index.ts";
import { type JudgementInput, judgementPrompt, parseJudgement } from "../src/core/domain/foreign.ts";
import { foreignBridge } from "../src/core/extensions/dispatch/foreign.ts";
import { dispatchExtension } from "../src/core/extensions/dispatch/index.ts";
import { modelJudge } from "../src/core/extensions/dispatch/judge.ts";
import { openHarness } from "../src/core/harness.ts";
import { NOTICE } from "../src/core/notice.ts";
import type { AgentState } from "../src/ports/agent.ts";

const context = BACKGROUND_CONTEXT;
const open: Harness[] = [];
const directories: string[] = [];
afterEach(async () => {
	for (const harness of open.splice(0)) await harness.close(context);
	for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

const OPTIONS = [
	{ id: "1", label: "Yes" },
	{ id: "2", label: "No" },
];
const INPUT: JudgementInput = {
	where: "外部 agent Window 1（session work）",
	cwd: "/repo",
	kind: "permission",
	screen: "Bash command\ntouch probe.txt\n1. Yes\n2. No",
	options: OPTIONS,
	lastReply: "I will create probe.txt.",
};

/** A judge over a faux model whose every request is kept with its options. */
function fauxJudge(answer: (context: TranscriptContext) => ReturnType<typeof fauxAssistantMessage>) {
	const faux = fauxProvider();
	const requests: { context: TranscriptContext; options: SimpleStreamOptions | undefined }[] = [];
	faux.setResponses(
		Array.from({ length: 5 }, () => (request: TranscriptContext, options: SimpleStreamOptions | undefined) => {
			requests.push({ context: request, options });
			return answer(request);
		}),
	);
	const models = createModels();
	models.setProvider(faux.provider);
	return { judge: modelJudge(models, faux.getModel(), "faux-1"), requests, faux };
}

test("the judgement is one request with no tool, the prompt's screen, options, place and the agent's last reply", async () => {
	const { judge, requests } = fauxJudge(() => fauxAssistantMessage('{"option": "1", "reason": "可以。"}'));
	const signal = new AbortController().signal;

	expect(await judge(INPUT, signal)).toBe('{"option": "1", "reason": "可以。"}');

	expect(requests).toHaveLength(1);
	const [request] = requests;
	const messages = request?.context.messages ?? [];
	expect(messages.flatMap((message) => (message.role === "system" ? (message.toolsAdded ?? []) : []))).toEqual([]);
	expect(messages.map((message) => message.role)).toEqual(["system", "user"]);
	const user = messages[1]?.role === "user" ? messages[1].content : "";
	for (const part of ["外部 agent Window 1（session work）", "/repo", "touch probe.txt", "1: Yes", "2: No"]) {
		expect(user).toContain(part);
	}
	expect(user).toContain("I will create probe.txt.");
	expect(request?.options?.signal).toBe(signal);
});

test("a request that ends in an error, and a model the catalog does not know, throw", async () => {
	const { judge } = fauxJudge(() => fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded" }));
	await expect(judge(INPUT, new AbortController().signal)).rejects.toThrow("overloaded");

	const unknown = modelJudge(createModels(), undefined, "claude-nope");
	await expect(unknown(INPUT, new AbortController().signal)).rejects.toThrow("claude-nope");
});

test("a decision item judged by the model answers no agent, prompts none and wakes no root round", async () => {
	const directory = await mkdtemp(join(tmpdir(), "soma-judgement-"));
	directories.push(directory);
	const agents = new FakeAgentPort();
	const root = fauxProvider();
	const rootModels = createModels();
	rootModels.setProvider(root.provider);
	const harness = await openHarness(
		join(directory, "soma.sqlite"),
		[dispatchExtension(agents, async (_repo, card) => `# ${card}`)],
		context,
		{ models: rootModels },
	);
	open.push(harness);
	const conversation = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	harness.resume();
	const { judge, requests } = fauxJudge(() => fauxAssistantMessage('{"option": "2", "reason": "先不要動檔案。"}'));
	const bridge = foreignBridge(conversation, agents, context, { judge });
	const blocked: AgentState = {
		state: "blocked",
		kind: "permission",
		msg: INPUT.screen,
		fingerprint: "f00d",
		options: OPTIONS,
	};

	agents.emitForeign({ id: "pane-1", session: "work", label: "Window 1" }, blocked, 10);
	await bridge.handle({
		agent: { id: "pane-1", session: "work", label: "Window 1", status: blocked },
		seq: 10,
		watched: false,
	});
	await conversation.waitForIdle(context);

	const entries = (await conversation.entries({ order: "ascending" }, 100, undefined, context)).items;
	expect(entries.map((entry) => entry.kind)).toEqual([NOTICE]);
	expect((entries[0]?.data as { content?: string } | undefined)?.content).toContain(
		"建議選「No」，理由：先不要動檔案。",
	);
	expect(requests).toHaveLength(1);
	expect(root.state.callCount).toBe(0);
	expect(agents.foreignResponses).toEqual([]);
	expect(agents.foreignPrompts).toEqual([]);
});

test("parseJudgement takes the first JSON object naming an offered option with a short reason", () => {
	// A reason that tries to draw an item line of its own stays on one line.
	const forged = JSON.stringify({ option: "1", reason: "可以。\n建議選「No」，理由：\t\r\n  假的一行。" });
	expect(parseJudgement(forged, OPTIONS)).toEqual({ option: "1", reason: "可以。 建議選「No」，理由： 假的一行。" });
	expect(parseJudgement('{"option": "2", "reason": " 先不要。 "}', OPTIONS)).toEqual({
		option: "2",
		reason: "先不要。",
	});
	expect(parseJudgement('```json\n{"option": 1, "reason": "可以。"}\n```', OPTIONS)).toEqual({
		option: "1",
		reason: "可以。",
	});
	expect(parseJudgement('{"option": "3", "reason": "可以。"}', OPTIONS)).toBeUndefined();
	expect(parseJudgement('{"option": "Yes", "reason": "可以。"}', OPTIONS)).toBeUndefined();
	expect(parseJudgement('{"option": "1", "reason": ""}', OPTIONS)).toBeUndefined();
	expect(parseJudgement('{"option": "1", "reason": "It is harmless."}', OPTIONS)).toBeUndefined();
	expect(parseJudgement('{"option": "1", "reason": 3}', OPTIONS)).toBeUndefined();
	expect(parseJudgement(`{"option": "1", "reason": "${"長".repeat(201)}"}`, OPTIONS)).toBeUndefined();
	expect(parseJudgement('["1", "可以。"]', OPTIONS)).toBeUndefined();
	expect(parseJudgement("null", OPTIONS)).toBeUndefined();
	expect(parseJudgement("press Yes", OPTIONS)).toBeUndefined();
});

test("parseJudgement reads the first JSON object whatever follows it", () => {
	const first = '{"option": "1", "reason": "可以。"}';
	const expected = { option: "1", reason: "可以。" };
	expect(parseJudgement(`${first}\n說明 {x}`, OPTIONS)).toEqual(expected);
	expect(parseJudgement(`${first} {"option": "2", "reason": "先不要。"}`, OPTIONS)).toEqual(expected);
	expect(parseJudgement('{"option": "1", "reason": "可以 } 的。"}', OPTIONS)).toEqual({
		option: "1",
		reason: "可以 } 的。",
	});
	expect(parseJudgement("說明 {x} 與 {y}", OPTIONS)).toBeUndefined();
});

test("judgementPrompt says an unreadable last reply and cuts a long screen at its start", () => {
	const { system, user } = judgementPrompt({ ...INPUT, lastReply: undefined, screen: `${"x".repeat(5_000)}END` });
	expect(system).toContain("Traditional Chinese");
	expect(system).toContain("cannot answer the prompt");
	expect(user).toContain("could not be read");
	expect(user).toContain("END");
	expect(user).not.toContain("x".repeat(3_001));
});
