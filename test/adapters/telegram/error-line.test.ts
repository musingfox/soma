import { describe, expect, test } from "vitest";
import { errorForLog } from "../../../src/adapters/telegram/error-line.ts";

// The codes are what Node's fetch (undici 7) puts on `cause` of its "fetch failed" TypeError, seen by
// connecting to a socket that resets (ECONNRESET) and to an unroutable address (UND_ERR_CONNECT_TIMEOUT).
const fetchFailed = (code?: string): TypeError =>
	new TypeError("fetch failed", {
		cause: code === undefined ? undefined : Object.assign(new Error("socket"), { code }),
	});

describe("errorForLog", () => {
	test("a fetch failed caused by ECONNRESET is one line", () => {
		expect(errorForLog(fetchFailed("ECONNRESET"))).toBe("fetch failed (ECONNRESET)");
	});

	test("a fetch failed caused by a connect timeout is one line", () => {
		expect(errorForLog(fetchFailed("UND_ERR_CONNECT_TIMEOUT"))).toBe("fetch failed (UND_ERR_CONNECT_TIMEOUT)");
	});

	test("a fetch failed with no cause stays the whole error", () => {
		const error = fetchFailed();
		expect(errorForLog(error)).toBe(error);
	});

	test("a fetch failed whose cause has no code stays the whole error", () => {
		const error = new TypeError("fetch failed", { cause: new AggregateError([], "refused") });
		expect(errorForLog(error)).toBe(error);
	});

	test("any other error stays the whole error", () => {
		const error = new Error("sendMessage: Bad Request: chat not found", { cause: { code: "ECONNRESET" } });
		expect(errorForLog(error)).toBe(error);
		expect(errorForLog("plain")).toBe("plain");
	});
});
