import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { type DependencyVersions, renderDreamInput } from "../src/core/domain/dream.ts";
import { readVersions, type VersionSources } from "../src/dream-versions.ts";

// A soma checkout as a release unpacks it: its packages, the Claude CLI's SDK nested under claude-agent-acp as npm
// leaves it, and a `claude` on a PATH directory. Its root is the home, so every place read shows from `~`.
const root = realpathSync(mkdtempSync(join(tmpdir(), "soma-versions-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function write(path: string, text: string) {
	mkdirSync(dirname(join(root, path)), { recursive: true });
	writeFileSync(join(root, path), text);
}
const ACP = "node_modules/@agentclientprotocol/claude-agent-acp";
const AGENT_SDK = `${ACP}/node_modules/@anthropic-ai/claude-agent-sdk`;
write("release/src/dream-versions.ts", "");
write(
	`release/${ACP}/package.json`,
	JSON.stringify({ name: "@agentclientprotocol/claude-agent-acp", version: "0.101.0", type: "module", main: "lib.js" }),
);
write(`release/${ACP}/lib.js`, "");
write(
	`release/${AGENT_SDK}/package.json`,
	JSON.stringify({ name: "@anthropic-ai/claude-agent-sdk", version: "0.3.318", claudeCodeVersion: "2.1.318" }),
);
write(`release/${AGENT_SDK}/index.js`, "");
write(
	"release/node_modules/@agentclientprotocol/sdk/package.json",
	JSON.stringify({ name: "@agentclientprotocol/sdk", version: "2.4.0" }),
);
write("release/node_modules/@agentclientprotocol/sdk/index.js", "");
write("bin/claude", '#!/bin/sh\necho "2.1.332 (Claude Code)"\n');
chmodSync(join(root, "bin/claude"), 0o755);
write("slow/claude", "#!/bin/sh\nexec sleep 30\n");
chmodSync(join(root, "slow/claude"), 0o755);
mkdirSync(join(root, "empty"));

const LATEST: Record<string, string> = {
	"https://registry.npmjs.org/@agentclientprotocol/claude-agent-acp/latest": "0.113.0",
	"https://registry.npmjs.org/@agentclientprotocol/sdk/latest": "2.12.0",
};

/** npm's registry as `answer` says, recording each URL asked. */
function registry(answer: (url: string, init?: RequestInit) => Promise<Response>) {
	const asked: string[] = [];
	const fetch = (async (url: string, init?: RequestInit) => {
		asked.push(url);
		return answer(url, init);
	}) as typeof globalThis.fetch;
	return { fetch, asked };
}
const npm = registry(async (url) => Response.json({ name: "x", version: LATEST[url] }));

const read = (sources: Partial<VersionSources>) =>
	readVersions({
		from: join(root, "release/src/dream-versions.ts"),
		fetch: npm.fetch,
		path: join(root, "bin"),
		home: root,
		timeoutMs: 2_000,
		...sources,
	});

/** The dream input's version section, as the dream would be given it. */
function section(versions: DependencyVersions) {
	const now = Date.now();
	const input = renderDreamInput({
		since: now - 1,
		until: now,
		timeZone: "UTC",
		entries: [],
		unanswered: new Map(),
		stopped: new Set(),
		facts: [],
		memory: { lines: [], revisions: [] },
		versions,
	});
	return input.slice(input.indexOf("## 五"));
}

test("every value read is told with where it was read", async () => {
	expect(section(await read({}))).toBe(
		[
			"## 五、soma 的 agent 依賴版本（程式讀的，括號裡是讀取的來源）",
			"- soma 執行的 claude-agent-acp：0.101.0（讀自 ~/release/node_modules/@agentclientprotocol/claude-agent-acp/package.json）",
			"- npm 上最新的 claude-agent-acp：0.113.0（讀自 https://registry.npmjs.org/@agentclientprotocol/claude-agent-acp/latest）",
			"- soma 執行的 @agentclientprotocol/sdk：2.4.0（讀自 ~/release/node_modules/@agentclientprotocol/sdk/package.json）",
			"- npm 上最新的 @agentclientprotocol/sdk：2.12.0（讀自 https://registry.npmjs.org/@agentclientprotocol/sdk/latest）",
			"- soma 執行的 claude-agent-acp 內附的 Claude CLI：2.1.318（讀自 ~/release/node_modules/@agentclientprotocol/claude-agent-acp/node_modules/@anthropic-ai/claude-agent-sdk/package.json 的 claudeCodeVersion）",
			"- 人自己的 claude：2.1.332（讀自 ~/bin/claude --version）",
		].join("\n"),
	);
});

test("a registry failure leaves the latest unknown with why, asked once each, and the rest still read", async () => {
	const down = registry(async (url) => {
		if (url.endsWith("/sdk/latest"))
			throw new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND registry.npmjs.org") });
		return new Response("unavailable", { status: 503 });
	});
	expect(section(await read({ fetch: down.fetch }))).toBe(
		[
			"## 五、soma 的 agent 依賴版本（程式讀的，括號裡是讀取的來源）",
			"- soma 執行的 claude-agent-acp：0.101.0（讀自 ~/release/node_modules/@agentclientprotocol/claude-agent-acp/package.json）",
			"- npm 上最新的 claude-agent-acp：不知道，registry 回了 HTTP 503（試著讀 https://registry.npmjs.org/@agentclientprotocol/claude-agent-acp/latest）",
			"- soma 執行的 @agentclientprotocol/sdk：2.4.0（讀自 ~/release/node_modules/@agentclientprotocol/sdk/package.json）",
			"- npm 上最新的 @agentclientprotocol/sdk：不知道，fetch failed: getaddrinfo ENOTFOUND registry.npmjs.org（試著讀 https://registry.npmjs.org/@agentclientprotocol/sdk/latest）",
			"- soma 執行的 claude-agent-acp 內附的 Claude CLI：2.1.318（讀自 ~/release/node_modules/@agentclientprotocol/claude-agent-acp/node_modules/@anthropic-ai/claude-agent-sdk/package.json 的 claudeCodeVersion）",
			"- 人自己的 claude：2.1.332（讀自 ~/bin/claude --version）",
		].join("\n"),
	);
	expect(down.asked.sort()).toEqual(Object.keys(LATEST).sort());
});

test("no claude on the PATH is told as unknown, naming the PATH looked on", async () => {
	const versions = await read({ path: `${join(root, "empty")}:${join(root, "nowhere")}` });
	expect(section(versions).split("\n").slice(-2)).toEqual([
		"- soma 執行的 claude-agent-acp 內附的 Claude CLI：2.1.318（讀自 ~/release/node_modules/@agentclientprotocol/claude-agent-acp/node_modules/@anthropic-ai/claude-agent-sdk/package.json 的 claudeCodeVersion）",
		"- 人自己的 claude：不知道，PATH 上找不到 claude（試著讀 PATH=~/empty:~/nowhere）",
	]);
});

test("a registry and a claude that do not answer are cut off at the timeout", async () => {
	const hung = registry(
		(_url, init) =>
			new Promise((_resolve, reject) =>
				init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }),
			),
	);
	const started = Date.now();
	const versions = await read({ fetch: hung.fetch, path: join(root, "slow"), timeoutMs: 300 });
	expect(Date.now() - started).toBeLessThan(5_000);
	expect(versions.acp.latest).toEqual({
		unknown: "沒有在 0.3 秒內回答",
		from: "https://registry.npmjs.org/@agentclientprotocol/claude-agent-acp/latest",
	});
	expect(versions.cli.human).toEqual({ unknown: "沒有在 0.3 秒內回答", from: "~/slow/claude --version" });
});

test("a soma whose packages are not installed tells each of them unknown, never throwing", async () => {
	const versions = await read({ from: join(root, "empty/main.ts") });
	expect(versions.acp.running).toMatchObject({
		unknown: expect.stringContaining("@agentclientprotocol/claude-agent-acp"),
		from: "@agentclientprotocol/claude-agent-acp，從 ~/empty/main.ts 解析",
	});
	expect(versions.cli.bundled).toMatchObject({
		from: "@agentclientprotocol/claude-agent-acp，從 ~/empty/main.ts 解析",
	});
	expect(versions.sdk.running).toMatchObject({ from: "@agentclientprotocol/sdk，從 ~/empty/main.ts 解析" });
});
