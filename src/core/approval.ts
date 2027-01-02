import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Conversation, JsonObject, Tx } from "@earendil-works/pi-durable";
import type { Choice } from "../ports/agent.ts";
import type { HumanInput } from "../ports/human.ts";
import { type Asked, Questions } from "./extensions/ask/index.ts";
import { noticeEntry } from "./notice.ts";

/**
 * A call of an MCP tool its server does not mark read-only, kept with its question until the human presses: the server
 * and the tool's own name it runs as, the name the model called it by, and the arguments as the model gave them, less
 * soma's sentence (`SENTENCE` in src/core/extensions/mcp/index.ts). `pressed` is the press that allowed or refused it, whose interface the outcome goes to; `ran` is `started` once an
 * allowed call was handed to its server and `done` once its outcome was told, so a restart in between tells the outcome
 * unknown instead of running it again.
 */
export type ToolCall = {
	readonly server: string;
	readonly tool: string;
	readonly name: string;
	readonly args: JsonObject;
	readonly pressed?: {
		readonly entry: { readonly kind: string; readonly data?: JsonValue };
		readonly requestId: string;
	};
	readonly ran?: "started" | "done";
};

/** The two options of an approval, in this order: fixed Traditional Chinese, as the host's interface text is. */
export const ALLOW = "1";
export const DENY = "2";
export const APPROVAL_OPTIONS: Choice[] = [
	{ id: ALLOW, label: "允許" },
	{ id: DENY, label: "拒絕" },
];

/**
 * The most characters (code points) of the details an approval shows, as `shownDetails` writes them. A call whose
 * details are longer is refused before anything is stored: the human never allows a field they cannot see. A result
 * the human is told is cut past it, saying so; the model gets it whole.
 */
export const APPROVAL_CHARS = 3000;

/** The most characters (code points) of the model's sentence an approval shows above the details. */
export const SENTENCE_CHARS = 200;

// Marked visibly: invisible format characters (bidi overrides and isolates, zero widths, the soft hyphen), controls
// (the tab and the carriage return among them; a newline ends a line of a multi-line string, and is marked anywhere
// else), and the line and paragraph separators, which break a line where none shows. The mark's own opening bracket
// is marked too, so a mark shown is always one soma wrote.
const HIDDEN = /[\p{Cf}\p{Cc}\p{Zl}\p{Zp}⟦]/gu;

/** `text` with each character of `HIDDEN` written as `⟦U+XXXX⟧`, one mark a code point. */
function visible(text: string): string {
	return text.replace(
		HIDDEN,
		(char) => `⟦U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}⟧`,
	);
}

/** The longest run of backticks in `text`. */
const longestTicks = (text: string) => Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));

/** `text` as a fenced code block, its fence longer than any run of backticks in it, so every renderer shows it as is. */
export function fenced(text: string, info = ""): string {
	const fence = "`".repeat(Math.max(3, longestTicks(text) + 1));
	return `${fence}${info}\n${text}\n${fence}`;
}

/**
 * One line of `text`, not empty, as a code span, the one inline markup every renderer, Telegram's servers too, shows
 * as literal characters: its backticks longer than any run in it, and padded with a space on each side where a
 * renderer would otherwise take a backtick at an end as the span's own, or strip a space from each end.
 */
function span(text: string): string {
	const ticks = "`".repeat(longestTicks(text) + 1);
	const padded = /^`|`$/.test(text) || /^ .*[^ ].* $/.test(text) ? ` ${text} ` : text;
	return `${ticks}${padded}${ticks}`;
}

// A time as the calendar tools write one: date, time to the second, and an offset.
const TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})([+-])(\d{2}):(\d{2})$/;
const WEEKDAYS = "日一二三四五六";

/**
 * A string of the form `YYYY-MM-DDTHH:MM:SS±HH:MM` holding a real date and time, as `2027-01-03（日）15:00 +08:00`:
 * the weekday of the date as written, the seconds only when not `00`. Any other string is not one.
 */
