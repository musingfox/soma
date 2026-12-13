import type { MessageClass, NoticeKind } from "./human.ts";

/**
 * What `soma notify` asks: `content` pushed to the human as soma pushes its own notice of that `noticeKind` and
 * `class`, under each client's policy for the class. Any process of soma's user may ask; no agent is named.
 */
export interface NotifyRequest {
	readonly content: string;
	readonly noticeKind: NoticeKind;
	readonly class: MessageClass;
}

/** `accepted` once the notice is written; a refusal's `reason` is for the caller, and nothing was written. */
export type NotifyReply = { readonly accepted: true } | { readonly accepted: false; readonly reason: string };
