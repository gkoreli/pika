/** Which cells others changed since the agent read the table. What the change that is being made wrote itself does not count. */
import { DocumentError } from "@pika/documents";
import { type CellValue, type TableColumn } from "@pika/documents/table";
import { cellKey, eachCellBefore } from "./log.ts";
import { chunks, type SqlParam } from "./sql.ts";
import type { SchemaState, Store } from "./store.ts";
import { decode } from "./values.ts";
import type { Versions } from "./versions.ts";

export interface Question {
	/** Internal id. */
	row: number;
	columnIds: readonly string[];
	since: number;
}
/** Changed cells of one question by column, with the value that others left. `rewritten`: the present change left another one, `written`. */
export type ChangedCells = Map<string, { column: TableColumn; current: CellValue; rewritten: boolean; written: CellValue }>;

interface Cell {
	question: number;
	row: number;
	columnId: string;
	/** The last change the agent knows. */
	seq: number;
	/** Values at `seq`, and before the first write of the present change. Undefined: as they are now. */
	known?: SqlParam;
	left?: SqlParam;
	converted: boolean;
	/** The same cell, asked about again. */
	next?: Cell;
}

export class Since {
	readonly #store: Store;
	readonly #versions: Versions;
	/** Of one call: the revisions it names. */
	readonly #seqs = new Map<number, number | DocumentError>();
	readonly #schemas = new Map<number, SchemaState>();

	constructor(store: Store, versions: Versions) {
		this.#store = store;
		this.#versions = versions;
	}
	/** The last change of a revision. Throws when it is not known, or when the history after it is not complete. */
	seqOf(revision: number): number {
		let seq = this.#seqs.get(revision);
		if (seq === undefined) this.#seqs.set(revision, (seq = this.#find(revision)));
		if (seq instanceof DocumentError) throw seq;
		return seq;
	}
	#find(revision: number): number | DocumentError {
		const seq = typeof revision === "number" ? this.#versions.seqAt(revision) : undefined;
		if (seq === undefined) return new DocumentError("invalid_request", `The table never had a revision ${JSON.stringify(revision)}`);
		return seq === "gone" ? new DocumentError("conflict", "The history back to this revision is gone; read the table again", { reason: "history_gone" }) : seq;
	}

	/** One entry per question, undefined when nothing changed. `newRows`: whether cells of rows that were added since count as changed. Every `since` was checked with `seqOf`. */
	changed(questions: readonly Question[], newRows: boolean): (ChangedCells | undefined)[] {
		const store = this.#store;
		const { db, open } = store;
		if (open === undefined) throw new Error("there is no change that writes");
		const found: (ChangedCells | undefined)[] = questions.map(() => undefined);
		// The schema as others left it.
		const base = this.#versions.schemaAt(open - 1);
		const columns = new Map(base.schema.columns.map((column) => [column.id, { column, n: base.numbers[column.id]! }]));
		const changedAt = store.columnsChangedAt();
		const moved = store.meta<number>("structure") ?? 0;

		const cells = new Map<number, Cell>();
		let oldest = open;
		for (const [question, { row, columnIds, since }] of questions.entries()) {
			const seq = this.seqOf(since);
			for (const columnId of columnIds) {
				const placed = columns.get(columnId);
				// Added by the present change.
				if (!placed) continue;
				const converted = this.#numberAt(seq, columnId) !== placed.n;
				if (!converted && changedAt.get(placed.n)! <= seq && moved <= seq) continue;
				const key = cellKey(row, placed.n);
				const next = cells.get(key);
				cells.set(key, { question, row, columnId, seq, converted: converted && this.#numberAt(seq, columnId) !== undefined, ...(converted && { known: null }), ...(next && { next }) });
				oldest = Math.min(oldest, seq);
			}
		}
		if (cells.size === 0) return found;

		let missing = cells.size;
		eachCellBefore(db, oldest + 1, (seq, row, col, before) => {
			const first = cells.get(cellKey(row, col));
			if (!first || first.left !== undefined) return false;
			for (let cell: Cell | undefined = first; cell; cell = cell.next) {
				if (seq > cell.seq && cell.known === undefined) cell.known = before;
				if (seq === open) cell.left = before;
			}
			return seq === open && --missing === 0;
		});

		const numbers = [...new Set([...cells.values()].map((cell) => columns.get(cell.columnId)!.n))];
		const rows = new Map<number, Record<string, SqlParam>>();
		for (const part of chunks([...new Set([...cells.values()].map((cell) => cell.row))], 1_000)) {
			const sql = `SELECT id, born, ${numbers.map((n) => `c${n}`).join(", ")} FROM tbl_rows WHERE id IN (SELECT value FROM json_each(?))`;
			for (const row of db.all<Record<string, SqlParam>>(sql, JSON.stringify(part))) rows.set(row.id as number, row);
		}
		const all: Cell[] = [];
		for (let cell of cells.values()) for (; cell; cell = cell.next!) all.push(cell);
		for (const { question, row, columnId, seq, known, left, converted } of all) {
			const raw = rows.get(row)!;
			const born = raw.born as number;
			if (born === open || (born > seq && !newRows)) continue;
			const { column, n } = columns.get(columnId)!;
			const value = left === undefined ? raw[`c${n}`]! : left;
			// A row that did not exist had empty cells.
			const old = born > seq ? null : known === undefined ? value : known;
			if (!converted && old === value) continue;
			found[question] ??= new Map();
			found[question].set(columnId, { column, current: decode(column.type, value), rewritten: left !== undefined && left !== raw[`c${n}`], written: decode(column.type, raw[`c${n}`]!) });
		}
		return found;
	}
	#numberAt(seq: number, columnId: string): number | undefined {
		let state = this.#schemas.get(seq);
		if (!state) this.#schemas.set(seq, (state = this.#versions.schemaAt(seq)));
		return state.numbers[columnId];
	}
}
