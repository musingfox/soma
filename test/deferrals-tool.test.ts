import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { JsonObject, TaskId } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, test } from "vitest";
import { FakeAgentPort } from "../src/adapters/fake-agent/index.ts";
import { type DeferralTask, deferralRow } from "../src/core/domain/defer.ts";
import type { Job } from "../src/core/domain/dispatch.ts";
import { DEFERRALS_RULE, Deferrals, deferExtension } from "../src/core/extensions/defer/index.ts";
import { Dispatches, dispatchExtension } from "../src/core/extensions/dispatch/index.ts";
import { openHarness } from "../src/core/harness.ts";

const context = BACKGROUND_CONTEXT;
const SESSION = "7e33597b-e33d-4c6d-a700-e21b2f54223e";
const AT = Date.parse("2026-12-18T12:20:00Z");
const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
	for (const each of open.splice(0).reverse()) await each.close();
});

describe("deferralRow", () => {
	const input = { agent: "card-a", card: "card-a", instruction: "run the tests", at: AT, setAt: AT - 60_000 };
	const ended = (outcome: NonNullable<DeferralTask["state"]["outcome"]>): DeferralTask => ({
		id: 7,
		input,
		state: { status: "terminal", outcome },
	});
	const base = { id: "7", agent: "card-a", at: "2026-12-18T12:20:00.000Z", instruction: "run the tests" };

	test("a pending deferral gives its phase and no ending", () => {
		expect(deferralRow({ id: 7, input, state: { status: "sleeping", checkpoint: { phase: "wait" } } })).toEqual({
			...base,
			state: "pending",
			phase: "wait",
		});
		expect(deferralRow({ id: 7, input, state: { status: "running", checkpoint: { phase: "resuming" } } })).toEqual({
			...base,
			state: "pending",
			phase: "resuming",
		});
	});

	test("a sent one gives how it went out, and one that ended sent before that was recorded gives unknown", () => {
		for (const via of ["resumed", "typed", "live"] as const) {
			expect(deferralRow(ended({ status: "completed", result: { ending: "sent", via } }))).toEqual({
				...base,
				state: "ended",
				ending: "sent",
				via,
			});
		}
		expect(deferralRow(ended({ status: "completed", result: "sent" }))).toEqual({
			...base,
			state: "ended",
			ending: "sent",
			via: "unknown",
		});
	});

	test("every other ending is shown as it is, with no way of sending", () => {
		for (const ending of ["open", "unresumed", "gone", "unsure", "failed", "cancelled"]) {
			expect(deferralRow(ended({ status: "completed", result: ending }))).toEqual({
				...base,
				state: "ended",
				ending,
			});
		}
	});

	test("a task that ended aborted or faulted with no result gives its status, and its error or reason", () => {
		expect(deferralRow(ended({ status: "aborted" }))).toEqual({ ...base, state: "ended", ending: "aborted" });
		expect(deferralRow(ended({ status: "aborted", reason: "soma shut down" }))).toEqual({
			...base,
			state: "ended",
			ending: "aborted",
			error: "soma shut down",
		});
		expect(deferralRow(ended({ status: "faulted", error: { message: "list threw" } }))).toEqual({
			...base,
			state: "ended",
			ending: "faulted",
			error: "list threw",
		});
		expect(
			deferralRow({ id: 7, input, state: { status: "completing", outcome: { status: "completed", result: "gone" } } }),
		).toEqual({ ...base, state: "ended", ending: "gone" });
	});

	test("a hand-off names its Claude Code session and directory", () => {
		const handoff = { ...input, agent: "soma-repo-7e33", card: "soma-repo-7e33", session: SESSION, cwd: "/repo" };
		expect(
			deferralRow({
				id: 9,
				input: handoff,
				state: { status: "terminal", outcome: { status: "completed", result: { ending: "sent", via: "resumed" } } },
			}),
		).toEqual({
			id: "9",
			agent: "soma-repo-7e33",
			session: SESSION,
			cwd: "/repo",
			at: "2026-12-18T12:20:00.000Z",
			instruction: "run the tests",
			state: "ended",
			ending: "sent",
			via: "resumed",
		});
	});
});

