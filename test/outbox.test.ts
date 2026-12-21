import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type Conversation, MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, expect, test } from "vitest";
import { runMultipartRecoverySmoke } from "../smoke/telegram-multipart-recovery.ts";
import { openHarness } from "../src/core/harness.ts";
import { JobTopicsDoc, Outboxes, openJobTopics, openOutbox, TOPICS_KEPT } from "../src/core/outbox.ts";

const context = BACKGROUND_CONTEXT;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

async function rootOf() {
	const harness = await openHarness(new MemoryStorage(), [], context);
	cleanup.push(() => harness.close(context));
	return harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
}

const stored = (root: Conversation) =>
	root.commit(
		async (tx) =>
			JSON.parse(JSON.stringify((await tx.doc(Outboxes, root.id)).records)) as {
				id: string;
				client: string;
				state: string;
				parts?: string[];
			}[],
		context,
	);

test("a client's pending records are its own still sending; terminal ones drop their parts and only the newest 20 stay", async () => {
	const root = await rootOf();
	const telegram = openOutbox(root, "chat.telegram", context);
	const other = openOutbox(root, "chat.other", context);
	await other.open({ id: "other", parts: ["x", "y"] });
	await telegram.open({ id: "half", parts: ["a", "b"], extra: { silent: true } });
	await telegram.accepted("half", 0, 1);
	for (let at = 0; at < 22; at++) {
		await telegram.open({ id: `done-${at}`, parts: ["a", "b"] });
		await telegram.accepted(`done-${at}`, 1, 2);
		await telegram.accepted(`done-${at}`, 0, 1);
	}

	expect(await telegram.pending()).toEqual([
		{
			id: "half",
			client: "chat.telegram",
			state: "sending",
			parts: ["a", "b"],
			count: 2,
			extra: { silent: true },
			receipts: [1, null],
			uncertain: [],
		},
	]);
	expect((await other.pending()).map(({ id }) => id)).toEqual(["other"]);
	const records = await stored(root);
	expect(records.map(({ id }) => id)).toEqual([
		"other",
		"half",
		...Array.from({ length: 20 }, (_, at) => `done-${at + 2}`),
	]);
	expect(records.filter(({ state }) => state === "delivered").every(({ parts }) => parts === undefined)).toBe(true);
	await expect(telegram.open({ id: "half", parts: ["a"] })).rejects.toThrow("recorded already");
});

test("a terminal record takes no later write, and another client's record none at all", async () => {
	const root = await rootOf();
	const telegram = openOutbox(root, "chat.telegram", context);
	const other = openOutbox(root, "chat.other", context);
	await telegram.open({ id: "r", parts: ["a", "b"] });
	await other.accepted("r", 0, 9);
	await other.failed("r", "not mine");
	await telegram.failed("r", "refused");
	await telegram.accepted("r", 0, 1);
	await telegram.resend("r", 1);

	expect(await stored(root)).toEqual([
		{
			id: "r",
			client: "chat.telegram",
			state: "failed",
			count: 2,
			receipts: [null, null],
			uncertain: [],
			reason: "refused",
		},
	]);
});

test("a resend clears every receipt from its part on and marks that part and each later one that had a receipt uncertain", async () => {
	const root = await rootOf();
	const telegram = openOutbox(root, "chat.telegram", context);
	await telegram.open({ id: "r", parts: ["a", "b", "c", "d"] });
	await telegram.accepted("r", 0, 1);
	await telegram.accepted("r", 3, 4);
	await telegram.resend("r", 1);

	expect(await telegram.pending()).toEqual([
		expect.objectContaining({ state: "sending", receipts: [1, null, null, null], uncertain: [1, 3] }),
	]);
});

test("a replace puts new parts and extra in place of the record's, none sent, and keeps an uncertain mark on part 0", async () => {
	const root = await rootOf();
	const telegram = openOutbox(root, "chat.telegram", context);
	await telegram.open({ id: "sure", parts: ["rich"], extra: { rich: true } });
	await telegram.open({ id: "unsure", parts: ["rich"], extra: { rich: true } });
	await telegram.resend("unsure", 0);
	await telegram.replace("sure", ["a", "b"], { silent: true });
	await telegram.replace("unsure", ["a", "b", "c"]);
	await telegram.accepted("sure", 0, 1);

	expect(await telegram.pending()).toEqual([
		expect.objectContaining({
			id: "sure",
			parts: ["a", "b"],
			count: 2,
			extra: { silent: true },
			receipts: [1, null],
			uncertain: [],
		}),
		{
			id: "unsure",
			client: "chat.telegram",
			state: "sending",
			parts: ["a", "b", "c"],
			count: 3,
			receipts: [null, null, null],
			uncertain: [0],
		},
	]);
	await telegram.accepted("sure", 1, 2);
	expect((await stored(root)).find(({ id }) => id === "sure")?.state).toBe("delivered");
});

