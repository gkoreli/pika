export interface Box {
	x: number;
	y: number;
	w: number;
	h: number;
}
export interface Point {
	x: number;
	y: number;
}

export function rotate(point: Point, centre: Point, degrees: number): Point {
	if (degrees === 0) return point;
	const a = (degrees * Math.PI) / 180;
	const dx = point.x - centre.x;
	const dy = point.y - centre.y;
	return { x: centre.x + dx * Math.cos(a) - dy * Math.sin(a), y: centre.y + dx * Math.sin(a) + dy * Math.cos(a) };
}
export const centreOf = (box: Box): Point => ({ x: box.x + box.w / 2, y: box.y + box.h / 2 });

/** A point in the element's own coordinates, with 0,0 at its top left corner before rotation. */
export function toLocal(point: Point, el: Box & { rot: number }): Point {
	const flat = rotate(point, centreOf(el), -el.rot);
	return { x: flat.x - el.x, y: flat.y - el.y };
}
export const fromLocal = (point: Point, el: Box & { rot: number }): Point =>
	rotate({ x: point.x + el.x, y: point.y + el.y }, centreOf(el), el.rot);

export const HANDLES = ["nw", "n", "ne", "e", "se", "s", "sw", "w"] as const;
export type Handle = (typeof HANDLES)[number];
export const handlePoint = (handle: Handle, box: Box): Point => ({
	x: box.x + (handle.includes("w") ? 0 : handle.includes("e") ? box.w : box.w / 2),
	y: box.y + (handle.includes("n") ? 0 : handle.includes("s") ? box.h : box.h / 2),
});

const SMALLEST = 8;

/** Resizes by dragging a handle. The opposite handle stays where it is on the slide, also for a turned element. */
export function resizeBox(box: Box & { rot: number }, handle: Handle, delta: Point, options: { ratio: boolean; centred: boolean }): Box {
	const flat = rotate(delta, { x: 0, y: 0 }, -box.rot);
	const k = options.centred ? 2 : 1;
	const sx = handle.includes("w") ? -1 : handle.includes("e") ? 1 : 0;
	const sy = handle.includes("n") ? -1 : handle.includes("s") ? 1 : 0;
	let w = Math.max(SMALLEST, box.w + sx * flat.x * k);
	let h = Math.max(SMALLEST, box.h + sy * flat.y * k);
	if (options.ratio && box.w > 0 && box.h > 0) {
		const scale = sx === 0 ? h / box.h : sy === 0 ? w / box.w : Math.max(w / box.w, h / box.h);
		w = box.w * scale;
		h = box.h * scale;
	}
	const centre = centreOf(box);
	if (options.centred) return { x: centre.x - w / 2, y: centre.y - h / 2, w, h };
	const shift = rotate({ x: (sx * (w - box.w)) / 2, y: (sy * (h - box.h)) / 2 }, { x: 0, y: 0 }, box.rot);
	return { x: centre.x + shift.x - w / 2, y: centre.y + shift.y - h / 2, w, h };
}

function distanceToSegment(point: Point, a: Point, b: Point): number {
	const length = (b.x - a.x) ** 2 + (b.y - a.y) ** 2;
	const t = length === 0 ? 0 : Math.max(0, Math.min(1, ((point.x - a.x) * (b.x - a.x) + (point.y - a.y) * (b.y - a.y)) / length));
	return Math.hypot(point.x - a.x - t * (b.x - a.x), point.y - a.y - t * (b.y - a.y));
}

export function hits(
	el: Box & { rot: number },
	point: Point,
	corners: readonly (readonly [number, number])[] | null,
	reach: number,
): boolean {
	if (corners) {
		return corners.slice(1).some(([x, y], i) => distanceToSegment(point, { x: corners[i]![0], y: corners[i]![1] }, { x, y }) <= reach);
	}
	const local = toLocal(point, el);
	return local.x >= -1 && local.y >= -1 && local.x <= el.w + 1 && local.y <= el.h + 1;
}

export const overlaps = (a: Box, b: Box): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** Box around a turned element. */
export function bounds({ x, y, w, h, rot }: Box & { rot: number }): Box {
	if (rot % 180 === 0) return { x, y, w, h };
	const a = (rot * Math.PI) / 180;
	const width = Math.abs(w * Math.cos(a)) + Math.abs(h * Math.sin(a));
	const height = Math.abs(w * Math.sin(a)) + Math.abs(h * Math.cos(a));
	return { x: x + (w - width) / 2, y: y + (h - height) / 2, w: width, h: height };
}

export function unionBounds(boxes: readonly Box[]): Box {
	if (boxes.length === 0) return { x: 0, y: 0, w: 0, h: 0 };
	const x = Math.min(...boxes.map((box) => box.x));
	const y = Math.min(...boxes.map((box) => box.y));
	return {
		x,
		y,
		w: Math.max(...boxes.map((box) => box.x + box.w)) - x,
		h: Math.max(...boxes.map((box) => box.y + box.h)) - y,
	};
}
