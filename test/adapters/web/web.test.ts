import { readFileSync } from "node:fs";
import { request } from "node:http";
import { connect } from "node:net";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { parseHTML } from "linkedom";
import { afterEach, expect, test, vi } from "vitest";
import { WebSocket as WsClient } from "ws";
import { FakeAgentPort } from "../../../src/adapters/fake-agent/index.ts";
import { FakeHumanPort } from "../../../src/adapters/fake-human/index.ts";
import {
	checkHost,
	ENTRY_KIND,
	MARKED_PATH,
	MAX_MESSAGE_BYTES,
	PAGE_MODULES,
	REPLY_REFUSED,
	startWeb,
	THREE_PATH,
	type WebMessage,
	type WebServer,
} from "../../../src/adapters/web/index.ts";
import { createPrompts } from "../../../src/adapters/web/page/choices.js";
import { askExtension } from "../../../src/core/extensions/ask/index.ts";
import { eventBridge } from "../../../src/core/extensions/dispatch/bridge.ts";
import { Dispatches } from "../../../src/core/extensions/dispatch/index.ts";
import { openHumanPort } from "../../../src/core/human-port.ts";
import type { HumanPort, ReplyOutcome } from "../../../src/ports/human.ts";

const HOST = "127.0.0.1";
const ID = "0123456789abcdef0123456789abcdef";
let servers: WebServer[] = [];
afterEach(async () => {
	await Promise.all(servers.map((server) => server.close()));
	servers = [];
});

async function serve<Human extends HumanPort = FakeHumanPort>(
	human: Human = new FakeHumanPort() as unknown as Human,
	heartbeatMs?: number,
) {
	const server = await startWeb({ host: HOST, port: 0, human, heartbeatMs });
	servers.push(server);
	return { human, server, base: `http://${HOST}:${server.port}` };
}

/** A page's socket: every message it got, in order, and a way to wait for the next. */
async function open(port: number) {
	const socket = new WebSocket(`ws://${HOST}:${port}/socket`);
	const received: WebMessage[] = [];
	socket.addEventListener("message", (event) => received.push(JSON.parse(String(event.data)) as WebMessage));
	await new Promise((resolve, reject) => {
		socket.addEventListener("open", resolve, { once: true });
		socket.addEventListener("error", reject, { once: true });
	});
	// The run state a new subscriber gets first; FakeHumanPort sends none, so the server's own is not asserted here.
	let seen = 0;
	const next = async () => {
		await vi.waitFor(() => expect(received.length).toBeGreaterThan(seen));
		return received[seen++] as WebMessage;
	};
	const send = (message: unknown) => socket.send(JSON.stringify(message));
	return { socket, received, next, send };
}

/** The status of a WebSocket upgrade with the given headers, which a refused one answers with. */
function upgradeStatus(port: number, headers: Record<string, string>): Promise<number | undefined> {
	return new Promise((resolve, reject) => {
		const req = request({
			host: HOST,
			port,
			path: "/socket",
			headers: {
				Connection: "Upgrade",
				Upgrade: "websocket",
				"Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
				"Sec-WebSocket-Version": "13",
				...headers,
			},
		});
		req.once("response", (response) => {
			response.resume();
			resolve(response.statusCode);
		});
		req.once("upgrade", (response, socket) => {
			socket.destroy();
			resolve(response.statusCode);
		});
		req.once("error", reject);
		req.end();
	});
}

test("serves the page, its stylesheet and its modules, and nothing else", async () => {
	const { base } = await serve();
	const page = await fetch(`${base}/`);
	expect(page.status).toBe(200);
	expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
	const html = await page.text();
	expect(html).toContain('name="viewport"');
	const css = await fetch(`${base}/house.css`);
	expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");
	for (const name of PAGE_MODULES) {
		const module = await fetch(`${base}/${name}`);
		expect([name, module.status, module.headers.get("content-type")]).toEqual([
			name,
			200,
			"text/javascript; charset=utf-8",
		]);
	}
	expect((await fetch(`${base}/secret`)).status).toBe(404);
	expect((await fetch(`${base}/`, { method: "POST", body: "x" })).status).toBe(405);
});

