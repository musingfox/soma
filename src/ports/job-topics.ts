import type { NoticeJob } from "./human.ts";

/** A job's topic as recorded: the job's key, and the job's name and newest notice there once a notice went to it. */
export interface JobTopic {
	readonly job: string;
	readonly name?: string;
	readonly notice?: string;
}

/**
 * What ends the lines soma writes above the human's words in an input about a topic's job: that there is no notice, or
 * the end of the newest one.
 */
export const NO_TOPIC_NOTICE = "soma 沒有記下送到這個討論串的通知。";
export const TOPIC_NOTICE_END = ">>>";

/**
 * The human's words in such an input, stored with soma's lines above them, a notice another agent may have written among
 * them. Cut after the last end, so a notice holding one never passes as the human's; words holding one lose what is
 * before it. Empty when there is no end.
 */
export function typedInTopic(content: string): string {
	const [, ...typed] = content.split(new RegExp(`^(?:${NO_TOPIC_NOTICE}|${TOPIC_NOTICE_END})\n\n`, "m"));
	return typed.at(-1) ?? "";
}

/** A recorded topic as a look for finished jobs' topics takes it: the last activity there, epoch ms, once one is kept. */
export interface RecordedTopic {
	readonly job: string;
	readonly thread: number;
	readonly active?: number;
}

/**
 * The topic each job's notices go to in a client's chat, by the job's key (`NoticeJob.key`): the thread of the topic the
 * client made for the job, recorded in soma's db, so after a restart the job's notices go on in the topic its earlier
 * ones went to, and with the newest notice sent there, so a message the human writes in the topic is known to be about
 * the job. Only the newest are kept.
 */
export interface JobTopics {
	/** The thread of `job`'s topic, if one is recorded. */
	find(job: string): Promise<number | undefined>;
	/** Records `thread` as `job`'s topic, in place of any before it. */
	record(job: string, thread: number): Promise<void>;
	/** Forgets `job`'s topic while it is still `thread`: the chat says that topic is gone. */
	forget(job: string, thread: number): Promise<void>;
	/**
	 * Records `notice`, the detail of a notice about `job` sent to its topic `thread`, or its text when it has none, as the
	 * newest there, cut to what is kept, with the job's name; a topic not recorded, or since replaced, is left.
	 */
	noticed(job: NoticeJob, thread: number, notice: string): Promise<void>;
	/** The job whose topic is `thread`, if one is recorded. */
	ofThread(thread: number): Promise<JobTopic | undefined>;
	/** Every topic recorded, oldest first. */
	recorded(): Promise<RecordedTopic[]>;
	/**
	 * Records `at` as the last activity in topic `thread`, a message soma sent there or the human wrote or pressed there,
	 * unless a later one is kept; a topic not recorded is left.
	 */
	active(thread: number, at: number): Promise<void>;
}
