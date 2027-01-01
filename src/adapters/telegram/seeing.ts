import { z } from "zod";
import type { Picture } from "../../ports/human.ts";
import { type BotFiles, bounded, download, type FileRef } from "./files.ts";

/**
 * How long fetching a picture and fitting it may take together, as a voice's fetching and transcribing may: the update
 * loop waits for it.
 */
export const SEEING_MS = 60_000;

/** A picture's document types soma takes: the ones every provider takes inline, but GIF, which may be an animation. */
export const PICTURE_TYPES: ReadonlySet<string> = new Set(["image/jpeg", "image/png", "image/webp"]);

export const NOT_SEEN = "soma 沒有收下這張圖片，所以什麼都沒做；可以再傳一次，或用文字打";
export const NOT_TO_AGENT =
	"圖片還不會送給 agent，所以這張圖片和它的說明文字都沒有送出；說明文字用 /soma 開頭，就會連同圖片送給 soma";
export const NOT_TO_ITEM = "圖片還不會送給 agent，所以這張圖片和它的說明文字都沒有送出；請用文字回覆";

// https://core.telegram.org/bots/api#photosize and https://core.telegram.org/bots/api#document
const PhotoSizeSchema = z
	.object({ file_id: z.string().min(1), width: z.number(), height: z.number(), file_size: z.number().optional() })
	.passthrough();
const PhotoSchema = z.array(PhotoSizeSchema).min(1);
const DocumentSchema = z
	.object({ file_id: z.string().min(1), mime_type: z.string().optional(), file_size: z.number().optional() })
	.passthrough();

/** A picture a message carries: its file, and the type it is declared as. */
export interface PictureFile {
	readonly file: FileRef;
	readonly mimeType: string;
}

/**
 * The picture `message` carries: a photo, at its largest size (Telegram sends every size it made, a JPEG each), or a
 * document of a type in `PICTURE_TYPES`; none for anything else, a photo or a document of another shape included.
 */
export function pictureOf(message: Readonly<Record<string, unknown>>): PictureFile | undefined {
	const photo = PhotoSchema.safeParse(message.photo);
	if (photo.success) {
		const largest = photo.data.reduce((best, each) =>
			each.width * each.height >= best.width * best.height ? each : best,
		);
		return { file: { file_id: largest.file_id, file_size: largest.file_size }, mimeType: "image/jpeg" };
	}
	const document = DocumentSchema.safeParse(message.document);
	if (!document.success || !PICTURE_TYPES.has(document.data.mime_type ?? "")) return undefined;
	const { file_id, file_size, mime_type = "" } = document.data;
	return { file: { file_id, file_size }, mimeType: mime_type };
}

export interface Seeing extends BotFiles {
	/** Decodes the picture and fits it to what soma's model takes, as `HumanPort.fitPicture`. */
	readonly fit: (bytes: Uint8Array, mimeType: string) => Promise<Picture | undefined>;
	/** `SEEING_MS` by default. */
	readonly ms?: number;
}

/** `promise`, or what aborted `bound` once it aborts: fitting takes no signal. */
const until = <T>(promise: Promise<T>, bound: AbortSignal) =>
	new Promise<T>((resolve, reject) => {
		const abort = () => reject(bound.reason);
		if (bound.aborted) return abort();
		bound.addEventListener("abort", abort, { once: true });
		promise.then(resolve, reject).finally(() => bound.removeEventListener("abort", abort));
	});

/**
 * The picture of `picture`, fetched from Telegram (getFile, then its path) and fitted. It takes at most `ms` in all and
 * ends at once when `signal` aborts, throwing what aborted it. Any failure, a picture that does not decode included,
 * throws an error of its own that holds neither the bot's token nor any URL naming it, nor a cause that might.
 */
export async function see(picture: PictureFile, seeing: Seeing, signal: AbortSignal): Promise<Picture> {
	const ms = seeing.ms ?? SEEING_MS;
	const late = `not fetched and fitted within ${ms / 1000} s`;
	const work = async (bound: AbortSignal) => {
		const bytes = await download(picture.file, seeing, bound);
		const fitted = await until(seeing.fit(bytes, picture.mimeType), bound);
		if (fitted === undefined) throw new Error(`the picture (${picture.mimeType}) does not decode or cannot be fitted`);
		return fitted;
	};
	return bounded(work, { ms, token: seeing.token, late }, signal);
}
