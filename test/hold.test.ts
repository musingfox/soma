import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, type EntryRecord, Harness, LiveDoc, MemoryStorage } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, test, vi } from "vitest";
import { FakeAgentPort } from "../src/adapters/fake-agent/index.ts";
import { type Policies, PRESETS } from "../src/core/domain/push.ts";
import { SUMMARY_SYSTEM } from "../src/core/domain/report.ts";
import { Questions } from "../src/core/extensions/ask/index.ts";
import { Dispatches, dispatchExtension } from "../src/core/extensions/dispatch/index.ts";
import { Holds, SUMMARY_SAID, type Summarizer } from "../src/core/hold.ts";
import { openHumanPort, Pushes, type PushOptions } from "../src/core/human-port.ts";
import { aboutJob, cardJob, noticeEntry, withDetail } from "../src/core/notice.ts";
import type { AgentState } from "../src/ports/agent.ts";
import type { SomaEvent } from "../src/ports/human.ts";

const context = BACKGROUND_CONTEXT;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

const MIN = 60_000;
const TELEGRAM = "chat.telegram";
const TERMINAL = "chat.terminal";
const SUMMARY = { [TELEGRAM]: PRESETS.summary, [TERMINAL]: PRESETS.instant };
const choices = { card: "a", fingerprint: "fp", options: [{ id: "1", label: "Yes" }] };

const boom = () => {
	throw new Error("401 invalid x-api-key");
};

type Model = (prompt: string, signal?: AbortSignal) => AssistantMessage | Promise<AssistantMessage>;
const writes: Model = (prompt) =>
	fauxAssistantMessage(prompt.startsWith("[summary]") ? "摘要：三件事和一個問題。" : "好。");

const textOf = (content: unknown) =>
	typeof content === "string"
		? content
		: ((content as { type: string; text?: string }[] | undefined) ?? []).map((part) => part.text ?? "").join("");

/**
 * A HumanPort with Telegram as the default target, on a clock the test moves. `model` answers each root round's input
 * and each summary call's input, every one kept in `prompts`; the root's alone are in `rounds`, with the messages each
 * was sent in `contexts`, and the summary calls' system prompts in `systems`. `open` reopens it on the same store, as a
 * restart does.
 */
async function holdingPort(model: Model = writes) {
	const faux = fauxProvider();
	const prompts: string[] = [];
	const rounds: string[] = [];
	const contexts: { role: string; content: unknown }[][] = [];
	const systems: string[] = [];
	faux.setResponses(
		Array.from(
			{ length: 50 },
			() => (transcript: { messages: { role: string; content: unknown }[] }, options?: { signal?: AbortSignal }) => {
				const prompt = textOf(transcript.messages.findLast((message) => message.role === "user")?.content);
				prompts.push(prompt);
				rounds.push(prompt);
				contexts.push([...transcript.messages]);
				return model(prompt, options?.signal);
			},
		),
	);
	const summarizer: Summarizer = {
		async complete({ system, user }) {
			systems.push(system);
			prompts.push(user);
			return textOf((await model(user)).content);
		},
		model: { api: "faux", provider: "faux", id: "faux-1" },
	};
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	registry.install(dispatchExtension(new FakeAgentPort(), async (_repo, card) => `# ${card}`));
	const storage = new MemoryStorage();
	const harness = await Harness.open(storage, { models, registry }, context);
	cleanup.push(() => harness.close(context));
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	harness.resume();
	let clock = 100 * MIN;
	// The human typed on the terminal just now, so nothing is summarized before the clock moves.
	await root.commit(async (tx) => {
		(await tx.doc(Pushes, root.id)).presence[TERMINAL] = clock;
	}, context);
	const open = async (policies: Policies = SUMMARY, options: Partial<PushOptions> = {}) => {
		const human = await openHumanPort(harness, root, new FakeAgentPort(), context, {
			defaultTarget: TELEGRAM,
			policies,
			now: () => clock,
			checkMs: 10,
			storage,
			summarizer,
			...options,
		});
		cleanup.push(() => human.close());
		const seen: SomaEvent[] = [];
		human.subscribe((event) => seen.push(event));
		return { human, seen };
	};
	const notices = (seen: SomaEvent[]) =>
		seen.flatMap((event) => (event.type === "notice" && event.kind !== "forwarded" ? [event] : []));
	const held = () =>
		root.commit(async (tx) => JSON.parse(JSON.stringify((await tx.doc(Holds, root.id)).held)), context);
	const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
	const job = (status: AgentState) =>
		root.commit(async (tx) => {
			(await tx.doc(Dispatches, root.id)).jobs = [{ card: "a", agent: "a", sessionId: "s", status, decisions: [] }];
		}, context);
	const submissions = async () =>
		(await storage.scanSubmissions({ conversationId: root.id }, 500, undefined, context)).items;
	const entries = async () => (await root.entries({ order: "ascending" }, 500, undefined, context)).items;
	return {
		harness,
		submissions,
		entries,
		root,
		prompts,
		rounds,
		contexts,
		systems,
		job,
		open,
		notices,
		held,
		settle,
		advance: (ms: number) => {
			clock += ms;
		},
	};
}