test("the page loads everything from soma itself: no external host, and every import is served", async () => {
	const { base } = await serve();
	const html = await (await fetch(`${base}/`)).text();
	const own = [html, await (await fetch(`${base}/house.css`)).text()];
	for (const name of PAGE_MODULES) own.push(await (await fetch(`${base}/${name}`)).text());
	// No fixed scheme either: a page served over https (serve mode) may open only a wss socket.
	for (const text of own) expect(text).not.toMatch(/(?:https?|wss?):\/\/|(?:^|["'(\s])\/\/[a-z0-9]/i);

	const importMap = JSON.parse(html.match(/<script type="importmap">([\s\S]*?)<\/script>/)?.[1] ?? "{}");
	const urls = [
		...Object.values<string>(importMap.imports),
		...[...html.matchAll(/(?:src|href)="([^"]*)"/g)].map((match) => match[1] as string),
	];
	expect(urls).toContain(`${THREE_PATH}three.module.js`);
	expect(urls).toContain(`${MARKED_PATH}marked.esm.js`);
	for (const url of urls) {
		if (url.startsWith("data:")) continue;
		expect(url).toMatch(/^\/[^/]/);
		expect([url, (await fetch(`${base}${url}`)).status]).toEqual([url, 200]);
	}
	// Every module a page module imports is either a vendored one, through the import map, or one of the page's own.
	const specifiers = own.slice(2).flatMap((text) => [...text.matchAll(/^import [^;]*?"([^"]+)";/gm)].map((m) => m[1]));
	expect(specifiers).toContain("three");
	expect(specifiers).toContain("marked");
	for (const specifier of specifiers) {
		const known = specifier === "three" || specifier === "marked";
		expect([specifier, known || PAGE_MODULES.includes(specifier?.replace(/^\.\//, "") ?? "")]).toEqual([
			specifier,
			true,
		]);
	}
	expect(Object.keys(importMap.imports).sort()).toEqual(["marked", "three"]);
});

/** The status of a GET for `path` sent exactly as written, where fetch would resolve its dot segments first. */
function rawStatus(port: number, path: string): Promise<number | undefined> {
	return new Promise((resolve, reject) => {
		const req = request({ host: HOST, port, path }, (response) => {
			response.resume();
			resolve(response.statusCode);
		});
		req.once("error", reject);
		req.end();
	});
}

test("serves three.js from the pinned dependency, as a JavaScript module", async () => {
	const pkg = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8"));
	const pinned: string = pkg.dependencies.three;
	expect(pinned).toMatch(/^[0-9]+\.[0-9]+\.[0-9]+$/);
	const installed = JSON.parse(
		readFileSync(new URL("../../../node_modules/three/package.json", import.meta.url), "utf8"),
	);
	expect(installed.version).toBe(pinned);
	const { base } = await serve();
	for (const name of ["three.module.js", "three.core.js"]) {
		const response = await fetch(`${base}${THREE_PATH}${name}`);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
		const local = readFileSync(new URL(`../../../node_modules/three/build/${name}`, import.meta.url), "utf8");
		expect(await response.text()).toBe(local);
	}
});

test("serves marked from the pinned dependency, as a JavaScript module, and it imports nothing", async () => {
	const pkg = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8"));
	const pinned: string = pkg.dependencies.marked;
	expect(pinned).toBe("18.1.1");
	const installed = JSON.parse(
		readFileSync(new URL("../../../node_modules/marked/package.json", import.meta.url), "utf8"),
	);
	expect(installed.version).toBe(pinned);
	const { base } = await serve();
	const response = await fetch(`${base}${MARKED_PATH}marked.esm.js`);
	expect(response.status).toBe(200);
	expect(response.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
	const body = await response.text();
	expect(body).toBe(readFileSync(new URL("../../../node_modules/marked/lib/marked.esm.js", import.meta.url), "utf8"));
	// A module with no import of its own cannot pull anything from elsewhere.
	expect(body).not.toMatch(/^\s*import\s/m);
	expect(body).not.toMatch(/\bimport\(/);
	// The markdown module is one of the page's own files.
	expect(PAGE_MODULES).toContain("markdown.js");
	expect((await fetch(`${base}/markdown.js`)).status).toBe(200);
});

test("a path that climbs out of the served files, or names an unlisted one, is not found", async () => {
	const { server } = await serve();
	for (const path of [
		`${THREE_PATH}../../package.json`,
		`${THREE_PATH}%2e%2e/%2e%2e/package.json`,
		`${THREE_PATH}..%2f..%2fpackage.json`,
		"/../package.json",
		"/node_modules/three/package.json",
		`${THREE_PATH}three.cjs`,
		`${MARKED_PATH}../../package.json`,
		`${MARKED_PATH}%2e%2e/%2e%2e/package.json`,
		`${MARKED_PATH}marked.umd.js`,
		`${MARKED_PATH}marked.esm.js.map`,
		MARKED_PATH,
		"/node_modules/marked/package.json",
		`${THREE_PATH}../three/package.json`,
		THREE_PATH,
		"//etc/passwd",
	]) {
		expect([path, await rawStatus(server.port, path)]).toEqual([path, 404]);
	}
});

test("a file is sent gzipped to a browser that takes it, and not again while unchanged", async () => {
	const { base } = await serve();
	const plain = await new Promise<{ encoding?: string; etag?: string; length: number }>((resolve, reject) => {
		const url = new URL(`${base}${THREE_PATH}three.core.js`);
		const req = request({
			host: url.hostname,
			port: url.port,
			path: url.pathname,
			headers: { "accept-encoding": "gzip" },
		});
		req.once("response", (response) => {
			const chunks: Buffer[] = [];
			response.on("data", (chunk: Buffer) => chunks.push(chunk));
			response.on("end", () =>
				resolve({
					encoding: response.headers["content-encoding"],
					etag: response.headers.etag,
					length: Buffer.concat(chunks).length,
				}),
			);
		});
		req.once("error", reject);
		req.end();
	});
	expect(plain.encoding).toBe("gzip");
	expect(plain.length).toBeLessThan(500_000);
	const again = await fetch(`${base}${THREE_PATH}three.core.js`, { headers: { "if-none-match": plain.etag ?? "" } });
	expect(again.status).toBe(304);
});

test("a message sent over the socket reaches HumanPort submit as a chat.web input", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	page.send({ type: "input", id: ID, text: "今天有什麼會" });
	expect(await page.next()).toEqual({ type: "accepted", id: ID });
	expect(human.inputs).toEqual([{ content: "今天有什麼會", entry: { kind: "chat.web" }, requestId: `web:${ID}` }]);
});

test("a resend keeps its requestId, so the core admits it once", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	page.send({ type: "input", id: ID, text: "hi" });
	expect(await page.next()).toEqual({ type: "accepted", id: ID });
	const again = await open(server.port);
	again.send({ type: "input", id: ID, text: "hi" });
	expect(await again.next()).toEqual({ type: "accepted", id: ID });
	expect(human.inputs.map((input) => input.requestId)).toEqual([`web:${ID}`]);
});

test("a message that is not an input is refused and never submitted", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	page.socket.send("not json");
	expect(await page.next()).toEqual({ type: "error", text: "not JSON" });
	page.send({ type: "input", id: "1", text: "a guessable id" });
	expect(await page.next()).toEqual({ type: "error", text: "not an input" });
	page.send({ type: "input", id: ID, text: "" });
	expect(await page.next()).toEqual({ type: "error", text: "not an input" });
	expect(human.inputs).toEqual([]);
});

test("the answer of the page's own turn comes back over the socket, to every open page", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	const other = await open(server.port);
	page.send({ type: "input", id: ID, text: "hi" });
	expect(await page.next()).toEqual({ type: "accepted", id: ID });
	human.emit({ type: "answer", requestId: `web:${ID}`, content: "你好" });
	expect(await page.next()).toEqual({ type: "answer", id: ID, text: "你好" });
	expect(await other.next()).toEqual({ type: "answer", id: ID, text: "你好" });
	human.emit({ type: "failure", requestId: `web:${ID}`, reason: "no model" });
	expect(await page.next()).toEqual({ type: "failure", id: ID, text: "no model", loud: true });
});

test("a stopped turn of the page's own sends no failure: the page only sees the run go idle", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	human.emit({ type: "run", state: "working" });
	human.emit({ type: "run", state: "idle" });
	human.emit({ type: "stopped", requestId: `web:${ID}` });
	human.emit({ type: "stopped", requestId: "telegram:7" });
	human.emit({ type: "answer", requestId: `web:${ID2}`, content: "下一個" });
	expect(await page.next()).toEqual({ type: "run", state: "working" });
	expect(await page.next()).toEqual({ type: "run", state: "idle" });
	expect(await page.next()).toEqual({ type: "answer", id: ID2, text: "下一個" });
	expect(page.received).toHaveLength(3);
});

test("the answer of a page's turn that asked a question says so, with no text or with some", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	human.emit({ type: "answer", requestId: `web:${ID}`, content: "", asked: true });
	expect(await page.next()).toEqual({ type: "answer", id: ID, text: "", asked: true });
	human.emit({ type: "answer", requestId: `web:${ID2}`, content: "想好再按。", asked: true });
	expect(await page.next()).toEqual({ type: "answer", id: ID2, text: "想好再按。", asked: true });
});

test("a failure carrying a provider's JSON error reaches the page as a readable sentence, its own turn's or not", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	// An Anthropic 401 as soma's failure reason carries it: the SDK's message is the status and the body whole.
	const body = {
		type: "error",
		error: { type: "authentication_error", message: "invalid x-api-key" },
		request_id: "req_011CVa1b2c3d4e5f6g7h8i9j",
	};
	const reason = `模型出錯：401 ${JSON.stringify(body)}`;
	human.emit({ type: "failure", requestId: `web:${ID}`, reason });
	human.emit({ type: "failure", requestId: "agent:fix-bug:3", reason, class: "outcome" });
	const readable = "模型出錯：401 authentication_error：invalid x-api-key";
	expect([await page.next(), await page.next()]).toEqual([
		{ type: "failure", id: ID, text: readable, loud: true },
		{ type: "failure", text: `agent:fix-bug:3 那一輪：${readable}`, loud: true },
	]);
});

test("the answer of a turn another interface started is not sent; a scheduled turn's is a report", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	human.emit({ type: "answer", requestId: "telegram:42", content: "for the phone chat" });
	human.emit({ type: "answer", requestId: "terminal:1793000000000", content: "for the terminal" });
	human.emit({ type: "failure", requestId: "telegram:43", reason: "theirs" });
	human.emit({ type: "answer", requestId: "agent:a:3", content: "a wake's answer, pushed by no one" });
	human.emit({ type: "notice", kind: "forwarded", requestId: `web:${ID}` });
	human.emit({ type: "answer", requestId: "schedule:7", content: "記得喝水", class: "outcome" });
	expect(await page.next()).toEqual({ type: "notice", kind: "report", text: "記得喝水", loud: true });
	expect(page.received).toHaveLength(1);
});

