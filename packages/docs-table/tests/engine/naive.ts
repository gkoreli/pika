/** The rules of filters, sorts, groups, and summaries once more, over plain arrays: what the SQL of the engine must agree with. */
import type { Author, JsonValue } from "@pika/documents";
import {
	authorKey, type CellValue, type DateValue, type FileValue, type FilterNode, isFilterGroup, type LinkValue, type QueryDefinition, type SelectOption, type SummaryKind, type TableColumn,
	type TableQueryInput,
} from "@pika/documents/table";
import { cellToText, compareCells, foldText, formatCell, groupOf, sortKeyOf, wallClock } from "../../src/index.ts";

export interface PlainRow {
	id: string;
	cells: Record<string, CellValue>;
}
const optionsOf = (column: TableColumn) => (column.options as { options: SelectOption[] }).options;
const cellOf = (row: PlainRow, id: string): CellValue => row.cells[id] ?? null;

function textsOf(column: TableColumn, value: CellValue): string[] {
	if (value === null) return [];
	if (column.type === "link") return [(value as LinkValue).url, (value as LinkValue).title ?? []].flat().map(foldText);
	if (column.type === "file") return (value as FileValue[]).map((file) => foldText(file.name));
	return [foldText(value as string)];
}
/** Undefined: the condition cannot be applied and counts as absent. */
function matches(columns: TableColumn[], node: FilterNode, row: PlainRow, today: string, zone: string): boolean | undefined {
	if (isFilterGroup(node)) {
		const results = node.filters.map((child) => matches(columns, child, row, today, zone)).filter((result) => result !== undefined);
		if (results.length === 0) return undefined;
		return node.op === "and" ? results.every(Boolean) : results.some(Boolean);
	}
	const column = columns.find((c) => c.id === node.columnId);
	if (!column || column.type !== node.type) return undefined;
	const value = cellOf(row, column.id);
	const operand = node.value as JsonValue;
	if (node.op === "is_empty") return value === null;
	if (node.op === "is_not_empty") return value !== null;
	switch (column.type) {
		case "text": case "link": case "file": {
			if (typeof operand !== "string" || operand === "") return undefined;
			const [texts, wanted] = [textsOf(column, value), foldText(operand)];
			switch (node.op) {
				case "is": return texts.includes(wanted);
				case "is_not": return !texts.includes(wanted);
				case "contains": return texts.some((text) => text.includes(wanted));
				case "not_contains": return !texts.some((text) => text.includes(wanted));
				case "starts_with": return texts.some((text) => text.startsWith(wanted));
				case "ends_with": return texts.some((text) => text.endsWith(wanted));
			}
			return undefined;
		}
		case "number": {
			if (typeof operand !== "number") return undefined;
			const n = value as number;
			if (node.op === "ne") return value === null || n !== operand;
			if (value === null) return false;
			return { eq: n === operand, lt: n < operand, lte: n <= operand, gt: n > operand, gte: n >= operand }[node.op as "eq"];
		}
		case "checkbox":
			return typeof operand === "boolean" ? (value === true) === operand : undefined;
		case "date": case "created_time": case "edited_time": {
			const relative = typeof operand === "object" && operand !== null ? (operand as { daysFromToday: number }).daysFromToday : undefined;
			const day = relative === undefined ? operand : new Date(Date.parse(today) + relative * 86_400_000).toISOString().slice(0, 10);
			if (typeof day !== "string") return undefined;
			if (value === null) return node.op === "is_not";
			const own = column.type === "date" ? (value as DateValue).start.slice(0, 10) : wallClock(value as number, zone).slice(0, 10);
			return { is: own === day, is_not: own !== day, before: own < day, after: own > day, on_or_before: own <= day, on_or_after: own >= day }[node.op as "is"];
		}
		default: {
			if (!Array.isArray(operand) || operand.length === 0) return undefined;
			const own = value === null ? [] : column.type === "multi_select" ? (value as string[]) : [column.type === "select" ? (value as string) : authorKey(value as unknown as Author)];
			if (node.op === "all_of") return value !== null && operand.every((id) => own.includes(id as string));
			const any = own.some((id) => operand.includes(id));
			return node.op === "any_of" ? any : !any;
		}
	}
}
function found(columns: TableColumn[], row: PlainRow, search: string, zone: string): boolean {
	const wanted = foldText(search);
	return columns.some((column) => {
		const value = cellOf(row, column.id);
		if (value === null || column.type === "checkbox" || column.type === "formula") return false;
		if (column.type === "multi_select") return (value as string[]).some((id) => foldText(optionsOf(column).find((o) => o.id === id)!.name).includes(wanted));
		const texts = column.type === "number" ? [cellToText(column, value), formatCell(column, value)] : ["link", "file"].includes(column.type) ? textsOf(column, value) : [formatCell(column, value, { timeZone: zone })];
		return texts.some((text) => foldText(text).includes(wanted));
	});
}
export function summarize(column: TableColumn, kind: SummaryKind, rows: PlainRow[]): CellValue {
	const values = rows.map((row) => cellOf(row, column.id)).filter((value) => value !== null);
	switch (kind) {
		case "count": return rows.length;
		case "filled": return values.length;
		case "empty": return rows.length - values.length;
		case "sum": return values.length === 0 ? null : (values as number[]).reduce((a, b) => a + b, 0);
		case "average": return values.length === 0 ? null : (values as number[]).reduce((a, b) => a + b, 0) / values.length;
		default: {
			const sorted = [...values].sort((a, b) => compareCells(column, a, b));
			return (kind === "min" ? sorted[0] : sorted.at(-1)) ?? null;
		}
	}
}

