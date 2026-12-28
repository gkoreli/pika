import { bounds, isEmptyRich, plainText, PT, resolveColor, type TextLayout } from "@pika/docs-canvas";
import type { Deck, Slide, SlideElement, TextElement } from "../model/types.ts";
import { chartProblems } from "./chart.ts";
import { slideBackground } from "./slide.ts";
import { cellFill, layoutTable } from "./table.ts";
import { layoutElementText, textBox } from "./text.ts";

export type FindingKind = "overflow" | "overlap" | "off-slide" | "contrast" | "small-text" | "empty" | "chart";
export interface Finding {
	kind: FindingKind;
	slide: string;
	element: string;
	other?: string;
	/** What is wrong, with numbers, and what would fix it. */
	message: string;
}

type Box = { x: number; y: number; w: number; h: number };

const area = (box: Box): number => box.w * box.h;
function meet(a: Box, b: Box): Box {
	const x = Math.max(a.x, b.x);
	const y = Math.max(a.y, b.y);
	return { x, y, w: Math.max(0, Math.min(a.x + a.w, b.x + b.w) - x), h: Math.max(0, Math.min(a.y + a.h, b.y + b.h) - y) };
}
const touch = (a: Box, b: Box): boolean => area(meet(a, b)) >= Math.max(60, 0.03 * Math.min(area(a), area(b)));
const contains = (outer: Box, inner: Box): boolean => area(meet(outer, inner)) >= area(inner) * 0.98;

function luminance(hex: string): number {
	const part = (i: number): number => {
		const v = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
		return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
	};
	return 0.2126 * part(1) + 0.7152 * part(3) + 0.0722 * part(5);
}
export function contrast(a: string, b: string): number {
	const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y) as [number, number];
	return (high + 0.05) / (low + 0.05);
}

/** Where the letters are, on the slide. */
function inkBox(el: TextElement, layout: TextLayout): Box {
	const box = textBox(el);
	const x = Math.min(...layout.lines.map((line) => (line.marker ? line.marker.x : line.x)));
	const right = Math.max(...layout.lines.map((line) => line.x + line.width));
	const ink = { x: el.x + box.x + x, y: el.y + box.y + layout.top, w: right - x, h: layout.height };
	if (el.rot === 0) return ink;
	// The words turn about the middle of the element, not about their own.
	const a = (el.rot * Math.PI) / 180;
	const [cx, cy] = [el.x + el.w / 2, el.y + el.h / 2];
	const [dx, dy] = [ink.x + ink.w / 2 - cx, ink.y + ink.h / 2 - cy];
	const middle = [cx + dx * Math.cos(a) - dy * Math.sin(a), cy + dx * Math.sin(a) + dy * Math.cos(a)] as const;
	return bounds({ x: middle[0] - ink.w / 2, y: middle[1] - ink.h / 2, w: ink.w, h: ink.h, rot: el.rot });
}

/** What a viewer sees of an element, or null when it shows nothing. */
function visibleBox(el: SlideElement, deck: Deck): Box | null {
	if (el.opacity === 0) return null;
	switch (el.type) {
		case "text":
		case "shape":
			if (el.fill !== null || el.stroke !== null) return bounds(el);
			return isEmptyRich(el.text) ? null : inkBox(el, layoutElementText(el, deck.theme));
		case "table":
			return { ...bounds(el), h: Math.max(el.h, layoutTable(el, deck.theme).ys.at(-1)!) };
		case "image":
			return el.asset === null ? null : bounds(el);
		case "group":
			return null;
		default:
			return bounds(el);
	}
}

const short = (text: string): string => JSON.stringify(text.length > 28 ? `${text.slice(0, 27)}…` : text);
const smallText = (points: number): string => `Text of ${Math.round(points * 10) / 10} pt is hard to read on a slide. Use 12 or more.`;
const px = (value: number): string => String(Math.round(value));

/** Findings that an agent gets for one edit. */
export const MAX_FINDINGS = 50;

/** Counts comparisons of places, so that a test can tell how much work a check is without a clock. */
export interface Work {
	compared: number;
}
export interface CheckOptions {
	/** At most so many findings, some of each kind there is, in the same order as without a limit. The check stops when it has them. */
	limit?: number;
	/** Is counted up by the comparisons that were made. */
	work?: Work;
}

/** A finding, and where it stands among all of them. */
interface Found {
	at: readonly number[];
	finding: Finding;
}
const inOrder = (a: Found, b: Found): number => {
	const i = a.at.findIndex((value, k) => value !== b.at[k]);
	return i === -1 ? 0 : a.at[i]! - b.at[i]!;
};