function shownTime(text: string): string | undefined {
	const [, year, month, day, hour, minute, second, sign, offsetHour, offsetMinute] = TIME.exec(text) ?? [];
	if (year === undefined) return undefined;
	const date = new Date(0);
	date.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
	// A day past its month's end is carried into the next month, so the date reads back differently.
	const real =
		date.toISOString().startsWith(`${year}-${month}-${day}T`) &&
		Number(hour) <= 23 &&
		Number(minute) <= 59 &&
		Number(second) <= 59 &&
		Number(offsetHour) <= 23 &&
		Number(offsetMinute) <= 59;
	if (!real) return undefined;
	const time = `${hour}:${minute}${second === "00" ? "" : `:${second}`}`;
	return `${year}-${month}-${day}（${WEEKDAYS[date.getUTCDay()]}）${time} ${sign}${offsetHour}:${offsetMinute}`;
}

/** A field's name, model text too where the schema allows any: in a code span, marked as a value is. */
const keyLabel = (key: string) => (key === "" ? "（空的欄位名）" : span(visible(key)));

/**
 * The list lines of one value under `label`, a list item at `depth`: a string in a code span (a time as `shownTime`
 * writes it), one with a newline as a fenced block of its lines under the item; a number, a boolean or null in a code
 * span named by its type outside it, so it never shows as the string of the same characters; an object's fields and
 * an array's items as the items of a list under it; an empty string, object and array each as its own fixed words.
 */
function entry(label: string, value: JsonValue, depth: number): string[] {
	const indent = "  ".repeat(depth);
	const head = `${indent}- ${label}：`;
	if (typeof value === "string") {
		if (value === "") return [`${head}（空字串）`];
		if (!value.includes("\n")) return [`${head}${span(shownTime(value) ?? visible(value))}`];
		const lines = value.split("\n");
		const block = fenced(lines.map(visible).join("\n")).split("\n");
		return [`${head}（${lines.length} 行文字）`, ...block.map((line) => `${indent}  ${line}`)];
	}
	if (typeof value === "number") return [`${head}${span(JSON.stringify(value))}（數字）`];
	if (typeof value === "boolean") return [`${head}${span(String(value))}（布林值）`];
	if (value === null) return [`${head}${span("null")}（空值）`];
	if (Array.isArray(value)) {
		if (value.length === 0) return [`${head}（空清單）`];
		return [head, ...value.flatMap((item, at) => entry(`第 ${at + 1} 項`, item, depth + 1))];
	}
	const fields = Object.entries(value);
	if (fields.length === 0) return [`${head}（空物件）`];
	return [head, ...fields.flatMap(([key, field]) => entry(keyLabel(key), field, depth + 1))];
}

/**
 * The arguments as the human is shown them, rendered by host code from the arguments stored: a markdown list, one item
 * a top-level field, `- <key>：<value>`, each key and value in a code span or a fenced block, as `entry` writes them;
 * one fixed line when there are none. No two argument objects show the same, but a string already written as
 * `shownTime` writes a time, which shows as that time does. The arguments stored and run are not touched.
 */
export function shownDetails(args: JsonObject): string {
	const fields = Object.entries(args);
	if (fields.length === 0) return "（沒有任何參數）";
	return fields.flatMap(([key, value]) => entry(keyLabel(key), value as JsonValue, 0)).join("\n");
}

/**
 * The model's sentence as the human is shown it: on one line, each run of whitespace one space, each character of
 * `HIDDEN` left marked, in a code span, so a misled model cannot make a link, emphasis, a list item or a line of it.
 */
export function shownSentence(sentence: string): string {
	return span(visible(sentence.replace(/\s+/g, " ").trim()));
}

/**
 * The decision item's words, in this order: a fixed opening; the model's sentence, if the tool has one, as soma's
 * words in a quote; the tool, as a code span (its name holds only `[A-Za-z0-9_-]`), and its details whole; and a fixed
 * closing, saying the details are what runs. None when the details are longer than `APPROVAL_CHARS`, and the call is
 * then refused. A blank line ends the quote and the list, so no later line is read as part of them.
 */