describe("holding", () => {
	test("Telegram at summary holds every class while the terminal beside it pushes as before", async () => {
		const { root, open, notices, held } = await holdingPort();
		const { human, seen } = await open();
		await human.submit({ content: "嗨", entry: { kind: TERMINAL }, requestId: "terminal:1" });
		await root.waitForIdle(context);
		await root.submit(
			{
				type: "write",
				entry: noticeEntry("question", "action", "trust it?", choices, {
					id: "pane-1",
					told: { fingerprint: "fp", msg: "approve" },
				}),
			},
			context,
		);
		await human.notify("card b 完成", "report", "outcome");
		await human.notify("記下了", "report", "ambient");

		await vi.waitFor(() => expect(notices(seen)).toHaveLength(3));
		expect(notices(seen).map((notice) => notice.delivery)).toEqual([
			{ [TELEGRAM]: "log", [TERMINAL]: "ring" },
			{ [TELEGRAM]: "log", [TERMINAL]: "ring" },
			{ [TELEGRAM]: "log", [TERMINAL]: "ring" },
		]);
		await vi.waitFor(async () => expect(await held()).toHaveLength(3));
		expect(await held()).toEqual([
			{
				key: expect.stringMatching(/^notice:\d+$/),
				at: 100 * MIN,
				kind: "question",
				class: "action",
				content: "trust it?",
				choices,
				foreign: { id: "pane-1", told: { fingerprint: "fp", msg: "approve" } },
				to: [TELEGRAM],
			},
			{
				key: expect.any(String),
				at: 100 * MIN,
				kind: "report",
				class: "outcome",
				content: "card b 完成",
				to: [TELEGRAM],
			},
			{ key: expect.any(String), at: 100 * MIN, kind: "report", class: "ambient", content: "記下了", to: [TELEGRAM] },
		]);
	});

	test("a custom table holds only the classes it sets to hold; nothing is held with no interface at hold", async () => {
		const { open, notices, held, settle } = await holdingPort();
		const custom = { action: "ring", outcome: "hold", ambient: "log" } as const;
		const first = await open({ [TELEGRAM]: custom, [TERMINAL]: PRESETS.summary });
		await first.human.notify("which one?", "question", "action");
		await first.human.notify("card b 完成", "report", "outcome");
		await vi.waitFor(() => expect(notices(first.seen)).toHaveLength(2));
		await vi.waitFor(async () => expect(await held()).toHaveLength(2));
		expect((await held()).map((push: { content: string; to: string[] }) => [push.content, push.to])).toEqual([
			["which one?", [TERMINAL]],
			["card b 完成", [TELEGRAM, TERMINAL]],
		]);
		expect(notices(first.seen).map((notice) => notice.delivery)).toEqual([
			// The terminal, typed on last, is the target and holds it: nobody rings.
			{ [TELEGRAM]: "quiet", [TERMINAL]: "log" },
			{ [TELEGRAM]: "log", [TERMINAL]: "log" },
		]);
		await first.human.close();

		const second = await open({ [TELEGRAM]: PRESETS.ask, [TERMINAL]: PRESETS.instant });
		await second.human.notify("card c 完成", "report", "outcome");
		await vi.waitFor(() => expect(notices(second.seen)).toHaveLength(1));
		await settle();
		expect(await held()).toHaveLength(2);
	});

	test("a notice a crash left unheld is held at the next start, and nothing held is held twice", async () => {
		const { root, open, held, settle } = await holdingPort();
		const first = await open();
		await first.human.notify("before the crash", "report", "outcome");
		await vi.waitFor(async () => expect(await held()).toHaveLength(1));
		await first.human.close();
		// Committed while nothing handled it, as when soma dies between the notice's commit and its handling.
		await root.commit(async (tx) => {
			await tx.appendEntry(root.id, noticeEntry("report", "outcome", "in the crash"));
		}, context);

		for (const _restart of [1, 2]) {
			const again = await open();
			await settle();
			await again.human.close();
		}
		expect((await held()).map((push: { content: string }) => push.content)).toEqual([
			"before the crash",
			"in the crash",
		]);
	});

	test("a pushed round's failure a crash left unheld is held at the next start, once", async () => {
		const { root, open, held, settle } = await holdingPort(boom);
		const first = await open();
		await settle();
		await first.human.close();
		// A round the core started fails while nothing handles it.
		const round = await root.submit(
			{ type: "input", content: "wake", entry: { kind: "test" }, requestId: "foreign:a:1" },
			context,
		);
		expect((await round.wait(context)).status).toBe("unanswered");

		for (const _restart of [1, 2]) {
			const again = await open();
			await settle();
			await again.human.close();
		}
		expect(await held()).toEqual([
			{
				key: `failure:${round.id}`,
				at: 100 * MIN,
				kind: "report",
				class: "outcome",
				content: expect.stringMatching(/^foreign:a:1 那一輪失敗：模型出錯：401 invalid x-api-key/),
				to: [TELEGRAM],
			},
		]);
	});

	test("a doc that never held starts from now: nothing before the first start with hold is held", async () => {
		const { root, open, held, settle } = await holdingPort();
		await root.commit(async (tx) => {
			await tx.appendEntry(root.id, noticeEntry("report", "outcome", "long ago"));
		}, context);
		await open();
		await settle();
		expect(await held()).toEqual([]);
	});

	test("a start with nothing at hold forgets where holding was, so a later one holds nothing from between", async () => {
		const { root, open, held, settle } = await holdingPort();
		const first = await open();
		await settle();
		await first.human.close();
		const instant = await open({ [TELEGRAM]: PRESETS.instant });
		await instant.human.notify("shown at once", "report", "outcome");
		await settle();
		await instant.human.close();
		await root.commit(async (tx) => {
			await tx.appendEntry(root.id, noticeEntry("report", "outcome", "after the instant run"));
		}, context);

		await open();
		await settle();
		expect(await held()).toEqual([]);
	});

	test("a question Telegram holds never escalates, though the human typed on the terminal and left", async () => {
		const { root, open, notices, settle, advance } = await holdingPort();
		const { human, seen } = await open();
		await human.submit({ content: "嗨", entry: { kind: TERMINAL }, requestId: "terminal:1" });
		await root.waitForIdle(context);
		await human.notify("which one?", "question", "action");
		await vi.waitFor(() => expect(notices(seen)).toHaveLength(1));
		expect(await root.commit(async (tx) => (await tx.doc(Pushes, root.id)).pending.length, context)).toBe(0);
		advance(16 * MIN);
		await settle();
		expect(notices(seen).filter((notice) => notice.delivery?.[TELEGRAM] === "ring")).toEqual([]);
	});
});

