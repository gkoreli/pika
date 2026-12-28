import type { Canvas, CanvasKit, Image, Paint } from "canvaskit-wasm";
import { face, graphemeWidth } from "../text/measure.ts";
import type { SvgNode } from "../render/node.ts";
import { familyOf, type Fonts } from "./fonts.ts";

export interface Target {
	kit: CanvasKit;
	canvas: Canvas;
	fonts: Fonts;
	images: ReadonlyMap<string, Image>;
	/** Frees the thing when the slide is done. Throws when there is none. */
	keep<T extends { delete(): void }>(thing: T | null, what: string): T;
}

/** Attributes without an effect on a still picture. */
const SILENT = /^(xmlns|viewBox|style|role|id|rel|target|xml:space|(aria|data)-.*)$/;
/**
 * What the renderer writes, by tag. This is no SVG reader: it draws the trees of our own renderers and refuses anything it
 * does not know, so that a new attribute there cannot be lost here unseen.
 */
const SHAPE = ["fill", "fill-opacity", "stroke", "stroke-width", "stroke-dasharray", "stroke-linejoin", "stroke-linecap"];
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

const num = (node: SvgNode, key: string, fallback = 0): number => Number(node.attrs[key] ?? fallback);

export function draw(target: Target, node: SvgNode, clips: Map<string, SvgNode> = new Map()): void {
	const { kit, canvas } = target;
	const known = KNOWN[node.tag];
	if (!known) throw new Error(`Cannot draw <${node.tag}>`);
	for (const [key, value] of Object.entries(node.attrs))
		if (value !== undefined && !known.includes(key) && !SILENT.test(key)) throw new Error(`Cannot draw ${key} of <${node.tag}>`);
	const children = () => {
		for (const child of node.children) if (typeof child !== "string") draw(target, child, clips);
	};
	switch (node.tag) {
		case "svg":
		case "a":
			return children();
		case "clipPath":
			clips.set(String(node.attrs.id), node.children[0] as SvgNode);
			return;
		case "g": {
			const depth = canvas.save();
			transform(canvas, node.attrs.transform);
			if (node.attrs.opacity !== undefined) {
				const paint = target.keep(new kit.Paint(), "a paint");
				paint.setAlphaf(num(node, "opacity"));
				canvas.saveLayer(paint);
			}
			children();
			canvas.restoreToCount(depth);
			return;
		}
		case "image":
			return drawImage(target, node, clips);
		case "text":
			return drawText(target, node);
		default: {
			const shape = outline(target, node);
			const { fill, stroke } = node.attrs;
			if (fill !== "none") canvas.drawPath(shape, paintOf(target, String(fill ?? "#000000"), num(node, "fill-opacity", 1)));
			if (stroke === undefined || stroke === "none") return;
			const paint = paintOf(target, String(stroke));
			paint.setStyle(kit.PaintStyle.Stroke);
			paint.setStrokeWidth(num(node, "stroke-width", 1));
			if (node.attrs["stroke-linejoin"] === "round") paint.setStrokeJoin(kit.StrokeJoin.Round);
			if (node.attrs["stroke-linecap"] === "round") paint.setStrokeCap(kit.StrokeCap.Round);
			const dash = node.attrs["stroke-dasharray"];
			if (dash !== undefined) paint.setPathEffect(target.keep(kit.PathEffect.MakeDash(String(dash).split(" ").map(Number)), "a dash"));
			canvas.drawPath(shape, paint);
		}
	}
}

function transform(canvas: Canvas, value: string | number | undefined): void {
	if (value === undefined) return;
	const match = String(value).match(/^translate\((\S+) (\S+)\)(?: rotate\((\S+) (\S+) (\S+)\))?(?: scale\((\S+)\))?$/);
	if (!match) throw new Error(`Cannot draw transform="${value}"`);
	const [x, y, angle, cx, cy] = match.slice(1, 6).map((part) => Number(part ?? 0)) as [number, number, number, number, number];
	canvas.translate(x, y);
	if (angle !== 0) canvas.rotate(angle, cx, cy);
	if (match[6] !== undefined) canvas.scale(Number(match[6]), Number(match[6]));
}

