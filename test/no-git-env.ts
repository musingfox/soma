// A git hook exports GIT_DIR, GIT_INDEX_FILE and the like, and .githooks/pre-commit runs the suite with them: any git a
// test runs for a temp repo, itself or through the code under test, would act on the repo the hook runs in instead. From
// a linked worktree GIT_DIR is that repo's .git/worktrees/<name>, where a `git init` set core.bare = true in the shared
// .git/config and the release script tests committed onto the worktree's branch. vitest.config.ts runs this file before
// each test file, so no test, and no process a test starts, sees them.
for (const key of Object.keys(process.env)) {
	if (key.startsWith("GIT_")) Reflect.deleteProperty(process.env, key);
}
