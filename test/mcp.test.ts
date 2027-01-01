import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Harness } from "@earendil-works/pi-durable";
import type { McpClient } from "@earendil-works/pi-mcp";
import { afterAll, beforeAll, expect, test } from "vitest";
import { connectStdio, loadMcpConfig, mcpExtension, SENTENCE } from "../src/core/extensions/mcp/index.ts";
import { openHarness, openStorage } from "../src/core/harness.ts";

const context = BACKGROUND_CONTEXT;
const dir = mkdtempSync(join(tmpdir(), "soma-mcp-"));
// The reference server from the MCP project, spawned over stdio like any third-party server.
const everything = {
	command: process.execPath,
	args: [
		resolve(import.meta.dirname, "../node_modules/@modelcontextprotocol/server-everything/dist/index.js"),
		"stdio",
	],
	env: {},
};

let client: McpClient;
let harness: Harness | undefined;
beforeAll(async () => {
	client = await connectStdio(everything);
});
afterAll(async () => {
	await harness?.close(context);
	await client.close();
	rmSync(dir, { recursive: true, force: true });
});

test("the server's tools are listed under its name; those it marks read-only run directly and may not rerun", async () => {
	const extension = await mcpExtension("everything", client, {
		storage: await openStorage(":memory:"),
		interfaces: [],
	});
	const replay = Object.fromEntries(extension.tools?.map((tool) => [tool.name, tool.replay]) ?? []);
	expect(replay["everything_get-sum"]).toBe("unsafe");
	expect(replay.everything_echo).toBe("unsafe");
	// Marked `readOnlyHint: false`: gated, so it only stores the call.
	expect(replay["everything_toggle-simulated-logging"]).toBe("safe");
});

test("a gated tool's parameters are the server's own plus soma's sentence, required after the server's own; a read-only tool's are the server's", async () => {
	const extension = await mcpExtension("everything", client, {
		storage: await openStorage(":memory:"),
		interfaces: [],
	});
	type Schema = { properties: Record<string, { type?: string; description?: string }>; required?: string[] };
	const schema = (name: string) => extension.tools?.find((tool) => tool.name === name)?.parameters as Schema;
	const listed = Object.fromEntries((await client.listTools()).map((tool) => [tool.name, tool.inputSchema]));

	const research = schema("everything_simulate-research-query");
	expect(Object.keys(research.properties)).toEqual(["topic", "ambiguous", SENTENCE]);
	expect(research.properties[SENTENCE]).toEqual({
		type: "string",
		description: expect.stringMatching(
			/^One sentence in Traditional Chinese, at most 200 characters, telling the human in plain words what this call will do, with no field names\./,
		),
	});
	expect(research.required).toEqual(["topic", SENTENCE]);
	// A server's schema with no `required` gets one naming the sentence alone.
	expect(schema("everything_toggle-simulated-logging").required).toEqual([SENTENCE]);
	// The server's own schema is not changed.
	expect(listed["simulate-research-query"]?.required).toEqual(["topic"]);
	expect(Object.keys(listed["simulate-research-query"]?.properties ?? {})).toEqual(["topic", "ambiguous"]);

	const echo = schema("everything_echo");
	expect(echo).toEqual({ ...listed.echo, type: "object" });
	expect(Object.hasOwn(echo.properties, SENTENCE)).toBe(false);
});

test("the model calls an MCP tool through the harness and reads its result", async () => {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const storage = await openStorage(join(dir, "soma.sqlite"));
	const extension = await mcpExtension("everything", client, { storage, interfaces: [] });
	harness = await openHarness(storage, [extension], context, { models });
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	let seen: TranscriptContext | undefined;
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("everything_get-sum", { a: 2, b: 40 }), { stopReason: "toolUse" }),
		(request) => {
			seen = request;
			return fauxAssistantMessage("42。");
		},
	]);
	const settled = await (await root.submit({ type: "input", content: "2 加 40 是多少？" }, context)).wait(context);
	expect(settled.status).toBe("done");

	const result = seen?.messages.findLast((m) => m.role === "toolResult");
	expect(result?.role === "toolResult" && result.isError).toBe(false);
	expect(JSON.stringify(result?.content)).toContain("42");
});

test("a missing config file means no servers; a present one is parsed", () => {
	expect(loadMcpConfig(join(dir, "absent.json"))).toEqual({});
	const path = join(dir, "mcp.json");
	writeFileSync(path, JSON.stringify({ servers: { google: { command: "uvx", args: ["workspace-mcp"] } } }));
	expect(loadMcpConfig(path)).toEqual({ google: { command: "uvx", args: ["workspace-mcp"], env: {} } });
});
