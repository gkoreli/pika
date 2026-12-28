/**
 * Rows of a change that is too large for one step. They are stored beforehand, in small steps with other edits between them, as rows that
 * nobody sees: `gone` has a number above all changes. The change itself then only has to say that they are there.
 */
import { type Author, DocumentError, newId } from "@pika/documents";
import { TABLE_LIMITS, type TableColumn } from "@pika/documents/table";
import { rowHash } from "./change.ts";
import { keyBehind, keysBetween } from "./ord.ts";
import type { SqlParam } from "./sql.ts";
import { STAGED, type Store } from "./store.ts";

export const markerOf = (stage: number): number => STAGED + stage;

export class Stage {
	readonly id: number;
	/** SQL columns of the new columns, by id. */
	readonly numbers: Record<string, number> = {};
	readonly #store: Store;
	#rows = 0;
	/** All rows come right behind this key, whatever others add at the end meanwhile. */
	#place: string | undefined;

	/** `id`: a number that no other stage has. */
	constructor(store: Store, id: number) {
		this.#store = store;
		this.id = id;
	}
	get rows(): number {
		return this.#rows;
	}
	/** Makes room for the columns that the change will add. Their SQL columns. */
	addColumns(columns: readonly TableColumn[]): number[] {
		let numbers: number[];
		try {
			numbers = this.#store.db.transaction(() => this.#store.reserveColumns(columns, markerOf(this.id)));
		} catch (error) {
			this.#store.reload();
			throw error;
		}
		for (const [i, { id }] of columns.entries()) this.numbers[id] = numbers[i]!;
		return numbers;
	}
	/** The SQL column of one that is there already. */
	numberOf(columnId: string): number {
		const placed = this.#store.columnById(columnId);
		if (!placed) throw new DocumentError("address_not_found", `There is no column ${columnId}`);
		return placed.n;
	}
	/** Cells by SQL column. At the end of the table, in the order given. */
	add(rows: readonly ReadonlyMap<number, SqlParam>[], author: Author, at: number): void {
		if (rows.length === 0) return;
		const store = this.#store;
		const { db } = store;
		if (store.rowCount + this.#rows + rows.length > TABLE_LIMITS.rows) throw new DocumentError("too_large", `A table has at most ${TABLE_LIMITS.rows} rows`, { limit: TABLE_LIMITS.rows });
		db.transaction(() => {
			const place = this.#place ?? keysBetween(db.first<{ ord: string | null }>("SELECT max(ord) AS ord FROM tbl_rows")!.ord, null, 1)[0]!;
			const { n: by } = store.author(author);
			const columns = [...new Set(rows.flatMap((cells) => [...cells.keys()]))];
			if (store.droppedAmong(columns).length > 0) throw new DocumentError("conflict", "A column of the table was deleted meanwhile");
			const sql = `INSERT INTO tbl_rows (rid, ord, born, gone, made_at, made_by, edit_at, edit_by${columns.map((n) => `, c${n}`).join("")})
				VALUES (?, ?, 0, ?, ?, ?, ?, ?${", ?".repeat(columns.length)}) RETURNING id`;
			const marker = markerOf(this.id);
			const ids = rows.map((cells, i) => db.first<{ id: number }>(sql, newId("row"), keyBehind(place, this.#rows + i), marker, at, by, at, by, ...columns.map((n) => cells.get(n) ?? null))!.id);
			const derived = store.derivedNumbers;
			store.follow(derived, ids, (c, i) => rows[i]!.get(derived[c]!) ?? null);
			// As the log of the change will have them.
			for (let from = 0; from < ids.length; from += 1_000) {
				const part = ids.slice(from, from + 1_000).map((id, i) => [id, rowHash(rows[from + i]!)]);
				db.run("INSERT INTO tbl_staged (stage, first, last, rows) VALUES (?, ?, ?, ?)", this.id, ids[from]!, part.at(-1)![0]!, JSON.stringify(part));
			}
			this.#place = place;
		});
		this.#rows += rows.length;
	}
	/** Forgets rows and columns, also those of an earlier process. One step of many: true when there is more to do. */
	discard(): boolean {
		const { db } = this.#store;
		const marker = markerOf(this.id);
		return db.transaction(() => {
			const parts = db.all<{ first: number; last: number }>("SELECT first, last FROM tbl_staged WHERE stage = ? ORDER BY first LIMIT 5", this.id);
			for (const { first, last } of parts) {
				for (const table of ["tbl_fold", "tbl_keys"]) db.run(`DELETE FROM ${table} WHERE id IN (SELECT id FROM tbl_rows WHERE id BETWEEN ? AND ? AND gone = ?)`, first, last, marker);
				db.run("DELETE FROM tbl_rows WHERE id BETWEEN ? AND ? AND gone = ?", first, last, marker);
				db.run("DELETE FROM tbl_staged WHERE stage = ? AND first = ?", this.id, first);
			}
			if (parts.length > 0) return true;
			this.#store.releaseColumns(marker);
			return false;
		});
	}
}
