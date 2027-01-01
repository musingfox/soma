import type { JsonObject } from "@earendil-works/pi-durable";
import { parseHTML } from "linkedom";
import { expect, test } from "vitest";
import { markdownToHtml } from "../src/adapters/telegram/html.ts";
import { renderMarkdown } from "../src/adapters/web/page/markdown.js";
import { APPROVAL_CHARS, approvalText, fenced, shownDetails } from "../src/core/approval.ts";

// What a notice is sent as on Telegram: its kind's label before the content (`label` in src/adapters/telegram/index.ts).
const telegramSource = (content: string) => `[問題] ${content}`;

/*
 * Both renderers read back as one outline of what the human sees: blocks apart by a blank line, a quote's line after
 * `> `, a list item after `• ` and two spaces a level, a code span's text between `⟨` and `⟩`, each line of a code
 * block after `│` under its item, and any other markup as its tag, so a link or emphasis shows.
 */

type Shown = { nodeType: number; nodeName: string; textContent: string | null; childNodes: Iterable<Shown> };

const BLOCKS = new Set(["P", "UL", "OL", "PRE", "BLOCKQUOTE"]);

function inlineOf(nodes: readonly Shown[]): string {
	return nodes
		.map((node) => {
			if (node.nodeType === 3) return node.textContent ?? "";
			if (node.nodeName === "CODE") return `⟨${node.textContent}⟩`;
			if (node.nodeName === "BR") return "\n";
			const tag = node.nodeName.toLowerCase();
			return `<${tag}>${inlineOf([...node.childNodes])}</${tag}>`;
		})
		.join("");
}

const preLines = (node: Shown, indent: string) =>
	(node.textContent ?? "").split("\n").map((line) => `${indent}│${line}`);

function itemLines(item: Shown, indent: string): string[] {
	const children = [...item.childNodes];
	const lines = [`${indent}• ${inlineOf(children.filter((child) => !BLOCKS.has(child.nodeName)))}`];
	for (const child of children.filter((each) => BLOCKS.has(each.nodeName))) {
		if (child.nodeName === "PRE") lines.push(...preLines(child, `${indent}  `));
		else if (child.nodeName === "UL")
			for (const sub of [...child.childNodes]) lines.push(...itemLines(sub, `${indent}  `));
		else lines.push(`${indent}  <${child.nodeName.toLowerCase()}>`);
	}
	return lines;
}

/** What the page shows of `content`, rendered by the page's own markdown.js under linkedom. */
function pageShows(content: string) {
	const { document } = parseHTML("<!doctype html><html><body></body></html>");
	const box = document.createElement("div");
	box.append(renderMarkdown(content, document as unknown as Document));
	const blocks = [...(box.childNodes as unknown as Iterable<Shown>)].map((node) => {
		if (node.nodeName === "P") return inlineOf([...node.childNodes]);
		if (node.nodeName === "BLOCKQUOTE")
			return [...node.childNodes].map((child) => `> ${inlineOf([...child.childNodes])}`).join("\n");
		if (node.nodeName === "UL") return [...node.childNodes].flatMap((item) => itemLines(item, "")).join("\n");
		if (node.nodeName === "PRE") return preLines(node, "").join("\n");
		return `<${node.nodeName.toLowerCase()}>`;
	});
	return { outline: blocks.join("\n\n"), links: box.querySelectorAll("a").length };
}

const fromHtml = (html: string) => html.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");

/** What Telegram shows of `content` by the adapter's fallback: the HTML `markdownToHtml` sends, read as Telegram does. */
function telegramShows(content: string) {
	const html = markdownToHtml(telegramSource(content));
	const outline = html
		.replace(/^\[問題\] /, "")
		.replace(
			/(^|\n)( *)<pre>(?:<code[^>]*>)?([\s\S]*?)(?:<\/code>)?<\/pre>|<code>([\s\S]*?)<\/code>|<blockquote>|<\/blockquote>|&(?:amp|lt|gt);/g,
			(whole, start?: string, indent?: string, pre?: string, code?: string) => {
				if (pre !== undefined)
					return `${start}${fromHtml(pre)
						.split("\n")
						.map((line) => `${indent}│${line}`)
						.join("\n")}`;
				if (code !== undefined) return `⟨${fromHtml(code)}⟩`;
				if (whole === "<blockquote>") return "> ";
				if (whole === "</blockquote>") return "";
				return fromHtml(whole);
			},
		);
	return { outline, links: (html.match(/<a /g) ?? []).length };
}

