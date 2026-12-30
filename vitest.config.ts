import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		// A worktree copy under .claude/worktrees/ holds its own test files; a stale one would fail an unrelated commit.
		// Setting exclude replaces vitest's defaults, so they are spread back in.
		exclude: [...configDefaults.exclude, "**/.claude/worktrees/**"],
		// Most tests start node processes, which take a few times longer on a loaded machine: a fake ACP agent's start went
		// from 109 ms to about 485 ms under 40 CPU burners, and tests of 0.6 to 2.8 s reached 4.3 s (7b9c4a7).
		testTimeout: 15_000,
		// Drops the GIT_ variables a git hook exports before each test file, so that no test's git reaches the hook's repo.
		setupFiles: ["test/no-git-env.ts"],
	},
});