test("a push shown quietly here is shown without ringing, and a logged one is not sent", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	const quiet = { "chat.telegram": "ring", "chat.web": "quiet" } as const;
	const logged = { "chat.web": "log" } as const;
	human.emit({ type: "notice", kind: "question", class: "action", content: "q1", delivery: quiet });
	human.emit({ type: "notice", kind: "report", class: "outcome", content: "logged", delivery: logged });
	human.emit({ type: "answer", requestId: "schedule:1", content: "logged", class: "outcome", delivery: logged });
	human.emit({ type: "failure", requestId: "schedule:2", reason: "logged", class: "outcome", delivery: logged });
	human.emit({ type: "notice", kind: "report", class: "outcome", content: "r1", delivery: { "chat.web": "ring" } });
	human.emit({ type: "notice", kind: "report", class: "outcome", content: "r2" });
	const failure = { type: "failure", requestId: "agent:fix-bug:3", reason: "429", class: "outcome" } as const;
	human.emit({ ...failure, delivery: { "chat.terminal": "ring" } });
	human.emit({ type: "run", state: "working" });
	expect([await page.next(), await page.next(), await page.next(), await page.next(), await page.next()]).toEqual([
		{ type: "notice", kind: "question", text: "q1", loud: false },
		{ type: "notice", kind: "report", text: "r1", loud: true },
		{ type: "notice", kind: "report", text: "r2", loud: true },
		{ type: "failure", text: "agent:fix-bug:3 那一輪：429", loud: false },
		{ type: "run", state: "working" },
	]);
});

const ID2 = "fedcba9876543210fedcba9876543210";

test("a question soma asks reaches the page with its options; a press is the human's answer and runs a round", async () => {
	const context = BACKGROUND_CONTEXT;
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	const registry = createRegistry();
	const storage = new MemoryStorage();
	registry.install(askExtension({ storage, interfaces: ["chat.web"] }));
	const harness = await Harness.open(storage, { models, registry }, context);
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	harness.resume();
	const human = await openHumanPort(harness, root, new FakeAgentPort(), context);
	try {
		let heard = "";
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("ask", { question: "要我稍後再試嗎？", options: ["好", "不用"] })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("先停。"),
			(request) => {
				heard = JSON.stringify(request.messages.at(-1));
				return fauxAssistantMessage("好，稍後再試。");
			},
		]);
		const { server } = await serve(human);
		const page = await open(server.port);
		const other = await open(server.port);
		const until = async (who: typeof page, type: WebMessage["type"]) => {
			for (;;) {
				const message = await who.next();
				if (message.type === type) return message;
			}
		};
		page.send({ type: "input", id: ID, text: "部署失敗了" });
		const notice = await until(page, "notice");
		const choices = notice.type === "notice" ? notice.choices : undefined;
		const question = choices !== undefined && "question" in choices ? choices.question : undefined;
		expect(notice).toEqual({
			type: "notice",
			kind: "question",
			text: "要我稍後再試嗎？",
			loud: true,
			choices: {
				question,
				options: [
					{ id: "1", label: "好" },
					{ id: "2", label: "不用" },
				],
			},
		});
		await root.waitForIdle(context);

		page.send({ type: "say", id: ID2, question, option: "1" });
		const said = { type: "said", question, label: "好" };
		await vi.waitFor(() => expect(page.received).toContainEqual({ type: "answer", id: ID2, text: "好，稍後再試。" }));
		expect(page.received).toContainEqual({ type: "accepted", id: ID2 });
		expect(page.received).toContainEqual(said);
		await vi.waitFor(() => expect(other.received).toContainEqual(said));
		expect(JSON.parse(heard)).toMatchObject({ role: "user", content: "好" });

		// Settled: a second press, from a page that had not heard, admits nothing and names what was said.
		other.send({ type: "say", id: ID, question, option: "2" });
		await vi.waitFor(() => expect(other.received).toContainEqual({ ...said, id: ID }));
		await root.waitForIdle(context);
		expect(faux.state.callCount).toBe(3);
	} finally {
		await human.close();
		await harness.close(context);
	}
});

test("a press goes to say under the page's id; an unknown question is a failure", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	page.send({ type: "say", id: ID, question: "abc", option: "2" });
	expect(await page.next()).toEqual({ type: "accepted", id: ID });
	expect(human.said).toEqual([
		{ question: "abc", option: "2", input: { entry: { kind: "chat.web" }, requestId: `web:${ID}` } },
	]);
	expect(human.inputs).toEqual([]);
	expect(human.answers).toEqual([]);

	human.saidOutcome = { said: false, refusal: "no_question" };
	page.send({ type: "say", id: ID2, question: "abc", option: "1" });
	expect(await page.next()).toEqual({ type: "failure", id: ID2, text: "沒有送出：找不到這個問題", loud: true });
	page.send({ type: "say", id: ID2, question: "", option: "1" });
	expect(await page.next()).toEqual({ type: "error", text: "not an input" });
});

const OPTIONS = [
	{ id: "1", label: "Yes" },
	{ id: "2", label: "No" },
];
const PROMPT = { card: "fix-bug", fingerprint: "f1", options: OPTIONS };

test("a prompt's options reach every open page as the core gave them; a question's are as before", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	const other = await open(server.port);
	human.emit({ type: "notice", kind: "question", class: "action", content: "要讓它執行嗎？", choices: PROMPT });
	const notice = { type: "notice", kind: "question", text: "要讓它執行嗎？", loud: true, choices: PROMPT };
	expect(await page.next()).toEqual(notice);
	expect(await other.next()).toEqual(notice);
	const said = { question: "abc", options: OPTIONS, job: "fix-bug" };
	human.emit({ type: "notice", kind: "question", class: "action", content: "選一個", choices: said });
	expect(await page.next()).toEqual({ type: "notice", kind: "question", text: "選一個", loud: true, choices: said });
	// A job's 需要你 question that lists no options offers nothing to press, only a reply, in a field an old page ignores.
	const unlisted = { question: "def", options: [], job: "fix-bug" };
	human.emit({ type: "notice", kind: "question", class: "action", content: "要用哪個？", choices: unlisted });
	expect(await page.next()).toEqual({
		type: "notice",
		kind: "question",
		text: "要用哪個？",
		loud: true,
		reply: { question: "def" },
	});
	// One soma's model asked takes no reply.
	human.emit({
		type: "notice",
		kind: "question",
		class: "action",
		content: "哪個？",
		choices: { ...unlisted, job: undefined },
	});
	expect(await page.next()).toEqual({ type: "notice", kind: "question", text: "哪個？", loud: true });
});

const REPLY_ID = "fedcba9876543210fedcba9876543210";

test("a reply goes to HumanPort reply once, under the page's id, with no submit, say or respond, and answers that page", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	const other = await open(server.port);
	page.send({ type: "reply", id: REPLY_ID, target: PROMPT, text: "改做別的" });
	expect(await page.next()).toEqual({
		type: "replied",
		id: REPLY_ID,
		text: "已送出你的回覆",
		sent: true,
	});
	expect(human.replies).toEqual([
		{ target: PROMPT, text: "改做別的", input: { entry: { kind: "chat.web" }, requestId: `web:${REPLY_ID}` } },
	]);
	const question = { question: "def" };
	page.send({ type: "reply", id: ID, target: question, text: "用 staging" });
	await page.next();
	page.send({ type: "reply", id: ID, target: FOREIGN_PROMPT, text: "1" });
	await page.next();
	expect(human.replies.slice(1).map(({ target }) => target)).toEqual([question, FOREIGN_PROMPT]);
	expect([human.inputs, human.said, human.answers, human.foreignAnswers]).toEqual([[], [], [], []]);
	human.emit({ type: "run", state: "idle" });
	expect(await other.next()).toEqual({ type: "run", state: "idle" });
});

