import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterEach, expect, test } from "vitest";
import { ForeignPrompts } from "../src/core/extensions/dispatch/foreign.ts";
import { Dispatches } from "../src/core/extensions/dispatch/index.ts";
import { openHarness } from "../src/core/harness.ts";
import { Holds } from "../src/core/hold.ts";
import { ItemNotices, Pushes } from "../src/core/human-port.ts";

const context = BACKGROUND_CONTEXT;
const WRITES = 300;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

/** What pi-durable keeps of the docs of `kind` after `WRITES` changes, each made in place like the module's own. */
async function revisionsAfter(kind: string, write: (tx: never, id: never, at: number) => Promise<void>) {
	const directory = await mkdtemp(join(tmpdir(), "soma-docs-history-"));
	cleanup.push(() => rm(directory, { recursive: true, force: true }));
	const db = join(directory, "soma.sqlite");
	const harness = await openHarness(db, [], context);
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	for (let at = 0; at < WRITES; at++) await root.commit((tx) => write(tx as never, root.id as never, at), context);
	await harness.close(context);
	const sqlite = new DatabaseSync(db, { readOnly: true });
	const kept = sqlite
		.prepare(
			"select count(*) as revisions from document_revisions r join documents d on d.id = r.document_id where d.kind = ?",
		)
		.get(kind) as { revisions: number };
	sqlite.close();
	return kept.revisions;
}

type Tx = { doc: (def: unknown, id: never) => Promise<Record<string, unknown>> };

test("soma.dispatch.jobs keeps at most 65 revisions over 300 writes", async () => {
	const revisions = await revisionsAfter("soma.dispatch.jobs", async (tx, id, at) => {
		const doc = (await (tx as Tx).doc(Dispatches, id)) as { jobs: unknown[] };
		doc.jobs.push({ key: `card:${at}` });
	});
	expect(revisions).toBeLessThanOrEqual(65);
});

test("soma.hold keeps at most 65 revisions over 300 writes", async () => {
	const revisions = await revisionsAfter("soma.hold", async (tx, id, at) => {
		const doc = (await (tx as Tx).doc(Holds, id)) as { held: unknown[]; begun?: number };
		doc.held.push({ key: `push:${at}` });
		doc.begun = at;
	});
	expect(revisions).toBeLessThanOrEqual(65);
});

test("soma.item-notices keeps at most 65 revisions over 300 writes", async () => {
	const revisions = await revisionsAfter("soma.item-notices", async (tx, id, at) => {
		const doc = (await (tx as Tx).doc(ItemNotices, id)) as { notices: unknown[]; entry?: number };
		doc.notices.push({ at });
		doc.entry = at;
	});
	expect(revisions).toBeLessThanOrEqual(65);
});

test("soma.foreign keeps at most 65 revisions over 300 writes", async () => {
	const revisions = await revisionsAfter("soma.foreign", async (tx, id, at) => {
		const doc = (await (tx as Tx).doc(ForeignPrompts, id)) as { told: Record<string, unknown> };
		doc.told[`agent-${at}`] = { at };
	});
	expect(revisions).toBeLessThanOrEqual(65);
});

test("soma.push keeps at most 65 revisions over 300 presence records", async () => {
	const revisions = await revisionsAfter("soma.push", async (tx, id, at) => {
		const doc = (await (tx as Tx).doc(Pushes, id)) as { presence: Record<string, unknown> };
		doc.presence["chat.telegram"] = at;
	});
	expect(revisions).toBeLessThanOrEqual(65);
});