/** One of each in turn, for as long as somebody asks. */
function* around<T>(sources: readonly Iterable<T>[]): Generator<T> {
	let open = sources.map((source) => source[Symbol.iterator]());
	while (open.length > 0) {
		const rest: typeof open = [];
		for (const source of open) {
			const next = source.next();
			if (next.done) continue;
			yield next.value;
			rest.push(source);
		}
		open = rest;
	}
}

/** The checks of one slide, by kind. Each one works only for as long as findings are taken from it. */
function checksOf(deck: Deck, slide: Slide, place: number, work: Work): (kind: FindingKind) => Iterable<Found> {
	const { elements } = slide;
	const boxes = elements.map((el) => visibleBox(el, deck));
	/** The elements that give what lies on them a background. */
	const backs = elements.flatMap((el, i) =>
		boxes[i] && (el.type === "image" || ((el.type === "shape" || el.type === "text") && el.fill !== null)) ? [i] : [],
	);

	/** Colour behind `ink` of element `index`. Null over a picture or a half transparent shape, where no single colour is right. */
	function behind(index: number, ink: Box): string | null {
		let [low, high] = [0, backs.length];
		while (low < high) {
			const middle = (low + high) >> 1;
			if (backs[middle]! < index) low = middle + 1;
			else high = middle;
		}
		for (let k = low - 1; k >= 0; k -= 1) {
			const below = elements[backs[k]!]!;
			work.compared += 1;
			if (area(meet(boxes[backs[k]!]!, ink)) < area(ink) * 0.5) continue;
			return "fill" in below && below.fill !== null && below.opacity === 1 ? resolveColor(below.fill, deck.theme) : null;
		}
		return slideBackground(deck, slide);
	}

	/** What is wrong with one element by itself. */
	function alone(el: SlideElement, index: number): Finding[] {
		const out: Finding[] = [];
		const add = (kind: FindingKind, message: string) => out.push({ kind, slide: slide.id, element: el.id, message });
		const checkWords = (parts: { layout: TextLayout; back: string | null }[]): void => {
			let worst: { ratio: number; need: number; color: string; back: string } | null = null;
			let smallest = Number.POSITIVE_INFINITY;
			for (const { layout, back } of parts) {
				for (const segment of layout.lines.flatMap((line) => line.segments)) {
					if (segment.text.trim() === "") continue;
					const points = segment.style.size / PT;
					smallest = Math.min(smallest, points);
					if (back === null) continue;
					const need = points >= 18 || (points >= 14 && segment.style.bold) ? 3 : 4.5;
					const ratio = contrast(segment.style.color, back);
					if (ratio < need && (!worst || ratio < worst.ratio)) worst = { ratio, need, color: segment.style.color, back };
				}
			}
			if (worst)
				add("contrast", `Text ${worst.color} on ${worst.back} has a contrast of ${worst.ratio.toFixed(1)}; it needs ${worst.need}.`);
			if (smallest < 10) add("small-text", smallText(smallest));
		};
		const box = boxes[index];
		if (el.type === "text" || el.type === "shape") {
			if (isEmptyRich(el.text)) {
				if (el.ph !== null) add("empty", `Placeholder "${el.ph}" is empty. Fill it or delete it.`);
			} else {
				const layout = layoutElementText(el, deck.theme);
				const inner = textBox(el);
				if (layout.overflowY > 0) {
					const need = Math.ceil(layout.height + 2 * el.style.inset);
					add("overflow", `Text needs a height of ${need} and has ${px(inner.h)}. Shorten it, make the box higher, or use a smaller size.`);
				}
				if (layout.overflowX > 0)
					add("overflow", `One word is ${px(layout.overflowX)} wider than the box. Make the box wider or the size smaller.`);
				const back = el.fill === null ? behind(index, inkBox(el, layout)) : el.opacity === 1 ? resolveColor(el.fill, deck.theme) : null;
				checkWords([{ layout, back }]);
			}
		} else if (el.type === "table") {
			const layout = layoutTable(el, deck.theme);
			const height = Math.ceil(layout.ys.at(-1)!);
			if (layout.overflowY > 0)
				add("overflow", `The rows need a height of ${height} and the table has ${px(el.h)}. Set h to ${height} or shorten the text.`);
			if (layout.overflowX > 0) add("overflow", `A word is ${px(layout.overflowX)} wider than its column.`);
			const back = box ? behind(index, box) : null;
			checkWords(
				layout.cells.map((cell) => {
					const fill = cellFill(el, cell.row, cell.key);
					return { layout: cell.layout, back: fill === null ? back : el.opacity === 1 ? resolveColor(fill, deck.theme) : null };
				}),
			);
		} else if (el.type === "chart") {
			for (const message of chartProblems(el)) add("chart", `${message}.`);
			if (el.fontSize < 10) add("small-text", smallText(el.fontSize));
		} else if (el.type === "image" && el.asset === null && el.ph !== null)
			add("empty", `Image placeholder "${el.ph}" is empty. Fill it or delete it.`);

		if (box) {
			const { w, h } = deck.size;
			const past = [
				box.x < -1 && `${px(-box.x)} past the left`,
				box.y < -1 && `${px(-box.y)} past the top`,
				box.x + box.w > w + 1 && `${px(box.x + box.w - w)} past the right`,
				box.y + box.h > h + 1 && `${px(box.y + box.h - h)} past the bottom`,
			].filter(Boolean);
			if (past.length > 0) add("off-slide", `Reaches ${past.join(" and ")} edge of the slide.`);
		}
		return out;
	}
	/** Every kind but overlaps comes from one look at an element, taken when the first of them gets there. */
	const looked: Finding[][] = [];
	function* own(kind: FindingKind): Generator<Found> {
		for (const [i, el] of elements.entries()) {
			looked[i] ??= alone(el, i);
			for (const [k, finding] of looked[i]!.entries()) if (finding.kind === kind) yield { at: [place, 0, i, k], finding };
		}
	}

	// A label on a card, or a card behind text, is how slides are built.
	const isCarrier = (el: SlideElement): boolean =>
		el.type === "image" ||
		((el.type === "shape" || el.type === "text") && el.fill !== null && isEmptyRich(el.text)) ||
		(el.type === "shape" && isEmptyRich(el.text));
	const name = (el: SlideElement): string =>
		"text" in el && !isEmptyRich(el.text) ? `${el.id} ${short(plainText(el.text))}` : `${el.id} (${el.type})`;
	function* overlaps(): Generator<Found> {
		const solid = elements.flatMap((el, i) => {
			const box = boxes[i];
			if (!box || el.type === "line" || el.type === "group") return [];
			const carrier = isCarrier(el);
			return [{ el, i, box, carrier, bare: carrier && el.type !== "image" }];
		});
		// Empty cards may lie on each other, so they are only compared with the rest.
		const [below, notBare]: [typeof solid, typeof solid] = [[], []];
		for (const upper of solid) {
			for (const lower of upper.bare ? notBare : below) {
				const [a, b] = [lower.box, upper.box];
				work.compared += 1;
				if (!touch(a, b)) continue;
				if (lower.carrier && contains(a, b)) continue;
				// So is a badge in a corner of a card, as long as it stays off the words.
				if (
					"text" in lower.el &&
					lower.el.fill !== null &&
					contains(a, b) &&
					!touch(inkBox(lower.el, layoutElementText(lower.el, deck.theme)), b)
				)
					continue;
				const m = meet(a, b);
				yield {
					at: [place, 1, upper.i, lower.i],
					finding: {
						kind: "overlap",
						slide: slide.id,
						element: upper.el.id,
						other: lower.el.id,
						message: `Covers ${name(lower.el)} on ${px(m.w)} x ${px(m.h)}.`,
					},
				};
			}
			below.push(upper);
			if (!upper.bare) notBare.push(upper);
		}
	}
	return (kind) => (kind === "overlap" ? overlaps() : own(kind));
}

