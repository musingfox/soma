// One side of the Telegram redelivery smoke; smoke/telegram-redelivery.ts runs it twice over one SQLite file and one
// fake Bot API. The real harness, HumanPort and Telegram adapter, as src/main.ts wires them, with the fake agent side and
// the faux model standing in for one that calls `dispatch` on 「派 <card> <repo>」 and answers its result with 「已派工。」.
//   node smoke/telegram-redelivery-child.ts <db> <apiBase of a local fake Bot API> <starts file>
// Each agent the fake agent side starts is appended to <starts file> as a JSON line before it starts, so the starts of
// both processes can be counted, a killed one's included. SOMA_SMOKE_KILL_IN_DISPATCH=1 kills the process with SIGKILL
// when the model is asked to dispatch. Lines: started, and a report each 500 ms with the Telegram inputs and the cards
// of the jobs in the db.
import { appendFileSync } from "node:fs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { FakeAgentPort } from "../src/adapters/fake-agent/index.ts";
import { runTelegram, ENTRY_KIND as TELEGRAM_KIND } from "../src/adapters/telegram/index.ts";
import { eventBridge, reconcileDispatches } from "../src/core/extensions/dispatch/bridge.ts";
import { Dispatches, dispatchExtension } from "../src/core/extensions/dispatch/index.ts";
import { openHarness } from "../src/core/harness.ts";
import { openHumanPort } from "../src/core/human-port.ts";
import { openOutbox } from "../src/core/outbox.ts";
import type { StartRequest } from "../src/ports/agent.ts";
import { CHAT, TOKEN } from "./telegram-redelivery.ts";

const context = BACKGROUND_CONTEXT;
const [db, apiBase, startsFile] = process.argv.slice(2);
if (db === undefined || apiBase === undefined || startsFile === undefined)
	throw new Error("usage: telegram-redelivery-child.ts <db> <apiBase> <starts file>");
const starts = startsFile;
// Never a real Telegram endpoint.
if (new URL(apiBase).hostname !== "127.0.0.1") throw new Error(`not a local Bot API: ${apiBase}`);
const emit = (record: object) => console.log(JSON.stringify(record));

const faux = fauxProvider();
faux.setResponses(
	Array.from({ length: 20 }, () => (transcript: { messages: { role: string; content: unknown }[] }) => {
		const last = transcript.messages.at(-1);
		if (last?.role === "toolResult") return fauxAssistantMessage("已派工。");
		const [, card, repo] = /派 ([a-z0-9-]+) (\S+?)"/.exec(JSON.stringify(last?.content ?? "")) ?? [];
		if (card === undefined || repo === undefined) return fauxAssistantMessage("好。");
		if (process.env.SOMA_SMOKE_KILL_IN_DISPATCH === "1") process.kill(process.pid, "SIGKILL");
		return fauxAssistantMessage([fauxToolCall("dispatch", { card, repo })], {
			stopReason: "toolUse",
		}) as AssistantMessage;
	}),
);
const models = createModels();
models.setProvider(faux.provider);

// Written synchronously before the start, so a start a SIGKILL cut short is still counted.
class CountedAgentPort extends FakeAgentPort {
	override async start(request: StartRequest): Promise<void> {
		appendFileSync(starts, `${JSON.stringify({ pid: process.pid, name: request.name })}\n`);
		await super.start(request);
	}
}

const agents = new CountedAgentPort();
const harness = await openHarness(db, [dispatchExtension(agents, async (_repo, card) => `# ${card}`)], context, {
	models,
});
const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: faux.getModel().id } } });
harness.resume();
const human = await openHumanPort(harness, root, agents, context);
await reconcileDispatches(root, agents, context);
eventBridge(root, agents, context).listen((error) => emit({ event: "bridge_error", error: String(error) }));
void runTelegram({
	token: TOKEN,
	chatId: CHAT,
	apiBase,
	human,
	signal: new AbortController().signal,
	retryMs: 200,
	pollTimeoutSeconds: 1,
	outbox: openOutbox(root, TELEGRAM_KIND, context),
	onError: (error) => emit({ event: "telegram_error", error: String(error) }),
});
emit({ event: "started", pid: process.pid });

for (;;) {
	const entries = (await root.entries({}, 1000, undefined, context)).items;
	emit({
		event: "report",
		telegramInputs: entries.filter((entry) => entry.kind === TELEGRAM_KIND).length,
		jobs: ((await harness.snapshot(Dispatches, root.id, context))?.jobs ?? []).map((job) => job.card),
	});
	await new Promise((resolve) => setTimeout(resolve, 500));
}
