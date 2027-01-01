import { z } from "zod";

// getFile downloads files of up to 20 MB: https://core.telegram.org/bots/api#getfile
export const FILE_LIMIT = 20 * 1024 * 1024;

/** The bot's files, as a voice or a picture the human sent names them. */
export interface BotFiles {
	readonly apiBase: string;
	readonly token: string;
	/** getFile, called as the adapter calls every Bot API method, with its own bound. */
	readonly getFile: (fileId: string, signal: AbortSignal) => Promise<unknown>;
}

/** A file a message carries, by its id: a voice, a photo's size, a document. */
export interface FileRef {
	readonly file_id: string;
	readonly file_size?: number | undefined;
}

// https://core.telegram.org/bots/api#file
const FileSchema = z.object({ file_path: z.string().min(1), file_size: z.number().optional() }).passthrough();

const tooBig = (bytes: number) => new Error(`the file is ${bytes} bytes, over the ${FILE_LIMIT} getFile takes`);

/** An error's message, with the code of a failed fetch's cause (`ECONNREFUSED`), which its message does not carry. */
function describe(error: unknown): string {
	if (!(error instanceof Error)) return String(error);
	const code = (error.cause as { code?: unknown } | null | undefined)?.code;
	return typeof code === "string" && code !== "" ? `${error.message} (${code})` : error.message;
}

/**
 * The bytes of `file`: getFile names its path, and `<apiBase>/file/bot<token>/<path>` serves it. A file over 20 MB, by
 * the message's size, getFile's or the download's, is refused before it is read whole.
 */
export async function download(
	{ file_id, file_size }: FileRef,
	{ apiBase, token, getFile }: BotFiles,
	bound: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
	if (file_size !== undefined && file_size > FILE_LIMIT) throw tooBig(file_size);
	const file = FileSchema.safeParse(await getFile(file_id, bound));
	if (!file.success) throw new Error("getFile named no file_path");
	if (file.data.file_size !== undefined && file.data.file_size > FILE_LIMIT) throw tooBig(file.data.file_size);
	const answer = await fetch(`${apiBase}/file/bot${token}/${file.data.file_path}`, { signal: bound });
	if (!answer.ok) {
		await answer.body?.cancel();
		throw new Error(`download: ${answer.status}`);
	}
	const length = Number(answer.headers.get("content-length"));
	if (length > FILE_LIMIT) {
		await answer.body?.cancel();
		throw tooBig(length);
	}
	const bytes = new Uint8Array(await answer.arrayBuffer());
	if (bytes.byteLength > FILE_LIMIT) throw tooBig(bytes.byteLength);
	return bytes;
}

/**
 * What `work` gives, given at most `ms` and ended at once when `signal` aborts, throwing what aborted it. Past `ms` it
 * throws `late`; any other failure throws an error of its own that holds neither the bot's token nor any URL naming it,
 * nor a cause that might.
 */
export async function bounded<T>(
	work: (bound: AbortSignal) => Promise<T>,
	{ ms, token, late }: { readonly ms: number; readonly token: string; readonly late: string },
	signal: AbortSignal,
): Promise<T> {
	const bound = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
	try {
		return await work(bound);
	} catch (error) {
		if (signal.aborted) throw error;
		if (bound.aborted) throw new Error(late);
		throw new Error(describe(error).replaceAll(token, "<token>"));
	}
}
