import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { type Conversation, defineDoc } from "@earendil-works/pi-durable";
import type { ItemMessage, ItemMessages } from "../ports/item-messages.ts";
import type { JobTopics } from "../ports/job-topics.ts";
import type { BoardMessage } from "../ports/jobs.ts";
import type { DeliveryRecord, Outbox } from "../ports/outbox.ts";

type Stored = {
	id: string;
	client: string;
	state: DeliveryRecord["state"];
	parts?: string[];
	count: number;
	extra?: JsonValue;
	receipts: (number | null)[];
	uncertain: number[];
	reason?: string;
};

/**
 * Changes stored as deltas before the next one is stored as a whole base, which drops the deltas before it. Every text
 * message writes at least two, so without a base the doc grew by every message for ever and was replayed at each start;
 * pi-durable's own codemode doc checkpoints the same way.
 */
const CHECKPOINT_DELTAS = 64;

/** The delivery records of every client, oldest first: those still sending, and the newest terminal ones. */
export const Outboxes = defineDoc<{ records: Stored[] }>({
	kind: "soma.outbox",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ records: [] }),
	checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= CHECKPOINT_DELTAS,
});

/** Terminal records kept, without their parts, so a check after a restart can still read how a message went. */
const TERMINAL_KEPT = 20;

const copy = (record: Stored): DeliveryRecord => JSON.parse(JSON.stringify(record)) as DeliveryRecord;

/**
 * Turns `record` terminal, drops what only a resend needs, and keeps the newest terminal records only. `records` is
 * changed in place, so the change stored is the records dropped, not the whole list with every message still sending.
 */
function end(records: Stored[], record: Stored, state: "delivered" | "failed", reason?: string) {
	record.state = state;
	if (reason !== undefined) record.reason = reason;
	delete record.parts;
	delete record.extra;
	let extra = records.filter((each) => each.state !== "sending").length - TERMINAL_KEPT;
	for (let index = 0; index < records.length && extra > 0; ) {
		if (records[index]?.state === "sending") index++;
		else {
			records.splice(index, 1);
			extra--;
		}
	}
}

/** `client`'s delivery records, in the root conversation's `soma.outbox` doc. */
export function openOutbox(root: Conversation, client: string, context: Context): Outbox {
	/** Changes the record `id` of this client in place; one that is gone or terminal is left as it is. */
	const change = (id: string, update: (record: Stored, records: Stored[]) => void) =>
		root.commit(async (tx) => {
			const doc = await tx.doc(Outboxes, root.id);
			const record = doc.records.find((each) => each.id === id && each.client === client);
			if (record === undefined || record.state !== "sending") return;
			update(record, doc.records);
		}, context);
	return {
		pending: () =>
			root.commit(async (tx) => {
				const { records } = await tx.doc(Outboxes, root.id);
				return records.filter((each) => each.client === client && each.state === "sending").map(copy);
			}, context),
		open: ({ id, parts, extra }) =>
			root.commit(async (tx) => {
				const doc = await tx.doc(Outboxes, root.id);
				if (doc.records.some((each) => each.id === id)) throw new Error(`delivery ${id} is recorded already`);
				doc.records.push({
					id,
					client,
					state: "sending",
					parts: [...parts],
					count: parts.length,
					...(extra !== undefined && { extra: JSON.parse(JSON.stringify(extra)) as JsonValue }),
					receipts: parts.map(() => null),
					uncertain: [],
				});
			}, context),
		accepted: (id, index, receipt) =>
			change(id, (record, records) => {
				record.receipts[index] = receipt;
				if (record.receipts.every((each) => each !== null)) end(records, record, "delivered");
			}),
		resend: (id, from) =>
			change(id, (record) => {
				for (let index = from; index < record.count; index++) {
					if ((index === from || record.receipts[index] !== null) && !record.uncertain.includes(index))
						record.uncertain.push(index);
					record.receipts[index] = null;
				}
			}),
		replace: (id, parts, extra) =>
			change(id, (record) => {
				record.parts = [...parts];
				record.count = parts.length;
				if (extra === undefined) delete record.extra;
				else record.extra = JSON.parse(JSON.stringify(extra)) as JsonValue;
				record.receipts = parts.map(() => null);
				record.uncertain = record.uncertain.length > 0 ? [0] : [];
			}),
		failed: (id, reason) => change(id, (record, records) => end(records, record, "failed", reason)),
	};
}

