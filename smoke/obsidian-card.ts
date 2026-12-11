// Card smoke on the real obsidian CLI, which needs the Obsidian app running: createCard and readCard
// (src/adapters/obsidian/card.ts) against the vault <repo>/.obsidian.yaml names, under the scratch project soma-smoke:
//   1. createCard of a fresh card returns true, and the note read back holds the title and project properties and the
//      body under Description;
//   2. a second createCard of the same name returns false and makes no "<card> 1.md";
//   3. readCard of a card that does not exist throws.
// <repo>/.obsidian.yaml is only read: the cards go through a temp directory whose own .obsidian.yaml names the vault and
// `pm.project: soma-smoke`, so every note made is under pm/soma-smoke/. At the end the notes it made are deleted
// permanently and the pm/soma-smoke folders removed when empty, through the CLI only.
//   node smoke/obsidian-card.ts <repo>
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createCard, readCard } from "../src/adapters/obsidian/card.ts";

const PROJECT = "soma-smoke";
const FOLDER = `pm/${PROJECT}`;
const sh = promisify(execFile);
const log = (step: string, value: unknown) => console.log(`${step.padEnd(10)} ${JSON.stringify(value)}`);

function check(ok: boolean, message: string): void {
	if (!ok) throw new Error(message);
}

const repo = process.argv[2];
if (repo === undefined) throw new Error("usage: obsidian-card.ts <repo>");
const vault = /^vault:\s*(\S+)/m.exec(await readFile(join(repo, ".obsidian.yaml"), "utf8"))?.[1];
if (vault === undefined) throw new Error(`${repo}/.obsidian.yaml names no vault`);
const obsidian = async (...args: string[]) => (await sh("obsidian", [`vault=${vault}`, ...args])).stdout;
const exists = async (path: string) => (await obsidian("file", `path=${path}`)).startsWith(`path\t${path}\n`);

const card = `smoke-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
const path = `${FOLDER}/tasks/${card}.md`;
const duplicate = `${FOLDER}/tasks/${card} 1.md`;
const title = `soma card smoke ${card}`;
const body = "Written by smoke/obsidian-card.ts and deleted when it ends.";
const directory = await mkdtemp(join(tmpdir(), "soma-obsidian-card-"));
try {
	await writeFile(join(directory, ".obsidian.yaml"), `vault: ${vault}\n\npm:\n  project: ${PROJECT}\n`);
	check(!(await exists(path)), `${path} exists before the smoke`);

	check((await createCard(directory, card, { title, body })) === true, "createCard of a fresh card returned false");
	const note = await readCard(directory, card);
	const [, front = ""] = /^---\n([\s\S]*?)\n---\n/.exec(note) ?? [];
	check(new RegExp(`^title: "?${title}"?$`, "m").test(front), `no title property in ${JSON.stringify(note)}`);
	check(new RegExp(`^project: "?${PROJECT}"?$`, "m").test(front), `no project property in ${JSON.stringify(note)}`);
	check(note.includes(`## Description\n\n${body}\n`), `the body is not under Description in ${JSON.stringify(note)}`);
	log("1 create", { path, note });

	check(
		(await createCard(directory, card, { title: "again", body: "again" })) === false,
		"a second createCard returned true",
	);
	check(!(await exists(duplicate)), `the second createCard made ${duplicate}`);
	check((await readCard(directory, card)) === note, "the second createCard changed the note");
	log("2 again", { created: false, duplicate: false });

	const missing = `${card}-missing`;
	const error = await readCard(directory, missing).then(
		() => undefined,
		(thrown: unknown) => String(thrown),
	);
	check(error !== undefined, `readCard of ${missing} did not throw`);
	log("3 missing", { error });
	console.log("PASS");
} finally {
	for (const made of [path, duplicate])
		if (await exists(made))
			log("cleanup", { deleted: made, answer: (await obsidian("delete", `path=${made}`, "permanent")).trim() });
	// Only these two folders go, and only when the adapter lists nothing in them. A delete without recursion, the vault's
	// or the adapter's, fails on any folder with EISDIR, so the folder found empty is removed with it.
	const folders = JSON.stringify([`${FOLDER}/tasks`, FOLDER]);
	const removed = await obsidian(
		"eval",
		`code=(async () => { const removed = []; for (const path of ${folders}) { if (!(await app.vault.adapter.exists(path))) continue; const listed = await app.vault.adapter.list(path); if (listed.files.length + listed.folders.length > 0) continue; await app.vault.adapter.rmdir(path, true); removed.push(path); } return JSON.stringify(removed); })()`,
	);
	log("cleanup", { folders: removed.trim(), left: (await obsidian("folder", `path=${FOLDER}`)).trim() });
	await rm(directory, { recursive: true, force: true });
}
