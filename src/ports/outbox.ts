/**
 * A message a client sends as several parts, recorded in soma's db before its first part goes and after each part's
 * receipt, so that a process killed between two parts leaves the rest to the next start. At least once, never exactly
 * once: the part that was going when the process died may have arrived, and goes again marked `uncertain`.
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
	/** By part, the endpoint's receipt (Telegram's message id), null until it came. */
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
	/** The endpoint accepted part `index` with `receipt`; the record turns `delivered` with the last part's receipt. */
	accepted(id: string, index: number, receipt: number): Promise<void>;
	/** Part `index` goes again after a restart without knowing whether the earlier try arrived. */
	uncertain(id: string, index: number): Promise<void>;
	/** The rest of the message will not go: the record turns `failed`, its parts without a receipt left so. */
	failed(id: string, reason: string): Promise<void>;
}