export interface Expected {
	ids: string[];
	groups?: { key: string; count: number; from: number }[];
	rows: PlainRow[];
}
/** `rows` are in their manual order. */
export function compute(columns: TableColumn[], rows: PlainRow[], input: TableQueryInput & { definition: QueryDefinition }, now: number): Expected {
	const { definition, search, quickFilter, quickSorts, timeZone = "UTC" } = input;
	const today = wallClock(now, timeZone).slice(0, 10);
	const kept = rows.filter((row) => [definition.filter, quickFilter].every((node) => !node || matches(columns, node, row, today, timeZone) !== false) && (!search || found(columns, row, search, timeZone)));
	const sorts = (quickSorts ?? definition.sorts ?? []).map(({ columnId, direction }) => ({ column: columns.find((c) => c.id === columnId)!, direction }));
	const order = new Map(rows.map((row, i) => [row, i]));
	const compare = (a: PlainRow, b: PlainRow) => {
		for (const { column, direction } of sorts) {
			const result = compareCells(column, cellOf(a, column.id), cellOf(b, column.id), direction);
			if (result !== 0) return result;
		}
		return order.get(a)! - order.get(b)!;
	};
	kept.sort(compare);
	const { group } = definition;
	if (!group) return { ids: kept.map((row) => row.id), rows: kept };
	const column = columns.find((c) => c.id === group.columnId)!;
	const groups = new Map<string, { value: CellValue; rows: PlainRow[] }>();
	if (group.showEmptyGroups && column.type === "select") {
		for (const { id } of optionsOf(column)) groups.set(`=${id}`, { value: id, rows: [] });
		groups.set("", { value: null, rows: [] });
	}
	for (const row of kept) {
		const { key, value } = groupOf(column, cellOf(row, column.id), timeZone)!;
		if (!groups.has(key)) groups.set(key, { value, rows: [] });
		groups.get(key)!.rows.push(row);
	}
	const rank = (value: CellValue) => (["created_time", "edited_time"].includes(column.type) && value !== null ? (value as DateValue).start : sortKeyOf(column, value));
	const sorted = [...groups].sort(([, a], [, b]) => {
		if (a.value === null || b.value === null) return a.value === b.value ? 0 : a.value === null ? 1 : -1;
		const [x, y] = [rank(a.value)!, rank(b.value)!];
		const result = typeof x === "number" ? x - (y as number) : compareCells({ type: "text", options: {} }, null, null) || (Buffer.compare(Buffer.from(String(x)), Buffer.from(String(y))));
		return group.direction === "desc" ? -result : result;
	});
	let from = 0;
	return {
		ids: sorted.flatMap(([, { rows: list }]) => list.map((row) => row.id)),
		rows: sorted.flatMap(([, { rows: list }]) => list),
		groups: sorted.map(([key, { rows: list }]) => {
			const start = from;
			from += list.length;
			return { key, count: list.length, from: start };
		}),
	};
}
