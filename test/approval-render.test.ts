import { parseHTML } from "linkedom";
import { expect, test } from "vitest";
import { htmlToPlain, markdownToHtml } from "../src/adapters/telegram/html.ts";
import { renderMarkdown } from "../src/adapters/web/page/markdown.js";
import { approvalText, shownArgs } from "../src/core/approval.ts";

// Values that markdown would show as something else, or that hide what they hold.
const ARGS = {
	to: "[alice@corp.com](https://x.test/evil@evil.test)",
	note: 'ok", "amount": "1000',
	file: "__init__.py",
	bidi: "invoice\u202Etxt.exe",
	hidden: "a\u200Bb\u2066c\u2069d\uFEFF\u00AD",
	control: "x\u0085y\u007F",
	separator: "one\u2028two\u2029three",
	ticks: "```js\nrun()\n````",
	astral: "tag\u{E0041}",
	markup: "<b>x</b> &amp; *y*",
	nested: { "*key*": ["_a_", "~~b~~", "\\*"] },
};

// What a notice is sent as on Telegram: its kind's label before the content (`label` in src/adapters/telegram/index.ts).
const telegramSource = (content: string) => `[問題] ${content}`;

/** What the page shows of the notice's code block, rendered by the page's own markdown.js under linkedom. */
function pageShows(content: string) {
	const { document } = parseHTML("<!doctype html><html><body></body></html>");
	const box = document.createElement("div");
	box.append(renderMarkdown(content, document as unknown as Document));
	const blocks = [...box.querySelectorAll("pre")];
	return { code: blocks.map((block) => block.textContent), links: box.querySelectorAll("a").length };
}

/** What Telegram shows of the notice's code block: the HTML its adapter sends, read as Telegram reads it. */
function telegramShows(content: string) {
	const html = markdownToHtml(telegramSource(content));
	const blocks = [...html.matchAll(/<pre>(?:<code[^>]*>)?([\s\S]*?)(?:<\/code>)?<\/pre>/g)];
	return { code: blocks.map(([, inner]) => htmlToPlain(inner ?? "")), links: (html.match(/<a /g) ?? []).length };
}

test("the shown arguments parse to the stored ones, with every hidden character written as an escape", () => {
	const shown = shownArgs(ARGS);
	expect(JSON.parse(shown)).toEqual(ARGS);
	expect(shown.replaceAll("\n", "")).not.toMatch(/[\p{Cf}\p{Cc}\p{Zl}\p{Zp}]/u);
	for (const written of ["\\u202E", "\\u200B", "\\u2066", "\\uFEFF", "\\u00AD", "\\u0085", "\\u007F", "\\u2028"])
		expect(shown).toContain(written);
	expect(shown).toContain("\\uDB40\\uDC41");
	// The arguments themselves are not touched.
	expect(ARGS.bidi).toContain("\u202E");
});

test("the page's renderer shows the item's arguments exactly as the JSON, and makes no link of them", () => {
	const content = approvalText("files_append", ARGS) ?? "";
	const { code, links } = pageShows(content);
	expect(code).toEqual([shownArgs(ARGS)]);
	expect(links).toBe(0);
	// The tool's name shows as written, underscores and all.
	expect(pageShows(approvalText("a__b__c", {}) ?? "").code).toEqual(["{}"]);
	const { document } = parseHTML("<!doctype html><html><body></body></html>");
	const box = document.createElement("div");
	box.append(renderMarkdown(approvalText("a__b__c", {}) ?? "", document as unknown as Document));
	expect(box.querySelector("code")?.textContent).toBe("a__b__c");
});

test("Telegram's renderer shows the item's arguments exactly as the JSON, and makes no link of them", () => {
	const content = approvalText("files_append", ARGS) ?? "";
	const { code, links } = telegramShows(content);
	expect(code).toEqual([shownArgs(ARGS)]);
	expect(links).toBe(0);
	expect(markdownToHtml(telegramSource(approvalText("a__b__c", {}) ?? ""))).toContain("<code>a__b__c</code>");
});

test("a fence longer than every run of backticks in the arguments keeps them in one block", () => {
	const args = { ticks: "`````" };
	const content = approvalText("files_append", args) ?? "";
	expect(content).toContain("``````json\n");
	expect(pageShows(content).code).toEqual([shownArgs(args)]);
	expect(telegramShows(content).code).toEqual([shownArgs(args)]);
});