type Called = { text: string; isError: boolean };

/**
 * A core as main.ts starts it, with the dispatch and defer extensions and a faux model that calls `deferrals` with
 * `args` on 「背景」 and answers anything else with words. Every request the model got is kept, as is each tool result.
 */
async function core() {
	const directory = await mkdtemp(join(tmpdir(), "soma-deferrals-"));
	open.push({ close: () => rm(directory, { recursive: true, force: true }) });
	const faux = fauxProvider();
	const results: Called[] = [];
	const requests: string[] = [];
	let args: JsonObject = {};
	faux.setResponses(
		Array.from(
			{ length: 20 },
			() => (request: { messages: { role: string; content: unknown; isError?: boolean }[] }) => {
				requests.push(JSON.stringify(request));
				const last = request.messages.at(-1);
				if (last?.role === "toolResult") {
					const blocks = last.content as { text: string }[];
					results.push({ text: blocks.map((block) => block.text).join(""), isError: last.isError === true });
					return fauxAssistantMessage("好。");
				}
				if (JSON.stringify(last?.content ?? "").includes("背景"))
					return fauxAssistantMessage([fauxToolCall("deferrals", args)], { stopReason: "toolUse" });
				return fauxAssistantMessage("好的。");
			},
		),
	);
	const models = createModels();
	models.setProvider(faux.provider);
	const agents = new FakeAgentPort();
	const defers = deferExtension(agents, { pollMs: 10, readyMs: 2_000 });
	const harness = await openHarness(
		join(directory, "soma.sqlite"),
		[dispatchExtension(agents, async () => ""), defers.extension],
		context,
		{ models },
	);
	open.push({ close: () => harness.close(context) });
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	harness.resume();
	let said = 0;
	return {
		agents,
		harness,
		root,
		requests,
		handoff: (at: string) =>
			defers.defer(root, { session: SESSION, cwd: "/work/repo", at, instruction: "tell me the word" }, context),
		dispatched: (agent: string, at: string) => defers.defer(root, { agent, at, instruction: "run the tests" }, context),
		addJob: (job: Job) =>
			root.commit(async (tx) => {
				(await tx.doc(Dispatches, root.id)).jobs.push(job);
			}, context),
		outcome: async (id: string) => (await harness.waitForTask(Number(id) as TaskId, context)).state.outcome,
		entries: async () => (await root.entries({ order: "ascending" }, 1000, undefined, context)).items,
		items: async () => (await harness.snapshot(Deferrals, root.id, context))?.items ?? {},
		/** Asks in chat what ran in the background; the model calls `deferrals` with `with`, and this is its result. */
		ask: async (with_: JsonObject = {}): Promise<Called> => {
			args = with_;
			const submission = await root.submit(
				{ type: "input", content: "你剛剛有在背景重啟 session 嗎？背景跑了什麼？", requestId: `t:${said++}` },
				context,
			);
			await submission.wait(context);
			const result = results.at(-1);
			if (result === undefined) throw new Error("the model called no tool");
			return result;
		},
	};
}

const accepted = (reply: { accepted: true; id: string; at: string } | { accepted: false; reason: string }) => {
	if (!reply.accepted) throw new Error(reply.reason);
	return reply;
};

test("a hand-off that fell due and was resumed and sent is named by the tool, though its commit added nothing to the root conversation", async () => {
	const soma = await core();
	const { id, at } = accepted(await soma.handoff("PT1S"));

	expect(await soma.outcome(id)).toEqual({ status: "completed", result: { ending: "sent", via: "resumed" } });
	expect(soma.agents.resumed).toHaveLength(1);
	// The deferral ran in host code: nothing of it entered the root's transcript, and the model was never asked.
	expect(await soma.entries()).toEqual([]);
	expect(soma.requests).toEqual([]);

	const { text, isError } = await soma.ask();

	expect(isError).toBe(false);
	expect(JSON.parse(text)).toEqual({
		total: 1,
		items: [
			{
				id,
				agent: "soma-repo-7e33",
				session: SESSION,
				cwd: "/work/repo",
				at,
				instruction: "tell me the word",
				state: "ended",
				ending: "sent",
				via: "resumed",
			},
		],
	});
});

