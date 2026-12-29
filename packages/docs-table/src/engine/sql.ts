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

/**
 * Expands numbered SQLite positional placeholders (`?1`, `?2`, …) to anonymous `?` placeholders
 * with positional arguments in appearance order, preserving quoted string/identifier literals.
 * Used as a fallback when a driver (such as Node 22.19's `node:sqlite`) rejects `?N` with
 * `column index out of range` on positional bindings.
 */
export function rewriteNumberedParams(sql: string, params: readonly SqlParam[]): { sql: string; params: SqlParam[] } {
	const expanded: SqlParam[] = [];
	let out = "";
	let anon = 0;
	let inSingle = false;
	let inDouble = false;
	for (let i = 0; i < sql.length; i++) {
		const ch = sql[i]!;
		if (ch === "'" && !inDouble) {
			inSingle = !inSingle;
			out += ch;
		} else if (ch === '"' && !inSingle) {
			inDouble = !inDouble;
			out += ch;
		} else if (ch === "?" && !inSingle && !inDouble) {
			let j = i + 1;
			while (j < sql.length && sql.charCodeAt(j) >= 48 && sql.charCodeAt(j) <= 57) j++;
			if (j > i + 1) {
				const index = Number(sql.slice(i + 1, j)) - 1;
				expanded.push(params[index]!);
				out += "?";
				i = j - 1;
			} else {
				expanded.push(params[anon++]!);
				out += "?";
			}
		} else {
			out += ch;
		}
	}
	return { sql: out, params: expanded };
}

export class Database {
	readonly sql: TableSql;
	#expandNumbered = false;
	constructor(sql: TableSql) {
		this.sql = sql;
	}
	exec(sql: string, ...params: SqlParam[]): Iterable<SqlRow> {
		if (this.#expandNumbered && params.length > 0 && /\?\d/.test(sql)) {
			const rewritten = rewriteNumberedParams(sql, params);
			return this.sql.exec(rewritten.sql, ...rewritten.params);
		}
		try {
			return this.sql.exec(sql, ...params);
		} catch (error) {
			if (params.length > 0 && /\?\d/.test(sql) && error instanceof Error && /column index out of range/i.test(error.message)) {
				this.#expandNumbered = true;
				const rewritten = rewriteNumberedParams(sql, params);
				return this.sql.exec(rewritten.sql, ...rewritten.params);
			}
			throw error;
		}
	}
	/** Every row at once, so that no cursor is open while something is written. */
	all<T>(sql: string, ...params: SqlParam[]): T[] {
		return [...this.exec(sql, ...params)] as T[];
	}
	first<T>(sql: string, ...params: SqlParam[]): T | undefined {
		return this.all<T>(sql, ...params)[0];
	}
	run(sql: string, ...params: SqlParam[]): void {
		for (const _ of this.exec(sql, ...params));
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