/**
 * `settled` is false from the record on and true once the message shows its item settled; a record written before it
 * was kept has none, and counts as settled, since its message was answered or left long ago, or shows how it was.
 */
type StoredItem = { client: string; messageIds: number[]; target: JsonValue; buttons?: number; settled?: boolean };

/**
 * The item messages of every client, oldest first, the newest `ITEMS_KEPT` of them. Every message recorded writes a
 * change, and so does every one settled, so a base is stored every `CHECKPOINT_DELTAS` changes, as for `Outboxes`, and
 * the list is changed in place, so a change stores the message it adds, drops or settles and not the whole list.
 */
export const ItemMessagesDoc = defineDoc<{ messages: StoredItem[] }>({
	kind: "soma.items",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ messages: [] }),
	checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= CHECKPOINT_DELTAS,
});

/** A reply goes to a recent item: one this far back has long been answered or left. */
export const ITEMS_KEPT = 200;

/** `client`'s item messages, in the root conversation's `soma.items` doc. */
export function openItemMessages(root: Conversation, client: string, context: Context): ItemMessages {
	return {
		record: (messageIds, { target, buttons }) =>
			root.commit(async (tx) => {
				const { messages } = await tx.doc(ItemMessagesDoc, root.id);
				const stored: StoredItem = {
					client,
					messageIds: [...messageIds],
					target: JSON.parse(JSON.stringify(target)) as JsonValue,
					...(buttons !== undefined && { buttons }),
					settled: false,
				};
				messages.push(stored);
				if (messages.length > ITEMS_KEPT) messages.splice(0, messages.length - ITEMS_KEPT);
			}, context),
		find: (messageId) =>
			root.commit(async (tx) => {
				const { messages } = await tx.doc(ItemMessagesDoc, root.id);
				const found = messages.findLast((each) => each.client === client && each.messageIds.includes(messageId));
				return found === undefined
					? undefined
					: (JSON.parse(JSON.stringify({ target: found.target, buttons: found.buttons })) as ItemMessage);
			}, context),
		settle: (messageId) =>
			root.commit(async (tx) => {
				const { messages } = await tx.doc(ItemMessagesDoc, root.id);
				const found = messages.findLast((each) => each.client === client && each.messageIds.includes(messageId));
				if (found === undefined || found.settled !== false) return;
				found.settled = true;
			}, context),
		unsettled: () =>
			root.commit(async (tx) => {
				const { messages } = await tx.doc(ItemMessagesDoc, root.id);
				return messages
					.filter((each) => each.client === client && each.settled === false)
					.map(
						({ messageIds, target, buttons }) =>
							JSON.parse(JSON.stringify({ messageIds, target, buttons })) as ItemMessage & { messageIds: number[] },
					);
			}, context),
	};
}

/**
 * The topic of each job, by client: the job's key and the thread of its topic there, and once a notice went to it the
 * job's name and that notice's detail, or its text when it has none, cut to `NOTICE_KEPT`. A record from before they
 * were kept has neither, and one from before the detail was kept has the text. `active` is the last activity there in
 * epoch ms, none on a record from before it was kept until the first look for finished jobs' topics stamps it.
 */
type StoredTopic = { client: string; job: string; thread: number; name?: string; notice?: string; active?: number };

/**
 * The topics of every client's jobs, oldest recorded first, the newest `TOPICS_KEPT` of them. Every job's first topic
 * writes a change, and so does every notice sent to a topic, so a base is stored every `CHECKPOINT_DELTAS` changes, as
 * for `Outboxes`, and the list is changed in place, so a change stores the topic it adds or drops, or the notice it
 * keeps, and not the whole list.
 */
export const JobTopicsDoc = defineDoc<{ topics: StoredTopic[] }>({
	kind: "soma.topics",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ topics: [] }),
	checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= CHECKPOINT_DELTAS,
});

/**
 * Jobs whose topic is kept. A job past it gets a new topic at its next notice: by then hundreds of jobs have had one
 * since, and it is long over.
 */
export const TOPICS_KEPT = 200;

