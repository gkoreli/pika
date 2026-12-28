import { type Box, bounds, findMaths, isEmptyRich, layoutMaths, MathError, overlaps, plainText, type Point } from "@pika/docs-canvas";
import type { Hint } from "../layout/arrange.ts";
import type { DiagramTheme } from "../model/themes.ts";
import type { EdgeElement, NodeElement, Page } from "../model/types.ts";
import { layoutLabel, layoutNode, wordsOf } from "../render/page.ts";
import { BoxTree, passes, type Work } from "./tree.ts";

export type FindingKind = "overlap" | "overflow" | "through" | "crossings" | "outside" | "loose" | "label" | "hint" | "maths";
export interface Finding {
	kind: FindingKind;
	element: string;
	other?: string;
	/** What is wrong, and what would help. */
	message: string;
}

const name = (el: NodeElement | EdgeElement): string => {
	const text = plainText(el.text).replace(/\s+/g, " ").trim();
	return text ? `${el.id} ${JSON.stringify(text.length > 24 ? `${text.slice(0, 23)}…` : text)}` : el.id;
};
const shrink = (box: Box, by: number): Box => ({ x: box.x + by, y: box.y + by, w: box.w - 2 * by, h: box.h - 2 * by });

export function crossing(a: readonly Point[], b: readonly Point[]): number {
	const side = (p: Point, q: Point, r: Point): number => Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
	let sum = 0;
	for (let i = 1; i < a.length; i += 1)
		for (let j = 1; j < b.length; j += 1) {
			const [p, q, r, s] = [a[i - 1]!, a[i]!, b[j - 1]!, b[j]!];
			if (side(p, q, r) * side(p, q, s) < 0 && side(r, s, p) * side(r, s, q) < 0) sum += 1;
		}
	return sum;
}

/** Findings that an agent gets for one edit. */
export const MAX_FINDINGS = 50;
/** Where a check with a limit stops to count the lines that cross. */
const MAX_CROSSINGS = 1000;

