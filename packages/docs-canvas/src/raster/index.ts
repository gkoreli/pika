/**
 * A picture as PNG, without a browser: the SVG tree of a renderer drawn with CanvasKit (Skia). A separate entry, because
 * the engine is large and only an agent that wants to look at a page needs it. The caller brings the compiled
 * `canvaskit-wasm/bin/canvaskit.wasm`, the fonts, and the images; nothing is fetched here.
 */
import type { CanvasKit, CanvasKitInitOptions } from "canvaskit-wasm";
import loader from "canvaskit-wasm/bin/canvaskit.js";
import type { Picture } from "../picture.ts";
import type { SvgNode } from "../render/node.ts";
import type { FontFamily } from "../text/types.ts";
import { draw } from "./draw.ts";
import { familyOf, Fonts, type RasterFont } from "./fonts.ts";

export type { Picture } from "../picture.ts";
export type { RasterFont } from "./fonts.ts";

/** Characters that are drawn in one face. */
export interface FontNeed {
	family: FontFamily;
	bold: boolean;
	italic: boolean;
	chars: Set<string>;
}

function needsOf(node: SvgNode, out = new Map<string, FontNeed>()): Map<string, FontNeed> {
	if (node.tag === "text") {
		const family = familyOf(String(node.attrs["font-family"]));
		const [bold, italic] = [Number(node.attrs["font-weight"] ?? 400) >= 600, node.attrs["font-style"] === "italic"];
		const key = `${family}/${bold}/${italic}`;
		const need = out.get(key) ?? { family, bold, italic, chars: new Set() };
		out.set(key, need);
		for (const child of node.children) if (typeof child === "string") for (const char of child) need.chars.add(char);
		return out;
	}
	for (const child of node.children) if (typeof child !== "string") needsOf(child, out);
	return out;
}

export interface RasterOptions {
	/** Bytes of an image: PNG, JPEG, GIF or WebP. */
	loadImage(id: string): Promise<Uint8Array>;
	/** Fonts for the words of this picture, in addition to those the engine was made with. */
	loadFonts?(needs: readonly FontNeed[]): Promise<readonly RasterFont[]>;
	/** Pixels. The height follows from the shape of the page. */
	width?: number;
}
export interface RasterResult {
	png: Uint8Array;
	/** Characters that are in none of the fonts. The picture has a gap where they belong. */
	missing: string[];
	/** Families the page uses that no font was given for. Their text is drawn with the fallback fonts. */
	missingFamilies: FontFamily[];
	/** Images whose bytes are in a format the engine cannot read. The picture says "Image not available" there. */
	unreadableImages: string[];
}

/** The file is a CommonJS module that is the function itself, while its types speak of an ES module with a default. */
const load = loader as unknown as (options: CanvasKitInitOptions) => Promise<CanvasKit>;

/**
 * Calls the loader where it sees no Node. It looks for `process.versions.node` when it is called, and then wants "fs"
 * and "__dirname" to find the file that we hand over anyway. A Worker answers that question like Node and has neither.
 * The look is over when the call returns, before anything else can run.
 */
function loadWithoutNode(options: CanvasKitInitOptions): Promise<CanvasKit> {
	const own = Object.getOwnPropertyDescriptor(globalThis, "process");
	if (!own) return load(options);
	Object.defineProperty(globalThis, "process", { value: undefined, configurable: true, writable: true });
	try {
		return load(options);
	} finally {
		Object.defineProperty(globalThis, "process", own);
	}
}

export class RasterEngine {
	readonly #kit: CanvasKit;
	readonly #memory: WebAssembly.Memory;
	readonly #fonts: Fonts;

	private constructor(kit: CanvasKit, memory: WebAssembly.Memory, fonts: readonly RasterFont[]) {
		this.#kit = kit;
		this.#memory = memory;
		this.#fonts = new Fonts(kit, fonts);
	}

	/** Slow (tens of milliseconds) and worth keeping: one instance draws any number of pages. */
	static async create(module: WebAssembly.Module, fonts: readonly RasterFont[]): Promise<RasterEngine> {
		let memory: WebAssembly.Memory | undefined;
		// The loader's types leave this hook out. It is the only way in where compiling bytes is forbidden, as in a Worker.
		const options = {
			locateFile: (file: string): string => file,
			instantiateWasm(imports: WebAssembly.Imports, done: (instance: WebAssembly.Instance) => void): WebAssembly.Exports {
				const instance = new WebAssembly.Instance(module, imports);
				memory = Object.values(instance.exports).find((entry) => entry instanceof WebAssembly.Memory);
				done(instance);
				return instance.exports;
			},
		};
		const kit = await loadWithoutNode(options);
		if (!memory) throw new Error("The engine exports no memory");
		return new RasterEngine(kit, memory, fonts);
	}

	/** Bytes the engine holds. They never become less. */
	get memory(): number {
		return this.#memory.buffer.byteLength;
	}

	async render(picture: Picture, { loadImage, loadFonts, width = 1280 }: RasterOptions): Promise<RasterResult> {
		if (!Number.isInteger(width) || width < 16 || width > 4096) throw new Error("The width must be a whole number from 16 to 4096");
		const kit = this.#kit;
		const ids = new Set(picture.images);
		const files = await Promise.all([...ids].map(async (id) => [id, await loadImage(id)] as const));
		const extra = loadFonts ? await loadFonts([...needsOf(picture.node((id) => id)).values()]) : [];
		// Nothing below waits, so that two pages drawn at once cannot mix.
		const garbage: { delete(): void }[] = [];
		const keep = <T extends { delete(): void }>(thing: T | null, what: string): T => {
			if (!thing) throw new Error(`CanvasKit could not make ${what}`);
			garbage.push(thing);
			return thing;
		};
		let giveBack = () => {};
		try {
			giveBack = this.#fonts.lend(extra);
			const images = new Map(
				files.flatMap(([id, bytes]) => {
					const image = kit.MakeImageFromEncoded(bytes);
					return image ? [[id, keep(image, "an image")] as const] : [];
				}),
			);
			const scale = width / picture.size.w;
			const surface = kit.MakeSurface(width, Math.round(picture.size.h * scale));
			if (!surface) throw new Error("CanvasKit could not make a surface");
			// `delete` alone would leave the pixels behind.
			garbage.push({ delete: () => surface.dispose() });
			const canvas = surface.getCanvas();
			canvas.scale(scale, scale);
			this.#fonts.reset();
			draw(
				{ kit, canvas, images, fonts: this.#fonts, keep },
				picture.node((id) => (images.has(id) ? id : null)),
			);
			surface.flush();
			const png = keep(surface.makeImageSnapshot(), "a snapshot").encodeToBytes(kit.ImageFormat.PNG, 100);
			if (!png) throw new Error("CanvasKit could not write the PNG");
			return {
				png,
				missing: [...this.#fonts.missing],
				missingFamilies: [...this.#fonts.missingFamilies],
				unreadableImages: [...ids].filter((id) => !images.has(id)),
			};
		} finally {
			for (const thing of garbage.reverse()) thing.delete();
			giveBack();
		}
	}
}
