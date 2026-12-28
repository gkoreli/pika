/** The selection: an anchor that stays, a focus that moves, and the rectangle between them. Indexes, never elements. */
import type { RowSplice } from "@pika/documents/table";

export interface CellRef {
	row: number;
	col: number;
}

/** The cell under a press. Rows and columns can move before it is used, so the ids count; a row that still loads has only its place. */
export interface PressedCell extends CellRef {
	rowId?: string | undefined;
	columnId?: string | undefined;
}

export interface Selection {
	anchor: CellRef;
	/** Where the caret is. */
	focus: CellRef;
	/** Whole rows span every column, whole columns every row, however many there are later. */
	kind: "cells" | "rows" | "columns" | "all";
	/**
	 * Nothing is selected, and why: the row left the view, or several cells could not be followed. Empty while the server is asked where
	 * the row is. `focus` is then only the place where an arrow key goes on: nothing is changed, opened, or copied there. Every selection
	 * the owner makes is a new object without it.
	 */
	lost?: string;
}

export interface Size {
	rows: number;
	cols: number;
}

/** All four are inclusive. */
export interface Range {
	top: number;
	left: number;
	bottom: number;
	right: number;
}

const clamp = (value: number, max: number): number => Math.max(0, Math.min(value, max));
export const clampCell = (cell: CellRef, size: Size): CellRef => ({
	row: clamp(cell.row, size.rows - 1),
	col: clamp(cell.col, size.cols - 1),
});

export const selectCell = (cell: CellRef): Selection => ({ anchor: cell, focus: cell, kind: "cells" });
export const selectRow = (row: number, col = 0): Selection => ({ anchor: { row, col }, focus: { row, col }, kind: "rows" });
export const selectColumn = (col: number, row = 0): Selection => ({ anchor: { row, col }, focus: { row, col }, kind: "columns" });
export const selectAll = (selection: Selection): Selection => ({ anchor: selection.anchor, focus: selection.focus, kind: "all" });

/** Moves the focus and keeps the anchor. "All" becomes a rectangle again. */
export const extendTo = (selection: Selection, focus: CellRef): Selection => ({
	anchor: selection.anchor,
	focus,
	kind: selection.kind === "all" ? "cells" : selection.kind,
});

export function rangeOf({ anchor, focus, kind }: Selection, size: Size): Range {
	const allRows = kind === "columns" || kind === "all";
	const allCols = kind === "rows" || kind === "all";
	return {
		top: allRows ? 0 : Math.min(anchor.row, focus.row),
		bottom: allRows ? size.rows - 1 : Math.max(anchor.row, focus.row),
		left: allCols ? 0 : Math.min(anchor.col, focus.col),
		right: allCols ? size.cols - 1 : Math.max(anchor.col, focus.col),
	};
}

export const rangeRows = (range: Range): number => Math.max(0, range.bottom - range.top + 1);
export const rangeCols = (range: Range): number => Math.max(0, range.right - range.left + 1);
export const cellCount = (range: Range): number => rangeRows(range) * rangeCols(range);
export const contains = (range: Range, cell: CellRef): boolean =>
	cell.row >= range.top && cell.row <= range.bottom && cell.col >= range.left && cell.col <= range.right;

/** Where a row went; a removed one gives the place that is left of it. */
export function shiftIndex(index: number, splices: readonly RowSplice[]): number {
	let at = index;
	for (const splice of splices) {
		if (at >= splice.index + splice.removed) at += splice.inserted - splice.removed;
		else if (at >= splice.index) at = splice.index;
	}
	return at;
}

/** Own edits took no row out of these and put none between them: `shiftIndex` leads to the same rows. */
export function staysWhole(top: number, bottom: number, splices: readonly RowSplice[]): boolean {
	let [first, last] = [top, bottom];
	for (const { index, removed, inserted } of splices) {
		if (index > last) continue;
		if (index + removed > first || (index > first && inserted > 0)) return false;
		first += inserted - removed;
		last += inserted - removed;
	}
	return true;
}

/** Where one row went, as with `shiftIndex`: null when it was removed. */
export function followIndex(index: number, splices: readonly RowSplice[]): number | null {
	let at = index;
	for (const splice of splices) {
		if (at >= splice.index && at < splice.index + splice.removed) return null;
		if (at >= splice.index) at += splice.inserted - splice.removed;
	}
	return at;
}
