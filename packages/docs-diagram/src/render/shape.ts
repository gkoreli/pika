import { n, type Point } from "@pika/docs-canvas";
import type { ShapeKind } from "../model/types.ts";

/** Outline of a shape in a box at 0,0, lines drawn on top of it, and the space its text may not use on each side. */
export interface Outline {
	path: string;
	detail?: string;
	insets: [left: number, top: number, right: number, bottom: number];
	/** The outline as a polygon, for finding where a line meets it. */
	edge: Point[];
}

const poly = (points: readonly Point[]): string => `M${points.map((p) => `${n(p.x)} ${n(p.y)}`).join("L")}Z`;
const at = (...pairs: [number, number][]): Point[] => pairs.map(([x, y]) => ({ x, y }));

function arc(cx: number, cy: number, rx: number, ry: number, from: number, to: number, steps = 24): Point[] {
	return Array.from({ length: steps + 1 }, (_, i) => {
		const a = ((from + ((to - from) * i) / steps) * Math.PI) / 180;
		return { x: cx + rx * Math.cos(a), y: cy + ry * Math.sin(a) };
	});
}

/** Height of the name below an actor. */
export const NAME = 24;

/** Puffs of the cloud: centre and radii as fractions of the box. */
const PUFFS = [
	[0.25, 0.62, 0.25, 0.3],
	[0.33, 0.36, 0.2, 0.28],
	[0.56, 0.3, 0.22, 0.3],
	[0.77, 0.48, 0.23, 0.3],
	[0.68, 0.7, 0.24, 0.3],
	[0.44, 0.74, 0.22, 0.26],
] as const;

function cloudEdge(w: number, h: number): Point[] {
	return Array.from({ length: 72 }, (_, i) => {
		const a = (i * 5 * Math.PI) / 180;
		const [dx, dy] = [Math.cos(a), Math.sin(a)];
		// The farthest point of any puff on the ray from the middle.
		let far = 0;
		for (const [cx, cy, rx, ry] of PUFFS) {
			const [ox, oy] = [(0.5 - cx) / rx, (0.5 - cy) / ry];
			const [ux, uy] = [dx / rx, dy / ry];
			const [p, q, r] = [ux * ux + uy * uy, ox * ux + oy * uy, ox * ox + oy * oy - 1];
			const root = q * q - p * r;
			if (root >= 0) far = Math.max(far, (-q + Math.sqrt(root)) / p);
		}
		return { x: (0.5 + dx * far) * w, y: (0.5 + dy * far) * h };
	});
}