test("a job's topic is its client's own, a later one takes its place, a forget names the one it forgets, and only the newest 200 stay", async () => {
	const root = await rootOf();
	const telegram = openJobTopics(root, "chat.telegram", context);
	const other = openJobTopics(root, "chat.other", context);

	await telegram.record("card:pick", 10);
	await other.record("card:pick", 99);
	expect(await telegram.find("card:pick")).toBe(10);
	expect(await telegram.find("card:other")).toBeUndefined();
	await telegram.record("card:pick", 11);
	expect(await telegram.find("card:pick")).toBe(11);
	// A forget of the topic it no longer has leaves the one it has.
	await telegram.forget("card:pick", 10);
	expect(await telegram.find("card:pick")).toBe(11);
	await telegram.forget("card:pick", 11);
	expect(await telegram.find("card:pick")).toBeUndefined();
	expect(await other.find("card:pick")).toBe(99);

	for (let index = 0; index < TOPICS_KEPT; index++) await telegram.record(`card:${index}`, index);
	const topics = await root.commit(async (tx) => (await tx.doc(JobTopicsDoc, root.id)).topics.length, context);
	expect(topics).toBe(TOPICS_KEPT);
	expect(await other.find("card:pick")).toBeUndefined();
	expect(await telegram.find("card:0")).toBe(0);
	await telegram.record("card:new", 1000);
	expect(await telegram.find("card:0")).toBeUndefined();
	expect(await telegram.find(`card:${TOPICS_KEPT - 1}`)).toBe(TOPICS_KEPT - 1);
});

test("1000 jobs' topics, some recorded again and some forgotten, leave the stored doc under 65 revisions and 64 KB", async () => {
	const directory = await mkdtemp(join(tmpdir(), "soma-topics-"));
	cleanup.push(() => rm(directory, { recursive: true, force: true }));
	const db = join(directory, "soma.sqlite");
	const harness = await openHarness(db, [], context);
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	const telegram = openJobTopics(root, "chat.telegram", context);
	for (let at = 0; at < 1000; at++) {
		await telegram.record(`card:some-card-name-${at}`, 100_000 + at);
		// A topic the human deleted, made again, and one forgotten, from the middle of the list.
		if (at % 10 === 9) await telegram.record(`card:some-card-name-${at - 5}`, 200_000 + at);
		if (at % 10 === 0 && at > 0) await telegram.forget(`card:some-card-name-${at - 3}`, 100_000 + at - 3);
	}
	expect(await telegram.find("card:some-card-name-994")).toBe(200_999);
	expect(await telegram.find("card:some-card-name-987")).toBeUndefined();
	expect(await telegram.find("card:some-card-name-999")).toBe(100_999);
	await harness.close(context);

	// What pi-durable keeps of the doc: the newest base and the deltas after it. Without a base every change stayed, one
	// revision a change, and with the list reassigned at each change each delta held every topic kept.
	const sqlite = new DatabaseSync(db, { readOnly: true });
	const kept = sqlite
		.prepare(
			"select count(*) as revisions, sum(length(r.content)) as bytes from document_revisions r join documents d on d.id = r.document_id where d.kind = ?",
		)
		.get("soma.topics") as { revisions: number; bytes: number };
	sqlite.close();
	expect(kept.revisions).toBeLessThanOrEqual(65);
	expect(kept.bytes).toBeLessThan(64_000);
});

test("200 messages of 2 KB queued at once, then delivered, leave the stored doc under 65 revisions and 64 KB", async () => {
	const directory = await mkdtemp(join(tmpdir(), "soma-outbox-"));
	cleanup.push(() => rm(directory, { recursive: true, force: true }));
	const db = join(directory, "soma.sqlite");
	const harness = await openHarness(db, [], context);
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	const telegram = openOutbox(root, "chat.telegram", context);
	for (let at = 0; at < 200; at++)
		await telegram.open({ id: `m${at}`, parts: ["x".repeat(2000)], extra: { rich: true } });
	for (let at = 0; at < 200; at++) await telegram.accepted(`m${at}`, 0, at + 1);
	await harness.close(context);

	// What pi-durable keeps of the doc: the newest base and the deltas after it. Without a base every change stayed, 400
	// revisions and 35 MB here, and with the list reassigned at each delivery each delta held every record still queued.
	const sqlite = new DatabaseSync(db, { readOnly: true });
	const kept = sqlite
		.prepare(
			"select count(*) as revisions, sum(length(r.content)) as bytes from document_revisions r join documents d on d.id = r.document_id where d.kind = ?",
		)
		.get("soma.outbox") as { revisions: number; bytes: number };
	sqlite.close();
	expect(kept.revisions).toBeLessThanOrEqual(65);
	expect(kept.bytes).toBeLessThan(64_000);
});

test("SIGKILL right after Telegram accepted part 0 of a reply leaves the rest to the next process, in order, before what it queues", {
	timeout: 60_000,
}, async () => {
	await runMultipartRecoverySmoke();
});
