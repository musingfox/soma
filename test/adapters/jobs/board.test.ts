import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, expect, test } from "vitest";
import { renderJobsBoard } from "../../../src/adapters/jobs/board.ts";

const dir = mkdtempSync(join(tmpdir(), "soma-board-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const BOARD = join(import.meta.dirname, "../../../src/adapters/jobs/soma.jobs.loom");
const jobsPath = join(dir, "soma.sqlite.jobs.json");
const seen = join(dir, "seen");

const entry = (card: string) => ({
	card,
	agent: card,
	sessionId: "s",
	status: "working",
	kind: null,
	outcome: null,
	repo: null,
	created: null,
	updated: "2026-12-04T01:00:00.000Z",
});
const jobs = (count: number) => ({ version: 1, jobs: Array.from({ length: count }, (_, at) => entry(`job-${at}`)) });

/** A stand-in loomc: records where and how it ran, then does what `script` says. */
function loomc(script: string): string {
	const path = join(dir, "loomc");
	writeFileSync(
		path,
		`#!/bin/sh\npwd -P > "${seen}.cwd"\necho "$@" > "${seen}.args"\ncp soma.jobs.loom "${seen}.document"\ncp soma.jobs.mock.json "${seen}.mock"\n${script}\n`,
	);
	chmodSync(path, 0o755);
	return path;
}
const OK = `printf 'PNG!' > out.png\necho '{"ok":true,"width":840,"height":1,"png":"out.png"}'`;
const boards = () => readdirSync(tmpdir()).filter((name) => name.startsWith("soma-jobs-board-"));

let before: string[];
beforeEach(() => {
	before = boards();
	writeFileSync(jobsPath, JSON.stringify(jobs(2)));
});
const leftBehind = () => boards().filter((name) => !before.includes(name));

test("loomc shoots the shipped document, with the jobs in a mock file beside it, and the PNG comes back", async () => {
	const bytes = await renderJobsBoard({ loomc: loomc(OK), jobsPath });

	expect(Buffer.from(bytes).toString()).toBe("PNG!");
	expect(readFileSync(`${seen}.args`, "utf8").trim()).toBe("shot soma.jobs.loom --json out.png");
	expect(readFileSync(`${seen}.document`, "utf8")).toBe(readFileSync(BOARD, "utf8"));
	expect(JSON.parse(readFileSync(`${seen}.mock`, "utf8"))).toEqual({
		width: 420,
		height: 140 + 54 * 2,
		state: { jobs: jobs(2).jobs },
	});
});

test("a board with no jobs is drawn", async () => {
	writeFileSync(jobsPath, JSON.stringify(jobs(0)));

	await renderJobsBoard({ loomc: loomc(OK), jobsPath });

	expect(JSON.parse(readFileSync(`${seen}.mock`, "utf8"))).toMatchObject({ height: 140, state: { jobs: [] } });
});

test("at most 30 jobs are given, and the height stops growing with them", async () => {
	writeFileSync(jobsPath, JSON.stringify(jobs(45)));

	await renderJobsBoard({ loomc: loomc(OK), jobsPath });

	const mock = JSON.parse(readFileSync(`${seen}.mock`, "utf8")) as { height: number; state: { jobs: unknown[] } };
	expect(mock.height).toBe(140 + 54 * 30);
	expect(mock.state.jobs).toHaveLength(30);
});

test("the directory it works in is removed after a success", async () => {
	await renderJobsBoard({ loomc: loomc(OK), jobsPath });

	expect(leftBehind()).toEqual([]);
	expect(existsSync(readFileSync(`${seen}.cwd`, "utf8").trim())).toBe(false);
});

test("loomc reporting ok:false rejects with its reason and leaves no directory", async () => {
	const path = loomc(`echo '{"error":"soma.jobs.loom: syntax error","ok":false}'\nexit 1`);

	await expect(renderJobsBoard({ loomc: path, jobsPath })).rejects.toThrow(
		"loomc failed: soma.jobs.loom: syntax error",
	);
	expect(leftBehind()).toEqual([]);
});

test("ok:false on a zero exit is a failure too", async () => {
	const path = loomc(`echo '{"error":"no screen","ok":false}'`);

	await expect(renderJobsBoard({ loomc: path, jobsPath })).rejects.toThrow("loomc failed: no screen");
});

test("a report that is not JSON, or a PNG that was not written, is a failure", async () => {
	await expect(renderJobsBoard({ loomc: loomc("echo hello"), jobsPath })).rejects.toThrow("loomc failed");
	expect(leftBehind()).toEqual([]);
});

test("a loomc that takes too long is killed, and says so", async () => {
	const path = loomc("exec sleep 30");

	await expect(renderJobsBoard({ loomc: path, jobsPath, timeoutMs: 300 })).rejects.toThrow(
		"loomc timed out after 0.3 s",
	);
	expect(leftBehind()).toEqual([]);
});

test("a loomc that is not there rejects with that, and leaves no directory", async () => {
	await expect(renderJobsBoard({ loomc: join(dir, "absent"), jobsPath })).rejects.toThrow(/loomc failed: .*ENOENT/);
	expect(leftBehind()).toEqual([]);
});

test.each([
	["is missing", undefined, "there is no jobs file"],
	["is not JSON", "{ nope", "the jobs file cannot be read"],
	["has no list of jobs", JSON.stringify({ version: 1 }), "the jobs file has no list of jobs"],
])("a jobs file that %s rejects before loomc runs", async (_name, content, reason) => {
	const path = join(dir, "other.jobs.json");
	rmSync(path, { force: true });
	if (content !== undefined) writeFileSync(path, content);
	rmSync(`${seen}.args`, { force: true });

	await expect(renderJobsBoard({ loomc: loomc(OK), jobsPath: path })).rejects.toThrow(reason);
	expect(existsSync(`${seen}.args`)).toBe(false);
	expect(leftBehind()).toEqual([]);
});
