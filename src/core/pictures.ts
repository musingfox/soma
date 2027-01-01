import type { Api, ImageContent, Model, TextContent } from "@earendil-works/pi-ai";
import { fitImage } from "@earendil-works/pi-durable/images/fit";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { type ImageLimits, type ImageProcessor, imageLimits } from "@earendil-works/pi-durable/tools";
import type { Picture } from "../ports/human.ts";

/**
 * What an input holding a picture says in its text, before its caption. It is stored with the picture, so whatever
 * reads an input as text (recall, mark_denied, the dream's transcript, compaction's summary, which drops images) shows
 * that a picture was sent, also one with no caption.
 */
export const PICTURE_MARKER = "[圖片]";

/** The text an input holding a picture carries: the marker, then its caption. */
export const pictureText = (caption: string) => (caption === "" ? PICTURE_MARKER : `${PICTURE_MARKER} ${caption}`);

/** The user message of an input holding `picture`: the picture first, as Anthropic advises, then its text. */
export const pictureContent = (caption: string, picture: Picture): (ImageContent | TextContent)[] => [
	{ type: "image", data: picture.data, mimeType: picture.mimeType },
	{ type: "text", text: pictureText(caption) },
];

/**
 * Fits a picture to the image limits pi-durable states for `model` (`imageLimits`: its catalog's
 * `inputLimits.images.resize`, 2000x2000 pixels and 4.5 MiB of base64 for claude-opus-5-6, the same when the catalog
 * does not know it), with pi-durable's `fitImage` on pi-images, which decodes every picture, turns it upright, and
 * shrinks and re-encodes one past the limits. The processor is made at the first picture, in a worker thread that
 * exits 30 s after its last one.
 */
export function pictureFitter(
	model: Model<Api> | undefined,
	processor: () => Promise<ImageProcessor> = () => createNodePiImages(),
): (bytes: Uint8Array, mimeType: string) => Promise<Picture | undefined> {
	const limits: ImageLimits = imageLimits(model);
	let made: Promise<ImageProcessor> | undefined;
	return async (bytes, mimeType) => {
		// One that failed to start is made again at the next picture.
		made ??= processor().catch((error: unknown) => {
			made = undefined;
			throw error;
		});
		const fitted = await fitImage(bytes, mimeType, limits, await made);
		return fitted.kind === "fitted" ? { data: fitted.image.data, mimeType: fitted.image.mimeType } : undefined;
	};
}