const blocked: AgentState = { state: "blocked", kind: "permission", fingerprint: "fp", options: choices.options };

describe("summary", () => {
	/** Three results and one question, held for Telegram while the human was last on the terminal. */
	async function heldFour(port: Awaited<ReturnType<typeof holdingPort>>) {
		const { root, open, job, held } = port;
		await job(blocked);
		const opened = await open();
		await opened.human.notify("card b 完成", "report", "outcome");
		await root.submit({ type: "write", entry: noticeEntry("question", "action", "要讓 a 執行嗎？", choices) }, context);
		await opened.human.notify("card c 失敗", "report", "outcome");
		await opened.human.notify("記下了", "report", "ambient");
		await vi.waitFor(async () => expect(await held()).toHaveLength(4));
		return opened;
	}
	const summariesOf = (events: SomaEvent[]) =>
		events.flatMap((event) =>
			event.type === "notice" && event.kind === "report" && event.content.startsWith("摘要") ? [event] : [],
		);

	test("after the idle time with no input, one summary rings on Telegram alone, then the question with its buttons, silent", async () => {
		const port = await holdingPort();
		const { advance, notices, held, prompts, settle } = port;
		const { seen } = await heldFour(port);
		const before = notices(seen).length;

		advance(29 * MIN);
		await settle();
		expect(notices(seen)).toHaveLength(before);
		advance(MIN);
		await vi.waitFor(() => expect(notices(seen)).toHaveLength(before + 2));
		await settle();
		expect(notices(seen).slice(before)).toEqual([
			{
				type: "notice",
				kind: "report",
				class: "action",
				content: "摘要：三件事和一個問題。\n\n另有 1 項等你處理，接著逐項送出。",
				delivery: { [TELEGRAM]: "ring", [TERMINAL]: "log" },
			},
			{
				type: "notice",
				kind: "question",
				class: "action",
				content: "要讓 a 執行嗎？",
				choices,
				delivery: { [TELEGRAM]: "quiet", [TERMINAL]: "log" },
			},
		]);
		expect(await held()).toEqual([]);
		// The question comes after the summary with its buttons, so the summary's model is not given it.
		const prompt = prompts.find((each) => each.startsWith("[summary]")) ?? "";
		expect(prompt).not.toContain("要讓 a 執行嗎？");
		for (const content of ["card b 完成", "card c 失敗", "記下了"]) expect(prompt).toContain(content);
	});

	test("a question soma asked is left out of the summary, and not offered again nor counted if pressed meanwhile", async () => {
		const options = [
			{ id: "1", label: "好" },
			{ id: "2", label: "不用" },
		];
		let press = async () => {};
		const port = await holdingPort(async (prompt) => {
			// q2 is pressed while the summary's round runs.
			if (prompt.startsWith("[summary]")) await press();
			return writes(prompt);
		});
		const { root, advance, notices, held, prompts } = port;
		const said = (question: string) =>
			root.commit(async (tx) => {
				const doc = await tx.doc(Questions, root.id);
				doc.questions[question] = { options, said: "2" };
			}, context);
		press = () => said("q2");
		const { human, seen } = await port.open();
		await root.commit(async (tx) => {
			(await tx.doc(Questions, root.id)).questions = { q1: { options }, q2: { options }, q3: { options } };
		}, context);
		const asked = (question: string) => noticeEntry("question", "action", `問 ${question}`, { question, options });
		for (const question of ["q1", "q2", "q3"]) await root.submit({ type: "write", entry: asked(question) }, context);
		await human.notify("card b 完成", "report", "outcome");
		await vi.waitFor(async () => expect(await held()).toHaveLength(4));
		await said("q1");
		const before = notices(seen).length;

		advance(30 * MIN);
		await vi.waitFor(() => expect(notices(seen)).toHaveLength(before + 2));
		const summary = prompts.find((each) => each.startsWith("[summary]")) ?? "";
		expect([summary.includes("問 q1"), summary.includes("問 q2"), summary.includes("問 q3")]).toEqual([
			false,
			false,
			false,
		]);
		expect(summary).toContain("card b 完成");
		expect(notices(seen)[before]?.content).toBe("摘要：三件事和一個問題。\n\n另有 1 項等你處理，接著逐項送出。");
		expect(notices(seen)[before + 1]).toEqual({
			type: "notice",
			kind: "question",
			class: "action",
			content: "問 q3",
			choices: { question: "q3", options },
			delivery: { [TELEGRAM]: "quiet", [TERMINAL]: "log" },
		});
		expect(await held()).toEqual([]);
	});

	test("after a long time away, pushes held minutes apart wait for the oldest and go into one summary", async () => {
		const port = await holdingPort();
		const { advance, held, prompts, settle } = port;
		const { human, seen } = await port.open();
		advance(60 * MIN);
		await settle();
		await human.notify("card f 失敗", "report", "outcome");
		await vi.waitFor(async () => expect(await held()).toHaveLength(1));
		advance(10 * MIN);
		await settle();
		expect(summariesOf(seen)).toHaveLength(0);
		await human.notify("card g 失敗", "report", "outcome");
		await vi.waitFor(async () => expect(await held()).toHaveLength(2));
		advance(19 * MIN);
		await settle();
		expect(summariesOf(seen)).toHaveLength(0);
		advance(MIN);
		await vi.waitFor(() => expect(summariesOf(seen)).toHaveLength(1));
		const prompt = prompts.find((each) => each.startsWith("[summary]")) ?? "";
		for (const content of ["card f 失敗", "card g 失敗"]) expect(prompt).toContain(content);
	});

	test("input on any interface restarts the wait; a button press does not count", async () => {
		const port = await holdingPort();
		const { root, advance, notices, settle } = port;
		const { human, seen } = await heldFour(port);
		const before = notices(seen).length;

		advance(20 * MIN);
		await human.submit({ content: "等等", entry: { kind: TELEGRAM }, requestId: "telegram:1" });
		await root.waitForIdle(context);
		advance(20 * MIN);
		await human.respond("a", { option: "1", fingerprint: "fp" });
		advance(9 * MIN);
		await settle();
		expect(notices(seen)).toHaveLength(before);
		advance(MIN);
		await vi.waitFor(() => expect(summariesOf(seen)).toHaveLength(1));
	});

	test("a summary rings once per idle stretch: the next one in the same stretch is silent, and rings after input", async () => {
		const port = await holdingPort();
		const { root, advance, held, settle } = port;
		const { human, seen } = await heldFour(port);
		advance(30 * MIN);
		await vi.waitFor(() => expect(summariesOf(seen)).toHaveLength(1));

		await human.notify("card d 完成", "report", "outcome");
		await vi.waitFor(async () => expect(await held()).toHaveLength(1));
		advance(30 * MIN);
		await vi.waitFor(() => expect(summariesOf(seen)).toHaveLength(2));
		advance(MIN);
		await human.submit({ content: "回來了", entry: { kind: TERMINAL }, requestId: "terminal:9" });
		await root.waitForIdle(context);
		await human.notify("card e 完成", "report", "outcome");
		await vi.waitFor(async () => expect(await held()).toHaveLength(1));
		advance(29 * MIN);
		await settle();
		expect(summariesOf(seen)).toHaveLength(2);
		advance(MIN);
		await vi.waitFor(() => expect(summariesOf(seen)).toHaveLength(3));
		expect(summariesOf(seen).map((summary) => summary.delivery?.[TELEGRAM])).toEqual(["ring", "quiet", "ring"]);
	});

	test("a held question whose prompt is gone is dropped from the summary; every held report is kept", async () => {
		const port = await holdingPort();
		const { root, advance, job, notices, held, prompts, settle } = port;
		const { seen } = await heldFour(port);
		await root.submit(
			{
				type: "write",
				entry: noticeEntry("question", "action", "foreign prompt", undefined, {
					id: "pane-1",
					told: { fingerprint: "fp9", msg: "approve" },
				}),
			},
			context,
		);
		await vi.waitFor(async () => expect(await held()).toHaveLength(5));
		await job({ state: "working" });
		const before = notices(seen).length;

		advance(30 * MIN);
		await vi.waitFor(() => expect(summariesOf(seen)).toHaveLength(1));
		await settle();
		expect(
			notices(seen)
				.slice(before)
				.map((notice) => notice.kind),
		).toEqual(["report"]);
		const prompt = prompts.find((each) => each.startsWith("[summary]")) ?? "";
		expect(prompt).not.toContain("要讓 a 執行嗎？");
		expect(prompt).not.toContain("foreign prompt");
		for (const content of ["card b 完成", "card c 失敗", "記下了"]) expect(prompt).toContain(content);
		expect(await held()).toEqual([]);
	});

	test("nothing is summarized when every held push is a question whose prompt is gone", async () => {
		const { root, open, advance, job, held, notices, prompts, settle } = await holdingPort();
		await job(blocked);
		const { seen } = await open();
		await root.submit({ type: "write", entry: noticeEntry("question", "action", "要讓 a 執行嗎？", choices) }, context);
		await vi.waitFor(async () => expect(await held()).toHaveLength(1));
		await job({ state: "idle" });
		advance(30 * MIN);
		await vi.waitFor(async () => expect(await held()).toEqual([]));
		await settle();
		expect(notices(seen)).toHaveLength(1);
		expect(prompts.filter((each) => each.startsWith("[summary]"))).toEqual([]);
		expect(await root.commit(async (tx) => (await tx.doc(Holds, root.id)).tried, context)).toBeUndefined();
	});

	test("a question held alone is not summarized: the summary is the line counting it, without its card line, which it carries itself", async () => {
		const { root, open, advance, job, held, notices, prompts, settle } = await holdingPort();
		await job(blocked);
		const { seen } = await open();
		const asked = "要讓 a 執行嗎？\n卡片：soma-a-card";
		await root.submit({ type: "write", entry: noticeEntry("question", "action", asked, choices) }, context);
		await vi.waitFor(async () => expect(await held()).toHaveLength(1));
		const before = notices(seen).length;

		advance(30 * MIN);
		await vi.waitFor(() => expect(notices(seen)).toHaveLength(before + 2));
		await settle();
		expect(notices(seen).slice(before)).toEqual([
			{
				type: "notice",
				kind: "report",
				class: "action",
				content: "另有 1 項等你處理，接著逐項送出。",
				// What it counts, for a client to speak: the question sent again after it.
				again: [asked],
				delivery: { [TELEGRAM]: "ring", [TERMINAL]: "log" },
			},
			{
				type: "notice",
				kind: "question",
				class: "action",
				content: asked,
				choices,
				delivery: { [TELEGRAM]: "quiet", [TERMINAL]: "log" },
			},
		]);
		expect(prompts.filter((each) => each.startsWith("[summary]"))).toEqual([]);
		expect(await held()).toEqual([]);
	});

	test("a question sent again after the summary keeps its job and its detail, which a client keeps as the job's newest notice", async () => {
		const { root, open, advance, job, held, notices, settle } = await holdingPort();
		await job(blocked);
		const { seen } = await open();
		const asked = "要讓 a 執行嗎？";
		const detail = `${asked}\n\n畫面全文：\napprove Bash: touch probe.txt`;
		await root.submit(
			{
				type: "write",
				entry: aboutJob(withDetail(noticeEntry("question", "action", asked, choices), detail), cardJob("a")),
			},
			context,
		);
		await vi.waitFor(async () => expect(await held()).toHaveLength(1));
		const before = notices(seen).length;

		advance(30 * MIN);
		await vi.waitFor(() => expect(notices(seen)).toHaveLength(before + 2));
		await settle();
		expect(notices(seen).at(-1)).toEqual({
			type: "notice",
			kind: "question",
			class: "action",
			content: asked,
			choices,
			job: cardJob("a"),
			detail,
			delivery: { [TELEGRAM]: "quiet", [TERMINAL]: "log" },
		});
	});

	test("a pinned summary with nothing to tell nor send again sends no notice, and still ends its attempt", async () => {
		const { root, open, advance, job, held, notices, settle } = await holdingPort();
		await job(blocked);
		const first = await open();
		await root.submit({ type: "write", entry: noticeEntry("question", "action", "要讓 a 執行嗎？", choices) }, context);
		await vi.waitFor(async () => expect(await held()).toHaveLength(1));
		await first.human.close();
		// Pinned with the question kept from the model, whose prompt then goes before the summary is sent.
		await root.commit(async (tx) => {
			const doc = await tx.doc(Holds, root.id);
			const keys = doc.held.map((push) => push.key);
			doc.begun = 1;
			doc.round = { requestId: "summary:1", keys, kept: keys };
		}, context);
		await job({ state: "idle" });
		advance(30 * MIN);

		const { seen } = await open();
		await vi.waitFor(async () => expect(await held()).toEqual([]));
		await settle();
		expect(notices(seen)).toEqual([]);
		const doc = await root.commit(async (tx) => JSON.parse(JSON.stringify(await tx.doc(Holds, root.id))), context);
		expect(doc.round).toBeUndefined();
		expect(doc.tried).toBe(130 * MIN);
		expect(doc.rang).toBeUndefined();
		expect(doc.said).toBeUndefined();
	});

	test("a summary pinned before what is sent again was kept from its model keeps it from the model when called again", async () => {
		const port = await holdingPort();
		const { root, open, advance, prompts } = port;
		const first = await heldFour(port);
		await first.human.close();
		// As a release before 2026-12-20 pinned it: no `kept`.
		await root.commit(async (tx) => {
			const doc = await tx.doc(Holds, root.id);
			doc.begun = 1;
			doc.round = { requestId: "summary:1", keys: doc.held.map((push) => push.key) };
		}, context);
		advance(30 * MIN);

		const { seen } = await open();
		await vi.waitFor(() => expect(summariesOf(seen)).toHaveLength(1));
		expect(summariesOf(seen)[0]?.content).toBe("摘要：三件事和一個問題。\n\n另有 1 項等你處理，接著逐項送出。");
		const prompt = prompts.find((each) => each.startsWith("[summary]")) ?? "";
		expect(prompt).not.toContain("要讓 a 執行嗎？");
		expect(prompt).toContain("card b 完成");
	});

	test("a question whose prompt is gone is not the oldest held push: a report held after it waits its own idle time and is summarized alone", async () => {
		const { root, open, advance, job, held, notices, prompts, settle } = await holdingPort();
		await job(blocked);
		const { human, seen } = await open();
		await root.submit({ type: "write", entry: noticeEntry("question", "action", "要讓 a 執行嗎？", choices) }, context);
		await vi.waitFor(async () => expect(await held()).toHaveLength(1));
		await job({ state: "idle" });
		// A later attempt keeps any check from dropping the question before the report is held, the human idle all along.
		await root.commit(async (tx) => {
			(await tx.doc(Holds, root.id)).tried = 105 * MIN;
		}, context);
		advance(34 * MIN);
		await human.notify("card b 完成", "report", "outcome");
		await vi.waitFor(async () => expect(await held()).toHaveLength(2));
		const before = notices(seen).length;

		advance(MIN);
		await vi.waitFor(async () =>
			expect((await held()).map((push: { content: string }) => push.content)).toEqual(["card b 完成"]),
		);
		advance(28 * MIN);
		await settle();
		expect(summariesOf(seen)).toEqual([]);
		expect(prompts.filter((each) => each.startsWith("[summary]"))).toEqual([]);
		expect(await root.commit(async (tx) => (await tx.doc(Holds, root.id)).tried, context)).toBe(105 * MIN);

		advance(MIN);
		await vi.waitFor(() => expect(summariesOf(seen)).toHaveLength(1));
		await settle();
		expect(
			notices(seen)
				.slice(before)
				.map((notice) => notice.kind),
		).toEqual(["report"]);
		const prompt = prompts.find((each) => each.startsWith("[summary]")) ?? "";
		expect(prompt).toContain("card b 完成");
		expect(prompt).not.toContain("要讓 a 執行嗎？");
		expect(await held()).toEqual([]);
	});

	test("a failed round keeps what it covers held, pushes nothing, and is tried again after the idle time", async () => {
		let fail = true;
		const port = await holdingPort((prompt) => {
			if (prompt.startsWith("[summary]") && fail) throw new Error("401 invalid x-api-key");
			return writes(prompt);
		});
		const { root, advance, held, notices, prompts, settle } = port;
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		cleanup.push(async () => errors.mockRestore());
		const { seen } = await heldFour(port);
		const before = notices(seen).length;

		advance(30 * MIN);
		await vi.waitFor(() =>
			expect(errors).toHaveBeenCalledWith(expect.stringMatching(/^\[soma\] summary summary:1 failed/)),
		);
		expect(await held()).toHaveLength(4);
		expect(await root.commit(async (tx) => (await tx.doc(Holds, root.id)).round, context)).toBeUndefined();
		expect(notices(seen)).toHaveLength(before);
		expect(seen.filter((event) => event.type === "failure" && event.class !== undefined)).toEqual([]);

		fail = false;
		advance(29 * MIN);
		await settle();
		expect(prompts.filter((each) => each.startsWith("[summary]"))).toHaveLength(1);
		expect(summariesOf(seen)).toEqual([]);
		advance(MIN);
		await vi.waitFor(() => expect(summariesOf(seen)).toHaveLength(1));
		expect(await held()).toEqual([]);
		expect(prompts.filter((each) => each.startsWith("[summary]"))).toHaveLength(2);
	});

	test("what is held when the round begins is covered; what comes in while it runs waits for the next", async () => {
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const port = await holdingPort(async (prompt) => {
			if (prompt.startsWith("[summary]")) await gate;
			return writes(prompt);
		});
		const { root, advance, held, prompts, settle } = port;
		const { human, seen } = await heldFour(port);
		advance(30 * MIN);
		await vi.waitFor(async () =>
			expect(await root.commit(async (tx) => (await tx.doc(Holds, root.id)).round, context)).toBeDefined(),
		);
		await human.notify("card f 完成", "report", "outcome");
		await vi.waitFor(async () => expect(await held()).toHaveLength(5));
		release();
		await vi.waitFor(() => expect(summariesOf(seen)).toHaveLength(1));
		// A push held right after a summary waits the idle time again; then it rings no more in this idle stretch.
		advance(29 * MIN);
		await settle();
		expect(summariesOf(seen)).toHaveLength(1);
		expect((await held()).map((push: { content: string }) => push.content)).toEqual(["card f 完成"]);
		advance(MIN);
		await vi.waitFor(() => expect(summariesOf(seen)).toHaveLength(2));
		const [first, next] = prompts.filter((each) => each.startsWith("[summary]"));
		expect(first).toContain("card b 完成");
		expect(first).not.toContain("card f 完成");
		expect(next).toContain("card f 完成");
		expect(next).not.toContain("card b 完成");
		expect(summariesOf(seen).map((summary) => summary.delivery?.[TELEGRAM])).toEqual(["ring", "quiet"]);
	});

	test("a core restarted while pushes are held, twice, sends the summary once", async () => {
		const port = await holdingPort();
		const { open, advance, held, settle } = port;
		const first = await heldFour(port);
		await first.human.close();
		advance(30 * MIN);

		const second = await open();
		await vi.waitFor(() => expect(summariesOf(second.seen)).toHaveLength(1));
		await settle();
		await second.human.close();
		const third = await open();
		await settle();
		expect(summariesOf(third.seen)).toEqual([]);
		expect(await held()).toEqual([]);
	});

	test("the last attempt's time survives a restart: a push held after it still waits the idle time", async () => {
		const port = await holdingPort();
		const { open, advance, held, settle } = port;
		const first = await heldFour(port);
		advance(30 * MIN);
		await vi.waitFor(() => expect(summariesOf(first.seen)).toHaveLength(1));
		await first.human.notify("card h 完成", "report", "outcome");
		await vi.waitFor(async () => expect(await held()).toHaveLength(1));
		await first.human.close();

		const second = await open();
		advance(29 * MIN);
		await settle();
		expect(summariesOf(second.seen)).toEqual([]);
		advance(MIN);
		await vi.waitFor(() => expect(summariesOf(second.seen)).toHaveLength(1));
		expect(summariesOf(second.seen)[0]?.delivery?.[TELEGRAM]).toBe("quiet");
	});

	test("a summary whose call a restart cut short is called again by the next start and sent once", async () => {
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const port = await holdingPort(async (prompt) => {
			if (prompt.startsWith("[summary]")) await gate;
			return writes(prompt);
		});
		const { root, open, advance, settle, prompts, held } = port;
		const first = await heldFour(port);
		advance(30 * MIN);
		await vi.waitFor(async () =>
			expect(await root.commit(async (tx) => (await tx.doc(Holds, root.id)).round, context)).toBeDefined(),
		);
		await first.human.close();
		const second = await open();
		release();

		await vi.waitFor(() => expect(summariesOf(second.seen)).toHaveLength(1));
		await settle();
		expect(summariesOf(second.seen)).toHaveLength(1);
		// The same pushes, pinned before the first call, are the input of the second.
		const [cut, again] = prompts.filter((each) => each.startsWith("[summary]"));
		expect(again).toBe(cut);
		expect(await held()).toEqual([]);
		expect(await root.commit(async (tx) => (await tx.doc(Holds, root.id)).begun, context)).toBe(1);
	});

	test("what is still held when the config stops holding is summarized all the same, and nothing new is held", async () => {
		const port = await holdingPort();
		const { open, advance, held } = port;
		const first = await heldFour(port);
		await first.human.close();
		const instant = { [TELEGRAM]: PRESETS.instant, [TERMINAL]: PRESETS.instant };
		const { human, seen } = await open(instant);
		await human.notify("card g 完成", "report", "outcome");
		advance(30 * MIN);

		await vi.waitFor(() => expect(summariesOf(seen)).toHaveLength(1));
		expect(summariesOf(seen)[0]?.delivery).toEqual({ [TELEGRAM]: "ring", [TERMINAL]: "log" });
		expect(await held()).toEqual([]);
	});

	test("with no interface at hold, nothing is held and no summary runs", async () => {
		const { open, advance, notices, held, prompts, settle } = await holdingPort();
		const { human, seen } = await open({ [TELEGRAM]: PRESETS.instant, [TERMINAL]: PRESETS.instant });
		await human.notify("card b 完成", "report", "outcome");
		advance(60 * MIN);
		await settle();
		expect(notices(seen)).toHaveLength(1);
		expect(await held()).toEqual([]);
		expect(prompts).toEqual([]);
	});
});

