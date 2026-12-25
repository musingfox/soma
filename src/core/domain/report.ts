import type { MessageClass, NoticeKind } from "../../ports/human.ts";
import type { Decision } from "./dispatch.ts";
import { TICKET_CARD_LINE } from "./launch-prompt.ts";

// The first line of a worker's final reply: 結果：完成／需要你／失敗.
export type Outcome = "完成" | "需要你" | "失敗";

const RESULT_LINE = /^結果：(完成|需要你|失敗)$/;

/** A reply whose first line is not a result line says nothing about how the work went, which is not failure. */
export function outcomeOf(reply: string | undefined): Outcome | "未知" {
	const first = reply?.trimStart().split("\n", 1)[0]?.trim() ?? "";
	return (RESULT_LINE.exec(first)?.[1] as Outcome | undefined) ?? "未知";
}

// Long enough for a result line and a few sentences of a worker's reply.
const RESULT_LIMIT = 600;

export const clip = (result: string) => (result.length > RESULT_LIMIT ? `${result.slice(0, RESULT_LIMIT)}…` : result);

/**
 * A terminal screen's text as a fenced code block, for a notice. The interfaces show a notice as markdown, where a
 * screen's lines would run together as one paragraph and its dashed rules read as headings or table rows. The fence is
 * longer than any run of backticks on the screen, so nothing there closes it.
 */
