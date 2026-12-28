/** Pictures of slides and diagrams for agents. Runs in the Worker, so that no document waits while one is drawn. */
import { diagramPicture } from "@pika/docs-diagram";
import { slidePicture } from "@pika/docs-slides";
import { DocumentError, toBase64 } from "@pika/documents";
import { PICTURE_IMAGE_BYTES, type PictureAnswer, type PictureRequest } from "@pika/raster-worker/client";
import * as Y from "yjs";
import type { DocumentObject } from "./document-do.ts";
import type { Env } from "./env.ts";
import { documentName } from "./names.ts";
import { unwrap } from "./result.ts";

export interface Picture {
	mimeType: "image/png";
	/** Base64. */
	data: string;
	width: number;
	height: number;
	/** "Slide 3 · Title" */
	label: string;
	/** What the picture does not show as the document has it: missing characters, fonts, and images. */
	notes: string[];
}

/** Bytes of PNG in one tool result. Whoever returns several pictures divides it among them with `maxBytes`. */
export const PICTURE_PNG_BYTES = 1024 * 1024;
/** The raster Worker draws nothing narrower. */
const LEAST_WIDTH = 200;
const NOTED = 30;

const IMAGES: Record<PictureRequest["type"], (doc: Y.Doc, address?: string) => { images: string[] }> = {
	slides: slidePicture,
	diagram: diagramPicture,
};
const hasPictures = (type: string): type is PictureRequest["type"] => Object.hasOwn(IMAGES, type);

export interface PictureOptions {
	uid: string;
	documentId: string;
	/** A slide or page, or an element on it. The first page when absent. */
	address?: string;
	/** Pixels, 200 to 2048. A PNG above `maxBytes` is drawn again, narrower. */
	width?: number;
	maxBytes?: number;
}

/** Throws a DocumentError, also when the drawing fails. */
export async function takePicture(env: Env, { uid, documentId, address, width, maxBytes = PICTURE_PNG_BYTES }: PictureOptions): Promise<Picture> {
	const raster = env.PIKA_RASTER;
	if (!raster) throw new DocumentError("unavailable", "This Pika server has no service that draws pictures of documents");
	const stub: unknown = env.DOCUMENT_DO.getByName(await documentName(uid, documentId));
	const document = stub as Pick<DocumentObject, "pictureSource" | "getAsset">;
	const { type, state, assets } = unwrap(await document.pictureSource());
	if (!hasPictures(type)) throw new DocumentError("unsupported_type", `There are pictures of slides and diagrams, not of documents of type ${type}`);

	const sizes = new Map(assets.map((asset) => [asset.id, asset.size]));
	const images: PictureRequest["images"] = [];
	const leftOut = new Set<string>();
	let room = PICTURE_IMAGE_BYTES;
	for (const id of imagesOf(type, state, address)) {
		const size = sizes.get(id);
		if (size === undefined) continue; // The raster Worker names it as unreadable.
		if (size > room) {
			leftOut.add(id);
			continue;
		}
		room -= size;
		images.push({ id, ...unwrap(await document.getAsset(id)) });
	}

	const request: PictureRequest = { type, state, images, ...(address !== undefined && { address }), ...(width !== undefined && { width }) };
	for (;;) {
		const answer = await draw(raster, request);
		if (!answer.ok) throw new DocumentError(answer.code, answer.message);
		const { png } = answer;
		if (png.byteLength <= maxBytes) {
			return { mimeType: "image/png", data: toBase64(png), width: answer.width, height: answer.height, label: answer.label, notes: notesOf(answer, leftOut) };
		}
		if (answer.width <= LEAST_WIDTH) throw new DocumentError("too_large", `This picture has more than ${maxBytes} bytes even at ${answer.width} pixels`, { limit: maxBytes });
		request.width = Math.max(LEAST_WIDTH, Math.floor(answer.width * 0.9 * Math.sqrt(maxBytes / png.byteLength)));
	}
}

function imagesOf(type: PictureRequest["type"], state: Uint8Array, address: string | undefined): string[] {
	const doc = new Y.Doc();
	try {
		Y.applyUpdate(doc, state);
		return IMAGES[type](doc, address).images;
	} finally {
		doc.destroy();
	}
}

async function draw(raster: NonNullable<Env["PIKA_RASTER"]>, request: PictureRequest): Promise<PictureAnswer> {
	try {
		return await raster.picture(request);
	} catch (error) {
		console.error(JSON.stringify({ event: "documents.picture_failed", type: request.type, error: String(error) }));
		throw new DocumentError("unavailable", "The picture could not be drawn");
	}
}

function notesOf(answer: Extract<PictureAnswer, { ok: true }>, leftOut: ReadonlySet<string>): string[] {
	const list = (items: string[], separator: string) => items.slice(0, NOTED).join(separator) + (items.length > NOTED ? ` and ${items.length - NOTED} more` : "");
	const unreadable = answer.unreadableImages.filter((id) => !leftOut.has(id));
	return [
		...(answer.missing.length > 0 ? [`Left blank here, because the fonts of the picture lack them: ${list(answer.missing, " ")}`] : []),
		...(answer.missingFamilies.length > 0 ? [`Drawn in another font: ${list(answer.missingFamilies, ", ")}`] : []),
		...(unreadable.length > 0 ? [`Images that are missing or cannot be drawn here: ${list(unreadable, ", ")}`] : []),
		...(leftOut.size > 0 ? [`Images left out, because all of them together are too large for a picture: ${list([...leftOut], ", ")}`] : []),
	];
}
