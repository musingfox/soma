import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { constants, readFileSync } from "node:fs";
import { access, copyFile, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
	type ClientConnection,
	client,
	methods,
	ndJsonStream,
	type PermissionOption,
	PROTOCOL_VERSION,
	type PromptResponse,
	RequestError,
	type SessionConfigOption,
	type ToolCallUpdate,
} from "@agentclientprotocol/sdk";
import { agentEnv } from "../../agent-cli/env.ts";
import { readPerfCoresViaSysctl, resolveHangarCapWithSource } from "../../agent-cli/hangar-cap.ts";
import {
	awaitingReply,
	readConversationTail,
	readLastRecord,
	resolveTranscriptPath,
} from "../../agent-cli/transcript.ts";
import { type Git, openWorktree, runGit } from "../../agent-cli/worktree.ts";
import {
	type AgentListing,
	type AgentPort,
	type AgentResult,
	type AgentState,
	type AgentStatusEvent,
	type Answer,
	type AnswerOptions,
	type AnswerOutcome,
	NotImplemented,
	PromptRefused,
	type ResumeRequest,
	type StartRequest,
} from "../../ports/agent.ts";
import type { Cut, HandingOver, HandoverMark, HeldSession, Refused, SessionGiver } from "../../ports/handover.ts";
import { drawTranscript } from "./screen.ts";

export interface AcpAgentPortOptions {
	/** The environment the ACP agent starts with, less the marks of a claude session soma itself may run in. */
	readonly env: NodeJS.ProcessEnv;
	/** Set in every agent's environment, next to `SOMA_AGENT`, which names the agent's card. */
	readonly vars?: Readonly<Record<string, string>>;
	/** A directory put first on every agent's PATH, so its tools find soma's own commands. */
	readonly path?: string;
	/** The ACP agent to run, one process per job; defaults to claude-agent-acp on the node soma runs on. */
	readonly command?: string;
	readonly args?: readonly string[];
	readonly cap?: number;
	/** Where claude keeps its transcripts; defaults to ~/.claude/projects. */
	readonly projectsDir?: string;
	readonly git?: Git;
	/**
	 * Where each agent's ACP session id and cwd are kept, and whether soma stopped it. As it is made, the port lists each
	 * agent it holds that soma did not stop and that ran a prompt as dormant, with no process; the first prompt to one
	 * starts it in the session it ran, with session/load, and so does a resume of one soma stopped. Kept nowhere when
	 * unset, so a resume finds only the agents this port ran.
	 */
	readonly sessionsFile?: string;
	/** How long the agent may take to answer initialize, and a restarted one session/load, before it is given up. */
	readonly startMs?: number;
	/**
	 * How long stop and release wait for session/close before they end the process anyway, and for the process and its
	 * children to exit before each SIGKILL.
	 */
	readonly closeMs?: number;
	/** The pgrep a stop and a release list the agent process's children with; /usr/bin/pgrep unless set, as tests do. */
	readonly pgrep?: string;
	/** How long a cut waits for the turn to stop once cancelled. Set in tests; TURN_STOP_MS otherwise. */
	readonly cutMs?: number;
	/**
	 * How long an answer that ends the turn waits for the agent to say it took the answer before the turn is cancelled
	 * anyway; ANSWER_TAKEN_MS otherwise.
	 */
	readonly takenMs?: number;
	/** How long readResult waits for claude to write the reply to a turn the agent reported over. */
	readonly replyMs?: number;
	/**
	 * How long after a read that replyMs cut short the turn's end is reported again, so the core reads it once more; and
	 * how often an agent's first idle is reported again until its first prompt, so a core that lists the job only after
	 * that idle still sends the brief.
	 */
	readonly recheckMs?: number;
	readonly now?: () => number;
	readonly onError?: (error: Error) => void;
}

/** A permission request the agent waits on, with the status that shows it and the answer that ends it. */
type Asked = {
	readonly fingerprint: string;
	/** The tool call it asks about, whose update says once the agent has taken the answer. */
	readonly toolCallId: string;
	readonly options: readonly PermissionOption[];
	readonly status: AgentState;
	/** Answers the request with the option of that id, or cancelled with none. */
	readonly answer: (optionId?: string) => void;
};

/** One agent: an ACP agent process soma holds, running one session in the card's worktree. */
type Agent = {
	readonly name: string;
	readonly card: string;
	/** The one its StartRequest carried; the ACP session id is the agent's own. */
	readonly sessionId: string;
	/** The worktree's realpath, which claude names the transcript's directory after. */
	readonly cwd: string;
	readonly child: ChildProcess;
	readonly connection: ClientConnection;
	/** The id session/new answered with; undefined until it did. */
	session?: string;
	/** What the adapter last emitted, and under which seq. */
	seen?: { readonly status: AgentState; readonly seq: number };
	/** A prompt is out whose response has not come. */
	turning: boolean;
	/** The last end emitted closed a turn, so readResult waits for the turn to be written. */
	ended: boolean;
	/** The transcript's last record when the turn was prompted: the turn is written once it ends on another. */
	before?: string;
	/** The permission requests the agent waits on, in the order it asked; the status shows the first. */
	asked: Asked[];
	/** How many permission requests it made, so a request asked again has its own fingerprint. */
	requests: number;
	/** A cancel is out for the running turn, with what it cut. */
	cutting?: Cut;
	/**
	 * An answer ended the running turn (`AnswerOptions.endTurn`): its cancel goes out once the agent has taken the answer
	 * to this tool call, or when the timer fires. Permission requests made meanwhile are answered cancelled.
	 */
	ending?: { readonly toolCallId: string; readonly timer: NodeJS.Timeout; sent: boolean };
	/** Told when the running turn ends, whatever ended it; set by a cut waiting for that. */
	turnOver?: () => void;
	/** The last turn ended cancelled by a cut: what it wrote is no reply. */
	cut: boolean;
	/** The turn the process's exit cut short, with the prompt it waited on: what a handover's cut then says was cut. */
	lost?: Cut;
	exited: boolean;
	stopped: boolean;
	/** The tail of what the process wrote to stderr, for the error of an exit. */
	stderr: string;
	recheck?: NodeJS.Timeout;
};

type Session = {
	readonly card: string;
	readonly sessionId: string;
	readonly acpSessionId: string;
	readonly cwd: string;
	/** What session/new reported as its model: all there is to go on with until a reply names one. */
	readonly model?: string;
	/** soma stopped the agent, so a restart lists it no more; a resume starts it again and takes this off. */
	readonly stopped?: true;
	/** The session went on another agent side: nothing here lists, wakes, resumes or starts this name again. */
	readonly handedOver?: true;
	/**
	 * A handover is in progress, and only a look at the other side tells whether the session went there: `confirm` or
	 * `reinstate` ends it, in this soma or the next. Until then this side treats it as `handedOver`.
	 */
	readonly handingOver?: true;
	/** The hangar a handover in progress went to, the one place its window can be, whatever the config says later. */
	readonly hangar?: string;
	/** When the mark was written or the take failed, in milliseconds since the epoch. */
	readonly handingOverAt?: number;
	/** When the take of a handover in progress last asked for its window, written before it asked. */
	readonly windowAskedAt?: number;
	/** The time of the mark `reinstate` took off, written with its removal: what the human is owed a notice of, durably. */
	readonly givenBack?: number;
};

const givenUp = (session?: Session) => session?.handedOver === true || session?.handingOver === true;

const withoutStop = ({ stopped: _resumed, ...session }: Session): Session => session;

/**
 * The entry of a session this port never started, in the real path of the directory it ran in: claude names the
 * transcript's directory after that path, which session/load must give.
 */
async function adopted({ name, card, sessionId, cwd }: ResumeRequest): Promise<Session> {
	const real = await realpath(cwd as string).catch(() => {
		throw new Error(`the directory ${cwd} of session ${sessionId}, which agent ${name} would adopt, is gone`);
	});
	return { card, sessionId, acpSessionId: sessionId, cwd: real };
}

