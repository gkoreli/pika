/** Tables of `@pika/docs-table/memory` on `node:sqlite`, for tests: the production engine, authority, hub, and session. */
import { DatabaseSync } from "node:sqlite";
import { createMemoryTables, type MemoryDatabase, type MemoryTables, nestedTransactions } from "@pika/docs-table/memory";
import { textModule } from "@pika/docs-text";
import type { TableSchema } from "@pika/documents/table";

function openDatabase(): MemoryDatabase {
	const raw = new DatabaseSync(":memory:");
	return {
		exec: (sql, ...params) => raw.prepare(sql).all(...params) as ReturnType<MemoryDatabase["exec"]>,
		transaction: nestedTransactions((sql) => raw.exec(sql)),
	};
}

export const TABLE = "doc_table";
export const memoryTables = (schema: TableSchema): Promise<MemoryTables> =>
	createMemoryTables({ text: textModule, openDatabase, tables: [{ id: TABLE, title: "Tasks", schema }] });
