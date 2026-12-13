import type { Api, Model } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";

/** A system prompt and one user message, answered with the reply's text. */
export type Complete = (prompt: { system: string; user: string }, signal: AbortSignal) => Promise<string>;

/**
 * One direct request to `model` through soma's own `models`, the provider and key the config names. Not a round of any
 * conversation: nothing is stored, no tool is offered, so the model can act on nothing, and `signal` aborts it
 * outright. A model the catalog does not know, or a request that ends in an error, throws.
 */
export function directModel(
	models: Pick<Models, "completeSimple">,
	model: Model<Api> | undefined,
	name: string,
	maxTokens: number,
): Complete {
	return async ({ system, user }, signal) => {
		if (model === undefined) throw new Error(`model ${name} is not in the provider's catalog`);
		const reply = await models.completeSimple(
			model,
			{ systemPrompt: system, messages: [{ role: "user", content: user, timestamp: Date.now() }] },
			{ signal, maxTokens },
		);
		if (reply.stopReason === "error" || reply.stopReason === "aborted") {
			throw new Error(reply.errorMessage ?? `the request ended ${reply.stopReason}`);
		}
		return reply.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
	};
}
