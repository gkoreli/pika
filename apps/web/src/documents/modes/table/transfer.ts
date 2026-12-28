/** What a paste or a fill writes, worked out before anything is sent, so that each is one edit and one step of undo. */
import { columnType, parseCell } from "@pika/docs-table";
import { type CellValue, type OptionOp, type RowCells, type SelectOption, TABLE_LIMITS, type TableColumn } from "@pika/documents/table";
import { isEditable } from "./columns";
import { newOption, optionsOf, withOptions } from "./options";
import { type Range, rangeCols, rangeRows } from "./selection";

export interface PastePlan {
	/** What the paste covers. `bottom` can lie past the last row: those rows are new. */
	range: Range;
	/** By row, from `range.top`; a row without a cell that fits is empty. */
	rows: RowCells[];
	options: OptionOp[];
	/** Cells left as they were, each with its reason. */
	problems: { row: number; col: number; reason: string }[];
	/** Columns of the clipboard past the last column of the table. */
	columnsCut: number;
}

/** A selection that is a multiple of the clipboard is filled with it, as in a spreadsheet; otherwise its corner counts. */
export function planPaste(cells: readonly (readonly string[])[], selected: Range, columns: readonly TableColumn[]): PastePlan {
	const height = cells.length;
	const width = Math.max(...cells.map((row) => row.length));
	const tiles = rangeRows(selected) % height === 0 && rangeCols(selected) % width === 0;
	const rowCount = tiles ? rangeRows(selected) : height;
	const wanted = tiles ? rangeCols(selected) : width;
	const colCount = Math.min(wanted, columns.length - selected.left);
	const plan: PastePlan = {
		range: { top: selected.top, left: selected.left, bottom: selected.top + rowCount - 1, right: selected.left + colCount - 1 },
		rows: [],
		options: [],
		problems: [],
		columnsCut: wanted - colCount,
	};
	const added = new Map<string, SelectOption[]>();
	const read = (column: TableColumn, text: string): { value: CellValue } | { reason: string } => {
		const known = added.get(column.id) ?? [];
		const parsed = parseCell(withOptions(column, known), text);
		if (parsed.ok) return { value: parsed.value };
		const { missing } = parsed.refusal;
		if (!missing) return { reason: parsed.refusal.message };
		const present = optionsOf(column).length + known.length;
		if (present + missing.length > TABLE_LIMITS.optionsPerColumn) return { reason: "The column has no room for more options" };
		added.set(column.id, [...known, ...missing.map((name, i) => newOption(name, present + i))]);
		return read(column, text);
	};
	for (let r = 0; r < rowCount; r += 1) {
		const row: RowCells = {};
		for (let c = 0; c < colCount; c += 1) {
			const column = columns[selected.left + c]!;
			const text = cells[r % height]![c % width];
			// A short line of the clipboard says nothing about the cells after its end.
			if (text === undefined) continue;
			const result = read(column, text);
			if ("value" in result) row[column.id] = result.value;
			else plan.problems.push({ row: selected.top + r, col: selected.left + c, reason: result.reason });
		}
		plan.rows.push(row);
	}
	plan.options = [...added].map(([columnId, options]) => ({ op: "option.add", columnId, options }));
	return plan;
}

/** The columns of a range that an edit may name. */
export const editableIn = (columns: readonly TableColumn[], range: Range): TableColumn[] =>
	columns.slice(range.left, range.right + 1).filter(isEditable);

/** What a column can be summarized by. */
export const summariesOf = (column: Pick<TableColumn, "type">) => columnType(column.type).summaries;
