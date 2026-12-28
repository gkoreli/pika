import { type Box, n, type Point, type SvgNode, svg } from "@pika/docs-canvas";
import type { EdgeElement, Head } from "../model/types.ts";

const CORNER = 6;
const dist = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y);
const towards = (a: Point, b: Point, by: number): Point => {
	const length = dist(a, b) || 1;
	return { x: a.x + ((b.x - a.x) * by) / length, y: a.y + ((b.y - a.y) * by) / length };
};
const xy = (p: Point): string => `${n(p.x)} ${n(p.y)}`;

/** Length of a head along the line, which the line itself leaves free where the head is not filled over it. */
export function headSize(head: Head, width: number): number {
	const size = 5 + width * 2.5;
	return head === "none" ? 0 : head === "dot" ? size * 0.8 : head === "diamond" || head === "diamondOpen" ? size * 1.7 : size;
}

/** Path through the points: with right angles rounded a little, or as one curve that leaves and enters straight. */
export function linePath(points: readonly Point[], curve: boolean, corner = CORNER): string {
	const [first, ...rest] = points;
	if (!first || rest.length === 0) return "";
	let d = `M${xy(first)}`;
	if (rest.length === 1) return `${d}L${xy(rest[0]!)}`;
	if (curve) {
		// Quadratic pieces that touch the middle of each inner stretch and use the corners as control points.
		for (let i = 1; i + 1 < points.length; i += 1) {
			const [p, q] = [points[i]!, points[i + 1]!];
			const end = i + 2 === points.length ? q : { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 };
			d += `Q${xy(p)} ${xy(end)}`;
		}
		return d;
	}
	for (let i = 1; i + 1 < points.length; i += 1) {
		const [a, p, b] = [points[i - 1]!, points[i]!, points[i + 1]!];
		const r = Math.min(corner, dist(a, p) / 2, dist(p, b) / 2);
		d += `L${xy(towards(p, a, r))}Q${xy(p)} ${xy(towards(p, b, r))}`;
	}
	return `${d}L${xy(points.at(-1)!)}`;
}

/** The line as people see it, in short straight pieces: a curve leaves its corners aside. */
export function courseOf({ points, route }: Pick<EdgeElement, "points" | "route">): Point[] {
	if (route !== "curve" || points.length < 3) return [...points];
	const out = [points[0]!];
	for (let i = 1; i + 1 < points.length; i += 1) {
		const [from, p, q] = [out.at(-1)!, points[i]!, points[i + 1]!];
		const end = i + 2 === points.length ? q : { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 };
		for (let step = 1; step <= 12; step += 1) {
			const t = step / 12;
			const [a, b, c] = [(1 - t) ** 2, 2 * t * (1 - t), t * t];
			out.push({ x: a * from.x + b * p.x + c * end.x, y: a * from.y + b * p.y + c * end.y });
		}
	}
	return out;
}

/** Shortens the end of a line, so that it does not stick out of its head. */
function cutEnd(points: readonly Point[], by: number): Point[] {
	const [tail, tip] = [points.at(-2)!, points.at(-1)!];
	return [...points.slice(0, -1), towards(tip, tail, Math.min(by, dist(tail, tip) * 0.9))];
}

function headNode(head: Head, tail: Point, tip: Point, width: number, stroke: string, bg: string): SvgNode | null {
	const size = headSize(head, width);
	if (size === 0) return null;
	const a = Math.atan2(tip.y - tail.y, tip.x - tail.x);
	/** `back` along the line from the tip, `side` across it. */
	const at = (back: number, side: number): string =>
		xy({ x: tip.x - Math.cos(a) * back - Math.sin(a) * side, y: tip.y - Math.sin(a) * back + Math.cos(a) * side });
	const line = { stroke, "stroke-width": width, "stroke-linejoin": "round" };
	switch (head) {
		case "arrow":
			return svg("path", { d: `M${at(0, 0)}L${at(size, size * 0.42)}L${at(size, -size * 0.42)}Z`, fill: stroke });
		case "open":
			return svg("path", {
				d: `M${at(size, size * 0.5)}L${at(0, 0)}L${at(size, -size * 0.5)}`,
				fill: "none",
				...line,
				"stroke-linecap": "round",
			});
		case "triangle":
			return svg("path", { d: `M${at(0, 0)}L${at(size, size * 0.5)}L${at(size, -size * 0.5)}Z`, fill: bg, ...line });
		case "diamond":
		case "diamondOpen":
			return svg("path", {
				d: `M${at(0, 0)}L${at(size / 2, size * 0.32)}L${at(size, 0)}L${at(size / 2, -size * 0.32)}Z`,
				fill: head === "diamond" ? stroke : bg,
				...line,
			});
		case "dot":
			return svg("circle", {
				cx: n(tip.x - (Math.cos(a) * size) / 2),
				cy: n(tip.y - (Math.sin(a) * size) / 2),
				r: n(size / 2),
				fill: stroke,
			});
		case "none":
			return null;
	}
}

