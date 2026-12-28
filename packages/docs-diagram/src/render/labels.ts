import { bounds, type Box, fromLocal, isEmptyRich, overlaps, type Point, PT, unionBounds } from "@pika/docs-canvas";
import { BoxTree, passes, type Work } from "../agent/tree.ts";
import type { DiagramTheme } from "../model/themes.ts";
import type { DiagramElement, EdgeElement, LabelPlace, NodeElement } from "../model/types.ts";
import { along } from "../route/connect.ts";
import { LIMITS } from "../route/work.ts";
import { courseOf, headSize } from "./edge.ts";
import { LABEL_WIDTH, labelText, wordsOf } from "./page.ts";
import { outline } from "./shape.ts";

/**
 * Finds places for the labels that would cover words, shapes, other labels or the heads of their own line where they are
 * wished. All others stay. A label
 * first wraps to the room it has at its place. When that is too narrow to be read, it goes to the nearest free place along its
 * line, on it or beside it. Every place is one that `labelAt` and `labelOff` could say, so it can be dragged and exported.
 */

/** Narrowest text that a label is wrapped to, in heights of its letters: no column of one or two Chinese characters. */
const LEAST_EM = 3;
/** Empty space inside of the box of a label that may lie over something, as in the check of a page. */
const SLACK = 2;
const GAP = 2;
/** What has to be seen of a line beyond its head, on both sides of a label that lies on it. */
const STUB = 4;
/** Places beside a line go at most so far from the nearest one. */
const FAR = 160;
/** How much farther a place may be that lies on the line and not beside it, or that is off one more line. */
const WORTH = 40;
const STEP = 6;
/** Times that a place beside a line is moved on, away from what it covers. */
const PUSHES = 10;

const grow = (box: Box, by: number): Box => ({ x: box.x - by, y: box.y - by, w: box.w + 2 * by, h: box.h + 2 * by });
const around = ({ x, y }: Point, w: number, h: number): Box => ({ x: x - w / 2, y: y - h / 2, w, h });
const common = (a: Box, b: Box): number =>
	Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

/** The words of a node on the page, also of a turned one. */
function wordsOnPage(el: NodeElement, theme: DiagramTheme): Box | null {
	const words = wordsOf(el, theme);
	if (!words || el.rot === 0) return words;
	const centre = fromLocal({ x: words.x - el.x + words.w / 2, y: words.y - el.y + words.h / 2 }, el);
	return bounds({ ...around(centre, words.w, words.h), rot: el.rot });
}

