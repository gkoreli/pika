import { imageSize, slidePicture } from "@pika/docs-slides";
import { diagramPicture } from "@pika/docs-diagram";
import { type FontNeed, RasterEngine, type RasterFont } from "@pika/docs-canvas/raster";
import type { NamedPicture } from "@pika/docs-canvas";
import { DocumentError } from "@pika/documents";
import * as Y from "yjs";
import { PICTURE_IMAGE_BYTES, type PictureAnswer, type PictureRequest } from "./client.ts";
import index from "./fonts.json";

interface FontFile {
	family: RasterFont["family"];
	weight: 400 | 700;
	italic: boolean;
	file: string;
	ranges: [number, number][];
}
const FILES = index as unknown as FontFile[];

const PICTURES: Record<PictureRequest["type"], (doc: Y.Doc, address?: string) => NamedPicture> = {
	slides: slidePicture,
	diagram: diagramPicture,
};

const MOST_PNG = 2 * 1024 * 1024;
/** An image takes four bytes for each of its pixels when it is drawn, however small its file is. */
const MOST_PIXELS = 8_500_000;
const MOST_SIDE = 2048;
const FONT_CACHE = 6 * 1024 * 1024;

/** Font files for what a picture says: of the family itself, and of the fallback for the characters that it lacks. */
export function filesFor(needs: readonly FontNeed[]): FontFile[] {
	const out = new Set<FontFile>();
	for (const { family, bold, italic, chars } of needs) {
		const weight = bold ? 700 : 400;
		const own = FILES.filter((file) => file.family === family && file.weight === weight && file.italic === italic);
		const other = FILES.filter((file) => file.family === "fallback" && file.weight === weight);
		// The font itself also when all of the words are Chinese, or it would count as missing.
		const latin = own.find((file) => file.ranges.some(([low, high]) => low <= 0x41 && high >= 0x41));
		if (latin) out.add(latin);
		for (const char of chars) {
			const code = char.codePointAt(0)!;
			const has = (file: FontFile): boolean => file.ranges.some(([low, high]) => code >= low && code <= high);
			// The ranges say what a file may hold, not what it does, so the fallback comes along beyond Latin.
			const first = own.find(has);
			if (first) out.add(first);
			if (!first || code > 0x24f) {
				const second = other.find(has);
				if (second) out.add(second);
			}
		}
	}
	return [...out];
}

export class Drawer {
	/** Most bytes an engine has held. */
	peak = 0;
	readonly #module: WebAssembly.Module;
	readonly #load: (file: string) => Promise<Uint8Array>;
	/** One for the life of the Worker: a second one would take its memory while the first one still waits to be collected. */
	#engine: Promise<RasterEngine> | null = null;
	#last: Promise<unknown> = Promise.resolve();
	readonly #fonts = new Map<string, Uint8Array>();

	constructor(module: WebAssembly.Module, load: (file: string) => Promise<Uint8Array>) {
		this.#module = module;
		this.#load = load;
	}

	/** One picture after the other: two at once would need the memory of both. */
	draw(request: PictureRequest): Promise<PictureAnswer> {
		const next = this.#last.then(() => this.#draw(request));
		this.#last = next.catch(() => {});
		return next;
	}

	async #font(file: FontFile): Promise<RasterFont> {
		let bytes = this.#fonts.get(file.file);
		if (!bytes) {
			bytes = await this.#load(file.file);
			let size = [...this.#fonts.values()].reduce((sum, entry) => sum + entry.length, bytes.length);
			for (const [name, entry] of this.#fonts) {
				if (size <= FONT_CACHE) break;
				this.#fonts.delete(name);
				size -= entry.length;
			}
			this.#fonts.set(file.file, bytes);
		}
		return { family: file.family, weight: file.weight, italic: file.italic, bytes };
	}

	async #draw({ type, state, address, width = 1280, images }: PictureRequest): Promise<PictureAnswer> {
		const picture = PICTURES[type];
		if (!picture) return { ok: false, code: "invalid_request", message: `There are no pictures of "${type}" documents` };
		if (!Number.isInteger(width) || width < 200 || width > MOST_SIDE)
			return { ok: false, code: "invalid_request", message: `"width" must be a whole number from 200 to ${MOST_SIDE}` };
		if (images.reduce((sum, image) => sum + image.bytes.length, 0) > PICTURE_IMAGE_BYTES)
			return { ok: false, code: "too_large", message: "The images of this page are too large together for a picture" };
		const doc = new Y.Doc();
		try {
			Y.applyUpdate(doc, state);
			const page = picture(doc, address);
			// Images with too many pixels are drawn as missing, and named.
			const files = new Map(
				images.flatMap((image) => {
					const size = imageSize(image.bytes);
					return size && size[0] * size[1] <= MOST_PIXELS ? [[image.id, image.bytes] as const] : [];
				}),
			);
			const left = [...page.images].filter((id) => !files.has(id));
			const shown: NamedPicture = { ...page, images: page.images.filter((id) => files.has(id)) };
			const { w, h } = page.size;
			// Down, not to the nearest: the height follows from the width, and would pass the limit by a pixel.
			let wide = Math.floor(Math.min(width, MOST_SIDE, (MOST_SIDE * w) / h));
			this.#engine ??= RasterEngine.create(this.#module, []);
			const engine = await this.#engine;
			for (;;) {
				const made = await engine.render(shown, {
					width: Math.max(16, wide),
					loadImage: async (id) => files.get(id)!,
					loadFonts: (needs) => Promise.all(filesFor(needs).map((file) => this.#font(file))),
				});
				this.peak = Math.max(this.peak, engine.memory);
				if (made.png.length > MOST_PNG && wide > 400) {
					wide = Math.round(wide * 0.7);
					continue;
				}
				const { png, missing, missingFamilies, unreadableImages } = made;
				return {
					ok: true,
					png,
					width: Math.max(16, wide),
					height: Math.round((Math.max(16, wide) * h) / w),
					label: page.label,
					missing,
					missingFamilies,
					unreadableImages: [...left, ...unreadableImages],
				};
			}
		} catch (error) {
			if (error instanceof DocumentError && error.code === "address_not_found")
				return { ok: false, code: "address_not_found", message: error.message };
			// Whatever broke may have left the engine in a bad state.
			this.#engine = null;
			throw error;
		} finally {
			doc.destroy();
		}
	}
}
