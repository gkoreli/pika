import {
	fromMarkup,
	layoutTable,
	layoutText,
	richFromPlain,
	richToMarkup,
	type TableElement,
	type TextElement,
	type TextStyle,
	type Theme,
	textBox,
} from "@pika/docs-slides";
import { type Fields, number, object, type Part } from "./draft.ts";
import { limit, refuse } from "./runtime.ts";

export type Box = { x: number; y: number; w: number; h: number };
export function boxOf(p: Fields): Box {
	const { x, y, w, h } = p;
	return { x: number(x, "x"), y: number(y, "y"), w: number(w, "w"), h: number(h, "h") };
}

export function split(box: Box, axis: unknown, parts: unknown, gap: unknown = 0) {
	if (axis !== "row" && axis !== "column") refuse('Use "row" for side by side or "column" for top to bottom.');
	const count = Array.isArray(parts) ? parts.length : number(parts, "parts");
	if (!Number.isInteger(count) || count < 1 || count > 4000) refuse("Use 1 to 4,000 parts.");
	const weights: number[] = Array.isArray(parts) ? parts.map((v) => number(v, "weight")) : Array(count).fill(1);
	const space = number(gap, "gap");
	const total = weights.reduce((sum, w) => sum + w, 0);
	const length = (axis === "row" ? box.w : box.h) - (count - 1) * space;
	if (space < 0 || length <= 0 || weights.some((x) => x <= 0) || !Number.isFinite(total))
		refuse("Use positive weights and a smaller nonnegative gap.");
	let offset = 0;
	return weights.map((weight) => {
		const span = (length * weight) / total;
		const cell = axis === "row" ? { ...box, x: box.x + offset, w: span } : { ...box, y: box.y + offset, h: span };
		offset += span + space;
		return { ...cell, $area: true };
	});
}

export function gridCells(items: unknown, options: Fields, area: Box, method: string) {
	if (!Array.isArray(items) || !items.length) refuse("Supply a nonempty list of items for layout.");
	const matrix = Array.isArray(items[0]);
	const flat: unknown[] = matrix ? items.flat() : items;
	if (!flat.length || flat.length > 4000) limit("A layout has 1 to 4,000 cells.");
	const columns =
		method === "column" ? 1 : method === "row" ? flat.length : number(options.cols ?? (matrix ? items[0].length : undefined), "cols");
	if (matrix && items.some((row) => !Array.isArray(row) || row.length !== columns))
		refuse("Use a rectangular matrix with one entry for each column.");
	if (!Number.isInteger(columns) || columns < 1 || columns > flat.length)
		refuse("cols must be a positive integer no larger than the item count.");
	const gap = options.gap ?? 8;
	const xs = split(area, "row", columns, gap),
		ys = split(area, "column", Math.ceil(flat.length / columns), gap);
	const style = object(options.style ?? {});
	const used = new Set<string>();
	return flat.map((item, i) => {
		const { x, w } = xs[i % columns]!,
			{ y, h } = ys[Math.floor(i / columns)]!;
		const box = { x, y, w, h };
		if (w < 1 || h < 1) refuse("Each cell must be at least one slide unit. Reduce the gap.");
		if (typeof item === "string" && (item.startsWith("e_") || item.startsWith("$p"))) {
			if (used.has(item)) refuse("An item can only occupy one cell.");
			used.add(item);
		}
		return { item, style, box };
	});
}

export function cells(raw: unknown): string[][] {
	if (!Array.isArray(raw) || !Array.isArray(raw[0]) || !raw[0].length) refuse("Give cells as a rectangular array with at least one cell.");
	const width = raw[0].length;
	if (raw.length * width > 10000) limit("One slide table can contain at most 10,000 cells.");
	return raw.map((row, i) => {
		if (!Array.isArray(row) || row.length !== width) refuse(`Row ${i + 1} needs ${width} cells.`);
		return row.map((v) => {
			if (v !== null && typeof v !== "number" && typeof v !== "string") refuse("Use strings, numbers or null in slide tables.");
			return richToMarkup(richFromPlain(String(v ?? "")));
		});
	});
}

export function chartData(data: unknown) {
	if (!Array.isArray(data) || data.length < 2 || !Array.isArray(data[0]) || data[0].length < 2)
		refuse("Chart data needs a header and a row, each with a category and values.");
	const [header, ...rows] = data as unknown[][];
	if (rows.length * header!.length > 10000) limit("A chart can have at most 10,000 values.");
	for (const [r, row] of rows.entries())
		if (!Array.isArray(row) || row.length !== header!.length) refuse(`Chart row ${r + 2} needs ${header!.length} values.`);
	return {
		categories: rows.map((row) => String(row[0])),
		series: header!.slice(1).map((label, c) => ({
			name: String(label),
			values: rows.map((row, r) => number(row[c + 1], `chart row ${r + 2}, column ${c + 2}`)),
		})),
	};
}

export function defaultStyle(kind: string): TextStyle {
	return {
		font: "body",
		size: kind === "shape" ? 16 : kind === "table" ? 14 : 18,
		color: "text",
		bold: false,
		italic: false,
		align: kind === "shape" ? "center" : "left",
		vAlign: kind === "text" ? "top" : "middle",
		lineHeight: 1.3,
		gap: kind === "table" ? 0.2 : 0.3,
		list: null,
		inset: 8,
	};
}

export function measure(p: Part, theme: Theme, charge: (cost: number) => void) {
	const f = p.fields,
		box = boxOf(f),
		style = f as unknown as TextStyle;
	if (p.type === "table") {
		const grid = f.cells as string[][];
		const sizes = f.colWidths as number[] | undefined;
		const fills = f.cellFills as (string | null)[][];
		charge(grid.length * grid[0]!.length * 32 + JSON.stringify(grid).length);
		const input = {
			...box,
			h: 0,
			headerRow: f.headerRow,
			style,
			rows: grid.map((_, i) => ({ id: String(i), h: 1 })),
			cols: grid[0]!.map((_, i) => ({ id: String(i), w: sizes?.[i] ?? 1 })),
			cells: Object.fromEntries(grid.flatMap((row, r) => row.map((v, c) => [r + ":" + c, fromMarkup(v)]))),
			cellFills: Object.fromEntries(fills.flatMap((row, r) => row.flatMap((v, c) => (v === null ? [] : [[r + ":" + c, v]])))),
		} as unknown as TableElement;
		const result = layoutTable(input, theme);
		const height = result.ys.at(-1)!;
		return {
			height,
			overflowX: result.overflowX,
			overflowY: Math.max(0, height - box.h - 0.5),
			lines: result.cells.reduce((count, cell) => count + cell.layout.lines.length, 0),
		};
	}
	if (p.type !== "shape" && p.type !== "text") refuse("measure and fit work on text, shapes and tables.");
	charge(8 + String(f.text ?? "").length);
	const inner = textBox({ ...box, type: p.type, shape: f.shape ?? "rect", radius: f.radius ?? 0 } as TextElement);
	const result = layoutText(p.rich ?? richFromPlain(""), inner, style, theme);
	return {
		height: result.height + 2 * style.inset + box.h - inner.h,
		overflowX: result.overflowX,
		overflowY: result.overflowY,
		lines: result.lines.length,
	};
}
