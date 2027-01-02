import { homedir } from "node:os";
import { resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { serveDrop } from "./adapters/defer-drop/index.ts";
import { serveDefer } from "./adapters/defer-socket/index.ts";
import { jobsFile } from "./adapters/jobs/jobs-file.ts";
import { macNotifier } from "./adapters/macos-notification/index.ts";
import { createCard, readCard } from "./adapters/obsidian/card.ts";
import { repoUnder } from "./adapters/repos/folder.ts";
import { repoRootOf } from "./adapters/repos/root.ts";
import { errorForLog } from "./adapters/telegram/error-line.ts";
import {
	recordsClient,
	runTelegram,
	ABILITIES as TELEGRAM_ABILITIES,
	ENTRY_KIND as TELEGRAM_KIND,
} from "./adapters/telegram/index.ts";
import { SPEECH_TOKENS, speechWriter } from "./adapters/telegram/voice.ts";
import {
	runTerminal,
	ABILITIES as TERMINAL_ABILITIES,
	ENTRY_KIND as TERMINAL_KIND,
} from "./adapters/terminal/index.ts";
import { SERVE_HOST, startWeb, ABILITIES as WEB_ABILITIES, ENTRY_KIND as WEB_KIND } from "./adapters/web/index.ts";
import { liveSession } from "./agent-cli/process-session.ts";
import { dispatchOver, openAgentPort } from "./agent-side.ts";
import { checkinWiring } from "./checkin.ts";
import { anthropicAuthContext, type Config, ConfigError, configPath, loadConfig } from "./config.ts";
import { agentTools, openAgent } from "./core/agents.ts";
import { directModel } from "./core/direct-model.ts";
import { MAIN_AGENT, type MayAsk } from "./core/domain/agents.ts";
import { askAgents, READING_TOOLS } from "./core/extensions/agents/index.ts";
import { askExtension } from "./core/extensions/ask/index.ts";
import { clock } from "./core/extensions/clock/index.ts";
import { deferExtension } from "./core/extensions/defer/index.ts";
import { eventBridge, handoverBridge, reconcileDispatches } from "./core/extensions/dispatch/bridge.ts";
import { foreignBridge } from "./core/extensions/dispatch/foreign.ts";
import { hostDispatcher } from "./core/extensions/dispatch/host.ts";
import { promptItems } from "./core/extensions/dispatch/item.ts";
import { modelJudge, modelTurnJudge } from "./core/extensions/dispatch/judge.ts";
import { reclaimer, releaser } from "./core/extensions/dispatch/reclaim.ts";
import { jobsView, keepJobsFile } from "./core/extensions/dispatch/sidecar.ts";
import { inspectExtension } from "./core/extensions/inspect/index.ts";
import { interfaces } from "./core/extensions/interfaces/index.ts";
import { language } from "./core/extensions/language/index.ts";
import {
	connectStdio,
	loadMcpConfig,
	mcpExtension,
	mcpTools,
	runsWithoutApproval,
	ungated,
	withoutSentence,
} from "./core/extensions/mcp/index.ts";
import { memory, memoryOf } from "./core/extensions/memory/index.ts";
import { REFLECTION_PERIOD_MS, reflection } from "./core/extensions/reflection/index.ts";
import { schedule } from "./core/extensions/schedule/index.ts";
import { recurring } from "./core/extensions/schedule/recurring.ts";
import { sleeper } from "./core/extensions/sleeper/index.ts";
import { stopGuard } from "./core/extensions/stop/index.ts";
import { tools } from "./core/extensions/tools/index.ts";
import { web } from "./core/extensions/web/index.ts";
import {
	acquireDbLock,
	anthropicModels,
	DbLockedError,
	followConfigModel,
	openHarness,
	openStorage,
	rootCompaction,
} from "./core/harness.ts";
import { SUMMARY_TOKENS } from "./core/hold.ts";
import { openHumanPort } from "./core/human-port.ts";
import { openBoardMessage, openItemMessages, openJobTopics, openOutbox } from "./core/outbox.ts";
import { pictureFitter } from "./core/pictures.ts";
import { startCore } from "./core/startup.ts";
import { triggerer } from "./core/trigger.ts";
import { dreamWiring } from "./dream.ts";
import { installErrorPrinting } from "./error-printing.ts";
import { installTimestamps, runningFrom, startedLine } from "./log-lines.ts";
import { skillsExtensions } from "./skills.ts";
import { vaultExtensions } from "./vault.ts";

// First, so no error soma prints can throw: a throw in a catch handler would end the process.
installErrorPrinting();
installTimestamps();
console.error(startedLine(runningFrom()));
let config: Config;
try {
	config = loadConfig(configPath(process.env, homedir()), process.env, homedir());
} catch (error) {
	if (!(error instanceof ConfigError)) throw error;
	console.error(`[soma] ${error.message}`);
	process.exit(1);
}
let releaseDbLock: () => Promise<void>;
try {
	releaseDbLock = await acquireDbLock(config.db);
} catch (error) {
	if (!(error instanceof DbLockedError)) throw error;
	console.error(`[soma] ${error.message}`);
	process.exit(1);
}
const context = BACKGROUND_CONTEXT;
const models = anthropicModels(anthropicAuthContext(config.anthropicApiKey));
const side = openAgentPort(config);
const { agents, dormant } = side;
// The judgement of a decision item's prompt, a foreign agent's or a job's, is a direct request to the root's model,
// outside every conversation.
const rootModel = models.getModel("anthropic", config.model);
const judge = modelJudge(models, rootModel, config.model);
// A job a deferral's rerun makes due again is reclaimed after the reconcile, which may otherwise skip it while the
// rerun still has it `sending`, or take that reclaim's `stopping` for one a crash cut short and stop the agent twice.
let reconciled: () => void = () => {};
const ready = new Promise<void>((resolve) => {
	reconciled = resolve;
});
// Registered whatever the config says, so an item a soma left pending is told after a change of it; the bridges are
// given it only when the human answers prompts. An item the tasks resume looks at its job only after the reconcile.
const items = promptItems(agents, judge, { ready });
const prompted = config.answerPrompts === "human" ? items : undefined;
// Looked at before a handed-off session is resumed over ACP, and before one soma gave back is opened again in rex.
const live = liveSession();
const defers = deferExtension(agents, {
	reclaim: (agent) => ready.then(() => reclaimer(root, agents, context)(agent)),
	release: (agent) => ready.then(() => releaser(root, agents, context)(agent)),
	repoRoot: repoRootOf,
	liveSession: live,
});
const reflections = reflection({
	repo: config.repo,
	createCard,
	readCard,
	agents,
});
const mcpServers = loadMcpConfig(config.mcpConfig);
// One server that fails to start (say, an expired token) leaves soma running without its tools.
const mcpClients = (
	await Promise.all(
		Object.entries(mcpServers).map(([name, server]) =>
			connectStdio(server).then(
				(client) => [{ name, client }],
				(error: unknown) => {
					console.error(`[soma] MCP server ${name}:`, error);
					return [];
				},
			),
		),
	)
).flat();
const storage = await openStorage(config.db);
const dreams = dreamWiring(config, storage);
// The entry kinds of the interfaces serving the human now: a round no interface started is told what each can show.
// Telegram is on from the start when configured, so a round the resumed tasks or the reconcile start before it polls
// is told of it. With nothing on, the section still shows its fixed line, so it never goes away and comes back,
// which pi-durable 1.5.0's prompt planner answered by re-adding every section (1.9.0 appends it alone).
const on = new Set<string>(config.telegram ? [TELEGRAM_KIND] : []);
// What each interface can show, by the entry kind of its inputs; a round one of them started is that interface's.
const texts = { [TELEGRAM_KIND]: TELEGRAM_ABILITIES, [TERMINAL_KIND]: TERMINAL_ABILITIES, [WEB_KIND]: WEB_ABILITIES };
// Every MCP tool its server does not mark read-only waits for the human's press, and runs by host code on allow.
const mcpExtensions = await Promise.all(
	mcpClients.map(async ({ name, client }) => {
		const extension = await mcpExtension(name, client, { storage, interfaces: Object.keys(texts) });
		console.error(runsWithoutApproval(name, extension));
		const detailsOnly = withoutSentence(name, extension);
		if (detailsOnly !== undefined) console.error(detailsOnly);
		return extension;
	}),
);
const checkins = checkinWiring(
	config,
	mcpExtensions.flatMap((extension) => (extension.tools ?? []).map((tool) => tool.name)),
);
const clockSection = clock();
const languageSection = language(config.language);
const reminders = schedule((id, c) => harness.abortTask(id, c));
const rules = recurring();
const inspector = inspectExtension(storage);
const webTools = web({ exaApiKey: config.exaApiKey });
const vaultTools = vaultExtensions(config.vault);
const skills = await skillsExtensions(config.skillsDir);
const asking = askExtension({ storage, interfaces: Object.keys(texts) });
const agentQuestions = askAgents({ reading: [...READING_TOOLS, ...mcpExtensions.flatMap(ungated)] });
// The tools by which an agent asks others; none for one that may ask none.
const asksAgents = (name: string, mayAsk: MayAsk = {}) =>
	Object.keys(mayAsk).length === 0 ? [] : [agentQuestions.asking(name, mayAsk)];
const extensions = [
	clockSection,
	languageSection,
	sleeper,
	// A hook only, no tool or section: blocks the model's tool calls in a round the human stopped.
	stopGuard,
	memory,
	reminders,
	dispatchOver(side, readCard, config.answerPrompts),
	defers.extension,
	...(config.reflection ? [reflections.extension] : []),
	...dreams.extensions,
	...checkins.extensions,
	inspector,
	webTools,
	...vaultTools,
	...skills,
	...mcpExtensions,
	// After the other tools: when it was added, pi-durable 1.5.0's planner re-added every tool for one new in the middle
	// (1.9.0 appends a new tool alone wherever it sits).
	asking,
	// After it for the same reason: added on 2026-11-23, when `ask` was already in the root's transcript.
	rules,
	// Last: when it was added, pi-durable 1.5.0's planner removed and re-added every section shown before a section new
	// in the middle, on the first request after the release that added it (1.9.0 appends it alone).
	interfaces(storage, { texts, on: () => on }),
	// After it for the same reason: added on 2026-11-18, when `interface` was already in the root's transcript.
	tools,
	// A task only, no tool or section.
	items.extension,
	...asksAgents(MAIN_AGENT, config.mayAsk),
];
// An agent beside the main one is offered only the tools its config lists, out of these: none that reads or acts on the
// dispatch list, which is the main agent's. Its memory is its own, and Telegram the one interface it is on.
const telegramOnly = {
	...interfaces(storage, { texts: { [TELEGRAM_KIND]: TELEGRAM_ABILITIES }, on: () => [TELEGRAM_KIND] }),
	name: "soma.interfaces.telegram",
};
const others = config.agents.map((agent) => {
	const always = [clockSection, languageSection, stopGuard, telegramOnly, tools];
	const askTools = asksAgents(agent.name, agent.mayAsk);
	const offered = [
		memoryOf(agent.name),
		reminders,
		rules,
		inspector,
		webTools,
		...vaultTools,
		...skills,
		...mcpExtensions,
		asking,
		...askTools,
	];
	// `mayAsk` alone offers the tools it needs: `tools` need not list them.
	const names = new Set([...agent.tools, ...askTools.flatMap(({ tools }) => (tools ?? []).map((tool) => tool.name))]);
	const { missing, ...runsWith } = agentTools([...names], always, offered);
	if (missing.length > 0) console.error(`[soma] agent ${agent.name}: not offered, no such tool: ${missing.join(", ")}`);
	return { ...agent, runsWith };
});
// The root compacts past `compactAt`, with pi-durable's own summary prompt; after a summary the prompt planner states
// every section and tool once more, so soma writes no line of its own about what the model can do.
const compaction = rootCompaction(config.compactAt, models.getModel("anthropic", config.model));
const installed = new Set([
	...extensions,
	...others.flatMap(({ runsWith }) => runsWith.extensions),
	agentQuestions.answering,
]);
const harness: Harness = await openHarness(storage, [...installed], context, {
	models,
	// The root names no extensions, so it runs with these: without them it would get the other agents' memory too.
	settings: { extensions, ...(compaction !== undefined && { compaction }) },
});
const rootModelRef = { provider: "anthropic", modelId: config.model };
const root = await harness.root(context, { agent: { model: rootModelRef } });
// A root made before the config's `model` changed still names the old one; moved before any input reaches it.
await followConfigModel(harness, root, rootModelRef, context);
const conversations = await Promise.all(
	others.map(async (agent) => ({
		...agent,
		conversation: await openAgent(
			harness,
			agent.name,
			{ model: rootModelRef, instructions: agent.instructions, ...agent.runsWith },
			context,
		),
	})),
);
// Opened before the tasks resume and before the reconcile, either of which may tell the human of an agent gone while
// soma was down: the HumanPort passes on only the notices appended after it began to watch. Telegram polls after the
// reconcile, so no message queued while soma was down dispatches a job the reconcile's listing has not seen.
// Telegram is the default channel a push goes to when the human typed nowhere lately; without it, there is no push
// target and each client follows its own policy. The policies are by the entry kind each client tags its inputs with.
const policies = {
	[TELEGRAM_KIND]: config.push.telegram,
	[TERMINAL_KIND]: config.push.terminal,
	[WEB_KIND]: config.push.web,
};
// A summary is written by a direct request to the root's model, outside every conversation, so it has no tool; its text
// then joins the root's context as that model's own message.
const summarizer = {
	complete: directModel(models, rootModel, config.model, SUMMARY_TOKENS),
	model: { api: rootModel?.api ?? "anthropic-messages", provider: "anthropic", id: config.model },
};
const shared = {
	...(config.telegram && { defaultTarget: TELEGRAM_KIND }),
	summaryIdleMs: config.summaryIdleMs,
	summarizer,
	storage,
	// A reply's text a restart left waiting after the no looks at its agent once the reconcile caught the jobs up.
	ready,
	tools: mcpTools(mcpClients),
	fitPicture: pictureFitter(rootModel),
};
const otherHumans: ((typeof conversations)[number] & { human: Awaited<ReturnType<typeof openHumanPort>> })[] = [];
const human = await startCore(harness, async () => {
	for (const agent of conversations)
		otherHumans.push({
			...agent,
			human: await openHumanPort(harness, agent.conversation, agents, context, {
				...shared,
				policies: { [TELEGRAM_KIND]: config.push.telegram },
				agent: agent.name,
			}),
		});
	return openHumanPort(harness, root, agents, context, {
		...shared,
		policies,
		answerPrompts: config.answerPrompts,
		liveSession: live,
	});
}, [
	...(config.reflection ? [() => reflections.startReflection(root, REFLECTION_PERIOD_MS, context)] : []),
	() => dreams.start(root, context),
	() => checkins.start(root, context),
]);
// Next to the db, as the other sidecars are: the dispatch list for programs on this machine, rewritten now from the
// stored list and on each change. Before the reconcile, so what it changes shows too. A file that cannot be kept leaves
// soma running without it.
const shownJobs = jobsView();
const stopJobsFile = await keepJobsFile(harness, root, jobsFile(resolve(`${config.db}.jobs.json`)), context, {
	onError: (error) => console.error("[soma]", error.message),
	show: shownJobs.show,
}).catch((error: unknown) => {
	console.error("[soma] jobs file not kept:", error);
	return async () => {};
});
// Before the reconcile, so that it finds a move a crash left unrecorded recorded, and tells what it tells of the rest.
const unlistenSettled =
	side.settling &&
	handoverBridge(root, side.settling, context).listen((error) => console.error("[soma] handover bridge:", error));
await side.settling?.heard();
// A job's prompt found blocked is judged by its own task, so the reconcile waits on no judgement.
await reconcileDispatches(root, agents, context, await dormant(), prompted);
reconciled();
const unlisten = eventBridge(root, agents, context, prompted).listen((error) =>
	console.error("[soma] event bridge:", error),
);
// Its first look at the foreign agents is at once, so a prompt that appeared while soma was down is pushed now.
const unlistenForeign = foreignBridge(root, agents, context, {
	judge,
	turnJudge: modelTurnJudge(models, rootModel, config.model),
}).listen((error) => console.error("[soma] foreign bridge:", error));
// Served after the reconcile, so a defer is checked against a dispatch list caught up with the hangar, and a dispatch
// finds an agent the hangar runs already recorded. A socket that cannot be served leaves soma running without
// `soma defer`, `soma dispatch`, `soma notify` and `soma trigger`, as the web page does.
const dispatchFromHost = hostDispatcher(agents, readCard, repoUnder(config.reposDir));
const trigger = triggerer(config.triggers);
const deferServer = await serveDefer({
	path: config.deferSocket,
	defer: (request) => defers.defer(root, request, context),
	dispatch: (request) => dispatchFromHost(root, request, context),
	notify: ({ content, noticeKind, class: messageClass }) => human.notify(content, noticeKind, messageClass),
	trigger: (request) => trigger(root, request, context),
}).catch((error: unknown) => {
	console.error("[soma] soma defer not served:", error);
	return undefined;
});
// The other way in for a hand-off, which needs nothing of soma's on the session's side; served as the socket is, and a
// directory that cannot be served leaves soma running without it.
const dropServer = await serveDrop({
	dir: config.handoffDir,
	defer: (request) => defers.defer(root, request, context),
}).catch((error: unknown) => {
	console.error("[soma] drop directory not served:", error);
	return undefined;
});

const { telegram } = config;
const stopTelegram = new AbortController();
// The alert of a Telegram outage cannot go through Telegram, so it shows on this Mac, the machine soma runs on. Each text
// message is recorded in the db before its first try, so a stop or a crash before Telegram took all of it leaves the rest
// to the next start, and so is each message carrying an item, so the human's reply to it reaches the item's agent after
// a restart too, and with topics the topic of each job, so its notices go on in the same one, with the newest notice sent
// there, which a message the human types in that topic with `/soma` carries to the model, and the last activity there,
// by which a finished job's topic is deleted.
const alert = macNotifier();
// A voice's script is written as a summary is, by a direct request to the root's model, with no tool.
const writeSpeech = speechWriter(directModel(models, rootModel, config.model, SPEECH_TOKENS));
const telegramDone =
	telegram &&
	runTelegram({
		...telegram,
		human,
		signal: stopTelegram.signal,
		alert,
		outbox: openOutbox(root, recordsClient(telegram.token), context),
		items: openItemMessages(root, recordsClient(telegram.token), context),
		jobTopics: openJobTopics(root, recordsClient(telegram.token), context),
		board: { jobs: shownJobs.view, message: openBoardMessage(root, recordsClient(telegram.token), context) },
		jobs: shownJobs.view,
		writeSpeech,
	});
// Each other agent's own bot, over its own conversation; the jobs, their topics and the board are the main agent's.
const othersDone = otherHumans.map(({ name, conversation, telegram, human }) =>
	runTelegram({
		...telegram,
		human,
		signal: stopTelegram.signal,
		alert: (text) => alert(`${name}：${text}`),
		onError: (error) => console.error(`[soma] telegram ${name}:`, errorForLog(error)),
		outbox: openOutbox(conversation, recordsClient(telegram.token), context),
		items: openItemMessages(conversation, recordsClient(telegram.token), context),
		writeSpeech,
	}),
);
// Each open page subscribes on its own, so the web takes none of the notices held for the first subscriber. A page
// that cannot listen (the tailnet address is down, the port taken) leaves soma running without it, as Telegram stays.
const webPage =
	config.web &&
	(await startWeb({ ...config.web, human }).then(
		(server) => {
			on.add(WEB_KIND);
			const { serve, host } = config.web ?? {};
			console.error(
				serve
					? `[soma] web page on ${SERVE_HOST}:${server.port}, for ${serve.origin} (tailscale serve is not managed by soma)`
					: `[soma] web page on http://${host}:${server.port}/`,
			);
			return server;
		},
		(error: unknown) => {
			console.error("[soma] web page not served:", error);
			return undefined;
		},
	));
const shutdown = () => {
	unlisten();
	void stopJobsFile();
	unlistenSettled?.();
	unlistenForeign();
	stopTelegram.abort();
	void Promise.all([telegramDone, ...othersDone, webPage?.close(), deferServer?.close(), dropServer?.close()])
		.then(() => Promise.all([human, ...otherHumans.map((each) => each.human)].map((each) => each.close())))
		.then(() => harness.close(context))
		.then(() => Promise.all(mcpClients.map(({ client }) => client.close())))
		.then(releaseDbLock)
		.then(() => process.exit(0));
};
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, shutdown);
// Under launchd stdin is at EOF, so the terminal is on only while it reads.
on.add(TERMINAL_KIND);
await runTerminal({ human, input: process.stdin, output: process.stdout, programStatus: config.programStatus });
on.delete(TERMINAL_KIND);
// With Telegram or the web on, soma also runs without a terminal (stdin at EOF under launchd) until a signal stops it.
if (telegram === undefined && webPage === undefined) shutdown();
