/** A table in the engine and the same one as plain arrays, and a client that knows only the messages. */
import type { Author } from "@pika/documents";
import type {
	CellValue, ColumnId, GroupHeader, QueryDefinition, RowPlace, TableColumn, TableQueryInput, TableServerMessage, WireRow, WireRowPatch,
} from "@pika/documents/table";
import { expect } from "vitest";
import { type LiveQuery, TableEngine } from "../../src/engine/index.ts";
import { randomFrom } from "../../src/engine/seed.ts";
import { validateCell } from "../../src/index.ts";
import { openDatabase } from "./database.ts";
import type { PlainRow } from "./naive.ts";

export const OWNER: Author = { kind: "owner" };
export const PI: Author = { kind: "agent", agent: { sessionId: "ses_pi", name: "Pi" } };
export const ADA: Author = { kind: "agent", agent: { sessionId: "ses_ada", name: "Áda 张" } };
export const START = Date.UTC(2026, 2, 28, 22, 30);
const option = (id: string, name: string) => ({ id, name, color: "gray" });
const OPTIONS = [option("opt_todo", "To do"), option("opt_doing", "Döing"), option("opt_done", "完成"), option("opt_later", "later")];
export const COLUMNS: TableColumn[] = [
	{ id: "col_name", name: "Name", type: "text", options: {} },
	{ id: "col_num", name: "Number", type: "number", options: { format: "thousands", unit: "kg" } },
	{ id: "col_sel", name: "Status", type: "select", options: { options: OPTIONS } },
	{ id: "col_multi", name: "Tags", type: "multi_select", options: { options: OPTIONS } },
	{ id: "col_date", name: "Due", type: "date", options: {} },
	{ id: "col_check", name: "Done", type: "checkbox", options: {} },
	{ id: "col_link", name: "Link", type: "link", options: {} },
	{ id: "col_file", name: "Files", type: "file", options: {} },
	{ id: "col_made", name: "Created", type: "created_time", options: {} },
	{ id: "col_madeby", name: "Creator", type: "created_by", options: {} },
	{ id: "col_edit", name: "Edited", type: "edited_time", options: {} },
	{ id: "col_editby", name: "Editor", type: "edited_by", options: {} },
	{ id: "col_odd", name: "Formula", type: "formula", options: { source: "1+1" } },
];
export const EDITABLE = COLUMNS.slice(0, 8);
const TEXTS = ["", "Zürich", "zurich", "ZÜRICH", "École", "ecole", "北京", "上海", "阿姨", "张三", "a", "A", "ä", "b%_", "ﬁne", "Ａ１", "😀", "！", "Straße", "line\nbreak", "北京 meeting", "010"];
const DAYS = ["2026-03-27", "2026-03-28", "2026-03-29", "2026-04-01", "2025-12-31", "0001-01-01"];

export class Random {
	readonly next: () => number;
	constructor(seed: number) {
		this.next = randomFrom(seed);
	}
	int(n: number): number {
		return Math.floor(this.next() * n);
	}
	chance(p: number): boolean {
		return this.next() < p;
	}
	pick<T>(list: readonly T[]): T {
		return list[this.int(list.length)]!;
	}
	some<T>(list: readonly T[], most: number): T[] {
		const picked = new Set<T>();
		for (let i = 1 + this.int(most); i > 0; i--) if (list.length > 0) picked.add(this.pick(list));
		return [...picked];
	}
	value(type: string): CellValue {
		if (this.chance(0.2)) return null;
		switch (type) {
			case "text": return this.pick(TEXTS);
			case "number": return this.pick([0, 1, 1, 2, -5, 1234, 1234.5, 0.1 + 0.2, 1e21, 1.2345678901234567e19, 5e-324, 0.1]);
			case "select": return this.pick(OPTIONS).id;
			case "multi_select": return this.some(OPTIONS, 3).map((o) => o.id);
			case "date": {
				const day = this.pick(DAYS);
				return this.chance(0.6) ? { start: day } : this.chance(0.5) ? { start: `${day}T09:30` } : { start: day, end: "2027-01-01" };
			}
			case "checkbox": return this.chance(0.5);
			case "link": return { url: `https://${this.pick(["a.org", "b.org/x"])}`, ...(this.chance(0.6) && { title: this.pick(TEXTS.slice(1)).replace("\n", " ") }) };
			case "file": return this.some(["a.png", "Übersicht.pdf", "报告.pdf"], 2).map((name) => ({ id: "a".repeat(64), mimeType: "image/png", size: 1, name }));
			default: throw new Error(type);
		}
	}
	cells(most = 4): Record<ColumnId, CellValue> {
		return Object.fromEntries(this.some(EDITABLE, most).map((column) => [column.id, this.value(column.type)]));
	}
}

export class Client {
	ids: string[] = [];
	rows = new Map<string, WireRow>();
	groups: GroupHeader[] | undefined;
	revision = "";
	total = 0;
	last: TableServerMessage | undefined;
	summaries: unknown;
	waiting = 0;
	spliced = 0;
	readonly query: LiveQuery;
	readonly input: TableQueryInput & { definition: QueryDefinition };

