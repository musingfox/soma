import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, expect, test, vi } from "vitest";
import { FakeAgentPort } from "../src/adapters/fake-agent/index.ts";
import { PRESETS } from "../src/core/domain/push.ts";
import { Deferrals } from "../src/core/extensions/defer/deferrals.ts";
import { eventBridge } from "../src/core/extensions/dispatch/bridge.ts";
import { Dispatches } from "../src/core/extensions/dispatch/index.ts";
import { Holds } from "../src/core/hold.ts";
import { openHumanPort } from "../src/core/human-port.ts";
import type { InterfaceKind, NoticeEvent, ReopenChoices, SomaEvent } from "../src/ports/human.ts";
import type { LiveSession } from "../src/ports/live-session.ts";
import { fauxSummarizer } from "./faux-summarizer.ts";

const context = BACKGROUND_CONTEXT;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

const TELEGRAM = "chat.telegram";
const WEB = "chat.web";
const MIN = 60_000;
const NAME = "soma-app-1a2b";
const SESSION = "1a2b3c4d-0000-4000-8000-000000000001";
const DONE = "結果：完成\n改好了。";
const OFFER = { id: "reopen", label: "在 rex 重新打開這個 session" };

/**
 * A real core over a fake agent side: the event bridge, whose releaser gives a hand-off job's session back at rest, and
 * the HumanPort the interfaces press on. One idle job, a hand-off of `SESSION` unless `dispatched`. `live` is what the
 * look for a claude with the session open answers; `summary` puts Telegram at `summary` on a clock the test moves.
 */
async function soma({
	dispatched = false,
	live,
	summary = false,
}: {
	dispatched?: boolean;
	live?: LiveSession;
	summary?: boolean;
} = {}) {
	const storage = new MemoryStorage();
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const harness = await Harness.open(storage, { models, registry: createRegistry() }, context);
	cleanup.push(() => harness.close(context));
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	harness.resume();
	let clock = 100 * MIN;
	const agents = new FakeAgentPort();
	const looks: string[] = [];
	const liveSession: LiveSession = async (session) => {
		looks.push(session);
		return live?.(session);
	};
	const human = await openHumanPort(harness, root, agents, context, {
		liveSession,
		...(summary && {
			defaultTarget: TELEGRAM,
			policies: { [TELEGRAM]: PRESETS.summary },
			now: () => clock,
			checkMs: 10,
			summaryIdleMs: 30 * MIN,
			storage,
			summarizer: fauxSummarizer(models, faux),
		}),
	});
	cleanup.push(() => human.close());
	const seen: SomaEvent[] = [];
	human.subscribe((event) => seen.push(event));
	await root.commit(async (tx) => {
		(await tx.doc(Dispatches, root.id)).jobs.push({
			card: NAME,
			agent: NAME,
			sessionId: SESSION,
			status: { state: "idle" },
			...(dispatched ? {} : { handoff: true as const, repo: "/Users/h/app" }),
			decisions: [],
		});
	}, context);
	const bridge = eventBridge(root, agents, context);
	const handled: Promise<void>[] = [];
	agents.onStatus((event) => handled.push(bridge.handle(event)));
	const job = async () =>
		(await harness.snapshot(Dispatches, root.id, context))?.jobs.find((each) => each.card === NAME);
	const notices = () =>
		seen.filter((event): event is NoticeEvent => event.type === "notice" && event.kind !== "forwarded");
	return {
		faux,
		root,
		human,
		agents,
		looks,
		seen,
		job,
		notices,
		/** Runs a turn of the job that ends on `reply`, and waits until the bridge recorded it and looked at its release. */
		turn: async (reply: string) => {
			agents.emit(NAME, { state: "working" });
			agents.finish(NAME, reply);
			await Promise.all(handled);
		},
		/** The offer the report of the job's last turn carries, if any. */
		offer: () => {
			const report = notices().findLast((event) => event.content.includes("這一輪結束了"));
			return report?.choices as ReopenChoices | undefined;
		},
		press: (offer: ReopenChoices, kind: InterfaceKind = TELEGRAM) => human.reopen(offer.turn, { entry: { kind } }),
		held: () =>
			root.commit(async (tx) => JSON.parse(JSON.stringify((await tx.doc(Holds, root.id)).held)) as unknown[], context),
		advance: (ms: number) => {
			clock += ms;
		},
	};
}

type Soma = Awaited<ReturnType<typeof soma>>;

/** The job's 完成 turn, after which soma gives its session back: its report's offer, once the job is stopped. */
async function givenBack(core: Soma): Promise<ReopenChoices> {
	await core.turn(DONE);
	await vi.waitFor(async () => expect((await core.job())?.reclaim).toEqual({ phase: "stopped" }));
	const offer = core.offer();
	if (offer === undefined) throw new Error("the report carries no offer");
	return offer;
}

