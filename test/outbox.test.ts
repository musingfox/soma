import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { type Conversation, defineDoc, MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, expect, test } from "vitest";
import { runMultipartRecoverySmoke } from "../smoke/telegram-multipart-recovery.ts";
import { openHarness } from "../src/core/harness.ts";
import {
	ITEMS_KEPT,
	ItemMessagesDoc,
	JobTopicsDoc,
	NOTICE_KEPT,
	Outboxes,
	openItemMessages,
	openJobTopics,
	openOutbox,
	TOPICS_KEPT,
} from "../src/core/outbox.ts";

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

test("a topic's newest notice is kept with the job's name, cut, found by thread, and dropped with a topic replaced", async () => {
	const root = await rootOf();
	const telegram = openJobTopics(root, "chat.telegram", context);
	const other = openJobTopics(root, "chat.other", context);
	const pick = { key: "card:pick", name: "pick" };

	await telegram.record(pick.key, 10);
	await other.record(pick.key, 20);
	expect(await telegram.ofThread(10)).toEqual({ job: "card:pick" });
	await telegram.noticed(pick, 10, "[通知] pick 第一輪");
	await telegram.noticed(pick, 10, "[問題] pick 第二輪");
	expect(await telegram.ofThread(10)).toEqual({ job: "card:pick", name: "pick", notice: "[問題] pick 第二輪" });
	// Another client's thread, and a thread no job has, find none.
	expect(await telegram.ofThread(20)).toBeUndefined();
	expect(await telegram.ofThread(11)).toBeUndefined();
	expect(await other.ofThread(20)).toEqual({ job: "card:pick" });

	// A notice for a topic the job no longer has is left.
	await telegram.noticed(pick, 11, "[通知] 不是這個討論串");
	expect((await telegram.ofThread(10))?.notice).toBe("[問題] pick 第二輪");

	// Cut to its first NOTICE_KEPT units, marked, never inside a surrogate pair.
	const long = `${"字".repeat(NOTICE_KEPT - 2)}😀${"尾".repeat(10)}`;
	await telegram.noticed(pick, 10, long);
	const kept = (await telegram.ofThread(10))?.notice ?? "";
	expect(kept).toBe(`${"字".repeat(NOTICE_KEPT - 2)}…`);
	await telegram.noticed(pick, 10, "字".repeat(NOTICE_KEPT));
	expect((await telegram.ofThread(10))?.notice).toBe("字".repeat(NOTICE_KEPT));
	// A whole turn's reply with its links, as ARCHITECTURE.md states the bound: 4000 units are kept whole.
	await telegram.noticed(pick, 10, "字".repeat(4000));
	expect((await telegram.ofThread(10))?.notice).toBe("字".repeat(4000));

	// A new topic for the job starts with no notice, and the old thread is no longer the job's.
	await telegram.record(pick.key, 12);
	expect(await telegram.ofThread(12)).toEqual({ job: "card:pick" });
	expect(await telegram.ofThread(10)).toBeUndefined();
	await telegram.forget(pick.key, 12);
	expect(await telegram.ofThread(12)).toBeUndefined();
});

