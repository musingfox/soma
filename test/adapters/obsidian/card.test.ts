import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createCard, readCard } from "../../../src/adapters/obsidian/card.ts";

const dir = mkdtempSync(join(tmpdir(), "soma-card-"));
const repo = join(dir, "repo");
const state = join(dir, "state");
const path = "pm/soma/tasks/fox.md";
const template = "---\ntitle:\n---\n## Description\n\nTEMPLATE\n\n## Notes\nAFTER\n";
const savedPath = process.env.PATH;

/**
 * A stand-in for the obsidian CLI found on PATH. It keeps one card in `state/card`, counts its calls in `state/calls`,
 * and writes the `content=` of the last create to `state/content`, byte for byte.
 */
beforeAll(() => {
	mkdirSync(repo);
	mkdirSync(state);
	mkdirSync(join(dir, "bin"));
	writeFileSync(join(repo, ".obsidian.yaml"), "vault: v\npm:\n  project: soma\n");
	writeFileSync(join(dir, "template"), template);
	const bin = join(dir, "bin", "obsidian");
	writeFileSync(
		bin,
		`#!/bin/sh
echo call >> "${state}/calls"
if [ -f "${state}/hang" ]; then exec sleep 5; fi
if [ -f "${state}/silent" ]; then exit 0; fi
case "$2" in
  read)
    if [ -f "${state}/card" ]; then cat "${state}/card"; else printf 'Error: File not found.'; fi ;;
  create)
    for a in "$@"; do case "$a" in content=*) printf '%s' "\${a#content=}" > "${state}/content"; cp "${state}/content" "${state}/card"; exit 0 ;; esac; done
    cp "${dir}/template" "${state}/card"
    printf 'Created: ${path}\\n' ;;
esac
`,
	);
	chmodSync(bin, 0o755);
	process.env.PATH = `${join(dir, "bin")}:${savedPath}`;
});
afterAll(() => {
	process.env.PATH = savedPath;
	rmSync(dir, { recursive: true, force: true });
});

const reset = () => {
	for (const f of ["card", "calls", "content", "hang", "silent"]) rmSync(join(state, f), { force: true });
};
const calls = () =>
	existsSync(join(state, "calls")) ? readFileSync(join(state, "calls"), "utf8").split("\n").length - 1 : 0;

test.each(["echo $$ done", "a $& b", "x $' y", "$` and $1 and $<n>"])("body %j is written as it is", async (body) => {
	reset();
	expect(await createCard(repo, "fox", { title: "Fox", body })).toBe(true);
	expect(readFileSync(join(state, "content"), "utf8")).toBe(
		"---\ntitle:\n---\n## Description\n\n" + body + "\n\n" + "TEMPLATE\n\n## Notes\nAFTER\n",
	);
});

test.each([
	["body", { title: "Fox", body: "run a\\nb" }],
	["body tab", { title: "Fox", body: "a\\tb" }],
	["title", { title: "C:\\new", body: "fine" }],
])("a %s holding a backslash escape is refused before the CLI runs", async (_name, card) => {
	reset();
	await expect(createCard(repo, "fox", card)).rejects.toThrow("backslash followed by n or t");
	expect(calls()).toBe(0);
});

test("a read the CLI never answers is refused at the timeout", async () => {
	reset();
	writeFileSync(join(state, "hang"), "");
	const started = Date.now();
	await expect(readCard(repo, "fox", 200)).rejects.toThrow();
	expect(Date.now() - started).toBeLessThan(3000);
});

test("a read the CLI answers with nothing is refused as no answer", async () => {
	reset();
	writeFileSync(join(state, "silent"), "");
	await expect(readCard(repo, "fox")).rejects.toThrow("obsidian read: no answer");
});
