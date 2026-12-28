import { resolveColor } from "./color.ts";
import type { Align, FontFamily, RichText, Run, RunAttrs, TextStyle, Theme } from "./types.ts";
import { findMaths, layoutMaths, type MathBox, MathError } from "./maths.ts";
import { ascentOf, descentOf, face, graphemeWidth, isWide } from "./measure.ts";

/** Points to slide units. */
export const PT = 4 / 3;

export interface GlyphStyle {
	family: FontFamily;
	/** Slide units. */
	size: number;
	bold: boolean;
	italic: boolean;
	underline: boolean;
	strike: boolean;
	/** "#rrggbb" */
	color: string;
	link: string | null;
}
export interface Segment {
	text: string;
	x: number;
	w: number;
	style: GlyphStyle;
	/** One x per UTF-16 unit, when the glyphs are placed one by one. */
	xs: number[] | null;
	/** What to draw instead of the text, which is the source of it. */
	maths?: MathBox;
}
export interface Line {
	/** Offsets into the plain text. `end` leaves out the "\n". */
	start: number;
	end: number;
	para: number;
	top: number;
	height: number;
	baseline: number;
	x: number;
	width: number;
	/** x of the caret before each offset from `start` to `end`. */
	carets: number[];
	segments: Segment[];
	marker: Segment | null;
}
export interface TextLayout {
	lines: Line[];
	/** Size of the text itself. */
	width: number;
	height: number;
	/** Where the first line starts, after vertical alignment. */
	top: number;
	/** How far the text goes past the box, 0 when it fits. Across, this is the widest word, which is broken in two. */
	overflowX: number;
	overflowY: number;
}

export function glyphStyle(base: TextStyle, attrs: RunAttrs, theme: Theme): GlyphStyle {
	const link = attrs.link ?? null;
	return {
		family: theme.fonts[attrs.font ?? base.font],
		size: (attrs.size ?? base.size) * PT,
		bold: attrs.bold ?? base.bold,
		italic: attrs.italic ?? base.italic,
		underline: (attrs.underline ?? false) || link !== null,
		strike: attrs.strike ?? false,
		color: resolveColor(attrs.color ?? (link ? "accent" : base.color), theme),
		link,
	};
}

interface Glyph {
	text: string;
	w: number;
	known: boolean;
	style: GlyphStyle;
	maths?: MathBox;
}

const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });
const SIMPLE = /^[\u0000-\u02ff\u2010-\u2027\u3000-\u3029\u3041-\u3096\u30a1-\u30fa\u4e00-\u9fff\uff01-\uff5e]*$/;
const graphemes = (text: string): string[] => (SIMPLE.test(text) ? [...text] : [...segmenter.segment(text)].map((part) => part.segment));

