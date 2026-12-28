import { ascentOf, descentOf, face, FONT_NAMES, FONT_STACKS, type FontFamily, graphemeWidth, type Picture as WholePicture, type SvgNode } from "../index.ts";
import { deflate, type FontFile, readFont, subsetFont } from "./font.ts";
import { f, pathOps } from "./path.ts";

type FaceKey = ReturnType<typeof face>;

/** Writes pictures as a PDF, each on a page that is as large as the picture: lines stay lines, and text stays text. */

/** The images need no list: the writer finds them in what is drawn. */
export type Picture = Pick<WholePicture, "size" | "node">;

export interface PdfImage {
	w: number;
	h: number;
	/** The file itself when it is a JPEG, which a PDF can hold as it is. */
	jpeg?: Uint8Array;
	/** Otherwise four bytes for each pixel, not multiplied by the opacity. */
	rgba?: Uint8Array | Uint8ClampedArray;
}
export interface PdfOptions {
	/**
	 * TrueType or WOFF files for one face, the best first. The next one is loaded only when those before it lack a
	 * character that is used. The same array of bytes given for two faces is written once.
	 */
	fonts(family: FontFamily, key: FaceKey): readonly (() => Promise<Uint8Array>)[];
	loadImage(id: string): Promise<PdfImage>;
	title?: string;
}
/** Characters that none of the given fonts has. A PDF with gaps would be worse than none. */
export class MissingGlyphs extends Error {
	/** By page, which counts from 1. */
	readonly pages: readonly { page: number; chars: string[] }[];
	constructor(pages: MissingGlyphs["pages"]) {
		super(`The fonts for a PDF have no shapes for: ${pages.map(({ page, chars }) => `${chars.join(" ")} (page ${page})`).join(", ")}`);
		this.pages = pages;
	}
}

const PT = 0.75;
const firstName = (stack: string): string => stack.split(",")[0]!.replaceAll('"', "").trim();
const FAMILY = new Map(Object.entries(FONT_STACKS).map(([family, stack]) => [firstName(stack), family as FontFamily]));
const SILENT = /^(xmlns|viewBox|style|role|id|rel|target|xml:space|(aria|data)-.*)$/;
const SHAPE = ["fill", "fill-opacity", "stroke", "stroke-width", "stroke-dasharray", "stroke-linejoin", "stroke-linecap"];
/** What our renderers write. Anything else is refused, so that nothing gets lost unseen. */
const KNOWN: Record<string, string[]> = {
	svg: [],
	g: ["transform", "opacity"],
	a: ["href"],
	clipPath: [],
	path: ["d", ...SHAPE],
	rect: ["x", "y", "width", "height", "rx", ...SHAPE],
	circle: ["cx", "cy", "r", ...SHAPE],
	image: ["href", "width", "height", "preserveAspectRatio", "clip-path"],
	text: ["x", "y", "font-family", "font-size", "font-weight", "font-style", "fill", "text-anchor"],
};
/** Characters that draw nothing, even where a font has a shape for them, such as the soft hyphen. */
const INVISIBLE = /^[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]$/u;
/** Leaning of upright letters that stand in for italic ones, as browsers draw them. */
const SLANT = 0.25;
/** Scripts whose letters join, reorder or run from right to left. That is not done here, so a font for them does not help. */
const SHAPED =
	/[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Tamil}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
// A space that does not break looks like any other.
const plain = (char: string): string => (char === "\u00a0" ? " " : char);
const needsShape = (char: string): boolean => !INVISIBLE.test(char) && !/^\s$/.test(char);
/** Six numbers of a matrix, as in PDF: x' = ax + cy + e, y' = bx + dy + f. */
type Matrix = readonly [number, number, number, number, number, number];
const times = (m: Matrix, k: Matrix): Matrix => [
	m[0] * k[0] + m[2] * k[1],
	m[1] * k[0] + m[3] * k[1],
	m[0] * k[2] + m[2] * k[3],
	m[1] * k[2] + m[3] * k[3],
	m[0] * k[4] + m[2] * k[5] + m[4],
	m[1] * k[4] + m[3] * k[5] + m[5],
];
/** An address in the letters that a PDF may have there. */
const address = (href: string): string =>
	URL.canParse(href) ? new URL(href).href : href.replace(/[^\x21-\x7e]+/gu, (part) => encodeURIComponent(part));
