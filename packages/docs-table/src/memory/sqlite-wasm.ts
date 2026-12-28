/** The official build of SQLite for the browser. Only for development: nothing that is shipped may import this file. */
import type { PreparedStatement } from "@sqlite.org/sqlite-wasm";
import type { SqlRow } from "../engine/index.ts";
import { type MemoryDatabase, nestedTransactions } from "./storage.ts";

/** Loads SQLite once; every call of the result opens an empty database. */
export async function loadSqlite(): Promise<() => MemoryDatabase> {
	const { default: init } = await import("@sqlite.org/sqlite-wasm");
	const sqlite = await init();
	return () => {
		const db = new sqlite.oo1.DB(":memory:", "c");
		const statements = new Map<string, PreparedStatement>();
		const prepared = (sql: string): PreparedStatement => {
			let statement = statements.get(sql);
			if (!statement) {
				if (statements.size > 500) {
					for (const old of statements.values()) old.finalize();
					statements.clear();
				}
				statements.set(sql, (statement = db.prepare(sql)));
			}
			return statement;
		};
		return {
			exec(sql, ...params) {
				const statement = prepared(sql);
				const rows: SqlRow[] = [];
				try {
					if (params.length > 0) statement.bind(params);
					// The names can be others after a change of the columns.
					let names: string[] | undefined;
					while (statement.step()) {
						names ??= statement.getColumnNames([]);
						const values = statement.get([]);
						rows.push(Object.fromEntries(names.map((name, i) => [name, values[i]])) as SqlRow);
					}
				} finally {
					statement.reset(true);
				}
				return rows;
			},
			transaction: nestedTransactions((sql) => void db.exec(sql)),
		};
	};
}