/**
 * An agent soma did not stop, found in the sessions file as the port was made: listed, with no process and no status,
 * until a prompt wakes it in its session.
 */
type Dormant = {
	readonly name: string;
	readonly session: Session;
	/** What the adapter last emitted for it: the error of a wake that failed. */
	seen?: { readonly status: AgentState; readonly seq: number };
	/** The wake under way, which the hangar cap counts as a process. */
	waking?: Promise<Agent>;
};

/** The ACP AgentPort, and the agents it found dormant as it was made. */
export type AcpAgentPort = AgentPort & SessionGiver;

/**
 * How long a cut waits for a turn to stop. An interrupt takes milliseconds; claude-agent-acp forces a wedged one over
 * after 30 s (DEFAULT_FORCE_CANCEL_GRACE_MS in its dist/v1/acp-agent.js), so this gives that its chance first.
 */
export const TURN_STOP_MS = 35_000;
/** claude-agent-acp reports a refused tool's failed result well within this once it took the answer. */
export const ANSWER_TAKEN_MS = 2_000;
const AUTH_REQUIRED = RequestError.authRequired().code;
/**
 * What the Claude CLI's refusal to resume a Code Mode session says, in 2.1.318 ("This session was started in Code Mode
 * (experimental), which isn't available because for now it only works in the interactive terminal"), and in 2.1.331,
 * which claude-agent-acp 0.113.0 bundles, and 2.1.332 ("..., which is off in this run").
 */
const CODE_MODE = /\bstarted in Code Mode\b/;
/**
 * session/load's `_meta` that resumes such a session, as 2.1.331's refusal asks: the variable in the env block of the
 * settings claude-agent-acp hands the Agent SDK (`_meta.claudeCode.options`, merged into its query options).
 */