const bytesOf = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.charCodeAt(0));
const hex4 = (value: number): string => value.toString(16).padStart(4, "0");
const utf16 = (text: string): string => Array.from({ length: text.length }, (_, i) => hex4(text.charCodeAt(i))).join("");
const num = (node: SvgNode, key: string, fallback = 0): number => Number(node.attrs[key] ?? fallback);

interface Loaded {
	name: string;
	file: FontFile;
	/** Glyphs that are used, with the characters they stand for. */
	used: Map<number, string>;
}

class File {
	readonly #parts: Uint8Array[] = [bytesOf("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")];
	readonly #at: number[] = [];
	#size = this.#parts[0]!.length;

	#push(bytes: Uint8Array): void {
		this.#parts.push(bytes);
		this.#size += bytes.length;
	}
	/** Number of an object that is written later. */
	reserve(): number {
		return this.#at.push(-1);
	}
	write(id: number, body: string, stream?: Uint8Array): number {
		this.#at[id - 1] = this.#size;
		this.#push(bytesOf(`${id} 0 obj\n${body}`));
		if (stream) {
			this.#push(bytesOf("\nstream\n"));
			this.#push(stream);
			this.#push(bytesOf("\nendstream"));
		}
		this.#push(bytesOf("\nendobj\n"));
		return id;
	}
	add(body: string): number {
		return this.write(this.reserve(), body);
	}
	async stream(entries: string, data: Uint8Array): Promise<number> {
		const packed = await deflate(data);
		return this.write(this.reserve(), `<</Length ${packed.length}/Filter/FlateDecode${entries}>>`, packed);
	}
	end(root: number, info: number): Uint8Array {
		const start = this.#size;
		const lines = this.#at.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("");
		this.#push(
			bytesOf(
				`xref\n0 ${this.#at.length + 1}\n0000000000 65535 f \n${lines}trailer\n<</Size ${this.#at.length + 1}/Root ${root} 0 R/Info ${info} 0 R>>\nstartxref\n${start}\n%%EOF\n`,
			),
		);
		const out = new Uint8Array(this.#size);
		let at = 0;
		for (const part of this.#parts) {
			out.set(part, at);
			at += part.length;
		}
		return out;
	}
}