/** Boxes that are added one by one, in squares of the page. */
class Squares {
	readonly #boxes: Box[] = [];
	readonly #squares = new Map<string, number[]>();
	readonly #work: Work;
	constructor(work: Work) {
		this.#work = work;
	}
	#keys({ x, y, w, h }: Box): string[] {
		const keys: string[] = [];
		for (let i = Math.floor(x / LABEL_WIDTH); i <= Math.floor((x + w) / LABEL_WIDTH); i += 1)
			for (let j = Math.floor(y / LABEL_WIDTH); j <= Math.floor((y + h) / LABEL_WIDTH); j += 1) keys.push(`${i},${j}`);
		return keys;
	}
	add(box: Box): void {
		const at = this.#boxes.push(box) - 1;
		for (const key of this.#keys(box)) {
			const square = this.#squares.get(key);
			if (square) square.push(at);
			else this.#squares.set(key, [at]);
		}
	}
	find(box: Box): Box[] {
		const found = new Set<number>();
		for (const key of this.#keys(box)) {
			const square = this.#squares.get(key) ?? [];
			this.#work.compared += 1 + square.length;
			for (const i of square) if (overlaps(this.#boxes[i]!, box)) found.add(i);
		}
		return [...found].sort((a, b) => a - b).map((i) => this.#boxes[i]!);
	}
}

/** What a label covers. */
interface Covered {
	words: Box[];
	shapes: Box[];
	/** And heads of the own line. */
	labels: Box[];
}
const isFree = ({ words, shapes, labels }: Covered): boolean => words.length + shapes.length + labels.length === 0;

/** What a label must keep off: names of shapes and containers, the shapes themselves, and labels that have their place. */
class Ground {
	readonly labels: Squares;
	readonly #nodes: { el: NodeElement; box: Box; words: Box | null; seen: boolean }[];
	readonly #tree: BoxTree;
	readonly #work: Work;

	constructor(elements: readonly DiagramElement[], theme: DiagramTheme, work: Work) {
		this.#work = work;
		this.labels = new Squares(work);
		this.#nodes = elements.flatMap((el) => {
			if (el.type !== "node") return [];
			// The ground of a container is free, and so is what a mere text does not fill.
			const seen = !el.container && (el.fill !== null || el.stroke !== null || el.shape === "image" || el.shape === "icon");
			const words = wordsOnPage(el, theme);
			return seen || words ? [{ el, box: bounds(el), words, seen }] : [];
		});
		this.#tree = new BoxTree(
			this.#nodes.map(({ box, words, seen }) => (seen && words ? unionBounds([box, words]) : (words ?? box))),
			work,
		);
	}
	/** Whether a box lies on the shape itself, and not only on an empty corner of the box around it. */
	#touches(el: NodeElement, box: Box): boolean {
		if (el.rot === 0 && ["rect", "roundRect", "image", "icon", "bracket"].includes(el.shape)) return true;
		const edge = outline(el.shape, el.w, el.h).edge.map((p) => fromLocal(p, el));
		this.#work.compared += edge.length;
		if (passes([...edge, edge[0]!], box)) return true;
		const [x, y] = [box.x + box.w / 2, box.y + box.h / 2];
		let inside = false;
		for (const [i, p] of edge.entries()) {
			const q = edge[(i + 1) % edge.length]!;
			if (p.y > y !== q.y > y && x < p.x + ((y - p.y) / (q.y - p.y)) * (q.x - p.x)) inside = !inside;
		}
		return inside;
	}
	/** `heads` are those of the line of the label. */
	under(label: Box, heads: readonly Box[]): Covered {
		const box = grow(label, -SLACK);
		const out: Covered = { words: [], shapes: [], labels: [...this.labels.find(box), ...heads.filter((head) => overlaps(box, head))] };
		for (const i of this.#tree.find(box)) {
			const node = this.#nodes[i]!;
			if (node.words && overlaps(box, node.words)) out.words.push(node.words);
			if (node.seen && overlaps(box, node.box) && this.#touches(node.el, box)) out.shapes.push(node.box);
		}
		return out;
	}
}

/** Lines and the frames of containers. A label may lie on them, but better does not. */
class Lines {
	readonly #owner: string[] = [];
	readonly #ends: [Point, Point][] = [];
	readonly #tree: BoxTree;