const KINDS: readonly FindingKind[] = ["overflow", "overlap", "off-slide", "contrast", "small-text", "empty", "chart"];

function check(deck: Deck, slides: readonly Slide[], { limit = Number.POSITIVE_INFINITY, work = { compared: 0 } }: CheckOptions) {
	const checks: ((kind: FindingKind) => Iterable<Found>)[] = [];
	// The slides are looked at one after the other as the findings are taken, not all at the start.
	function* of(kind: FindingKind, i: number): Generator<Found> {
		checks[i] ??= checksOf(deck, slides[i]!, i, work);
		yield* checks[i]!(kind);
	}
	const all = around(KINDS.map((kind) => around(slides.map((_, i) => of(kind, i)))));
	const found: Found[] = [];
	while (found.length < limit) {
		const next = all.next();
		if (next.done) break;
		found.push(next.value);
	}
	return { findings: found.sort(inOrder).map(({ finding }) => finding), all };
}

export const checkSlide = (deck: Deck, slide: Slide, options: CheckOptions = {}): Finding[] => check(deck, [slide], options).findings;

const chosen = (deck: Deck, slideIds?: readonly string[]): Slide[] => {
	const ids = slideIds && new Set(slideIds);
	return deck.slides.filter((slide) => !ids || ids.has(slide.id));
};

export const checkDeck = (deck: Deck, slideIds?: readonly string[], options: CheckOptions = {}): Finding[] =>
	check(deck, chosen(deck, slideIds), options).findings;

/** As `checkDeck`, and whether there are more findings than the limit let through. */
export function checkSlides(
	deck: Deck,
	slideIds?: readonly string[],
	options: CheckOptions = {},
): { findings: Finding[]; moreFindings: boolean } {
	const { findings, all } = check(deck, chosen(deck, slideIds), options);
	return { findings, moreFindings: !all.next().done };
}
