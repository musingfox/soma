// Code Mode hand-off smoke, against the real rex server, real claude and real claude-agent-acp:
//   1. a dedicated rex session, labelled soma-smoke-<random>, is the hangar;
//   2. in a window of it, an interactive claude on haiku runs in the fixed smoke repo with
//      CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1, under a session id this smoke picks, answers one short prompt, and is closed;
//      its transcript must carry `"replMode":true` records, the mark of a session started in Code Mode;
//   3. a core wired as main.ts wires ACP with a rex hangar takes a hand-off of that session, due 15 s on, as the drop
//      directory hands it to `defer`;
//   4. at fire time ACP is tried first: its session/load must be refused for Code Mode (CodeModeOnly);
//   5. the session must then go on in a window of the hangar whose block is labelled with the session id, its line
//      `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE='1' ... claude --resume <session id>` in the repo, and the deferral must end
//      `sent`;
//   6. the session's one transcript, the same file, with none added beside it, must receive the instruction exactly once
//      and claude's answer naming the planted word; no notice says it was not sent; the job is the window's, listed with
//      its status, and the ACP sessions file holds the session handed over, in Code Mode.
// It destroys its rex session and removes the claude session's transcript and files at the end, also on failure.
//   node smoke/rex-code-mode.ts    (the fixed smoke repo, smoke/smoke-repo.ts, which claude must trust: no dialog is
//                                   answered)
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { createRexAgentPort } from "../src/adapters/rex/agent-port.ts";
import { createRexClient, defaultRexSocket } from "../src/adapters/rex/client.ts";
import {
	AttachAllResultSchema,
	EmptyResultSchema,
	FormatResultSchema,
	NewWindowResultSchema,
	SHELL_FLAVOR,
	TERMINAL,
	ViewSchema,
} from "../src/adapters/rex/schema.ts";
import { liveSession } from "../src/agent-cli/process-session.ts";
import { readLastRecord, resolveTranscriptPath } from "../src/agent-cli/transcript.ts";
import type { Job } from "../src/core/domain/dispatch.ts";
import { type Child, delay, run } from "./driver.ts";
import { fixedSmokeRepo } from "./smoke-repo.ts";

const CHILD = fileURLToPath(new URL("./rex-code-mode-child.ts", import.meta.url));
const tag = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const planted = `FIG-${tag}`;
const marker = `deferred-${tag}`;
const maker = `maker-${tag}`;
const session = randomUUID();
const socketPath = process.env.SOMA_REX_SOCKET ?? defaultRexSocket(homedir());
const client = createRexClient({ socketPath, onError: () => {} });
const log = (step: string, value: unknown) => console.log(`${step.padEnd(10)} ${JSON.stringify(value)}`);

function check(ok: boolean, message: string): void {
	if (!ok) throw new Error(message);
}

const repo = await realpath(await fixedSmokeRepo(homedir()));
const directory = await mkdtemp(join(tmpdir(), "soma-rex-code-mode-"));
const created = await client.call(
	"session.create",
	{ label: `soma-smoke-${tag}` },
	z.object({ session_id: z.string() }).passthrough(),
);
const hangar = created.session_id;
const env = {
	...process.env,
	SOMA_REX_SESSION_ID: hangar,
	SOMA_REX_LABEL: `soma-smoke-${tag}`,
	SOMA_REX_SOCKET: socketPath,
};
const children: Child[] = [];
let transcript: string | undefined;

async function until<T>(what: string, ms: number, probe: () => Promise<T | undefined>): Promise<T> {
	for (const deadline = Date.now() + ms; ; await delay(500)) {
		const value = await probe();
		if (value !== undefined) return value;
		check(Date.now() < deadline, `timed out waiting for ${what}`);
	}
}

/** The block of the hangar labelled with the session, with the label of its window. */
async function sessionBlock(): Promise<{ id: string; window?: string } | undefined> {
	const view = await client.call("session.view", { session_id: hangar }, ViewSchema);
	for (const window of view.windows ?? []) {
		for (const block of window.layers?.[0]?.blocks ?? []) {
			if (block.label === session && block.block_id != null) {
				return { id: block.block_id, ...(window.label == null ? {} : { window: window.label }) };
			}
		}
	}
	return undefined;
}

/** The block's screen and scrollback as text, up to `bytes` from its end. */
async function screen(blockId: string, bytes = 4096): Promise<string> {
	const { content } = await client.call(
		`${TERMINAL}.format`,
		{ session_id: hangar, block_id: blockId, args: { format: "text", trim: true, max_bytes: bytes } },
		FormatResultSchema,
	);
	return content;
}
const tail = async (blockId: string) =>
	(await screen(blockId).catch(() => "(unreadable)")).split("\n").slice(-25).join("\n");