export function approvalText(name: string, args: JsonObject, sentence?: string): string | undefined {
	const details = shownDetails(args);
	if ([...details].length > APPROVAL_CHARS) return undefined;
	return [
		"soma 要你核准一個動作：",
		...(sentence === undefined ? [] : [`> ${shownSentence(sentence)}`]),
		`實際會執行的內容（工具 \`${name}\`）：`,
		details,
		`按「允許」才會照上面的內容執行一次，按「拒絕」不執行。${sentence === undefined ? "" : "說明是 soma 寫的，和明細不一致時以明細為準。"}`,
	].join("\n\n");
}

/** A result as the human is told it: in a code block, cut past `APPROVAL_CHARS`, saying so. */
function shownResult(text: string): string {
	const chars = [...text];
	if (chars.length <= APPROVAL_CHARS) return fenced(text);
	return `${fenced(chars.slice(0, APPROVAL_CHARS).join(""))}\n（共 ${chars.length} 字，只顯示前 ${APPROVAL_CHARS} 字）`;
}

/** What an MCP call gave back: its content as text, and whether the tool, or the call, failed. */
export type ToolOutcome = { readonly text: string; readonly isError: boolean };

/** The MCP servers connected now, by name, through which host code runs an approved call. */
export interface McpTools {
	has(server: string): boolean;
	call(server: string, tool: string, args: JsonObject): Promise<ToolOutcome>;
}

/** What the model and the human are told once an approval is settled, by how. */
type Told = { readonly model: string; readonly human?: string };

const head = (question: string, { name }: ToolCall) => `[approval ${question}] The call of ${name} (item ${question})`;

/**
 * Whether an input's text is what the model was told of an ended approval: host text, stored under the kind of the
 * interface pressed on.
 */
export const isApprovalEnding = (text: string) => /^\[approval \S+\] The call of /.test(text);

/**
 * How an approval ended: refused, allowed with no client, allowed and cut short by a restart, allowed and the call threw
 * (`thrown`, its message), or its result.
 */
type How = "denied" | "absent" | "restarted" | { readonly thrown: string } | ToolOutcome;

function told(question: string, call: ToolCall, how: How): Told {
	const named = head(question, call);
	const tool = `\`${call.name}\``;
	if (how === "denied") return { model: `${named} was refused by the human; it did not run.` };
	if (how === "absent") {
		const error = `MCP server ${call.server} is not connected`;
		return {
			model: `${named} was allowed by the human, but did not run: ${error}. The approval is used up. Tool error: ${error}.`,
			human: `${tool} 沒有執行：MCP 伺服器 ${call.server} 沒有連上，這次核准已用掉。`,
		};
	}
	if (how === "restarted" || "thrown" in how) {
		// Either may have reached the server before it ended: the outcome is unknown, as for a non-rerunnable tool.
		const why =
			how === "restarted"
				? { model: "soma restarted while it ran", human: "執行到一半 soma 重新啟動了" }
				: { model: `the call ended without a result (${how.thrown})`, human: `的呼叫沒有拿到結果（${how.thrown}）` };
		return {
			model:
				`${named} was allowed by the human and started, but ${why.model}: whether it took effect is unknown, ` +
				"and it is not run again.",
			human: `${tool} ${why.human}，不知道有沒有完成；不會再執行一次。`,
		};
	}
	return how.isError
		? {
				model: `${named} was allowed by the human and ran once with the arguments they saw; the tool reported an error:\n${how.text}`,
				human: `${tool} 執行了一次，但出錯：\n${shownResult(how.text)}`,
			}
		: {
				model: `${named} was allowed by the human and ran once with the arguments they saw. Its result:\n${how.text}`,
				human: `${tool} 已執行一次，結果：\n${shownResult(how.text)}`,
			};
}

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export interface ApprovalsOptions {
	readonly root: Conversation;
	readonly context: Context;
	/** The servers connected now; unset, none is, and every allowed call is told as the tool's error. */
	readonly tools?: McpTools;
}