test("each outcome of a reply is told as Telegram tells it, under the page's prefixes, marked pending or open again", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	const outcomes: [ReplyOutcome, Omit<WebMessage & { type: "replied" }, "type" | "id">][] = [
		[
			{ sent: true, chose: "建議：Yes" },
			{ text: "已選：建議：Yes", sent: true },
		],
		[
			{ sent: true, declined: "No" },
			{ text: "已選：No，並送出你的回覆", sent: true },
		],
		[{ sent: true }, { text: "已送出你的回覆", sent: true }],
		[
			{ sent: "pending", declined: "No" },
			{ text: "已選：No，你的回覆等 agent 停下來就送出", sent: true, pending: true },
		],
		[
			{ sent: false, refusal: "not_waiting" },
			{ text: "沒有送出：這個項目已經不在等回答了", sent: false },
		],
		[
			{ sent: false, refusal: "no_button", buttons: 3 },
			{ text: "沒有送出：這個項目只有 1 到 3 號按鈕", sent: false, again: true },
		],
		[
			{ sent: false, refusal: "no_button", buttons: 1 },
			{ text: "沒有送出：這個項目只有 1 號按鈕", sent: false, again: true },
		],
		[
			{ sent: false, refusal: "no_decline" },
			{
				text: "沒有送出：這個提示沒有表示「不」的選項；要選哪個，按按鈕或寫按鈕的編號或文字，或到 agent 的畫面回答",
				sent: false,
				again: true,
			},
		],
		[
			{ sent: false, refusal: "auth" },
			{ text: "沒有送出：憑證要你親自處理", sent: false },
		],
		[
			{ sent: false, refusal: "unreadable" },
			{ text: "沒有送出：畫面讀不出選項，或游標停不到選項上，可以再送一次", sent: false, again: true },
		],
		[
			{ sent: false, refusal: "press_only" },
			{ text: "沒有送出：這個核准只能按按鈕決定", sent: false, again: true },
		],
		[
			{ sent: false, refusal: "blocked", declined: "No" },
			{ text: "已選：No，但agent 停在另一個提示上，沒有接收輸入，你的回覆沒有送出", sent: false },
		],
		[
			{ sent: false, refusal: "gone", declined: "No" },
			{ text: "已選：No，但agent 已經不在了，你的回覆沒有送出", sent: false },
		],
		[
			{ sent: false, refusal: "unsent", reason: "交接中" },
			{ text: "沒有送出：交接中", sent: false, again: true },
		],
		[
			{ sent: false, refusal: "unsent", reason: "rex closed", declined: "No" },
			{ text: "已選：No，但你的回覆沒有送出：rex closed", sent: false },
		],
		[
			{ sent: false, refusal: "unsure" },
			{ text: "不確定有沒有送出：出錯了，請到 agent 的畫面確認", sent: false },
		],
		[
			{ sent: false, refusal: "unsure", declined: "No" },
			{ text: "已選：No，但不確定你的回覆有沒有送出：出錯了，請到 agent 的畫面確認", sent: false },
		],
	];
	for (const [outcome, told] of outcomes) {
		human.replyOutcome = outcome;
		page.send({ type: "reply", id: REPLY_ID, target: PROMPT, text: "x" });
		expect([outcome, await page.next()]).toEqual([outcome, { type: "replied", id: REPLY_ID, ...told }]);
	}
});

test("a reply that throws is told unsure and reported", async () => {
	const human = new FakeHumanPort();
	human.reply = async () => {
		throw new Error("db closed");
	};
	const errors: unknown[] = [];
	const server = await startWeb({ host: HOST, port: 0, human, onError: (error) => errors.push(error) });
	servers.push(server);
	const page = await open(server.port);
	page.send({ type: "reply", id: REPLY_ID, target: PROMPT, text: "x" });
	expect(await page.next()).toEqual({
		type: "replied",
		id: REPLY_ID,
		text: "不確定有沒有送出：出錯了，請到 agent 的畫面確認",
		sent: false,
	});
	expect(errors).toEqual([new Error("db closed")]);
});

test("a malformed reply never reaches reply: under its id it is settled as refused, so the page stops resending it", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	const valid = { type: "reply", id: REPLY_ID, target: PROMPT, text: "x" };
	page.send({ ...valid, id: "1" });
	expect(await page.next()).toEqual({ type: "error", text: "not an input" });
	page.send({ ...valid, id: undefined });
	expect(await page.next()).toEqual({ type: "error", text: "not an input" });
	const refused = { type: "replied", id: REPLY_ID, text: REPLY_REFUSED, sent: false };
	for (const message of [
		{ ...valid, text: "" },
		{ ...valid, text: " \n " },
		{ ...valid, text: "長".repeat(100_001) },
		{ type: "reply", id: REPLY_ID, text: "x" },
		{ ...valid, extra: 1 },
		{ ...valid, target: { ...PROMPT, options: [] } },
		{ ...valid, target: { ...PROMPT, extra: 1 } },
		{ ...valid, target: { card: "fix-bug", options: PROMPT.options } },
		{ ...valid, target: { ...FOREIGN_PROMPT, foreign: undefined } },
		{ ...valid, target: { question: "" } },
		{ ...valid, target: { question: "def", job: "fix-bug" } },
		{ ...valid, target: { ...PROMPT, options: Array.from({ length: 33 }, (_, i) => ({ id: `${i}`, label: "x" })) } },
		{ ...valid, target: { ...PROMPT, options: [{ id: "1", label: "x".repeat(1001) }] } },
	]) {
		page.send(message);
		expect([message, await page.next()]).toEqual([message, refused]);
	}
	expect(human.replies).toEqual([]);
});

test("the final outcome of a page's reply that waited reaches every open page; another interface's reaches none", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	const other = await open(server.port);
	human.emit({ type: "replied", requestId: "telegram:12", outcome: { sent: true, declined: "No" } });
	human.emit({
		type: "replied",
		requestId: `web:${REPLY_ID}`,
		outcome: { sent: false, refusal: "gone", declined: "No" },
	});
	const told = {
		type: "replied",
		id: REPLY_ID,
		text: "已選：No，但agent 已經不在了，你的回覆沒有送出",
		sent: false,
	};
	expect(await page.next()).toEqual(told);
	expect(await other.next()).toEqual(told);
});

test("a respond press calls HumanPort respond once, with no say, submit or round, and answers the pressing page", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	const other = await open(server.port);
	page.send({ type: "respond", card: "fix-bug", option: "2", fingerprint: "f1" });
	expect(await page.next()).toEqual({ type: "responded", card: "fix-bug", fingerprint: "f1", sent: true });
	expect(human.answers).toEqual([{ card: "fix-bug", answer: { option: "2", fingerprint: "f1" } }]);
	expect(human.said).toEqual([]);
	expect(human.inputs).toEqual([]);
	// The other page hears of it from the job event, not from this answer.
	human.emit({ type: "run", state: "idle" });
	expect(await other.next()).toEqual({ type: "run", state: "idle" });
});

test("every refusal of a respond press is answered as refused, once, and never retried", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	const refusals = {
		no_job: "沒有送出：派工清單裡沒有這張卡片",
		not_blocked: "沒有送出：agent 已經不在等回答",
		stale: "沒有送出：提示已經變了",
		unknown_option: "沒有送出：沒有這個選項",
		auth: "沒有送出：憑證要你親自處理",
		unreadable: "沒有送出：畫面讀不出選項，或游標停不到選項上",
	} as const;
	for (const [refusal, text] of Object.entries(refusals) as [keyof typeof refusals, string][]) {
		human.outcome = { sent: false, refusal };
		page.send({ type: "respond", card: "fix-bug", option: "1", fingerprint: "f1" });
		expect(await page.next()).toEqual({
			type: "responded",
			card: "fix-bug",
			fingerprint: "f1",
			sent: false,
			text,
			refusal,
		});
	}
	await new Promise((resolve) => setTimeout(resolve, 50));
	expect(human.answers).toHaveLength(Object.keys(refusals).length);
	expect(page.received).toHaveLength(Object.keys(refusals).length);
});