function paintOf({ kit, keep }: Target, color: string, opacity = 1): Paint {
	const paint = keep(new kit.Paint(), "a paint");
	const part = (at: number): number => Number.parseInt(color.slice(at, at + 2), 16) / 255;
	if (!/^#[0-9a-f]{6}$/i.test(color)) throw new Error(`Cannot draw the colour ${color}`);
	paint.setColor(kit.Color4f(part(1), part(3), part(5), opacity));
	paint.setAntiAlias(true);
	return paint;
}

function outline({ kit, keep }: Target, node: SvgNode) {
	if (node.tag === "path") return keep(kit.Path.MakeFromSVGString(String(node.attrs.d)), `the path ${node.attrs.d}`);
	const path = keep(new kit.Path(), "a path");
	if (node.tag === "circle") return path.addCircle(num(node, "cx"), num(node, "cy"), num(node, "r"));
	const box = kit.XYWHRect(num(node, "x"), num(node, "y"), num(node, "width"), num(node, "height"));
	return node.attrs.rx === undefined ? path.addRect(box) : path.addRRect(kit.RRectXY(box, num(node, "rx"), num(node, "rx")));
}

function drawImage(target: Target, node: SvgNode, clips: ReadonlyMap<string, SvgNode>): void {
	const { kit, canvas, keep } = target;
	// Smaller copies of the picture keep it smooth when it is drawn far below its own size.
	const image = keep(target.images.get(String(node.attrs.href))!.makeCopyWithDefaultMipmaps(), "a copy of an image");
	const [w, h] = [num(node, "width"), num(node, "height")];
	const [iw, ih] = [image.width(), image.height()];
	const fit = node.attrs.preserveAspectRatio;
	if (fit !== "xMidYMid slice" && fit !== "xMidYMid meet") throw new Error(`Cannot draw preserveAspectRatio="${fit}"`);
	const scale = (fit === "xMidYMid slice" ? Math.max : Math.min)(w / iw, h / ih);
	const wanted = node.attrs["clip-path"];
	const clip = wanted === undefined ? null : clips.get(String(wanted).slice(5, -1));
	if (clip === undefined) throw new Error(`There is no ${node.attrs["clip-path"]}`);
	const depth = canvas.save();
	if (clip) canvas.clipPath(outline(target, clip), kit.ClipOp.Intersect, true);
	canvas.drawImageRectOptions(
		image,
		kit.XYWHRect(0, 0, iw, ih),
		kit.XYWHRect((w - iw * scale) / 2, (h - ih * scale) / 2, iw * scale, ih * scale),
		kit.FilterMode.Linear,
		kit.MipmapMode.Linear,
		null,
	);
	canvas.restoreToCount(depth);
}

function drawText(target: Target, node: SvgNode): void {
	const { canvas, fonts, keep } = target;
	const text = node.children.join("");
	const family = familyOf(String(node.attrs["font-family"]));
	const size = num(node, "font-size");
	const bold = node.attrs["font-weight"] === 700;
	const italic = node.attrs["font-style"] === "italic";
	const paint = paintOf(target, String(node.attrs.fill));
	// Either one x per UTF-16 unit, or the first one and the widths that the layout used.
	const xs = String(node.attrs.x).split(" ").map(Number);
	const glyphs: { found: NonNullable<ReturnType<Fonts["glyph"]>>; x: number }[] = [];
	let at = xs[0]!;
	let unit = 0;
	for (const char of text) {
		if (xs.length > 1) at = xs[unit]!;
		unit += char.length;
		const found = fonts.glyph(char, family, bold, italic);
		if (found) glyphs.push({ found, x: at });
		const { em, known } = graphemeWidth(char, family, face(bold, italic));
		if (known) at += em * size;
		else if (found) at += keep(fonts.font(found.face, size), "a font").getGlyphWidths([found.id])[0]!;
	}
	const shift = node.attrs["text-anchor"] === "middle" ? (xs[0]! - at) / 2 : 0;
	for (let i = 0; i < glyphs.length; ) {
		const { face: own } = glyphs[i]!.found;
		let end = i;
		while (end < glyphs.length && glyphs[end]!.found.face === own) end += 1;
		const run = glyphs.slice(i, end);
		canvas.drawGlyphs(
			run.map((glyph) => glyph.found.id),
			run.flatMap((glyph) => [glyph.x + shift, 0]),
			0,
			num(node, "y"),
			keep(fonts.font(own, size), "a font"),
			paint,
		);
		i = end;
	}
}
