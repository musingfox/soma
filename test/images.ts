import { readFile } from "node:fs/promises";
import { crc32, deflateSync } from "node:zlib";
import { compileImages, openImageJob } from "@earendil-works/pi-images";

const chunk = (type: string, data: Buffer) => {
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.byteLength);
	const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
	const sum = Buffer.alloc(4);
	sum.writeUInt32BE(crc32(body));
	return Buffer.concat([length, body, sum]);
};

/**
 * An RGB PNG of `width` by `height`, each pixel's channels from `seed`, so two pictures of the same size differ and a
 * noisy one does not compress.
 */
export function png(width: number, height: number, { seed = 1, noise = false } = {}): Uint8Array<ArrayBuffer> {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header.set([8, 2, 0, 0, 0], 8);
	const row = 1 + width * 3;
	const raw = Buffer.alloc(row * height);
	let state = seed;
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width * 3; x++) {
			state = (Math.imul(state, 1103515245) + 12345) >>> 0;
			raw[y * row + 1 + x] = noise ? state >>> 24 : (x + y + seed) & 0xff;
		}
	return new Uint8Array(
		Buffer.concat([
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			chunk("IHDR", header),
			chunk("IDAT", deflateSync(raw)),
			chunk("IEND", Buffer.alloc(0)),
		]),
	);
}

let compiled: Promise<WebAssembly.Module> | undefined;
const library = () =>
	(compiled ??= readFile(new URL(import.meta.resolve("@earendil-works/pi-images/pi-images.wasm"))).then((bytes) =>
		compileImages(new Uint8Array(bytes)),
	));

/** `picture` as a JPEG at quality 80, as a photo Telegram sends is one. */
export async function jpeg(picture: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
	const job = await openImageJob(await library());
	try {
		if (job.fit(picture, 65_535, 65_535, 1) === undefined) throw new Error("the test picture does not decode");
		const encoded = job.jpeg(80);
		if (encoded === undefined) throw new Error("the test picture does not encode");
		return new Uint8Array(encoded.slice());
	} finally {
		job.close();
	}
}

/** The size `picture` is stored at, read by decoding it; none when it does not decode. */
export async function sizeOf(picture: Uint8Array): Promise<{ width: number; height: number } | undefined> {
	const job = await openImageJob(await library());
	try {
		return job.check(picture);
	} finally {
		job.close();
	}
}
