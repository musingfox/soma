// The core as the ACP Code Mode smoke runs it: main.ts's startup with ACP and the rex hangar on two sides, the defer
// extension, the handover bridge and the reclaim and release, and a faux model that is never asked anything. The
// hangar is the rex session $SOMA_REX_SESSION_ID on the server at $SOMA_REX_SOCKET; ACP runs claude-agent-acp as soma
// does, on haiku, with its sessions file next to <db>. What the ports log is printed as `logged` lines.
//   handoff <db> <session> <cwd> <at> <instruction>   start up, take the hand-off as the drop directory hands it to
//                                                     `defer`, wait for it to end, then serve until SIGTERM and print
//                                                     what the root conversation and the dispatch list hold
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { TaskId } from "@earendil-works/pi-durable";
import { createAcpAgentPort } from "../src/adapters/acp/agent-port.ts";
import { createHandoverAgentPort } from "../src/adapters/handover/agent-port.ts";
import { repoRootOf } from "../src/adapters/repos/root.ts";
import { createRexAgentPort } from "../src/adapters/rex/agent-port.ts";
import { createRexClient, defaultRexSocket, type RexClient } from "../src/adapters/rex/client.ts";
import { liveSession } from "../src/agent-cli/process-session.ts";
import { deferExtension } from "../src/core/extensions/defer/index.ts";
import { eventBridge, handoverBridge, reconcileDispatches } from "../src/core/extensions/dispatch/bridge.ts";
import { Dispatches, dispatchExtension } from "../src/core/extensions/dispatch/index.ts";
import { reclaimer, releaser } from "../src/core/extensions/dispatch/reclaim.ts";
import { openHarness } from "../src/core/harness.ts";
import { NOTICE } from "../src/core/notice.ts";

const context = BACKGROUND_CONTEXT;
const [mode, db, session, cwd, at, instruction] = process.argv.slice(2);
if (mode !== "handoff" || db === undefined || session === undefined || cwd === undefined || at === undefined) {
	throw new Error("usage: acp-code-mode-child.ts handoff <db> <session> <cwd> <at> <instruction>");
}
const hangar = process.env.SOMA_REX_SESSION_ID;
if (hangar === undefined) throw new Error("SOMA_REX_SESSION_ID names the smoke's rex session");
const label = process.env.SOMA_REX_LABEL;
// Unset, a hangar the port makes in place of the smoke's, once the smoke destroys it, would take prod's label.
if (label === undefined) throw new Error("SOMA_REX_LABEL labels a hangar made in place of the smoke's rex session");
const emit = (record: object) => console.log(JSON.stringify(record));

// As openAgentPort wires ACP with a rex hangar named.
const env = { SOMA_SOCKET: `${db}.defer.sock`, SOMA_NODE: process.execPath };
const path = join(dirname(dirname(fileURLToPath(import.meta.url))), "bin");
const onError = (error: Error) => {
	console.error(`[smoke] ${error.message}`);
	emit({ event: "logged", message: error.message });
};
const real = createRexClient({ socketPath: process.env.SOMA_REX_SOCKET ?? defaultRexSocket(homedir()), onError });
// Each window soma asks rex for, of which there must be none: the session goes on over ACP.
const client: RexClient = {
	attach: (id) => real.attach(id),
	onSessionEvent: (listener) => real.onSessionEvent(listener),
	onConnected: (listener) => real.onConnected(listener),
	close: () => real.close(),
	call(method, payload, schema, options) {
		if (method === "session.new_window") {
			const { window_label: window, layout } = payload as {
				window_label?: string;
				layout?: { block?: { label?: string; options?: { cwd?: string; initial_input?: string } } };
			};
			const { label: block, options: opening } = layout?.block ?? {};
			emit({ event: "window-asked", window, block, cwd: opening?.cwd, input: opening?.initial_input });
		}
		return real.call(method, payload, schema, options);
	},
};
const rex = createRexAgentPort({ client, sessionId: hangar, label, env, path, onError });
const acp = createAcpAgentPort({
	env: process.env,
	// ANTHROPIC_MODEL picks the session's model, as in smoke/acp-defer-child.ts.
	vars: { ...env, ANTHROPIC_MODEL: "haiku" },
	path,
	sessionsFile: resolve(`${db}.acp-sessions.json`),
	onError,
});
// What ACP's resume answered, as the human never sees it unless it ends the deferral.
const from: typeof acp = {
	...acp,
	resume: (request) =>
		acp.resume(request).then(
			() => emit({ event: "acp-resumed" }),
			(error: Error) => {
				emit({ event: "acp-failed", message: error.message });
				throw error;
			},
		),
};
const agents = createHandoverAgentPort({ from, to: rex, onError });

const faux = fauxProvider();
faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("好。")));
const models = createModels();
models.setProvider(faux.provider);
let reconciled: () => void = () => {};
const ready = new Promise<void>((done) => {
	reconciled = done;
});
const defers = deferExtension(agents, {
	reclaim: (agent) => ready.then(() => reclaimer(root, agents, context)(agent)),
	release: (agent) => ready.then(() => releaser(root, agents, context)(agent)),
	repoRoot: repoRootOf,
	liveSession: liveSession(),
});
const harness = await openHarness(
	db,
	[dispatchExtension(agents, async (_repo, card) => `# ${card}\n`, agents), defers.extension],
	context,
	{ models },
);
const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
harness.resume();
const offSettled = handoverBridge(root, agents, context).listen((error) => console.error("[smoke] handover:", error));
await agents.heard();
await reconcileDispatches(root, agents, context, await agents.dormant());
reconciled();
const offEvents = eventBridge(root, agents, context).listen((error) => console.error("[smoke] event bridge:", error));
emit({ event: "started", pid: process.pid });

const reply = await defers.defer(root, { session, cwd, at, instruction: instruction ?? "" }, context);
if (!reply.accepted) throw new Error(`the hand-off was refused: ${reply.reason}`);
emit({ event: "accepted", id: reply.id, at: reply.at });
const settled = await harness.waitForTask(Number(reply.id) as TaskId, context);
emit({ event: "settled", id: reply.id, outcome: settled.state.outcome, at: Date.now() });

process.once("SIGTERM", async () => {
	const entries = (await root.entries({ order: "ascending" }, 1000, undefined, context)).items;
	emit({
		event: "report",
		modelCalls: faux.state.callCount,
		notices: entries
			.filter((entry) => entry.kind === NOTICE)
			.map((entry) => (entry.data as { content: string }).content),
		jobs: (await harness.snapshot(Dispatches, root.id, context))?.jobs ?? [],
		listed: await agents.list(),
	});
	offEvents();
	offSettled();
	await harness.close(context);
	client.close();
	process.exit(0);
});
setInterval(() => {}, 60_000);
