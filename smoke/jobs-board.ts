// Jobs board smoke test: the real loomc draws a jobs file with a job in every status, and the bytes are a PNG of width
// 840 (the board's 420 points at loomc's 2x). Needs SOMA_LOOMC; without it nothing runs and the script says so.
//   SOMA_LOOMC=/path/to/loomc node smoke/jobs-board.ts
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderJobsBoard } from "../src/adapters/jobs/board.ts";

const loomc = process.env.SOMA_LOOMC?.trim();
if (!loomc) {
	console.log("SKIPPED: SOMA_LOOMC is unset; set it to the loomc executable to draw the board for real");
	process.exit(0);
}

const entry = (card: string, status: string, over: Record<string, unknown>, minute: number) => ({
	card,
	agent: card,
	sessionId: `session-${card}`,
	status,
	kind: null,
	outcome: null,
	repo: "/Users/me/workspace/soma",
	created: "2026-12-04T01:00:00.000Z",
	updated: `2026-12-04T0${minute}:00:00.000Z`,
	...over,
});
const jobs = [
	entry("idle-card", "idle", {}, 1),
	entry("working-card", "working", {}, 2),
	entry("blocked-card", "blocked", { kind: "question" }, 3),
	entry("done-card", "done", { outcome: "完成" }, 4),
	entry("needs-you-card", "done", { outcome: "需要你" }, 5),
	entry("error-card", "error", {}, 6),
];

const directory = await mkdtemp(join(tmpdir(), "soma-jobs-board-smoke-"));
try {
	const jobsPath = join(directory, "soma.sqlite.jobs.json");
	await writeFile(jobsPath, JSON.stringify({ version: 1, jobs }));
	const png = await renderJobsBoard({ loomc, jobsPath });
	const signature = Buffer.from(png.subarray(0, 8)).toString("hex");
	if (signature !== "89504e470d0a1a0a") throw new Error(`not a PNG: starts ${signature}`);
	// The IHDR chunk follows the signature: length, "IHDR", then width and height as big-endian 32-bit integers.
	const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
	const [width, height] = [view.getUint32(16), view.getUint32(20)];
	if (width !== 840) throw new Error(`the PNG is ${width} wide, expected 840`);
	console.log(`ok: a ${width}x${height} PNG of ${jobs.length} jobs, ${png.byteLength} bytes`);
} finally {
	await rm(directory, { recursive: true, force: true });
}
