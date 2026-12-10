import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AuthContext } from "@earendil-works/pi-ai";
import { createModels, type MutableModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { afterEach, expect, test, vi } from "vitest";
import { anthropicModels, openHarness } from "../src/core/harness.ts";

const context = BACKGROUND_CONTEXT;
const auth: AuthContext = {
	env: async (name) => (name === "ANTHROPIC_API_KEY" ? "sk-ant-test" : undefined),
	fileExists: async () => false,
};
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const each of cleanup.splice(0).reverse()) await each();
	vi.unstubAllGlobals();
});

type Sent = { url: string; beta: string; body: Record<string, unknown> };

/** One root turn on an Anthropic model, every request answered 400 before it leaves: what pi-ai would have sent. */
async function sentBy(models: MutableModels): Promise<Sent[]> {
	const sent: Sent[] = [];
	vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
		const request = new Request(input, init);
		sent.push({
			url: request.url,
			beta: request.headers.get("anthropic-beta") ?? "",
			body: JSON.parse(await request.text()) as Record<string, unknown>,
		});
		return Response.json(
			{ type: "error", error: { type: "invalid_request_error", message: "not sent" } },
			{ status: 400, headers: { "request-id": "req_test" } },
		);
	});
	const directory = await mkdtemp(join(tmpdir(), "soma-threads-"));
	cleanup.push(() => rm(directory, { recursive: true, force: true }));
	const harness = await openHarness(join(directory, "soma.sqlite"), [], context, { models });
	cleanup.push(() => harness.close(context));
	harness.resume();
	const root = await harness.root(context, {
		agent: { model: { provider: "anthropic", modelId: "claude-haiku-5-5" } },
	});
	const submission = await root.submit({ type: "input", content: "你好", requestId: "terminal:1" }, context);
	expect((await submission.wait(context)).status).toBe("unanswered");
	return sent.filter((request) => new URL(request.url).pathname === "/v1/messages");
}

test("pi-ai's own Anthropic provider starts a server-side thread for a generation", async () => {
	const models = createModels({ authContext: auth });
	models.setProvider(anthropicProvider());
	const [first] = await sentBy(models);
	expect(first?.body.thread).toEqual({ type: "create" });
	expect(first?.beta).toContain("message-threads-2026-08-12");
});

test("soma's models send no thread and no threads beta, and keep prompt caching", async () => {
	const sent = await sentBy(anthropicModels(auth));
	expect(sent.length).toBeGreaterThan(0);
	for (const request of sent) {
		expect(request.body).not.toHaveProperty("thread");
		expect(request.beta).not.toContain("message-threads");
		expect(JSON.stringify(request.body)).toContain('"cache_control"');
	}
});
