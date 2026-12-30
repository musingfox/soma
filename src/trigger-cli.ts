// `soma trigger <name> [--] [payload words]`: asks the running soma to run the instruction its config gives <name>, with
// the payload as data, in one round of its root conversation; the answer reaches the human as a notice. With no words
// and a stdin that is not a terminal, the payload is stdin. bin/soma runs it, and any program of the user's may, such as
// cron, a git hook or a CI step. A trigger starts work, so it follows `soma dispatch`, not `soma notify`: an agent soma
// dispatched refuses itself here when SOMA_AGENT is set, and soma refuses it again. soma is found on the socket its
// config names, never on SOMA_SOCKET.
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { DeferUnreachable, requestTrigger } from "./adapters/defer-socket/index.ts";
import { configPath, loadConfig } from "./config.ts";
import {
	MAX_PAYLOAD_BYTES,
	payloadTooLong,
	TRIGGER_NAME,
	type TriggerReply,
	type TriggerRequest,
	triggerRefusedForAgent,
} from "./ports/trigger.ts";

const USAGE = "usage: soma trigger <name> [--] [payload words], or with no words the payload on stdin";

type Env = Readonly<Record<string, string | undefined>>;
export type Io = { readonly out: (line: string) => void; readonly err: (line: string) => void };
/** What the CLI reads a payload from when no words give one. */
export type Stdin = AsyncIterable<Buffer | string> & { readonly isTTY?: boolean };

/** The trigger's name and the payload words, joined, when there are any; or why the arguments are not a trigger. */
export function parseTriggerArgs(args: readonly string[]): { name: string; payload?: string } | { error: string } {
	const [name, ...rest] = args;
	if (name === undefined || name === "--") return { error: "the name is missing" };
	if (name.startsWith("--")) return { error: `unknown option ${name}` };
	if (!TRIGGER_NAME.test(name)) return { error: `"${name}" is not a trigger name: expected ${TRIGGER_NAME.source}` };
	const words: string[] = [];
	for (let index = 0; index < rest.length; index++) {
		const arg = rest[index] as string;
		if (arg === "--") {
			words.push(...rest.slice(index + 1));
			break;
		}
		if (arg.startsWith("--")) return { error: `unknown option ${arg}` };
		words.push(arg);
	}
	return words.length === 0 ? { name } : { name, payload: words.join(" ") };
}

/** All of `stdin` as UTF-8, or undefined once it is over the payload limit, read no further. */
async function readPayload(stdin: Stdin): Promise<string | undefined> {
	const chunks: Buffer[] = [];
	let bytes = 0;
	for await (const chunk of stdin) {
		const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
		bytes += buffer.length;
		if (bytes > MAX_PAYLOAD_BYTES) return undefined;
		chunks.push(buffer);
	}
	return Buffer.concat(chunks).toString("utf8");
}

/** Runs one `soma trigger`; returns the exit status: 0 accepted, 1 refused, unreachable or unknown, 2 a usage error. */
export async function runTrigger(
	args: readonly string[],
	env: Env,
	io: Io,
	{
		home = homedir(),
		stdin = process.stdin,
		makeId = randomUUID,
		send = requestTrigger,
	}: {
		home?: string;
		stdin?: Stdin;
		makeId?: () => string;
		send?: (path: string, request: TriggerRequest) => Promise<TriggerReply>;
	} = {},
): Promise<number> {
	const agent = env.SOMA_AGENT?.trim();
	if (agent) {
		io.err(`soma trigger: not triggered: ${triggerRefusedForAgent(agent)}`);
		return 1;
	}
	const parsed = parseTriggerArgs(args);
	if ("error" in parsed) {
		io.err(`soma trigger: ${parsed.error}\n${USAGE}`);
		return 2;
	}
	const { name } = parsed;
	const path = configPath(env, home);
	let socket: string;
	let triggers: Readonly<Record<string, unknown>> | undefined;
	try {
		({ deferSocket: socket, triggers } = loadConfig(path, env, home, io.err));
	} catch (error) {
		io.err(`soma trigger: ${(error as Error).message}`);
		return 1;
	}
	// soma checks the name too, against the config it started with; this one may be newer or older.
	if (triggers === undefined || !Object.hasOwn(triggers, name)) {
		io.err(
			`soma trigger: not triggered: ${triggers === undefined ? `${path} has no triggers` : `${path} has no trigger named "${name}"`}`,
		);
		return 1;
	}
	let payload = parsed.payload;
	if (payload === undefined && stdin.isTTY !== true) {
		payload = await readPayload(stdin);
		if (payload === undefined) {
			io.err(`soma trigger: not triggered: the payload on stdin is over the ${MAX_PAYLOAD_BYTES}-byte limit`);
			return 1;
		}
	}
	payload ??= "";
	const bytes = Buffer.byteLength(payload, "utf8");
	if (bytes > MAX_PAYLOAD_BYTES) {
		io.err(`soma trigger: not triggered: ${payloadTooLong(bytes)}`);
		return 1;
	}
	const id = makeId();
	let reply: TriggerReply;
	try {
		reply = await send(socket, { name, id, payload });
	} catch (error) {
		const message = (error as Error).message;
		if (error instanceof DeferUnreachable) {
			io.err(`soma trigger: soma is not answering on ${socket} (${message}); nothing was triggered`);
		} else {
			// The request went out: soma may have admitted it. A rerun makes a new id, so it can run a second round.
			io.err(
				`soma trigger: the request went out to ${socket} but no reply came back (${message}); request ${id} may already have been admitted, so running the same command again can run it twice.`,
			);
		}
		return 1;
	}
	if (!reply.accepted) {
		io.err(`soma trigger: not triggered: ${reply.reason}`);
		return 1;
	}
	io.out(reply.id);
	return 0;
}

// Node names this module by its real path, while argv[1] keeps the path it was run by, which goes through the release's
// `current` symlink; both are resolved, so a run through a symlink is still the CLI's own.
const script = process.argv[1];
if (script !== undefined && realpathSync(script) === realpathSync(fileURLToPath(import.meta.url))) {
	process.exitCode = await runTrigger(process.argv.slice(2), process.env, {
		out: (line) => console.log(line),
		err: (line) => console.error(line),
	});
}
