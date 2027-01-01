import type { JobTopics, RecordedTopic } from "../../ports/job-topics.ts";
import type { JobsView, JobView } from "../../ports/jobs.ts";

/**
 * How long after a start the first look waits: by then the reports of the turns that finished while soma was down have
 * gone to their topics, and count as activity there.
 */
export const SWEEP_FIRST_MS = 10 * 60 * 1000;

/** How long between two looks after the first. */
export const SWEEP_EVERY_MS = 60 * 60 * 1000;

/** How long a finished job and its topic stay quiet before the topic is deleted (decided by the human on 2027-01-02). */
export const QUIET_MS = 3 * 24 * 60 * 60 * 1000;

const DISPATCHED = "card:";

/**
 * Whether `topic` is a finished job's whose topic may go at `now`: a job soma dispatched, in `jobs`, whose last finished
 * turn came to 完成 and that neither runs nor waits nor failed since, with no change to it nor activity in the topic for
 * `QUIET_MS`. `updated` alone does not say a job is quiet, since a second finished turn that ends as the first did does
 * not move it; its report in the topic does.
 */
function finished(jobs: readonly JobView[] | undefined, topic: RecordedTopic, now: number): boolean {
	if (topic.active === undefined) return false;
	const job = jobs?.find((each) => `${DISPATCHED}${each.card}` === topic.job);
	return (
		job !== undefined &&
		job.outcome === "完成" &&
		(job.status === "idle" || job.status === "done") &&
		now - Date.parse(job.updated) > QUIET_MS &&
		now - topic.active > QUIET_MS
	);
}

/** The messages on their way to a topic, by job key and by thread, so a topic is never deleted under one. */
export function queuedTopics() {
	const counts = new Map<string, number>();
	const add = (key: string, by: number) => {
		const count = (counts.get(key) ?? 0) + by;
		if (count === 0) counts.delete(key);
		else counts.set(key, count);
	};
	const keys = (job: string | undefined, thread: number | undefined) => [
		...(job === undefined ? [] : [`job:${job}`]),
		...(thread === undefined ? [] : [`thread:${thread}`]),
	];
	return {
		/** Holds a message about `job`, or to `thread`, until what it returns is called once it went or will not. */
		hold: (job: string | undefined, thread: number | undefined) => {
			const held = keys(job, thread);
			for (const key of held) add(key, 1);
			let released = false;
			return () => {
				if (released) return;
				released = true;
				for (const key of held) add(key, -1);
			};
		},
		holds: (job: string, thread: number) => keys(job, thread).some((key) => counts.has(key)),
	};
}

export interface TopicSweepOptions {
	readonly jobs: JobsView;
	readonly topics: JobTopics;
	readonly now: () => number;
	readonly setTimer: (run: () => void, ms: number) => () => void;
	readonly signal: AbortSignal;
	/** Runs `step` while no message about `job` looks up or makes its topic. */
	readonly alone: (job: string, step: () => Promise<void>) => Promise<void>;
	/** Whether a message to `job`'s topic `thread` is queued, or unsent in the outbox. */
	readonly busy: (job: string, thread: number) => Promise<boolean>;
	/** Deletes topic `thread`: `gone` when Telegram says there is no such topic; throws on any other failure. */
	readonly remove: (thread: number) => Promise<"deleted" | "gone">;
	/** Drops what the client keeps in memory of `job`'s topic `thread`, once it is deleted. */
	readonly dropped: (job: string, thread: number) => void;
	readonly log: (line: string) => void;
	readonly onError: (error: unknown) => void;
}

/**
 * Deletes the topics of finished jobs (`finished`): a first look `SWEEP_FIRST_MS` after the start, then one every
 * `SWEEP_EVERY_MS`, with no model round, until `signal` aborts. A topic recorded with no activity is stamped with the time
 * of the look that finds it, and left by that look. Right before each delete the job and the topic are read again, and
 * a topic a message is on its way to is left; once Telegram says the topic is deleted, or there is none, its record is
 * forgotten. A failure is reported and that topic is tried again at the next look. Returns what waits for a look under
 * way.
 */
export function sweepTopics(options: TopicSweepOptions): () => Promise<void> {
	const { jobs, topics, now, signal, onError } = options;
	let running: Promise<void> = Promise.resolve();
	let cancel = () => {};
	const reported = (error: unknown) => {
		if (!signal.aborted) onError(error);
	};
	const sweep = async (topic: RecordedTopic) => {
		const { job, thread } = topic;
		await options.alone(job, async () => {
			const again = (await topics.recorded()).find((each) => each.job === job && each.thread === thread);
			if (signal.aborted || again === undefined || !finished(jobs.current(), again, now())) return;
			if (await options.busy(job, thread)) return;
			const outcome = await options.remove(thread);
			options.log(
				outcome === "deleted"
					? `topics: deleted the topic of ${job} (thread ${thread}), finished and quiet for three days`
					: `topics: the topic of ${job} (thread ${thread}) was already gone; its record is forgotten`,
			);
			options.dropped(job, thread);
			await topics.forget(job, thread);
		});
	};
	const look = async () => {
		const at = now();
		const recorded = await topics.recorded();
		for (const topic of recorded) if (topic.active === undefined) await topics.active(topic.thread, at).catch(reported);
		for (const topic of recorded) {
			if (signal.aborted) return;
			if (finished(jobs.current(), topic, at)) await sweep(topic).catch(reported);
		}
	};
	const next = (ms: number) => {
		cancel = options.setTimer(() => {
			running = look()
				.catch(reported)
				.finally(() => {
					if (!signal.aborted) next(SWEEP_EVERY_MS);
				});
		}, ms);
	};
	if (!signal.aborted) next(SWEEP_FIRST_MS);
	signal.addEventListener("abort", () => cancel(), { once: true });
	return () => running;
}