export async function writePdf(pictures: readonly Picture[], options: PdfOptions): Promise<Uint8Array> {
	if (pictures.length === 0) throw new Error("A PDF needs at least one page");
	const trees = pictures.map((picture) => picture.node((id) => id));
	const file = new File();

	// What the pages need, before anything is drawn: fonts and images load, drawing does not wait.
	const faces = new Map<string, Loaded[]>();
	const faceOf = (node: SvgNode): { family: FontFamily; key: FaceKey } => {
		const family = FAMILY.get(firstName(String(node.attrs["font-family"])));
		if (!family) throw new Error(`Unknown font family ${node.attrs["font-family"]}`);
		return { family, key: face(node.attrs["font-weight"] === 700, node.attrs["font-style"] === "italic") };
	};
	/** The characters of each face. */
	const wanted = new Map<string, { family: FontFamily; key: FaceKey; chars: Set<string>; texts: { page: number; words: string }[] }>();
	const pixels = new Set<string>();
	const look = (node: SvgNode, page: number): void => {
		if (node.tag === "text") {
			const { family, key } = faceOf(node);
			const id = `${family}/${key}`;
			if (!wanted.has(id)) wanted.set(id, { family, key, chars: new Set(), texts: [] });
			const words = wordsOf(node);
			for (const char of words) wanted.get(id)!.chars.add(plain(char));
			wanted.get(id)!.texts.push({ page, words });
		}
		if (node.tag === "image") pixels.add(String(node.attrs.href));
		for (const child of node.children) if (typeof child !== "string") look(child, page);
	};
	trees.forEach((tree, i) => {
		look(tree, i + 1);
	});
	const read = new Map<Uint8Array, Promise<Loaded>>();
	const missing = new Map<number, Set<string>>();
	await Promise.all(
		[...wanted].map(async ([id, { family, key, chars, texts }]) => {
			const files: Loaded[] = [];
			let open = [...chars].filter((char) => char === " " || needsShape(char));
			for (const load of options.fonts(family, key)) {
				if (open.length === 0) break;
				const bytes = await load();
				if (!read.has(bytes))
					read.set(
						bytes,
						readFont(bytes).then((entry) => ({ name: entry.name ?? FONT_NAMES[family].replaceAll(" ", ""), file: entry, used: new Map() })),
					);
				const loaded = await read.get(bytes)!;
				files.push(loaded);
				open = open.filter((char) => SHAPED.test(char) || loaded.file.glyph(char.codePointAt(0)!) === 0);
			}
			faces.set(id, files);
			const lacking = new Set(open.filter(needsShape));
			if (lacking.size === 0) return;
			// Named as a reader sees them: a flag or a family is one sign.
			for (const { page, words } of texts)
				for (const { segment } of segmenter.segment(words))
					if ([...segment].some((char) => lacking.has(char))) missing.set(page, (missing.get(page) ?? new Set()).add(segment));
		}),
	);
	if (missing.size > 0)
		throw new MissingGlyphs([...missing].sort(([a], [b]) => a - b).map(([page, chars]) => ({ page, chars: [...chars].sort() })));
	const images = new Map<string, { id: number; w: number; h: number }>();
	for (const id of pixels) {
		const image = await options.loadImage(id);
		const size = `/Type/XObject/Subtype/Image/Width ${image.w}/Height ${image.h}/BitsPerComponent 8`;
		if (image.jpeg) {
			images.set(id, {
				...image,
				id: file.write(file.reserve(), `<</Length ${image.jpeg.length}/Filter/DCTDecode${size}/ColorSpace/DeviceRGB>>`, image.jpeg),
			});
			continue;
		}
		const { rgba } = image;
		if (rgba?.length !== image.w * image.h * 4) throw new Error("An image for the PDF has the wrong number of pixels");
		const [colors, alpha] = [new Uint8Array(image.w * image.h * 3), new Uint8Array(image.w * image.h)];
		for (let i = 0; i < alpha.length; i += 1) {
			for (let c = 0; c < 3; c += 1) colors[i * 3 + c] = rgba[i * 4 + c]!;
			alpha[i] = rgba[i * 4 + 3]!;
		}
		const mask = alpha.every((value) => value === 255) ? "" : `/SMask ${await file.stream(`${size}/ColorSpace/DeviceGray`, alpha)} 0 R`;
		images.set(id, { ...image, id: await file.stream(`${size}/ColorSpace/DeviceRGB${mask}`, colors) });
	}

	const states = new Map<number, string>();
	const state = (alpha: number): string => {
		if (!states.has(alpha)) states.set(alpha, `G${states.size}`);
		return `/${states.get(alpha)} gs`;
	};
	const fontNames = new Map<Loaded, string>();
	const imageNames = new Map<number, string>();
	/** Parts that are drawn as one, for their common opacity. */
	const forms: { name: string; ops: string }[] = [];
	const clips = new Map<string, SvgNode>();
	let links: { href: string; box: [number, number, number, number] }[] = [];
	const color = (value: string, op: string): string => {
		if (!/^#[0-9a-f]{6}$/i.test(value)) throw new Error(`Cannot write the colour ${value}`);
		return `${[1, 3, 5].map((at) => f(Number.parseInt(value.slice(at, at + 2), 16) / 255)).join(" ")} ${op}`;
	};
	const outline = (node: SvgNode): string => {
		if (node.tag === "path") return pathOps(String(node.attrs.d));
		if (node.tag === "circle") {
			const [cx, cy, r] = [num(node, "cx"), num(node, "cy"), num(node, "r")];
			return pathOps(`M${cx - r} ${cy}A${r} ${r} 0 1 1 ${cx + r} ${cy}A${r} ${r} 0 1 1 ${cx - r} ${cy}Z`);
		}
		const [x, y, rw, rh] = [num(node, "x"), num(node, "y"), num(node, "width"), num(node, "height")];
		const r = Math.min(num(node, "rx"), rw / 2, rh / 2);
		if (r === 0) return `${f(x)} ${f(y)} ${f(rw)} ${f(rh)} re`;
		return pathOps(
			`M${x + r} ${y}H${x + rw - r}A${r} ${r} 0 0 1 ${x + rw} ${y + r}V${y + rh - r}A${r} ${r} 0 0 1 ${x + rw - r} ${y + rh}H${x + r}A${r} ${r} 0 0 1 ${x} ${y + rh - r}V${y + r}A${r} ${r} 0 0 1 ${x + r} ${y}Z`,
		);
	};
	/** Where every letter of a text stands. `x` is that of the font's own shapes, before `shift` moves them. */
	const setText = (node: SvgNode) => {
		const words = wordsOf(node);
		const { family, key } = faceOf(node);
		const size = num(node, "font-size");
		const files = faces.get(`${family}/${key}`)!;
		const xs = String(node.attrs.x).split(" ").map(Number);
		const glyphs: { font: Loaded; id: number; x: number }[] = [];
		let at = xs[0]!;
		let unit = 0;
		for (const char of words) {
			if (xs.length > 1) at = xs[unit]!;
			unit += char.length;
			const code = plain(char).codePointAt(0)!;
			const font = INVISIBLE.test(char) ? undefined : files.find((entry) => entry.file.glyph(code) !== 0);
			if (font) {
				const id = font.file.glyph(code);
				if (!font.used.has(id)) font.used.set(id, plain(char));
				glyphs.push({ font, id, x: at });
			}
			const { em, known } = graphemeWidth(char, family, key);
			at += known ? em * size : font ? (font.file.width(font.file.glyph(code)) / 1000) * size : 0;
		}
		const anchor = node.attrs["text-anchor"] ?? "start";
		if (anchor !== "start" && anchor !== "middle") throw new Error(`Cannot write text-anchor="${anchor}" into a PDF`);
		const shift = anchor === "middle" ? (xs[0]! - at) / 2 : 0;
		return { family, key, size, glyphs, shift, from: xs[0]! + shift, to: at + shift };
	};
	const text = (node: SvgNode): string => {
		const { key, size, glyphs, shift } = setText(node);
		const ops = ["BT", color(String(node.attrs.fill), "rg")];
		for (let i = 0; i < glyphs.length; ) {
			const { font, x } = glyphs[i]!;
			if (!fontNames.has(font)) fontNames.set(font, `F${fontNames.size}`);
			// Where the family has no such face the letters are drawn thicker or slanted, as browsers do.
			const slant = /italic/i.test(key) && font.file.italicAngle === 0 ? SLANT : 0;
			const heavy = /bold/i.test(key) && !font.file.bold;
			if (heavy) ops.push(`2 Tr ${f(size / 32)} w ${color(String(node.attrs.fill), "RG")}`);
			ops.push(`/${fontNames.get(font)} ${f(size)} Tf 1 0 ${slant} -1 ${f(x + shift)} ${f(num(node, "y"))} Tm`);
			let run = "";
			let pen = x;
			for (; glyphs[i]?.font === font; i += 1) {
				const glyph = glyphs[i]!;
				// The layout knows where every letter stands. Only what differs from the width of the font is written.
				const gap = ((pen - glyph.x) / size) * 1000;
				if (Math.abs(gap) > 0.5) run += `>${f(gap)}<`;
				if (Math.abs(gap) > 0.5) pen = glyph.x;
				run += hex4(glyph.id);
				pen += (font.file.width(glyph.id) / 1000) * size;
			}
			ops.push(`[<${run}>] TJ`);
			if (heavy) ops.push("0 Tr");
		}
		return [...ops, "ET"].join("\n");
	};
	/** `at` takes the units of the node to points on the page. */
	const draw = (node: SvgNode, at: Matrix): string => {
		const known = KNOWN[node.tag];
		if (!known) throw new Error(`Cannot write <${node.tag}> into a PDF`);
		for (const [key, value] of Object.entries(node.attrs))
			if (value !== undefined && !known.includes(key) && !SILENT.test(key))
				throw new Error(`Cannot write ${key} of <${node.tag}> into a PDF`);
		const inner = (to = at): string => node.children.flatMap((child) => (typeof child === "string" ? [] : [draw(child, to)])).join("\n");
		if (node.tag === "svg") return inner();
		if (node.tag === "a") {
			for (const child of node.children) {
				if (typeof child === "string" || child.tag !== "text") continue;
				const { family, size, from, to } = setText(child);
				const y = num(child, "y");
				const corners = [from, to].flatMap((x) =>
					[y - ascentOf(family) * size, y + descentOf(family) * size].map((v) => times(at, [1, 0, 0, 1, x, v])),
				);
				const [px, py] = [corners.map((m) => m[4]), corners.map((m) => m[5])];
				links.push({ href: String(node.attrs.href), box: [Math.min(...px), Math.min(...py), Math.max(...px), Math.max(...py)] });
			}
			return inner();
		}
		if (node.tag === "clipPath") {
			clips.set(String(node.attrs.id), node.children[0] as SvgNode);
			return "";
		}
		if (node.tag === "g") {
			const steps = transform(node.attrs.transform);
			const body = `${steps.map((step) => `${step.map(six).join(" ")} cm\n`).join("")}${inner(steps.reduce(times, at))}`;
			if (node.attrs.opacity === undefined) return `q\n${body}\nQ`;
			const name = `P${forms.length}`;
			forms.push({ name, ops: `q\n${body}\nQ` });
			return `q\n${state(num(node, "opacity"))}\n/${name} Do\nQ`;
		}
		if (node.tag === "text") return text(node);
		if (node.tag === "image") {
			const image = images.get(String(node.attrs.href))!;
			const [iw, ih] = [num(node, "width"), num(node, "height")];
			const fit = node.attrs.preserveAspectRatio;
			if (fit !== "xMidYMid slice" && fit !== "xMidYMid meet") throw new Error(`Cannot write preserveAspectRatio="${fit}" into a PDF`);
			const k = (fit === "xMidYMid slice" ? Math.max : Math.min)(iw / image.w, ih / image.h);
			const wantedClip = node.attrs["clip-path"];
			const clip = wantedClip === undefined ? null : clips.get(String(wantedClip).slice(5, -1));
			if (clip === undefined) throw new Error(`There is no ${wantedClip}`);
			if (!imageNames.has(image.id)) imageNames.set(image.id, `I${imageNames.size}`);
			const [pw, ph] = [image.w * k, image.h * k];
			// Images stand on their feet in a PDF, and the page is turned over.
			return `q\n${clip ? `${outline(clip)}\nW n\n` : ""}${f(pw)} 0 0 ${f(-ph)} ${f((iw - pw) / 2)} ${f((ih + ph) / 2)} cm\n/${imageNames.get(image.id)} Do\nQ`;
		}
		const { fill = "#000000", stroke = "none" } = node.attrs;
		const flat = node.tag === "rect" && (num(node, "width") <= 0 || num(node, "height") <= 0);
		// Without a size there is nothing in SVG, but a hairline in PDF.
		if (flat) return "";
		const [filled, lined] = [fill !== "none", stroke !== "none" && num(node, "stroke-width", 1) > 0];
		if (!filled && !lined) return "";
		const ops = ["q"];
		if (filled) ops.push(color(String(fill), "rg"));
		const alpha = num(node, "fill-opacity", 1);
		if (lined) {
			ops.push(color(String(stroke), "RG"), `${f(num(node, "stroke-width", 1))} w`);
			// Sharp corners are cut off at another length than in SVG, unless told.
			ops.push(node.attrs["stroke-linejoin"] === "round" ? "1 j" : "4 M");
			if (node.attrs["stroke-linecap"] === "round") ops.push("1 J");
			const dash = node.attrs["stroke-dasharray"];
			if (dash !== undefined) ops.push(`[${dash}] 0 d`);
		}
		const path = outline(node);
		if (alpha !== 1 && filled) ops.push("q", state(alpha), path, "f", "Q", ...(lined ? [path, "S"] : []));
		else ops.push(path, filled && lined ? "B" : filled ? "f" : "S");
		return [...ops, "Q"].join("\n");
	};
	const contents = trees.map((tree, i) => {
		const turned: Matrix = [PT, 0, 0, -PT, 0, pictures[i]!.size.h * PT];
		clips.clear();
		links = [];
		return { ops: `${turned.map(f).join(" ")} cm\n${draw(tree, turned)}`, links };
	});

	const fontIds = new Map<string, number>();
	for (const [{ name: full, file: font, used }, short] of fontNames) {
		const name = `${tagOf(`${short} ${full} ${[...used.keys()].sort((a, b) => a - b)}`)}+${full}`;
		const subset = subsetFont(font, used.keys());
		const data = await file.stream(`/Length1 ${subset.length}`, subset);
		const slanted = font.italicAngle !== 0;
		const descriptor = file.add(
			`<</Type/FontDescriptor/FontName/${name}/Flags ${slanted ? 68 : 4}/FontBBox[${font.box.join(" ")}]/ItalicAngle ${f(font.italicAngle)}/Ascent ${f(font.ascent)}/Descent ${f(font.descent)}/CapHeight ${f(font.capHeight)}/StemV ${/bold/i.test(name) ? 140 : 80}/FontFile2 ${data} 0 R>>`,
		);
		const glyphs = [...used].sort(([a], [b]) => a - b);
		const widths = glyphs.map(([id]) => `${id}[${f(font.width(id))}]`).join("");
		const child = file.add(
			`<</Type/Font/Subtype/CIDFontType2/BaseFont/${name}/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor ${descriptor} 0 R/CIDToGIDMap/Identity/W[${widths}]>>`,
		);
		// At most 100 entries stand in one block.
		const blocks = Array.from({ length: Math.ceil(glyphs.length / 100) }, (_, i) => glyphs.slice(i * 100, i * 100 + 100));
		const map = `/CIDInit/ProcSet findresource begin\n12 dict begin\nbegincmap\n/CMapName/U def\n/CMapType 2 def\n1 begincodespacerange\n<0000><ffff>\nendcodespacerange\n${blocks
			.map((block) => `${block.length} beginbfchar\n${block.map(([id, char]) => `<${hex4(id)}><${utf16(char)}>`).join("\n")}\nendbfchar`)
			.join("\n")}\nendcmap\nCMapName currentdict/CMap defineresource pop\nend\nend`;
		const unicode = await file.stream("", bytesOf(map));
		fontIds.set(
			short,
			file.add(`<</Type/Font/Subtype/Type0/BaseFont/${name}/Encoding/Identity-H/DescendantFonts[${child} 0 R]/ToUnicode ${unicode} 0 R>>`),
		);
	}
	const resources = file.reserve();
	const formIds: [string, number][] = [];
	for (const { name, ops } of forms)
		formIds.push([
			name,
			await file.stream(
				`/Type/XObject/Subtype/Form/BBox[${f(-1e4)} ${f(-1e4)} 1e4 1e4]/Group<</S/Transparency/CS/DeviceRGB>>/Resources ${resources} 0 R`.replaceAll(
					"1e4",
					"10000",
				),
				bytesOf(ops),
			),
		]);
	const list = (entries: Iterable<[string, number]>): string => [...entries].map(([name, id]) => `/${name} ${id} 0 R`).join("");
	file.write(
		resources,
		`<</Font<<${list(fontIds)}>>/XObject<<${list(formIds)}${list([...imageNames].map(([id, name]) => [name, id]))}>>/ExtGState<<${[...states].map(([alpha, name]) => `/${name}<</ca ${f(alpha)}/CA ${f(alpha)}>>`).join("")}>>>>`,
	);
	const pages = file.reserve();
	const kids: number[] = [];
	for (const [i, content] of contents.entries()) {
		const { w, h } = pictures[i]!.size;
		const body = await file.stream("", bytesOf(content.ops));
		const annotations = content.links.map(({ href, box }) =>
			file.add(
				`<</Type/Annot/Subtype/Link/Rect[${box.map(f).join(" ")}]/Border[0 0 0]/F 4/A<</S/URI/URI<${[...bytesOf(address(href))].map((byte) => byte.toString(16).padStart(2, "0")).join("")}>>>>>`,
			),
		);
		kids.push(
			file.add(
				`<</Type/Page/Parent ${pages} 0 R/MediaBox[0 0 ${f(w * PT)} ${f(h * PT)}]/Resources ${resources} 0 R/Contents ${body} 0 R/Group<</S/Transparency/CS/DeviceRGB>>${annotations.length === 0 ? "" : `/Annots[${annotations.map((id) => `${id} 0 R`).join(" ")}]`}>>`,
			),
		);
	}
	file.write(pages, `<</Type/Pages/Kids[${kids.map((id) => `${id} 0 R`).join(" ")}]/Count ${kids.length}>>`);
	const info = file.add(`<</Producer(Pika)${options.title ? `/Title<feff${utf16(options.title)}>` : ""}>>`);
	return file.end(file.add(`<</Type/Catalog/Pages ${pages} 0 R>>`), info);

	function transform(value: string | number | undefined): Matrix[] {
		if (value === undefined) return [];
		const match = /^translate\((\S+) (\S+)\)(?: rotate\((\S+) (\S+) (\S+)\))?(?: scale\((\S+)\))?$/.exec(String(value));
		if (!match) throw new Error(`Cannot write transform="${value}" into a PDF`);
		const [x, y, angle, cx, cy] = match.slice(1, 6).map((part) => Number(part ?? 0)) as [number, number, number, number, number];
		const out: Matrix[] = [[1, 0, 0, 1, x, y]];
		if (angle !== 0) {
			const a = (angle * Math.PI) / 180;
			const [c, s] = [Math.cos(a), Math.sin(a)];
			out.push([c, s, -s, c, cx - c * cx + s * cy, cy - s * cx - c * cy]);
		}
		if (match[6] !== undefined) out.push([Number(match[6]), 0, 0, Number(match[6]), 0, 0]);
		return out;
	}
}

/** Accents that stand alone after their letter become one character with it, which more fonts have. */
function wordsOf(node: SvgNode): string {
	const words = node.children.join("");
	// With a place for each unit the units must stay. The layout gives those only to single ones.
	return String(node.attrs.x).includes(" ") ? words : words.normalize("NFC");
}
const six = (value: number): string => String(Math.round(value * 1e6) / 1e6);
/** Six letters that tell the subsets of one font apart, the same ones for the same content. */
function tagOf(content: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < content.length; i += 1) hash = Math.imul(hash ^ content.charCodeAt(i), 0x01000193) >>> 0;
	return Array.from({ length: 6 }, (_, i) => String.fromCharCode(65 + (Math.floor(hash / 26 ** i) % 26))).join("");
}