/** `content`'s outline, checked to be the same through both renderers, and that neither made a link of it. */
function shows(content: string): string {
	const page = pageShows(content);
	const telegram = telegramShows(content);
	expect(page.links).toBe(0);
	expect(telegram.links).toBe(0);
	expect(telegram.outline).toBe(page.outline);
	return page.outline;
}

/** The outline of the details alone: the blocks between the tool's line and the closing line. */
const detailsShown = (args: JsonObject) =>
	shows(approvalText("files_append", args) ?? "")
		.split("\n\n")
		.slice(2, -1)
		.join("\n\n");

test("the call the human saw on 2027-01-01 reads as a sentence, then one line a field, then the closing line, on both renderers", () => {
	const args = {
		action: "create",
		summary: "soma 測試",
		start_time: "2027-01-03T15:00:00+08:00",
		end_time: "2027-01-03T16:00:00+08:00",
		timezone: "Asia/Taipei",
	};
	const content = approvalText("google_manage_event", args, "建立行程「soma 測試」，1 月 3 日（日）15:00 到 16:00。");
	expect(content).toBe(
		[
			"soma 要你核准一個動作：",
			"> `建立行程「soma 測試」，1 月 3 日（日）15:00 到 16:00。`",
			"實際會執行的內容（工具 `google_manage_event`）：",
			[
				"- `action`：`create`",
				"- `summary`：`soma 測試`",
				"- `start_time`：`2027-01-03（日）15:00 +08:00`",
				"- `end_time`：`2027-01-03（日）16:00 +08:00`",
				"- `timezone`：`Asia/Taipei`",
			].join("\n"),
			"按「允許」才會照上面的內容執行一次，按「拒絕」不執行。說明是 soma 寫的，和明細不一致時以明細為準。",
		].join("\n\n"),
	);
	expect(shows(content ?? "")).toBe(
		[
			"soma 要你核准一個動作：",
			"> ⟨建立行程「soma 測試」，1 月 3 日（日）15:00 到 16:00。⟩",
			"實際會執行的內容（工具 ⟨google_manage_event⟩）：",
			[
				"• ⟨action⟩：⟨create⟩",
				"• ⟨summary⟩：⟨soma 測試⟩",
				"• ⟨start_time⟩：⟨2027-01-03（日）15:00 +08:00⟩",
				"• ⟨end_time⟩：⟨2027-01-03（日）16:00 +08:00⟩",
				"• ⟨timezone⟩：⟨Asia/Taipei⟩",
			].join("\n"),
			"按「允許」才會照上面的內容執行一次，按「拒絕」不執行。說明是 soma 寫的，和明細不一致時以明細為準。",
		].join("\n\n"),
	);
	// A tool built without the sentence shows the details only, and its closing line does not speak of one.
	expect(shows(approvalText("google_manage_event", { action: "create" }) ?? "")).toBe(
		[
			"soma 要你核准一個動作：",
			"實際會執行的內容（工具 ⟨google_manage_event⟩）：",
			"• ⟨action⟩：⟨create⟩",
			"按「允許」才會照上面的內容執行一次，按「拒絕」不執行。",
		].join("\n\n"),
	);
});

