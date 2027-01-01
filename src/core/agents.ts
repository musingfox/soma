import type { Context } from "@earendil-works/chord/context";
import {
	type AgentChange,
	type Conversation,
	type ConversationId,
	type Cursor,
	defineDoc,
	type Extension,
	type Harness,
	type Tx,
} from "@earendil-works/pi-durable";

/** The conversation of each agent besides the main one, which is the root, by the name the config gives the agent. */
export const Agents = defineDoc<{ agents: { name: string; conversationId: ConversationId }[] }>({
	kind: "soma.agents",
	version: 1,
	scope: "session",
	initial: () => ({ agents: [] }),
	checkpointWhen: () => false,
});

/**
 * The conversation of the agent `name`, made at its first start and found again at every later one, with `agent` set
 * anew each time, so it follows the config. An agent taken out of the config keeps its conversation, which stays its own.
 */
export async function openAgent(
	harness: Pick<Harness, "snapshot" | "conversation" | "createConversation">,
	name: string,
	agent: AgentChange,
	context: Context,
): Promise<Conversation> {
	const known = (await harness.snapshot(Agents, context))?.agents.find((each) => each.name === name);
	const conversation = known && (await harness.conversation(known.conversationId, context));
	if (conversation !== undefined) {
		await conversation.configure(agent, context);
		return conversation;
	}
	return harness.createConversation(
		{
			ownership: { kind: "ownerless" },
			agent,
			init: async (tx, conversationId) => {
				(await tx.doc(Agents)).agents.push({ name, conversationId });
			},
		},
		context,
	);
}

/**
 * What an agent runs with: every extension of `always`, those of `offered` that provide a tool `tools` lists, and of
 * their tools only the listed ones, in its order. `missing` are the listed names nothing in `offered` provides.
 */
export function agentTools(tools: readonly string[], always: readonly Extension[], offered: readonly Extension[]) {
	const found = tools.flatMap((name) => {
		for (const extension of offered) {
			const tool = extension.tools?.find((each) => each.name === name);
			if (tool !== undefined) return [{ extension, tool }];
		}
		return [];
	});
	const providers = new Set(found.map(({ extension }) => extension));
	return {
		extensions: [...always, ...offered.filter((extension) => providers.has(extension))],
		tools: found.map(({ tool }) => tool),
		missing: tools.filter((name) => !found.some(({ tool }) => tool.name === name)),
	};
}

export async function scanAll<T>(
	scan: (cursor?: Cursor) => Promise<{ items: readonly T[]; next?: Cursor }>,
): Promise<T[]> {
	const all: T[] = [];
	let cursor: Cursor | undefined;
	do {
		const page = await scan(cursor);
		all.push(...page.items);
		cursor = page.next;
	} while (cursor !== undefined);
	return all;
}

/**
 * The conversations of the agent `conversationId` belongs to: the agent's own and those its tasks made, by the home rule
 * (`home.ts`). One whose home is no agent's in `Agents` is the main agent's.
 */
export async function ownConversations(tx: Tx, conversationId: ConversationId): Promise<ConversationId[]> {
	const others = new Set((await tx.doc(Agents)).agents.map((each) => each.conversationId));
	const all = await scanAll((cursor) => tx.scanConversations({}, 100, cursor));
	const owners = new Map(all.map(({ id, owner }) => [id, owner?.conversationId]));
	const agentOf = (id: ConversationId) => {
		let home = id;
		for (let owner = owners.get(home); owner !== undefined; owner = owners.get(home)) home = owner;
		return others.has(home) ? home : undefined;
	};
	const agent = agentOf(conversationId);
	return all.flatMap(({ id }) => (agentOf(id) === agent ? [id] : []));
}
