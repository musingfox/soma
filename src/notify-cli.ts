// `soma notify --class <action|outcome|ambient> [--kind <question|report>] [--] "<text>"`: asks the running soma to push
// <text> to the human as it pushes its own notices, under each client's policy for the class, with no turn of its model.
// bin/soma runs it. Any process of the user's may notify, so there is no SOMA_AGENT check and no agent in the request.
// soma is found on the socket its config names, as `soma dispatch` finds it, never on SOMA_SOCKET.
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { DeferUnreachable, requestNotify } from "./adapters/defer-socket/index.ts";
import { configPath, loadConfig } from "./config.ts";
import { MESSAGE_CLASSES, type MessageClass, type NoticeKind } from "./ports/human.ts";
import type { NotifyReply, NotifyRequest } from "./ports/notify.ts";

const USAGE = `usage: soma notify --class <${MESSAGE_CLASSES.join("|")}> [--kind <question|report>] [--] "<text>"`;
const KINDS: readonly NoticeKind[] = ["question", "report"];

type Env = Readonly<Record<string, string | undefined>>;
export type Io = { readonly out: (line: string) => void; readonly err: (line: string) => void };

/** The notice the arguments ask for (`--kind` defaults to `report`), or why they are not a notify. */
export function parseNotifyArgs(args: readonly string[]): NotifyRequest | { error: string } {
	let messageClass: string | undefined;
	let kind: string | undefined;
	const words: string[] = [];
	for (let index = 0; index < args.length; index++) {
		const arg = args[index] as string;
		if (arg === "--class") {
			messageClass = args[++index];
			if (messageClass === undefined) return { error: "--class needs a value" };
		} else if (arg.startsWith("--class=")) messageClass = arg.slice("--class=".length);
		else if (arg === "--kind") {
			kind = args[++index];
			if (kind === undefined) return { error: "--kind needs a value" };
		} else if (arg.startsWith("--kind=")) kind = arg.slice("--kind=".length);
		else if (arg === "--") {
			words.push(...args.slice(index + 1));
			break;
		} else if (arg.startsWith("--")) return { error: `unknown option ${arg}` };
		else words.push(arg);
	}
	if (messageClass === undefined) return { error: "--class is missing" };
	if (!MESSAGE_CLASSES.includes(messageClass as MessageClass)) {
		return { error: `--class must be one of ${MESSAGE_CLASSES.join(", ")}, not "${messageClass}"` };
	}
	const noticeKind = kind ?? "report";
	if (!KINDS.includes(noticeKind as NoticeKind)) {
		return { error: `--kind must be one of ${KINDS.join(", ")}, not "${noticeKind}"` };
	}
	const content = words.join(" ").trim();
	if (content === "") return { error: "the text is missing" };
	return { class: messageClass as MessageClass, noticeKind: noticeKind as NoticeKind, content };
}

/** Runs one `soma notify`; returns the exit status: 0 accepted, 1 refused, unreachable or unknown, 2 a usage error. */
export async function runNotify(
	args: readonly string[],
	env: Env,
	io: Io,
	{
		home = homedir(),
		send = requestNotify,
	}: { home?: string; send?: (path: string, request: NotifyRequest) => Promise<NotifyReply> } = {},
): Promise<number> {
	const parsed = parseNotifyArgs(args);
	if ("error" in parsed) {
		io.err(`soma notify: ${parsed.error}\n${USAGE}`);
		return 2;
	}
	let socket: string;
	try {
		socket = loadConfig(configPath(env, home), env, home, io.err).deferSocket;
	} catch (error) {
		io.err(`soma notify: ${(error as Error).message}`);
		return 1;
	}
	let reply: NotifyReply;
	try {
		reply = await send(socket, parsed);
	} catch (error) {
		const message = (error as Error).message;
		if (error instanceof DeferUnreachable) {
			io.err(`soma notify: soma is not answering on ${socket} (${message}); nothing was pushed`);
		} else {
			// The request went out: soma may have written the notice. A rerun can push it a second time.
			io.err(
				`soma notify: the request went out to ${socket} but no reply came back (${message}); the notice may already have been pushed, so running the same command again can push it twice.`,
			);
		}
		return 1;
	}
	if (!reply.accepted) {
		io.err(`soma notify: not pushed: ${reply.reason}`);
		return 1;
	}
	return 0;
}

// Node names this module by its real path, while argv[1] keeps the path it was run by, which goes through the release's
// `current` symlink; both are resolved, so a run through a symlink is still the CLI's own.
const script = process.argv[1];
if (script !== undefined && realpathSync(script) === realpathSync(fileURLToPath(import.meta.url))) {
	process.exitCode = await runNotify(process.argv.slice(2), process.env, {
		out: (line) => console.log(line),
		err: (line) => console.error(line),
	});
}