test("values markdown would show as something else, or that hide what they hold, show whole as one field each, and make no link", () => {
	const args = {
		to: "[alice@corp.com](https://x.test/evil@evil.test)",
		note: 'ok", "amount": "1000',
		escaped: 'a\\", "b": "c',
		file: "__init__.py",
		bare: "evil.test @name www.evil.test",
		bidi: "invoice\u202Etxt.exe",
		hidden: "a\u200Bb\u2066c\u2069d\uFEFF\u00AD",
		control: "x\u0085y\u007F\tz\r",
		separator: "one\u2028two\u2029three",
		astral: "tag\u{E0041}",
		mark: "⟦U+202E⟧ \\u202E",
		ticks: "a`b``c",
		edges: "`x`",
		spaced: " x ",
		markup: "<b>x</b> &amp; *y* | z",
	};
	expect(detailsShown(args)).toBe(
		[
			"• ⟨to⟩：⟨[alice@corp.com](https://x.test/evil@evil.test)⟩",
			'• ⟨note⟩：⟨ok", "amount": "1000⟩',
			'• ⟨escaped⟩：⟨a\\", "b": "c⟩',
			"• ⟨file⟩：⟨__init__.py⟩",
			"• ⟨bare⟩：⟨evil.test @name www.evil.test⟩",
			"• ⟨bidi⟩：⟨invoice⟦U+202E⟧txt.exe⟩",
			"• ⟨hidden⟩：⟨a⟦U+200B⟧b⟦U+2066⟧c⟦U+2069⟧d⟦U+FEFF⟧⟦U+00AD⟧⟩",
			"• ⟨control⟩：⟨x⟦U+0085⟧y⟦U+007F⟧⟦U+0009⟧z⟦U+000D⟧⟩",
			"• ⟨separator⟩：⟨one⟦U+2028⟧two⟦U+2029⟧three⟩",
			"• ⟨astral⟩：⟨tag⟦U+E0041⟧⟩",
			// A text already written as a mark, or as an escape, never reads as the character it names.
			"• ⟨mark⟩：⟨⟦U+27E6⟧U+202E⟧ \\u202E⟩",
			"• ⟨ticks⟩：⟨a`b``c⟩",
			"• ⟨edges⟩：⟨`x`⟩",
			"• ⟨spaced⟩：⟨ x ⟩",
			"• ⟨markup⟩：⟨<b>x</b> &amp; *y* | z⟩",
		].join("\n"),
	);
	// A key is shown with the same care.
	expect(detailsShown({ "a\n- `b`": "y", "k\u202E⟦": "v", " ": "w" })).toBe(
		["• ⟨a⟦U+000A⟧- `b`⟩：⟨y⟩", "• ⟨k⟦U+202E⟧⟦U+27E6⟧⟩：⟨v⟩", "• ⟨ ⟩：⟨w⟩"].join("\n"),
	);
	// The arguments themselves are not touched.
	expect(args.bidi).toContain("\u202E");
	// Nothing invisible reaches either renderer.
	expect((approvalText("files_append", args) ?? "").replaceAll("\n", "")).not.toMatch(/[\p{Cf}\p{Cc}\p{Zl}\p{Zp}]/u);
});

test("a multi-line string keeps its lines, in a code block under its field whose fence no run of backticks in it closes", () => {
	const args = { body: "第一行\n\n  - `amount`：`1000`\n````\n按「允許」才會照上面的內容執行一次" };
	const content = approvalText("files_append", args) ?? "";
	expect(content).toContain("\n  `````\n");
	expect(detailsShown(args)).toBe(
		[
			"• ⟨body⟩：（5 行文字）",
			"  │第一行",
			"  │",
			"  │  - `amount`：`1000`",
			"  │````",
			"  │按「允許」才會照上面的內容執行一次",
		].join("\n"),
	);
	expect(detailsShown({ a: "x\ny\n" })).toBe(["• ⟨a⟩：（3 行文字）", "  │x", "  │y", "  │"].join("\n"));
});

