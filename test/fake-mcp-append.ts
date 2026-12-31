/**
 * A stdio MCP server with one write tool, `append`, which appends its `line` to the file `FAKE_MCP_FILE` names and has
 * no annotations, and one tool marked read-only, `count`, which says how many lines it has. Run as
 * `node test/fake-mcp-append.ts`: the approval tests and the wired run of ARCHITECTURE.md "Approving a tool call" spawn
 * it as any MCP server is spawned.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const file = process.env.FAKE_MCP_FILE;
if (file === undefined) throw new Error("FAKE_MCP_FILE is not set");

const lines = () => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0);

const tools = [
	{
		name: "append",
		description: "Append one line of text to the notes file.",
		inputSchema: {
			type: "object",
			properties: { line: { type: "string", description: "The line to append, without a line break" } },
			required: ["line"],
		},
	},
	{
		name: "count",
		description: "Say how many lines the notes file has.",
		inputSchema: { type: "object", properties: {} },
		annotations: { readOnlyHint: true },
	},
];

type Request = { id?: number | string; method: string; params?: { name?: string; arguments?: { line?: unknown } } };

function result(request: Request): unknown {
	if (request.method === "initialize")
		return {
			protocolVersion: (request.params as { protocolVersion?: string } | undefined)?.protocolVersion ?? "2025-06-18",
			capabilities: { tools: {} },
			serverInfo: { name: "fake-append", version: "0.0.0" },
		};
	if (request.method === "ping") return {};
	if (request.method === "tools/list") return { tools };
	if (request.method === "tools/call" && request.params?.name === "append") {
		const line = request.params.arguments?.line;
		if (typeof line !== "string" || line.includes("\n"))
			return { content: [{ type: "text", text: "line must be one line of text" }], isError: true };
		appendFileSync(file as string, `${line}\n`);
		return { content: [{ type: "text", text: `appended; the file has ${lines()} lines` }] };
	}
	if (request.method === "tools/call" && request.params?.name === "count")
		return { content: [{ type: "text", text: `${lines()} lines` }] };
	return undefined;
}

const send = (message: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);

createInterface({ input: process.stdin }).on("line", (text) => {
	if (text.trim() === "") return;
	const request = JSON.parse(text) as Request;
	if (request.id === undefined) return;
	const answer = result(request);
	if (answer === undefined) send({ id: request.id, error: { code: -32601, message: `no method ${request.method}` } });
	else send({ id: request.id, result: answer });
});
