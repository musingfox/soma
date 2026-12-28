import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, expect, test } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "soma-biome-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("biome ignores a git worktree under .claude/worktrees, whose own biome.json is a nested root", () => {
	copyFileSync(resolve("biome.json"), join(dir, "biome.json"));
	spawnSync("git", ["init", "-q"], { cwd: dir });
	writeFileSync(join(dir, ".gitignore"), "");
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
	const copy = join(dir, ".claude", "worktrees", "probe");
	mkdirSync(copy, { recursive: true });
	copyFileSync(resolve("biome.json"), join(copy, "biome.json"));
	writeFileSync(join(copy, "stale.ts"), "var   x = 1\n");

	const biome = resolve("node_modules/.bin/biome");
	const run = spawnSync(biome, ["check", "."], { cwd: dir, encoding: "utf8" });
	expect(run.stdout + run.stderr).toContain("Checked 2 files");
	expect(run.status).toBe(0);
});
