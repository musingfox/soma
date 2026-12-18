import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineExtension, defineTask, type Harness, type TaskId } from "@earendil-works/pi-durable";
import { afterEach, expect, test } from "vitest";
import { FakeAgentPort } from "../src/adapters/fake-agent/index.ts";
import { type Deferred, deferralRow } from "../src/core/domain/defer.ts";
import { Deferrals, deferExtension } from "../src/core/extensions/defer/index.ts";
import { Dispatches, dispatchExtension } from "../src/core/extensions/dispatch/index.ts";
import { openHarness } from "../src/core/harness.ts";
import type { AgentListing, ResumeRequest } from "../src/ports/agent.ts";

// One row per way a deferral can end sent, each expecting exactly one `via`: whether a claude process of the session
// was running when it fell due (ARCHITECTURE.md "How a sent deferral went out is recorded").
const context = BACKGROUND_CONTEXT;
const SESSION = "7e33597b-e33d-4c6d-a700-e21b2f54223e";
const PANE = { id: "block:pane", session: "desk", label: "claude" };
const open: Harness[] = [];
const directories: string[] = [];
afterEach(async () => {
	for (const harness of open.splice(0)) await harness.close(context);
	for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function database() {
	const directory = await mkdtemp(join(tmpdir(), "soma-via-"));
	directories.push(directory);
	return join(directory, "soma.sqlite");
}

/** A core on `db` whose dispatch list holds card-a; it runs no model, and a sent deferral asks none. */
async function core(db: string, agents: FakeAgentPort) {
	const defers = deferExtension(agents, { pollMs: 10, readyMs: 2_000 });
	const harness = await openHarness(db, [dispatchExtension(agents, async () => ""), defers.extension], context);
	open.push(harness);
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	harness.resume();
	await root.commit(async (tx) => {
		const doc = await tx.doc(Dispatches, root.id);
		if (!doc.jobs.some((each) => each.card === "card-a"))
			doc.jobs.push({
				card: "card-a",
				agent: "card-a",
				sessionId: "s-card-a",
				status: { state: "idle" },
				decisions: [],
			});
	}, context);
	const id = (reply: Awaited<ReturnType<typeof defers.defer>>) => {
		if (!reply.accepted) throw new Error(reply.reason);
		return reply.id;
	};
	return {
		harness,
		defer: async () => id(await defers.defer(root, { agent: "card-a", at: "PT1S", instruction: "go" }, context)),
		handoff: async () =>
			id(await defers.defer(root, { session: SESSION, cwd: "/work/repo", at: "PT1S", instruction: "go" }, context)),
		/** The `via` the deferral ended sent with; undefined for any other ending. */
		via: async (deferral: string) => {
			const { outcome } = (await harness.waitForTask(Number(deferral) as TaskId, context)).state;
			const result = outcome?.status === "completed" ? outcome.result : undefined;
			return typeof result === "object" && result !== null && "via" in result ? result.via : undefined;
		},
	};
}

/** Lists its agents as ACP lists one dormant since a restart, with no status and no process, until a prompt wakes it. */
class DormantAcp extends FakeAgentPort {
	dormant = true;
	override async list(): Promise<readonly AgentListing[]> {
		const all = await super.list();
		return this.dormant ? all.map(({ name, sessionId }) => ({ name, ...(sessionId && { sessionId }) })) : all;
	}
	async sleeping(): Promise<boolean> {
		return this.dormant;
	}
	override async prompt(agent: string, text: string): Promise<void> {
		this.dormant = false;
		await super.prompt(agent, text);
	}
}

/**
 * A deferral of card-a on `db` left at a `ready` checkpoint as a release before the field wrote it, with no `via`: a
 * definition of that shape commits it and holds there until its core closes.
 */
async function readyWithoutVia(db: string, started: boolean): Promise<string> {
	const old = defineTask<
		Deferred,
		{ phase: "wait" | "ready"; tries: number; until?: number; started?: boolean },
		string
	>({
		name: "soma.defer",
		version: 1,
		initial: () => ({ phase: "wait", tries: 0 }),
		phases: {
			wait: (_task, runtime, context) =>
				runtime.commit(
					() => ({
						status: "running",
						checkpoint: { phase: "ready", tries: 0, until: runtime.now() + 60_000, started },
					}),
					context,
				),
			ready: (_task, runtime) =>
				new Promise((_resolve, reject) =>
					runtime.signal.addEventListener("abort", () => reject(new Error("soma went down"))),
				),
		},
		abort: async () => {},
	});
	const before = await openHarness(
		db,
		[dispatchExtension(new FakeAgentPort(), async () => ""), defineExtension({ name: "soma.defer", tasks: [old] })],
		context,
	);
	const root = await before.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	const item: Deferred = { agent: "card-a", card: "card-a", instruction: "go", at: Date.now(), setAt: Date.now() };
	const id = await root.commit(async (tx) => {
		const created = await tx.createTask(old, item, { ownership: { kind: "conversation" }, background: true });
		(await tx.doc(Deferrals, root.id)).items[String(created)] = item;
		return String(created);
	}, context);
	before.resume();
	for (let tries = 0; ; tries++) {
		const state = (await before.getTask(Number(id) as TaskId, context))?.state as { checkpoint?: { phase?: string } };
		if (state?.checkpoint?.phase === "ready") break;
		expect(tries).toBeLessThan(100);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	await before.close(context);
	return id;
}

const rows: { path: string; via: string; run: () => Promise<unknown> }[] = [
	{
		path: "a hand-off whose session is open in the human's rex pane, typed into it",
		via: "typed",
		run: async () => {
			const agents = new FakeAgentPort();
			agents.emitForeign(PANE, { state: "idle" }, 1);
			agents.foreignSessions.set(SESSION, PANE.id);
			const soma = await core(await database(), agents);
			return soma.via(await soma.handoff());
		},
	},
	{
		path: "an agent running in a window soma manages, prompted directly",
		via: "live",
		run: async () => {
			const agents = new FakeAgentPort();
			agents.emit("card-a", { state: "working" });
			const soma = await core(await database(), agents);
			return soma.via(await soma.defer());
		},
	},
	{
		path: "an agent gone at fire time whose resume returned",
		via: "resumed",
		run: async () => {
			const agents = new FakeAgentPort();
			const soma = await core(await database(), agents);
			const via = await soma.via(await soma.defer());
			expect(agents.resumed).toHaveLength(1);
			return via;
		},
	},
	{
		path: "an agent gone at fire time whose resume threw but which was listed afterwards",
		via: "resumed",
		run: async () => {
			const agents = new (class extends FakeAgentPort {
				override async resume(request: ResumeRequest): Promise<void> {
					await super.resume(request);
					throw new Error("the answer to session/load was lost");
				}
			})();
			const soma = await core(await database(), agents);
			return soma.via(await soma.defer());
		},
	},
	{
		path: "a dormant ACP agent, woken by its prompt's session/load",
		via: "resumed",
		run: async () => {
			const agents = new DormantAcp();
			agents.emit("card-a", { state: "idle" });
			const soma = await core(await database(), agents);
			const deferral = await soma.defer();
			const via = await soma.via(deferral);
			expect(agents.resumed).toEqual([]);
			expect(agents.prompts).toHaveLength(1);
			return via;
		},
	},
	{
		path: "a crash rerun that finds the window an earlier start made",
		via: "unknown",
		run: async () => {
			const db = await database();
			let reach: () => void = () => {};
			const reached = new Promise<void>((resolve) => {
				reach = resolve;
			});
			let kill: (error: Error) => void = () => {};
			// The start made the window, and soma died before it returned.
			const dying = new (class extends FakeAgentPort {
				override resume(request: ResumeRequest): Promise<void> {
					this.resumed.push(request);
					this.emit(request.name, { state: "idle" });
					reach();
					return new Promise((_resolve, reject) => {
						kill = reject;
					});
				}
			})();
			const first = await core(db, dying);
			const deferral = await first.defer();
			await reached;
			const closed = first.harness.close(context);
			kill(new Error("soma went down"));
			await closed;
			open.splice(open.indexOf(first.harness), 1);

			const agents = new FakeAgentPort();
			agents.emit("card-a", { state: "idle" });
			const second = await core(db, agents);
			const via = await second.via(deferral);
			expect(agents.resumed).toEqual([]);
			expect(agents.prompts).toHaveLength(1);
			return via;
		},
	},
	{
		path: "a listed agent whose sleeping look throws",
		via: "unknown",
		run: async () => {
			const agents = new (class extends FakeAgentPort {
				async sleeping(): Promise<boolean> {
					throw new Error("acp cannot tell");
				}
			})();
			agents.emit("card-a", { state: "working" });
			const soma = await core(await database(), agents);
			const via = await soma.via(await soma.defer());
			expect(agents.prompts).toHaveLength(1);
			return via;
		},
	},
	{
		path: "an agent not listed at fire time whose window opened before the start, which starts nothing",
		via: "live",
		run: async () => {
			// The window opens just after the fire-time listing, as when the human reopens it: the next listing finds it.
			const agents = new (class extends FakeAgentPort {
				opensAt = Date.now() + 900;
				override async list(): Promise<readonly AgentListing[]> {
					const listed = await super.list();
					if (Date.now() >= this.opensAt && !listed.some((each) => each.name === "card-a")) {
						this.opensAt = Number.POSITIVE_INFINITY;
						this.emit("card-a", { state: "idle" });
					}
					return listed;
				}
			})();
			const soma = await core(await database(), agents);
			const via = await soma.via(await soma.defer());
			expect(agents.resumed).toEqual([]);
			expect(agents.prompts).toHaveLength(1);
			return via;
		},
	},
	{
		path: "a ready checkpoint from before the field, whose start returned",
		via: "resumed",
		run: async () => {
			const db = await database();
			const id = await readyWithoutVia(db, true);
			const agents = new FakeAgentPort();
			agents.emit("card-a", { state: "idle" });
			const via = await (await core(db, agents)).via(id);
			expect(agents.resumed).toEqual([]);
			expect(agents.prompts).toHaveLength(1);
			return via;
		},
	},
	{
		path: "a ready checkpoint from before the field, whose start did not return",
		via: "unknown",
		run: async () => {
			const db = await database();
			const id = await readyWithoutVia(db, false);
			const agents = new FakeAgentPort();
			agents.emit("card-a", { state: "idle" });
			const via = await (await core(db, agents)).via(id);
			expect(agents.resumed).toEqual([]);
			expect(agents.prompts).toHaveLength(1);
			return via;
		},
	},
	{
		path: "a task that ended sent before the field existed",
		via: "unknown",
		run: async () =>
			deferralRow({
				id: 7,
				input: { agent: "card-a", card: "card-a", instruction: "go", at: 0, setAt: 0 },
				state: { status: "terminal", outcome: { status: "completed", result: "sent" } },
			}).via,
	},
];

test.each(rows)("$path: via $via", { timeout: 20_000 }, async ({ via, run }) => {
	expect(await run()).toBe(via);
});