export function outline(shape: ShapeKind, w: number, h: number): Outline {
	const s = Math.min(w, h);
	const box = at([0, 0], [w, 0], [w, h], [0, h]);
	const made = (edge: Point[], insets: Outline["insets"], detail?: string): Outline => ({
		path: poly(edge),
		edge,
		insets,
		...(detail ? { detail } : {}),
	});
	switch (shape) {
		case "rect":
		case "text":
		case "image":
		case "icon":
			return made(box, [0, 0, 0, 0]);
		case "roundRect": {
			const r = Math.min(10, s / 4);
			const edge = [
				...arc(r, r, r, r, 180, 270, 6),
				...arc(w - r, r, r, r, 270, 360, 6),
				...arc(w - r, h - r, r, r, 0, 90, 6),
				...arc(r, h - r, r, r, 90, 180, 6),
			];
			const k = n(r);
			const path = `M${k} 0H${n(w - r)}A${k} ${k} 0 0 1 ${n(w)} ${k}V${n(h - r)}A${k} ${k} 0 0 1 ${n(w - r)} ${n(h)}H${k}A${k} ${k} 0 0 1 0 ${n(h - r)}V${k}A${k} ${k} 0 0 1 ${k} 0Z`;
			return { path, edge, insets: [r * 0.3, r * 0.3, r * 0.3, r * 0.3] };
		}
		case "ellipse": {
			const path = `M0 ${n(h / 2)}A${n(w / 2)} ${n(h / 2)} 0 1 1 ${n(w)} ${n(h / 2)}A${n(w / 2)} ${n(h / 2)} 0 1 1 0 ${n(h / 2)}Z`;
			return { path, edge: arc(w / 2, h / 2, w / 2, h / 2, 0, 355, 71), insets: [w * 0.1464, h * 0.1464, w * 0.1464, h * 0.1464] };
		}
		case "diamond":
			return made(at([w / 2, 0], [w, h / 2], [w / 2, h], [0, h / 2]), [w / 4, h / 4, w / 4, h / 4]);
		case "parallelogram": {
			const d = Math.min(w / 4, h / 3);
			return made(at([d, 0], [w, 0], [w - d, h], [0, h]), [d, 0, d, 0]);
		}
		case "hexagon": {
			const d = Math.min(w / 4, h / 3);
			return made(at([d, 0], [w - d, 0], [w, h / 2], [w - d, h], [d, h], [0, h / 2]), [d / 2, 0, d / 2, 0]);
		}
		case "cylinder": {
			const r = Math.min(h / 4, w / 6, 16);
			const edge = [...arc(w / 2, r, w / 2, r, 180, 360), ...arc(w / 2, h - r, w / 2, r, 0, 180)];
			const [k, half] = [n(r), n(w / 2)];
			const path = `M0 ${k}A${half} ${k} 0 0 1 ${n(w)} ${k}V${n(h - r)}A${half} ${k} 0 0 1 0 ${n(h - r)}Z`;
			return { path, edge, insets: [0, 2 * r, 0, r * 0.6], detail: `M0 ${k}A${half} ${k} 0 0 0 ${n(w)} ${k}` };
		}
		case "cloud":
			return made(cloudEdge(w, h), [w * 0.15, h * 0.2, w * 0.15, h * 0.2]);
		case "document": {
			const d = Math.min(h / 5, 18);
			const wave = Array.from({ length: 25 }, (_, i) => ({ x: w * (1 - i / 24), y: h - d + d * Math.sin((i / 24) * 2 * Math.PI) }));
			return made([...at([0, 0], [w, 0]), ...wave], [0, 0, 0, 2 * d]);
		}
		case "note": {
			const d = Math.min(s / 3, 16);
			const fold = `M${n(w - d)} 0V${n(d)}H${n(w)}`;
			return made(at([0, 0], [w - d, 0], [w, d], [w, h], [0, h]), [0, 0, d / 2, 0], fold);
		}
		case "actor": {
			// The name stands below the figure and is part of the shape, so that lines keep off it.
			const tall = Math.max(10, h - NAME);
			const wide = Math.min(w, tall * 0.62);
			const head = Math.min(wide / 4, tall / 6);
			const [c, neck, hip] = [w / 2, 2 * head, tall * 0.64];
			const [l, r] = [c - wide / 2, c + wide / 2];
			const body = `M${n(c)} ${n(neck)}V${n(hip)}M${n(l)} ${n(tall * 0.42)}H${n(r)}M${n(l)} ${n(tall)}L${n(c)} ${n(hip)}L${n(r)} ${n(tall)}`;
			const path = `M${n(c - head)} ${n(head)}A${n(head)} ${n(head)} 0 1 1 ${n(c + head)} ${n(head)}A${n(head)} ${n(head)} 0 1 1 ${n(c - head)} ${n(head)}Z`;
			// Lines from the side end at the figure, those from below at the name.
			return {
				path,
				edge: at([l, 0], [r, 0], [r, tall], [w, tall], [w, h], [0, h], [0, tall], [l, tall]),
				insets: [0, tall, 0, 0],
				detail: body,
			};
		}
		case "bracket": {
			const d = Math.min(10, w / 2);
			return { path: "", edge: box, insets: [d, 0, 0, 0], detail: `M${n(d)} 0H0V${n(h)}H${n(d)}` };
		}
	}
}

/** The last place where the line from `inside` to `outside` meets the outline, or null when it does not. */
export function meet(edge: readonly Point[], inside: Point, outside: Point): Point | null {
	let far = -1;
	const [dx, dy] = [outside.x - inside.x, outside.y - inside.y];
	edge.forEach((a, i) => {
		const b = edge[(i + 1) % edge.length]!;
		const [ex, ey] = [b.x - a.x, b.y - a.y];
		const base = dx * ey - dy * ex;
		if (Math.abs(base) < 1e-9) return;
		const t = ((a.x - inside.x) * ey - (a.y - inside.y) * ex) / base;
		const u = ((a.x - inside.x) * dy - (a.y - inside.y) * dx) / base;
		if (u >= -1e-6 && u <= 1 + 1e-6 && t >= -1e-6 && t <= 1 + 1e-6) far = Math.max(far, t);
	});
	return far < 0 ? null : { x: inside.x + dx * far, y: inside.y + dy * far };
}
