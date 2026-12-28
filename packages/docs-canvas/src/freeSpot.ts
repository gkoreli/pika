import { type Box, overlaps, type Point } from "./geometry.ts";

const GAP = 12;

/** The course of a line as small boxes, so that a slanted line does not take the whole rectangle around it. */
export function alongPoints(points: readonly Point[], every = 16): Box[] {
	return points.slice(1).flatMap((to, i) => {
		const from = points[i]!;
		const steps = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / every));
		return Array.from({ length: steps + 1 }, (_, step) => ({
			x: from.x + ((to.x - from.x) * step) / steps,
			y: from.y + ((to.y - from.y) * step) / steps,
			w: 0,
			h: 0,
		}));
	});
}

/**
 * The upper left corner for something new of this size: as near to the middle of `area` as it can be without coming near
 * `taken`. It may lie inside one of `frames` or outside, but not across its edge. Null when there is no such place.
 */
export function freeSpot(size: { w: number; h: number }, area: Box, taken: readonly Box[], frames: readonly Box[] = []): Point | null {
	const [roomX, roomY] = [area.w - size.w, area.h - size.h];
	if (roomX < 0 || roomY < 0) return null;
	const wide = (box: Box): Box => ({ x: box.x - GAP, y: box.y - GAP, w: box.w + 2 * GAP, h: box.h + 2 * GAP });
	const near = taken.map(wide).filter((box) => overlaps(box, area));
	const edges = frames.map((frame) => ({
		outer: wide(frame),
		inner: { x: frame.x + GAP, y: frame.y + GAP, w: frame.w - 2 * GAP, h: frame.h - 2 * GAP },
	}));
	const within = (box: Box, frame: Box): boolean =>
		box.x >= frame.x && box.y >= frame.y && box.x + box.w <= frame.x + frame.w && box.y + box.h <= frame.y + frame.h;
	// From the middle outwards, in steps that keep a large view cheap.
	const step = Math.max(10, area.w / 80, area.h / 80);
	const along = (from: number, room: number): number[] => {
		const middle = from + room / 2;
		const count = Math.floor(room / 2 / step);
		return [...Array.from({ length: 2 * count + 1 }, (_, i) => middle + (i - count) * step), from, from + room];
	};
	const [midX, midY] = [area.x + roomX / 2, area.y + roomY / 2];
	const distance = (p: Point): number => Math.hypot(p.x - midX, p.y - midY);
	const spots = along(area.x, roomX)
		.flatMap((x) => along(area.y, roomY).map((y) => ({ x, y })))
		.sort((a, b) => distance(a) - distance(b));
	return (
		spots.find((at) => {
			const box = { ...at, ...size };
			return !near.some((other) => overlaps(box, other)) && edges.every(({ outer, inner }) => !overlaps(box, outer) || within(box, inner));
		}) ?? null
	);
}