describe("a summary by a call of its own", () => {
	const summariesOf = (events: SomaEvent[]) =>
		events.flatMap((event) =>
			event.type === "notice" && event.kind === "report" && event.content.startsWith("摘要") ? [event] : [],
		);
	const said = (entries: readonly EntryRecord[]) => entries.filter((entry) => entry.kind === SUMMARY_SAID);
	const assistantTexts = (messages: readonly { role: string; content: unknown }[]) =>
		messages.filter((message) => message.role === "assistant").map((message) => textOf(message.content));

	test("is written by one call outside the root: no input is admitted and the root's model is not asked", async () => {
		const port = await holdingPort();
		const { open, advance, held, prompts, rounds, systems, submissions } = port;
		const { human, seen } = await open();
		await human.notify("card b 完成", "report", "outcome");
		await vi.waitFor(async () => expect(await held()).toHaveLength(1));
		const before = (await submissions()).length;

		advance(30 * MIN);
		await vi.waitFor(() => expect(summariesOf(seen)).toHaveLength(1));
		expect(prompts.filter((each) => each.startsWith("[summary]"))).toHaveLength(1);
		expect(rounds).toEqual([]);
		expect(systems).toEqual([SUMMARY_SYSTEM]);
		const after = await submissions();
		expect(after.filter((record) => record.type === "input")).toEqual([]);
		// The one write that tells the root model what the summary said.
		expect(after.slice(before).map((record) => [record.type, record.status])).toEqual([["write", "done"]]);
	});

	test("reads each push's full material: a notice's detail in place of its clipped content", async () => {
		const port = await holdingPort();
		const { root, open, advance, held, prompts } = port;
		const { seen } = await open();
		const reply = `結果：完成\n${"第一段很長的說明。\n".repeat(80)}最後一行在 600 字之後。`;
		await root.submit(
			{ type: "write", entry: withDetail(noticeEntry("report", "outcome", `${reply.slice(0, 600)}…`), reply) },
			context,
		);
		await vi.waitFor(async () => expect(await held()).toHaveLength(1));
		expect((await held())[0].detail).toBe(reply);

		advance(30 * MIN);
		await vi.waitFor(() => expect(summariesOf(seen)).toHaveLength(1));
		const prompt = prompts.find((each) => each.startsWith("[summary]")) ?? "";
		expect(prompt).toContain("最後一行在 600 字之後。");
		expect(prompt).not.toContain("…");
	});

	test("a call past its bound fails: everything stays held, nothing is pushed, and the attempt is recorded", async () => {
		const port = await holdingPort((prompt) =>
			prompt.startsWith("[summary]") ? new Promise<AssistantMessage>(() => {}) : writes(prompt),
		);
		const { root, open, advance, held, notices } = port;
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		cleanup.push(async () => errors.mockRestore());
		const { human, seen } = await open(SUMMARY, { summaryMs: 50 });
		await human.notify("card b 完成", "report", "outcome");
		await vi.waitFor(async () => expect(await held()).toHaveLength(1));
		const before = notices(seen).length;

		advance(30 * MIN);
		await vi.waitFor(() =>
			expect(errors).toHaveBeenCalledWith(
				"[soma] summary summary:1 failed (timed out after 50 ms); what it covers stays held",
			),
		);
		const doc = await root.commit(async (tx) => JSON.parse(JSON.stringify(await tx.doc(Holds, root.id))), context);
		expect(doc.round).toBeUndefined();
		expect(doc.tried).toBe(130 * MIN);
		expect(doc.held).toHaveLength(1);
		expect(notices(seen)).toHaveLength(before);
	});

	test("the root model sees what the summary said, as its own message, in its next round", async () => {
		const port = await holdingPort();
		const { root, open, advance, held, contexts, entries } = port;
		const { human, seen } = await open();
		await human.notify("card b 完成", "report", "outcome");
		await vi.waitFor(async () => expect(await held()).toHaveLength(1));
		advance(30 * MIN);
		await vi.waitFor(() => expect(summariesOf(seen)).toHaveLength(1));
		await vi.waitFor(async () => expect(said(await entries())).toHaveLength(1));

		await human.submit({ content: "剛剛摘要說了什麼？", entry: { kind: TERMINAL }, requestId: "terminal:1" });
		await root.waitForIdle(context);
		expect(assistantTexts(contexts.at(-1) ?? [])).toEqual([
			"[summary] 你不在時我送出的摘要：\n摘要：三件事和一個問題。",
		]);
		expect(said(await entries())[0]?.model?.[0]).toMatchObject({
			role: "assistant",
			provider: "faux",
			model: "faux-1",
			usage: { input: 0, output: 0, totalTokens: 0 },
		});
	});

	test("a summary sent while a root round runs reaches the root's context after that round, across a restart", async () => {
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const port = await holdingPort(async (prompt) => {
			if (prompt === "慢慢來") await gate;
			return writes(prompt);
		});
		const { root, open, advance, held, contexts, entries, settle } = port;
		const first = await open();
		await first.human.notify("card b 完成", "report", "outcome");
		await vi.waitFor(async () => expect(await held()).toHaveLength(1));
		// A round no interface started, so the human's presence does not move and the summary is due all the same.
		await root.submit({ type: "input", content: "慢慢來", entry: { kind: "test" }, requestId: "test:1" }, context);
		advance(30 * MIN);
		await vi.waitFor(() => expect(summariesOf(first.seen)).toHaveLength(1));
		await settle();
		expect(said(await entries())).toEqual([]);
		const pending = await root.commit(
			async (tx) => JSON.parse(JSON.stringify((await tx.doc(Holds, root.id)).said)),
			context,
		);
		expect(pending).toEqual([{ requestId: "summary:1", text: "摘要：三件事和一個問題。" }]);
		await first.human.close();

		// No check runs on this port's clock: only the end of the round tells the root model.
		const second = await open(SUMMARY, { checkMs: 60 * MIN });
		release();
		await root.waitForIdle(context);
		await vi.waitFor(async () => expect(said(await entries())).toHaveLength(1));
		const all = await entries();
		const answer = all.findLast(
			(entry) => entry.id < (said(all)[0]?.id ?? 0) && entry.model?.some((m) => m.role === "assistant"),
		);
		expect(assistantTexts(answer?.model ?? [])).toEqual(["好。"]);
		expect(await root.commit(async (tx) => (await tx.doc(Holds, root.id)).said, context)).toBeUndefined();

		await second.human.submit({ content: "第二件是什麼？", entry: { kind: TERMINAL }, requestId: "terminal:2" });
		await root.waitForIdle(context);
		expect(assistantTexts(contexts.at(-1) ?? []).at(-1)).toBe(
			"[summary] 你不在時我送出的摘要：\n摘要：三件事和一個問題。",
		);
	});

	test("a summary round a release before left queued is withdrawn, and what it covered is summarized by the call", async () => {
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const port = await holdingPort(async (prompt) => {
			if (prompt === "慢慢來") await gate;
			return writes(prompt);
		});
		const { root, open, advance, held, rounds, submissions, settle } = port;
		const first = await open();
		await first.human.notify("card b 完成", "report", "outcome");
		await vi.waitFor(async () => expect(await held()).toHaveLength(1));
		await first.human.close();
		// What a release before left: the pushes pinned with the root input it admitted behind a running round.
		await root.submit({ type: "input", content: "慢慢來", entry: { kind: "test" }, requestId: "test:1" }, context);
		await root.commit(async (tx) => {
			const doc = await tx.doc(Holds, root.id);
			const submission = await root.admit(tx, {
				type: "input",
				content: "[summary] 舊版的摘要輪",
				entry: { kind: "soma.summary", data: { keys: [] } },
				requestId: "summary:1",
				whenBusy: "followUp",
			});
			doc.begun = 1;
			doc.round = { requestId: "summary:1", submission, keys: doc.held.map((push) => push.key) };
		}, context);
		advance(30 * MIN);

		const { seen } = await open();
		release();
		await vi.waitFor(() => expect(summariesOf(seen)).toHaveLength(1));
		await root.waitForIdle(context);
		await settle();
		expect(rounds).toEqual(["慢慢來"]);
		const legacy = (await submissions()).find((record) => record.requestId === "summary:1");
		expect(legacy).toMatchObject({ type: "input", status: "unanswered" });
		expect(await held()).toEqual([]);
	});

	test("a summary round a release before left running is stopped, and what it covered is summarized by the call", async () => {
		// The round's model answers only once aborted, as a request is cut off.
		const port = await holdingPort((prompt, signal) =>
			prompt.startsWith("[summary] 舊版")
				? new Promise<AssistantMessage>((_, reject) =>
						signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
					)
				: writes(prompt),
		);
		const { root, open, advance, held, rounds, submissions, settle } = port;
		const first = await open();
		await first.human.notify("card b 完成", "report", "outcome");
		await vi.waitFor(async () => expect(await held()).toHaveLength(1));
		await first.human.close();
		await root.commit(async (tx) => {
			const doc = await tx.doc(Holds, root.id);
			const submission = await root.admit(tx, {
				type: "input",
				content: "[summary] 舊版的摘要輪",
				entry: { kind: "soma.summary", data: { keys: [] } },
				requestId: "summary:1",
				whenBusy: "followUp",
			});
			doc.begun = 1;
			doc.round = { requestId: "summary:1", submission, keys: doc.held.map((push) => push.key) };
		}, context);
		await vi.waitFor(() => expect(rounds).toEqual(["[summary] 舊版的摘要輪"]));
		advance(30 * MIN);

		const { seen } = await open();
		await vi.waitFor(() => expect(summariesOf(seen)).toHaveLength(1));
		await root.waitForIdle(context);
		await settle();
		const legacy = (await submissions()).find((record) => record.requestId === "summary:1");
		expect(legacy).toMatchObject({ type: "input", status: "unanswered", reason: "aborted" });
		expect(await harnessIdle(root)).toBe(true);
		expect(await held()).toEqual([]);
		expect(summariesOf(seen)).toHaveLength(1);
	});
});

const harnessIdle = async (root: Awaited<ReturnType<typeof holdingPort>>["root"]) =>
	root.commit(async (tx) => (await tx.doc(LiveDoc, root.id)).run === undefined, context);
