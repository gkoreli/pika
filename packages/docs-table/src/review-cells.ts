import type { DocumentSession, PlaceDelta } from "@pika/documents";
import { type CellValue, cellAnchor } from "@pika/documents/table";
import { AUTOMATIC, decode, encode } from "./engine/values.ts";
import { fits, shownValue } from "./fits.ts";
import { cellToText, formatCell } from "./registry.ts";
import type { TableOpSnapshot } from "./review.ts";
import { anchorExcerpt } from "./strings.ts";

/** What was stored, read as the present type of the column; undefined when it was of another one, before a conversion. */
function storedAs(type: string, stored: Parameters<typeof decode>[1]): CellValue | undefined {
	try {
		const value = decode(type, stored);
		return fits({ type }, value) ? value : undefined;
	} catch (error) {
		// The lists and links are stored as JSON, and a text of before is none.
		if (error instanceof SyntaxError) return undefined;
		throw error;
	}
}

/** Compare loaded cells exactly, even past the end of the card excerpt.
 * Elsewhere use the same display convention as the anchor service. The
 * authority still compares every stored value inside the accept transaction. */
export function inspectCells(session: DocumentSession, parts: PlaceDelta[]) {
	const anchors = session.anchors;
	const schema = session.table?.schema.get();
	const conflicts = new Map<string, string>();
	if (!anchors || !schema) return conflicts;
	const columns = new Map(schema.columns.map((c) => [c.id, c]));
	const adding = new Set(
		parts.flatMap((p) => {
			const op = p.payload as TableOpSnapshot;
			return op.op === "column" && !op.before ? [op.column] : [];
		}),
	);
	for (const part of parts) {
		const op = part.payload as TableOpSnapshot;
		if (op.op === "row" && op.before && part.anchor) {
			// A row anchor alone watches its title. A proposed deletion
			// depends on every editable cell, including previously empty ones.
			const changed: string[] = [];
			for (const column of columns.values()) {
				if (AUTOMATIC[column.type]) continue;
				const anchor = cellAnchor(op.row, column.id, { label: column.name, quote: "" });
				const found = anchors.resolve(anchor, true);
				if (found?.state === "detached") {
					part.missing = true;
					conflicts.set(part.key, "The row was deleted.");
					break;
				}
				const loaded = anchors.loadedCell?.(op.row, column.id);
				if (loaded === undefined && !found) continue;
				const old = op.before.cells[column.id] ?? null;
				const text = loaded === undefined ? found!.excerpt : shownValue(column, loaded);
				const was = storedAs(column.type, old);
				const match = loaded === undefined
					? was !== undefined && anchorExcerpt(formatCell(column, was)) === text
					: fits(column, loaded) && encode(column.type, loaded) === old;
				if (!match) changed.push(column.name + " · " + (text || "Empty"));
			}
			if (changed.length && !part.missing) {
				part.current = { text: changed.join("\n") };
				conflicts.set(part.key, "This row changed since the proposal. It cannot be deleted.");
			}
		}
		if (op.op === "row") {
			for (const side of ["before", "after"] as const) {
				const row = op[side];
				if (row && part[side]?.cut) {
					part[side] = { text: Object.entries(row.cells).map(([id, v]) => {
						const c = columns.get(id);
						const value = c && storedAs(c.type, v);
						return c && value !== undefined ? c.name + " · " + cellToText(c, value) : String(v);
					}).join(", ") };
				}
			}
		}
		if (op.op !== "cell" || !part.anchor) continue;
		// Older patches name the column first. Use its saved name even
		// if a later rename changed what is on screen.
		const sep = part.label.indexOf(" · ");
		if (sep >= 0) {
			part.columnName = part.label.slice(0, sep);
			part.label = part.label.slice(sep + 3) + " · " + part.columnName;
		}
		if (adding.has(op.column)) continue;
		const column = columns.get(op.column);
		if (column && column.type === op.type) {
			for (const side of ["before", "after"] as const)
				if (part[side]?.cut) part[side] = { text: cellToText(column, decode(op.type, op[side])) };
		}
		const hit = anchors.resolve(part.anchor, true);
		if (!column || hit?.state === "detached") {
			part.missing = true;
			conflicts.set(part.key, "The row or column was deleted.");
			continue;
		}
		const loaded = anchors.loadedCell?.(op.row, op.column);
		if (loaded === undefined && !hit) continue;
		const text = loaded !== undefined ? shownValue(column, loaded) : hit!.excerpt;
		const same =
			column.type === op.type &&
			(loaded !== undefined
				? fits(column, loaded) && encode(column.type, loaded) === op.before
				: anchorExcerpt(formatCell(column, decode(op.type, op.before))) === text);
		if (same) continue;
		part.current = { text };
		conflicts.set(part.key, "This cell changed since the proposal.");
	}
	// Use the same order for the menu, the card and Next change, even
	// when only a few cells remain and the column headers disappear.
	const order = new Map(schema.columns.map((column, i) => [column.id, i]));
	const rank = (part: PlaceDelta) => {
		const op = part.payload as TableOpSnapshot;
		return op.op === "cell" ? order.get(op.column) ?? order.size : -1;
	};
	parts.sort((a, b) => rank(a) - rank(b));
	return conflicts;
}
