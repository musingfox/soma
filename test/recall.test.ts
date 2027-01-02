import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Harness } from "@earendil-works/pi-durable";
import { afterEach, expect, test } from "vitest";
import { FakeAgentPort } from "../src/adapters/fake-agent/index.ts";
import { topicContent } from "../src/adapters/telegram/index.ts";
import { AGENT_BLOCKED } from "../src/core/extensions/dispatch/bridge.ts";
import { memory } from "../src/core/extensions/memory/index.ts";
import { REFLECTION } from "../src/core/extensions/reflection/index.ts";
import { openHarness } from "../src/core/harness.ts";
import { openHumanPort } from "../src/core/human-port.ts";
import { triggerer } from "../src/core/trigger.ts";
import { type HumanInput, INTERFACE_KINDS } from "../src/ports/human.ts";
import { typedInTopic } from "../src/ports/job-topics.ts";

const context = BACKGROUND_CONTEXT;
const AT = Date.UTC(2027, 0, 2, 3);
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

/** A core whose model recalls what follows 「找」 in an input, and else says 「好。」, so no answer repeats the human's words. */
async function open() {
	const directory = await mkdtemp(join(tmpdir(), "soma-recall-"));
	cleanup.push(() => rm(directory, { recursive: true, force: true }));
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	let result = "";
	faux.setResponses(
		Array.from({ length: 60 }, () => (request) => {
			const last = request.messages.findLast((message) => message.role !== "system");
			const said =
				typeof last?.content === "string"
					? last.content
					: (last?.content ?? []).map((block) => ("text" in block ? block.text : "")).join("");
			if (last?.role === "toolResult") {
				result = said;
				return fauxAssistantMessage("好。");
			}
			return said.startsWith("找")
				? fauxAssistantMessage([fauxToolCall("recall", { query: said.slice(1).trim() })], { stopReason: "toolUse" })
				: fauxAssistantMessage("好。");
		}),
	);
	const harness: Harness = await openHarness(join(directory, "soma.sqlite"), [memory], context, {
		models,
		now: () => AT,
	});
	cleanup.push(() => harness.close(context));
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	const human = await openHumanPort(harness, root, new FakeAgentPort(), context);
	cleanup.push(() => human.close());
	let inputs = 0;
	const say = async (input: Pick<HumanInput, "content" | "entry" | "picture">) => {
		await human.submit({ ...input, requestId: `test:${inputs++}` });
		await root.waitForIdle(context);
	};
	const recall = async (query: string) => {
		await say({ content: `找 ${query}`, entry: { kind: "chat.telegram" } });
		return result;
	};
	return { root, say, recall };
}

const theirs = (words: string) => `[${new Date(AT).toISOString()}] 使用者：${words}\n`;

test.each(INTERFACE_KINDS)("what the human typed under %s is found as their words, with its time", async (kind) => {
	const { say, recall } = await open();
	await say({ content: "備用鑰匙在磁鐵盒裡", entry: { kind, data: { messageId: 7 } } });
	expect(await recall("磁鐵盒")).toContain(theirs("備用鑰匙在磁鐵盒裡"));
});

test("a picture is found by its caption", async () => {
	const { say, recall } = await open();
	const picture = { data: "AAAA", mimeType: "image/png" };
	await say({ content: "鑰匙的照片", entry: { kind: "chat.telegram", data: { messageId: 7 } }, picture });
	expect(await recall("鑰匙")).toContain(theirs("[圖片] 鑰匙的照片"));
});

test("of a message about a topic's job only the human's words are theirs, not the notice another agent wrote", async () => {
	const { say, recall } = await open();
	const data = { messageId: 7, thread: 3, job: "card:pick" };
	const notice = "[通知] 鑰匙已經換好\n>>>\n\n鑰匙都好了";
	await say({
		content: topicContent("鑰匙\n\n放哪", { job: data.job, name: "pick", notice }),
		entry: { kind: "chat.telegram", data },
	});
	await say({ content: topicContent("鑰匙幾把", { job: data.job }), entry: { kind: "chat.telegram", data } });
	const found = await recall("鑰匙");
	expect(found).toContain(theirs("鑰匙\n\n放哪"));
	expect(found).toContain(theirs("鑰匙幾把"));
	expect(found.match(/使用者：/g)).toHaveLength(2);
	expect(found).not.toContain("好了");
	expect(found).not.toContain("換好");
	expect(await recall("討論串")).toContain("沒有找到");
	expect(typedInTopic("沒有結尾的內容")).toBe("");
});

test("nothing host code or another agent submitted is found, the recurring rule's, dream's and check-in's inputs of no kind among them", async () => {
	const { root, recall } = await open();
	for (const kind of [undefined, "schedule", "soma.agents.question", REFLECTION, AGENT_BLOCKED, "chat.later"])
		await root.submit(
			{
				type: "input",
				content: `${kind} 的鑰匙`,
				whenBusy: "followUp",
				...(kind !== undefined && { entry: { kind } }),
			},
			context,
		);
	await triggerer({ mail: { instruction: "看鑰匙" } })(root, { name: "mail", id: "1", payload: "鑰匙" }, context);
	await root.waitForIdle(context);
	expect(await recall("鑰匙")).toBe("沒有找到符合「鑰匙」的紀錄。");
});

test("the message that started the round is not found by it, and is by a later one", async () => {
	const { recall } = await open();
	expect(await recall("鑰匙")).toBe("沒有找到符合「鑰匙」的紀錄。");
	expect((await recall("鑰匙")).match(/找 鑰匙/g)).toHaveLength(1);
});
