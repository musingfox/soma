import type { MessageClass, NoticeKind } from "../../ports/human.ts";
import { type Decision, HUMAN_CHOSEN } from "./dispatch.ts";
import { TICKET_CARD_LINE } from "./launch-prompt.ts";

// The first line of a worker's final reply: 結果：完成／需要你／失敗.
export type Outcome = "完成" | "需要你" | "失敗";

const RESULT_LINE = /^結果：(完成|需要你|失敗)$/;

/** A reply whose first line is not a result line says nothing about how the work went, which is not failure. */
export function outcomeOf(reply: string | undefined): Outcome | "未知" {
	const first = reply?.trimStart().split("\n", 1)[0]?.trim() ?? "";
	return (RESULT_LINE.exec(first)?.[1] as Outcome | undefined) ?? "未知";
}

// A human who answered or replied to a job this recently is likely still waiting on it.
export const TOUCHED_MS = 10 * 60_000;

/**
 * Whether a finished turn goes to the human at once instead of waiting for the next report: someone has to act on
 * 需要你 and 失敗, and a 完成 is awaited by a human who touched the job within TOUCHED_MS, who asked for the ticket
 * the job writes (its reply names the card), or who handed the job's session over to soma to go on with later.
 */
export function urgent(
	outcome: Outcome | "未知",
	{
		decisions,
		ticket,
		handoff,
	}: { readonly decisions: readonly Decision[]; readonly ticket?: string; readonly handoff?: true },
	now: number,
): boolean {
	if (outcome === "需要你" || outcome === "失敗") return true;
	return (
		outcome === "完成" &&
		(ticket !== undefined ||
			handoff === true ||
			decisions.some(
				(decision) =>
					(decision.action === "replied" || (decision.action === "answered" && decision.reason === HUMAN_CHOSEN)) &&
					now - Date.parse(decision.at) <= TOUCHED_MS,
			))
	);
}

export interface JobReport {
	readonly card: string;
	readonly agent: string;
	readonly outcome?: Outcome | "未知";
	readonly result?: string;
	readonly decisions: readonly Decision[];
}

export interface Report {
	readonly since: string;
	readonly until: string;
	readonly jobs: readonly JobReport[];
}

// Long enough for a result line and a few sentences of a worker's reply; the model writes a short report anyway.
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
 * The notice of a turn told to the human at once. It carries the worker's own reply, result line first, so they can
 * answer it directly; an urgent turn always has one, since its outcome was read off it.
 */
export function resultNotice(job: { card: string; agent: string }, reply: string): string {
	return `agent ${job.agent}（卡片 ${job.card}）這一輪結束了：\n${clip(reply.trim())}`;
}

/** The result notice's full material, the worker's whole reply, which a summary reads in place of the clipped notice. */
export function resultDetail(job: { card: string; agent: string }, reply: string): string {
	return `agent ${job.agent}（卡片 ${job.card}）這一輪結束了：\n${reply.trim()}`;
}

/**
 * The input that wakes the model for a report. The model never sees an entry's kind, so the source is stated in the
 * text itself.
 */
export function digestPrompt(report: Report): string {
	const lines = report.jobs.map((job) => {
		const result = job.result?.trim();
		const decisions = job.decisions.map(
			(decision) => `\n  判斷（${decision.kind}，${decision.action}）：${decision.reason}`,
		);
		return (
			`- 卡片 ${job.card}（agent ${job.agent}）結果：${job.outcome ?? "未知"}` +
			(result ? `\n  回覆：${clip(result)}` : "") +
			decisions.join("")
		);
	});
	return (
		`[digest ${report.since} ~ ${report.until}] 這段時間做完的工作：\n${lines.join("\n")}\n\n` +
		"寫一份給人看的短報告，分成兩段，沒有內容的段落就不寫：\n" +
		"要你注意：\n" +
		"- 結果不是「完成」的工作，和人該回頭檢查的判斷，每件寫一行，寫出卡片和要人注意什麼。\n" +
		"僅供參考：\n" +
		"- 其他工作每件寫一行，寫出卡片和結果。\n" +
		"結果是「未知」的也要列出。每句只講一件事，句子要短。不要貼表格、整段文件或其他長篇內容。"
	);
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
 * The input of a summary of the pushes interfaces held (ARCHITECTURE.md "Whom to push to"), questions first, each with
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
		"\n寫一份給人看的摘要，分成兩段，沒有內容的段落就不寫：\n" +
		"要你決定：\n" +
		"- 每個問題寫一行，寫出是誰在問、要人決定什麼。不要寫選項、編號或畫面內容，因為每個問題在摘要之後會帶著它的選項和按鈕再送一次。\n" +
		"僅供參考：\n" +
		"- 每件事寫一行，寫出結果和要人注意的事。\n" +
		"每句只講一件事，句子要短。不要貼表格、整段文件或其他長篇內容。只寫上面列出的訊息，不要加入其他事。";
	return { user, covered: listed.map(({ push }) => push.key) };
}