/** Part of a head that the line would show through. */
const covered = (head: Head, width: number): number =>
	head === "none" || head === "open" ? 0 : head === "arrow" ? headSize(head, width) * 0.8 : headSize(head, width);

/** A curve as many short lines. */
function flatten(points: readonly Point[]): Point[] {
	if (points.length < 3) return [...points];
	const out = [points[0]!];
	for (let i = 1; i + 1 < points.length; i += 1) {
		const [a, p, q] = [out.at(-1)!, points[i]!, points[i + 1]!];
		const end = i + 2 === points.length ? q : { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 };
		for (let k = 1; k <= 16; k += 1) {
			const t = k / 16;
			const [u, v, w] = [(1 - t) * (1 - t), 2 * t * (1 - t), t * t];
			out.push({ x: u * a.x + v * p.x + w * end.x, y: u * a.y + v * p.y + w * end.y });
		}
	}
	return out;
}

/** The parts of a line outside of a box. */
function outside(points: readonly Point[], box: Box): Point[][] {
	const out: Point[][] = [];
	let open: Point[] = [];
	const close = () => {
		if (open.length > 1) out.push(open);
		open = [];
	};
	for (let i = 0; i + 1 < points.length; i += 1) {
		const [a, b] = [points[i]!, points[i + 1]!];
		const [dx, dy] = [b.x - a.x, b.y - a.y];
		// Part of the stretch inside of the box, as fractions of its length.
		let [enter, leave] = [0, 1];
		for (const [from, by, low, high] of [
			[a.x, dx, box.x, box.x + box.w],
			[a.y, dy, box.y, box.y + box.h],
		] as const) {
			if (by === 0) {
				if (from <= low || from >= high) enter = 2;
				continue;
			}
			const [s, t] = [(low - from) / by, (high - from) / by];
			enter = Math.max(enter, Math.min(s, t));
			leave = Math.min(leave, Math.max(s, t));
		}
		if (open.length === 0) open.push(a);
		if (enter >= leave) {
			open.push(b);
			continue;
		}
		if (enter > 0) open.push({ x: a.x + dx * enter, y: a.y + dy * enter });
		else open.pop();
		close();
		if (leave < 1) open = [{ x: a.x + dx * leave, y: a.y + dy * leave }, b];
	}
	close();
	return out;
}

/** The visible stroke, shared by the drawing, selection and review.
 * Leave room for the arrowheads and each crossing of the label. */
export function edgePath(el: EdgeElement, gap: Box | null): string {
	if (el.points.length < 2) return "";
	const width = el.strokeWidth;
	let points = el.points;
	if (covered(el.endHead, width) > 0) points = cutEnd(points, covered(el.endHead, width));
	if (covered(el.startHead, width) > 0) points = cutEnd([...points].reverse(), covered(el.startHead, width)).reverse();
	const curve = el.route === "curve";
	const parts = gap ? outside(curve ? flatten(points) : points, gap) : [points];
	return parts.map((part) => linePath(part, curve && !gap, curve ? 0 : CORNER)).join("");
}

export function edgeNodes(el: EdgeElement, stroke: string, bg: string, dash: string | undefined, gap: Box | null): SvgNode[] {
	if (el.points.length < 2) return [];
	const { strokeWidth: width } = el;
	const points = el.points;
	const heads = [
		headNode(el.endHead, points.at(-2)!, points.at(-1)!, width, stroke, bg),
		headNode(el.startHead, points[1]!, points[0]!, width, stroke, bg),
	];
	const d = edgePath(el, gap);
	return [
		svg("path", { d, fill: "none", stroke, "stroke-width": width, "stroke-dasharray": dash, "stroke-linejoin": "round" }),
		...heads.filter((head) => head !== null),
	];
}
