import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, expect, test, vi } from "vitest";
import { FakeAgentPort } from "../src/adapters/fake-agent/index.ts";
import { PRESETS } from "../src/core/domain/push.ts";
import { eventBridge } from "../src/core/extensions/dispatch/bridge.ts";
import { Dispatches, dispatchExtension } from "../src/core/extensions/dispatch/index.ts";
import { Holds } from "../src/core/hold.ts";
import { openHumanPort } from "../src/core/human-port.ts";
import type { SomaEvent } from "../src/ports/human.ts";

const context = BACKGROUND_CONTEXT;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

const TELEGRAM = "chat.telegram";
const WEB = "chat.web";
const TERMINAL = "chat.terminal";

test("a 完成 turn nobody touched is one outcome notice: held under summary, rung under instant, logged under ask", async () => {
	const faux = fauxProvider();
	faux.setResponses(Array.from({ length: 5 }, () => fauxAssistantMessage("好。")));
	const models = createModels();
	models.setProvider(faux.provider);
	const agents = new FakeAgentPort();
	const registry = createRegistry();
	registry.install(dispatchExtension(agents, async (_repo, card) => `# ${card}`));
	const storage = new MemoryStorage();
	const harness = await Harness.open(storage, { models, registry }, context);
	cleanup.push(() => harness.close(context));
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	harness.resume();
	await root.commit(async (tx) => {
		(await tx.doc(Dispatches, root.id)).jobs = [
			{ card: "a", agent: "a", sessionId: "s", status: { state: "working" }, seq: 0, decisions: [] },
		];
	}, context);
	// A clock that stands still, so the held notice is never summarized here.
	const human = await openHumanPort(harness, root, agents, context, {
		policies: { [TELEGRAM]: PRESETS.summary, [WEB]: PRESETS.instant, [TERMINAL]: PRESETS.ask },
		now: () => 0,
		checkMs: 10,
		storage,
	});
	cleanup.push(() => human.close());
	const seen: SomaEvent[] = [];
	human.subscribe((event) => seen.push(event));
	const bridge = eventBridge(root, agents, context);
	const handled: Promise<void>[] = [];
	agents.onStatus((event) => handled.push(bridge.handle(event)));

	agents.finish("a", "結果：完成\n改好了。");
	await Promise.all(handled);
	agents.emit("a", { state: "done" });
	await Promise.all(handled);

	const content = "agent a（卡片 a）這一輪結束了：\n結果：完成\n改好了。";
	await vi.waitFor(() => expect(seen.filter((event) => event.type === "notice")).toHaveLength(1));
	expect(seen.filter((event) => event.type === "notice")).toEqual([
		expect.objectContaining({
			kind: "report",
			class: "outcome",
			content,
			delivery: { [TELEGRAM]: "log", [WEB]: "ring", [TERMINAL]: "log" },
		}),
	]);
	await vi.waitFor(async () =>
		expect(
			await root.commit(async (tx) => JSON.parse(JSON.stringify((await tx.doc(Holds, root.id)).held)), context),
		).toEqual([expect.objectContaining({ kind: "report", class: "outcome", content, to: [TELEGRAM] })]),
	);
	expect(faux.state.callCount).toBe(0);
});
