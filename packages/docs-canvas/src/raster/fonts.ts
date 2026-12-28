import type { CanvasKit, Font, Typeface } from "canvaskit-wasm";
import { FONT_STACKS } from "../text/measure.ts";
import type { FontFamily } from "../text/types.ts";

export interface RasterFont {
	/** "fallback" is for characters that the family of a text does not have, such as Chinese. Earlier files win. */
	family: FontFamily | "fallback";
	/** Weight of the face, or "variable" when the file has a `wght` axis. */
	weight: 400 | 700 | "variable";
	italic?: boolean;
	/** TrueType, OpenType or WOFF2. */
	bytes: Uint8Array;
}

interface Face {
	typeface: Typeface;
	/** Drawn thicker or slanted, as browsers do, when the family has no such face. */
	embolden: boolean;
	slant: boolean;
}

const firstName = (stack: string): string => stack.split(",")[0]!.replaceAll('"', "").trim();
const FAMILIES = new Map((Object.keys(FONT_STACKS) as FontFamily[]).map((family) => [firstName(FONT_STACKS[family]), family]));

export function familyOf(stack: string): FontFamily {
	const family = FAMILIES.get(firstName(stack));
	if (!family) throw new Error(`Unknown font family ${stack}`);
	return family;
}

/** Characters without a shape of their own: spaces, joiners, variation selectors, controls. */
const INVISIBLE = /^[\p{Z}\p{C}\p{Variation_Selector}]$/u;

export class Fonts {
	readonly missing = new Set<string>();
	readonly missingFamilies = new Set<FontFamily>();
	readonly #kit: CanvasKit;
	#files: { font: RasterFont; plain: Typeface; bold: Typeface }[] = [];
	readonly #faces = new Map<string, Face[]>();

	constructor(kit: CanvasKit, fonts: readonly RasterFont[]) {
		this.#kit = kit;
		this.lend(fonts);
	}

	/** Adds fonts until the returned function is called. A picture brings only the parts of a large font that it needs. */
	lend(fonts: readonly RasterFont[]): () => void {
		const kit = this.#kit;
		const added = fonts.map((font, i) => {
			const bytes = font.bytes.slice().buffer;
			const plain = kit.Typeface.MakeTypefaceFromData(bytes);
			if (!plain) throw new Error(`Font ${i} (${font.family}) is not a font file that can be read`);
			if (font.weight !== "variable") return { font, plain, bold: plain };
			return { font, plain: this.#instance(bytes, plain, 400), bold: this.#instance(bytes, plain, 700) };
		});
		this.#files = [...this.#files, ...added];
		this.#faces.clear();
		return () => {
			this.#files = this.#files.filter((file) => !added.includes(file));
			this.#faces.clear();
			for (const typeface of new Set(added.flatMap((file) => [file.plain, file.bold]))) typeface.delete();
		};
	}

	reset(): void {
		this.missing.clear();
		this.missingFamilies.clear();
	}

	/** One weight of a variable font. Only the paragraph builder can set an axis, so it lays out a letter and lends its face. */
	#instance(bytes: ArrayBuffer, typeface: Typeface, weight: number): Typeface {
		const kit = this.#kit;
		let code = 0x21;
		while (code < 0x10000 && (INVISIBLE.test(String.fromCharCode(code)) || typeface.getGlyphIDs(String.fromCharCode(code))[0] === 0))
			code += 1;
		const provider = kit.TypefaceFontProvider.Make();
		provider.registerFont(bytes, "font");
		const style = new kit.ParagraphStyle({
			textStyle: { fontFamilies: ["font"], fontSize: 10, fontVariations: [{ axis: "wght", value: weight }] },
		});
		const builder = kit.ParagraphBuilder.MakeFromFontProvider(style, provider);
		builder.addText(String.fromCharCode(code));
		const paragraph = builder.build();
		paragraph.layout(1000);
		const found = paragraph.getShapedLines()[0]?.runs[0]?.typeface;
		for (const thing of [paragraph, builder, provider]) thing.delete();
		if (!found) throw new Error(`The variable font has no weight ${weight}`);
		return found;
	}

	#facesOf(family: FontFamily | "fallback", bold: boolean, italic: boolean): Face[] {
		const key = `${family}/${bold}/${italic}`;
		let faces = this.#faces.get(key);
		if (!faces) {
			const rate = ({ font }: { font: RasterFont }): number =>
				(font.weight === "variable" || (font.weight === 700) === bold ? 0 : 1) + ((font.italic ?? false) === italic ? 0 : 2);
			faces = this.#files
				.filter((file) => file.font.family === family)
				.sort((a, b) => rate(a) - rate(b))
				.map((file) => ({
					typeface: bold ? file.bold : file.plain,
					embolden: bold && file.font.weight === 400,
					slant: italic && !file.font.italic,
				}));
			this.#faces.set(key, faces);
		}
		return faces;
	}

	/** The face and glyph for a character, or null when there is nothing to draw. What no font has is noted in `missing`. */
	glyph(char: string, family: FontFamily, bold: boolean, italic: boolean): { face: Face; id: number } | null {
		if (INVISIBLE.test(char)) return null;
		const own = this.#facesOf(family, bold, italic);
		if (own.length === 0) this.missingFamilies.add(family);
		for (const face of [...own, ...this.#facesOf("fallback", bold, italic)]) {
			const id = face.typeface.getGlyphIDs(char)[0]!;
			if (id !== 0) return { face, id };
		}
		this.missing.add(char);
		return null;
	}

	font(face: Face, size: number): Font {
		const font = new this.#kit.Font(face.typeface, size);
		font.setSubpixel(true);
		font.setLinearMetrics(true);
		font.setHinting(this.#kit.FontHinting.None);
		font.setEdging(this.#kit.FontEdging.AntiAlias);
		font.setEmbolden(face.embolden);
		if (face.slant) font.setSkewX(-0.25);
		return font;
	}
}