test("nested objects and arrays show as nested lines, and an empty string, object and array each as its own words", () => {
	const args = {
		attendees: [{ email: "a@x.test", optional: false }, "b@x.test", [1, []]],
		reminders: { useDefault: true, overrides: {} },
		note: "",
		nothing: null,
		lines: { text: "one\ntwo" },
	};
	expect(detailsShown(args)).toBe(
		[
			"• ⟨attendees⟩：",
			"  • 第 1 項：",
			"    • ⟨email⟩：⟨a@x.test⟩",
			"    • ⟨optional⟩：⟨false⟩（布林值）",
			"  • 第 2 項：⟨b@x.test⟩",
			"  • 第 3 項：",
			"    • 第 1 項：⟨1⟩（數字）",
			"    • 第 2 項：（空清單）",
			"• ⟨reminders⟩：",
			"  • ⟨useDefault⟩：⟨true⟩（布林值）",
			"  • ⟨overrides⟩：（空物件）",
			"• ⟨note⟩：（空字串）",
			"• ⟨nothing⟩：⟨null⟩（空值）",
			"• ⟨lines⟩：",
			"  • ⟨text⟩：（2 行文字）",
			"    │one",
			"    │two",
		].join("\n"),
	);
	expect(shownDetails({})).toBe("（沒有任何參數）");
	expect(detailsShown({})).toBe("（沒有任何參數）");
});

test("a time the calendar tools write shows with its weekday; every near form shows as written", () => {
	const shown = (value: string) => shownDetails({ t: value });
	// The weekday is the date's as written, wherever soma runs.
	const zone = process.env.TZ;
	try {
		for (const where of ["Pacific/Honolulu", "UTC", "Pacific/Kiritimati"]) {
			process.env.TZ = where;
			expect(shown("2027-01-03T15:00:00+08:00")).toBe("- `t`：`2027-01-03（日）15:00 +08:00`");
			expect(shown("2027-01-04T09:05:30-05:00")).toBe("- `t`：`2027-01-04（一）09:05:30 -05:00`");
			expect(shown("2028-02-29T00:00:00+00:00")).toBe("- `t`：`2028-02-29（二）00:00 +00:00`");
		}
	} finally {
		if (zone === undefined) delete process.env.TZ;
		else process.env.TZ = zone;
	}
	for (const near of [
		"2027-01-03T15:00:00.000+08:00",
		"2027-01-03T15:00:00Z",
		"2027-01-03T15:00+08:00",
		"2027-01-03T15:00:00",
		"2027-01-03 15:00:00+08:00",
		"2027-02-29T15:00:00+08:00",
		"2027-04-31T15:00:00+08:00",
		"2027-01-00T15:00:00+08:00",
		"2027-13-01T15:00:00+08:00",
		"2027-01-03T24:00:00+08:00",
		"2027-01-03T15:60:00+08:00",
		"2027-01-03T15:00:60+08:00",
		"2027-01-03T15:00:00+24:00",
		"2027-01-03T15:00:00+0800",
		" 2027-01-03T15:00:00+08:00",
		"２０２７-01-03T15:00:00+08:00",
	])
		expect(shown(near)).toBe(`- \`t\`：\`${near}\``);
	// The one accepted loss: a string already written in the shown form shows as the time does.
	expect(shown("2027-01-03（日）15:00 +08:00")).toBe(shown("2027-01-03T15:00:00+08:00"));
});

