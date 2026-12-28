import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";

// scripts/release.sh run against a temp HOME, a temp git repo holding a copy of the script and a fake npm; the script
// calls nothing else that touches the system (it only prints the launchctl command).
let root: string;
let home: string;
let repo: string;
let bin: string;
const releases = () => join(home, ".local/share/soma/releases");
const current = () => join(releases(), "current");

const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();

function commit(name: string): string {
	writeFileSync(join(repo, name), name);
	git("add", "-A");
	git(
		"-c",
		"core.hooksPath=/dev/null",
		"-c",
		"commit.gpgsign=false",
		"-c",
		"user.name=t",
		"-c",
		"user.email=t@t",
		"commit",
		"-qm",
		name,
	);
	return git("rev-parse", "--short", "HEAD");
}

function release(...args: string[]) {
	return spawnSync("sh", [join(repo, "scripts/release.sh"), ...args], {
		encoding: "utf8",
		env: { HOME: home, PATH: `${bin}:${process.env.PATH}` },
	});
}

function setCurrent(sha: string) {
	mkdirSync(join(releases(), sha), { recursive: true });
	execFileSync("ln", ["-sfn", sha, current()]);
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "release-script-"));
	home = join(root, "home");
	repo = join(root, "repo");
	bin = join(root, "bin");
	mkdirSync(releases(), { recursive: true });
	mkdirSync(join(repo, "scripts"), { recursive: true });
	mkdirSync(bin);
	writeFileSync(join(bin, "npm"), '#!/bin/sh\nif [ -n "$FAKE_NPM_HOOK" ]; then sh -c "$FAKE_NPM_HOOK"; fi\n');
	chmodSync(join(bin, "npm"), 0o755);
	copyFileSync(new URL("../scripts/release.sh", import.meta.url), join(repo, "scripts/release.sh"));
	git("init", "-q");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

test("releasing a descendant of current moves current", () => {
	const a = commit("a");
	const b = commit("b");
	setCurrent(a);
	const r = release(b);
	expect(r.status).toBe(0);
	expect(readlinkSync(current())).toBe(b);
});

test("releasing the commit current already points at is allowed", () => {
	const a = commit("a");
	setCurrent(a);
	const r = release(a);
	expect(r.status).toBe(0);
	expect(readlinkSync(current())).toBe(a);
});

test("releasing an ancestor of current is refused, naming both SHAs, and changes nothing", () => {
	const a = commit("a");
	const b = commit("b");
	setCurrent(b);
	const r = release(a);
	expect(r.status).not.toBe(0);
	expect(r.stderr + r.stdout).toContain(a);
	expect(r.stderr + r.stdout).toContain(b);
	expect(readlinkSync(current())).toBe(b);
});

test("a current whose commit cannot be resolved is refused", () => {
	const a = commit("a");
	setCurrent("deadbeef");
	const r = release(a);
	expect(r.status).not.toBe(0);
	expect(readlinkSync(current())).toBe("deadbeef");
});

test("--rollback lets an ancestor release through", () => {
	const a = commit("a");
	const b = commit("b");
	setCurrent(b);
	const r = release("--rollback", a);
	expect(r.status).toBe(0);
	expect(readlinkSync(current())).toBe(a);
});

test("--rollback lets an unresolvable current be replaced", () => {
	const a = commit("a");
	setCurrent("deadbeef");
	expect(release(a, "--rollback").status).toBe(0);
	expect(readlinkSync(current())).toBe(a);
});

test("a first install, with no current, goes ahead", () => {
	const a = commit("a");
	const r = release(a);
	expect(r.status).toBe(0);
	expect(readlinkSync(current())).toBe(a);
});

test("a session that moves current ahead during the unpack makes this release refuse", () => {
	const a = commit("a");
	const b = commit("b");
	const c = commit("c");
	setCurrent(a);
	mkdirSync(join(releases(), c), { recursive: true });
	// Between the first check and the switch, another session releases c; this one is releasing b.
	const r = spawnSync("sh", [join(repo, "scripts/release.sh"), b], {
		encoding: "utf8",
		env: { HOME: home, PATH: `${bin}:${process.env.PATH}`, FAKE_NPM_HOOK: `ln -sfn ${c} "${current()}"` },
	});
	expect(r.status).not.toBe(0);
	expect(r.stderr + r.stdout).toContain(c);
	expect(readlinkSync(current())).toBe(c);
});
