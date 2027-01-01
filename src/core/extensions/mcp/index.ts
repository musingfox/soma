import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { defineExtension, defineTool, type Extension, type JsonObject, type Storage } from "@earendil-works/pi-durable";
import { type CallToolResult, McpClient, StdioTransport, toLlmContent } from "@earendil-works/pi-mcp";
import { z } from "zod";
import { APPROVAL_CHARS, APPROVAL_OPTIONS, approvalText, type McpTools, type ToolOutcome } from "../../approval.ts";
import { homeOf } from "../../home.ts";
import { noticeEntry } from "../../notice.ts";
import { Questions } from "../ask/index.ts";
import { inputKinds } from "../interfaces/index.ts";

const StdioServer = z.object({
	command: z.string(),
	args: z.array(z.string()).default([]),
	env: z.record(z.string(), z.string()).default({}),
});
export type StdioServer = z.infer<typeof StdioServer>;

const McpConfig = z.object({ servers: z.record(z.string(), StdioServer) });

/** `{ "servers": { "<name>": { "command", "args", "env" } } }`; a missing file means no MCP servers. */
export function loadMcpConfig(path: string): Record<string, StdioServer> {
	return existsSync(path) ? McpConfig.parse(JSON.parse(readFileSync(path, "utf8"))).servers : {};
}

export async function connectStdio(server: StdioServer): Promise<McpClient> {
	const client = new McpClient({ name: "soma", version: "0.0.0" });
	const transport = new StdioTransport({ ...server, stderr: "pipe" });
	try {
		await client.connect(transport);
	} catch (error) {
		throw new Error(`${server.command} did not start: ${transport.stderr.trim()}`, { cause: error });
	}
	return client;
}

/** What soma uses of a connected server's client. */
export type ToolClient = Pick<McpClient, "listTools" | "callTool">;

// Providers allow at most 64 characters of [A-Za-z0-9_-].
const toolName = (server: string, tool: string) => `${server}_${tool}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);

/** An MCP result as text, for an input to the model and a notice to the human: its text blocks, and the rest named. */
function resultText(result: CallToolResult): string {
	return toLlmContent(result)
		.map((block) => (block.type === "text" ? block.text : `[${block.type}]`))
		.join("\n");
}

/** Runs an approved call on the servers `clients` connected this run, by host code. */
export function mcpTools(clients: readonly { readonly name: string; readonly client: ToolClient }[]): McpTools {
	const of = (server: string) => clients.find((each) => each.name === server)?.client;
	return {
		has: (server) => of(server) !== undefined,
		async call(server, tool, args): Promise<ToolOutcome> {
			const client = of(server);
			if (client === undefined) return { text: `MCP server ${server} is not connected`, isError: true };
			const result = await client.callTool(tool, args);
			return { text: resultText(result), isError: result.isError === true };
		},
	};
}

/**
 * The startup's line naming the tools of `server`'s extension that run without approval, so a wrong hint shows. Only a
 * gated tool is `replay: "safe"`, since it only stores the call; a tool that runs directly never is.
 */
export function runsWithoutApproval(server: string, extension: Extension): string {
	const names = (extension.tools ?? []).filter((tool) => tool.replay === "unsafe").map((tool) => tool.name);
	return `[soma] mcp ${server}: runs without approval: ${names.length === 0 ? "none" : names.join(", ")}`;
}

/** What the model is told of a tool the human approves each call of, in its description and in its result. */
const WAITS =
	"This tool runs only once the human approves the call: calling it sends them the call with its arguments to allow " +
	"or refuse, and returns at once without running it. Until the human allows it, nothing was done, so never say " +
	"it was. If they allow it, it runs once with the same arguments and its result comes back later as a message of " +
	"its own; if they refuse, it does not run.";

export interface ApproveOptions {
	/** The Harness's own storage, where the entry kinds of the running round's inputs are looked up. */
	readonly storage: Pick<Storage, "submission" | "entry">;
	/** The entry kinds of the interfaces' inputs: an approval asked in a round one of them started replies to it. */
	readonly interfaces: readonly string[];
}

/**
 * Every tool the server lists, under `<server>_<tool>`. Only a tool the server marks `readOnlyHint: true` runs here, and
 * it may not rerun on recovery. Any other never runs here, whatever its hint says or lacks: its call is stored with its
 * arguments as an approval, a decision item the human allows or refuses with a press (ARCHITECTURE.md "Approving a
 * tool call"), and host code runs it on allow.
 */
export async function mcpExtension(server: string, client: ToolClient, approval: ApproveOptions): Promise<Extension> {
	// Taken before any tool is built: a call without them fails instead of building a write that runs directly.
	const { storage, interfaces } = approval;
	const tools = (await client.listTools()).map((tool) => {
		const name = toolName(server, tool.name);
		const description = tool.description ?? tool.title ?? tool.name;
		// Providers require an object schema, and some reject one without `properties`.
		const parameters = { ...tool.inputSchema, type: "object" as const, properties: tool.inputSchema.properties ?? {} };
		if (tool.annotations?.readOnlyHint === true)
			return defineTool({
				name,
				description,
				parameters,
				replay: "unsafe",
				execute: async (args, _api, context) => {
					const result = await client.callTool(tool.name, args as Record<string, unknown>, {
						signal: context.abortSignal,
					});
					// MCP reports tool failures in the result instead of as a protocol error.
					return { output: toLlmContent(result), isError: result.isError === true };
				},
			});
		return defineTool({
			name,
			description:
				`${description}\n\n${WAITS} Arguments whose details, as soma lists them to the human, are longer than ` +
				`${APPROVAL_CHARS} characters cannot be shown to the human whole, so such a call is refused and nothing runs.`,
			parameters,
			// Only stores the call: a rerun finds the approval its first run stored by call id instead of storing another.
			replay: "safe",
			execute: async (args, api, context) => {
				const stored = JSON.parse(JSON.stringify(args ?? {})) as JsonObject;
				// Arguments too long to show whole are refused before anything is stored: no field goes unseen.
				const content = approvalText(name, stored);
				if (content === undefined) {
					const note =
						`The arguments are too long to be shown to the human for approval (more than ${APPROVAL_CHARS} ` +
						"characters as soma lists them), so no approval was asked and nothing ran. Call it again with shorter " +
						"arguments, or tell the human it cannot be done this way.";
					return { output: [{ type: "text", text: JSON.stringify({ ran: false, note }) }], isError: true };
				}
				const question = createHash("sha256").update(`approval\n${api.callId}`).digest("hex").slice(0, 16);
				const kinds = await inputKinds(storage, api, api.conversationId, context);
				const replyTo = interfaces.filter((kind) => kinds.includes(kind));
				await api.commit(async (tx) => {
					const home = await homeOf(tx, api.conversationId);
					const doc = await tx.doc(Questions, home);
					if (Object.hasOwn(doc.questions, question)) return;
					doc.questions[question] = {
						options: APPROVAL_OPTIONS,
						approval: { server, tool: tool.name, name, args: stored },
					};
					const choices = { question, options: APPROVAL_OPTIONS, approval: name };
					await tx.appendEntry(home, noticeEntry("question", "action", content, choices, undefined, replyTo));
				}, context);
				const note = `${WAITS} It went to the human as its own message, the item ${question}.`;
				return { output: [{ type: "text", text: JSON.stringify({ ran: false, item: question, note }) }] };
			},
		});
	});
	return defineExtension({ name: `soma.mcp.${server}`, tools });
}
