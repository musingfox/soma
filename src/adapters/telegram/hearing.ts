import { z } from "zod";

/**
 * The speech-to-text service a voice message from the human is transcribed by: the human's own, on the tailnet, taking
 * OpenAI's `POST /v1/audio/transcriptions` with no key.
 */
export interface SpeechToText {
	readonly url: string;
	readonly model: string;
}

/**
 * How long fetching a voice and transcribing it may take together. The update loop waits for it, and the service's
 * model unloads after 5 idle minutes on a machine that may be asleep, so a request can be slow or never answered.
 */
export const HEARING_MS = 60_000;
// getFile downloads files of up to 20 MB: https://core.telegram.org/bots/api#getfile
export const FILE_LIMIT = 20 * 1024 * 1024;
// Enough of a refusal's body for the log to say why; whisper-server's errors are plain text.
const EXCERPT = 200;

/** What the chat is told soma heard in a voice message, before anything is done with it. */
export const heardText = (transcript: string) => `聽到：${transcript}`;
export const NOT_TAKEN = "soma 沒有收下這則語音，所以什麼都沒做；可以再傳一次，或用文字打";
export const NOTHING_HEARD = "soma 在這則語音裡沒有聽到話，所以什麼都沒做；可以再傳一次，或用文字打";

// https://core.telegram.org/bots/api#voice and https://core.telegram.org/bots/api#file
const VoiceSchema = z.object({ file_id: z.string().min(1), file_size: z.number().optional() }).passthrough();
const FileSchema = z.object({ file_path: z.string().min(1), file_size: z.number().optional() }).passthrough();
const TranscriptSchema = z.object({ text: z.string() }).passthrough();

/** A transcript as one line: its ends trimmed and each line break inside one space. */
export const oneLine = (transcript: string) => transcript.trim().replace(/\r\n|\r|\n/g, " ");

export interface Hearing {
	readonly stt: SpeechToText;
	readonly apiBase: string;
	readonly token: string;
	/** getFile, called as the adapter calls every Bot API method, with its own bound. */
	readonly getFile: (fileId: string, signal: AbortSignal) => Promise<unknown>;
	/** `HEARING_MS` by default. */
	readonly ms?: number;
}

const tooBig = (bytes: number) => new Error(`the file is ${bytes} bytes, over the ${FILE_LIMIT} getFile takes`);

/** An error's message, with the code of a failed fetch's cause (`ECONNREFUSED`), which its message does not carry. */
function describe(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	const code = (error.cause as { code?: unknown } | null | undefined)?.code;
	return typeof code === "string" && code !== "" ? `${error.message} (${code})` : error.message;
}

async function transcribe(voice: unknown, { stt, apiBase, token, getFile }: Hearing, bound: AbortSignal) {
	const parsed = VoiceSchema.safeParse(voice);
	if (!parsed.success) throw new Error("the message's voice has an unexpected shape");
	const { file_id, file_size } = parsed.data;
	if (file_size !== undefined && file_size > FILE_LIMIT) throw tooBig(file_size);
	const file = FileSchema.safeParse(await getFile(file_id, bound));
	if (!file.success) throw new Error("getFile named no file_path");
	if (file.data.file_size !== undefined && file.data.file_size > FILE_LIMIT) throw tooBig(file.data.file_size);
	const download = await fetch(`${apiBase}/file/bot${token}/${file.data.file_path}`, { signal: bound });
	if (!download.ok) {
		await download.body?.cancel();
		throw new Error(`download: ${download.status}`);
	}
	const length = Number(download.headers.get("content-length"));
	if (length > FILE_LIMIT) {
		await download.body?.cancel();
		throw tooBig(length);
	}
	const audio = new Uint8Array(await download.arrayBuffer());
	if (audio.byteLength > FILE_LIMIT) throw tooBig(audio.byteLength);
	// Telegram's voice is OGG/Opus, which the service takes as it is.
	const form = new FormData();
	form.set("model", stt.model);
	form.set("file", new Blob([audio], { type: "audio/ogg" }), "voice.ogg");
	const answer = await fetch(stt.url, { method: "POST", body: form, signal: bound });
	const body = await answer.text();
	if (answer.status !== 200)
		throw new Error(`stt: ${answer.status}: ${body.replace(/\s+/g, " ").trim().slice(0, EXCERPT)}`);
	let json: unknown;
	try {
		json = JSON.parse(body);
	} catch {
		throw new Error("stt: the answer is not JSON");
	}
	const transcript = TranscriptSchema.safeParse(json);
	if (!transcript.success) throw new Error("stt: the answer has no text");
	return oneLine(transcript.data.text);
}

/**
 * The words of a voice message, `voice` as its Message carries it, as one line, empty when none were heard: the file
 * fetched from Telegram (getFile, then its path) and posted, as it is, to the speech-to-text service. It takes at most
 * `ms` in all and ends at once when `signal` aborts, throwing what aborted it. Any failure throws an error of its own
 * that holds neither the bot's token nor any URL naming it, nor a cause that might.
 */
export async function hear(voice: unknown, hearing: Hearing, signal: AbortSignal): Promise<string> {
	const ms = hearing.ms ?? HEARING_MS;
	const bound = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
	try {
		return await transcribe(voice, hearing, bound);
	} catch (error) {
		if (signal.aborted) throw error;
		if (bound.aborted) throw new Error(`not transcribed within ${ms / 1000} s`);
		throw new Error(describe(error).replaceAll(hearing.token, "<token>"));
	}
}
