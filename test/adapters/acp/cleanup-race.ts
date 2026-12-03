// A reproduction, run by hand, of the cleanUp that failed once with ENOTEMPTY after agent-port.test.ts's "a dormant
// agent whose wake is refused for Code Mode wakes with Code Mode on, and the prompt reaches it once":
//   node test/adapters/acp/cleanup-race.ts [FAKE_ACP_CLI_UP_MS]
// It runs that test's steps, then cleanUp as afterEach does, then waits for the fake Claude CLI under the woken agent to
// exit. port.stop SIGTERMs the agent and returns without waiting for that CLI, so one whose start is not over by then
// writes $FAKE_ACP_PROJECTS/cli, under the temp directory, after stop returned: while cleanUp's rm runs (ENOTEMPTY) or
// after it (the directory made again). It prints what cleanUp threw, the CLI's pid, and every file left, then exits 1
// when cleanUp threw or left any. Unset, the CLI is up about 10 ms before cleanUp; on the idle Mac it was found on, 12 to 14 ms
// more lands its write inside rm, as the ENOTEMPTY of the full suite did, and 16 ms or more, the default 300 included,
// leaves projects/cli every run. A stop that waits for the agent's children, as release does, exits 0 at every delay.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { cleanUp, codeModeOff, harness, sleep } from "./fake.ts";

const up = process.argv[2] ?? "300";
const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

const first = await harness({ cap: 8 });
await first.start("card-a");
await first.until("idle");
const ran = first.events.length;
await first.port.prompt("card-a", "hello card-a");
await first.until("done", ran);
await first.end();

const second = await harness({
	cwd: first.cwd,
	fake: { FAKE_ACP_CODE_MODE: codeModeOff, FAKE_ACP_CLI: "1000", FAKE_ACP_CLI_UP_MS: up },
});
const from = second.events.length;
await second.port.prompt("card-a", "RECALL");
await second.until("done", from);

const directory = join(first.cwd, "..");
const pids = (await readFile(join(directory, `pids-${second.instance}`), "utf8")).trim().split("\n");
// The agent that woke with Code Mode on, the last one spawned, and the one child it has: the fake CLI.
const agent = Number(pids.at(-1)?.split(" ")[1]);
const cli = Number(execFileSync("pgrep", ["-P", String(agent)], { encoding: "utf8" }).trim());
const cliFile = join(directory, "projects", "cli");
const upAtStop = (await readFile(cliFile, "utf8").catch(() => "")).split("\n").includes(String(cli));
console.log(`FAKE_ACP_CLI_UP_MS=${up}: woken agent ${agent}, its CLI ${cli}, CLI up before cleanUp: ${upAtStop}`);

const thrown = await cleanUp().then(
	() => undefined,
	(error: Error) => error,
);
console.log(`cleanUp: ${thrown === undefined ? "resolved" : `threw ${thrown.message}`}`);
console.log(`after cleanUp: agent alive ${alive(agent)}, CLI alive ${alive(cli)}`);
for (const deadline = Date.now() + Number(up) + 3_000; alive(cli) && Date.now() < deadline; ) await sleep(10);

const left = existsSync(directory)
	? (await readdir(directory, { recursive: true, withFileTypes: true }))
			.filter((entry) => entry.isFile())
			.map((entry) => relative(directory, join(entry.parentPath, entry.name)))
	: [];
console.log(`left under ${directory}: ${left.length === 0 ? "nothing" : left.join(", ")}`);
if (left.includes(join("projects", "cli"))) {
	const writers = (await readFile(cliFile, "utf8")).trim().split("\n");
	console.log(`projects/cli holds ${writers.join(", ")}: ${writers.includes(String(cli)) ? "the CLI" : "not the CLI"}`);
}
await rm(directory, { recursive: true, force: true });
process.exit(thrown === undefined && left.length === 0 ? 0 : 1);