test("a respond that throws is answered as outcome unknown, reported, and not retried", async () => {
	const human = new FakeHumanPort();
	let calls = 0;
	human.respond = async () => {
		calls += 1;
		throw new Error("rex closed");
	};
	const errors: unknown[] = [];
	const server = await startWeb({ host: HOST, port: 0, human, onError: (error) => errors.push(error) });
	servers.push(server);
	const page = await open(server.port);
	page.send({ type: "respond", card: "fix-bug", option: "1", fingerprint: "f1" });
	expect(await page.next()).toEqual({
		type: "responded",
		card: "fix-bug",
		fingerprint: "f1",
		sent: false,
		text: "不確定有沒有送出：出錯了，請到 agent 的畫面確認",
	});
	await new Promise((resolve) => setTimeout(resolve, 50));
	expect(calls).toBe(1);
	expect(errors).toEqual([new Error("rex closed")]);
});

test("a malformed respond message is rejected and never reaches respond", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	const valid = { type: "respond", card: "fix-bug", option: "1", fingerprint: "f1" };
	for (const message of [
		{ ...valid, card: "" },
		{ ...valid, option: "" },
		{ ...valid, fingerprint: "" },
		{ ...valid, option: 1 },
		{ ...valid, id: ID },
		{ type: "respond", card: "fix-bug", option: "1" },
		{ ...valid, card: "x".repeat(201) },
	]) {
		page.send(message);
		expect([message, await page.next()]).toEqual([message, { type: "error", text: "not an input" }]);
	}
	expect(human.answers).toEqual([]);
});

const FOREIGN_PROMPT = {
	foreign: "block:3f2b8c1e-6d4a-4f7e-9b2a-1c5d8e7f9a0b",
	key: "a1b2c3d4e5f6",
	fingerprint: "f00dbeef12345678",
	options: [
		{ id: "1", label: "建議：Yes" },
		{ id: "2", label: "No" },
	],
};

test("a foreign agent's decision item reaches the page with its options, in the order the core gave", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	human.emit({ type: "notice", kind: "question", class: "action", content: "要你決定", choices: FOREIGN_PROMPT });
	expect(await page.next()).toEqual({
		type: "notice",
		kind: "question",
		text: "要你決定",
		loud: true,
		choices: FOREIGN_PROMPT,
	});
});

test("a foreign press calls HumanPort respondForeign once by key, with no respond, say or submit", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	page.send({ type: "respondForeign", key: "a1b2c3d4e5f6", option: "1", fingerprint: "f00dbeef12345678" });
	expect(await page.next()).toEqual({
		type: "responded",
		key: "a1b2c3d4e5f6",
		fingerprint: "f00dbeef12345678",
		sent: true,
	});
	expect(human.foreignAnswers).toEqual([
		{ key: "a1b2c3d4e5f6", answer: { option: "1", fingerprint: "f00dbeef12345678" } },
	]);
	expect(human.answers).toEqual([]);
	expect(human.said).toEqual([]);
	expect(human.inputs).toEqual([]);
});

test("every refusal of a foreign press is answered as refused with its text, once", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	const refusals = {
		gone: "沒有送出：這個 agent 已經不在了",
		not_blocked: "沒有送出：agent 已經不在等回答",
		stale: "沒有送出：提示已經變了",
		auth: "沒有送出：憑證要你親自處理",
		unreadable: "沒有送出：畫面讀不出選項，或游標停不到選項上",
	} as const;
	for (const [refusal, text] of Object.entries(refusals) as [keyof typeof refusals, string][]) {
		human.outcome = { sent: false, refusal };
		page.send({ type: "respondForeign", key: "a1b2c3d4e5f6", option: "1", fingerprint: "f1" });
		expect(await page.next()).toEqual({
			type: "responded",
			key: "a1b2c3d4e5f6",
			fingerprint: "f1",
			sent: false,
			text,
			refusal,
		});
	}
	expect(human.foreignAnswers).toHaveLength(Object.keys(refusals).length);
});

test("the core's job event reaches every open page as the card, its state and a blocked prompt's fingerprint", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	const other = await open(server.port);
	const status = { state: "blocked", kind: "permission", msg: "Run ls?", fingerprint: "f1", options: OPTIONS } as const;
	human.emit({ type: "job", card: "fix-bug", agent: "fix-bug-1", status });
	human.emit({ type: "job", card: "fix-bug", agent: "fix-bug-1", status: { state: "working" } });
	human.emit({ type: "job", card: "fix-bug", agent: "fix-bug-1", status: { state: "blocked", kind: "auth" } });
	for (const who of [page, other])
		expect([await who.next(), await who.next(), await who.next()]).toEqual([
			{ type: "job", card: "fix-bug", state: "blocked", fingerprint: "f1" },
			{ type: "job", card: "fix-bug", state: "working" },
			{ type: "job", card: "fix-bug", state: "blocked" },
		]);
});

test("two pages offering a prompt withdraw it on one items event; the press of one reaches respond once", async () => {
	const { document } = parseHTML("<!doctype html><html><body></body></html>");
	const { human, server } = await serve();
	/** A page's socket driving a page's prompt controller, as page.js does. */
	const pageWith = async () => {
		const page = await open(server.port);
		const controller = createPrompts((message) => {
			page.send(message);
			return true;
		}, document);
		const boxes: HTMLElement[] = [];
		page.socket.addEventListener("message", (event) => {
			const message = JSON.parse(String(event.data)) as WebMessage;
			if (message.type === "notice" && message.choices !== undefined && "card" in message.choices)
				boxes.push(controller.offer(message.choices));
			else if (message.type === "items") controller.open(message);
			else if (message.type === "responded") controller.responded(message);
		});
		return { boxes };
	};
	const a = await pageWith();
	const b = await pageWith();
	human.emit({ type: "notice", kind: "question", class: "action", content: "要讓它執行嗎？", choices: PROMPT });
	await vi.waitFor(() => expect([a.boxes.length, b.boxes.length]).toEqual([1, 1]));
	const texts = (box: HTMLElement | undefined) =>
		[...(box?.querySelectorAll("button") ?? [])].map((each) => each.textContent);
	expect(texts(a.boxes[0])).toEqual(["Yes", "No"]);
	expect(texts(b.boxes[0])).toEqual(["Yes", "No"]);

	a.boxes[0]
		?.querySelectorAll("button")[0]
		?.dispatchEvent(new (document.defaultView as unknown as typeof globalThis).Event("click"));
	await vi.waitFor(() => expect(texts(a.boxes[0])).toEqual(["已選：Yes"]));
	expect(human.answers).toEqual([{ card: "fix-bug", answer: { option: "1", fingerprint: "f1" } }]);
	expect(texts(b.boxes[0])).toEqual(["Yes", "No"]);

	// The agent moved past the prompt: one items event withdraws it on every page.
	human.emit({ type: "items", open: { prompts: [], foreign: [], questions: [] } });
	await vi.waitFor(() => expect(texts(b.boxes[0])).toEqual(["已在別處處理"]));
	expect(texts(a.boxes[0])).toEqual(["已選：Yes"]);
	expect(human.answers).toHaveLength(1);
});

