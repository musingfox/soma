import type { Models } from "@earendil-works/pi-ai/models";
import type { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { directModel } from "../src/core/direct-model.ts";
import { SUMMARY_TOKENS, type Summarizer } from "../src/core/hold.ts";

/** The summary's direct call to the faux model, as `src/main.ts` makes it to the root's model. */
export function fauxSummarizer(
	models: Pick<Models, "completeSimple">,
	faux: ReturnType<typeof fauxProvider>,
): Summarizer {
	const model = faux.getModel();
	return {
		complete: directModel(models, model, model.id, SUMMARY_TOKENS),
		model: { api: model.api, provider: model.provider, id: model.id },
	};
}
