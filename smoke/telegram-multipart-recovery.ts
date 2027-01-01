// Telegram multipart recovery smoke over one SQLite file, one local fake Bot API kept across two processes, and no
// real Telegram endpoint:
//   1. child one answers a Telegram input with a text too long for one rich message, so it goes as HTML parts, and is
//      killed with SIGKILL right after the fake Bot API accepted part 0 (SOMA_SMOKE_KILL_AFTER_MULTIPART_PART=0);
//   2. a second input is queued and sendMessage is held, then child two opens the same SQLite against the same fake
//      Bot API: it sends every part in source order, with at most a duplicated prefix, before the answer to the second
//      input, which is queued behind it while the resumed part is held;
//   3. the durable delivery record turns terminal only after every part's receipt, and names a part sent twice as
//      uncertain.
// Every wait is a bounded probe on the children's lines or the fake Bot API's receipts; a timeout prints both.
//   node smoke/telegram-multipart-recovery.ts
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeBotApi } from "../src/adapters/fake-telegram/index.ts";
import { messageParts } from "../src/adapters/telegram/index.ts";
import { type Child, delay, run } from "./driver.ts";

const CHILD = fileURLToPath(new URL("./telegram-multipart-recovery-child.ts", import.meta.url));
export const TOKEN = "123456:multipart";
export const CHAT = 4242;
/** Over sendRichMessage's 32768 bytes, so it goes as HTML parts; each line names its place. */
export const LONG_ANSWER = Array.from(
	{ length: 600 },
	(_, line) => `line ${String(line).padStart(4, "0")} ${"x".repeat(60)}`,
).join("\n");
export const SHORT_ANSWER = "short answer";
const PROBE_MS = 15_000;
const KILL = "SOMA_SMOKE_KILL_AFTER_MULTIPART_PART";

type Stored = { state: string; count: number; receipts: (number | null)[]; uncertain: number[]; parts?: string[] };

function check(ok: boolean, message: string): void {
	if (!ok) throw new Error(message);
}

export async function runMultipartRecoverySmoke() {
	const api = new FakeBotApi(TOKEN);
	const directory = await mkdtemp(join(tmpdir(), "soma-multipart-"));
	const children: Child[] = [];
	const dump = () =>
		[
			...children.map((child, at) => `child ${at + 1} lines: ${JSON.stringify(child.lines)}`),
			`receipts: ${JSON.stringify(api.receipts.map(({ message_id, text }) => ({ message_id, text: text.slice(0, 20) })))}`,
		].join("\n");
	const probe = async <T>(what: string, look: () => T | undefined): Promise<T> => {
		for (const deadline = Date.now() + PROBE_MS; ; await delay(50)) {
			const found = look();
			if (found !== undefined) return found;
			if (Date.now() >= deadline) throw new Error(`timed out after ${PROBE_MS} ms waiting for ${what}\n${dump()}`);
		}
	};
	const exited = (child: Child) =>
		probe("the child's exit", () =>
			child.process.exitCode !== null || child.process.signalCode !== null ? true : undefined,
		);
	const line = (child: Child, event: string, match: (line: { [key: string]: unknown }) => boolean = () => true) =>
		child.lines.find((each) => each.event === event && match(each));
	try {
		const apiBase = await api.listen();
		const db = join(directory, "soma.sqlite");
		const parts = messageParts(LONG_ANSWER);
		check(parts.length >= 3, `the long answer goes as ${parts.length} parts`);
		const { [KILL]: _inherited, ...env } = process.env;

		const first = run([db, apiBase], CHILD, { ...env, [KILL]: "0" });
		children.push(first);
		await probe("child one armed", () => line(first, "armed"));
		const long = api.deliver("long", CHAT);
		await exited(first);
		check(first.process.signalCode === "SIGKILL", `child one ended by ${first.process.signalCode} (${dump()})`);
		check(
			JSON.stringify(api.receipts.map(({ text }) => text)) === JSON.stringify(parts.slice(0, 1)),
			`child one's receipts are not part 0 alone\n${dump()}`,
		);
		check(line(first, "delivery-terminal") === undefined, `child one's record turned terminal\n${dump()}`);
		const killedAt = api.receipts.length;

		// Queued before child two starts, and answered while the resumed part is held: only order keeps it behind.
		const next = api.deliver("next", CHAT);
		api.stalling.add("sendMessage");
		const second = run([db, apiBase], CHILD, env);
		children.push(second);
		await probe("child two's resumed part held at the endpoint", () => (api.holding > 0 ? true : undefined));
		await probe("child two's answer to the second input", () =>
			line(second, "answer", (each) => each.requestId === `telegram:123456/${next.message.message_id}`),
		);
		check(
			api.receipts.length === killedAt,
			`a message went while the resumed part was held: it overtook the reply\n${dump()}`,
		);
		check(line(second, "delivery-terminal") === undefined, `the record turned terminal before its parts\n${dump()}`);
		api.stalling.delete("sendMessage");
		api.release();
		const terminal = (await probe("the delivery record turning terminal", () => line(second, "delivery-terminal")))
			.record as Stored;
		await probe("the second input's answer at the endpoint", () =>
			api.receipts.some(({ text }) => text === SHORT_ANSWER) ? true : undefined,
		);
		second.process.stdin?.write("stop\n");
		await exited(second);
		check(second.process.exitCode === 0, `child two ended by ${second.process.exitCode ?? second.process.signalCode}`);

		const texts = api.receipts.map(({ text }) => text);
		const replied = texts.slice(0, -1);
		const duplicated = replied.length - parts.length;
		check(texts.at(-1) === SHORT_ANSWER, `the second input's answer is not last\n${dump()}`);
		check(duplicated === 0 || duplicated === 1, `${duplicated} parts beyond the reply's ${parts.length}\n${dump()}`);
		check(
			JSON.stringify(replied) === JSON.stringify([...parts.slice(0, duplicated), ...parts]),
			`the parts are not every part in source order after a duplicated prefix\n${dump()}`,
		);
		check(terminal.state === "delivered", `the record ended ${terminal.state}`);
		check(terminal.count === parts.length, `the record holds ${terminal.count} parts`);
		check(
			JSON.stringify(terminal.receipts) ===
				JSON.stringify(api.receipts.slice(duplicated, duplicated + parts.length).map(({ message_id }) => message_id)),
			`the record's receipts ${JSON.stringify(terminal.receipts)} are not the endpoint's\n${dump()}`,
		);
		check(
			JSON.stringify(terminal.uncertain) === JSON.stringify(duplicated === 1 ? [0] : []),
			`the record names ${JSON.stringify(terminal.uncertain)} uncertain with ${duplicated} duplicated`,
		);
		check(terminal.parts === undefined, "the terminal record still holds its parts");
		return {
			parts: parts.length,
			duplicated,
			receipts: api.receipts.map(({ message_id, text }, ordinal) => ({
				ordinal,
				message_id,
				part: text === SHORT_ANSWER ? "short" : parts.indexOf(text),
			})),
			record: terminal,
			long: long.message.message_id,
		};
	} finally {
		for (const child of children)
			if (child.process.exitCode === null && child.process.signalCode === null) child.process.kill("SIGKILL");
		await api.close();
		await rm(directory, { recursive: true, force: true });
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	console.log(JSON.stringify(await runMultipartRecoverySmoke()));
	console.log("PASS");
}
