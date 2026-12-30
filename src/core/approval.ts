import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Conversation, JsonObject, Tx } from "@earendil-works/pi-durable";
import type { Choice } from "../ports/agent.ts";
import type { HumanInput } from "../ports/human.ts";
import { type Asked, Questions } from "./extensions/ask/index.ts";
import { noticeEntry } from "./notice.ts";

/**
 * A call of an MCP tool the config lists under `approve`, kept with its question until the human presses: the server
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

/** The most characters of the arguments an approval shows, and of a result the human is told; past it, it says so. */
export const APPROVAL_CHARS = 3000;

/** `text` up to `APPROVAL_CHARS` code points, and past them, the cut said in words. */
export function cut(text: string): string {
	const chars = [...text];
	if (chars.length <= APPROVAL_CHARS) return text;
	return `${chars.slice(0, APPROVAL_CHARS).join("")}\n…（共 ${chars.length} 字，只顯示前 ${APPROVAL_CHARS} 字）`;
}

/** The decision item's words: the tool, and its arguments in full up to the stated length. */
export const approvalText = (name: string, args: JsonObject) =>
	`要你核准：soma 想呼叫工具 ${name}，參數如下，按「允許」才會照這些參數執行一次，按「拒絕」不執行：\n${cut(
		JSON.stringify(args, null, 2),
	)}`;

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

function told(question: string, call: ToolCall, how: "denied" | "absent" | "unknown" | ToolOutcome): Told {
	const named = head(question, call);
	if (how === "denied") return { model: `${named} was refused by the human; it did not run.` };
	if (how === "absent") {
		const error = `MCP server ${call.server} is not connected`;
		return {
			model: `${named} was allowed by the human, but did not run: ${error}. The approval is used up. Tool error: ${error}.`,
			human: `${call.name} 沒有執行：MCP 伺服器 ${call.server} 沒有連上，這次核准已用掉。`,
		};
	}
	if (how === "unknown")
		return {
			model:
				`${named} was allowed by the human and started, but soma restarted while it ran: whether it took effect is ` +
				"unknown, and it is not run again.",
			human: `${call.name} 執行到一半 soma 重新啟動了，不知道有沒有完成；不會再執行一次。`,
		};
	return how.isError
		? {
				model: `${named} was allowed by the human and ran once with the arguments they saw; the tool reported an error:\n${how.text}`,
				human: `${call.name} 執行了一次，但出錯：\n${cut(how.text)}`,
			}
		: {
				model: `${named} was allowed by the human and ran once with the arguments they saw. Its result:\n${how.text}`,
				human: `${call.name} 已執行一次，結果：\n${cut(how.text)}`,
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
	async function tell(tx: Tx, question: string, call: ToolCall, how: Parameters<typeof told>[2]) {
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

	/** Runs an allowed call once, as stored, and tells its outcome; a call that throws is told as the tool's error. */
	async function run(question: string, call: ToolCall): Promise<void> {
		const outcome = await (tools as McpTools)
			.call(call.server, call.tool, call.args)
			.catch((error: unknown): ToolOutcome => ({ text: (error as Error).message ?? String(error), isError: true }));
		await root.commit((tx) => tell(tx, question, call, outcome), context);
	}

	/** Tells every allowed call a restart cut short as unknown, once; none of them runs again. */
	async function resume(): Promise<void> {
		const { questions } = await root.commit(async (tx) => copy(await tx.doc(Questions, root.id)), context);
		for (const [question, asked] of Object.entries(questions)) {
			if (asked.approval?.ran !== "started") continue;
			await root.commit(async (tx) => {
				const now = (await tx.doc(Questions, root.id)).questions[question];
				if (now?.approval?.ran === "started") await tell(tx, question, copy(now.approval), "unknown");
			}, context);
		}
	}

	return { claim, run, resume };
}
