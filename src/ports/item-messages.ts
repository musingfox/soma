import type { ReplyTarget } from "./human.ts";

/** A message a client sent carrying an item: what a reply to it answers, and the message showing its buttons, if any. */
export interface ItemMessage {
	readonly target: ReplyTarget;
	readonly buttons?: number;
}

/**
 * The messages a client sent carrying an item, a decision item, a job's 需要你 question or a foreign agent's turn end
 * that asks, recorded in soma's db once
 * the endpoint accepted them, so a reply to one finds its item after a restart too. Only the newest are kept.
 */
export interface ItemMessages {
	/** Records that `messageIds`, the parts of one message, carry `target`; `buttons` is the part showing its buttons. */
	record(messageIds: readonly number[], item: ItemMessage): Promise<void>;
	/** The item message `messageId` carries, if it is one recorded. */
	find(messageId: number): Promise<ItemMessage | undefined>;
}
