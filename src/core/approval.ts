import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Conversation, JsonObject, Tx } from "@earendil-works/pi-durable";
import type { Choice } from "../ports/agent.ts";
import type { HumanInput } from "../ports/human.ts";
import { type Asked, Questions } from "./extensions/ask/index.ts";
import { noticeEntry } from "./notice.ts";

/**
 * A call of an MCP tool its server does not mark read-only, kept with its question until the human presses: the server
 * and the tool's own name it runs as, the name the model called it by, and the arguments as the model gave them.
 * `pressed` is the press that allowed or refused it, whose interface the outcome goes to; `ran` is `started` once an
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
 * The most characters (code points) of the arguments an approval shows. A call whose shown arguments are longer is
 * refused before anything is stored: the human never allows a field they cannot see. A result the human is told is
 * cut past it, saying so; the model gets it whole.
 */
export const APPROVAL_CHARS = 3000;

// Shown as escapes: invisible format characters (bidi overrides and isolates, zero widths, the soft hyphen), controls
// JSON leaves raw (U+007F to U+009F), and the line and paragraph separators, which break a line where none shows.
const HIDDEN = /[\p{Cf}\p{Cc}\p{Zl}\p{Zp}]/gu;

/**
 * The arguments as the human is shown them: indented JSON, each invisible character among `HIDDEN` written as its
 * `\uXXXX` escape (each UTF-16 unit of one past U+FFFF), so the text still parses to the very arguments stored, but for
 * the newlines of JSON's own indentation. The arguments stored and run are not touched.
 */
export function shownArgs(args: JsonObject): string {
	return JSON.stringify(args, null, 2).replace(HIDDEN, (char) =>
		char === "\n"
			? char
			: [...Array(char.length).keys()]
					.map((at) => `\\u${char.charCodeAt(at).toString(16).toUpperCase().padStart(4, "0")}`)
					.join(""),
	);
}

/** `text` as a fenced code block, its fence longer than any run of backticks in it, so every renderer shows it as is. */
export function fenced(text: string, info = ""): string {
	const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
	const fence = "`".repeat(Math.max(3, longest + 1));
	return `${fence}${info}\n${text}\n${fence}`;
}

/**
 * The decision item's words: the tool, as a code span (its name holds only `[A-Za-z0-9_-]`), and its arguments whole,
 * in a code block; none when they are longer than `APPROVAL_CHARS`, and the call is then refused.
 */
export function approvalText(name: string, args: JsonObject): string | undefined {
	const shown = shownArgs(args);
	if ([...shown].length > APPROVAL_CHARS) return undefined;
	return `要你核准：soma 想呼叫工具 \`${name}\`，參數如下，按「允許」才會照這些參數執行一次，按「拒絕」不執行：\n${fenced(shown, "json")}`;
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
