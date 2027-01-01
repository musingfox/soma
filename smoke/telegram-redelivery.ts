// Telegram redelivery smoke over one SQLite file, one local fake Bot API kept across two processes, the fake agent side
// and no real Telegram endpoint:
//   1. a phone message 「派 <card> <repo>」 is admitted, and the core is killed with SIGKILL while the model is asked to
//      dispatch (SOMA_SMOKE_KILL_IN_DISPATCH=1): no message was sent and no agent started;
//   2. Telegram delivers the same update again to a reopened core: the interrupted round finishes and the chat gets one
//      confirmation, with one Telegram input and one job in the db, and one agent started across both processes.
// The agents started are counted from a file each child appends to before a start, so a killed child's count stays.
//   node smoke/telegram-redelivery.ts
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeBotApi } from "../src/adapters/fake-telegram/index.ts";
import { type Child, delay, run } from "./driver.ts";

const CHILD = fileURLToPath(new URL("./telegram-redelivery-child.ts", import.meta.url));
export const TOKEN = "123456:redelivery";
export const CHAT = 4242;
const PROBE_MS = 15_000;
const KILL = "SOMA_SMOKE_KILL_IN_DISPATCH";

type Report = { telegramInputs: number; jobs: string[] };

function check(ok: boolean, message: string): void {
	if (!ok) throw new Error(message);
}

export async function runTelegramRedeliverySmoke() {
	const api = new FakeBotApi(TOKEN);
	const directory = await mkdtemp(join(tmpdir(), "soma-redelivery-"));
	const children: Child[] = [];
	const card = `smoke-${Date.now().toString(36)}`;
	const starts = join(directory, "starts.jsonl");
	const started = async () =>
		(await readFile(starts, "utf8").catch(() => ""))
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as { pid: number; name: string });
	const probe = async <T>(what: string, child: Child, look: () => T | undefined): Promise<T> => {
		for (const deadline = Date.now() + PROBE_MS; ; await delay(100)) {
			const errors = child.lines.filter((line) => line.event === "bridge_error" || line.event === "telegram_error");
			check(errors.length === 0, `error: ${JSON.stringify(errors)}`);
			const found = look();
			if (found !== undefined) return found;
			check(Date.now() < deadline, `timed out after ${PROBE_MS} ms waiting for ${what}`);
		}
	};
	try {
		const apiBase = await api.listen();
		const db = join(directory, "soma.sqlite");
		const args = [db, apiBase, starts];
		const { [KILL]: _inherited, ...env } = process.env;

		const first = run(args, CHILD, { ...env, [KILL]: "1" });
		children.push(first);
		await first.next("started");
		const update = api.deliver(`派 ${card} ${directory}`, CHAT);
		await first.exited;
		check(first.process.signalCode === "SIGKILL", `the first core ended by ${first.process.signalCode}`);
		check(api.sent.length === 0, `sent before the kill: ${JSON.stringify(api.sent)}`);
		check((await started()).length === 0, `an agent started before the kill: ${JSON.stringify(await started())}`);
		const killed = { reactions: api.reactions.length, drafts: api.drafts.length };

		api.redeliver(update);
		const second = run(args, CHILD, env);
		children.push(second);
		await second.next("started");
		await probe("the confirmation", second, () => (api.sent.length > 0 ? true : undefined));
		// Room for a second confirmation, input or start to show, were the update admitted twice.
		await delay(3_000);
		const report = second.lines.findLast((line) => line.event === "report") as unknown as Report;
		const agents = await started();
		check(
			JSON.stringify(api.sent) === JSON.stringify([{ chat_id: CHAT, text: "已派工。", rich: true }]),
			`the chat got ${JSON.stringify(api.sent)}`,
		);
		check(report.telegramInputs === 1, `${report.telegramInputs} Telegram inputs after the redelivery`);
		check(JSON.stringify(report.jobs) === JSON.stringify([card]), `jobs ${JSON.stringify(report.jobs)}`);
		check(
			agents.length === 1 && agents[0]?.name === card && agents[0]?.pid === second.process.pid,
			`agents started: ${JSON.stringify(agents)}`,
		);
		return {
			card,
			requestId: `telegram:123456/${update.message.message_id}`,
			killed,
			sent: api.sent,
			telegramInputs: report.telegramInputs,
			jobs: report.jobs,
			agents,
		};
	} finally {
		for (const child of children) {
			if (child.process.exitCode === null && child.process.signalCode === null) child.process.kill("SIGKILL");
			await child.exited;
		}
		await api.close();
		await rm(directory, { recursive: true, force: true });
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	console.log(JSON.stringify(await runTelegramRedeliverySmoke()));
	console.log("PASS");
}
