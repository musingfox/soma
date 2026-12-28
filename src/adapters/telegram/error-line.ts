/**
 * What the default `onError` prints for an error. A network blip makes `fetch` throw `TypeError: fetch failed`
 * with the reason (`ECONNRESET`, `UND_ERR_CONNECT_TIMEOUT`) in `cause.code`; its stack says nothing more, so it
 * becomes one line. Every other error, a fetch failed with no coded cause included, is returned whole.
 */
export function errorForLog(error: unknown): unknown {
	if (!(error instanceof Error) || error.message !== "fetch failed") return error;
	const code = (error.cause as { code?: unknown } | null | undefined)?.code;
	return typeof code === "string" && code !== "" ? `fetch failed (${code})` : error;
}