test("a topic's last activity is kept by thread, never moved back, and listed with its client's topics only", async () => {
	const root = await rootOf();
	const telegram = openJobTopics(root, "chat.telegram", context);
	const other = openJobTopics(root, "chat.other", context);

	await telegram.record("card:pick", 10);
	await telegram.record("card:ask", 11);
	await other.record("card:pick", 10);
	expect(await telegram.recorded()).toEqual([
		{ job: "card:pick", thread: 10 },
		{ job: "card:ask", thread: 11 },
	]);

	await telegram.active(10, 2000);
	await telegram.active(10, 1000);
	// A thread no job has is left.
	await telegram.active(12, 3000);
	expect(await telegram.recorded()).toEqual([
		{ job: "card:pick", thread: 10, active: 2000 },
		{ job: "card:ask", thread: 11 },
	]);
	expect(await other.recorded()).toEqual([{ job: "card:pick", thread: 10 }]);

	// A new topic for the job starts with none.
	await telegram.record("card:pick", 13);
	expect(await telegram.recorded()).toEqual([
		{ job: "card:ask", thread: 11 },
		{ job: "card:pick", thread: 13 },
	]);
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

test("1000 jobs' topics, each sent three notices of the longest kept, leave the stored doc under 65 revisions and 3.5 MB", async () => {
	const directory = await mkdtemp(join(tmpdir(), "soma-topics-"));
	cleanup.push(() => rm(directory, { recursive: true, force: true }));
	const db = join(directory, "soma.sqlite");
	const harness = await openHarness(db, [], context);
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	const telegram = openJobTopics(root, "chat.telegram", context);
	// Chinese, 3 bytes a character in UTF-8, and longer than what is kept.
	const notice = (at: number, turn: number) => `[通知] 第 ${at} 個 job 第 ${turn} 輪：${"進度".repeat(NOTICE_KEPT)}`;
	for (let at = 0; at < 1000; at++) {
		const job = { key: `card:some-card-name-${at}`, name: `some-card-name-${at}` };
		await telegram.record(job.key, 100_000 + at);
		for (let turn = 1; turn <= 3; turn++) await telegram.noticed(job, 100_000 + at, notice(at, turn));
	}
	expect((await telegram.ofThread(100_999))?.notice).toBe(`${notice(999, 3).slice(0, NOTICE_KEPT - 1)}…`);
	await harness.close(context);

	// The newest base, at most TOPICS_KEPT notices of NOTICE_KEPT characters, 2.4 MB, and the deltas after it, each one
	// notice of 12 KB.
	const sqlite = new DatabaseSync(db, { readOnly: true });
	const kept = sqlite
		.prepare(
			"select count(*) as revisions, sum(length(cast(r.content as blob))) as bytes from document_revisions r join documents d on d.id = r.document_id where d.kind = ?",
		)
		.get("soma.topics") as { revisions: number; bytes: number };
	sqlite.close();
	expect(kept.revisions).toBeLessThanOrEqual(65);
	expect(kept.bytes).toBeLessThan(3_500_000);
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

test("1000 item messages recorded and settled leave the stored doc under 65 revisions and 64 KB", async () => {
	const directory = await mkdtemp(join(tmpdir(), "soma-items-"));
	cleanup.push(() => rm(directory, { recursive: true, force: true }));
	const db = join(directory, "soma.sqlite");
	const harness = await openHarness(db, [], context);
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	const telegram = openItemMessages(root, "chat.telegram", context);
	const target = (at: number) => ({ question: `question-${at}-${"x".repeat(100)}` });
	for (let at = 0; at < 1000; at++) {
		await telegram.record([2 * at + 1, 2 * at + 2], { target: target(at), buttons: 2 * at + 2 });
		await telegram.settle(2 * at + 2);
	}
	expect(await telegram.find(2000)).toEqual({ target: target(999), buttons: 2000 });
	expect(await telegram.find(2 * (1000 - ITEMS_KEPT))).toBeUndefined();
	expect(await telegram.unsettled()).toEqual([]);
	await harness.close(context);

	// What pi-durable keeps of the doc: the newest base and the deltas after it. Without a base every change stayed, 2000
	// revisions and 35.8 MB here, and with the list reassigned at each record each delta held every message kept.
	const sqlite = new DatabaseSync(db, { readOnly: true });
	const kept = sqlite
		.prepare(
			"select count(*) as revisions, sum(length(r.content)) as bytes from document_revisions r join documents d on d.id = r.document_id where d.kind = ?",
		)
		.get("soma.items") as { revisions: number; bytes: number };
	sqlite.close();
	expect(kept.revisions).toBeLessThanOrEqual(65);
	expect(kept.bytes).toBeLessThan(64_000);
});

test("a db with item messages written before the doc kept a base opens, and answers as it did", async () => {
	const directory = await mkdtemp(join(tmpdir(), "soma-items-"));
	cleanup.push(() => rm(directory, { recursive: true, force: true }));
	const db = join(directory, "soma.sqlite");
	// The doc as it was defined: the same kind and version, never checkpointed.
	const Before = defineDoc<{ messages: JsonValue[] }>({
		kind: "soma.items",
		version: 1,
		scope: "conversation",
		history: "latest",
		fork: "initial",
		initial: () => ({ messages: [] }),
		checkpointWhen: () => false,
	});
	const question = { question: "which?" };
	const written = await openHarness(db, [], context);
	const first = await written.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	const rootId = first.id;
	// The records as they were written: one with no `settled`, a settled one and an unsettled one, each by a
	// reassignment of the whole list, as `record` did.
	const list: JsonValue[] = [];
	const items: JsonValue[] = [
		{ client: "chat.telegram", messageIds: [1], target: question },
		{ client: "chat.telegram", messageIds: [2, 3], target: question, buttons: 3, settled: true },
		{ client: "chat.telegram", messageIds: [4], target: question, buttons: 4, settled: false },
		{ client: "chat.other", messageIds: [5], target: question, settled: false },
	];
	for (const item of items) {
		list.push(item);
		await first.commit(async (tx) => {
			(await tx.doc(Before, first.id)).messages = JSON.parse(JSON.stringify(list));
		}, context);
	}
	await written.close(context);

	const harness = await openHarness(db, [], context);
	cleanup.push(() => harness.close(context));
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	expect(root.id).toBe(rootId);
	const telegram = openItemMessages(root, "chat.telegram", context);
	expect(await telegram.find(1)).toEqual({ target: question });
	expect(await telegram.find(3)).toEqual({ target: question, buttons: 3 });
	expect(await telegram.find(5)).toBeUndefined();
	expect(await telegram.unsettled()).toEqual([{ messageIds: [4], target: question, buttons: 4 }]);
	await telegram.settle(4);
	expect(await telegram.unsettled()).toEqual([]);
	await telegram.record([6], { target: question });
	expect(await telegram.unsettled()).toEqual([{ messageIds: [6], target: question }]);
	expect((await harness.snapshot(ItemMessagesDoc, root.id, context))?.messages.map((each) => each.messageIds)).toEqual([
		[1],
		[2, 3],
		[4],
		[5],
		[6],
	]);
});

test("SIGKILL right after Telegram accepted part 0 of a reply leaves the rest to the next process, in order, before what it queues", {
	timeout: 60_000,
}, async () => {
	await runMultipartRecoverySmoke();
});
