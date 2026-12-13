import type { Api, Model } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { type Judge, judgementPrompt } from "../../domain/foreign.ts";

// One JSON object of an id and two sentences.
const MAX_TOKENS = 600;

/**
 * The judgement of a blocked foreign prompt as one direct request to `model` through soma's own `models`, the provider
 * and key the config names (ARCHITECTURE.md "Foreign agents"). Not a round of any conversation: nothing is stored, no
 * tool is offered, so the model can act on no agent, and `signal` aborts it outright. A model the catalog does not
 * know, or a request that ends in an error, throws.
 */
export function modelJudge(models: Pick<Models, "completeSimple">, model: Model<Api> | undefined, name: string): Judge {
	return async (input, signal) => {
		if (model === undefined) throw new Error(`model ${name} is not in the provider's catalog`);
		const { system, user } = judgementPrompt(input);
		const reply = await models.completeSimple(
			model,
			{ systemPrompt: system, messages: [{ role: "user", content: user, timestamp: Date.now() }] },
			{ signal, maxTokens: MAX_TOKENS },
		);
		if (reply.stopReason === "error" || reply.stopReason === "aborted") {
			throw new Error(reply.errorMessage ?? `the request ended ${reply.stopReason}`);
		}
		return reply.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
	};
}
