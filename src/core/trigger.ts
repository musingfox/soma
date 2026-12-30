import type { Context } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import { MAX_PAYLOAD_BYTES, payloadTooLong, type TriggerReply, type TriggerRequest } from "../ports/trigger.ts";
import { triggerInput } from "./domain/trigger.ts";

/** The instruction of each trigger the config names, by name. */
export type Triggers = Readonly<Record<string, { readonly instruction: string }>>;

/**
 * `soma trigger`: one input to the root conversation, the instruction `triggers` gives the request's name with its
 * payload fenced as data. Its requestId is `trigger:<name>:<id>`, so the same request sent twice is admitted once, and
 * since it is among `PUSHED_ANSWERS` and `PUSHED_FAILURES` its answer or failure is pushed as a scheduled round's is. The
 * caller's `SOMA_AGENT` is the socket adapter's to refuse, as it refuses a dispatch; this checks the name and the size.
 */
export function triggerer(triggers: Triggers | undefined) {
	return async (
		conversation: Pick<Conversation, "submit">,
		{ name, id, payload }: TriggerRequest,
		context: Context,
	): Promise<TriggerReply> => {
		// Own keys only: a name such as constructor would otherwise find the prototype's.
		const trigger = triggers !== undefined && Object.hasOwn(triggers, name) ? triggers[name] : undefined;
		if (trigger === undefined) {
			return {
				accepted: false,
				reason:
					triggers === undefined
						? "the config soma started with has no triggers"
						: `the config soma started with has no trigger named "${name}"`,
			};
		}
		const bytes = Buffer.byteLength(payload, "utf8");
		if (bytes > MAX_PAYLOAD_BYTES) return { accepted: false, reason: payloadTooLong(bytes) };
		await conversation.submit(
			{
				type: "input",
				content: triggerInput(name, trigger.instruction, payload),
				whenBusy: "followUp",
				entry: { kind: `trigger.${name}` },
				requestId: `trigger:${name}:${id}`,
			},
			context,
		);
		return { accepted: true, id };
	};
}