	constructor(elements: readonly DiagramElement[], work: Work) {
		const add = (id: string, points: readonly Point[]): void => {
			for (const [i, q] of points.slice(1).entries()) {
				this.#owner.push(id);
				this.#ends.push([points[i]!, q]);
			}
		};
		for (const el of elements)
			if (el.type === "edge") add(el.id, courseOf(el));
			else if (el.type === "node" && el.container && (el.fill !== null || el.stroke !== null)) {
				const corners = [
					{ x: 0, y: 0 },
					{ x: el.w, y: 0 },
					{ x: el.w, y: el.h },
					{ x: 0, y: el.h },
					{ x: 0, y: 0 },
				];
				add(
					el.id,
					corners.map((p) => fromLocal(p, el)),
				);
			}
		this.#tree = new BoxTree(
			this.#ends.map(([p, q]) => ({ x: p.x, y: p.y, w: q.x - p.x, h: q.y - p.y })),
			work,
		);
	}
	/** The stretches below a label, and of how many lines they are. `own` does not count. */
	under(label: Box, own: string | null): { count: number; boxes: Box[] } {
		const box = grow(label, -SLACK);
		const found = this.#tree.find(box).filter((i) => this.#owner[i] !== own && passes(this.#ends[i]!, box));
		return {
			count: new Set(found.map((i) => this.#owner[i])).size,
			boxes: found.map((i) => unionBounds(this.#ends[i]!.map((p) => ({ ...p, w: 0, h: 0 })))),
		};
	}
}

/** What the heads of a line cover. */
function headsOf(el: EdgeElement): Box[] {
	const box = (tip: Point, tail: Point, size: number): Box[] => {
		const length = Math.hypot(tail.x - tip.x, tail.y - tip.y);
		if (size === 0 || length === 0) return [];
		const [x, y] = [((tail.x - tip.x) * size) / length, ((tail.y - tip.y) * size) / length];
		const corners = [-0.5, 0.5].map((side) => ({ x: tip.x + x - y * side, y: tip.y + y + x * side, w: 0, h: 0 }));
		return [unionBounds([{ ...tip, w: 0, h: 0 }, ...corners])];
	};
	const { points, strokeWidth } = el;
	return [
		...box(points[0]!, points[1]!, headSize(el.startHead, strokeWidth)),
		...box(points.at(-1)!, points.at(-2)!, headSize(el.endHead, strokeWidth)),
	];
}

/** The parts of a line at its ends that a label leaves free, so that one sees its heads and where it comes from. */
function endsOf(el: EdgeElement): Box[] {
	const free = (p: Point, head: number): Box => around(p, 2 * (head + STUB), 2 * (head + STUB));
	return [free(el.points[0]!, headSize(el.startHead, el.strokeWidth)), free(el.points.at(-1)!, headSize(el.endHead, el.strokeWidth))];
}

/** The width that a label can have at its place between what it covers there, or null when it cannot be read then. */
function squeeze(el: EdgeElement, theme: DiagramTheme, ground: Ground, spot: Point): number | null {
	const largest = Math.max(el.style.size, ...el.text.flatMap((para) => para.runs.map((run) => run.attrs.size ?? 0)));
	const least = LEAST_EM * largest * PT + 2 * el.style.inset;
	const [ends, heads] = [endsOf(el), headsOf(el)];
	let { w, h } = labelText(el, theme);
	for (let tries = 0; tries < 8; tries += 1) {
		const box = around(spot, w, h);
		const { words, shapes, labels } = ground.under(box, heads);
		const hits = [...words, ...shapes, ...labels, ...ends.filter((end) => overlaps(end, box))];
		if (hits.length === 0) return w;
		const room = Math.min(...hits.map((hit) => Math.max(hit.x - spot.x, spot.x - hit.x - hit.w))) - GAP;
		if (2 * room < least) return null;
		const next = labelText(el, theme, Math.min(w, 2 * room));
		// No word is broken, and no label is a tall column.
		if (next.layout.overflowX > 0 || next.h > next.w) return null;
		({ w, h } = next);
	}
	return null;
}

/** The way that a box has to go in a direction to be clear of another one. */
function way(box: Box, off: Box, to: Point): number {
	const across = (low: number, size: number, from: number, length: number, by: number): number =>
		by > 1e-6 ? (from + length + GAP - low) / by : by < -1e-6 ? (low + size - from + GAP) / -by : Infinity;
	return Math.min(across(box.x, box.w, off.x, off.w, to.x), across(box.y, box.h, off.y, off.h, to.y));
}

/** The nearest free place for a label that keeps its natural size, or the one where it covers least. */
function nearest(el: EdgeElement, theme: DiagramTheme, ground: Ground, lines: Lines, work: Work): LabelPlace | null {
	const { w, h } = labelText(el, theme);
	const course = courseOf(el);
	const length = course.slice(1).reduce((sum, q, i) => sum + Math.hypot(q.x - course[i]!.x, q.y - course[i]!.y), 0);
	const [ends, heads] = [endsOf(el), headsOf(el)];
	const thick = Math.max(el.strokeWidth, headSize(el.startHead, el.strokeWidth), headSize(el.endHead, el.strokeWidth)) / 2;
	/** Areas of words, shapes and labels that are covered, and how far away the place is. The first that differs decides. */
	let best: { place: LabelPlace | null; rank: number[] } = { place: null, rank: [Infinity] };
	const look = (at: number, off: number, cost: number, beside: boolean): { covered: Covered; box: Box; crossed: Box[] } => {
		const box = around(along(course, at, off), w, h);
		const covered = ground.under(box, heads);
		// What lies on something is not compared by lines.
		const crossed = isFree(covered) ? lines.under(box, beside ? null : el.id) : { count: 0, boxes: [] };
		const inner = grow(box, -SLACK);
		const area = (boxes: readonly Box[]): number => boxes.reduce((sum, other) => sum + common(inner, other), 0);
		const rank = [area(covered.words), area(covered.shapes), area(covered.labels), cost + WORTH * crossed.count];
		const i = rank.findIndex((value, k) => value !== best.rank[k]);
		if (i !== -1 && rank[i]! < best.rank[i]!) best = { place: { at, off, w: LABEL_WIDTH }, rank };
		return { covered, box, crossed: crossed.boxes };
	};
	const wished = Math.max(0, Math.min(1, el.labelAt));
	/** Whether a place that is at least so far away can still be the nearest free one. */
	const late = (cost: number): boolean => {
		const [words, shapes, labels, least] = best.rank;
		return words! + shapes! + labels! === 0 && least! <= cost;
	};
	// Without a better place it stays where it is.
	look(wished, el.labelOff, 0, false);
	best.place = null;

	const step = Math.max(STEP, length / 64);
	for (let k = 0; k * step <= length; k += 1) {
		const shift = k * step;
		if (late(shift)) break;
		for (const sign of k === 0 ? [1] : [1, -1]) {
			const at = wished + (sign * shift) / Math.max(length, 1e-9);
			if (at < 0 || at > 1) continue;
			if (work.compared > LIMITS.labels) return best.place;
			const on = around(along(course, at, el.labelOff), w, h);
			if (k > 0 && !ends.some((end) => overlaps(end, on))) look(at, el.labelOff, shift, false);
			// Beside the line, first above it or to the right.
			const [here, there] = [along(course, at), along(course, at, 1)];
			const normal = { x: there.x - here.x, y: there.y - here.y };
			const up = Math.abs(normal.y) > 1e-6 ? normal.y < 0 : normal.x > 0;
			const clear = thick + GAP + (w * Math.abs(normal.x) + h * Math.abs(normal.y)) / 2;
			for (const side of up ? [1, -1] : [-1, 1]) {
				const to = { x: normal.x * side, y: normal.y * side };
				const wish = el.labelOff * side;
				for (const start of wish > clear ? [wish, clear] : [clear])
					for (let away = start, pushes = 0; pushes < PUSHES && away <= start + FAR; pushes += 1) {
						const cost = shift + Math.abs(away - wish) + WORTH;
						if (away >= wish && late(cost)) break;
						const { covered, box, crossed } = look(at, away * side, cost, true);
						// Off the words first, so that there is such a place also where all are taken by shapes.
						const off = covered.words.length > 0 ? covered.words : isFree(covered) ? crossed : [...covered.shapes, ...covered.labels];
						if (off.length === 0) break;
						away += Math.max(0.5, ...off.map((other) => way(box, other, to)));
					}
			}
		}
	}
	return best.place;
}

/**
 * Writes `label` of every line whose label cannot stay as it is wished, and takes it from all others. The work is counted up
 * and has a limit, so that every client finds the same places.
 */
export function placeLabels(elements: readonly DiagramElement[], theme: DiagramTheme, work: Work = { compared: 0 }): void {
	const labelled: { el: EdgeElement; spot: Point; box: Box }[] = [];
	for (const el of elements) {
		if (el.type !== "edge") continue;
		delete el.label;
		if (el.points.length < 2 || isEmptyRich(el.text)) continue;
		const { w, h } = labelText(el, theme);
		const spot = along(courseOf(el), el.labelAt, el.labelOff);
		// A place that is no number is the matter of `validateDiagram`. One far beyond any page has no squares.
		if (Math.abs(spot.x) < 1e9 && Math.abs(spot.y) < 1e9) labelled.push({ el, spot, box: around(spot, w, h) });
	}
	if (labelled.length === 0) return;
	const ground = new Ground(elements, theme, work);
	// Of two labels on each other the one further back stays, unless it has to leave anyway.
	const leaving = labelled.filter(({ el, box }) => {
		if (!isFree(ground.under(box, headsOf(el)))) return true;
		ground.labels.add(box);
		return false;
	});
	if (leaving.length === 0) return;
	const lines = new Lines(elements, work);
	for (const { el, spot, box } of leaving) {
		let taken = box;
		if (work.compared <= LIMITS.labels) {
			const width = squeeze(el, theme, ground, spot);
			const place = width === null ? nearest(el, theme, ground, lines, work) : { at: el.labelAt, off: el.labelOff, w: width };
			if (place) {
				el.label = place;
				const { w, h } = labelText(el, theme, place.w);
				taken = around(along(courseOf(el), place.at, place.off), w, h);
			}
		}
		ground.labels.add(taken);
	}
}
