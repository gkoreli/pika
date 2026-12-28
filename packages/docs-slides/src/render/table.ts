import {
	type Color,
	layoutText,
	n,
	PT,
	resolveColor,
	svg,
	type SvgNode,
	type TextLayout,
	type TextStyle,
	type Theme,
	textNodes,
} from "@pika/docs-canvas";
import { inkOn } from "../model/doc.ts";
import type { TableElement } from "../model/types.ts";

export interface TableLayout {
	/** Left edges of the columns, and the right edge of the last one. */
	xs: number[];
	/** Top edges of the rows, and the bottom edge of the last one. Rows grow with their text. */
	ys: number[];
	cells: { key: string; row: number; col: number; layout: TextLayout; style: TextStyle }[];
	/** How far the rows go past the height of the element. */
	overflowY: number;
	overflowX: number;
}

/** Whether a row has the surface colour behind it. */
export const isShaded = (el: TableElement, row: number): boolean =>
	(el.headerRow && row === 0) || (el.banded && row % 2 === (el.headerRow ? 0 : 1));

/** What is behind a cell: its own fill, or the shading of its row. `key` is "row:col". */
export function cellFill(el: TableElement, row: number, key: string): Color | null {
	const fill = el.cellFills[key] ?? (isShaded(el, row) ? "surface" : "none");
	return fill === "none" ? null : fill;
}

/** The look of the text in a cell, before formats of its own. */
export const cellStyle = (el: TableElement, row: number, key: string): TextStyle => ({
	...el.style,
	bold: el.style.bold || (el.headerRow && row === 0),
	color: el.ownColor ? el.style.color : inkOn(cellFill(el, row, key)),
});

const cache = new WeakMap<object, { theme: Theme; layout: TableLayout }>();

export function layoutTable(el: TableElement, theme: Theme): TableLayout {
	const hit = cache.get(el);
	if (hit?.theme === theme) return hit.layout;
	const total = el.cols.reduce((sum, col) => sum + col.w, 0);
	const xs = [0];
	for (const col of el.cols) xs.push(xs.at(-1)! + (el.w * col.w) / total);
	const share = el.rows.reduce((sum, row) => sum + row.h, 0);
	const ys = [0];
	const cells: TableLayout["cells"] = [];
	let overflowX = 0;
	el.rows.forEach((row, r) => {
		const texts = el.cols.map((col, c) => {
			const key = `${row.id}:${col.id}`;
			return { key, col: c, w: xs[c + 1]! - xs[c]!, style: cellStyle(el, r, key) };
		});
		const empty = el.style.size * PT * el.style.lineHeight;
		let height = Math.max((el.h * row.h) / share, empty + 2 * el.style.inset);
		for (const cell of texts) {
			const free = layoutText(
				el.cells[cell.key] ?? [{ runs: [], attrs: {} }],
				{ w: cell.w, h: 0 },
				{ ...cell.style, vAlign: "top" },
				theme,
			);
			height = Math.max(height, free.height + 2 * el.style.inset);
			overflowX = Math.max(overflowX, free.overflowX);
		}
		for (const cell of texts) {
			const layout = layoutText(el.cells[cell.key] ?? [{ runs: [], attrs: {} }], { w: cell.w, h: height }, cell.style, theme);
			cells.push({ key: cell.key, row: r, col: cell.col, layout, style: cell.style });
		}
		ys.push(ys.at(-1)! + height);
	});
	const layout = { xs, ys, cells, overflowY: Math.max(0, ys.at(-1)! - el.h - 0.5), overflowX };
	cache.set(el, { theme, layout });
	return layout;
}

export function tableNodes(el: TableElement, theme: Theme): SvgNode[] {
	const { xs, ys, cells } = layoutTable(el, theme);
	const out: SvgNode[] = [];
	const width = xs.at(-1)!;
	const color = (token: string) => resolveColor(token, theme);
	el.rows.forEach((row, r) => {
		const fills = el.cols.map((col) => cellFill(el, r, `${row.id}:${col.id}`));
		for (let c = 0, end = 0; c < fills.length; c = end) {
			// Neighbours of one colour are one piece, so that no seam shows between them.
			end = c + 1;
			while (end < fills.length && fills[end] === fills[c]) end += 1;
			const fill = fills[c] ?? null;
			if (fill === null) continue;
			const box = { x: n(xs[c]!), y: n(ys[r]!), width: n(xs[end]! - xs[c]!), height: n(ys[r + 1]! - ys[r]!) };
			out.push(svg("rect", { ...box, fill: color(fill) }));
		}
	});
	for (let r = 0; r <= el.rows.length; r += 1) {
		const strong = el.headerRow && r === 1;
		out.push(
			svg("path", {
				d: `M0 ${n(ys[r]!)}H${n(width)}`,
				stroke: color(strong ? "muted" : "line"),
				"stroke-width": strong ? 1.5 : 1,
				fill: "none",
			}),
		);
	}
	for (const cell of cells) out.push(...textNodes(cell.layout, xs[cell.col]!, ys[cell.row]!));
	return out;
}