const CODE_MODE_ON = { claudeCode: { options: { settings: { env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" } } } } };
const STDERR_BYTES = 4096;
// As many lines as the screen tool shows at most, and the tail window that is read for them, which grows until it
// holds them or the whole transcript, up to its cap.
const SCREEN_LINES = 400;
const SCREEN_BYTES = 256 * 1024;
const SCREEN_MAX_BYTES = 16 * 1024 * 1024;

/**
 * claude-agent-acp's executable, run on the node soma runs on. Its package exports only `.` and `./package.json` since
 * 0.113.0 (0.101.0 exported `./*`), so the path is its `bin` read off the package.json.
 */
export const defaultAcpCommand = () => {
	const manifest = fileURLToPath(import.meta.resolve("@agentclientprotocol/claude-agent-acp/package.json"));
	const { bin } = JSON.parse(readFileSync(manifest, "utf8")) as { bin: Record<string, string> };
	return { command: process.execPath, args: [join(dirname(manifest), bin["claude-agent-acp"] as string)] };
};

/**
 * What the human reads for a call the agent refused for want of a login, `session/prompt` or `session/new`. It names
 * what soma started the agent with, which is the human's configuration and not the job, and what each refusal leaves
 * (ARCHITECTURE.md "The ACP implementation"): the agent keeps the environment it started with, and nothing retries a
 * refused session/new.
 */
export function authMessage(env: Readonly<Record<string, string>>, method: "session/prompt" | "session/new"): string {
	const named = (key: string) => `${key}=${env[key] === undefined || env[key] === "" ? "unset" : env[key]}`;
	const head =
		method === "session/new"
			? "configuration error: claude-agent-acp refused session/new with -32000 Authentication required, so this " +
				"job has no session: it takes no reply, and nothing opens one again."
			: "configuration error: claude-agent-acp refused the prompt with -32000 Authentication required.";
	const after =
		method === "session/new"
			? ""
			: " If claude is not logged in, log it in, then reply to the job: the session is open and takes the reply.";
	const restart =
		method === "session/new"
			? "this job has no session to load again, so after the restart it is reported gone."
			: "after the restart, a reply starts this job's agent again in its session, unless no prompt of it ever ran, " +
				"which leaves no session to load and the job reported gone.";
	return (
		`${head} It finds the machine's Claude Code login through HOME and USER, and soma started it with ` +
		`${named("HOME")} and ${named("USER")}.${after} A changed HOME or USER reaches an agent only when soma starts ` +
		`it, after soma restarts with it (under launchd, the LaunchAgent's EnvironmentVariables): ${restart}`
	);
}

/** A permission request as the human reads it: what it approves, then its options by number. */
function askedMsg(toolCall: ToolCallUpdate, options: readonly PermissionOption[]): string {
	const title = toolCall.title ?? toolCall.toolCallId;
	const input = toolCall.rawInput as Record<string, unknown> | undefined;
	const detail = [input?.command, input?.file_path, input?.description].find(
		(value): value is string => typeof value === "string" && value !== "" && !title.includes(value),
	);
	return [`approve ${title}`, ...(detail ? [detail] : []), ...options.map((o, i) => `${i + 1}. ${o.name}`)].join("\n");
}

/** A session/load that failed: `why` is what failed, past the session's name, and `codeMode` a refusal for Code Mode. */
class LoadFailed extends Error {
	readonly why: string;
	readonly codeMode: boolean;
	constructor(message: string, why: string, codeMode: boolean) {
		super(message);
		this.why = why;
		this.codeMode = codeMode;
	}
}

/**
 * Why an agent answered a request with an error, when it said more than the code's message: the SDK answers an error
 * the agent threw, such as claude-agent-acp's "Claude Code returned an error result: ...", with -32603 Internal error
 * and that error's message in `data.details`.
 */
function causeOf(error: unknown): string | undefined {
	if (!(error instanceof RequestError) || error.data === undefined || error.data === null) return undefined;
	const { data } = error;
	if (typeof data === "string") return data === "" ? undefined : data;
	const details = (data as { details?: unknown }).details;
	if (typeof details === "string") return details === "" ? undefined : details;
	const text = JSON.stringify(data);
	return text === "{}" ? undefined : text;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The pids of a process's direct children, by `pgrep -P`, which matches on the parent alone and reads no command line;
 * a pgrep that has not answered in `ms` is killed and fails.
 */
const childrenOf = (pgrep: string, pid: number, ms: number): Promise<number[]> =>
	new Promise((resolve, reject) => {
		execFile(pgrep, ["-P", String(pid)], { encoding: "utf8", timeout: ms, killSignal: "SIGKILL" }, (error, stdout) => {
			if (error?.killed) reject(new Error(`${pgrep} gave no answer in ${ms} ms`));
			// pgrep exits 1 when nothing matched.
			else if (error && error.code !== 1) reject(error);
			else resolve(stdout.split("\n").filter(Boolean).map(Number));
		});
	});

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

/** The model a session/new reports: claude-agent-acp's alias, as `--model` takes it. */
function reportedModel(options: readonly SessionConfigOption[] | null | undefined): string | undefined {
	const option = options?.find(({ category }) => category === "model");
	return option?.type === "select" ? option.currentValue : undefined;
}

/** The tail of the transcript at `path`, drawn, from a window that grows until it draws SCREEN_LINES lines. */
async function drawTail(path: string): Promise<string> {
	for (let bytes = SCREEN_BYTES; ; bytes *= 2) {
		const { records, whole } = await readConversationTail(path, bytes);
		const drawn = drawTranscript(records);
		if (whole || bytes >= SCREEN_MAX_BYTES || drawn.split("\n").length >= SCREEN_LINES) return drawn;
	}
}

/**
 * Runs each card's agent over the Agent Client Protocol: one claude-agent-acp process per job, a child of soma, with
 * one session in the card's `fleet/<card>` worktree. Its permission requests are structured, so `respond` reads no
 * screen; it has no pane, so `readScreen` draws its claude transcript. The agents end with soma; the next soma's port
 * lists each one soma did not stop as dormant, and its first prompt starts it again with session/load; one soma stopped
 * is started again the same way by `resume` (ARCHITECTURE.md "The ACP implementation").
 */
export function createAcpAgentPort(options: AcpAgentPortOptions): AcpAgentPort {
	const { command, args } =
		options.command === undefined ? defaultAcpCommand() : { command: options.command, args: options.args ?? [] };
	const git = options.git ?? runGit;
	const startMs = options.startMs ?? 30_000;
	const closeMs = options.closeMs ?? 3_000;
	const pgrep = options.pgrep ?? "/usr/bin/pgrep";
	const cutMs = options.cutMs ?? TURN_STOP_MS;
	const takenMs = options.takenMs ?? ANSWER_TAKEN_MS;
	const replyMs = options.replyMs ?? 2_000;
	const recheckMs = options.recheckMs ?? 10_000;
	const now = options.now ?? Date.now;
	const onError = options.onError ?? ((error: Error) => console.warn(`[acp] ${error.message}`));
	const cap = options.cap ?? resolveHangarCapWithSource(undefined, readPerfCoresViaSysctl).cap;

	const agents = new Map<string, Agent>();
	const dormant = new Map<string, Dormant>();
	// The session each agent ran, kept past its stop, so its transcript is still read and a resume finds it.
	const sessions = new Map<string, Session>();
	// The names a resume is starting: not listed until the session is loaded, so a load that fails leaves none.
	const resuming = new Set<string>();
	const listeners = new Set<(event: AgentStatusEvent) => void>();
	let lastSeq = 0;
	// Microseconds of the adapter's clock, never repeated: the agents live no longer than this process does.
	const nextSeq = () => {
		lastSeq = Math.max(now() * 1000, lastSeq + 1);
		return lastSeq;
	};

	function emit(agent: Pick<Agent, "name" | "seen" | "recheck">, status: AgentState): void {
		const seq = nextSeq();
		agent.seen = { status, seq };
		if (status.state === "working" || status.state === "blocked") clearTimeout(agent.recheck);
		for (const listener of listeners) listener({ agent: agent.name, status, seq });
	}

	/** The end of the agent's turn, whatever ended it: no permission request outlives the turn that made it. */
	function settle(agent: Agent, status: AgentState): void {
		clearTimeout(agent.ending?.timer);
		agent.ending = undefined;
		agent.cut = agent.cutting !== undefined && status.state === "idle";
		agent.ended = agent.turning && !agent.cut && (status.state === "done" || status.state === "idle");
		agent.cutting = undefined;
		agent.turning = false;
		for (const asked of agent.asked.splice(0)) asked.answer();
		emit(agent, status);
		agent.turnOver?.();
	}

	/**
	 * Ends the running turn at the answer just given to `toolCallId`: once the agent says the tool call is over, so the
	 * answer is in its context first, or after takenMs at most, session/cancel goes out, as a cut sends it, and the
	 * turn ends idle when the agent stops it. Every other request waiting, and any it makes meanwhile, is answered
	 * cancelled, as the protocol has a client do once it cancels.
	 */
	function endTurn(agent: Agent, toolCallId: string): void {
		const timer = setTimeout(() => cancelTurn(agent), takenMs);
		agent.ending = { toolCallId, timer, sent: false };
		for (const asked of agent.asked.splice(0)) asked.answer();
		emit(agent, { state: "working" });
	}

	function cancelTurn(agent: Agent): void {
		const { ending } = agent;
		if (ending === undefined || ending.sent || agent.session === undefined) return;
		ending.sent = true;
		clearTimeout(ending.timer);
		agent.connection.agent
			.notify(methods.agent.session.cancel, { sessionId: agent.session })
			.catch((error: Error) => onError(new Error(`acp agent ${agent.name}: session/cancel: ${error.message}`)));
	}

	const readSessions = async (file: string) =>
		JSON.parse(
			await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return "{}";
				throw error;
			}),
		) as Record<string, Session>;

	// Each write reads the file anew, one at a time, so two sessions opening at once both land.
	let recording = Promise.resolve();
	function write(file: string, name: string, session: Session): Promise<void> {
		const written = recording.then(async () => {
			const kept = await readSessions(file);
			await writeFile(`${file}.tmp`, `${JSON.stringify({ ...kept, [name]: session }, null, "\t")}\n`, {
				mode: 0o600,
			});
			await rename(`${file}.tmp`, file);
		});
		recording = written.catch(() => {});
		return written;
	}

	/** As `write`, and a write that fails is logged: the agent goes on, and only a restart would miss the entry. */
	function record(name: string, session: Session): Promise<void> {
		const file = options.sessionsFile;
		if (file === undefined) return Promise.resolve();
		return write(file, name, session).catch((error: Error) =>
			onError(new Error(`acp sessions file ${file}: ${error.message}`)),
		);
	}

	function launch(request: StartRequest, cwd: string): Agent {
		const env: Record<string, string> = { ...agentEnv(options.env), ...options.vars, SOMA_AGENT: request.card };
		if (options.path !== undefined) env.PATH = `${options.path}:${env.PATH ?? ""}`;
		const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
		// Filled in below: the handlers of the agent's requests need the agent, which needs the connection.
		const holder: { agent?: Agent } = {};
		const app = client({ name: "soma" })
			.onRequest(methods.client.session.requestPermission, ({ params, signal }) => {
				const agent = holder.agent as Agent;
				// A turn being cut, or ended by an answer, gets no one to ask: the cancel is its answer.
				if (agent.cutting !== undefined || agent.ending !== undefined)
					return Promise.resolve({ outcome: { outcome: "cancelled" as const } });
				const number = ++agent.requests;
				const fingerprint = createHash("sha256")
					.update(`${params.sessionId}\n${number}\n${params.toolCall.toolCallId}\n${JSON.stringify(params.options)}`)
					.digest("hex")
					.slice(0, 16);
				const status: AgentState = {
					state: "blocked",
					kind: "permission",
					msg: askedMsg(params.toolCall, params.options),
					fingerprint,
					options: params.options.map((option, index) => ({ id: String(index + 1), label: option.name })),
				};
				return new Promise((resolve) => {
					const asked: Asked = {
						fingerprint,
						toolCallId: params.toolCall.toolCallId,
						options: params.options,
						status,
						answer: (optionId) =>
							resolve({
								outcome: optionId === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId },
							}),
					};
					agent.asked.push(asked);
					if (agent.asked[0] === asked) emit(agent, status);
					// The agent withdrew it, as when its turn was cancelled.
					signal.addEventListener("abort", () => withdraw(agent, asked), { once: true });
				});
			})
			// The turn's progress comes as updates; its state is read off the prompt's response and the requests above. Only
			// the end of the tool call an answer that ends the turn is waiting on matters here.
			.onNotification(methods.client.session.update, ({ params }) => {
				const { update } = params;
				const ending = holder.agent?.ending;
				if (ending === undefined || update.sessionUpdate !== "tool_call_update") return;
				if (update.toolCallId !== ending.toolCallId) return;
				if (update.status === "completed" || update.status === "failed") cancelTurn(holder.agent as Agent);
			});
		const connection = app.connect(
			ndJsonStream(
				Writable.toWeb(child.stdin as Writable) as WritableStream<Uint8Array>,
				Readable.toWeb(child.stdout as Readable) as ReadableStream<Uint8Array>,
			),
		);
		const agent: Agent = {
			name: request.name,
			card: request.card,
			sessionId: request.sessionId,
			cwd,
			child,
			connection,
			turning: false,
			ended: false,
			asked: [],
			requests: 0,
			cut: false,
			exited: false,
			stopped: false,
			stderr: "",
		};
		holder.agent = agent;
		// The connection closes as the process ends, before it withdraws the requests waiting, whichever of its output's
		// end and its exit comes first: the turn it cuts short is taken here, with the prompt still on it.
		connection.signal.addEventListener(
			"abort",
			() => {
				if (!agent.turning) return;
				const prompt = agent.asked[0]?.status.msg;
				agent.lost = agent.cutting ?? (prompt === undefined ? {} : { prompt });
			},
			{ once: true },
		);
		child.stderr?.setEncoding("utf8");
		child.stderr?.on("data", (data: string) => {
			agent.stderr = (agent.stderr + data).slice(-STDERR_BYTES);
		});
		child.on("error", (error) => connection.close(error));
		child.on("exit", (code, signal) => {
			agent.exited = true;
			clearTimeout(agent.recheck);
			connection.close();
			for (const asked of agent.asked.splice(0)) asked.answer();
			agent.turnOver?.();
			if (agents.get(agent.name) !== agent || agent.stopped) return;
			const last = agent.stderr.trimEnd().split("\n").at(-1);
			emit(agent, {
				state: "error",
				msg: `claude-agent-acp exited with ${signal ?? `code ${code}`}${last ? `: ${last}` : ""}`,
			});
		});
		return agent;
	}

	function withdraw(agent: Agent, asked: Asked): void {
		const index = agent.asked.indexOf(asked);
		if (index < 0) return;
		agent.asked.splice(index, 1);
		asked.answer();
		if (index > 0 || agent.exited) return;
		const next = agent.asked[0];
		if (next !== undefined) emit(agent, next.status);
		else if (agent.turning) emit(agent, { state: "working" });
	}

	/** Opens the agent's session; its idle tells the core the session takes the brief. */
	async function open(agent: Agent): Promise<void> {
		try {
			const { sessionId, configOptions } = await agent.connection.agent.request(methods.agent.session.new, {
				cwd: agent.cwd,
				mcpServers: [],
			});
			agent.session = sessionId;
			const model = reportedModel(configOptions);
			const session = {
				card: agent.card,
				sessionId: agent.sessionId,
				acpSessionId: sessionId,
				cwd: agent.cwd,
				...(model === undefined ? {} : { model }),
			};
			sessions.set(agent.name, session);
			// A stop that came while the session opened found none to mark.
			await record(agent.name, agent.stopped ? { ...session, stopped: true } : session);
			if (!agent.exited && !agent.stopped) announce(agent);
		} catch (error) {
			// A closed connection is the process's exit, which reports itself.
			if (agent.connection.signal.aborted || agent.stopped) return;
			emit(agent, failure(agent, "session/new", error as Error));
		}
	}

	function failure(agent: Agent, method: "session/prompt" | "session/new", error: Error): AgentState {
		if (error instanceof RequestError && error.code === AUTH_REQUIRED) {
			const msg = authMessage({ ...agentEnv(options.env), ...options.vars }, method);
			onError(new Error(`agent ${agent.name}: ${msg}`));
			return { state: "blocked", kind: "auth", msg };
		}
		return { state: "error", msg: `${method} failed: ${error.message}` };
	}

	function only(name: string): Agent {
		const agent = agents.get(name);
		if (agent === undefined) throw new Error(`acp has no agent named ${name}`);
		return agent;
	}

	/** Why the agent cannot take a prompt now; undefined when it can. */
	function busy(agent: Agent): string | undefined {
		if (agent.exited) return "has exited: a prompt would go nowhere";
		// A prompt that was reading the transcript as the stop came would open a turn on a session being closed.
		if (agent.stopped) return "was stopped: a prompt would go nowhere";
		if (agent.session === undefined) return "has no session yet: a prompt goes once it reports idle";
		if (agent.turning) return `is ${agent.seen?.status.state ?? "working"}: a prompt goes only between turns`;
		return undefined;
	}

	const transcriptOf = (session: Session) =>
		resolveTranscriptPath(session.acpSessionId, session.cwd, options.projectsDir);

	/**
	 * Reports the open session idle, then resends that same observation, under its seq, every recheckMs until the agent
	 * reports anything else or is stopped. The core lists a job only once `start` returned, and the bridge drops a status
	 * of a job it does not list, so the first idle may come too early to send the brief; a resend then sends it, and to a
	 * job that saw it already, a resend is the observation it recorded.
	 */
	function announce(agent: Agent): void {
		emit(agent, { state: "idle" });
		const first = agent.seen;
		const resend = () => {
			if (agent.exited || agent.stopped || agent.seen !== first || first === undefined) return;
			for (const listener of listeners) listener({ agent: agent.name, ...first });
			agent.recheck = setTimeout(resend, recheckMs);
			agent.recheck.unref();
		};
		agent.recheck = setTimeout(resend, recheckMs);
		agent.recheck.unref();
	}

	/** Reports the agent's status again under a new seq, unless it went on to work or to a prompt since. */
	function scheduleRecheck(agent: Agent): void {
		clearTimeout(agent.recheck);
		agent.recheck = setTimeout(() => {
			const status = agent.seen?.status;
			if (agent.exited || agent.turning || status === undefined || status.state === "blocked") return;
			agent.ended = false;
			emit(agent, status);
		}, recheckMs);
		agent.recheck.unref();
	}

	const lastStderr = (agent: Agent) => {
		const last = agent.stderr.trimEnd().split("\n").at(-1);
		return last ? `: ${last}` : "";
	};

	/** Sends session/close, waiting closeMs at most, and ends the process. */
	async function close(agent: Agent): Promise<void> {
		if (agent.exited) return;
		if (agent.session !== undefined) {
			await agent.connection.agent
				.request(
					methods.agent.session.close,
					{ sessionId: agent.session },
					{ cancellationSignal: AbortSignal.timeout(closeMs), stopWaitingOnCancel: true },
				)
				.catch((error: Error) => onError(new Error(`acp agent ${agent.name}: session/close: ${error.message}`)));
		}
		agent.child.kill();
	}

	/** The agent process's children now; none, with the failure logged, if they cannot be listed within closeMs. */
	async function childrenNow(agent: Agent): Promise<readonly number[]> {
		const pid = agent.child.pid;
		if (agent.exited || pid === undefined) return [];
		return childrenOf(pgrep, pid, closeMs).catch((error: Error) => {
			onError(new Error(`acp agent ${agent.name}: listing its children: ${error.message}`));
			return [];
		});
	}

	/** Waits up to closeMs for the process to exit, SIGKILLs it if it is still alive, and waits up to closeMs more. */
	async function ended(agent: Agent): Promise<void> {
		const exit = () => Promise.race([once(agent.child, "exit"), sleep(closeMs)]);
		if (!agent.exited) await exit();
		if (!agent.exited) {
			agent.child.kill("SIGKILL");
			await exit();
		}
	}

	/** Waits up to closeMs for the processes to exit, SIGKILLs those still alive, and waits up to closeMs more. */
	async function outlived(pids: readonly number[]): Promise<void> {
		const exited = async () => {
			let over = false;
			const timer = setTimeout(() => {
				over = true;
			}, closeMs);
			while (!over && pids.some(alive)) await sleep(10);
			clearTimeout(timer);
		};
		await exited();
		for (const pid of pids.filter(alive)) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// It exited since the look.
			}
		}
		await exited();
	}

	/**
	 * Closes the session and ends the process, waiting for its exit up to `closeMs` after the SIGKILL, and for its
	 * children when this began, the Claude CLI among them, by pid, listed within `closeMs`: each still alive once the
	 * process is gone gets up to `closeMs`, then a SIGKILL and up to `closeMs` more. One whose process exited has none.
	 */
	async function shutDown(agent: Agent): Promise<void> {
		// Taken while they are its children, the Claude CLI among them: claude-agent-acp exits without waiting for it.
		const under = await childrenNow(agent);
		await close(agent);
		await ended(agent);
		await outlived(under);
	}

	const heldOf = (name: string, session: Session): HeldSession => ({
		name,
		card: session.card,
		sessionId: session.sessionId,
		claudeSession: session.acpSessionId,
		cwd: session.cwd,
		...(session.model === undefined ? {} : { model: session.model }),
	});

	/** What a cut and a release of the agent would give up now; a refusal, with why, unless it has a session open. */
	function holdOf(name: string): HeldSession | Refused {
		const session = sessions.get(name);
		const refused = (refusal: Refused["refusal"], reason: string) => ({ refusal, reason: `${name} ${reason}` });
		if (givenUp(session)) return refused("not_acp", "was handed over: it no longer runs over ACP");
		if (resuming.has(name)) return refused("not_at_rest", "is being started again for a deferred instruction");
		const asleep = dormant.get(name);
		if (asleep?.waking !== undefined) return refused("not_at_rest", "is waking for a prompt");
		const agent = agents.get(name);
		if (asleep === undefined && agent === undefined) {
			return session === undefined
				? refused("not_acp", "is no agent acp holds")
				: refused("not_at_rest", "is not running: a job soma stopped starts again with its deferred instruction");
		}
		const status = agent?.seen?.status;
		if (status?.state === "blocked" && status.kind === "auth") {
			return refused("not_at_rest", "is blocked on a login, which only the human can give: nothing is cancelled");
		}
		// A session/new still under way has recorded nothing yet, or only the session of a start before this one.
		if (session === undefined || (agent !== undefined && agent.session === undefined)) {
			return refused("not_at_rest", "has no session yet");
		}
		return heldOf(name, session);
	}

	/**
	 * The session of an agent soma stopped and runs no process of, or a refusal saying why not: a session recorded with
	 * none of its agent running, dormant or being started again, which only a stop leaves, the stopped mark being on disk.
	 */
	function stoppedOf(name: string): HeldSession | Refused {
		const session = sessions.get(name);
		const refused = (refusal: Refused["refusal"], reason: string) => ({ refusal, reason: `${name} ${reason}` });
		if (session === undefined) return refused("not_acp", "is no agent acp holds");
		if (givenUp(session)) return refused("not_acp", "was handed over: it no longer runs over ACP");
		if (resuming.has(name)) return refused("not_at_rest", "is being started again for a deferred instruction");
		if (agents.has(name) || dormant.get(name)?.waking !== undefined) {
			return refused("not_at_rest", "still runs its ACP process: soma has not stopped it");
		}
		if (dormant.has(name)) return refused("not_at_rest", "is not stopped: its next prompt starts it again");
		return heldOf(name, session);
	}

	/** The agents that hold a process, or are getting one: what the hangar cap counts. */
	const running = () =>
		[...agents.values()].filter((agent) => !agent.exited).length +
		[...dormant.values()].filter((asleep) => asleep.waking !== undefined).length +
		resuming.size;

	/** Spawned in a cwd that is gone, the process fails with an ENOENT that names node, not the cwd. */
	const worktreeGone = (session: Session) =>
		access(session.cwd).then(
			() => false,
			() => true,
		);

	/**
	 * A new claude-agent-acp in the agent's session: session/load of its ACP session in its cwd, which claude answers from
	 * the session's transcript, with `meta` as the load's `_meta`. Throws LoadFailed naming why, its process ended, when
	 * the session does not load. One refused, with no `meta`, because the session was started in Code Mode returns only
	 * once the process and the children it had then, the Claude CLI that refused among them, are gone.
	 */
	async function loadOnce(name: string, session: Session, meta?: typeof CODE_MODE_ON): Promise<Agent> {
		const agent = launch({ name, card: session.card, cwd: session.cwd, sessionId: session.sessionId }, session.cwd);
		// Each request has startMs of its own.
		const cancel = () => ({ cancellationSignal: AbortSignal.timeout(startMs), stopWaitingOnCancel: true });
		try {
			const { agentCapabilities } = await agent.connection.agent.request(
				methods.agent.initialize,
				{ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: "soma", version: "0" } },
				cancel(),
			);
			if (agentCapabilities?.loadSession !== true) throw new Error("the agent does not offer session/load");
			await agent.connection.agent.request(
				methods.agent.session.load,
				{
					sessionId: session.acpSessionId,
					cwd: session.cwd,
					mcpServers: [],
					...(meta === undefined ? {} : { _meta: meta }),
				},
				cancel(),
			);
		} catch (error) {
			agent.stopped = true;
			const cause = causeOf(error);
			const codeMode = meta === undefined && cause !== undefined && CODE_MODE.test(cause);
			// Taken while they are its children, the Claude CLI that refused among them.
			const under = codeMode ? await childrenNow(agent) : [];
			// A process that died closed the connection first: its exit names how it died.
			if (agent.connection.signal.aborted && !agent.exited)
				await Promise.race([once(agent.child, "exit"), sleep(1000)]);
			const code = error instanceof RequestError ? `${error.code} ` : "";
			const exit = agent.exited
				? `; the process exited with ${agent.child.signalCode ?? `code ${agent.child.exitCode}`}`
				: "";
			// The agent's own answer says why; its last stderr line is only whatever it logged last.
			const why =
				`${code}${(error as Error).message}${cause === undefined ? "" : `: ${cause}`}${exit}` +
				`${cause === undefined ? lastStderr(agent) : ""}`;
			agent.child.kill();
			if (codeMode) {
				// The session is loaded again next, so nothing of this load may still write its transcript then.
				await ended(agent);
				await outlived(under);
			}
			throw new LoadFailed(
				`session/load of ACP session ${session.acpSessionId} in ${session.cwd} failed: ${why}`,
				why,
				codeMode,
			);
		}
		agent.session = session.acpSessionId;
		return agent;
	}

	/**
	 * The agent's session in a new claude-agent-acp, as loadOnce opens it. One the CLI refuses because it was started in
	 * Code Mode, which it resumes only with Code Mode on, is loaded once more, in a new process, with Code Mode on in its
	 * settings, once the first process and its children are gone: never two on the transcript. Throws naming why, its
	 * process ended, when the session does not load; both refusals when the second load fails too.
	 */
	async function load(name: string, session: Session): Promise<Agent> {
		try {
			return await loadOnce(name, session);
		} catch (error) {
			if (!(error instanceof LoadFailed) || !error.codeMode) throw error;
			onError(new Error(`agent ${name}: ${error.message}; loading it again with Code Mode on`));
			return loadOnce(name, session, CODE_MODE_ON).catch((again: Error) => {
				const why = again instanceof LoadFailed ? again.why : again.message;
				throw new Error(
					`${error.message}; loaded again in a new process with CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1 in its ` +
						`settings, it failed: ${why}`,
				);
			});
		}
	}

	/**
	 * Gives a dormant agent its process, with session/load. Held to the hangar cap, as start is. A wake that fails ends the
	 * job error with the reason and leaves the agent dormant, so a later prompt tries again. A stop that came while no
	 * wake was under way to wait for took the agent off the dormant ones: the wake then refuses the prompt, and its
	 * process, if it has one yet, ends.
	 */
	async function wake(name: string, asleep: Dormant): Promise<Agent> {
		const count = running();
		if (count >= cap)
			throw new PromptRefused(`acp agent ${name} is dormant: hangar is full: ${count} of ${cap} agents running`);
		const { session } = asleep;
		const stopped = () => dormant.get(name) !== asleep;
		const refusal = () => new PromptRefused(`acp agent ${name} was stopped as it woke`);
		const failed = (why: string): never => {
			onError(new Error(`agent ${name} is not woken: ${why}`));
			emit(asleep, { state: "error", msg: why });
			throw new PromptRefused(`acp agent ${name} is not woken: ${why}`);
		};
		const gone = await worktreeGone(session);
		// A stop that looked before this wake began has taken the agent off the dormant ones by now, so none is spawned.
		if (stopped()) throw refusal();
		if (gone) return failed(`its worktree ${session.cwd} is gone`);
		let agent: Agent;
		try {
			agent = await load(name, session);
		} catch (error) {
			return failed((error as Error).message);
		}
		// A stop that saw the wake waits for it, so this holds unless that changes: only the dormant agent goes live.
		if (stopped()) {
			agent.stopped = true;
			agent.child.kill();
			throw refusal();
		}
		// Between the load's answer and here, an exit would have reported to no one.
		if (agent.exited) return failed(`it exited once its session was loaded${lastStderr(agent)}`);
		dormant.delete(name);
		agents.set(name, agent);
		return agent;
	}

	/** The agent's process, woken first when it is dormant; a second prompt while it wakes waits for the same wake. */
	function awake(name: string): Promise<Agent> {
		const target = agents.get(name);
		if (target !== undefined) return Promise.resolve(target);
		const asleep = dormant.get(name);
		if (asleep === undefined) return Promise.reject(new PromptRefused(`acp has no agent named ${name}`));
		if (asleep.waking === undefined) {
			asleep.waking = wake(name, asleep);
			asleep.waking.catch(() => {}).finally(() => (asleep.waking = undefined));
		}
		return asleep.waking;
	}

	/**
	 * Every session the file holds that soma did not stop and that ran a prompt, made dormant: listed, with no process.
	 * One with no transcript never ran its brief, and claude refuses to load it, so it is left out and the
	 * reconciliation takes its job for gone. One soma stopped is not listed: only a resume starts it again.
	 */
	async function findDormant(file: string): Promise<readonly string[]> {
		try {
			const all = Object.entries(await readSessions(file));
			for (const [name, session] of all) sessions.set(name, session);
			const kept = all.filter(([, s]) => s.stopped !== true && !givenUp(s));
			const ran = await Promise.all(kept.map(async ([, session]) => (await transcriptOf(session)) !== undefined));
			const found: string[] = [];
			for (const [index, [name, session]] of kept.entries()) {
				if (!ran[index]) {
					onError(
						new Error(
							`agent ${name} is not listed after the restart: ACP session ${session.acpSessionId} in ` +
								`${session.cwd} has no transcript, so it never ran a prompt`,
						),
					);
					continue;
				}
				dormant.set(name, { name, session });
				found.push(name);
			}
			return found;
		} catch (error) {
			onError(new Error(`acp sessions file ${file}: ${(error as Error).message}; no agent is listed from it`));
			return [];
		}
	}

	const loading = options.sessionsFile === undefined ? Promise.resolve([]) : findDormant(options.sessionsFile);

	return {
		dormant: () => loading,

		async start(request: StartRequest): Promise<void> {
			await loading;
			const existing = agents.get(request.name);
			if (existing !== undefined && !existing.exited) {
				throw new Error(`acp already runs an agent named ${request.name}`);
			}
			// Its session goes on with a reply; a new one would take its place in the sessions file.
			if (dormant.has(request.name)) throw new Error(`acp holds a dormant agent named ${request.name}`);
			if (resuming.has(request.name)) throw new Error(`acp is starting an agent named ${request.name} again`);
			// A new session would take its entry's place, and the other side's window would still run the old one.
			if (givenUp(sessions.get(request.name))) throw new Error(`acp handed over the agent named ${request.name}`);
			const count = running();
			if (count >= cap) throw new Error(`hangar is full: ${count} of ${cap} agents running`);
			const path = await openWorktree(git, request.cwd, request.card);
			// obw finds its vault through this untracked file, which a fresh worktree lacks.
			await copyFile(join(request.cwd, ".obsidian.yaml"), join(path, ".obsidian.yaml"), constants.COPYFILE_EXCL).catch(
				(error: NodeJS.ErrnoException) => {
					if (error.code !== "ENOENT" && error.code !== "EEXIST") throw error;
				},
			);
			// claude names the transcript's directory after the cwd's realpath, which a later session/load must match.
			const cwd = await realpath(path);
			// Checked again: another start of the same name may have got here while git ran.
			if (agents.get(request.name)?.exited === false || dormant.has(request.name) || resuming.has(request.name)) {
				throw new Error(`acp already runs an agent named ${request.name}`);
			}
			const agent = launch(request, cwd);
			agents.set(request.name, agent);
			try {
				await agent.connection.agent.request(
					methods.agent.initialize,
					{ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {}, clientInfo: { name: "soma", version: "0" } },
					{ cancellationSignal: AbortSignal.timeout(startMs), stopWaitingOnCancel: true },
				);
			} catch (error) {
				agents.delete(request.name);
				agent.stopped = true;
				agent.child.kill();
				throw new Error(
					`the ACP agent for ${request.name} did not initialize: ${(error as Error).message}${lastStderr(agent)}`,
				);
			}
			// The CLI starts while the session opens, which takes seconds: the job is in the dispatch list by its idle.
			void open(agent);
		},

		/**
		 * Starts an agent soma stopped again in its recorded session, with session/load, and takes the stopped mark off.
		 * Not held to the cap: a due deferred instruction outranks it (ARCHITECTURE.md "Agent-deferred instructions"). It
		 * is listed idle, with no status reported: the deferral's listing is what looks, and an idle reported to the core
		 * could send a brief it still holds or record a turn. Refuses a name already listed, or a resume already under way.
		 * An agent with no session of this id recorded, or no transcript of it, cannot be resumed: claude refuses to load
		 * such a session, so NotImplemented ends the deferral `gone`. One whose worktree is gone or whose session does not
		 * load throws what happened, and stays stopped. Given a `cwd` and holding no entry of the name, it adopts the
		 * session, one a Claude Code session handed over with `soma defer`: claude-agent-acp loads a session the CLI made as
		 * one of its own, so its id is the ACP session id, and the entry is written once it has loaded.
		 */
		async resume(request: ResumeRequest): Promise<void> {
			await loading;
			const { name, sessionId } = request;
			if (agents.has(name) || dormant.has(name) || resuming.has(name)) {
				throw new Error(`acp already lists an agent named ${name}`);
			}
			const found = sessions.get(name);
			const adopting = found === undefined && request.cwd !== undefined;
			if (!adopting && (found === undefined || found.sessionId !== sessionId || givenUp(found))) {
				throw new NotImplemented(`acp holds no session ${sessionId} of agent ${name} to start again`);
			}
			// Another name's entry for the same claude session, under its ACP id or soma's, would be a second claude-agent-acp
			// on one transcript, whatever that entry's state.
			const holder = adopting
				? [...sessions].find(([, held]) => held.acpSessionId === sessionId || held.sessionId === sessionId)?.[0]
				: undefined;
			if (holder !== undefined) {
				throw new Error(`acp agent ${holder} already holds session ${sessionId}, so ${name} does not adopt it`);
			}
			resuming.add(name);
			try {
				const session = found === undefined ? await adopted(request) : withoutStop(found);
				if ((await transcriptOf(session)) === undefined) {
					throw new NotImplemented(
						`ACP session ${session.acpSessionId} of agent ${name} has no transcript, so it never ran a prompt`,
					);
				}
				if (await worktreeGone(session)) throw new Error(`the worktree ${session.cwd} of agent ${name} is gone`);
				const agent = await load(name, session);
				// Between the load's answer and here, an exit would have reported to no one.
				if (agent.exited) throw new Error(`agent ${name} exited once its session was loaded${lastStderr(agent)}`);
				agent.seen = { status: { state: "idle" }, seq: nextSeq() };
				sessions.set(name, session);
				agents.set(name, agent);
				await record(name, session);
			} finally {
				resuming.delete(name);
			}
		},

		/** Every agent, a dormant one with no status: no turn of its runs, and what ran last is the core's to know. */
		async list(): Promise<readonly AgentListing[]> {
			await loading;
			return [
				...[...agents.values()].map((agent) => ({ name: agent.name, sessionId: agent.sessionId, ...agent.seen })),
				...[...dormant.values()].map((asleep) => ({
					name: asleep.name,
					sessionId: asleep.session.sessionId,
					...asleep.seen,
				})),
			];
		},

		/**
		 * Sends the prompt as the session's next turn; it returns once sent, and the turn's end comes as its status. A
		 * dormant agent is woken first, which a full hangar or a failed session/load refuses.
		 */
		async prompt(agent: string, text: string): Promise<void> {
			await loading;
			const target = await awake(agent);
			const refused = busy(target);
			if (refused !== undefined) throw new PromptRefused(`acp agent ${agent} ${refused}`, { busy: target.turning });
			const session = sessions.get(agent);
			const path = session && (await transcriptOf(session));
			const before = path === undefined ? undefined : (await readLastRecord(path))?.id;
			// Checked again: another prompt may have gone while the transcript was read.
			const again = busy(target);
			if (again !== undefined) throw new PromptRefused(`acp agent ${agent} ${again}`, { busy: target.turning });
			target.turning = true;
			target.ended = false;
			target.cut = false;
			target.before = before;
			emit(target, { state: "working" });
			target.connection.agent
				.request(methods.agent.session.prompt, {
					sessionId: target.session as string,
					prompt: [{ type: "text", text }],
				})
				.then(
					({ stopReason }: PromptResponse) => {
						if (target.exited || target.stopped) return;
						if (stopReason === "cancelled") settle(target, { state: "idle" });
						else if (stopReason === "end_turn") settle(target, { state: "done" });
						else settle(target, { state: "done", msg: `the turn stopped: ${stopReason}` });
					},
					(error: Error) => {
						if (target.connection.signal.aborted || target.stopped) return;
						settle(target, failure(target, "session/prompt", error));
					},
				);
		},

		onStatus(listener: (event: AgentStatusEvent) => void): () => void {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},

		/**
		 * What the session's claude transcript ends on. After a turn the agent reported over, it is read once the
		 * transcript ends on a record other than the one it ended on when the turn was prompted and does not end awaiting
		 * the reply, or as it is when replyMs passes first, with the end reported again recheckMs later. Without such an
		 * end, as for a re-stamp, it is read at once. A stopped agent's is read off the session it ran.
		 */
		async readResult(agent: string): Promise<AgentResult | undefined> {
			await loading;
			const session = sessions.get(agent);
			if (session === undefined) return undefined;
			const target = agents.get(agent);
			if (target === undefined || !target.ended) {
				const path = await transcriptOf(session);
				const last = path === undefined ? undefined : await readLastRecord(path);
				return target?.cut && last !== undefined ? { id: last.id } : last;
			}
			for (const deadline = now() + replyMs; ; await sleep(100)) {
				const path = await transcriptOf(session);
				const last = path === undefined ? undefined : await readLastRecord(path);
				if (path !== undefined && last !== undefined && last.id !== target.before && !(await awaitingReply(path))) {
					return last;
				}
				if (now() >= deadline) {
					scheduleRecheck(target);
					return last;
				}
			}
		},

		/**
		 * An ACP agent has no pane: this is the tail of its claude transcript, drawn as claude draws a conversation, with
		 * the permission request it waits on below it, read at every call. Empty before its first turn is written.
		 */
		async readScreen(agent: string): Promise<string> {
			await loading;
			const target = dormant.has(agent) ? undefined : only(agent);
			const session = sessions.get(agent);
			const path = session && (await transcriptOf(session));
			const drawn = path === undefined ? "" : await drawTail(path);
			const asked = target?.asked[0]?.status.msg;
			return asked === undefined ? drawn : `${drawn}${drawn === "" ? "" : "\n\n"}● ${asked.replaceAll("\n", "\n  ")}`;
		},

		/**
		 * Answers the permission request the agent waits on, the one its blocked status shows, by option number. With
		 * `endTurn` the turn is then cancelled (`endTurn` below): claude-agent-acp takes a refusal of most tools as the
		 * tool's failed result, and claude works on.
		 */
		async respond(agent: string, answer: Answer, options?: AnswerOptions): Promise<AnswerOutcome> {
			await loading;
			const target = agents.get(agent);
			if (target === undefined || target.exited) return { sent: false, refusal: "not_blocked" };
			const asked = target.asked[0];
			if (asked === undefined) {
				const status = target.seen?.status;
				const auth = status?.state === "blocked" && status.kind === "auth";
				return { sent: false, refusal: auth ? "auth" : "not_blocked" };
			}
			if (asked.fingerprint !== answer.fingerprint) return { sent: false, refusal: "stale" };
			const option = /^[1-9]\d*$/.test(answer.option) ? asked.options[Number(answer.option) - 1] : undefined;
			if (option === undefined) return { sent: false, refusal: "unknown_option" };
			target.asked.shift();
			asked.answer(option.optionId);
			if (options?.endTurn === true) {
				endTurn(target, asked.toolCallId);
				return { sent: true };
			}
			const next = target.asked[0];
			emit(target, next === undefined ? { state: "working" } : next.status);
			return { sent: true };
		},

		/**
		 * Records that soma stopped the agent, so no restart lists it again, then closes the session and ends the process
		 * and its children, the Claude CLI among them, as a release does (`shutDown`), which a dormant agent has none of:
		 * none of them still writes its transcript once this returns, about 3 × `closeMs` later for an agent that answers
		 * nothing. What session/load needs stays recorded, for a resume.
		 */
		async stop(agent: string): Promise<void> {
			await loading;
			const asleep = dormant.get(agent);
			// A wake under way ends first; one that begins after this finds the agent stopped.
			await asleep?.waking?.catch(() => {});
			if (asleep !== undefined && dormant.get(agent) === asleep) {
				dormant.delete(agent);
				await record(agent, { ...asleep.session, stopped: true });
				return;
			}
			const target = only(agent);
			agents.delete(agent);
			target.stopped = true;
			clearTimeout(target.recheck);
			const session = sessions.get(agent);
			if (session !== undefined) await record(agent, { ...session, stopped: true });
			await shutDown(target);
		},

		async releasable(agent: string): Promise<HeldSession | Refused> {
			await loading;
			return holdOf(agent);
		},

		/**
		 * Sends session/cancel and answers every permission request waiting `cancelled`, as the protocol has a client do,
		 * then waits cutMs at most for the prompt's response. One the agent asks once cancelled is answered the same. A turn
		 * that does not stop stays cancelled, reported `working`: a later cut waits for it again, and when it does stop it is
		 * idle, and read as saying nothing. A process that exits has stopped its turn: what its exit cut short is the cut,
		 * with no cancel, and the release that follows takes the agent off this side, so no later cut says it again.
		 */
		async cut(agent: string): Promise<Cut | Refused | undefined> {
			await loading;
			const target = agents.get(agent);
			if (target?.exited) return target.lost;
			if (target === undefined || !target.turning) return undefined;
			if (target.cutting === undefined) {
				const prompt = target.asked[0]?.status.msg;
				target.cutting = prompt === undefined ? {} : { prompt };
				target.connection.agent
					.notify(methods.agent.session.cancel, { sessionId: target.session as string })
					.catch((error: Error) => onError(new Error(`acp agent ${agent}: session/cancel: ${error.message}`)));
				for (const asked of target.asked.splice(0)) asked.answer();
				if (prompt !== undefined) emit(target, { state: "working" });
			}
			const cut = target.cutting;
			const stopped = await new Promise<boolean>((resolve) => {
				const timer = setTimeout(() => resolve(false), cutMs);
				target.turnOver = () => {
					clearTimeout(timer);
					resolve(true);
				};
			});
			target.turnOver = undefined;
			if (!stopped) {
				return {
					refusal: "not_at_rest",
					reason:
						`${agent} was cancelled${cut.prompt === undefined ? "" : `, with the permission prompt it waited on (${cut.prompt})`} ` +
						`and its turn did not stop within ${cutMs / 1000} s: nothing was closed and no window opened, the job stays ` +
						"on ACP, working, and the cancel stands: it goes idle if the turn stops",
				};
			}
			if (target.exited || target.cut) return cut;
			return {
				refusal: "not_at_rest",
				reason:
					`${agent} ended its turn by itself as the cancel went out, so nothing was cut and nothing moved: its result ` +
					"is recorded as usual, and it can be handed over now",
			};
		},

		/**
		 * Records the handover in progress, so no restart lists the agent until a look at the other side says where it is,
		 * then closes the session and ends the process and its children as `stop` does (`shutDown`): the side that takes the
		 * session must not write its transcript beside it. A dormant agent, and one whose process exited, has none to end,
		 * and nothing under it is waited for. Refuses, with nothing done, what `releasable` would refuse now and an agent
		 * in a turn, but for one whose process exited, which has stopped whatever turn it ran and is released as a dormant one
		 * is: the check and the taking of the agent off this side are one synchronous step, so no turn can begin between them.
		 * A mark that does not reach the file puts the agent back and refuses too, since after a restart a prompt would wake
		 * it here beside the other side's claude, two writers on one transcript.
		 */
		async release(agent: string, { hangar, at }: HandoverMark): Promise<HeldSession | Refused> {
			await loading;
			const held = holdOf(agent);
			if ("refusal" in held) return held;
			const running = agents.get(agent);
			const state = running?.seen?.status.state;
			// A process that exited has stopped its turn, whatever it ran, and holds the transcript no more.
			if (running !== undefined && !running.exited && (running.turning || state === "working" || state === "blocked")) {
				return { refusal: "not_at_rest", reason: `${agent} is ${state ?? "working"}: only a job at rest is released` };
			}
			const before = sessions.get(agent) as Session;
			const { givenBack: _told, windowAskedAt: _asked, ...unmarked } = before;
			const session = { ...unmarked, handingOver: true as const, hangar, handingOverAt: at };
			const asleep = dormant.get(agent);
			const target = agents.get(agent);
			sessions.set(agent, session);
			dormant.delete(agent);
			agents.delete(agent);
			if (target !== undefined) target.stopped = true;
			const file = options.sessionsFile;
			try {
				if (file !== undefined) await write(file, agent, session);
			} catch (error) {
				sessions.set(agent, before);
				if (target !== undefined && !target.exited) {
					target.stopped = false;
					agents.set(agent, target);
				} else dormant.set(agent, asleep ?? { name: agent, session: before });
				// One whose process exited is dormant now, as after a restart: a prompt no longer finds it exited.
				const where =
					target?.exited === true
						? "stays on ACP, dormant, since its process had exited: its next prompt starts it again in its session"
						: "stays on ACP";
				return {
					refusal: "cannot_resume",
					reason: `${agent} ${where}: its handover could not be recorded in ${file}: ${(error as Error).message}`,
				};
			}
			if (target === undefined) return held;
			clearTimeout(target.recheck);
			await shutDown(target);
			return held;
		},

		async markedAt(agent: string, at: number): Promise<void> {
			await loading;
			const found = sessions.get(agent);
			if (!found?.handingOver) return;
			const session = { ...found, handingOverAt: at };
			sessions.set(agent, session);
			await record(agent, session);
		},

		/** Only once it is on disk is the window asked for: a restart counts its grace period from then at the soonest. */
		async windowAsked(agent: string, at: number): Promise<void> {
			await loading;
			const found = sessions.get(agent);
			if (!found?.handingOver) throw new Error(`${agent} has no handover in progress to ask a window for`);
			const session = { ...found, windowAskedAt: at };
			const file = options.sessionsFile;
			if (file !== undefined) await write(file, agent, session);
			sessions.set(agent, session);
		},

		/** The window exists, so the session is the other side's for good. */
		async confirm(agent: string): Promise<void> {
			await loading;
			const found = sessions.get(agent);
			if (!found?.handingOver) return;
			const { handingOver: _over, hangar: _hangar, handingOverAt: _at, windowAskedAt: _asked, ...rest } = found;
			const session = { ...rest, handedOver: true as const };
			sessions.set(agent, session);
			await record(agent, session);
		},

		/** The agent is listed dormant again, and goes on with its session at its next prompt, as after a restart. */
		async reinstate(agent: string): Promise<void> {
			await loading;
			const found = sessions.get(agent);
			if (!found?.handingOver) return;
			const { handingOver: _reinstated, hangar: _hangar, handingOverAt: at, windowAskedAt: _asked, ...rest } = found;
			const session = { ...rest, givenBack: at ?? 0 };
			sessions.set(agent, session);
			dormant.set(agent, { name: agent, session });
			await record(agent, session);
		},

		async stoppedSession(agent: string): Promise<HeldSession | Refused> {
			await loading;
			return stoppedOf(agent);
		},

		/**
		 * Marks the stopped agent's session handed over, in memory before the write, so no resume begins while it is under
		 * way; a write that fails puts it back, stopped. It has no process to end: its stop ended that.
		 */
		async giveUp(agent: string): Promise<HeldSession | Refused> {
			await loading;
			const held = stoppedOf(agent);
			if ("refusal" in held) return held;
			const before = sessions.get(agent) as Session;
			const session = { ...withoutStop(before), handedOver: true as const };
			sessions.set(agent, session);
			const file = options.sessionsFile;
			try {
				if (file !== undefined) await write(file, agent, session);
			} catch (error) {
				sessions.set(agent, before);
				return {
					refusal: "cannot_resume",
					reason: `${agent} stays stopped on ACP: that its session went to the other side could not be recorded in ${file}: ${(error as Error).message}`,
				};
			}
			return held;
		},

		async keepStopped(agent: string): Promise<void> {
			await loading;
			const found = sessions.get(agent);
			if (!found?.handedOver) return;
			const { handedOver: _kept, ...rest } = found;
			const session = { ...rest, stopped: true as const };
			sessions.set(agent, session);
			await record(agent, session);
		},

		async released(): Promise<readonly HeldSession[]> {
			await loading;
			return [...sessions].flatMap(([name, session]) => (session.handedOver ? [heldOf(name, session)] : []));
		},

		async givenBack() {
			await loading;
			return [...sessions].flatMap(([name, { givenBack: at }]) => (at === undefined ? [] : [{ name, at }]));
		},

		async handingOver(): Promise<readonly HandingOver[]> {
			await loading;
			return [...sessions].flatMap(([name, session]) => {
				if (!session.handingOver) return [];
				const { hangar, handingOverAt: at, windowAskedAt: asked } = session;
				return [
					{
						...heldOf(name, session),
						...(hangar === undefined ? {} : { hangar }),
						...(at === undefined ? {} : { at }),
						...(asked === undefined ? {} : { asked }),
					},
				];
			});
		},

		// Every agent is a process soma holds; there is no pane of anyone else's.
		listForeign: async () => [],
		readForeignResult: (id: string) => Promise.reject(new Error(`no foreign agent ${id}: acp runs none`)),
		readForeignScreen: (id: string) => Promise.reject(new Error(`no foreign agent ${id}: acp runs none`)),
		onForeignStatus: () => () => {},
		respondForeign: (id: string) => Promise.reject(new Error(`no foreign agent ${id}: acp runs none`)),
		promptForeign: (id: string) => Promise.reject(new PromptRefused(`no foreign agent ${id}: acp runs none`)),
		findForeignSession: async () => undefined,
		windowless: async () => true,

		async sleeping(agent: string): Promise<boolean> {
			await loading;
			return dormant.has(agent);
		},
	};
}
