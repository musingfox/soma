import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterEach, expect, test } from "vitest";
import { openHarness } from "../src/core/harness.ts";
import { REPLIES_KEPT, Replies, replies } from "../src/core/reply.ts";

const context = BACKGROUND_CONTEXT;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

const unused = async () => {
	throw new Error("no agent is reached by a reply to a question nobody asked");
};

test("1000 replies leave the stored soma.replies doc under 65 revisions and 64 KB, the last REPLIES_KEPT kept, a requestId sent again answered as the first time", async () => {
	const directory = await mkdtemp(join(tmpdir(), "soma-replies-"));
	cleanup.push(() => rm(directory, { recursive: true, force: true }));
	const db = join(directory, "soma.sqlite");
	const harness = await openHarness(db, [], context);
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	const human = replies({
		root,
		context,
		agents: {
			respond: unused,
			prompt: unused,
			listForeign: unused,
			readForeignResult: unused,
			respondForeign: unused,
			promptForeign: unused,
		},
		emit: () => {},
	});
	const first = await human.reply({ question: "q:0" }, "text", "request-0");
	expect(first).toEqual({ sent: false, refusal: "not_waiting" });
	for (let at = 1; at < 1000; at++) await human.reply({ question: `q:${at}` }, "text", `request-${at}`);
	// Sent again, after its record is gone from the list, the oldest is a new reply; a recent one is the first's.
	expect(await human.reply({ question: "other" }, "other text", "request-999")).toEqual({
		sent: false,
		refusal: "not_waiting",
	});
	const kept = await root.commit(
		async (tx) => (await tx.doc(Replies, root.id)).replies.map((each) => each.requestId),
		context,
	);
	expect(kept).toHaveLength(REPLIES_KEPT);
	expect(kept[0]).toBe(`request-${1000 - REPLIES_KEPT}`);
	expect(kept.at(-1)).toBe("request-999");
	await harness.close(context);

	// What pi-durable keeps of the doc: the newest base and the deltas after it.
	const sqlite = new DatabaseSync(db, { readOnly: true });
	const stored = sqlite
		.prepare(
			"select count(*) as revisions, sum(length(r.content)) as bytes from document_revisions r join documents d on d.id = r.document_id where d.kind = ?",
		)
		.get("soma.replies") as { revisions: number; bytes: number };
	sqlite.close();
	expect(stored.revisions).toBeLessThanOrEqual(65);
	expect(stored.bytes).toBeLessThan(64_000);
});
