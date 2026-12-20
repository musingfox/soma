/**
 * A message a client sends, in one part or several, recorded in soma's db before its first part goes and after each
 * part's receipt, so that a process killed before the endpoint took all of it leaves the rest to the next start. At
 * least once, never exactly once: the part that was going when the process died, or whose try got no answer, may have
 * arrived, and goes again marked `uncertain`.
 */
export interface DeliveryRecord {
	readonly id: string;
	/** The client whose message it is, by the entry kind it tags its inputs with. */
	readonly client: string;
	/** `delivered` once every part has a receipt; `failed` once the endpoint refused a part or it never answered. */
	readonly state: "sending" | "delivered" | "failed";
	/** The parts, in order, as the client sends them; dropped once the record is terminal. */
	readonly parts?: readonly string[];
	readonly count: number;
	/** What goes with the parts, in the client's own shape, as JSON; dropped once the record is terminal. */
	readonly extra?: unknown;
	/**
	 * By part, the endpoint's receipt (Telegram's message id), null until it came; 0 when the endpoint accepted the part
	 * without naming its message.
	 */
	readonly receipts: readonly (number | null)[];
	/** The parts sent again after a restart though an earlier try may have arrived: each may show twice. */
	readonly uncertain: readonly number[];
	/** Why a `failed` record failed. */
	readonly reason?: string;
}

/** One client's delivery records. A call that throws recorded nothing. */
export interface Outbox {
	/** The client's records still sending, oldest first. */
	pending(): Promise<DeliveryRecord[]>;
	/** Records a message about to go as `parts`, none of them sent yet. */
	open(record: { readonly id: string; readonly parts: readonly string[]; readonly extra?: unknown }): Promise<void>;
	/**
	 * The endpoint accepted part `index` with `receipt`; the record turns `delivered` once every part has one. The client
	 * writes it before the next part goes, and sends no further part of the message when it cannot.
	 */
	accepted(id: string, index: number, receipt: number): Promise<void>;
	/**
	 * Part `from` and every part after it go again after a restart: part `from`, whose earlier try may have arrived, and
	 * each later part that has a receipt are marked uncertain, and every receipt from `from` on is cleared, so the record
	 * turns `delivered` only with a receipt for each part this delivery sends.
	 */
	resend(id: string, from: number): Promise<void>;
	/**
	 * The message goes as `parts` with `extra` instead, from its first part, none of them sent: the form a client falls
	 * back to once the endpoint refused the one recorded. Every receipt is cleared; when a part of the form refused was
	 * marked uncertain, an earlier try of it may have shown, and part 0 of the new form is marked uncertain instead.
	 */
	replace(id: string, parts: readonly string[], extra?: unknown): Promise<void>;
	/** The rest of the message will not go: the record turns `failed`, its parts without a receipt left so. */
	failed(id: string, reason: string): Promise<void>;
}
