import { expect, test } from "vitest";
import { runSmoke } from "../smoke/driver.ts";

test("a sleeping background task survives SIGKILL and fires once at until", { timeout: 30_000 }, async () => {
	// Both processes must have started before until, and each start takes up to 0.9 s on a loaded machine (0.2 s idle).
	const report = await runSmoke(10_000, 1_500);
	expect(report.wakeups).toBe(1);
	expect(report.firedAt).toBeGreaterThanOrEqual(report.until);
});