/** A finding, and where it stands among all of them. */
interface Found {
	at: readonly number[];
	finding: Finding;
}
const inOrder = (a: Found, b: Found): number => {
	const i = a.at.findIndex((value, k) => value !== b.at[k]);
	return i === -1 ? 0 : a.at[i]! - (b.at[i] ?? -1);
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

/** The checks of one page, by kind. Each one works only for as long as findings are taken from it. */
function checksOf(
	{ page, hints }: PageToCheck,
	place: number,
	theme: DiagramTheme,
	limited: boolean,
	work: Work,
): Record<FindingKind, () => Iterable<Found>> {
	const byId = new Map(page.elements.map((el) => [el.id, el]));
	const holds = (outer: string, id: string): boolean => {
		for (let up = byId.get(id)?.parent ?? null; up !== null; up = byId.get(up)?.parent ?? null) if (up === outer) return true;
		return false;
	};
	const nodes = page.elements.filter((el) => el.type === "node");
	const edges = page.elements.filter((el) => el.type === "edge");
	const number = new Map(nodes.map((node, i) => [node.id, i]));
	const boxes = nodes.map(bounds);
	const inner = boxes.map((box) => shrink(box, 1));
	const lazy = <T>(make: () => T): (() => T) => {
		let made: { value: T } | null = null;
		return () => {
			made ??= { value: make() };
			return made.value;
		};
	};
	const nodeTree = lazy(() => new BoxTree(boxes, work));
	const innerTree = lazy(() => new BoxTree(inner, work));
	const stretches = (points: readonly Point[]): Box[] =>
		points.slice(1).map((q, i) => ({ x: points[i]!.x, y: points[i]!.y, w: q.x - points[i]!.x, h: q.y - points[i]!.y }));
	// Level and upright stretches are kept apart: two of one sort never cross, however many lie on each other.
	const lineTrees = lazy(() => {
		const sorts = [(box: Box) => box.h === 0, (box: Box) => box.h !== 0 && box.w === 0, (box: Box) => box.h !== 0 && box.w !== 0];
		const all = edges.flatMap((edge, i) => stretches(edge.points).map((box) => ({ box, i })));
		return sorts.map((sort) => {
			const own = all.filter(({ box }) => sort(box));
			return {
				tree: new BoxTree(
					own.map(({ box }) => box),
					work,
				),
				edge: own.map(({ i }) => i),
			};
		});
	});
	/** Numbers of the lines with a stretch that meets one of the boxes. */
	const linesAt = (meeting: readonly Box[]): number[] => {
		const found = new Set(meeting.flatMap((box) => lineTrees().flatMap(({ tree, edge }) => tree.find(box).map((i) => edge[i]!))));
		return [...found].sort((a, b) => a - b);
	};
	const meets = (points: readonly Point[], box: Box): boolean => {
		work.compared += 1;
		return passes(points, box);
	};
	/** Whether the node holds an end of the line. */
	const holdsEnd = (node: NodeElement, edge: EdgeElement): boolean =>
		[edge.from?.el, edge.to?.el].some((id) => id !== undefined && holds(node.id, id));
	const found = (at: readonly number[], finding: Finding): Found => ({ at: [place, ...at], finding });

	return {
		*maths() {
			for (const [i, el] of [...nodes, ...edges].entries())
				for (const [k, { source }] of [...findMaths(plainText(el.text))].entries())
					try {
						layoutMaths(source, { family: "arial", size: 16, bold: false });
					} catch (error) {
						if (!(error instanceof MathError)) throw error;
						yield found([0, i, k], {
							kind: "maths",
							element: el.id,
							message: `The maths $${source}$ in ${name(el)} is shown as it is written: ${error.message}.`,
						});
					}
		},
		*overflow() {
			for (const [i, node] of nodes.entries()) {
				if (isEmptyRich(node.text)) continue;
				const text = layoutNode(node, theme);
				const past = Math.max(text.overflowX, text.overflowY);
				if (past > 0)
					yield found([1, i, 0], {
						kind: "overflow",
						element: node.id,
						message: `The text is ${Math.ceil(past)} too large for ${name(node)}. Shorten it or set w and h; with "fit": true the shape takes the size of its text.`,
					});
			}
		},
		*overlap() {
			for (const [i, node] of nodes.entries())
				for (const j of nodeTree().find(inner[i]!)) {
					const other = nodes[j]!;
					if (j <= i || holds(node.id, other.id) || holds(other.id, node.id) || !overlaps(inner[i]!, boxes[j]!)) continue;
					yield found([1, i, 1, j], {
						kind: "overlap",
						element: other.id,
						other: node.id,
						message: `${name(other)} overlaps ${name(node)}. Run "layout", or move one of them.`,
					});
				}
		},
		*outside() {
			for (const [i, node] of nodes.entries()) {
				const holder = node.parent === null ? undefined : byId.get(node.parent);
				if (holder?.type !== "node") continue;
				const [a, b] = [bounds(node), bounds(holder)];
				if (!overlaps(b, a))
					yield found([1, i, 2], {
						kind: "outside",
						element: node.id,
						other: holder.id,
						message: `${name(node)} belongs to ${name(holder)} but lies outside of it.`,
					});
				else if (a.x < b.x - 1 || a.y < b.y - 1 || a.x + a.w > b.x + b.w + 1 || a.y + a.h > b.y + b.h + 1)
					yield found([1, i, 2], {
						kind: "outside",
						element: node.id,
						other: holder.id,
						message: `${name(node)} sticks out of ${name(holder)}. Run "layout", or make the container larger.`,
					});
			}
		},
		*loose() {
			for (const [i, edge] of edges.entries())
				for (const [k, [end, word]] of (
					[
						[edge.from, "start"],
						[edge.to, "end"],
					] as const
				).entries())
					if (!end || !byId.has(end.el))
						yield found([2, i, 0, k], {
							kind: "loose",
							element: edge.id,
							message: `The ${word} of ${name(edge)} is attached to nothing.`,
						});
		},
		*through() {
			for (const [i, edge] of edges.entries()) {
				const near = new Set(stretches(edge.points).flatMap((box) => innerTree().find(box)));
				for (const j of [...near].sort((a, b) => a - b)) {
					const node = nodes[j]!;
					const own = edge.from?.el === node.id || edge.to?.el === node.id || holdsEnd(node, edge);
					if (!own && meets(edge.points, inner[j]!))
						yield found([2, i, 1, j], {
							kind: "through",
							element: edge.id,
							other: node.id,
							message: `The line ${name(edge)} crosses the shape ${name(node)}.`,
						});
				}
				const holders = new Set<number>();
				for (const end of [edge.from, edge.to])
					for (let up = byId.get(end?.el ?? "")?.parent ?? null; up !== null; up = byId.get(up)?.parent ?? null)
						if (number.has(up)) holders.add(number.get(up)!);
				for (const j of [...holders].sort((a, b) => a - b)) {
					const node = nodes[j]!;
					const words = wordsOf(node, theme);
					if (words && meets(edge.points, shrink(words, 1)))
						yield found([2, i, 2, j], {
							kind: "through",
							element: edge.id,
							other: node.id,
							message: `The line ${name(edge)} crosses the title of ${name(node)}.`,
						});
				}
			}
		},
		*label() {
			for (const [i, edge] of edges.entries()) {
				const label = layoutLabel(edge, theme)?.box;
				if (!label) continue;
				const middle = shrink(label, 2);
				const over = nodeTree()
					.find(middle)
					.find((j) => !(nodes[j]!.container && holdsEnd(nodes[j]!, edge)) && overlaps(middle, boxes[j]!));
				if (over !== undefined)
					yield found([2, i, 3], {
						kind: "label",
						element: edge.id,
						other: nodes[over]!.id,
						message: `The label of ${name(edge)} lies on ${name(nodes[over]!)}. Change labelAt (0 to 1) or labelOff.`,
					});
				const line = linesAt([middle]).find((j) => j !== i && meets(edges[j]!.points, middle));
				if (line !== undefined)
					yield found([2, i, 4], {
						kind: "label",
						element: edge.id,
						other: edges[line]!.id,
						message: `The line ${name(edges[line]!)} runs through the label of ${name(edge)}. Change labelAt (0 to 1).`,
					});
			}
		},
		*crossings() {
			const first: [string, string][] = [];
			let count = 0;
			const most = limited ? MAX_CROSSINGS : Number.POSITIVE_INFINITY;
			for (let i = 0; i < edges.length && count <= most; i += 1)
				for (const j of linesAt(stretches(edges[i]!.points))) {
					if (j <= i) continue;
					work.compared += 1;
					if (crossing(edges[i]!.points, edges[j]!.points) === 0) continue;
					count += 1;
					if (first.length < 8) first.push([edges[i]!.id, edges[j]!.id]);
					if (count > most) break;
				}
			if (count === 0) return;
			yield found([3], {
				kind: "crossings",
				element: first[0]![0],
				message: `${count > most ? `more than ${most}` : count} pair${count === 1 ? "" : "s"} of lines cross: ${first.map((ids) => ids.join(" x ")).join(", ")}${count > 8 ? ", …" : ""}. A hint (left_of, same_row) or "layout" can help; some crossings cannot be avoided.`,
			});
		},
		*hint() {
			for (const [h, hint] of hints.entries())
				for (const [i, id] of hint.ids.slice(1).entries()) {
					const [a, b] = [byId.get(hint.ids[i]!), byId.get(id)];
					if (a?.type !== "node" || b?.type !== "node") continue;
					const [cx, cy] = [a.x + a.w / 2 - b.x - b.w / 2, a.y + a.h / 2 - b.y - b.h / 2];
					const kept =
						hint.kind === "left_of"
							? a.x + a.w <= b.x + 1
							: hint.kind === "above"
								? a.y + a.h <= b.y + 1
								: Math.abs(hint.kind === "same_row" ? cy : cx) < 4;
					if (!kept)
						yield found([4, h, i], {
							kind: "hint",
							element: b.id,
							other: a.id,
							message: `${name(a)} and ${name(b)} do not stand as the hint ${hint.kind} asks. One of them may be pinned; "layout" with "pinned": true moves those too.`,
						});
				}
		},
	};
}

export interface PageToCheck {
	page: Page;
	hints: readonly Hint[];
}
export interface CheckOptions {
	/**
	 * At most so many findings, some of each kind there is. The check stops when it has them, and may count crossing lines
	 * only up to "more than 1000". They are in the same order as without a limit.
	 */
	limit?: number;
	/** Is counted up by the comparisons that were made. */
	work?: Work;
}

function check(
	pages: readonly PageToCheck[],
	theme: DiagramTheme,
	{ limit = Number.POSITIVE_INFINITY, work = { compared: 0 } }: CheckOptions,
) {
	const checks = pages.map((entry, i) => checksOf(entry, i, theme, limit !== Number.POSITIVE_INFINITY, work));
	const kinds: FindingKind[] = ["overflow", "overlap", "outside", "loose", "through", "label", "crossings", "hint", "maths"];
	const all = around(kinds.map((kind) => around(checks.map((of) => of[kind]()))));
	const found: Found[] = [];
	while (found.length < limit) {
		const next = all.next();
		if (next.done) break;
		found.push(next.value);
	}
	return { findings: found.sort(inOrder).map(({ finding }) => finding), all };
}

export const checkPage = (page: Page, theme: DiagramTheme, hints: readonly Hint[] = [], options: CheckOptions = {}): Finding[] =>
	check([{ page, hints }], theme, options).findings;

/** The findings of several pages within one limit, and whether there are more. */
export function checkPages(
	pages: readonly PageToCheck[],
	theme: DiagramTheme,
	options: CheckOptions = {},
): { findings: Finding[]; moreFindings: boolean } {
	const { findings, all } = check(pages, theme, options);
	return { findings, moreFindings: !all.next().done };
}
