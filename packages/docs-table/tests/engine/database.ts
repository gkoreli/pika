/** The engine on `node:sqlite`, as in a Durable Object: nested transactions, and every statement kept prepared. */
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { SqlRow, TableSql } from "../../src/engine/index.ts";

export function openDatabase(path = ":memory:"): TableSql & { raw: DatabaseSync } {
	const raw = new DatabaseSync(path);
	raw.exec("PRAGMA journal_mode = WAL");
	let statements = new Map<string, StatementSync>();
	let depth = 0;
	return {
		raw,
		exec(sql, ...params) {
			// The limits of a Durable Object.
			if (params.length > 100) throw new Error(`${params.length} parameters`);
			if (sql.length > 100_000) throw new Error(`a statement of ${sql.length} characters`);
			for (const param of params) if (typeof param === "string" && param.length > 2_000_000) throw new Error("a value over 2 MB");
			let statement = statements.get(sql);
			if (!statement) {
				if (statements.size > 500) statements = new Map();
				statements.set(sql, (statement = raw.prepare(sql)));
			}
			return statement.all(...params) as SqlRow[];
		},
		transaction(run) {
			const name = `s${depth}`;
			raw.exec(depth === 0 ? "BEGIN" : `SAVEPOINT ${name}`);
			depth++;
			try {
				const result = run();
				depth--;
				raw.exec(depth === 0 ? "COMMIT" : `RELEASE ${name}`);
				return result;
			} catch (error) {
				depth--;
				raw.exec(depth === 0 ? "ROLLBACK" : `ROLLBACK TO ${name}; RELEASE ${name}`);
				throw error;
			}
		},
	};
}