const NO_LINE_START = /^[，。、；：！？）》」』】〕〉”’…—～·％,.;:!?)\]}%»›]/;
const NO_LINE_END = /[（《「『【〔〈“‘([{«‹]$/;

function canBreakBetween(before: Glyph, after: Glyph): boolean {
	if (before.text === " " || before.text === "\t") return after.text !== " ";
	if (after.text === " ") return false;
	if (NO_LINE_START.test(after.text) || NO_LINE_END.test(before.text)) return false;
	if (before.text === "-" || before.text === "–" || before.text === "—" || before.text === "\u200b") return true;
	return isWide(before.text.codePointAt(0)!) || isWide(after.text.codePointAt(0)!);
}

const sameStyle = (a: GlyphStyle, b: GlyphStyle): boolean =>
	a === b || (Object.keys(a) as (keyof GlyphStyle)[]).every((key) => a[key] === b[key]);

function segmentsOf(glyphs: Glyph[], x: number): Segment[] {
	const out: Segment[] = [];
	let at = x;
	for (const glyph of glyphs) {
		const last = out.at(-1);
		if (glyph.maths) {
			out.push({ text: glyph.text, x: at, w: glyph.w, style: glyph.style, xs: null, maths: glyph.maths });
			at += glyph.w;
			continue;
		}
		const placed = !glyph.known;
		if (
			last &&
			!last.maths &&
			sameStyle(last.style, glyph.style) &&
			(last.xs !== null) === placed &&
			glyph.text.length === 1 &&
			last.text.length < 200
		) {
			last.text += glyph.text;
			last.w = at + glyph.w - last.x;
			last.xs?.push(at);
		} else out.push({ text: glyph.text, x: at, w: glyph.w, style: glyph.style, xs: placed && glyph.text.length === 1 ? [at] : null });
		at += glyph.w;
	}
	return out;
}

function glyphsOf(runs: Run[], base: TextStyle, theme: Theme, maths: boolean): Glyph[] {
	const plain = (style: GlyphStyle, words: string): Glyph[] => {
		const key = face(style.bold, style.italic);
		return graphemes(words).map((text) => {
			const { em, known } = graphemeWidth(text, style.family, key);
			return { text, w: em * style.size, known, style };
		});
	};
	return runs.flatMap((run) => {
		const style = glyphStyle(base, run.attrs, theme);
		const out: Glyph[] = [];
		let at = 0;
		for (const { from, to, source } of maths ? findMaths(run.text) : []) {
			let box: MathBox;
			try {
				box = layoutMaths(source, style);
			} catch (error) {
				// Maths that cannot be read stays as it is written, dollar signs included. The check of a diagram names it.
				if (error instanceof MathError) continue;
				throw error;
			}
			out.push(...plain(style, run.text.slice(at, from)), { text: run.text.slice(from, to), w: box.w, known: true, style, maths: box });
			at = to;
		}
		out.push(...plain(style, run.text.slice(at)));
		return out;
	});
}

const sum = (glyphs: Glyph[]): number => glyphs.reduce((total, glyph) => total + glyph.w, 0);

const BULLETS = ["•", "–", "•", "–"];

export function layoutText(
	rich: RichText,
	box: { w: number; h: number },
	base: TextStyle,
	theme: Theme,
	options: { maths?: boolean } = {},
): TextLayout {
	const inner = Math.max(1, box.w - 2 * base.inset);
	const lines: Line[] = [];
	const counters: number[] = [];
	let offset = 0;
	let top = 0;
	let widest = 0;
	let overflowX = 0;
	rich.forEach((para, index) => {
		const list = para.attrs.list ?? base.list;
		const level = para.attrs.indent ?? 0;
		const glyphs = glyphsOf(para.runs, base, theme, options.maths === true);
		const lead = glyphs[0]?.style ?? glyphStyle(base, {}, theme);
		const hang = list ? lead.size * 1.35 : 0;
		const indent = level * lead.size * 1.35 + hang;
		counters.length = level + 1;
		counters[level] = list === "number" ? (counters[level] ?? 0) + 1 : 0;
		const room = Math.max(1, inner - indent);
		const align: Align = para.attrs.align ?? base.align;

		const rows: Glyph[][] = [];
		let row: Glyph[] = [];
		let width = 0;
		let breakAt = 0;
		let word = 0;
		glyphs.forEach((glyph, i) => {
			if (i > 0 && canBreakBetween(glyphs[i - 1]!, glyph)) word = 0;
			if (glyph.text !== " ") word += glyph.w;
			overflowX = Math.max(overflowX, word - room);
		});
		for (const glyph of glyphs) {
			if (row.length > 0 && canBreakBetween(row.at(-1)!, glyph)) breakAt = row.length;
			// Spaces hang over the end of a line instead of starting the next one.
			if (row.length > 0 && glyph.text !== " " && width + glyph.w > room + 0.01) {
				const cut = breakAt > 0 ? breakAt : row.length;
				rows.push(row.slice(0, cut));
				row = row.slice(cut);
				width = sum(row);
				breakAt = 0;
			}
			row.push(glyph);
			width += glyph.w;
		}
		rows.push(row);

		rows.forEach((cells, rowIndex) => {
			let visible = cells.length;
			while (visible > 0 && rowIndex < rows.length - 1 && cells[visible - 1]!.text === " ") visible -= 1;
			const lineWidth = sum(cells.slice(0, visible));
			const biggest = cells.reduce((best, glyph) => (glyph.style.size > best.size ? glyph.style : best), cells[0]?.style ?? lead);
			let ascent = ascentOf(biggest.family) * biggest.size;
			let descent = descentOf(biggest.family) * biggest.size;
			let height = biggest.size * base.lineHeight;
			// Fractions and the like make their line taller.
			const tall = cells.flatMap((glyph) => glyph.maths ?? []);
			if (tall.length > 0) {
				const lead = Math.max(0, height - ascent - descent);
				ascent = Math.max(ascent, ...tall.map((box) => box.up));
				descent = Math.max(descent, ...tall.map((box) => box.down));
				height = Math.max(height, ascent + descent + lead);
			}
			const slack = align === "left" ? 0 : align === "center" ? (room - lineWidth) / 2 : room - lineWidth;
			const x = base.inset + indent + slack;
			const carets = [x];
			let at = x;
			for (const glyph of cells) {
				for (let i = 1; i < glyph.text.length; i += 1) carets.push(at);
				at += glyph.w;
				carets.push(at);
			}
			const length = cells.reduce((total, glyph) => total + glyph.text.length, 0);
			let marker: Segment | null = null;
			if (list && rowIndex === 0) {
				const text = list === "number" ? `${counters[level]}.` : BULLETS[level % BULLETS.length]!;
				const style = { ...lead, underline: false, strike: false, link: null };
				marker = { text, x: x - hang, w: hang, style, xs: null };
			}
			lines.push({
				start: offset,
				end: offset + length,
				para: index,
				top,
				height,
				baseline: top + (height - ascent - descent) / 2 + ascent,
				x,
				width: lineWidth,
				carets,
				segments: segmentsOf(cells, x),
				marker,
			});
			widest = Math.max(widest, indent + lineWidth);
			offset += length;
			top += height;
		});
		offset += 1;
		if (index < rich.length - 1) top += lead.size * base.gap;
	});

	const space = box.h - 2 * base.inset;
	const shift = base.vAlign === "top" ? 0 : base.vAlign === "middle" ? (space - top) / 2 : space - top;
	// Text that does not fit grows downwards from the top edge. It never disappears above the box.
	const start = base.inset + Math.max(0, shift);
	for (const line of lines) {
		line.top += start;
		line.baseline += start;
	}
	return {
		lines,
		width: widest,
		height: top,
		top: start,
		overflowX: overflowX > 0.5 ? overflowX : 0,
		overflowY: top - space > 0.5 ? top - space : 0,
	};
}

/** The line that shows the caret for `offset`. At a soft break this is the start of the next line. */
export function lineIndexAt(layout: TextLayout, offset: number): number {
	const { lines } = layout;
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i]!;
		if (offset < line.end || (offset === line.end && lines[i + 1]?.start !== line.end)) return i;
	}
	return lines.length - 1;
}

export function caretAt(layout: TextLayout, offset: number): { x: number; y: number; h: number } {
	const line = layout.lines[lineIndexAt(layout, offset)]!;
	return { x: line.carets[Math.min(offset, line.end) - line.start]!, y: line.top, h: line.height };
}

export function offsetInLine(line: Line, x: number, softEnd: boolean): number {
	let best = 0;
	for (let i = 1; i < line.carets.length; i += 1) if (Math.abs(line.carets[i]! - x) < Math.abs(line.carets[best]! - x)) best = i;
	// The end of a wrapped line is the start of the next one, so stay on this line.
	if (softEnd && best === line.carets.length - 1 && best > 0) best -= 1;
	return line.start + best;
}

export function offsetAt(layout: TextLayout, x: number, y: number): number {
	let index = layout.lines.findIndex((line) => y < line.top + line.height);
	if (index === -1) index = layout.lines.length - 1;
	const line = layout.lines[index]!;
	return offsetInLine(line, x, layout.lines[index + 1]?.start === line.end);
}

export function selectionRects(layout: TextLayout, from: number, to: number): { x: number; y: number; w: number; h: number }[] {
	const out: { x: number; y: number; w: number; h: number }[] = [];
	layout.lines.forEach((line, i) => {
		const soft = layout.lines[i + 1]?.start === line.end;
		if (to < line.start || from > line.end || (soft && from === line.end)) return;
		const a = line.carets[Math.max(from, line.start) - line.start]!;
		const b = line.carets[Math.min(to, line.end) - line.start]!;
		const newline = to > line.end && !soft ? 6 : 0;
		if (b + newline > a) out.push({ x: a, y: line.top, w: b - a + newline, h: line.height });
	});
	return out;
}