test("a hand-off job's turn that gives its session back is reported with the offer to open it again in rex", async () => {
	const core = await soma();
	await core.turn(DONE);
	await vi.waitFor(async () => expect((await core.job())?.reclaim).toEqual({ phase: "stopped" }));

	expect(core.agents.stopped).toEqual([NAME]);
	expect(core.notices()).toEqual([
		expect.objectContaining({
			kind: "report",
			class: "outcome",
			content: `agent ${NAME}（卡片 ${NAME}）這一輪結束了：\n${DONE}`,
			choices: { reopen: NAME, turn: expect.stringMatching(/^[0-9a-f]{12}$/), options: [OFFER] },
		}),
	]);
	// Nothing is opened until it is chosen.
	expect(core.agents.reopened).toEqual([]);
});

test("a hand-off job's 失敗 turn is offered too, and its 需要你 turn, which keeps the session, is not", async () => {
	const core = await soma();
	await core.turn("結果：需要你\n要改哪一個？");
	await new Promise((resolve) => setTimeout(resolve, 50));
	expect(core.agents.stopped).toEqual([]);
	expect(core.notices()).toEqual([expect.objectContaining({ kind: "question" })]);
	expect(core.notices()[0]?.choices).not.toMatchObject({ reopen: NAME });

	await core.turn("結果：失敗\n沒有權限。");
	await vi.waitFor(async () => expect((await core.job())?.reclaim).toEqual({ phase: "stopped" }));
	expect(core.offer()).toEqual({ reopen: NAME, turn: expect.any(String), options: [OFFER] });
});

test("a dispatched job's report carries no offer", async () => {
	const core = await soma({ dispatched: true });
	await core.turn(DONE);
	await vi.waitFor(() => expect(core.notices()).toHaveLength(1));

	expect(core.notices()[0]).toMatchObject({ kind: "report", content: expect.stringContaining(DONE) });
	expect(core.notices()[0]?.choices).toBeUndefined();
	expect(core.agents.stopped).toEqual([]);
});

test("a hand-off job with a deferral of it pending is reported without the offer, and keeps running", async () => {
	const core = await soma();
	// A second hand-off of the same session, waiting: it holds no reclaim, and the job is left to it.
	await core.root.commit(async (tx) => {
		(await tx.doc(Deferrals, core.root.id)).items["7"] = {
			agent: NAME,
			card: NAME,
			instruction: "run the migration",
			at: Date.now() + 60 * MIN,
			setAt: Date.now(),
			session: SESSION,
			cwd: "/Users/h/app",
		};
	}, context);
	await core.turn(DONE);
	await vi.waitFor(() => expect(core.notices()).toHaveLength(1));

	expect(core.notices()[0]?.choices).toBeUndefined();
	expect(core.agents.stopped).toEqual([]);
	expect((await core.job())?.reclaim).toBeUndefined();
});

test("a hand-off job in a window the human works in is reported without the offer", async () => {
	const core = await soma();
	core.agents.windows.add(NAME);
	await core.turn(DONE);
	await vi.waitFor(() => expect(core.notices()).toHaveLength(1));

	expect(core.notices()[0]?.choices).toBeUndefined();
	expect(core.agents.stopped).toEqual([]);
});

test("an agent side with no window to open a session in offers nothing", async () => {
	const core = await soma();
	Object.defineProperty(core.agents, "reopen", { value: undefined });
	await core.turn(DONE);
	await vi.waitFor(async () => expect((await core.job())?.reclaim).toEqual({ phase: "stopped" }));

	expect(core.notices()).toHaveLength(1);
	expect(core.notices()[0]?.choices).toBeUndefined();
});

test("the offer chosen once opens one rex window, the job goes on in it, and the human is told where", async () => {
	const core = await soma();
	const offer = await givenBack(core);

	expect(await core.press(offer)).toEqual({ opened: true, window: NAME, session: "hangar" });

	expect(core.agents.reopened).toEqual([NAME]);
	expect(core.looks).toEqual([SESSION]);
	await vi.waitFor(() => expect(core.notices()).toHaveLength(2));
	expect(core.notices()[1]).toMatchObject({
		kind: "report",
		content: expect.stringContaining(`已在 rex 重新打開：視窗 ${NAME}，在 session hangar`),
		job: { key: `card:${NAME}`, name: NAME },
	});
	// No longer given back: the job runs in its window, as one handed over does.
	const job = await core.job();
	expect(job?.reclaim).toBeUndefined();
	expect(job).toMatchObject({ handoff: true, outcome: "完成" });
});

