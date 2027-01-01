import type { BoardMessage, JobsView, JobView } from "../../ports/jobs.ts";

/** The jobs a board lists: a phone screen of them. The dispatch list keeps every job ever dispatched. */
export const BOARD_ROWS = 10;

/** What an older board says once a newer one is sent, since only the newest is kept up to date. */
export const BOARD_MOVED = "這份工作看板不再更新，請看最新的一份。";

/**
 * How long a job may wait for the human before the board sets it aside. soma keeps an agent's last 需要你 and does not
 * hear that the human dealt with it elsewhere, so old ones would hold the top of the board for good.
 */
export const WAITING_MS = 3 * 24 * 60 * 60 * 1000;

const asksHuman = (job: JobView) => job.status === "blocked" || (job.status !== "working" && job.outcome === "需要你");

const needsHuman = (job: JobView, now: number) => asksHuman(job) && now - Date.parse(job.updated) <= WAITING_MS;

function label(job: JobView, now: number): string {
	if (needsHuman(job, now)) return "🔴 等你";
	if (asksHuman(job)) return "⚪ 擱置";
	if (job.status === "working") return "🟢 進行中";
	if (job.status === "error" || job.outcome === "失敗") return "❌ 失敗";
	if (job.outcome === "完成") return "✅ 完成";
	return "⚪ 閒置";
}

const rank = (job: JobView, now: number) => (needsHuman(job, now) ? 0 : job.status === "working" ? 1 : 2);

// A code span keeps Telegram from linking a name such as `notes.md`; a backtick would end the span.
const code = (text: string) => `\`${text.replace(/[\s`]+/g, " ").trim() || "?"}\``;

/**
 * The board as rich-message markdown: what waits for the human first, then what runs, then the rest, newest first. A
 * list and not a table, whose narrow columns break a card's name on a phone.
 */
export function boardText(jobs: readonly JobView[], timeZone: string, now: number): string {
	if (jobs.length === 0) return "**工作看板**\n\n目前沒有工作。";
	const time = new Intl.DateTimeFormat("zh-TW", {
		timeZone,
		month: "numeric",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	});
	const sorted = [...jobs].sort((a, b) => rank(a, now) - rank(b, now) || b.updated.localeCompare(a.updated));
	const rows = sorted.slice(0, BOARD_ROWS).map((job) => {
		const repo = job.repo?.split("/").filter(Boolean).at(-1);
		// The space between date and time depends on the ICU data of the Node that runs.
		const at = time.format(new Date(job.updated)).replace(/\s+/g, " ");
		const where = [...(repo === undefined ? [] : [code(repo)]), at].join("，");
		return `- ${label(job, now)} ${code(job.card)}（${where}）`;
	});
	const waiting = jobs.filter((job) => needsHuman(job, now)).length;
	const working = jobs.filter((job) => job.status === "working").length;
	return [
		"**工作看板**",
		`等你 ${waiting} 件，進行中 ${working} 件`,
		rows.join("\n"),
		...(jobs.length > BOARD_ROWS ? [`另有 ${jobs.length - BOARD_ROWS} 件較早的工作未列出。`] : []),
	].join("\n\n");
}

export interface JobsBoardOptions {
	readonly jobs: JobsView;
	readonly message: BoardMessage;
	readonly timeZone: string;
	readonly now: () => number;
	/** Sends a board to `thread`, or the main chat, and returns its message id, if Telegram named one. */
	readonly post: (markdown: string, thread: number | undefined) => Promise<number | undefined>;
	readonly edit: (messageId: number, markdown: string) => Promise<unknown>;
	readonly onError: (error: unknown) => void;
}

/**
 * The one board kept up to date in the chat. `show` sends a new one, which the earlier one then points to; each change
 * of the jobs edits the newest. Everything runs one at a time, and an edit takes the jobs as they are when it runs, so
 * changes that came meanwhile go as one edit.
 */
export function jobsBoard({ jobs, message, timeZone, now, post, edit, onError }: JobsBoardOptions) {
	// What the newest board shows, as far as this process knows; none after a restart, whose first edit brings it up to date.
	let shown: string | undefined;
	let last: Promise<void> = Promise.resolve();
	let queued = false;
	const run = (step: () => Promise<void>) => {
		last = last.then(step).catch(onError);
	};
	const text = () => {
		const listed = jobs.current();
		return listed === undefined ? undefined : boardText(listed, timeZone, now());
	};
	const update = () => {
		if (queued) return;
		queued = true;
		run(async () => {
			queued = false;
			const next = text();
			if (next === undefined || next === shown) return;
			const board = await message.find();
			if (board === undefined) return;
			await edit(board, next);
			shown = next;
		});
	};
	update();
	const unsubscribe = jobs.subscribe(update);
	return {
		show: (thread: number | undefined) =>
			run(async () => {
				const next = text();
				if (next === undefined) {
					await post("現在讀不到工作清單，請稍後再試。", thread);
					return;
				}
				const before = await message.find();
				const sent = await post(next, thread);
				if (sent === undefined) return;
				await message.record(sent);
				shown = next;
				if (before !== undefined) await edit(before, BOARD_MOVED);
			}),
		close: () => {
			unsubscribe();
			return last;
		},
	};
}
