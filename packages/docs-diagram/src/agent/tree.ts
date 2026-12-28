import type { Box, Point } from "@pika/docs-canvas";

/** Counts comparisons of places, so that a test can tell how much work a check is without a clock. */
export interface Work {
	compared: number;
}

interface Branch {
	x1: number;
	y1: number;
	x2: number;
	y2: number;
	/** Two halves, or the entries of a leaf. */
	parts: [Branch, Branch] | number[];
}
const LEAF = 6;

/** Boxes in a tree of halves, so that those that meet another box are found without looking at all of them. */
export class BoxTree {
	readonly #boxes: readonly { x1: number; y1: number; x2: number; y2: number }[];
	readonly #root: Branch | null;
	readonly #work: Work;

	/** A box may be a line or a point, and its size may be negative. */
	constructor(boxes: readonly Box[], work: Work) {
		this.#boxes = boxes.map(sides);
		this.#work = work;
		this.#root = boxes.length === 0 ? null : this.#build(boxes.map((_, i) => i));
	}
	#build(list: number[]): Branch {
		const hull = { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity };
		for (const i of list) {
			const box = this.#boxes[i]!;
			hull.x1 = Math.min(hull.x1, box.x1);
			hull.y1 = Math.min(hull.y1, box.y1);
			hull.x2 = Math.max(hull.x2, box.x2);
			hull.y2 = Math.max(hull.y2, box.y2);
		}
		if (list.length <= LEAF) return { ...hull, parts: list };
		const middle = (i: number): number => {
			const box = this.#boxes[i]!;
			return hull.x2 - hull.x1 > hull.y2 - hull.y1 ? box.x1 + box.x2 : box.y1 + box.y2;
		};
		list.sort((a, b) => middle(a) - middle(b));
		const half = list.length >> 1;
		return { ...hull, parts: [this.#build(list.slice(0, half)), this.#build(list.slice(half))] };
	}

	/** The numbers of the boxes that share more than a border with this one, in order. */
	find(box: Box): number[] {
		const out: number[] = [];
		const { x1, y1, x2, y2 } = sides(box);
		const meets = (other: { x1: number; y1: number; x2: number; y2: number }): boolean => {
			this.#work.compared += 1;
			return x1 < other.x2 && other.x1 < x2 && y1 < other.y2 && other.y1 < y2;
		};
		const visit = (branch: Branch): void => {
			if (!meets(branch)) return;
			for (const part of branch.parts)
				if (typeof part !== "number") visit(part);
				else if (meets(this.#boxes[part]!)) out.push(part);
		};
		if (this.#root) visit(this.#root);
		return out.sort((a, b) => a - b);
	}
}

const sides = ({ x, y, w, h }: Box) => ({ x1: Math.min(x, x + w), y1: Math.min(y, y + h), x2: Math.max(x, x + w), y2: Math.max(y, y + h) });

/** Whether a line goes through the inside of a box. */
export function passes(points: readonly Point[], box: Box): boolean {
	return points.slice(1).some((q, i) => {
		const p = points[i]!;
		let [enter, leave] = [0, 1];
		for (const [from, by, low, high] of [
			[p.x, q.x - p.x, box.x, box.x + box.w],
			[p.y, q.y - p.y, box.y, box.y + box.h],
		] as const) {
			if (Math.abs(by) < 1e-9) {
				if (from <= low || from >= high) return false;
				continue;
			}
			enter = Math.max(enter, Math.min((low - from) / by, (high - from) / by));
			leave = Math.min(leave, Math.max((low - from) / by, (high - from) / by));
		}
		return enter < leave;
	});
}
