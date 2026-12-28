import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const soma = join(root, "bin", "soma");

describe("bin/soma", () => {
	let fake: string;

	beforeEach(() => {
		fake = mkdtempSync(join(tmpdir(), "soma-bin-"));
		// A fake node that prints one argument per line, then its working directory.
		writeFileSync(join(fake, "node"), '#!/bin/sh\nfor a in "$@"; do echo "arg:$a"; done\necho "cwd:$(pwd -P)"\n');
		chmodSync(join(fake, "node"), 0o755);
	});

	afterEach(() => {
		rmSync(fake, { recursive: true, force: true });
	});

	it("starts soma with the absolute path of main.ts, from the release root", () => {
		const out = execFileSync(soma, [], {
			env: { ...process.env, PATH: `${fake}:${process.env.PATH}` },
			encoding: "utf8",
		});
		const lines = out.trim().split("\n");
		const args = lines.filter((l) => l.startsWith("arg:")).map((l) => l.slice(4));
		const cwd = lines.find((l) => l.startsWith("cwd:"))?.slice(4);
		expect(args).toHaveLength(1);
		expect(args[0]).toMatch(/^\/.*\/src\/main\.ts$/);
		expect(cwd).toBe(execFileSync("sh", ["-c", `cd "${root}" && pwd -P`], { encoding: "utf8" }).trim());
	});
});
