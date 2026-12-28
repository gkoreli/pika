/** What a key does while no cell is being edited. */
import { type CellRef, clampCell, extendTo, type Selection, type Size, selectCell } from "./selection";

export interface KeyPress {
	key: string;
	shiftKey: boolean;
	altKey: boolean;
	/** Cmd on a Mac, Ctrl elsewhere. */
	mod: boolean;
}

export type Direction = "up" | "down" | "left" | "right";
export type Motion = Direction | "top" | "bottom" | "first" | "last" | "pageUp" | "pageDown" | "start" | "end";

export type GridCommand =
	| { type: "move"; motion: Motion; extend: boolean }
	/** Tab: goes on in the next row after the last column. */
	| { type: "step"; back: boolean }
	| { type: "edit" }
	/** The page of the row. */
	| { type: "open" }
	| { type: "clear" }
	| { type: "toggle" }
	| { type: "selectAll" }
	| { type: "fillDown" }
	| { type: "undo" }
	| { type: "redo" }
	| { type: "collapse" };

const ARROWS: Record<string, { near: Direction; far: Motion }> = {
	ArrowUp: { near: "up", far: "top" },
	ArrowDown: { near: "down", far: "bottom" },
	ArrowLeft: { near: "left", far: "first" },
	ArrowRight: { near: "right", far: "last" },
};

/** Undefined for a key the grid leaves alone, such as one that types a character. */
export function commandOf({ key, shiftKey, altKey, mod }: KeyPress): GridCommand | undefined {
	if (altKey) return undefined;
	const arrow = ARROWS[key];
	if (arrow) return { type: "move", motion: mod ? arrow.far : arrow.near, extend: shiftKey };
	switch (key) {
		case "Home":
			return { type: "move", motion: mod ? "start" : "first", extend: shiftKey };
		case "End":
			return { type: "move", motion: mod ? "end" : "last", extend: shiftKey };
		case "PageUp":
			return { type: "move", motion: "pageUp", extend: shiftKey };
		case "PageDown":
			return { type: "move", motion: "pageDown", extend: shiftKey };
	}
	if (mod) {
		switch (key.toLowerCase()) {
			case "enter":
				return { type: "open" };
			case "a":
				return { type: "selectAll" };
			case "d":
				return { type: "fillDown" };
			case "z":
				return { type: shiftKey ? "redo" : "undo" };
			case "y":
				return { type: "redo" };
		}
		return undefined;
	}
	switch (key) {
		case "Tab":
			return { type: "step", back: shiftKey };
		case "Enter":
			return shiftKey ? { type: "move", motion: "up", extend: false } : { type: "edit" };
		case "F2":
			return { type: "edit" };
		case "Backspace":
		case "Delete":
			return { type: "clear" };
		case " ":
			return { type: "toggle" };
		case "Escape":
			return { type: "collapse" };
	}
	return undefined;
}

export function target(from: CellRef, motion: Motion, size: Size, page: number): CellRef {
	const { row, col } = from;
	const to: Record<Motion, CellRef> = {
		up: { row: row - 1, col },
		down: { row: row + 1, col },
		left: { row, col: col - 1 },
		right: { row, col: col + 1 },
		top: { row: 0, col },
		bottom: { row: size.rows - 1, col },
		first: { row, col: 0 },
		last: { row, col: size.cols - 1 },
		pageUp: { row: row - page, col },
		pageDown: { row: row + page, col },
		start: { row: 0, col: 0 },
		end: { row: size.rows - 1, col: size.cols - 1 },
	};
	return clampCell(to[motion], size);
}

export function move(selection: Selection, motion: Motion, extend: boolean, size: Size, page: number): Selection {
	const to = target(selection.focus, motion, size, page);
	return extend ? extendTo(selection, to) : selectCell(to);
}

export function step(from: CellRef, back: boolean, size: Size): CellRef {
	const at = from.row * size.cols + from.col + (back ? -1 : 1);
	const cell = Math.max(0, Math.min(at, size.rows * size.cols - 1));
	return { row: Math.floor(cell / size.cols), col: cell % size.cols };
}