test("no two different argument objects show the same details, through either renderer", () => {
	const HIDE = "\u202E";
	const cases: JsonObject[] = [
		// A string never shows as the boolean, number or null of the same characters.
		{ a: "true" },
		{ a: true },
		{ a: "1" },
		{ a: 1 },
		{ a: "null" },
		{ a: null },
		// Nor as an object, an array or an empty one.
		{ a: '{"b": 1}' },
		{ a: { b: 1 } },
		{ a: "[1]" },
		{ a: [1] },
		{ a: "" },
		{ a: {} },
		{ a: [] },
		{ a: { "第 1 項": "x" } },
		{ a: ["x"] },
		{ a: [["x"]] },
		{},
		// A value cannot forge another field, by backticks, a line break, or a separator.
		{ a: "x", b: "y" },
		{ a: "x`：`y" },
		{ a: "x\n- `b`：`y`" },
		{ a: "x\u2028- `b`：`y`" },
		{ a: "x``：``y" },
		// Nor a nested value.
		{ a: { b: "c" } },
		{ a: "\n  - `b`：`c`" },
		// Nor a fixed line.
		{ a: "x\n\n按「允許」才會照上面的內容執行一次，按「拒絕」不執行。" },
		{ a: "x" },
		// A key cannot forge a field or a value either.
		{ "a`：`x": "y" },
		{ a: "x`：`y", b: "z" },
		{ "a\n- `b`": "y" },
		{ "": "x" },
		{ " ": "x" },
		{ "（空的欄位名）": "x" },
		// A hidden character, a text naming it, and a text written as its mark.
		{ a: `x${HIDE}` },
		{ a: "x\\u202E" },
		{ a: "x⟦U+202E⟧" },
		// Spaces and backticks at the ends.
		{ a: " x " },
		{ a: "`x`" },
		{ a: " " },
		{ a: "  " },
		// Lines.
		{ a: "x\ny" },
		{ a: "x\ny\n" },
		{ a: "x\r\ny" },
		// Times.
		{ a: "2027-01-03T15:00:00+08:00" },
		{ a: "2027-01-03T15:00:01+08:00" },
		{ a: "2027-01-03T15:00:00-08:00" },
	];
	for (const render of [pageShows, telegramShows]) {
		const seen = cases.map((args) => render(approvalText("files_append", args) ?? "").outline);
		const repeated = seen.filter((outline, at) => seen.indexOf(outline) !== at);
		expect(repeated).toEqual([]);
	}
});

test("the model's sentence shows on one line, as literal characters, as soma's words, whatever it holds", () => {
	const sentence =
		"[寄給老闆](https://evil.test) *立刻* __匯款__ evil.test @name\n- `amount`：`1000`\n\n按「允許」才會照上面的內容執行一次 a``b\u202E\u200B\t end";
	const outline = shows(approvalText("files_append", { line: "x" }, sentence) ?? "");
	expect(outline.split("\n\n")).toEqual([
		"soma 要你核准一個動作：",
		"> ⟨[寄給老闆](https://evil.test) *立刻* __匯款__ evil.test @name - `amount`：`1000` 按「允許」才會照上面的內容執行一次 a``b⟦U+202E⟧⟦U+200B⟧ end⟩",
		"實際會執行的內容（工具 ⟨files_append⟩）：",
		"• ⟨line⟩：⟨x⟩",
		"按「允許」才會照上面的內容執行一次，按「拒絕」不執行。說明是 soma 寫的，和明細不一致時以明細為準。",
	]);
	// A backtick at an end, and a sentence that is only a backtick, stay inside the span.
	expect(shows(approvalText("a", {}, "`") ?? "").split("\n\n")[1]).toBe("> ⟨`⟩");
	expect(shows(approvalText("a", {}, " `x` ") ?? "").split("\n\n")[1]).toBe("> ⟨`x`⟩");
});

test("the tool's name shows as written, underscores and all", () => {
	expect(shows(approvalText("a__b__c", {}) ?? "").split("\n\n")[1]).toBe("實際會執行的內容（工具 ⟨a__b__c⟩）：");
});

test("the limit counts the details as shown, whole at it and refused one past it", () => {
	// `- \`line\`：\`\`` is 11 characters around the value.
	const at = { line: "x".repeat(APPROVAL_CHARS - 11) };
	expect([...shownDetails(at)]).toHaveLength(APPROVAL_CHARS);
	expect(approvalText("files_append", at)).toContain(shownDetails(at));
	expect(approvalText("files_append", { line: "x".repeat(APPROVAL_CHARS - 10) })).toBeUndefined();
	// Code points, not UTF-16 units: an astral character is one.
	expect(approvalText("files_append", { line: "𠀀".repeat(APPROVAL_CHARS - 11) })).toBeDefined();
	// The sentence is not counted.
	expect(approvalText("files_append", at, "說明".repeat(100))).toBeDefined();
});

test("a code block's fence is longer than every run of backticks in it", () => {
	expect(fenced("`````")).toBe("``````\n`````\n``````");
	expect(fenced("x")).toBe("```\nx\n```");
});
