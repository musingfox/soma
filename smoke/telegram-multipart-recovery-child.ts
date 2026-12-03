// One side of the Telegram multipart recovery smoke; smoke/telegram-multipart-recovery.ts runs it twice over one
// SQLite file and one fake Bot API. The real harness, HumanPort and Telegram adapter, as src/main.ts wires them, with
// the faux model (no API key on this machine): a Telegram input `long` is answered with LONG_ANSWER, too long for one
// rich message, and any other with SHORT_ANSWER.
//   node smoke/telegram-multipart-recovery-child.ts <db> <apiBase of a local fake Bot API>
// SOMA_SMOKE_KILL_AFTER_MULTIPART_PART=<n> kills the process with SIGKILL right after the Bot API accepted part n of a
// message sent in parts; unset, nothing is killed. Lines: armed (with the kill set), started, answer {requestId} for
// each answer the HumanPort emits, delivery {record} each time a watch on the records sees one change and
// delivery-terminal {record} once one is terminal, closed. A line `stop` on stdin ends it.
import { createInterface } from "node:readline";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { FakeAgentPort } from "../src/adapters/fake-agent/index.ts";
import { ENTRY_KIND, runTelegram } from "../src/adapters/telegram/index.ts";
import { openHarness } from "../src/core/harness.ts";
import { openHumanPort } from "../src/core/human-port.ts";
import { Outboxes, openOutbox } from "../src/core/outbox.ts";
import { CHAT, LONG_ANSWER, SHORT_ANSWER, TOKEN } from "./telegram-multipart-recovery.ts";

const context = BACKGROUND_CONTEXT;
const [db, apiBase] = process.argv.slice(2);
if (db === undefined || apiBase === undefined)
	throw new Error("usage: telegram-multipart-recovery-child.ts <db> <apiBase>");
// Never a real Telegram endpoint.
if (new URL(apiBase).hostname !== "127.0.0.1") throw new Error(`not a local Bot API: ${apiBase}`);
const emit = (record: object) => console.log(JSON.stringify(record));

const faux = fauxProvider();
faux.setResponses(
	Array.from({ length: 20 }, () => (transcript: { messages: { role: string; content: unknown }[] }) => {
		const text = JSON.stringify(transcript.messages.at(-1)?.content ?? "");
		return fauxAssistantMessage(text.includes("long") ? LONG_ANSWER : SHORT_ANSWER);
	}),
);
const models = createModels();
models.setProvider(faux.provider);

const kill = process.env.SOMA_SMOKE_KILL_AFTER_MULTIPART_PART;
const killAfter = kill === undefined || kill === "" ? undefined : Number(kill);
const afterPart =
	killAfter === undefined
		? undefined
		: (index: number) => {
				if (index === killAfter) process.kill(process.pid, "SIGKILL");
			};

const agents = new FakeAgentPort();
const harness = await openHarness(db, [], context, { models });
const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: faux.getModel().id } } });
harness.resume();
const human = await openHumanPort(harness, root, agents, context);
human.subscribe((event) => {
	if (event.type === "answer") emit({ event: "answer", requestId: event.requestId });
});
const stop = new AbortController();
const telegram = runTelegram({
	token: TOKEN,
	chatId: CHAT,
	apiBase,
	human,
	signal: stop.signal,
	retryMs: 200,
	pollTimeoutSeconds: 1,
	outbox: openOutbox(root, ENTRY_KIND, context),
	...(afterPart && { afterPart }),
	onError: (error) => emit({ event: "telegram_error", error: String(error) }),
});
if (killAfter !== undefined) emit({ event: "armed", killAfter, pid: process.pid });
emit({ event: "started", pid: process.pid });

// The delivery records each time a watch on their doc sees them change; changes close together may come as one.
await root.commit((tx) => tx.doc(Outboxes, root.id), context);
const records = await harness.watchDoc(Outboxes, root.id, context);
if (records === undefined) throw new Error("the outbox doc is missing");
const seen = new Map<string, string>();
const report = (value: typeof records.value) => {
	for (const record of value?.records ?? []) {
		const json = JSON.stringify(record);
		if (seen.get(record.id) === json) continue;
		seen.set(record.id, json);
		emit({ event: record.state === "sending" ? "delivery" : "delivery-terminal", record });
	}
};
report(records.value);
records.start(async (call) => {
	if (call.kind === "value") report(call.value);
});

createInterface({ input: process.stdin }).on("line", async (line) => {
	if (line.trim() !== "stop") return;
	stop.abort();
	await telegram;
	await records.stop();
	await human.close();
	await harness.close(context);
	process.stdout.write(`${JSON.stringify({ event: "closed" })}\n`, () => process.exit(0));
});