test("the offer chosen twice, on two interfaces, opens one window; the second press is told it was taken", async () => {
	const core = await soma();
	const offer = await givenBack(core);

	const [first, second] = await Promise.all([core.press(offer, TELEGRAM), core.press(offer, WEB)]);
	expect([first, second]).toContainEqual({ opened: true, window: NAME, session: "hangar" });
	expect([first, second]).toContainEqual({ opened: false, refusal: "settled" });
	expect(await core.press(offer)).toEqual({ opened: false, refusal: "settled" });

	expect(core.agents.reopened).toEqual([NAME]);
	await new Promise((resolve) => setTimeout(resolve, 50));
	expect(core.notices().filter((event) => event.content.includes("重新打開"))).toHaveLength(1);
});

test("the offer chosen before soma stopped the ACP process is refused with a notice saying so, and opens nothing", async () => {
	const core = await soma();
	let stop: () => void = () => {};
	const stopping = new Promise<void>((resolve) => {
		stop = resolve;
	});
	const { stop: stopAgent } = core.agents;
	core.agents.stop = async (agent) => {
		await stopping;
		return stopAgent.call(core.agents, agent);
	};
	core.agents.emit(NAME, { state: "working" });
	core.agents.finish(NAME, DONE);
	await vi.waitFor(async () => expect((await core.job())?.reclaim).toEqual({ phase: "stopping" }));
	const offer = core.offer();
	if (offer === undefined) throw new Error("the report carries no offer");

	expect(await core.press(offer)).toEqual({
		opened: false,
		refusal: "refused",
		reason: expect.stringContaining("soma 還沒停掉它的 ACP process"),
	});
	expect(core.agents.reopened).toEqual([]);
	await vi.waitFor(() =>
		expect(core.notices().at(-1)).toMatchObject({
			kind: "report",
			content: expect.stringContaining("soma 還沒停掉它的 ACP process"),
		}),
	);

	// Once it has stopped, the same offer opens the window.
	stop();
	await vi.waitFor(async () => expect((await core.job())?.reclaim).toEqual({ phase: "stopped" }));
	expect(await core.press(offer)).toMatchObject({ opened: true });
	expect(core.agents.reopened).toEqual([NAME]);
});

test("the offer chosen while a claude soma did not start has the session open is refused naming it, and opens nothing", async () => {
	const core = await soma({ live: async () => ({ pid: 4242, cwd: "/Users/h/app" }) });
	const offer = await givenBack(core);

	const pressed = await core.press(offer);
	expect(pressed).toEqual({ opened: false, refusal: "refused", reason: expect.stringContaining("pid 4242") });
	expect(core.looks).toEqual([SESSION]);
	expect(core.agents.reopened).toEqual([]);
	await vi.waitFor(() =>
		expect(core.notices().at(-1)?.content).toEqual(expect.stringContaining("pid 4242，在 /Users/h/app")),
	);
	expect((await core.job())?.reclaim).toEqual({ phase: "stopped" });
});

test("a look for the session that fails is doubt: the offer is refused naming the error, and opens nothing", async () => {
	const core = await soma({
		live: async () => {
			throw new Error("EACCES: ~/.claude/sessions");
		},
	});
	const offer = await givenBack(core);

	expect(await core.press(offer)).toEqual({
		opened: false,
		refusal: "refused",
		reason: expect.stringContaining("EACCES: ~/.claude/sessions"),
	});
	expect(core.agents.reopened).toEqual([]);
});

test("an offer the agent side refuses opens nothing, says why, and stands for a later press", async () => {
	const core = await soma();
	const offer = await givenBack(core);
	core.agents.reopenOutcome = { opened: false, reason: "rex hangar hangar already has a window named it" };

	expect(await core.press(offer)).toEqual({
		opened: false,
		refusal: "refused",
		reason: "rex hangar hangar already has a window named it",
	});
	await vi.waitFor(() =>
		expect(core.notices().at(-1)?.content).toEqual(expect.stringContaining("already has a window named it")),
	);
	expect((await core.job())?.reclaim).toEqual({ phase: "stopped" });

	core.agents.reopenOutcome = undefined;
	expect(await core.press(offer)).toMatchObject({ opened: true });
	expect(core.agents.reopened).toEqual([NAME]);
});

test("never chosen, the offer opens nothing: the session stays given back", async () => {
	const core = await soma();
	await givenBack(core);
	await new Promise((resolve) => setTimeout(resolve, 100));

	expect(core.agents.reopened).toEqual([]);
	expect(core.looks).toEqual([]);
	expect((await core.job())?.reclaim).toEqual({ phase: "stopped" });
	expect(core.notices()).toHaveLength(1);
});

