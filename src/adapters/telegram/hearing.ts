import { z } from "zod";
import { type BotFiles, bounded, download } from "./files.ts";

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
// Enough of a refusal's body for the log to say why; whisper-server's errors are plain text.
const EXCERPT = 200;

/** What the chat is told soma heard in a voice message, before anything is done with it. */
export const heardText = (transcript: string) => `聽到：${transcript}`;
export const NOT_TAKEN = "soma 沒有收下這則語音，所以什麼都沒做；可以再傳一次，或用文字打";
export const NOTHING_HEARD = "soma 在這則語音裡沒有聽到話，所以什麼都沒做；可以再傳一次，或用文字打";

// https://core.telegram.org/bots/api#voice
const VoiceSchema = z.object({ file_id: z.string().min(1), file_size: z.number().optional() }).passthrough();
const TranscriptSchema = z.object({ text: z.string() }).passthrough();

/** A transcript as one line: its ends trimmed and each line break inside one space. */
export const oneLine = (transcript: string) => transcript.trim().replace(/\r\n|\r|\n/g, " ");

export interface Hearing extends BotFiles {
	readonly stt: SpeechToText;
	/** `HEARING_MS` by default. */
	readonly ms?: number;
}

async function transcribe(voice: unknown, hearing: Hearing, bound: AbortSignal) {
	const { stt } = hearing;
	const parsed = VoiceSchema.safeParse(voice);
	if (!parsed.success) throw new Error("the message's voice has an unexpected shape");
	const audio = await download(parsed.data, hearing, bound);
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
	const late = `not transcribed within ${ms / 1000} s`;
	return bounded((bound) => transcribe(voice, hearing, bound), { ms, token: hearing.token, late }, signal);
}
