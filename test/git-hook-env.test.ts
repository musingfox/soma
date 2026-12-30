import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, expect, test } from "vitest";

// The suite run as .githooks/pre-commit runs it from a linked worktree: with the GIT_ variables git exports to the hook,
// here pointing at an outer repo of this test's own, so that a leak damages that repo and not the one the test runs in.
// That repo's git is run without this process's GIT_ variables, which a hook may have exported to it as well.
const root = realpathSync(mkdtempSync(join(tmpdir(), "soma-git-hook-env-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();

test("a test that runs git for a temp repo leaves the repo whose hook runs the suite untouched", () => {
	const outer = join(root, "outer");
	git(root, "init", "--quiet", "-b", "main", outer);
	const identity = ["-c", "user.name=t", "-c", "user.email=t@t"];
	git(outer, ...identity, "commit", "--quiet", "--no-verify", "--allow-empty", "-m", "first");
	git(outer, "worktree", "add", "--quiet", "-b", "linked", join(root, "linked"));
	const config = readFileSync(join(outer, ".git", "config"));
	const head = git(outer, "rev-parse", "linked");

	// A test as an unguarded one is written: git with the environment it was given, in a temp repo of its own.
	const probe = join(root, "probe");
	const repo = join(root, "repo");
	mkdirSync(probe);
	mkdirSync(repo);
	writeFileSync(
		join(probe, "probe.test.ts"),
		[
			'import { execFileSync } from "node:child_process";',
			'import { expect, test } from "vitest";',
			'test("probe", () => {',
			`\texecFileSync("git", ["init", "-q"], { cwd: ${JSON.stringify(repo)} });`,
			'\texpect(Object.keys(process.env).filter((key) => key.startsWith("GIT_"))).toEqual([]);',
			"});",
			"",
		].join("\n"),
	);
	const admin = join(outer, ".git", "worktrees", "linked");
	const run = spawnSync(process.execPath, [resolve("node_modules/vitest/vitest.mjs"), "run", "--dir", probe], {
		encoding: "utf8",
		env: { ...env, GIT_DIR: admin, GIT_INDEX_FILE: join(admin, "index"), GIT_PREFIX: "", GIT_EDITOR: ":" },
	});

	expect(readFileSync(join(outer, ".git", "config")).equals(config)).toBe(true);
	expect(git(outer, "rev-parse", "linked")).toBe(head);
	expect(run.status, run.stdout + run.stderr).toBe(0);
});
