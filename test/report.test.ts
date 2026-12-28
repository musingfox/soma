import { marked } from "marked";
import { expect, test } from "vitest";
import { markdownToHtml } from "../src/adapters/telegram/html.ts";
import { judgementLines, outcomeOf, resultNotice, screenBlock, withCardLines } from "../src/core/domain/report.ts";

test.each([
	["結果：完成\n\n三個驗收項目都通過。", "完成"],
	["結果：需要你\n要用哪個 MCP server？", "需要你"],
	["結果：失敗\nnpm test 有兩個失敗。", "失敗"],
] as const)("the result line classifies %j", (reply, outcome) => {
	expect(outcomeOf(reply)).toBe(outcome);
});

test.each([
	["ok", "a reply with no result line"],
	["做完了。\n結果：完成", "a result line that is not the first line"],
	["結果：大概完成", "a result line outside the three"],
	["", "an empty reply"],
])("%j is unknown, not failure (%s)", (reply) => {
	expect(outcomeOf(reply)).toBe("未知");
});

test("no reply at all is unknown, not failure", () => {
	expect(outcomeOf(undefined)).toBe("未知");
});

test("blank lines and surrounding spaces before the result line are tolerated", () => {
	expect(outcomeOf("\n  結果：完成  \r\n細節")).toBe("完成");
});

test("judgements are listed one line each, a reason's line breaks folded into one line", () => {
	const lines = judgementLines([
		{ at: "2026-10-18T00:05:00.000Z", kind: "permission", action: "answered", reason: "只讀" },
		{ at: "2026-10-18T00:06:00.000Z", kind: "question", action: "escalated", reason: " 要人決定\n\n用哪個   server " },
	]);
	expect(lines).toBe("\n判斷（permission，answered）：只讀\n判斷（question，escalated）：要人決定 用哪個 server");
	expect(judgementLines([])).toBe("");
});

test("the notice carries the worker's reply, clipped", () => {
	const notice = resultNotice({ card: "c", agent: "c" }, `結果：需要你\n${"x".repeat(700)}`);
	expect(notice).toMatch(/^agent c（卡片 c）這一輪結束了：\n結果：需要你\nx+…$/);
	expect(notice.length).toBeLessThan(700);
});

test("a summary gets each 卡片： line of what it covers that it lacks, once, and none it carries", () => {
	const covered = [
		"agent a（卡片 ticket-a）這一輪結束了：\n結果：完成\n卡片：soma-a\n寫好了。",
		"agent b（卡片 ticket-b）這一輪結束了：\n結果：完成\n卡片：soma-b",
		"agent c（卡片 card-c）這一輪結束了：\n結果：完成\n卡片：soma-a",
		"agent d（卡片 card-d）這一輪結束了：\n結果：失敗",
	];
	expect(withCardLines("摘要：\n- 寫好了 卡片：soma-b。\n", covered)).toBe(
		"摘要：\n- 寫好了 卡片：soma-b。\n卡片：soma-a",
	);
	// A longer name is not the card's: 卡片：soma-a-2 does not carry 卡片：soma-a.
	expect(withCardLines("卡片：soma-a-2", covered.slice(0, 1))).toBe("卡片：soma-a-2\n卡片：soma-a");
	expect(withCardLines("", covered.slice(0, 2))).toBe("卡片：soma-a\n卡片：soma-b");
	expect(withCardLines("摘要", covered.slice(3))).toBe("摘要");
});

test.each([
	[
		"dashed rules around a command",
		`Bash command\n${"-".repeat(40)}\nset -e; rm -rf /tmp/x\n  cd /repo | tar -x\n${"-".repeat(40)}\n1. Yes\n2. No`,
	],
	["a table row and a heading", "| a | b |\n|---|---|\n# not a heading\n* not a list"],
	["a fence of its own", "run this:\n```\nls\n```\nand ````four"],
])("a screen in a notice is one code block holding its text as it was (%s)", (_name, screen) => {
	const tokens = marked.lexer(`要你決定：agent 卡住了。\n畫面：\n${screenBlock(screen)}`);

	expect(tokens.map((token) => token.type)).toEqual(["paragraph", "code"]);
	expect(tokens[1]).toMatchObject({ type: "code", text: screen });
});

const JOB = { card: "c", agent: "c" };
const JUDGED = "判斷（question，answered）：只讀";
// The part of the html outside every <pre> block.
const outsidePre = (html: string) => html.replace(/<pre[\s\S]*?<\/pre>/g, "");

test.each([
	["backtick", "```ts", "```", "", ""],
	["tilde", "~~~", "~~~", "", ""],
	["a longer fence", "`````", "`````", "", ""],
	["a fence under a numbered item", "```", "```", "   ", "1. 步驟\n"],
	["a fence under a bullet", "~~~", "~~~", "  ", "- 步驟\n"],
])("a reply clipped inside a code block gets its fence closed (%s)", (_name, open, close, indent, item) => {
	const reply = `結果：完成\n${item}${indent}${open}\n${indent}${"x".repeat(700)}`;
	const notice = resultNotice(JOB, reply);

	expect(notice).toMatch(new RegExp(`…\\n${indent}${close}$`));
	const html = markdownToHtml(`${notice}\n${JUDGED}`);
	expect(html).toContain(JUDGED);
	expect(outsidePre(html)).toContain(JUDGED);
});

test("a reply clipped after its fence closed, or not clipped, is unchanged", () => {
	const closed = `結果：完成\n\`\`\`\nls\n\`\`\`\n${"x".repeat(700)}`;
	expect(resultNotice(JOB, closed)).toBe(`agent c（卡片 c）這一輪結束了：\n${closed.slice(0, 600)}…`);
	const short = "結果：完成\n```\nls";
	expect(resultNotice(JOB, short)).toBe(`agent c（卡片 c）這一輪結束了：\n${short}`);
});

test("a line opening with inline code in triple backticks is not a fence, so none is added", () => {
	const reply = `結果：完成\n\`\`\`npm test\`\`\` 通過\n${"x".repeat(700)}`;
	expect(resultNotice(JOB, reply)).toBe(`agent c（卡片 c）這一輪結束了：\n${reply.trim().slice(0, 600)}…`);
});