test("deferrals pending and ended are listed newest due first, each ending as it is", async () => {
	const soma = await core();
	await soma.addJob({ card: "card-a", agent: "card-a", sessionId: "s-1", status: { state: "idle" }, decisions: [] });
	// At work, as an agent running `soma defer` is, so it is listed when its deferral falls due.
	soma.agents.emit("card-a", { state: "working" });
	const sent = accepted(await soma.dispatched("card-a", "PT1S"));
	expect(await soma.outcome(sent.id)).toEqual({ status: "completed", result: { ending: "sent", via: "live" } });
	const later = accepted(await soma.dispatched("card-a", "PT1H"));
	const cancelled = accepted(await soma.dispatched("card-a", "PT2S"));
	// Taken off the pending ones, as a move of its job takes it: it ends cancelled when it wakes.
	await soma.root.commit(async (tx) => {
		delete (await tx.doc(Deferrals, soma.root.id)).items[cancelled.id];
	}, context);
	expect(await soma.outcome(cancelled.id)).toEqual({ status: "completed", result: "cancelled" });

	const { text } = await soma.ask();

	expect(JSON.parse(text)).toMatchObject({
		total: 3,
		items: [
			{ id: later.id, agent: "card-a", at: later.at, state: "pending", phase: "wait" },
			{ id: cancelled.id, state: "ended", ending: "cancelled" },
			{ id: sent.id, state: "ended", ending: "sent", via: "live" },
		],
	});
	expect(JSON.parse(text).items[0]).not.toHaveProperty("ending");
	expect(JSON.parse(text).items[1]).not.toHaveProperty("via");
});

test("with no deferral the tool says there are none, as an answer and not an error", async () => {
	const soma = await core();

	const { text, isError } = await soma.ask();

	expect(isError).toBe(false);
	expect(text).toBe("沒有任何延後指令：沒有等待中的，也沒有已結束的。");
});

test("the tool only reads: a pending deferral it lists stays as it was, and it takes no id or action", async () => {
	const soma = await core();
	const { id } = accepted(await soma.handoff("PT1H"));
	const before = await soma.items();
	const task = async () => (await soma.harness.getTask(Number(id) as TaskId, context))?.state;
	for (let tries = 0; (await task())?.status !== "sleeping" && tries < 40; tries++)
		await new Promise((resolve) => setTimeout(resolve, 50));
	const state = await task();

	await soma.ask();
	await soma.ask({ id, action: "cancel" });

	expect(await soma.items()).toEqual(before);
	expect(await task()).toEqual(state);
	// The tools come to the model with its first request, in its system message.
	const [system] = JSON.parse(soma.requests[0] ?? "{}").messages as {
		toolsAdded: { name: string; parameters: { properties: object; additionalProperties: boolean } }[];
	}[];
	const deferrals = system?.toolsAdded.find((each) => each.name === "deferrals");
	expect(Object.keys(deferrals?.parameters.properties ?? {}).sort()).toEqual(["limit", "since", "until"]);
	expect(deferrals?.parameters.additionalProperties).toBe(false);
});

test("the model is told that deferrals run in host code without waking it, and which tool lists them", async () => {
	const soma = await core();
	await soma.ask();

	const [request] = soma.requests;
	expect(request).toContain(JSON.stringify(DEFERRALS_RULE).slice(1, -1));
	expect(DEFERRALS_RULE).toMatch(/soma defer/);
	expect(DEFERRALS_RULE).toMatch(/不會叫醒你/);
	expect(DEFERRALS_RULE).toMatch(/deferrals/);
});