	constructor(world: World, q: string, input: TableQueryInput & { definition: QueryDefinition }, more: { held?: boolean; from?: string } = {}) {
		this.input = input;
		this.revision = more.from ?? "";
		const { query, message } = world.engine.openQuery(q, { query: input, windows: [{ from: 0, to: 500 }], ...more });
		this.query = query;
		this.receive([message]);
	}
	receive(messages: readonly TableServerMessage[]): void {
		for (const message of messages) {
			this.last = message;
			if (message.t === "table.revision") {
				const spliced = message.change?.spliced;
				if (message.change) expect(message.change.from).toBe(this.revision);
				if (spliced) {
					this.spliced++;
					this.#splice(spliced, message.groups);
				} else this.ids = new Array(message.total).fill("?");
				for (const window of message.windows) {
					for (const [i, row] of window.rows.entries()) {
						this.ids[window.from + i] = row.id;
						this.rows.set(row.id, row);
					}
				}
				expect(this.ids).not.toContain("?");
				expect(this.ids.length).toBe(message.total);
				this.revision = message.revision;
				this.groups = message.groups;
				this.summaries = message.summaries;
				this.waiting = message.waiting.count;
				this.total = message.total;
			} else if (message.t === "table.patch") {
				expect(message.revision).toBe(this.revision);
				for (const patch of message.rows) this.#patch(patch);
				if (message.summaries) this.summaries = message.summaries;
				if (message.groups) this.groups = message.groups;
			} else if (message.t === "table.waiting") this.waiting = message.waiting.count;
		}
	}
	#splice(spliced: { index: number; removed: number; inserted: number; groupKey?: string }[], next: GroupHeader[] | undefined): void {
		if (!this.groups) {
			for (const s of spliced) this.ids.splice(s.index, s.removed, ...new Array(s.inserted).fill("?"));
			return;
		}
		const lists = new Map(this.groups.map((g) => [g.key, this.ids.slice(g.from, g.from + g.count)]));
		for (const s of spliced) {
			if (!lists.has(s.groupKey!)) lists.set(s.groupKey!, []);
			lists.get(s.groupKey!)!.splice(s.index, s.removed, ...new Array(s.inserted).fill("?"));
		}
		for (const [key, list] of lists) if (!next!.some((g) => g.key === key)) expect(list).toEqual([]);
		this.ids = next!.flatMap((g) => {
			expect(lists.get(g.key)?.length ?? 0).toBe(g.count);
			return lists.get(g.key) ?? [];
		});
	}
	#patch({ id, cells, marks, moved, deleted, insertedBy, hasPage }: WireRowPatch): void {
		const old = this.rows.get(id)!;
		const merge = (a: object | undefined, b: object | undefined) => Object.fromEntries(Object.entries({ ...a, ...b }).filter(([, v]) => v !== null));
		const next: Record<string, unknown> = { ...old, cells: merge(old.cells, cells), marks: merge(old.marks, marks) };
		if (Object.keys(next.marks as object).length === 0) delete next.marks;
		for (const [key, value] of Object.entries({ moved, deleted, insertedBy, hasPage })) if (value !== undefined) value ? (next[key] = value) : delete next[key];
		this.rows.set(id, next as unknown as WireRow);
	}
	shown(): WireRow[] {
		return this.ids.map((id) => this.rows.get(id)!);
	}
	apply(more: { keep?: { rowIds: string[]; groupKey?: string }[]; pin?: string } = {}): void {
		this.receive(this.query.apply({ revision: this.revision, windows: [{ from: 0, to: 500 }], ...more }));
	}
}

export class World {
	readonly random: Random;
	readonly sql = openDatabase();
	now = START;
	readonly engine: TableEngine;
	rows: PlainRow[] = [];
	columns = COLUMNS;
	#rowCount = 0;
	#changes = 0;

	constructor(seed: number, columns = COLUMNS) {
		this.random = new Random(seed);
		this.columns = columns;
		this.engine = new TableEngine(this.sql, { now: () => this.now });
		this.engine.create({ changeId: "create", author: OWNER }, {
			revision: 1, columns, primaryColumnId: columns[0]!.id, views: [{ id: "viw_table", name: "Table", type: "table", columns: [] }],
		});
	}
	newRowId(): string {
		return `row_${++this.#rowCount}`;
	}
	newChangeId(): string {
		return `chg_${++this.#changes}`;
	}
	#stored(columnId: string, value: CellValue): CellValue {
		const result = validateCell(this.columns.find((c) => c.id === columnId)!, value);
		if (!result.ok) throw new Error(result.refusal.message);
		return result.value;
	}
	set(row: PlainRow, cells: Record<string, CellValue>, author: Author): void {
		let changed = false;
		for (const [id, given] of Object.entries(cells)) {
			const value = this.#stored(id, given);
			if (JSON.stringify(row.cells[id] ?? null) === JSON.stringify(value)) continue;
			changed = true;
			if (value === null) delete row.cells[id];
			else row.cells[id] = value;
		}
		if (changed) this.edited(row, author);
	}
	edited(row: PlainRow, author: Author): void {
		row.cells.col_edit = this.now;
		row.cells.col_editby = author as never;
	}
	make(rowId: string, cells: Record<string, CellValue>, author: Author): PlainRow {
		const row: PlainRow = { id: rowId, cells: { col_made: this.now, col_madeby: author as never } };
		this.set(row, cells, author);
		this.edited(row, author);
		return row;
	}
	put(rows: PlainRow[], place: RowPlace): void {
		const ids = new Set(rows.map((row) => row.id));
		const at = (id: string | null) => this.rows.findIndex((row) => row.id === id);
		let index = this.rows.length;
		if (place === "start") index = 0;
		else if (at(place.after) >= 0) index = at(place.after) + 1;
		else if (at(place.before) >= 0) index = at(place.before);
		// The place among the rows that stay.
		index -= this.rows.slice(0, index).filter((row) => ids.has(row.id)).length;
		this.rows = this.rows.filter((row) => !ids.has(row.id));
		this.rows.splice(index, 0, ...rows);
	}
	copy(): PlainRow[] {
		return structuredClone(this.rows);
	}
	byId(id: string): PlainRow {
		return this.rows.find((row) => row.id === id)!;
	}
}
