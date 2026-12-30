// One side of the check-in crash tests in test/checkin.test.ts, run twice over one SQLite file, the check due at <at>
// (`soon`: 300 ms after the first process opened the db, however long it took to start) and an hour after each one:
//   wait <db> <at>     start the check-in; once its task sleeps before its first check, SIGKILL itself
//   answer <db> soon   start it; once the check's answer is stored, and before the notice's commit, SIGKILL itself
//   call <db> soon     start it; once the check model is asked, while the call runs, SIGKILL itself
//   resume <db> <at>   reopen and resume; once a check is recorded, report the notices, the checks, the check model's
//                      calls and the check conversation's submissions
import { AssistantEntry } from "@earendil-works/pi-durable";
import { CHECK_MODEL, openCore, slots } from "./checkin-core.ts";

const [mode, db, at] = process.argv.slice(2);
if (db === undefined || at === undefined) throw new Error("usage: checkin-child.ts wait|answer|call|resume <db> <at>");
const emit = (record: object) => console.log(JSON.stringify(record));
const kill = () => {
	process.kill(process.pid, "SIGKILL");
};

const soma = await openCore({
	db,
	resume: false,
	checkin: {
		nextTime:
			at !== "soon"
				? slots({ "08:00": Number(at) })
				: mode === "resume"
					? (_times, after) => after + 60 * 60_000
					: slots({ "08:00": Date.now() + 300 }),
	},
	...(mode === "call" && { onCheck: async () => kill() }),
});
if (mode === "resume") {
	// Read before the tasks resume, so it is what the crash left.
	const pinned = await soma.checkpoint();
	soma.harness.resume();
	await soma.startCheckin();
	while ((await soma.checks()).length === 0) await new Promise((resolve) => setTimeout(resolve, 50));
	// Long enough for a second notice of the same window to show.
	await new Promise((resolve) => setTimeout(resolve, 500));
	const checks = await soma.checks();
	emit({
		event: "done",
		notices: soma.notices().map((notice) => notice.content),
		checks,
		checkRequests: soma.requests.filter((request) => request.model === CHECK_MODEL).length,
		submissions: (await soma.submissions(checks[0]?.conversationId ?? -1)).map((submission) => submission.requestId),
		pinned,
	});
	await soma.close();
} else {
	if (mode === "answer")
		// Commit observers run before any wait the commit resolves, so the task never sees the answer it waits for.
		soma.harness.observeCommits({
			advance({ changes }) {
				for (const change of changes)
					if (
						change.type === "entry" &&
						change.value.conversationId !== soma.root.id &&
						AssistantEntry.is(change.value) &&
						change.value.model?.[0]?.role === "assistant" &&
						change.value.model[0].stopReason === "stop"
					)
						kill();
			},
			end() {},
		});
	soma.harness.resume();
	await soma.startCheckin();
	if (mode === "wait") {
		while ((await soma.checkpoint())?.status !== "sleeping") await new Promise((resolve) => setTimeout(resolve, 20));
		// A start slower than the wait would have checked already, and the kill would not be during the wait.
		if ((await soma.checks()).length > 0) process.exit(2);
		kill();
	}
	// A check that never comes would leave this process running past the test.
	setTimeout(() => process.exit(1), 10_000);
}
