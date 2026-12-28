/** What pika-docs needs to ask for a picture: `env.PIKA_RASTER.picture(request)` over a service binding. Types only. */

export const PICTURE_TYPES = ["slides", "diagram"] as const;
/** Bytes of all images of one request. A call between Workers may carry 32 MiB, the state of the document takes up to 8, and all of it counts as memory. */
export const PICTURE_IMAGE_BYTES = 16 * 1024 * 1024;

export interface PictureRequest {
	type: (typeof PICTURE_TYPES)[number];
	/** Encoded Yjs state of the document. */
	state: Uint8Array;
	/** A slide or page, or an element on it. The first page when absent. */
	address?: string;
	/** Pixels, 200 to 2048. A PNG that would be too large comes out narrower. */
	width?: number;
	/** The images that `pictureAssets` names. */
	images: { id: string; mimeType: string; bytes: Uint8Array }[];
}
export type PictureAnswer =
	| {
			ok: true;
			png: Uint8Array;
			width: number;
			height: number;
			/** "Slide 3 · Title" */
			label: string;
			/** Characters that are gaps in the picture. Tell the agent. */
			missing: string[];
			missingFamilies: string[];
			/** Images drawn as "not available": an unknown format, or too many pixels. */
			unreadableImages: string[];
	  }
	| { ok: false; code: "address_not_found" | "too_large" | "invalid_request"; message: string };

export interface RasterService {
	picture(request: PictureRequest): Promise<PictureAnswer>;
}