test("an offer from a report before the job's latest turn opens nothing", async () => {
	const core = await soma();
	const offer = await givenBack(core);

	expect(await core.press({ ...offer, turn: "000000000000" })).toEqual({ opened: false, refusal: "stale" });
	expect(core.agents.reopened).toEqual([]);
});

test("under the summary policy the report is held, then comes again with its offer after the summary, which a press takes", async () => {
	const core = await soma({ summary: true });
	core.faux.setResponses([fauxAssistantMessage(`摘要：${NAME} 做完了。`), fauxAssistantMessage("不該有第二輪")]);
	await core.turn(DONE);
	await vi.waitFor(async () => expect((await core.job())?.reclaim).toEqual({ phase: "stopped" }));
	await vi.waitFor(async () => expect(await core.held()).toHaveLength(1));
	expect(core.notices()).toEqual([expect.objectContaining({ delivery: { [TELEGRAM]: "log" } })]);

	core.advance(31 * MIN);
	await vi.waitFor(() => expect(core.notices()).toHaveLength(3));
	const [, summarized, again] = core.notices();
	// The report comes again with its offer, so no model restates it: the summary is the line counting it alone.
	expect(summarized).toMatchObject({
		kind: "report",
		content: "另有 1 項等你處理，接著逐項送出。",
		again: [`agent ${NAME}（卡片 ${NAME}）這一輪結束了：\n${DONE}`],
	});
	expect(core.faux.state.callCount).toBe(0);
	expect(again).toMatchObject({
		kind: "report",
		content: `agent ${NAME}（卡片 ${NAME}）這一輪結束了：\n${DONE}`,
		choices: { reopen: NAME, options: [OFFER] },
		delivery: { [TELEGRAM]: "quiet" },
	});
	expect(await core.held()).toEqual([]);

	expect(await core.press(again?.choices as ReopenChoices)).toMatchObject({ opened: true });
	expect(core.agents.reopened).toEqual([NAME]);
});

test("under the summary policy an offer taken before the summary does not come again after it", async () => {
	const core = await soma({ summary: true });
	core.faux.setResponses([fauxAssistantMessage(`摘要：${NAME} 做完了。`), fauxAssistantMessage("不該有第二輪")]);
	const offer = await givenBack(core);
	await vi.waitFor(async () => expect(await core.held()).toHaveLength(1));
	expect(await core.press(offer, WEB)).toMatchObject({ opened: true });

	core.advance(31 * MIN);
	await vi.waitFor(async () => expect(await core.held()).toEqual([]));
	await new Promise((resolve) => setTimeout(resolve, 50));
	expect(core.notices().filter((event) => event.choices !== undefined)).toEqual([
		expect.objectContaining({ content: expect.stringContaining("這一輪結束了") }),
	]);
});

test("under the summary policy a report kept from the summary's model comes again without its offer once that is taken during the call", async () => {
	const core = await soma({ summary: true });
	let offer: ReopenChoices | undefined;
	let summarized = "";
	core.faux.setResponses([
		async (request: { messages: { role: string; content: unknown }[] }) => {
			summarized = JSON.stringify(request.messages.at(-1)?.content);
			// Taken on another interface while the summary is written.
			if (offer !== undefined) await core.press(offer, WEB);
			return fauxAssistantMessage("摘要：card b 完成了。");
		},
		fauxAssistantMessage("不該有第二輪"),
	]);
	offer = await givenBack(core);
	await core.human.notify("card b 完成", "report", "outcome");
	await vi.waitFor(async () => expect(await core.held()).toHaveLength(2));
	const before = core.notices().length;

	core.advance(31 * MIN);
	const isSummary = (event: NoticeEvent) => event.content.startsWith("摘要：");
	await vi.waitFor(() => expect(core.notices().some(isSummary)).toBe(true));
	await new Promise((resolve) => setTimeout(resolve, 50));
	expect(summarized).toContain("card b 完成");
	expect(summarized).not.toContain("這一輪結束了");
	expect(core.agents.reopened).toEqual([NAME]);
	// Past the reopening's own notice, held for the next summary.
	const [summary, again, ...rest] = core
		.notices()
		.slice(before)
		.filter((event) => event.delivery?.[TELEGRAM] !== "log");
	expect(summary).toMatchObject({
		kind: "report",
		content: "摘要：card b 完成了。\n\n另有 1 項等你處理，接著逐項送出。",
	});
	expect(again).toEqual({
		type: "notice",
		kind: "report",
		class: "outcome",
		content: `agent ${NAME}（卡片 ${NAME}）這一輪結束了：\n${DONE}`,
		// Sent again about its job, as it was told.
		job: { key: `card:${NAME}`, name: NAME },
		delivery: { [TELEGRAM]: "quiet" },
	});
	expect(rest).toEqual([]);
});