/**
 * The characters of a topic's newest notice kept, its start, which says what the job is at: enough for the model to
 * answer a message written there from what the job said, a whole turn's reply with its links (1803 characters on
 * 2026-12-21), and `TOPICS_KEPT` of them stay bounded, about 12 KB each in UTF-8 Chinese.
 */
export const NOTICE_KEPT = 4000;

/** `notice` cut to `NOTICE_KEPT` UTF-16 units, never inside a surrogate pair, marked when cut. */
const keptNotice = (notice: string) => {
	if (notice.length <= NOTICE_KEPT) return notice;
	const cut = notice.slice(0, NOTICE_KEPT - 1);
	return `${/[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut}…`;
};

/** `client`'s job topics, in the root conversation's `soma.topics` doc. */
export function openJobTopics(root: Conversation, client: string, context: Context): JobTopics {
	const mine = (job: string) => (each: StoredTopic) => each.client === client && each.job === job;
	return {
		find: (job) =>
			root.commit(async (tx) => {
				const { topics } = await tx.doc(JobTopicsDoc, root.id);
				return topics.findLast((each) => each.client === client && each.job === job)?.thread;
			}, context),
		record: (job, thread) =>
			root.commit(async (tx) => {
				const { topics } = await tx.doc(JobTopicsDoc, root.id);
				const before = topics.findIndex(mine(job));
				if (before !== -1) topics.splice(before, 1);
				topics.push({ client, job, thread });
				if (topics.length > TOPICS_KEPT) topics.splice(0, topics.length - TOPICS_KEPT);
			}, context),
		forget: (job, thread) =>
			root.commit(async (tx) => {
				const { topics } = await tx.doc(JobTopicsDoc, root.id);
				const index = topics.findIndex(mine(job));
				if (index !== -1 && topics[index]?.thread === thread) topics.splice(index, 1);
			}, context),
		// In place, so the change stored is the record's name and notice.
		noticed: ({ key, name }, thread, notice) =>
			root.commit(async (tx) => {
				const { topics } = await tx.doc(JobTopicsDoc, root.id);
				const found = topics.find(mine(key));
				if (found === undefined || found.thread !== thread) return;
				found.name = name;
				found.notice = keptNotice(notice);
			}, context),
		ofThread: (thread) =>
			root.commit(async (tx) => {
				const { topics } = await tx.doc(JobTopicsDoc, root.id);
				const found = topics.findLast((each) => each.client === client && each.thread === thread);
				return found === undefined
					? undefined
					: {
							job: found.job,
							...(found.name !== undefined && { name: found.name }),
							...(found.notice !== undefined && { notice: found.notice }),
						};
			}, context),
		recorded: () =>
			root.commit(async (tx) => {
				const { topics } = await tx.doc(JobTopicsDoc, root.id);
				return topics
					.filter((each) => each.client === client)
					.map(({ job, thread, active }) => ({ job, thread, ...(active !== undefined && { active }) }));
			}, context),
		// In place, so the change stored is the time.
		active: (thread, at) =>
			root.commit(async (tx) => {
				const { topics } = await tx.doc(JobTopicsDoc, root.id);
				const found = topics.findLast((each) => each.client === client && each.thread === thread);
				if (found === undefined || (found.active !== undefined && found.active >= at)) return;
				found.active = at;
			}, context),
	};
}

/** The newest jobs board of every client. */
export const BoardsDoc = defineDoc<{ boards: { client: string; messageId: number }[] }>({
	kind: "soma.boards",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ boards: [] }),
	checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= CHECKPOINT_DELTAS,
});

/** `client`'s newest jobs board, in the root conversation's `soma.boards` doc. */
export function openBoardMessage(root: Conversation, client: string, context: Context): BoardMessage {
	return {
		find: () =>
			root.commit(async (tx) => {
				const { boards } = await tx.doc(BoardsDoc, root.id);
				return boards.find((each) => each.client === client)?.messageId;
			}, context),
		record: (messageId) =>
			root.commit(async (tx) => {
				const { boards } = await tx.doc(BoardsDoc, root.id);
				const found = boards.find((each) => each.client === client);
				if (found === undefined) boards.push({ client, messageId });
				else found.messageId = messageId;
			}, context),
	};
}