test("two pages offering a prompt answered on another interface both withdraw it on one items event", async () => {
	const { document } = parseHTML("<!doctype html><html><body></body></html>");
	const { human, server } = await serve();
	const pages = await Promise.all(
		[0, 1].map(async () => {
			const page = await open(server.port);
			const controller = createPrompts(() => true, document);
			const boxes: HTMLElement[] = [];
			page.socket.addEventListener("message", (event) => {
				const message = JSON.parse(String(event.data)) as WebMessage;
				if (message.type === "notice" && message.choices !== undefined && "card" in message.choices)
					boxes.push(controller.offer(message.choices));
				else if (message.type === "items") controller.open(message);
			});
			return boxes;
		}),
	);
	human.emit({ type: "notice", kind: "question", class: "action", content: "要讓它執行嗎？", choices: PROMPT });
	await vi.waitFor(() => expect(pages.map((boxes) => boxes.length)).toEqual([1, 1]));
	// Still waiting on the same prompt: nothing changes.
	const waiting = (fingerprint: string) => ({
		prompts: [{ card: "fix-bug", fingerprint }],
		foreign: [],
		questions: [],
	});
	human.emit({ type: "items", open: waiting("f1") });
	await new Promise((resolve) => setTimeout(resolve, 100));
	const texts = (box: HTMLElement | undefined) =>
		[...(box?.querySelectorAll("button") ?? [])].map((each) => each.textContent);
	expect(pages.map((boxes) => texts(boxes[0]))).toEqual([
		["Yes", "No"],
		["Yes", "No"],
	]);
	human.emit({ type: "items", open: waiting("f2") });
	await vi.waitFor(() => expect(pages.map((boxes) => texts(boxes[0]))).toEqual([["已在別處處理"], ["已在別處處理"]]));
});

test("a press that went to a job's agent settles the page's press, as no answer comes; one the job no longer waits on fails", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	human.saidOutcome = { said: true, label: "B", job: "pick" };
	page.send({ type: "say", id: ID, question: "abc", option: "2" });
	expect(await page.next()).toEqual({ type: "said", question: "abc", label: "B", id: ID });

	human.saidOutcome = { said: false, refusal: "not_waiting" };
	page.send({ type: "say", id: ID2, question: "abc", option: "1" });
	expect(await page.next()).toEqual({
		type: "failure",
		id: ID2,
		text: "沒有送出：agent 已經不在等這個回答",
		loud: true,
	});

	human.saidOutcome = { said: false, refusal: "unsent", reason: "acp agent pick is dormant: hangar is full" };
	page.send({ type: "say", id: ID2, question: "abc", option: "1" });
	expect(await page.next()).toEqual({
		type: "failure",
		id: ID2,
		text: "沒有送出：acp agent pick is dormant: hangar is full，可以再按一次",
		loud: true,
		again: true,
	});

	human.saidOutcome = { said: false, refusal: "unsure", label: "A" };
	page.send({ type: "say", id: ID2, question: "abc", option: "1" });
	expect(await page.next()).toEqual({
		type: "failure",
		id: ID2,
		text: "不確定有沒有送出：出錯了，請到 agent 的畫面確認",
		loud: true,
	});
});

test("a closed page unsubscribes", async () => {
	const human = new FakeHumanPort();
	let live = 0;
	const subscribe = human.subscribe.bind(human);
	human.subscribe = (listener) => {
		live += 1;
		const unsubscribe = subscribe(listener);
		return () => {
			live -= 1;
			return unsubscribe();
		};
	};
	const { server } = await serve(human);
	const page = await open(server.port);
	expect(live).toBe(1);
	page.socket.close();
	await vi.waitFor(() => expect(live).toBe(0));
});

/** A human port that counts its live subscribers. */
function countingHuman() {
	const human = new FakeHumanPort();
	const subscribers = { live: 0 };
	const subscribe = human.subscribe.bind(human);
	human.subscribe = (listener) => {
		subscribers.live += 1;
		const unsubscribe = subscribe(listener);
		return () => {
			subscribers.live -= 1;
			return unsubscribe();
		};
	};
	return { human, subscribers };
}

/** A peer that completes the handshake and then never reads or answers: a phone tab left in the background. */
async function openSilent(port: number) {
	const socket = connect({ host: HOST, port });
	socket.write(
		`GET /socket HTTP/1.1\r\nHost: ${HOST}:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
			"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
	);
	await new Promise((resolve) => socket.once("data", resolve));
	return socket;
}

test("closing the server completes while a page stays open and answers nothing", async () => {
	const { human, subscribers } = countingHuman();
	const { server } = await serve(human);
	const silent = await openSilent(server.port);
	const ended = new Promise((resolve) => silent.once("close", resolve));
	await vi.waitFor(() => expect(subscribers.live).toBe(1));
	const started = Date.now();
	await server.close();
	expect(Date.now() - started).toBeLessThan(2000);
	await ended;
	expect(subscribers.live).toBe(0);
	await server.close();
});

test("a page that stops answering pings is closed and unsubscribed; one that answers stays", async () => {
	const { human, subscribers } = countingHuman();
	// An event-loop stall longer than the interval leaves a pong unread at the next ping and drops the page that answers
	// too: on a loaded machine this file's stalls reach 137 ms.
	const { server } = await serve(human, 250);
	const url = `ws://${HOST}:${server.port}/socket`;
	const answering = new WsClient(url);
	const pings: number[] = [];
	answering.on("ping", () => pings.push(Date.now()));
	const silent = new WsClient(url, { autoPong: false });
	const silentClosed = new Promise((resolve) => silent.once("close", resolve));
	await Promise.all([answering, silent].map((client) => new Promise((resolve) => client.once("open", resolve))));
	expect(subscribers.live).toBe(2);
	await silentClosed;
	await vi.waitFor(() => expect(subscribers.live).toBe(1));
	// Three more pings on: the page that answers is still there.
	const seen = pings.length;
	await vi.waitFor(() => expect(pings.length).toBeGreaterThanOrEqual(seen + 3), { timeout: 2_000 });
	expect(answering.readyState).toBe(WsClient.OPEN);
	expect(subscribers.live).toBe(1);
	answering.close();
});

test("a message over 1 MiB closes the connection and is never submitted", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	const closed = new Promise<CloseEvent>((resolve) => page.socket.addEventListener("close", resolve, { once: true }));
	page.socket.send("x".repeat(MAX_MESSAGE_BYTES + 1));
	expect((await closed).code).toBe(1009);
	expect(human.inputs).toEqual([]);
});

test("a binary message closes the connection", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	const closed = new Promise<CloseEvent>((resolve) => page.socket.addEventListener("close", resolve, { once: true }));
	page.socket.send(new Uint8Array([1, 2, 3]));
	expect((await closed).code).toBe(1003);
	expect(human.inputs).toEqual([]);
});

test("only a page served from the configured address may open the socket", async () => {
	const { server } = await serve();
	const authority = `${HOST}:${server.port}`;
	expect(await upgradeStatus(server.port, { Host: authority })).toBe(101);
	expect(await upgradeStatus(server.port, { Host: authority, Origin: `http://${authority}` })).toBe(101);
	expect(await upgradeStatus(server.port, { Host: authority, Origin: "http://evil.example" })).toBe(403);
	// A name rebound to this address keeps the page's own origin, but not the Host.
	const rebound = `evil.example:${server.port}`;
	expect(await upgradeStatus(server.port, { Host: rebound, Origin: `http://${rebound}` })).toBe(403);
});

test("refuses a wildcard or a name for the host", async () => {
	for (const host of ["0.0.0.0", "::", "0:0:0:0:0:0:0:0", "localhost", ""]) {
		expect(() => checkHost(host)).toThrow(/web host must/);
		await expect(startWeb({ host, port: 0, human: new FakeHumanPort() })).rejects.toThrow(/web host must/);
	}
});

