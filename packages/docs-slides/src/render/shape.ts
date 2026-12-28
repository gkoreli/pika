import { type Dash, n } from "@pika/docs-canvas";
import type { LineElement, ShapeKind, Side } from "../model/types.ts";

const poly = (points: [number, number][]): string => `M${points.map(([x, y]) => `${n(x)} ${n(y)}`).join("L")}Z`;

/** Outline of a shape in a box at 0,0. The proportions are those of PowerPoint's presets of the same name. */
export function shapePath(shape: ShapeKind, w: number, h: number, radius: number): string {
	const s = Math.min(w, h);
	switch (shape) {
		case "rect":
			return poly([
				[0, 0],
				[w, 0],
				[w, h],
				[0, h],
			]);
		case "roundRect": {
			const r = n(Math.min(radius, s / 2));
			return `M${r} 0H${n(w - r)}A${r} ${r} 0 0 1 ${n(w)} ${r}V${n(h - r)}A${r} ${r} 0 0 1 ${n(w - r)} ${n(h)}H${r}A${r} ${r} 0 0 1 0 ${n(h - r)}V${r}A${r} ${r} 0 0 1 ${r} 0Z`;
		}
		case "ellipse":
			return `M0 ${n(h / 2)}A${n(w / 2)} ${n(h / 2)} 0 1 1 ${n(w)} ${n(h / 2)}A${n(w / 2)} ${n(h / 2)} 0 1 1 0 ${n(h / 2)}Z`;
		case "triangle":
			return poly([
				[w / 2, 0],
				[w, h],
				[0, h],
			]);
		case "diamond":
			return poly([
				[w / 2, 0],
				[w, h / 2],
				[w / 2, h],
				[0, h / 2],
			]);
		case "parallelogram":
			return poly([
				[s / 4, 0],
				[w, 0],
				[w - s / 4, h],
				[0, h],
			]);
		case "hexagon": {
			const dx = s / 4;
			const dy = (h / 2) * 1.1547 * Math.sin(Math.PI / 3);
			return poly([
				[0, h / 2],
				[dx, h / 2 - dy],
				[w - dx, h / 2 - dy],
				[w, h / 2],
				[w - dx, h / 2 + dy],
				[dx, h / 2 + dy],
			]);
		}
		case "chevron":
			return poly([
				[0, 0],
				[w - s / 2, 0],
				[w, h / 2],
				[w - s / 2, h],
				[0, h],
				[s / 2, h / 2],
			]);
		case "rightArrow":
			return poly([
				[0, h / 4],
				[w - s / 2, h / 4],
				[w - s / 2, 0],
				[w, h / 2],
				[w - s / 2, h],
				[w - s / 2, (h * 3) / 4],
				[0, (h * 3) / 4],
			]);
	}
}

/**
 * Where text may go in a shape: what to leave out at the left, top, right and bottom, in units. These are the text
 * rectangles (`<rect>`) of the presets in presetShapeDefinitions.xml, ECMA-376 Part 1, for the adjust values that the
 * export writes: the radius of a round rectangle, and the defaults of the others.
 */
export function textInsets(shape: ShapeKind, w: number, h: number, radius: number): [number, number, number, number] {
	const s = Math.min(w, h);
	const even = (x: number, y: number): [number, number, number, number] => [x, y, x, y];
	switch (shape) {
		case "rect":
			return even(0, 0);
		case "roundRect": {
			const cut = Math.min(radius, s / 2) * 0.292_89;
			return even(cut, cut);
		}
		case "ellipse": {
			const cut = (1 - Math.SQRT1_2) / 2;
			return even(w * cut, h * cut);
		}
		case "triangle":
			return [w / 4, h / 2, w / 4, 0];
		case "diamond":
			return even(w / 4, h / 4);
		case "parallelogram": {
			const cut = (1 + (1.25 * s) / w) / 12;
			return even(w * cut, h * cut);
		}
		case "hexagon": {
			const cut = (1 + s / w) / 12;
			return even(w * cut, h * cut);
		}
		case "chevron":
			// Nothing is left between the two points of a square or tall one. The preset then takes the whole box.
			return w > s ? even(s / 2, 0) : even(0, 0);
		case "rightArrow":
			return [0, h / 4, s / 4, h / 4];
	}
}

export function dashArray(dash: Dash, width: number): string | undefined {
	return dash === "dash" ? `${n(width * 4)} ${n(width * 3)}` : dash === "dot" ? `${n(width)} ${n(width * 2)}` : undefined;
}

const OUT: Record<Side, [number, number]> = { top: [0, -1], right: [1, 0], bottom: [0, 1], left: [-1, 0] };

/** Corners of a line. An elbow leaves an attached end along that side of the element. */
export function linePoints(line: LineElement): [number, number][] {
	const { p1, p2 } = line;
	if (line.route === "straight") return [p1, p2];
	const dx = p2[0] - p1[0];
	const dy = p2[1] - p1[1];
	const horizontal = (side: Side | undefined): boolean | null => (side === undefined ? null : OUT[side][0] !== 0);
	const start = horizontal(line.from?.side) ?? Math.abs(dx) >= Math.abs(dy);
	const end = horizontal(line.to?.side) ?? start;
	if (start && end) return dy === 0 ? [p1, p2] : [p1, [p1[0] + dx / 2, p1[1]], [p1[0] + dx / 2, p2[1]], p2];
	if (!start && !end) return dx === 0 ? [p1, p2] : [p1, [p1[0], p1[1] + dy / 2], [p2[0], p1[1] + dy / 2], p2];
	return start ? [p1, [p2[0], p1[1]], p2] : [p1, [p1[0], p2[1]], p2];
}

/** Arrow head at `tip`, coming from `tail`. */
export function arrowHead(tail: [number, number], tip: [number, number], width: number): string {
	const size = 6 + width * 3;
	const a = Math.atan2(tip[1] - tail[1], tip[0] - tail[0]);
	const wing = (turn: number): [number, number] => [tip[0] - size * Math.cos(a + turn), tip[1] - size * Math.sin(a + turn)];
	return poly([tip, wing(0.42), wing(-0.42)]);
}

/** Moves the last point back, so that a thick line does not stick out of its arrow head. */
export function shorten(points: [number, number][], by: number): [number, number][] {
	const tip = points.at(-1)!;
	const tail = points.at(-2)!;
	const length = Math.hypot(tip[0] - tail[0], tip[1] - tail[1]);
	if (length <= by) return points;
	return [...points.slice(0, -1), [tip[0] - ((tip[0] - tail[0]) * by) / length, tip[1] - ((tip[1] - tail[1]) * by) / length]];
}
