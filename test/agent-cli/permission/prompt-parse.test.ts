// Ported from musingfox/cc-mobile server/herdr/permission/prompt-parse.test.ts @ d9f0690.
/**
 * BlockedPromptParse — the permission prompt on screen becomes structured data.
 *
 * Both fixtures are verbatim `pane.read` captures from the live probe
 * (2026-08-02): `blocked-bash-prompt.txt` is the tail of a pane herdr reported
 * as `blocked`, `trust-dialog.txt` is claude's first-run folder-trust dialog —
 * which herdr reports as `idle` and where a keystroke means something else
 * entirely.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { parseBlockedPrompt } from "../../../src/agent-cli/permission/prompt-parse.ts";

const FIXTURES = join(import.meta.dirname, "fixtures");
const bashPrompt = readFileSync(join(FIXTURES, "blocked-bash-prompt.txt"), "utf8");
const trustDialog = readFileSync(join(FIXTURES, "trust-dialog.txt"), "utf8");

describe("BlockedPromptParse", () => {
	test("parses the live Bash prompt into label, argument, description and 3 options", () => {
		const parsed = parseBlockedPrompt({ text: bashPrompt });

		expect(parsed).not.toBeNull();
		// A tool gate, not a question: what the caller keys its timeout policy on.
		expect(parsed?.promptKind).toBe("permission");
		expect(parsed?.toolLabel).toBe("Bash command");
		expect(parsed?.argumentText).toBe("touch /private/tmp/wk-0802-JmBO/probe/cwd/canary2.txt");
		expect(parsed?.description).toBe("Create empty canary2.txt file");
		expect(parsed?.options).toEqual([
			{ id: "1", label: "Yes", keystroke: "1" },
			{
				id: "2",
				label: "Yes, and always allow access to cwd/ from this project",
				keystroke: "2",
			},
			{ id: "3", label: "No", keystroke: "3" },
		]);
	});

	test("a two-option prompt yields two options, not a padded three", () => {
		const twoOptions = bashPrompt
			.replace(" ❯ 1. Yes\n   2. Yes, and always allow access to cwd/ from this project\n", "")
			.replace("   3. No", " ❯ 1. Yes\n   2. No");

		const parsed = parseBlockedPrompt({ text: twoOptions });

		expect(parsed?.options.map((option) => option.label)).toEqual(["Yes", "No"]);
	});

	test("a screen with no proceed marker is not a permission prompt", () => {
		const parsed = parseBlockedPrompt({ text: "❯ ready\n\n  nothing pending here\n" });

		expect(parsed).toBeNull();
	});

	test("the first-run trust dialog parses as null, never as a prompt", () => {
		// It draws a rule and numbered options exactly like a permission prompt.
		// Answering it is destructive: option 2 is "No, exit" and `esc` kills claude.
		expect(trustDialog).toContain("1. Yes, I trust this folder");
		expect(parseBlockedPrompt({ text: trustDialog })).toBeNull();
	});

	test("the same prompt fingerprints identically; a different argument does not", () => {
		const first = parseBlockedPrompt({ text: bashPrompt });
		const again = parseBlockedPrompt({ text: bashPrompt });
		const other = parseBlockedPrompt({
			text: bashPrompt
				.replace("canary2.txt file", "canary9.txt file")
				.replace("cwd/canary2.txt\n", "cwd/canary9.txt\n"),
		});

		expect(first?.fingerprint).toBe(again?.fingerprint as string);
		expect(other?.fingerprint).not.toBe(first?.fingerprint as string);
	});

	test("a live spinner above the prompt does not change the fingerprint", () => {
		// The surrounding screen ticks ("Brewed for 18s") while the same question
		// stays up; fingerprinting the raw body would make every answer look stale.
		const later = bashPrompt.replace("Cooked for 17s", "Cooked for 41s");

		expect(parseBlockedPrompt({ text: later })?.fingerprint).toBe(
			parseBlockedPrompt({ text: bashPrompt })?.fingerprint as string,
		);
	});

	test("a prompt whose option lines are unreadable still parses, with no options", () => {
		const noOptions = bashPrompt.replace(/^\s*(?:❯\s*)?\d+\..*$/gm, "   ???");

		const parsed = parseBlockedPrompt({ text: noOptions });

		expect(parsed).not.toBeNull();
		expect(parsed?.options).toEqual([]);
	});
});

describe("BlockedPromptParse with a long command", () => {
	const bashPrompt302 = readFileSync(join(FIXTURES, "claude-bash-prompt-2.1.302.txt"), "utf8");
	const extra = Array.from({ length: 14 }, (_, i) => `echo step-${i + 1}`);

	// Each variant swaps the fixture's one-line command for a 15-line one.
	const variants = [
		{
			name: "older screen",
			screen: (first: string) =>
				bashPrompt.replace(
					"   touch /private/tmp/wk-0802-JmBO/probe/cwd/canary2.txt",
					[first, ...extra].map((line) => `   ${line}`).join("\n"),
				),
			first: "touch /private/tmp/wk-0802-JmBO/probe/cwd/canary2.txt",
		},
		{
			name: "2.1.302 screen",
			screen: (first: string) =>
				bashPrompt302.replace("\n touch canary.txt\n", `\n${[first, ...extra].map((line) => ` ${line}`).join("\n")}\n`),
			first: "touch canary.txt",
		},
	];

	for (const { name, screen, first } of variants) {
		test(`${name}: the tool name and every command line survive`, () => {
			const parsed = parseBlockedPrompt({ text: screen(first) });

			expect(parsed?.toolLabel).toBe("Bash command");
			for (const line of [first, ...extra]) expect(parsed?.argumentText).toContain(line);
		});

		test(`${name}: changing only the first command line changes the fingerprint`, () => {
			const original = parseBlockedPrompt({ text: screen(first) });
			const swapped = parseBlockedPrompt({ text: screen("rm -rf /tmp/other") });

			expect(original?.fingerprint).toBeDefined();
			expect(swapped?.fingerprint).not.toBe(original?.fingerprint);
		});
	}
});
