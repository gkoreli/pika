/** The database as the engine sees it: `SqlStorage` of a Durable Object and `node:sqlite` both fit. */

export type SqlParam = string | number | null;
export type SqlValue = SqlParam | ArrayBuffer | Uint8Array;
export type SqlRow = Record<string, SqlValue>;
export interface TableSql {
	/** Runs one statement; the statement takes effect at the latest when the rows were read to the end. */
	exec(sql: string, ...params: SqlParam[]): Iterable<SqlRow>;
	/** Everything in `run` is stored, or nothing when it throws. Calls can be nested. */
	transaction<T>(run: () => T): T;
}

export class Database {
	readonly sql: TableSql;
	constructor(sql: TableSql) {
		this.sql = sql;
	}
	/** Every row at once, so that no cursor is open while something is written. */
	all<T>(sql: string, ...params: SqlParam[]): T[] {
		return [...this.sql.exec(sql, ...params)] as T[];
	}
	first<T>(sql: string, ...params: SqlParam[]): T | undefined {
		return this.all<T>(sql, ...params)[0];
	}
	run(sql: string, ...params: SqlParam[]): void {
		for (const _ of this.sql.exec(sql, ...params));
	}
	transaction<T>(run: () => T): T {
		return this.sql.transaction(run);
	}
}

/** `a OR b OR …` as a balanced tree: SQLite allows an expression 100 levels, and a plain chain has one per term. */
export function joined(terms: readonly string[], operator: "AND" | "OR"): string {
	if (terms.length === 0) return operator === "AND" ? "1" : "0";
	if (terms.length === 1) return terms[0]!;
	const half = terms.length >> 1;
	return `(${joined(terms.slice(0, half), operator)} ${operator} ${joined(terms.slice(half), operator)})`;
}

export function* chunks<T>(list: readonly T[], size: number): Generator<T[]> {
	for (let i = 0; i < list.length; i += size) yield list.slice(i, i + size);
}

/** True when the value might not come out of `json_each` as it went in: SQLite reads long numbers and NUL its own way. */
export function needsBinding(value: SqlParam): boolean {
	if (value === null) return false;
	if (typeof value === "string") return value.includes("\0");
	if (Number.isSafeInteger(value)) return false;
	const text = String(Math.abs(value));
	return text.includes("e") || text.replace(".", "").replace(/^0+/, "").length > 15;
}
