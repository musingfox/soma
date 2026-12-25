import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Turns the text to speak into an OGG/Opus file, the format a Telegram voice message takes. */
export type VoiceRenderer = (text: string) => Promise<Uint8Array>;

/** The most characters a voice message speaks: a phone listener wants the point, not the whole report. */
export const SPEECH_LIMIT = 300;
// A cut counts as near when it keeps at least this much of the limit.
const NEAR = SPEECH_LIMIT / 2;
// Half a second of speech at 32 kbit/s is about 2000 bytes; an encoded file with no audio is under 200.
const MIN_VOICE_BYTES = 500;
// Each of `say` and `ffmpeg` ends after this long, so a stuck process cannot hold the voice queue.
const RENDER_TIMEOUT_MS = 60_000;

/** The text of each line outside every fenced code block; a fence left open runs to the end. */
function withoutFences(markdown: string): string[] {
	const kept: string[] = [];
	let closing: RegExp | undefined;
	for (const line of markdown.split(/\r?\n/)) {
		if (closing !== undefined) {
			if (closing.test(line)) closing = undefined;
			continue;
		}
		// A backtick fence's info string holds no backtick: ```a``` on one line is inline code.
		const open = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/.exec(line);
		if (open?.[1] === undefined) {
			kept.push(line);
			continue;
		}
		const [mark] = open[1];
		closing = new RegExp(`^ {0,3}\\${mark}{${open[1].length},}\\s*$`);
	}
	return kept;
}

