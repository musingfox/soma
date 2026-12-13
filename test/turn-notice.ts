/**
 * Whether a notice entry's data is the event bridge's notice of a recorded turn that is no question: every turn has one,
 * so tests about other notices leave them out, as they leave other notices out of the tests about these.
 */
export function turnNotice(data: unknown): boolean {
	const notice = data as { class: string; content: string };
	return notice.class === "outcome" && notice.content.includes("這一輪結束了");
}
