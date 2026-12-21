/**
 * The topic each job's notices go to in a client's chat, by the job's key (`NoticeJob.key`): the thread of the topic the
 * client made for the job, recorded in soma's db, so after a restart the job's notices go on in the topic its earlier
 * ones went to. Only the newest are kept.
 */
export interface JobTopics {
	/** The thread of `job`'s topic, if one is recorded. */
	find(job: string): Promise<number | undefined>;
	/** Records `thread` as `job`'s topic, in place of any before it. */
	record(job: string, thread: number): Promise<void>;
	/** Forgets `job`'s topic while it is still `thread`: the chat says that topic is gone. */
	forget(job: string, thread: number): Promise<void>;
}
