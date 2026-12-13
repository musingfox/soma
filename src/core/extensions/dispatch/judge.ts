import type { Api, Model } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { directModel } from "../../direct-model.ts";
import { type Judge, judgementPrompt } from "../../domain/foreign.ts";

// One JSON object of an id and two sentences.
const MAX_TOKENS = 600;

/**
 * The judgement of a blocked foreign prompt as one direct, tool-free request to `model` (ARCHITECTURE.md "Foreign
 * agents"), so the model can act on no agent.
 */
export function modelJudge(models: Pick<Models, "completeSimple">, model: Model<Api> | undefined, name: string): Judge {
	const complete = directModel(models, model, name, MAX_TOKENS);
	return (input, signal) => complete(judgementPrompt(input), signal);
}
