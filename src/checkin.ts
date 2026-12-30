import type { Context } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import type { Config } from "./config.ts";
import { checkin } from "./core/extensions/checkin/index.ts";

/**
 * The check-in when the config turns it on: its extension and what starts its task. Off, nothing is installed and
 * nothing started, so it costs nothing; a check-in task a db already holds stays pending meanwhile, as the dream's does.
 * `available` are the tools the connected MCP servers expose: a listed tool none provides is logged here, at startup,
 * and each check runs with the listed tools that exist then.
 */
export function checkinWiring(
	config: Pick<Config, "checkin" | "language">,
	available: readonly string[],
	log: (message: string) => void = console.error,
) {
	const set = config.checkin;
	if (set === undefined) return { extensions: [], start: async () => {} };
	const missing = set.tools.filter((tool) => !available.includes(tool));
	if (missing.length > 0)
		log(
			`[soma] check-in: no connected MCP server provides ${missing.join(", ")}` +
				(missing.length === set.tools.length ? "; each check will fail until one does" : ""),
		);
	const checks = checkin({
		model: { provider: "anthropic", modelId: set.model },
		times: set.times,
		tools: set.tools,
		language: config.language,
	});
	return {
		extensions: [checks.extension],
		start: (root: Conversation, context: Context) => checks.startCheckin(root, context),
	};
}
