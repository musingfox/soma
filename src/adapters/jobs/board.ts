import { execFile } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { jobsFile } from "./jobs-file.ts";

/** The board's document, shipped as source: loomc compiles it, a release has no build step. */
const BOARD = fileURLToPath(new URL("./soma.jobs.loom", import.meta.url));
const NAME = "soma.jobs.loom";
// The board draws this many jobs, so it is given no more, and its height follows them.
const MAX_JOBS = 30;
const WIDTH = 420;
const TIMEOUT_MS = 10_000;

export interface JobsBoardOptions {
	/** The `loomc` executable. */
	readonly loomc: string;
	/** The jobs file soma keeps, `<db>.jobs.json`. */
	readonly jobsPath: string;
	/** How long loomc may take before it is killed; 10 s by default. */
	readonly timeoutMs?: number;
}

/** The jobs of the jobs file, or the reason it cannot be drawn. */
function readJobs(path: string): unknown[] {
	let value: unknown;
	try {
		value = jobsFile(path).read();
	} catch (error) {
		throw new Error(`the jobs file cannot be read: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (value === undefined) throw new Error("there is no jobs file");
	const jobs = (value as { jobs?: unknown } | null)?.jobs;
	if (!Array.isArray(jobs)) throw new Error("the jobs file has no list of jobs");
	return jobs;
}

/** The `error` of the failure report loomc printed, if what it printed is one. */
function reported(stdout: string): string | undefined {
	try {
		const { error } = JSON.parse(stdout) as { error?: unknown };
		return typeof error === "string" ? error : undefined;
	} catch {
		return undefined;
	}
}

/** Whether what loomc printed is its one JSON report with `ok: true`. */
function succeeded(stdout: string): boolean {
	try {
		return (JSON.parse(stdout) as { ok?: unknown }).ok === true;
	} catch {
		return false;
	}
}

/**
 * The jobs file drawn as a board: a PNG. The jobs go into a mock file beside a copy of the document in a directory of
 * its own, where `loomc shot` reads them; the directory is removed whichever way it ends. Rejects with the reason when
 * the jobs file cannot be read, or loomc is missing, times out or fails.
 */
export async function renderJobsBoard(options: JobsBoardOptions): Promise<Uint8Array> {
	const timeout = options.timeoutMs ?? TIMEOUT_MS;
	const jobs = readJobs(options.jobsPath).slice(0, MAX_JOBS);
	const dir = await mkdtemp(join(tmpdir(), "soma-jobs-board-"));
	try {
		await copyFile(BOARD, join(dir, NAME));
		await writeFile(
			join(dir, "soma.jobs.mock.json"),
			JSON.stringify({ width: WIDTH, height: 140 + 54 * jobs.length, state: { jobs } }),
		);
		const stdout = await new Promise<string>((resolve, reject) => {
			execFile(
				options.loomc,
				["shot", NAME, "--json", "out.png"],
				{ cwd: dir, timeout, killSignal: "SIGKILL", encoding: "utf8" },
				(error, out) => {
					if (error === null) return resolve(out);
					// loomc says why on stdout; a kill or an executable that is missing says it in the error.
					reject(
						new Error(
							error.killed
								? `loomc timed out after ${timeout / 1000} s`
								: `loomc failed: ${reported(out) ?? error.message}`,
						),
					);
				},
			);
		});
		if (!succeeded(stdout)) throw new Error(`loomc failed: ${reported(stdout) ?? "it reported no success"}`);
		return await readFile(join(dir, "out.png"));
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