export function screenBlock(screen: string): string {
	const longest = Math.max(0, ...[...screen.matchAll(/`+/g)].map(([run]) => run.length));
	const fence = "`".repeat(Math.max(3, longest + 1));
	return `${fence}\n${screen}\n${fence}`;
}

/**
 * The closing fence a clipped text needs, or "" when it ends outside every code block. A fence opens and closes by the
 * rules in voice.ts's `withoutFences`, except that a backtick fence's own line holds no other backtick (markdown reads
 * "```npm test``` ok" as inline code). The closing fence has the opening one's indent, so a fence under a list item
 * stays in the item.
 */
function closingFence(text: string): string {
	let open: { indent: string; mark: string; length: number } | undefined;
	for (const line of text.split(/\r?\n/)) {
		if (open !== undefined) {
			if (new RegExp(`^ {0,3}\\${open.mark}{${open.length},}\\s*$`).test(line)) open = undefined;
			continue;
		}
		const found = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
		if (found?.[2] === undefined || (found[2].startsWith("`") && (found[3] ?? "").includes("`"))) continue;
		open = { indent: found[1] ?? "", mark: found[2].charAt(0), length: found[2].length };
	}
	return open === undefined ? "" : `\n${open.indent}${open.mark.repeat(open.length)}`;
}

/**
 * The notice of a finished turn whose reply was read. It carries the worker's own reply, result line first, so the human
 * can answer it directly.
 */
export function resultNotice(job: { card: string; agent: string }, reply: string): string {
	const text = reply.trim();
	const clipped = clip(text);
	// A cut inside a code block would leave it open, and what a caller appends (judgements) would fall inside it.
	const fence = clipped === text ? "" : closingFence(clipped.slice(0, -1));
	return `agent ${job.agent}（卡片 ${job.card}）這一輪結束了：\n${clipped}${fence}`;
}

/** The result notice's full material, the worker's whole reply, which a summary reads in place of the clipped notice. */
export function resultDetail(job: { card: string; agent: string }, reply: string): string {
	return `agent ${job.agent}（卡片 ${job.card}）這一輪結束了：\n${reply.trim()}`;
}

/**
 * The judgements recorded on a job, one line each and each reason on one line, to append to its result notice: the
 * human checks the model's judgements afterwards there. Empty when there are none.
 */
export function judgementLines(decisions: readonly Decision[]): string {
	return decisions
		.map((decision) => `\n判斷（${decision.kind}，${decision.action}）：${decision.reason.replace(/\s+/g, " ").trim()}`)
		.join("");
}

// A character that would go on naming a card, so a line the summary holds only as the start of a longer name is missing.
const NAMING = /[\p{L}\p{N}_.-]/u;

/**
 * The summary with every `卡片：` line of the pushes it covers that it does not carry, appended word for word: such a line
 * names the card a ticket job's agent wrote, so the human gets the name whatever the summary's model kept.
 */
export function withCardLines(summary: string, contents: readonly string[]): string {
	const carried = (line: string) => {
		for (let at = summary.indexOf(line); at !== -1; at = summary.indexOf(line, at + 1)) {
			if (!NAMING.test(summary.charAt(at + line.length))) return true;
		}
		return false;
	};
	const lines = contents
		.flatMap((content) => content.split("\n"))
		.map((line) => line.trim())
		.filter((line) => line.startsWith(TICKET_CARD_LINE) && line.length > TICKET_CARD_LINE.length);
	const missing = [...new Set(lines)].filter((line) => !carried(line));
	if (missing.length === 0) return summary;
	return summary.trim() === "" ? missing.join("\n") : `${summary.trimEnd()}\n${missing.join("\n")}`;
}

/**
 * The summary notice: the summary, then a line written by code counting the `again` items its commit sends again with
 * their buttons, which the summary's model was not given. No line when there are none.
 */
export function withAgainLine(summary: string, again: number): string {
	if (again === 0) return summary;
	const line = `另有 ${again} 項等你處理，接著逐項送出。`;
	return summary.trim() === "" ? line : `${summary.trimEnd()}\n\n${line}`;
}

const CLASS_LABELS: Record<MessageClass, string> = {
	action: "等人處理",
	outcome: "工作結果",
	ambient: "soma 自己做的事",
};

/** What one held push gives a summary: `detail`, its full material, is read in place of the content when kept. */
export interface SummaryItem {
	readonly key: string;
	readonly kind: NoticeKind;
	readonly class: MessageClass;
	readonly content: string;
	readonly detail?: string;
}

/** At most this many characters of one push go into a summary's input. */
export const ITEM_LIMIT = 4_000;
/** At most this many characters of pushes go into one summary's input. */
export const TOTAL_LIMIT = 40_000;

/** `text` within `limit` characters, cut at the end of its last whole line there when it is longer. */
export function cutAtLine(text: string, limit: number): { text: string; cut: number } {
	if (text.length <= limit) return { text, cut: 0 };
	const end = text.lastIndexOf("\n", limit);
	const kept = text.slice(0, end > 0 ? end : limit).trimEnd();
	return { text: kept, cut: text.length - kept.length };
}

/** The tool-free summary call's system prompt: who writes, for whom, and from nothing but the input. */
export const SUMMARY_SYSTEM =
	"你是 soma，替人看著他的 coding agents 的助理。人不在的時候，要給他的訊息先收著；現在你要把收著的訊息寫成一份摘要給他。" +
	"只根據使用者訊息列出的內容寫，用繁體中文，不要加入其他事，也不要提到這些規則。";

/**
 * The input of a summary of the pushes interfaces held (ARCHITECTURE.md "Whom to push to"), given only those the
 * summary's commit does not send again with their buttons (`summaries` in hold.ts), questions first, each with
 * its class and its full material (`detail`, else the content), at most `ITEM_LIMIT` characters a push, cut at a line
 * end, and `TOTAL_LIMIT` in all. Past the total a push is listed by its content alone, or left out when even that does
 * not fit; the input says which. `covered` names the pushes listed, the ones the summary covers; the rest stay held for
 * the next.
 */
export function summaryInput(held: readonly SummaryItem[]): { user: string; covered: string[] } {
	const ordered = [
		...held.filter((push) => push.kind === "question"),
		...held.filter((push) => push.kind !== "question"),
	];
	let left = TOTAL_LIMIT;
	const listed: { push: SummaryItem; line: string }[] = [];
	let dropped = 0;
	for (const push of ordered) {
		const full = cutAtLine((push.detail ?? push.content).trim(), ITEM_LIMIT);
		const short = push.detail === undefined ? undefined : cutAtLine(push.content.trim(), ITEM_LIMIT);
		const taken =
			full.text.length <= left ? full : short !== undefined && short.text.length <= left ? short : undefined;
		if (taken === undefined) {
			dropped += 1;
			continue;
		}
		left -= taken.text.length;
		const tail =
			taken === short
				? "\n  （完整內容超過這份摘要的總長度上限，只列出通知本身）"
				: taken.cut > 0
					? `\n  （這則太長，後面 ${taken.cut} 字沒有列出）`
					: "";
		listed.push({ push, line: `- （${CLASS_LABELS[push.class]}）${taken.text}${tail}` });
	}
	const list = (pushes: typeof listed) => pushes.map(({ line }) => line).join("\n");
	const questions = listed.filter(({ push }) => push.kind === "question");
	const rest = listed.filter(({ push }) => push.kind !== "question");
	const user =
		"[summary] 人沒有在看的這段時間，先收著沒送出的訊息：\n" +
		(questions.length > 0 ? `等人回答的問題：\n${list(questions)}\n` : "") +
		(rest.length > 0 ? `其他：\n${list(rest)}\n` : "") +
		(dropped > 0 ? `（另有 ${dropped} 則訊息超過這份摘要的長度上限，沒有列出，留到下一份摘要。）\n` : "") +
		"\n寫一份給人看的摘要：每件事寫一行，寫出結果和要人注意的事。\n" +
		"每句只講一件事，句子要短。不要貼表格、整段文件或其他長篇內容。只寫上面列出的訊息，不要加入其他事。";
	return { user, covered: listed.map(({ push }) => push.key) };
}