test("listens on the configured address only", async () => {
	const { server } = await serve();
	const refused = await new Promise<string>((resolve) => {
		const socket = connect({ host: "::1", port: server.port });
		socket.once("connect", () => {
			socket.destroy();
			resolve("connected");
		});
		socket.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "error"));
	});
	expect(refused).toBe("ECONNREFUSED");
});

// Serve mode: loopback behind `tailscale serve`, which sets the login header and keeps the public Host.
const ORIGIN = "https://nick-mac-mini.tail361ef.ts.net:8445";
const AUTHORITY = "nick-mac-mini.tail361ef.ts.net:8445";
const LOGIN = "musingfox@github";
const SERVED = { Host: AUTHORITY, "Tailscale-User-Login": LOGIN };

async function serveBehind(human = new FakeHumanPort(), heartbeatMs?: number) {
	const server = await startWeb({ host: HOST, port: 0, human, heartbeatMs, serve: { origin: ORIGIN, login: LOGIN } });
	servers.push(server);
	return { human, server };
}

/** The status of a GET for `path` with exactly the given headers, Host included, which fetch would not let us set. */
function getStatus(port: number, path: string, headers: Record<string, string>): Promise<number | undefined> {
	return new Promise((resolve, reject) => {
		const req = request({ host: HOST, port, path, headers }, (response) => {
			response.resume();
			resolve(response.statusCode);
		});
		req.once("error", reject);
		req.end();
	});
}

test("serve mode: a request needs the configured login, else 403, whatever the path or method", async () => {
	const { server } = await serveBehind();
	const { port } = server;
	expect(await getStatus(port, "/", SERVED)).toBe(200);
	expect(await getStatus(port, "/house.css", SERVED)).toBe(200);
	expect(await getStatus(port, "/", { Host: AUTHORITY })).toBe(403);
	expect(await getStatus(port, "/", { Host: AUTHORITY, "Tailscale-User-Login": "someone@github" })).toBe(403);
	expect(await getStatus(port, "/", { Host: AUTHORITY, "Tailscale-User-Login": "" })).toBe(403);
	expect(await getStatus(port, "/", { Host: AUTHORITY, "Tailscale-User-Login": `${LOGIN}, ${LOGIN}` })).toBe(403);
	// The 403 comes before the allowlist's 404.
	expect(await getStatus(port, "/secret", { Host: AUTHORITY })).toBe(403);
	expect(await getStatus(port, "/secret", SERVED)).toBe(404);
	const post = await new Promise<number | undefined>((resolve, reject) => {
		const req = request({ host: HOST, port, path: "/", method: "POST", headers: { Host: AUTHORITY } }, (response) => {
			response.resume();
			resolve(response.statusCode);
		});
		req.once("error", reject);
		req.end("x");
	});
	expect(post).toBe(403);
});

test("serve mode: the Host must be the origin's, whatever the login", async () => {
	const { server } = await serveBehind();
	const login = { "Tailscale-User-Login": LOGIN };
	expect(await getStatus(server.port, "/", { ...login, Host: `${HOST}:${server.port}` })).toBe(403);
	expect(await getStatus(server.port, "/", { ...login, Host: "nick-mac-mini.tail361ef.ts.net" })).toBe(403);
	expect(await getStatus(server.port, "/", { ...login, Host: `evil.example:8445` })).toBe(403);
});

test("serve mode: the upgrade needs the login, the origin's Host and, when sent, the origin, before any handshake", async () => {
	const { server } = await serveBehind();
	const { port } = server;
	expect(await upgradeStatus(port, SERVED)).toBe(101);
	expect(await upgradeStatus(port, { ...SERVED, Origin: ORIGIN })).toBe(101);
	expect(await upgradeStatus(port, { Host: AUTHORITY })).toBe(403);
	expect(await upgradeStatus(port, { Host: AUTHORITY, Origin: ORIGIN })).toBe(403);
	expect(await upgradeStatus(port, { Host: AUTHORITY, "Tailscale-User-Login": "someone@github" })).toBe(403);
	expect(await upgradeStatus(port, { ...SERVED, Origin: "http://evil.example" })).toBe(403);
	// Neither the plain-http form of the origin nor the loopback page's own origin is the page serve publishes.
	expect(await upgradeStatus(port, { ...SERVED, Origin: `http://${AUTHORITY}` })).toBe(403);
	expect(await upgradeStatus(port, { ...SERVED, Origin: `http://${HOST}:${port}` })).toBe(403);
	expect(await upgradeStatus(port, { ...SERVED, Origin: "https://nick-mac-mini.tail361ef.ts.net" })).toBe(403);
	expect(await upgradeStatus(port, { ...SERVED, Host: `${HOST}:${port}` })).toBe(403);
});

test("serve mode: a refused upgrade never reaches the WebSocket server", async () => {
	const human = new FakeHumanPort();
	const { server } = await serveBehind(human);
	const refused = new WsClient(`ws://${HOST}:${server.port}/socket`, { headers: { Host: AUTHORITY } });
	const status = await new Promise<number | undefined>((resolve) => {
		refused.once("unexpected-response", (_request, response) => resolve(response.statusCode));
		refused.once("error", () => {});
	});
	expect(status).toBe(403);
	expect(human.inputs).toEqual([]);
});

test("serve mode: a page with the login and the origin talks over the socket, and the limits hold", async () => {
	const human = new FakeHumanPort();
	const { server } = await serveBehind(human);
	const headers = { ...SERVED, Origin: ORIGIN };
	const open = new WsClient(`ws://${HOST}:${server.port}/socket`, { headers });
	const received: WebMessage[] = [];
	open.on("message", (data) => received.push(JSON.parse(String(data)) as WebMessage));
	await new Promise((resolve, reject) => {
		open.once("open", resolve);
		open.once("error", reject);
	});
	open.send(JSON.stringify({ type: "input", id: ID, text: "hello" }));
	await vi.waitFor(() => expect(received).toContainEqual({ type: "accepted", id: ID }));
	expect(human.inputs).toHaveLength(1);

	const closed = new Promise<number>((resolve) => open.once("close", resolve));
	open.send("x".repeat(MAX_MESSAGE_BYTES + 1));
	expect(await closed).toBe(1009);
	expect(human.inputs).toHaveLength(1);
});

test("serve mode: closing completes while a page is open, and pings drop a page that does not answer", async () => {
	const { server } = await serveBehind(new FakeHumanPort(), 20);
	const page = new WsClient(`ws://${HOST}:${server.port}/socket`, { headers: SERVED });
	// Listened for from the start: a stall of 20 ms on a loaded machine leaves a pong unread at the next ping, and that
	// drops the page before close() runs.
	const left = new Promise((resolve) => page.once("close", resolve));
	await new Promise((resolve, reject) => {
		page.once("open", resolve);
		page.once("error", reject);
	});
	const pings: number[] = [];
	page.on("ping", () => pings.push(Date.now()));
	await vi.waitFor(() => expect(pings.length).toBeGreaterThan(0));
	await server.close();
	await left;
});

test("serve mode listens on 127.0.0.1 only", async () => {
	for (const host of ["100.101.102.103", "::1", "192.168.1.10"]) {
		await expect(
			startWeb({ host, port: 0, human: new FakeHumanPort(), serve: { origin: ORIGIN, login: LOGIN } }),
		).rejects.toThrow(/web serve mode must listen on 127\.0\.0\.1/);
	}
});

test("without serve, a login header is neither required nor consulted", async () => {
	const { server, base } = await serve();
	expect((await fetch(`${base}/`)).status).toBe(200);
	expect((await fetch(`${base}/`, { headers: { "Tailscale-User-Login": "anyone@github" } })).status).toBe(200);
	const authority = `${HOST}:${server.port}`;
	expect(await upgradeStatus(server.port, { Host: authority, "Tailscale-User-Login": "anyone@github" })).toBe(101);
});

