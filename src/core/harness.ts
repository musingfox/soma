import { mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from "@earendil-works/chord/context";
import { processLock, processLockState } from "@earendil-works/chord/workers/child";
import type { Api, AuthContext, Model } from "@earendil-works/pi-ai";
import { createModels, type MutableModels, type Provider } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import {
	AgentDoc,
	type CompactionSettings,
	type Conversation,
	createRegistry,
	type Extension,
	Harness,
	type HarnessOptions,
	type ModelRef,
	type Storage,
} from "@earendil-works/pi-durable";
// Published 1.3.0 still ships the node:sqlite driver here; pi c268154 moves it to
// @earendil-works/chord/sqlite/node, which no released chord exports yet.
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

export class DbLockedError extends Error {}

/** How long a start may take to take the db lock before it is refused, rather than waiting for the holder to exit. */
export const DB_LOCK_TAKE_MS = 2_000;

/** One soma per db: pi-durable does not stop a second process from writing the same SQLite file. */
export async function acquireDbLock(db: string): Promise<() => Promise<void>> {
	// The parent's real path, so /tmp and /private/tmp name one lock; the db itself may not exist yet. The parent is
	// made here because storage, which would otherwise make it, opens only after the lock.
	const absolute = resolve(db);
	mkdirSync(dirname(absolute), { recursive: true });
	const path = join(realpathSync(dirname(absolute)), basename(absolute));
	const locked = () => new DbLockedError(`another soma is already using ${path}`);
	// processLock waits while another process holds the lock, so a held lock is refused before the take, and the take
	// is bounded: another start can take the lock between the two reads, and this one must not wait for it to exit.
	if ((await processLockState(path, BACKGROUND_CONTEXT)) === "held") throw locked();
	const bound = AbortSignal.timeout(DB_LOCK_TAKE_MS);
	try {
		const lock = await processLock(path, withAbortSignal(bound, BACKGROUND_CONTEXT));
		return () => lock.release();
	} catch (error) {
		if (bound.aborted && error === bound.reason) throw locked();
		throw error;
	}
}

export const openStorage = (path: string): Promise<Storage> => openNodeSqliteStorage(path);

/** `provider` with each model's `compat.supportsMessageThreads` false, mapped once per list the provider publishes. */
function withoutMessageThreads(provider: Provider<Api>): Provider<Api> {
	const off = <M extends object>() => {
		let seen: readonly M[] | undefined;
		let mapped: readonly M[] = [];
		return (models: readonly M[]): readonly M[] => {
			if (seen !== models) {
				seen = models;
				mapped = models.map((model) => ({
					...model,
					compat: { ...(model as { compat?: object }).compat, supportsMessageThreads: false },
				}));
			}
			return mapped;
		};
	};
	const chat = off<ReturnType<Provider<Api>["getModels"]>[number]>();
	const all = off<NonNullable<ReturnType<NonNullable<Provider<Api>["getAllModels"]>>>[number]>();
	const { getAllModels } = provider;
	return {
		...provider,
		getModels: () => chat(provider.getModels()),
		...(getAllModels !== undefined && { getAllModels: () => all(getAllModels.call(provider)) }),
	};
}

/**
 * soma's models: pi-ai's Anthropic provider, with Anthropic's server-side message threads off on every model. pi-ai
 * 1.5.1 turned them on for api.anthropic.com whenever a request has a sessionId, which pi-durable gives every
 * generation; the human decided on 2026-12-11 that the Pi upgrade does not change what soma sends, so `thread` and its
 * beta stay out. Prompt caching is untouched: it follows `cacheRetention`, not this flag.
 */
export function anthropicModels(authContext: AuthContext): MutableModels {
	const models = createModels({ authContext });
	models.setProvider(withoutMessageThreads(anthropicProvider()));
	return models;
}

/** How far past `compactAt` a request waits for a compaction rather than letting it run in the background. */
export const COMPACT_BACKGROUND_TOKENS = 32_768;
/** pi-durable's own room for the answer, below which soma does not move the blocking threshold. */
export const COMPACT_RESERVE_TOKENS = 16_384;
/**
 * What a compaction keeps verbatim, in pi-durable's estimate of 3.5 characters a token. The human decided on about
 * 20000 real tokens (2026-11-18); measured on prod's root, which is mostly Chinese, an estimate of 20000 held 54000 to
 * 67000 real ones, and with the summary and the restated tools that put the context back at `compactAt` at once.
 */
export const COMPACT_KEEP_RECENT_TOKENS = 7_000;

/**
 * pi-durable's compaction for the root model: a compaction starts in the background once the context passes
 * `compactAt`, and a request waits for one once it passes `compactAt + COMPACT_BACKGROUND_TOKENS`. pi-durable counts
 * both down from the window (blocking above `contextWindow - reserveTokens`, background `backgroundTokens` below
 * that), so `reserveTokens` is what the window has beyond the blocking threshold. It is set for this model only, a
 * `modelOverrides` entry, since a reserve fitted to one window would block every request on a smaller one. Undefined,
 * so pi-durable's defaults apply, for a model the catalog does not know or a window too small for `compactAt`.
 */
export function rootCompaction(
	compactAt: number,
	model: Pick<Model<Api>, "provider" | "id" | "contextWindow"> | undefined,
): CompactionSettings | undefined {
	if (model === undefined) return undefined;
	const blocking = compactAt + COMPACT_BACKGROUND_TOKENS;
	if (blocking >= model.contextWindow - COMPACT_RESERVE_TOKENS) return undefined;
	return {
		modelOverrides: {
			[`${model.provider}/${model.id}`]: {
				reserveTokens: model.contextWindow - blocking,
				backgroundTokens: COMPACT_BACKGROUND_TOKENS,
				keepRecentTokens: COMPACT_KEEP_RECENT_TOKENS,
			},
		},
	};
}

/**
 * Moves `root` to `model` when its `pi.agent` names another, in one commit of pi-durable's `configure` that changes the
 * model alone, and logs the move; when they are equal it commits nothing. pi-durable's `harness.root` applies its
 * `agent` only to a root it makes, so without this a root kept the model it was made with after the config's changed,
 * and the compaction entry, keyed by the config's model, matched nothing. Called before any input reaches the root.
 */
export async function followConfigModel(
	harness: Pick<Harness, "snapshot">,
	root: Pick<Conversation, "id" | "configure">,
	model: ModelRef,
	context: Context,
): Promise<void> {
	const stored = (await harness.snapshot(AgentDoc, root.id, context))?.model;
	if (stored?.provider === model.provider && stored.modelId === model.modelId) return;
	await root.configure({ model }, context);
	console.error(`[soma] root model changed from ${stored?.modelId ?? "none"} to ${model.modelId}`);
}

/** `storage` is a path, or storage opened with `openStorage` that an extension also reads. */
export async function openHarness(
	storage: string | Storage,
	extensions: readonly Extension[],
	context: Context,
	overrides: Partial<Pick<HarnessOptions, "models" | "now" | "settings">> = {},
): Promise<Harness> {
	const registry = createRegistry();
	for (const extension of extensions) registry.install(extension);
	return Harness.open(
		typeof storage === "string" ? await openStorage(storage) : storage,
		{ models: createModels(), registry, ...overrides },
		context,
	);
}
