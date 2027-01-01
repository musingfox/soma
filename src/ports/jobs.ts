/** One job soma dispatched, as a client may show it: nothing of the card's text or the agent's words. */
export interface JobView {
	readonly card: string;
	readonly status: "idle" | "working" | "blocked" | "done" | "error";
	/** What the last finished turn came to (完成, 需要你, 失敗 or 未知); null before one finished. */
	readonly outcome: string | null;
	readonly repo: string | null;
	/** ISO time of the job's last change. */
	readonly updated: string;
}

/** The dispatch list as it stands. */
export interface JobsView {
	/** The jobs now; undefined while the list has not been read, which is not an empty list. */
	current(): readonly JobView[] | undefined;
	/** Calls `listener` after each change of what `current` gives; returns what ends it. */
	subscribe(listener: () => void): () => void;
}

/** A client's newest board message, kept in soma's db so that a restart goes on updating it. */
export interface BoardMessage {
	find(): Promise<number | undefined>;
	record(messageId: number): Promise<void>;
}