/** One line of markdown as the text it shows. */
function plainLine(line: string): string {
	if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) return "";
	// A table's separator row.
	if (/^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(line) && line.includes("|")) return "";
	return line
		.replace(/^ {0,3}#{1,6}\s+/, "")
		.replace(/^\s*>+\s?/, "")
		.replace(/^\s*[-*+]\s+/, "")
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/<\/?[a-zA-Z][^>]*>/g, "")
		.replace(/`+([^`]+)`+/g, "$1")
		.replace(/(\*\*|__)(.+?)\1/g, "$2")
		.replace(/~~(.+?)~~/g, "$1")
		.replace(/\*(.+?)\*/g, "$1")
		.replace(/(?<![\p{L}\p{N}])_(.+?)_(?![\p{L}\p{N}])/gu, "$1")
		.replace(/\|/g, " ")
		.replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
}

/** A sentence's end: always for a CJK mark, for `.`, `!` and `?` only before a space or the end, as in "v1.2". */
const endsSentence = (chars: readonly string[], at: number) => {
	const char = chars[at] ?? "";
	if ("。！？；".includes(char)) return true;
	return ".!?".includes(char) && (chars[at + 1] === undefined || /\s/.test(chars[at + 1] ?? ""));
};

/** `text` cut to `limit` characters after a sentence or at a line end when one is near, else at `limit`. */
function cut(text: string, limit: number): string {
	const chars = [...text];
	if (chars.length <= limit) return text;
	let end = chars[limit] === "\n" ? limit : 0;
	for (let at = limit - 1; end === 0 && at >= NEAR; at--) {
		if (chars[at] === "\n") end = at;
		else if (endsSentence(chars, at)) end = at + 1;
	}
	return chars
		.slice(0, end === 0 ? limit : end)
		.join("")
		.trim();
}

/**
 * What a ringing notice's voice speaks from: the notice's content, or, for a summary that is only the line counting the
 * notices its commit sends again, the contents of those notices.
 */
export type Spoken = string | readonly string[];

/**
 * What a notice says aloud when no script is written for it, and the form a written script is spoken in: its markdown
 * as plain text, with every fenced code block left out (a blocked agent's screen capture is no use to the ear) and
 * the rest cut to `SPEECH_LIMIT` characters; of several contents, those of each in turn. Empty when nothing is left.
 */
export function speechText(spoken: Spoken): string {
	const lines = (typeof spoken === "string" ? [spoken] : spoken)
		.flatMap(withoutFences)
		.map(plainLine)
		.filter((line) => line !== "");
	return cut(lines.join("\n"), SPEECH_LIMIT);
}

/** Writes what a ringing notice's voice says, from the raw content `Spoken` names; aborting `signal` gives up. */
export type SpeechWriter = (spoken: Spoken, signal: AbortSignal) => Promise<string>;

/** A system prompt and one user message, answered with the reply's text. */
export type SpeechComplete = (prompt: { system: string; user: string }, signal: AbortSignal) => Promise<string>;

/** Room for one or two spoken sentences in Chinese, a few times over. */
export const SPEECH_TOKENS = 500;
// The most of a notice the model reads: its head says who waits and on what, and a ringing notice is rarely longer.
// The notices a count-line summary counts share it.
const NOTICE_LIMIT = 4_000;

/** `text` within `limit` characters, marked `…` where it was cut. */
const within = (text: string, limit: number) => {
	const chars = [...text];
	return chars.length > limit ? `${chars.slice(0, limit).join("")}…` : text;
};

/**
 * How many characters of each of texts `lengths` long fit in `total`: each its equal share of what is left, the shorter
 * first, so a short one leaves the rest of its share to the longer ones.
 */
function shares(lengths: readonly number[], total: number): number[] {
	const given = lengths.map(() => 0);
	let left = total;
	const shortest = lengths.map((_, at) => at).sort((a, b) => (lengths[a] ?? 0) - (lengths[b] ?? 0));
	shortest.forEach((at, done) => {
		given[at] = Math.min(lengths[at] ?? 0, Math.floor(left / (shortest.length - done)));
		left -= given[at] ?? 0;
	});
	return given;
}

/**
 * The request that has a model write the script a ringing notice's voice speaks (ARCHITECTURE.md, "A ringing notice
 * is also sent as a voice message"): the notice, up to `NOTICE_LIMIT` characters, or the notices a summary that is only
 * its count line counts, each with its fenced blocks left out and cut to its share of that limit, so every one is read.
 */
export function speechPrompt(spoken: Spoken): { system: string; user: string } {
	const one = typeof spoken === "string";
	const system = [
		"You are soma, an assistant that watches coding agents and jobs for a human.",
		one
			? "The notice in the user message was just sent to that human, and you now tell it to them aloud, as a voice message they hear on the phone."
			: "The notices in the user message were just sent to that human, and you now tell them aloud, as one voice message they hear on the phone.",
		one
			? "Write what you would say: one or two short sentences in Traditional Chinese (繁體中文), never in English except"
			: "Write what you would say: one short sentence for each notice, in Traditional Chinese (繁體中文), never in English except",
		"for a name. Say only what the notice says: who (the agent or job, and where it works when the notice says, by its",
		"project or tab name) and what happened or what it asks. When it asks the human to decide, answer, approve, handle",
		"or note something (such as 要你決定, 要你回答, 在等你核准, 要你處理 or 要你注意), say so and what; when it gives a",
		"recommendation, say it too, as yours (我建議) unless the notice says whose it is. When it asks",
		"nothing, tell it as news.",
		"Add nothing of your own: no wait, decision, request, recommendation, reason or fact the notice does not state,",
		"and do not say whether the human needs to act unless the notice says so. Give a reason only in the notice's words.",
		"An agent name that ends in a random suffix of letters and digits, such as w-site-search-a41c, is an id: call that",
		"agent by the words before the suffix, without the w- in front (site-search 那個 agent).",
		"Never say an id, a hash, a session, branch or card name, a file path, code, a command, a URL, or the list of",
		"options or buttons. Do not read the screen out. Write for the ear: plain sentences, no markdown, no lists, no",
		"quotes.",
		"Reply with the sentences only.",
		"Three examples, each a notice and what you would say of it:",
		"(1) 要你決定：外部 agent hermes（session docs）在等你核准權限：「npm install marked」。建議選「Yes」，理由：它要用這個套件把文件轉成網頁。",
		"→ hermes 在等你核准安裝一個套件；我建議核准，理由是它要用這個套件把文件轉成網頁。",
		"(2) agent w-site-search-a41c（卡片 site-search）這一輪結束了：結果：完成。搜尋框加上了自動完成，測試都通過。",
		"→ site-search 那個 agent 這一輪做完了，搜尋框加上了自動完成，測試都通過。",
		"(3) 要你注意：atlas 的部署連續逾時三次。僅供參考：atlas 把日誌格式改完了。",
		"→ atlas 的部署連續逾時三次，要你注意；另外它把日誌格式改完了。",
	].join(" ");
	if (one) return { system, user: ["The notice:", "<<<", within(spoken.trim(), NOTICE_LIMIT), ">>>"].join("\n") };
	const notices = spoken.map((content) => withoutFences(content).join("\n").trim()).filter((content) => content !== "");
	const share = shares(
		notices.map((content) => [...content].length),
		NOTICE_LIMIT,
	);
	const user = [
		"The notices:",
		...notices.flatMap((content, at) => ["<<<", within(content, share[at] ?? 0), ">>>"]),
	].join("\n");
	return { system, user };
}

/** The script writer soma runs: `complete`, a direct, tool-free model request, asked with `speechPrompt`. */
export const speechWriter =
	(complete: SpeechComplete): SpeechWriter =>
	(content, signal) =>
		complete(speechPrompt(content), signal);

/**
 * Renders `text` on this Mac: `say` with the system's default voice writes an AIFF, which `ffmpeg` encodes as Opus in
 * an OGG container. The files live in a temp directory that is removed afterwards; aborting `signal` ends the
 * processes.
 */
export async function renderWithSay(text: string, signal?: AbortSignal): Promise<Uint8Array> {
	const dir = await mkdtemp(join(tmpdir(), "soma-voice-"));
	try {
		const aiff = join(dir, "voice.aiff");
		const ogg = join(dir, "voice.ogg");
		const options = { timeout: RENDER_TIMEOUT_MS, ...(signal !== undefined && { signal }) };
		// `--` so that a text starting with a dash is not read as an option.
		await run("say", ["-o", aiff, "--", text], options);
		await run("ffmpeg", ["-loglevel", "error", "-i", aiff, "-c:a", "libopus", "-b:a", "32k", ogg], options);
		const voice = await readFile(ogg);
		// `say` exits 0 and writes an AIFF with no audio when it cannot speak (seen in a sandboxed session), and ffmpeg then
		// encodes that without an error into a file of about 140 bytes: a voice message with nothing in it.
		if (voice.length < MIN_VOICE_BYTES) throw new Error("say rendered no audio");
		return voice;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
