import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, expect, test } from "vitest";
import { DeferUnreachable } from "../src/adapters/defer-socket/index.ts";
import type { TriggerReply, TriggerRequest } from "../src/ports/trigger.ts";
import { parseTriggerArgs, runTrigger, type Stdin } from "../src/trigger-cli.ts";

const dir = mkdtempSync(join(tmpdir(), "soma-trigger-cli-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const config = join(dir, "dev.json");
writeFileSync(
	config,
	JSON.stringify({ db: "/data/dev.sqlite", triggers: { "ci-failed": { instruction: "Summarise it." } } }),
);
const bare = join(dir, "bare.json");
writeFileSync(bare, JSON.stringify({ db: "/data/dev.sqlite" }));
const ENV = { SOMA_CONFIG: config };
const ID = "0b5c6a3e-2f4d-4c1b-9e8a-7d6f5e4c3b2a";

/** A stdin that is a terminal, never read: what it holds would show in the payload if it were. */
const TTY: Stdin = Object.assign(Readable.from(["typed at the terminal"]), { isTTY: true });
const piped = (...chunks: (string | Buffer)[]): Stdin => Readable.from(chunks);

async function cli(
	args: string[],
	{
		reply = ({ id }: TriggerRequest): TriggerReply => ({ accepted: true, id }),
		env = ENV,
		stdin = TTY,
	}: { reply?: ((request: TriggerRequest) => TriggerReply) | Error; env?: Record<string, string>; stdin?: Stdin } = {},
) {
	const out: string[] = [];
	const err: string[] = [];
	const sent: { path: string; request: TriggerRequest }[] = [];
	const status = await runTrigger(
		args,
		env,
		{ out: (line) => out.push(line), err: (line) => err.push(line) },
		{
			home: "/Users/me",
			stdin,
			makeId: () => ID,
			send: async (path, request) => {
				sent.push({ path, request });
				if (reply instanceof Error) throw reply;
				return reply(request);
			},
		},
	);
	return { status, out, err, sent };
}

test("the arguments: the name, then the payload words joined; none leaves the payload to stdin", () => {
	expect(parseTriggerArgs(["ci-failed", "build", "412 failed"])).toEqual({
		name: "ci-failed",
		payload: "build 412 failed",
	});
	expect(parseTriggerArgs(["ci-failed"])).toEqual({ name: "ci-failed" });
	expect(parseTriggerArgs(["ci-failed", "--"])).toEqual({ name: "ci-failed" });
	expect(parseTriggerArgs(["a".repeat(40)])).toEqual({ name: "a".repeat(40) });
	expect(parseTriggerArgs(["0-ok"])).toEqual({ name: "0-ok" });
});

test("after --, what follows is the payload, options and all", () => {
	expect(parseTriggerArgs(["ci-failed", "--", "--verbose", "run"])).toEqual({
		name: "ci-failed",
		payload: "--verbose run",
	});
	expect(parseTriggerArgs(["ci-failed", "ran", "--", "--", "x"])).toEqual({ name: "ci-failed", payload: "ran -- x" });
});

test("a missing or bad name and an unknown option are errors", () => {
	expect(parseTriggerArgs([])).toEqual({ error: "the name is missing" });
	expect(parseTriggerArgs(["--", "ci-failed"])).toEqual({ error: "the name is missing" });
	expect(parseTriggerArgs(["--name", "x"])).toEqual({ error: "unknown option --name" });
	expect(parseTriggerArgs(["ci-failed", "--class", "x"])).toEqual({ error: "unknown option --class" });
	for (const name of ["CI", "-ci", "ci_failed", "a".repeat(41), ""]) {
		expect(parseTriggerArgs([name])).toEqual({
			error: `"${name}" is not a trigger name: expected ^[a-z0-9][a-z0-9-]{0,39}$`,
		});
	}
});

test("an accepted trigger prints its id, exits 0 and sends to the socket soma's config names", async () => {
	const run = await cli(["ci-failed", "build 412 failed"], {
		env: { ...ENV, SOMA_SOCKET: "/run/other.sock" },
	});

	expect(run).toEqual({
		status: 0,
		out: [ID],
		err: [],
		sent: [
			{ path: "/data/dev.sqlite.defer.sock", request: { name: "ci-failed", id: ID, payload: "build 412 failed" } },
		],
	});
});

test("with no words the payload is stdin when it is not a terminal, and empty when it is", async () => {
	const fromPipe = await cli(["ci-failed"], { stdin: piped("build 412\n", Buffer.from("failed é\n")) });
	expect(fromPipe.status).toBe(0);
	expect(fromPipe.sent.map(({ request }) => request.payload)).toEqual(["build 412\nfailed é\n"]);

	const fromTerminal = await cli(["ci-failed", "--"]);
	expect(fromTerminal.status).toBe(0);
	expect(fromTerminal.sent.map(({ request }) => request.payload)).toEqual([""]);

	// Words win over a stdin that is not a terminal.
	const words = await cli(["ci-failed", "words"], { stdin: piped("stdin") });
	expect(words.sent.map(({ request }) => request.payload)).toEqual(["words"]);
});

test("a payload of 16 KiB is sent; one byte more, in words or on stdin, is refused and nothing is sent", async () => {
	expect((await cli(["ci-failed", "x".repeat(16 * 1024)])).status).toBe(0);
	expect((await cli(["ci-failed"], { stdin: piped("x".repeat(16 * 1024)) })).status).toBe(0);

	// 8192 two-byte characters and one more are 16385 bytes but 8193 characters: the limit is in bytes.
	for (const payload of ["x".repeat(16 * 1024 + 1), `${"é".repeat(8192)}x`]) {
		const run = await cli(["ci-failed", payload]);
		expect(run).toEqual({
			status: 1,
			out: [],
			err: [
				`soma trigger: not triggered: the payload is ${Buffer.byteLength(payload)} bytes, over the 16384-byte limit`,
			],
			sent: [],
		});
	}
	const stdin = await cli(["ci-failed"], { stdin: piped("x".repeat(10_000), "x".repeat(10_000)) });
	expect(stdin).toEqual({
		status: 1,
		out: [],
		err: ["soma trigger: not triggered: the payload on stdin is over the 16384-byte limit"],
		sent: [],
	});
});

test("a name the config does not have, or a config with no triggers, is refused and nothing is sent", async () => {
	expect(await cli(["deploy", "x"])).toEqual({
		status: 1,
		out: [],
		err: [`soma trigger: not triggered: ${config} has no trigger named "deploy"`],
		sent: [],
	});
	// A name on the object's prototype is no trigger of the config's.
	expect((await cli(["constructor", "x"])).sent).toEqual([]);
	expect(await cli(["ci-failed", "x"], { env: { SOMA_CONFIG: bare } })).toEqual({
		status: 1,
		out: [],
		err: [`soma trigger: not triggered: ${bare} has no triggers`],
		sent: [],
	});
});

test("SOMA_AGENT refuses before anything is read or sent; a blank one is no agent's", async () => {
	expect(await cli(["ci-failed", "x"], { env: { ...ENV, SOMA_AGENT: "card-b" } })).toEqual({
		status: 1,
		out: [],
		err: ["soma trigger: not triggered: an agent soma dispatched cannot fire triggers (SOMA_AGENT=card-b)"],
		sent: [],
	});
	// Not even the arguments: an agent is told it may not trigger, not how to.
	expect((await cli([], { env: { ...ENV, SOMA_AGENT: "card-b" } })).status).toBe(1);
	expect((await cli(["ci-failed", "x"], { env: { ...ENV, SOMA_AGENT: " " } })).status).toBe(0);
});

test("a usage error prints the usage with exit 2 and asks soma nothing", async () => {
	const run = await cli(["CI"]);

	expect(run.status).toBe(2);
	expect(run.out).toEqual([]);
	expect(run.err[0]).toMatch(/^soma trigger: "CI" is not a trigger name: .*\nusage: soma trigger <name> /);
	expect(run.sent).toEqual([]);
});

test("soma unreachable says nothing was triggered; a lost reply says it may run twice; a refusal is told", async () => {
	const unreachable = await cli(["ci-failed", "x"], { reply: new DeferUnreachable("connect ENOENT") });
	expect(unreachable.status).toBe(1);
	expect(unreachable.out).toEqual([]);
	expect(unreachable.err).toEqual([
		"soma trigger: soma is not answering on /data/dev.sqlite.defer.sock (connect ENOENT); nothing was triggered",
	]);

	const lost = await cli(["ci-failed", "x"], { reply: new Error("socket hang up") });
	expect(lost.status).toBe(1);
	expect(lost.err).toEqual([
		`soma trigger: the request went out to /data/dev.sqlite.defer.sock but no reply came back (socket hang up); request ${ID} may already have been admitted, so running the same command again can run it twice.`,
	]);

	const refused = await cli(["ci-failed", "x"], {
		reply: () => ({ accepted: false, reason: 'the config soma started with has no trigger named "ci-failed"' }),
	});
	expect(refused).toMatchObject({
		status: 1,
		out: [],
		err: ['soma trigger: not triggered: the config soma started with has no trigger named "ci-failed"'],
	});
});

test("a config soma cannot read is told with exit 1 and nothing is sent", async () => {
	const broken = join(dir, "broken.json");
	writeFileSync(broken, JSON.stringify({ triggers: { CI: { instruction: "x" } } }));
	const run = await cli(["ci-failed", "x"], { env: { SOMA_CONFIG: broken } });

	expect(run.status).toBe(1);
	expect(run.err).toEqual([expect.stringMatching(/^soma trigger: .*broken\.json: triggers\.CI/)]);
	expect(run.sent).toEqual([]);
});
