/** A trigger's name, as the config's `triggers` keys it and `soma trigger` names it. */
export const TRIGGER_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

/**
 * The most a trigger's payload may be, in UTF-8 bytes: it comes from a program soma does not know, and goes whole into
 * the root conversation's context.
 */
export const MAX_PAYLOAD_BYTES = 16 * 1024;

/**
 * What `soma trigger` asks: one round of the root conversation on the instruction the config gives `name`, with
 * `payload` as data. `id` is made by the CLI, so the same request sent twice is admitted once.
 */
export interface TriggerRequest {
	readonly name: string;
	readonly id: string;
	readonly payload: string;
	/**
	 * The caller's `SOMA_AGENT`, when it had one: a trigger starts work, and an agent soma dispatched may not, so soma
	 * refuses a request that carries it, as it refuses such a dispatch.
	 */
	readonly agent?: string;
}

/** `accepted` once the input is admitted, with the request's id; a refusal's `reason` is for the caller, and nothing was admitted. */
export type TriggerReply =
	| { readonly accepted: true; readonly id: string }
	| { readonly accepted: false; readonly reason: string };

/** Why a trigger is refused when its caller is the agent of `card`; the CLI and the server say it alike. */
export const triggerRefusedForAgent = (card: string) =>
	`an agent soma dispatched cannot fire triggers (SOMA_AGENT=${card})`;

/** Why a payload of `bytes` UTF-8 bytes is refused; the CLI and the server say it alike. */
export const payloadTooLong = (bytes: number) =>
	`the payload is ${bytes} bytes, over the ${MAX_PAYLOAD_BYTES}-byte limit`;