/**
 * The human's press on an approval (ARCHITECTURE.md "Approving a tool call"). The press is claimed in the commit that
 * finds the approval open, so two presses, on one interface or two, settle it once. A refusal, or an allowed call whose
 * server has no client now, is told to the model in that same commit, as an input under the press's requestId, so its
 * round answers on the interface pressed on. An allowed call is marked started in that commit and run afterwards by
 * host code, with the arguments stored, never by the model; its outcome is told in the commit that marks it done. A
 * call a restart cut short between the two is told as unknown by `resume`, and not run again.
 */
export function approvals({ root, context, tools }: ApprovalsOptions) {
	/** Tells the model and the human how the approval ended, in `tx`, and marks it done. */
	async function tell(tx: Tx, question: string, call: ToolCall, how: How) {
		const doc = await tx.doc(Questions, root.id);
		const asked = doc.questions[question] as Asked;
		doc.questions[question] = { ...copy(asked), approval: { ...copy(call), ran: "done" } };
		const { model, human } = told(question, call, how);
		const { pressed } = call;
		if (pressed === undefined) return;
		// Admitted before the notice: pi-durable admits only before a commit's first table write.
		await root.admit(tx, {
			type: "input",
			content: model,
			entry: copy(pressed.entry),
			requestId: pressed.requestId,
			whenBusy: "followUp",
		});
		if (human !== undefined)
			await tx.appendEntry(
				root.id,
				noticeEntry("report", "outcome", human, undefined, undefined, [pressed.entry.kind]),
			);
	}

	/**
	 * Settles the approval `asked` with `option` in `tx`, the press's commit, and returns the call to run now, if the
	 * human allowed it and its server is connected.
	 */
	async function claim(
		tx: Tx,
		question: string,
		asked: Asked & { approval: ToolCall },
		option: string,
		input: Omit<HumanInput, "content">,
	): Promise<ToolCall | undefined> {
		const doc = await tx.doc(Questions, root.id);
		const { kind, data } = input.entry;
		const entry = data === undefined ? { kind } : { kind, data: copy(data) as JsonValue };
		const pressed = { entry, requestId: input.requestId };
		const call: ToolCall = { ...copy(asked.approval), pressed };
		const runs = option === ALLOW && tools?.has(call.server) === true;
		doc.questions[question] = {
			...copy(asked),
			said: option,
			approval: runs ? { ...call, ran: "started" } : call,
		};
		if (runs) return { ...call, ran: "started" };
		await tell(tx, question, call, option === ALLOW ? "absent" : "denied");
		return undefined;
	}

	/**
	 * Runs an allowed call once, as stored, and tells its outcome. Only a result the tool marked `isError` is the tool's
	 * error; a call that throws (a timeout, a lost connection, an abort) may have gone through, so its outcome is unknown.
	 */
	async function run(question: string, call: ToolCall): Promise<void> {
		const outcome = await (tools as McpTools)
			.call(call.server, call.tool, call.args)
			.catch((error: unknown): How => ({ thrown: error instanceof Error ? error.message : String(error) }));
		await root.commit((tx) => tell(tx, question, call, outcome), context);
	}

	/** Tells every allowed call a restart cut short as unknown, once; none of them runs again. */
	async function resume(): Promise<void> {
		const { questions } = await root.commit(async (tx) => copy(await tx.doc(Questions, root.id)), context);
		for (const [question, asked] of Object.entries(questions)) {
			if (asked.approval?.ran !== "started") continue;
			await root.commit(async (tx) => {
				const now = (await tx.doc(Questions, root.id)).questions[question];
				if (now?.approval?.ran === "started") await tell(tx, question, copy(now.approval), "restarted");
			}, context);
		}
	}

	return { claim, run, resume };
}
