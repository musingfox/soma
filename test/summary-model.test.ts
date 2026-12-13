import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, expect, test, vi } from "vitest";
import { FakeAgentPort } from "../src/adapters/fake-agent/index.ts";
import { PRESETS } from "../src/core/domain/push.ts";
import { SUMMARY_SYSTEM } from "../src/core/domain/report.ts";
import { dispatchExtension } from "../src/core/extensions/dispatch/index.ts";
import { Holds } from "../src/core/hold.ts";
import { openHumanPort } from "../src/core/human-port.ts";
import type { SomaEvent } from "../src/ports/human.ts";
import { fauxSummarizer } from "./faux-summarizer.ts";

const context = BACKGROUND_CONTEXT;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

const MIN = 60_000;
const TELEGRAM = "chat.telegram";
const TERMINAL = "chat.terminal";

const tools = (request: Pick<TranscriptContext, "messages">) =>
	request.messages.flatMap((message) => (message.role === "system" ? (message.toolsAdded ?? []) : []));
const textOf = (content: unknown) =>
	typeof content === "string"
		? content
		: ((content as { type: string; text?: string }[]) ?? []).map((part) => part.text ?? "").join("");

test("the summary is one request with no tool to the root's model, whose next round, with its tools, reads what it said", async () => {
	const faux = fauxProvider();
	const requests: { context: TranscriptContext; options: SimpleStreamOptions | undefined }[] = [];
	faux.setResponses(
		Array.from({ length: 5 }, () => (request: TranscriptContext, options: SimpleStreamOptions | undefined) => {
			requests.push({ context: request, options });
			const last = textOf(request.messages.findLast((message) => message.role === "user")?.content);
			return fauxAssistantMessage(last.startsWith("[summary]") ? "要你決定：\n- a 在等你核准。" : "摘要說 a 在等你。");
		}),
	);
	const models = createModels();
	models.setProvider(faux.provider);
	const storage = new MemoryStorage();
	const registry = createRegistry();
	registry.install(dispatchExtension(new FakeAgentPort(), async (_repo, card) => `# ${card}`));
	const harness = await Harness.open(storage, { models, registry }, context);
	cleanup.push(() => harness.close(context));
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	harness.resume();
	let clock = 100 * MIN;
	const human = await openHumanPort(harness, root, new FakeAgentPort(), context, {
		defaultTarget: TELEGRAM,
		policies: { [TELEGRAM]: PRESETS.summary, [TERMINAL]: PRESETS.instant },
		now: () => clock,
		checkMs: 10,
		summaryIdleMs: 30 * MIN,
		storage,
		summarizer: fauxSummarizer(models, faux),
	});
	cleanup.push(() => human.close());
	const seen: SomaEvent[] = [];
	human.subscribe((event) => seen.push(event));

	await human.notify("要讓 a 執行嗎？", "question", "action");
	await vi.waitFor(async () => expect((await harness.snapshot(Holds, root.id, context))?.held).toHaveLength(1));
	clock += 30 * MIN;
	const said = (event: SomaEvent) =>
		event.type === "notice" && event.kind === "report" && event.content === "要你決定：\n- a 在等你核准。";
	await vi.waitFor(() => expect(seen.some(said)).toBe(true));

	expect(requests).toHaveLength(1);
	const [summary] = requests;
	expect(tools(summary?.context ?? { messages: [] })).toEqual([]);
	expect(summary?.context.messages.map((message) => message.role)).toEqual(["system", "user"]);
	expect(textOf(summary?.context.messages[0]?.role === "system" ? summary.context.messages[0].content : "")).toBe(
		SUMMARY_SYSTEM,
	);
	expect(summary?.options?.signal).toBeInstanceOf(AbortSignal);
	const inputs = (await storage.scanSubmissions({ conversationId: root.id }, 50, undefined, context)).items.filter(
		(record) => record.type === "input",
	);
	expect(inputs).toEqual([]);

	await human.submit({ content: "剛剛摘要說了什麼？", entry: { kind: TERMINAL }, requestId: "terminal:1" });
	await root.waitForIdle(context);
	const next = requests[1]?.context;
	expect(tools(next ?? { messages: [] }).map((tool) => tool.name)).toContain("respond");
	const assistant = (next?.messages ?? []).filter((message) => message.role === "assistant");
	expect(assistant.map((message) => textOf(message.content))).toEqual([
		"[summary] 你不在時我送出的摘要：\n要你決定：\n- a 在等你核准。",
	]);
});
