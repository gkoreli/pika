/** Fills a table the way a person with a very fast clipboard would: as edits of the owner over the live connection. */
import { newId } from "@pika/documents";
import type { CellValue, RowCells, TableColumn, TableOp, TableSession } from "@pika/documents/table";

const ROWS_PER_EDIT = 4_000;
const TYPES = ["text", "number", "select", "date", "checkbox", "multi_select", "text", "link", "number", "text"] as const;
const WORDS = "project Review customer Budget meeting launch Server design invoice Contract draft team quarter report Berlin Zürich update École priority blocked 项目 预算 客户 会议 北京 上海".split(" ");
const OPTIONS = ["Open", "Doing", "Waiting", "Done", "Dropped"];

function columnOf(i: number): TableColumn {
	const type = TYPES[i % TYPES.length]!;
	const options = type === "select" || type === "multi_select" ? { options: OPTIONS.map((name) => ({ id: newId("opt"), name, color: "gray" })) } : {};
	return { id: newId("col"), name: `${type[0]!.toUpperCase()}${type.slice(1).replace("_", " ")} ${i + 1}`, type, options } as TableColumn;
}
/** The same for the same row and column, and spread evenly enough. */
function cellOf({ type, options }: TableColumn, row: number, column: number): CellValue {
	const n = Math.imul(row * 31 + column + 1, 2_654_435_761) >>> 0;
	if (n % 5 === 0) return null;
	const word = (k: number) => WORDS[(n >>> k) % WORDS.length]!;
	const option = (k: number) => (options as { options: { id: string }[] }).options[(n >>> k) % OPTIONS.length]!.id;
	switch (type) {
		case "number":
			return n % 10_000;
		case "select":
			return option(3);
		case "multi_select":
			return [...new Set([option(3), option(7)])];
		case "date":
			return { start: new Date(1.6e12 + (n % 2_000) * 86_400_000).toISOString().slice(0, 10) };
		case "checkbox":
			return n % 2 === 0 ? true : null;
		case "link":
			return { url: `https://example.com/${n % 1_000_000}` };
		default:
			return `${word(2)} ${word(5)} ${word(9)}`;
	}
}

/** `table` is new: one text column and no rows. The first column names the rows: "Row 1", "Row 2", … */
export async function seedTable(table: TableSession, rows: number, columns: number, progress: (rows: number) => void = () => {}): Promise<void> {
	const apply = async (ops: TableOp[]) => {
		const result = await table.edit(ops).result;
		if (!result.ok) throw result.error;
	};
	const [primary] = table.schema.get()!.columns;
	const added = Array.from({ length: columns - 1 }, (_, i) => columnOf(i + 1));
	if (added.length > 0) await apply(added.map((column, i) => ({ op: "column.add", column, after: added[i - 1]?.id ?? primary!.id })));
	for (let from = 0; from < rows; from += ROWS_PER_EDIT) {
		const part = Array.from({ length: Math.min(ROWS_PER_EDIT, rows - from) }, (_, i) => {
			const cells: RowCells = { [primary!.id]: `Row ${from + i + 1}` };
			for (const [c, column] of added.entries()) {
				const value = cellOf(column, from + i, c + 1);
				if (value !== null) cells[column.id] = value;
			}
			return { rowId: `row_${String(from + i + 1).padStart(7, "0")}`, cells };
		});
		await apply([{ op: "rows.insert", rows: part, place: { after: null, before: null } }]);
		progress(from + part.length);
	}
}
