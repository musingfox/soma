import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { DeferUnreachable } from "../src/adapters/defer-socket/index.ts";
import { parseNotifyArgs, runNotify } from "../src/notify-cli.ts";
import type { NotifyReply, NotifyRequest } from "../src/ports/notify.ts";

const dir = mkdtempSync(join(tmpdir(), "soma-notify-cli-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const config = join(dir, "dev.json");
writeFileSync(config, JSON.stringify({ db: "/data/dev.sqlite" }));
const ENV = { SOMA_CONFIG: config };

async function cli(args: string[], reply: NotifyReply | Error = { accepted: true }, env: Record<string, string> = ENV) {
	const out: string[] = [];
	const err: string[] = [];
	const sent: { path: string; request: NotifyRequest }[] = [];
	const status = await runNotify(
		args,
		env,
		{ out: (line) => out.push(line), err: (line) => err.push(line) },
		{
			home: "/Users/me",
			send: async (path, request) => {
				sent.push({ path, request });
				if (reply instanceof Error) throw reply;
				return reply;
			},
		},
	);
	return { status, out, err, sent };
}

test("the arguments: --kind defaults to report, both option forms, the words joined", () => {
	expect(parseNotifyArgs(["--class", "outcome", "session", "done"])).toEqual({
		class: "outcome",
		noticeKind: "report",
		content: "session done",
	});
	expect(parseNotifyArgs(["--class=action", "--kind=question", "waits for you"])).toEqual({
		class: "action",
		noticeKind: "question",
		content: "waits for you",
	});
	expect(parseNotifyArgs(["done", "--kind", "report", "--class", "ambient"])).toEqual({
		class: "ambient",
		noticeKind: "report",
		content: "done",
	});
});

test("after --, what follows is the text, options and all", () => {
	expect(parseNotifyArgs(["--class", "outcome", "--", "--kind", "is", "text"])).toEqual({
		class: "outcome",
		noticeKind: "report",
		content: "--kind is text",
	});
	expect(parseNotifyArgs(["--class", "outcome", "ran", "--", "--verbose"])).toEqual({
		class: "outcome",
		noticeKind: "report",
		content: "ran --verbose",
	});
});

test("missing text, a missing or bad class or kind, and an unknown option are errors", () => {
	expect(parseNotifyArgs(["--class", "outcome"])).toEqual({ error: "the text is missing" });
	expect(parseNotifyArgs(["--class", "outcome", "--", "  "])).toEqual({ error: "the text is missing" });
	expect(parseNotifyArgs(["--class", "outcome", ""])).toEqual({ error: "the text is missing" });
	expect(parseNotifyArgs(["done"])).toEqual({ error: "--class is missing" });
	expect(parseNotifyArgs(["done", "--class"])).toEqual({ error: "--class needs a value" });
	expect(parseNotifyArgs(["--class", "outcome", "--kind"])).toEqual({ error: "--kind needs a value" });
	expect(parseNotifyArgs(["--class", "urgent", "done"])).toEqual({
		error: '--class must be one of action, outcome, ambient, not "urgent"',
	});
	expect(parseNotifyArgs(["--class", "outcome", "--kind", "alert", "done"])).toEqual({
		error: '--kind must be one of question, report, not "alert"',
	});
	expect(parseNotifyArgs(["--class", "outcome", "--agent", "a", "done"])).toEqual({ error: "unknown option --agent" });
});

test("an accepted notify prints nothing, exits 0 and sends to the socket soma's config names", async () => {
	const run = await cli(["--class", "action", "--kind", "question", "waits"]);

	expect(run).toEqual({
		status: 0,
		out: [],
		err: [],
		sent: [
			{ path: "/data/dev.sqlite.defer.sock", request: { class: "action", noticeKind: "question", content: "waits" } },
		],
	});
});

test("SOMA_AGENT does not stop a notify and adds no agent; SOMA_SOCKET is not consulted", async () => {
	const run = await cli(
		["--class", "outcome", "done"],
		{ accepted: true },
		{
			...ENV,
			SOMA_AGENT: "card-b",
			SOMA_SOCKET: "/run/other.sock",
		},
	);

	expect(run.status).toBe(0);
	expect(run.sent).toEqual([
		{ path: "/data/dev.sqlite.defer.sock", request: { class: "outcome", noticeKind: "report", content: "done" } },
	]);
});

test("a usage error prints the usage with exit 2 and asks soma nothing", async () => {
	const run = await cli(["--class", "urgent", "done"]);

	expect(run.status).toBe(2);
	expect(run.out).toEqual([]);
	expect(run.err[0]).toMatch(
		/^soma notify: --class must be one of action, outcome, ambient, not "urgent"\nusage: soma notify --class /,
	);
	expect(run.sent).toEqual([]);
});

test("soma's refusal is printed on stderr with exit 1", async () => {
	const run = await cli(["--class", "outcome", "done"], { accepted: false, reason: "soma failed to push it: locked" });

	expect([run.status, run.out, run.err]).toEqual([1, [], ["soma notify: not pushed: soma failed to push it: locked"]]);
});

test("a soma that does not answer says nothing was pushed", async () => {
	const run = await cli(
		["--class", "outcome", "done"],
		new DeferUnreachable("connect ENOENT /data/dev.sqlite.defer.sock"),
	);

	expect(run.status).toBe(1);
	expect(run.err).toEqual([
		"soma notify: soma is not answering on /data/dev.sqlite.defer.sock (connect ENOENT /data/dev.sqlite.defer.sock); nothing was pushed",
	]);
});

test("a request sent with no readable reply says the notice may have been pushed and a rerun may push it twice", async () => {
	const run = await cli(
		["--class", "outcome", "done"],
		new Error("no reply from /data/dev.sqlite.defer.sock in 10000 ms"),
	);

	expect(run.status).toBe(1);
	expect(run.out).toEqual([]);
	expect(run.err).toHaveLength(1);
	expect(run.err[0]).toContain("no reply came back");
	expect(run.err[0]).toContain("the notice may already have been pushed");
	expect(run.err[0]).toContain("push it twice");
});

test("a config that cannot be read is an error, and nothing is sent", async () => {
	const broken = join(dir, "broken.json");
	writeFileSync(broken, "{");
	const run = await cli(["--class", "outcome", "done"], { accepted: true }, { SOMA_CONFIG: broken });

	expect(run.status).toBe(1);
	expect(run.err[0]).toMatch(/^soma notify: /);
	expect(run.sent).toEqual([]);
});
