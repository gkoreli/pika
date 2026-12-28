import { bounds, type Box, centreOf, type Handle, type Point, resizeBox, rotate, unionBounds } from "../geometry.ts";
import { type Guide, snapEdges, snapMove } from "./snap.ts";

/** A box on the canvas with its rotation in degrees. */
export type Placed = Box & { rot: number };

/** What a gesture does so far. Boxes go through `box`, and the free ends and bends of lines through `point`. */
export interface Transform {
	box(el: Placed): Placed;
	point(p: Point): Point;
	guides: Guide[];
}

export interface Snap {
	/** Boxes to align with: everything that does not move. */
	others: readonly Box[];
	/** The page, whose edges and centre attract too. Null on a canvas without edges. */
	page: { w: number; h: number } | null;
	/** Distance of attraction in units. 0 turns snapping off. */
	reach: number;
}

export interface Keys {
	shift: boolean;
	alt: boolean;
}

export function moveBy(dx: number, dy: number, guides: Guide[] = []): Transform {
	return {
		box: (el) => ({ x: el.x + dx, y: el.y + dy, w: el.w, h: el.h, rot: el.rot }),
		point: (p) => ({ x: p.x + dx, y: p.y + dy }),
		guides,
	};
}

/** Moves by the way of the pointer. Shift keeps to one axis. */
export function moveGesture(items: readonly Placed[], way: Point, snap: Snap, keys: Pick<Keys, "shift">): Transform {
	const flat = Math.abs(way.x) > Math.abs(way.y);
	const dx = keys.shift && !flat ? 0 : way.x;
	const dy = keys.shift && flat ? 0 : way.y;
	const box = unionBounds(items.map(bounds));
	const found = snapMove({ ...box, x: box.x + dx, y: box.y + dy }, snap.others, snap.page, snap.reach);
	const x = keys.shift && dx === 0 ? 0 : dx + found.dx;
	const y = keys.shift && dx !== 0 ? 0 : dy + found.dy;
	return moveBy(x, y, found.guides);
}

/** Resizes `frame` by a handle. Several items scale with their frame. */
export function resizeGesture(
	frame: Placed,
	handle: Handle,
	way: Point,
	snap: Snap,
	options: { ratio: boolean; centred: boolean; single: boolean },
): Transform {
	let next = resizeBox(frame, handle, way, options);
	let guides: Guide[] = [];
	if (frame.rot % 360 === 0 && !options.ratio) {
		const edges = {
			...(/[we]/.test(handle) ? { x: handle.includes("w") ? ("start" as const) : ("end" as const) } : {}),
			...(/[ns]/.test(handle) ? { y: handle.includes("n") ? ("start" as const) : ("end" as const) } : {}),
		};
		const found = snapEdges(next, edges, snap.others, snap.page, snap.reach);
		next = resizeBox(frame, handle, { x: way.x + found.dx, y: way.y + found.dy }, options);
		guides = found.guides;
	}
	const kx = frame.w === 0 ? 1 : next.w / frame.w;
	const ky = frame.h === 0 ? 1 : next.h / frame.h;
	const point = (p: Point): Point => ({ x: next.x + (p.x - frame.x) * kx, y: next.y + (p.y - frame.y) * ky });
	return {
		box: (el) => (options.single ? { ...next, rot: el.rot } : { ...point(el), w: el.w * kx, h: el.h * ky, rot: el.rot }),
		point,
		guides,
	};
}

/** Turns about the centre of `frame`. `turn` is the way of the pointer in degrees, `first` the rotation at the start. */
export function rotateGesture(frame: Box, turn: number, first: number, options: { steps: boolean; free: boolean }): Transform {
	const centre = centreOf(frame);
	const step = options.steps ? 15 : 45;
	const nearest = Math.round((first + turn) / step) * step;
	const by = options.steps || (!options.free && Math.abs(first + turn - nearest) < 3) ? nearest - first : turn;
	return {
		box: (el) => {
			const c = rotate(centreOf(el), centre, by);
			return { x: c.x - el.w / 2, y: c.y - el.h / 2, w: el.w, h: el.h, rot: (((el.rot + by) % 360) + 360) % 360 };
		},
		point: (p) => rotate(p, centre, by),
		guides: [],
	};
}

/** The angle of the pointer about the centre of a box, in degrees. */
export function angleAt(point: Point, frame: Box): number {
	const centre = centreOf(frame);
	return (Math.atan2(point.y - centre.y, point.x - centre.x) * 180) / Math.PI;
}

/** The point at the same distance from `fixed`, on the nearest multiple of 45 degrees. */
export function straighten(point: Point, fixed: Point): Point {
	const step = Math.PI / 4;
	const angle = Math.round(Math.atan2(point.y - fixed.y, point.x - fixed.x) / step) * step;
	const length = Math.hypot(point.x - fixed.x, point.y - fixed.y);
	return { x: fixed.x + Math.cos(angle) * length, y: fixed.y + Math.sin(angle) * length };
}

export function marqueeBox(a: Point, b: Point): Box {
	return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
}