test("the items waiting that a page was not open for come as one quiet message, each as its notice would", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	const question = { question: "q1", options: [], job: "fix-bug" };
	human.emit({
		type: "waiting",
		notices: [
			{ type: "notice", kind: "question", class: "action", content: "要讓它執行嗎？", choices: PROMPT },
			{
				type: "notice",
				kind: "question",
				class: "action",
				content: "需要你",
				choices: question,
				delivery: { [ENTRY_KIND]: "ring" },
			},
			// Kept in the history only here, as under a policy that holds it for the summary.
			{
				type: "notice",
				kind: "question",
				class: "action",
				content: "外部的",
				choices: FOREIGN_PROMPT,
				delivery: { [ENTRY_KIND]: "log", "chat.telegram": "ring" },
			},
		],
	});
	expect(await page.next()).toEqual({
		type: "waiting",
		notices: [
			{ type: "notice", kind: "question", text: "要讓它執行嗎？", loud: false, choices: PROMPT },
			{ type: "notice", kind: "question", text: "需要你", loud: false, reply: { question: "q1" } },
		],
	});
	// Nothing the page would have shown: no message.
	human.emit({
		type: "waiting",
		notices: [
			{
				type: "notice",
				kind: "question",
				class: "action",
				content: "外部的",
				choices: FOREIGN_PROMPT,
				delivery: { [ENTRY_KIND]: "log" },
			},
		],
	});
	human.emit({ type: "run", state: "idle" });
	expect(await page.next()).toEqual({ type: "run", state: "idle" });
});

const OFFER = {
	reopen: "soma-app-1a2b",
	turn: "0123456789ab",
	options: [{ id: "reopen", label: "在 rex 重新打開這個 session" }],
};

test("a report's offer to open a session again reaches the page; a press goes to HumanPort reopen once, answering that page", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	human.emit({ type: "notice", kind: "report", class: "outcome", content: "做完了。", choices: OFFER });
	expect(await page.next()).toEqual({ type: "notice", kind: "report", text: "做完了。", loud: true, choices: OFFER });

	page.send({ type: "reopen", card: "soma-app-1a2b", turn: "0123456789ab" });
	expect(await page.next()).toEqual({
		type: "reopened",
		card: "soma-app-1a2b",
		turn: "0123456789ab",
		opened: true,
		text: "已在 rex 打開：視窗 w",
	});
	expect(human.reopens).toEqual([{ turn: "0123456789ab", input: { entry: { kind: ENTRY_KIND } } }]);
	expect(human.said).toEqual([]);
	expect(human.answers).toEqual([]);
	expect(human.inputs).toEqual([]);
});

test("each outcome of a reopen press is told as Telegram tells it, and only a refusal may be pressed again", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	const reply = { type: "reopened", card: "soma-app-1a2b", turn: "0123456789ab", opened: false };
	const outcomes = [
		[
			{ opened: false, refusal: "refused", reason: "soma 還沒停掉它的 ACP process" },
			{ ...reply, text: "沒有打開：soma 還沒停掉它的 ACP process", again: true },
		],
		[
			{ opened: false, refusal: "settled" },
			{ ...reply, text: "已經從這份報告打開過了" },
		],
		[
			{ opened: false, refusal: "stale" },
			{ ...reply, text: "這份報告已經過時，沒有打開" },
		],
		[
			{ opened: false, refusal: "unsure" },
			{ ...reply, text: "不確定有沒有打開：請到 rex 的 hangar 確認" },
		],
	] as const;
	for (const [outcome, told] of outcomes) {
		human.reopenOutcome = outcome;
		page.send({ type: "reopen", card: "soma-app-1a2b", turn: "0123456789ab" });
		expect(await page.next()).toEqual(told);
	}
	expect(human.reopens).toHaveLength(outcomes.length);
});

test("a reopen that throws is reported, and answered as a press that may be made again", async () => {
	const human = new FakeHumanPort();
	human.reopen = async () => {
		throw new Error("the db is locked");
	};
	const errors: unknown[] = [];
	const server = await startWeb({ host: HOST, port: 0, human, onError: (error) => errors.push(error) });
	servers.push(server);
	const page = await open(server.port);
	page.send({ type: "reopen", card: "soma-app-1a2b", turn: "0123456789ab" });
	expect(await page.next()).toEqual({
		type: "reopened",
		card: "soma-app-1a2b",
		turn: "0123456789ab",
		opened: false,
		text: "沒有打開：出錯了，可以再按一次",
		again: true,
	});
	expect(errors).toEqual([new Error("the db is locked")]);
});

test("a malformed reopen message is rejected and never reaches reopen", async () => {
	const { human, server } = await serve();
	const page = await open(server.port);
	const valid = { type: "reopen", card: "soma-app-1a2b", turn: "0123456789ab" };
	for (const message of [
		{ ...valid, card: "" },
		{ ...valid, turn: "0123456789AB" },
		{ ...valid, turn: "0123" },
		{ ...valid, id: ID },
		{ type: "reopen", card: "soma-app-1a2b" },
		{ ...valid, card: "x".repeat(201) },
	]) {
		page.send(message);
		expect([message, await page.next()]).toEqual([message, { type: "error", text: "not an input" }]);
	}
	expect(human.reopens).toEqual([]);
});

test("a given-back hand-off's report reaches the page with its offer, and a press from the page opens one window", async () => {
	const context = BACKGROUND_CONTEXT;
	const models = createModels();
	models.setProvider(fauxProvider().provider);
	const harness = await Harness.open(new MemoryStorage(), { models, registry: createRegistry() }, context);
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	harness.resume();
	const agents = new FakeAgentPort();
	const human = await openHumanPort(harness, root, agents, context);
	try {
		await root.commit(async (tx) => {
			(await tx.doc(Dispatches, root.id)).jobs.push({
				card: "soma-app-1a2b",
				agent: "soma-app-1a2b",
				sessionId: "s",
				status: { state: "idle" },
				handoff: true,
				decisions: [],
			});
		}, context);
		const bridge = eventBridge(root, agents, context);
		agents.onStatus((event) => void bridge.handle(event));
		const { server } = await serve(human);
		const page = await open(server.port);

		agents.emit("soma-app-1a2b", { state: "working" });
		agents.finish("soma-app-1a2b", "結果：完成\n改好了。");
		await vi.waitFor(() => expect(agents.stopped).toEqual(["soma-app-1a2b"]));
		await vi.waitFor(() => expect(page.received.some((message) => message.type === "notice")).toBe(true));
		const notice = page.received.find((message) => message.type === "notice");
		const choices = notice?.type === "notice" ? notice.choices : undefined;
		const turn = choices !== undefined && "reopen" in choices ? choices.turn : "";
		expect(notice).toEqual({
			type: "notice",
			kind: "report",
			text: "agent soma-app-1a2b（卡片 soma-app-1a2b）這一輪結束了：\n結果：完成\n改好了。",
			loud: true,
			choices: { reopen: "soma-app-1a2b", turn, options: [{ id: "reopen", label: "在 rex 重新打開這個 session" }] },
		});

		page.send({ type: "reopen", card: "soma-app-1a2b", turn });
		await vi.waitFor(() =>
			expect(page.received).toContainEqual({
				type: "reopened",
				card: "soma-app-1a2b",
				turn,
				opened: true,
				text: "已在 rex 打開：視窗 soma-app-1a2b",
			}),
		);
		expect(agents.reopened).toEqual(["soma-app-1a2b"]);
	} finally {
		await human.close();
		await harness.close(context);
	}
});
