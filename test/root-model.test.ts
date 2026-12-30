import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import { afterEach, expect, test, vi } from "vitest";
import { followConfigModel, openHarness } from "../src/core/harness.ts";

const context = BACKGROUND_CONTEXT;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const close of cleanup.splice(0).reverse()) await close();
});

const A = { provider: "faux", modelId: "faux-a" };
const B = { provider: "faux", modelId: "faux-b" };
const LINE = "[soma] root model changed from faux-a to faux-b";

/** pi-durable's commit counter in the db at `path`, read beside the open harness. */
function nextSeq(path: string): number {
	const sqlite = new DatabaseSync(path, { readOnly: true });
	const { next_seq } = sqlite.prepare("select next_seq from durable_metadata").get() as { next_seq: number };
	sqlite.close();
	return next_seq;
}

test("a root made on one model asks the config's next model after a restart, moved once and logged once", async () => {
	const directory = await mkdtemp(join(tmpdir(), "soma-root-model-"));
	cleanup.push(() => rm(directory, { recursive: true, force: true }));
	const db = join(directory, "soma.sqlite");
	const faux = fauxProvider({ models: [{ id: A.modelId }, { id: B.modelId }] });
	const asked: string[] = [];
	faux.setResponses(
		Array.from({ length: 3 }, () => (_request: unknown, _options: unknown, _state: unknown, model: { id: string }) => {
			asked.push(model.id);
			return fauxAssistantMessage("好");
		}),
	);
	const models = createModels();
	models.setProvider(faux.provider);
	const errors = vi.spyOn(console, "error").mockImplementation(() => {});
	const lines = () =>
		errors.mock.calls.filter(([line]) => String(line).startsWith("[soma] root model changed")).map(([line]) => line);

	// A job's or a dream's conversation, made on the first model, and the root's agent beyond its model.
	let other: ConversationId | undefined;
	const agents: unknown[] = [];

	/** One start as main.ts makes it, on the config's `model`; `ask` is the human's message, if any. */
	const start = async (model: typeof A, ask?: string) => {
		const harness = await openHarness(db, [], context, { models });
		const root = await harness.root(context, { agent: { model } });
		if (other === undefined) {
			other = (await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model } }, context)).id;
			await root.configure({ thinkingLevel: "low", cwd: directory }, context);
		}
		const before = nextSeq(db);
		await followConfigModel(harness, root, model, context);
		const committed = nextSeq(db) - before;
		agents.push(await harness.snapshot(AgentDoc, root.id, context), await harness.snapshot(AgentDoc, other, context));
		harness.resume();
		if (ask !== undefined) {
			await root.submit({ type: "input", content: ask, requestId: `terminal:${ask}` }, context);
			await root.waitForIdle(context);
		}
		await harness.close(context);
		return committed;
	};

	expect(await start(A, "1")).toBe(0);
	expect(asked).toEqual([A.modelId]);
	expect(lines()).toEqual([]);

	expect(await start(B, "2")).toBe(1);
	expect(asked).toEqual([A.modelId, B.modelId]);
	expect(lines()).toEqual([LINE]);

	expect(await start(B)).toBe(0);
	expect(lines()).toEqual([LINE]);
	const root = { thinkingLevel: "low", cwd: directory };
	expect(agents).toEqual([
		{ ...root, model: A },
		{ model: A },
		{ ...root, model: B },
		{ model: A },
		{ ...root, model: B },
		{ model: A },
	]);
});

test("main.ts moves the root to the config's model right after taking it, before the core starts", async () => {
	const main = await readFile(join(import.meta.dirname, "../src/main.ts"), "utf8");

	const order = [
		"const root = await harness.root(context, { agent: { model: rootModelRef } });",
		"await followConfigModel(harness, root, rootModelRef, context);",
		"const human = await startCore(",
	].map((line) => main.indexOf(line));

	expect(order).not.toContain(-1);
	expect(order).toEqual(order.toSorted((one, other) => one - other));
});