/** The user records of the transcript that carry `text`: what claude was prompted with. */
async function promptedWith(path: string, text: string): Promise<number> {
	const lines = (await readFile(path, "utf8")).split("\n").filter((line) => line.trim() !== "");
	return lines
		.map((line) => JSON.parse(line) as { type?: string; message?: { content?: unknown } })
		.filter((record) => record.type === "user" && JSON.stringify(record.message?.content ?? "").includes(text)).length;
}

const lineCount = async (path: string) => (await readFile(path, "utf8")).split("\n").filter(Boolean).length;
const transcripts = async (path: string) =>
	(await readdir(dirname(path))).filter((name) => name.endsWith(".jsonl")).sort();

try {
	// rex takes a window, and the session's destroy, only from a connection attached to the session.
	await client.attach(hangar);
	log("hangar", { session: hangar, label: `soma-smoke-${tag}`, repo, claudeSession: session });

	// The human's Code Mode session, made here: a window labelled with its id, so a port lists it and types into it.
	await client.call(
		"session.new_window",
		{
			session_id: hangar,
			window_label: maker,
			focus: false,
			layout: {
				block: {
					flavor: SHELL_FLAVOR,
					label: session,
					options: {
						cwd: repo,
						initial_input: `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1 claude --session-id ${session} --model haiku\n`,
					},
				},
			},
		},
		NewWindowResultSchema,
	);
	const typist = createRexAgentPort({ client, sessionId: hangar, label: `soma-smoke-${tag}`, onError: () => {} });
	const first = (await sessionBlock())?.id ?? "";
	await until("the Code Mode claude to be up", 90_000, async () => {
		const listed = (await typist.list()).find((agent) => agent.name === maker);
		return listed?.status?.state === "idle" ? true : undefined;
	}).catch(async (error: Error) => {
		throw new Error(`${error.message}; the screen ends:\n${await tail(first)}`);
	});
	await typist.prompt(maker, `Reply with exactly one word: ${planted}. Use no tools.`);
	transcript = await until("the session's transcript", 60_000, () => resolveTranscriptPath(session, repo));
	const path = transcript;
	const made = await until("the first turn to finish", 180_000, async () => {
		const state = (await typist.list()).find((agent) => agent.name === maker)?.status?.state;
		const last = await readLastRecord(path);
		return (state === "done" || state === "idle") && last?.text !== undefined ? last.text : undefined;
	}).catch(async (error: Error) => {
		throw new Error(`${error.message}; the screen ends:\n${await tail(first)}`);
	});
	const replMode = (await readFile(path, "utf8")).split("\n").filter((line) => line.includes('"replMode":true')).length;
	check(replMode > 0, 'the session\'s transcript carries no "replMode":true record: it was not started in Code Mode');
	log("made", { transcript: basename(path), reply: made, replModeRecords: replMode });

	// Closed, as the human closes a session after its `soma defer`: its claude must be gone before soma looks.
	await client.call("block.close", { session_id: hangar, block_id: first }, z.unknown());
	typist.close();
	await until("the Code Mode claude to exit", 30_000, async () =>
		(await liveSession()(session)) === undefined ? true : undefined,
	);
	const file = { ino: (await stat(path)).ino, lines: await lineCount(path), beside: await transcripts(path) };
	log("closed", { lines: file.lines });

	const instruction = `Reply with exactly one word: ${marker}. Use no tools.`;
	const db = join(directory, "soma.sqlite");
	const core = run(["handoff", db, session, repo, "PT15S", instruction], CHILD, env);
	children.push(core);
	const accepted = await core.next("accepted");
	log("deferred", accepted);

	const refused = await core.next("acp-refused");
	check(refused.kind === "CodeModeOnly", `ACP's resume threw ${refused.kind}: ${refused.message}`);
	check(String(refused.message).includes("started in Code Mode"), `ACP's refusal says ${refused.message}`);
	check((await lineCount(path)) === file.lines, "ACP's refused load wrote to the session's transcript");
	log("acp", { refused: refused.kind, message: refused.message });

	const settled = await core.next("settled");
	check(
		JSON.stringify(settled.outcome) === JSON.stringify({ status: "completed", result: "sent" }),
		`the deferral ended ${JSON.stringify(settled.outcome)}`,
	);
	check(Number(settled.at) >= Date.parse(String(accepted.at)), "the deferral fired early");
	log("fired", { id: settled.id, outcome: settled.outcome });

	const window = await sessionBlock();
	check(window !== undefined, "no block of the hangar is labelled with the session");
	const resumed = window as { id: string; window?: string };

	const answer = await until("the deferred turn to finish", 180_000, async () => {
		if ((await promptedWith(path, marker)) === 0) return undefined;
		const last = await readLastRecord(path);
		return last?.text?.includes(marker) ? last.text : undefined;
	}).catch(async (error: Error) => {
		throw new Error(`${error.message}; the screen ends:\n${await tail(resumed.id)}`);
	});
	log("answered", { reply: answer });

	// The one window soma asked for: the session's id on its block, in the repo, and Code Mode on its line.
	const asked = core.lines.filter((each) => each.event === "window-asked");
	check(asked.length === 1, `soma asked rex for ${asked.length} windows`);
	const [opened] = asked as [Record<string, unknown>];
	check(opened.window === resumed.window && opened.block === session, `soma's window is ${JSON.stringify(opened)}`);
	check(opened.cwd === repo, `the window opened in ${opened.cwd}`);
	const input = String(opened.input);
	const launch = new RegExp(
		`(^| )CLAUDE_CODE_EXPERIMENTAL_CODE_MODE='1' .*claude --resume ${session} --model '[^']+'\\n$`,
	);
	check(launch.test(input), "the window's line does not resume the session with CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1");
	const typed = input.slice(input.indexOf("CLAUDE_CODE_EXPERIMENTAL_CODE_MODE")).replace(/ PATH='[^']*'/, " PATH=…");
	// Told, not checked: a resumed Code Mode session was seen to write none on Claude Code 2.1.332.
	const after = (await readFile(path, "utf8")).split("\n").slice(file.lines);
	const marked = after.filter((each) => each.includes('"replMode":true')).length;
	log("window", { name: resumed.window, block: resumed.id, line: typed.trim(), replModeRecordsSince: marked });

	// Long enough for a second prompt or notice, had one been written, to show up.
	await delay(10_000);
	check((await stat(path)).ino === file.ino, "the session's transcript is a new file");
	const beside = await transcripts(path);
	check(JSON.stringify(beside) === JSON.stringify(file.beside), `the transcripts beside it are ${beside}`);
	const prompts = await promptedWith(path, marker);
	check(prompts === 1, `the session's transcript holds the instruction ${prompts} times`);
	core.process.kill("SIGTERM");
	const report = await core.next("report");
	check((await core.exited) === 0, "the core failed");
	const notices = report.notices as string[];
	const jobs = report.jobs as Job[];
	const job = jobs.find((each) => each.sessionId === session);
	check(job?.handoff === true, `the dispatch list holds ${JSON.stringify(jobs)}`);
	check(job?.agent === resumed.window, `the job is ${job?.agent}, its window ${resumed.window}`);
	check(!notices.some((notice) => notice.includes("not sent")), `a notice says it was not sent: ${notices}`);
	const listed = (report.listed as { name: string; status?: { state: string } }[]).find(
		(each) => each.name === job?.agent,
	);
	check(listed?.status !== undefined, `the job is listed as ${JSON.stringify(listed)}`);
	const entry = JSON.parse(await readFile(`${db}.acp-sessions.json`, "utf8"))[job?.agent ?? ""];
	check(entry?.handedOver === true && entry?.codeMode === true, `ACP's entry is ${JSON.stringify(entry)}`);
	log("job", { agent: job?.agent, status: job?.status, listed: listed?.status, notices, acpEntry: entry });
	console.log("PASS");
} finally {
	// Each core stops calling the hangar first: one that still did would find it destroyed, as a hangar lost, and make
	// one in its place that nothing removes.
	for (const child of children)
		if (child.process.exitCode === null && child.process.signalCode === null) child.process.kill("SIGKILL");
	await Promise.all(children.map((child) => child.exited));
	await client
		.call("session.destroy", { session_id: hangar }, EmptyResultSchema)
		.catch((error: Error) => console.error(`destroy ${hangar}: ${error.message}`));
	const { sessions } = await client
		.call("session.attach_all", { event_scope: "session" }, AttachAllResultSchema)
		.catch(() => ({ sessions: null }));
	for (const { session_id: each } of (sessions ?? []).filter((one) => one.label === `soma-smoke-${tag}`)) {
		await client
			.call("session.destroy", { session_id: each }, EmptyResultSchema)
			.catch((error: Error) => console.error(`destroy ${each}: ${error.message}`));
	}
	client.close();
	// The claude session is this run's alone, so every file named after it is: its transcript and claude's own records.
	await until("the window's claude to exit", 30_000, async () =>
		(await liveSession()(session).catch(() => undefined)) === undefined ? true : undefined,
	).catch((error: Error) => console.error(error.message));
	const claude = join(homedir(), ".claude");
	const projectDir = transcript === undefined ? undefined : dirname(transcript);
	const named = [
		...(projectDir === undefined ? [] : [join(projectDir, `${session}.jsonl`), join(projectDir, session)]),
		join(claude, "session-env", session),
		join(claude, "file-history", session),
		...(await readdir(join(claude, "todos")).catch(() => [] as string[]))
			.filter((name) => name.startsWith(session))
			.map((name) => join(claude, "todos", name)),
	];
	for (const each of named) await rm(each, { recursive: true, force: true });
	log(
		"removed",
		named.map((each) => each.replace(homedir(), "~")),
	);
	await rm(directory, { recursive: true, force: true });
}
