/**
 * Import and export of a CSV file on `node:sqlite`, with the pauses of an import measured one by one: `longest` is how long others wait.
 * Not a Durable Object. Arguments: rows, columns.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import type { CsvColumnTarget, TableColumn } from "@pika/documents/table";
import { createTestModule } from "@pika/documents/testing";
import { TableAuthority } from "../src/host/index.ts";
import { previewCsv } from "../src/index.ts";
import { createDatabaseStorage } from "../src/memory/storage.ts";
import { openDatabase } from "../tests/engine/database.ts";

const ROWS = Number(process.argv[2] ?? 100_000);
const COLUMNS = Number(process.argv[3] ?? 10);
const directory = mkdtempSync(join(tmpdir(), "docs-table-csv-"));
const open = (name: string) => openDatabase(join(directory, name));
const ms = (value: number) => `${value.toFixed(value < 10 ? 1 : 0)} ms`;
const megabytes = (bytes: number) => `${(bytes / 1e6).toFixed(1)} MB`;

let resumed = 0;
let pieces: number[] = [];
function host(name: string, seed?: { rows: number; columns: number }): TableAuthority {
	const db = open(name);
	const settings = {
		// The test database takes bytes as well.
		storage: createDatabaseStorage(db as never), sql: db, pages: createTestModule(), now: Date.now, emit: () => {},
		pause: async () => {
			pieces.push(performance.now() - resumed);
			await new Promise((resolve) => setTimeout(resolve, 0));
			resumed = performance.now();
		},
	};
	return TableAuthority.create(settings, { id: `doc_${name}`, title: name, ...(seed && { seed }) });
}
/** Runs `next` until it is done; the longest call is how long others wait. */
function each<T>(iterator: Iterator<T>, take: (value: T) => void): string {
	let [total, longest, count] = [0, 0, 0];
	for (;;) {
		const start = performance.now();
		const { done, value } = iterator.next();
		const time = performance.now() - start;
		total += time;
		longest = Math.max(longest, time);
		if (done) return `${ms(total)} in ${count} pieces, longest ${ms(longest)}`;
		count++;
		take(value);
	}
}

console.log(`node:sqlite, node ${process.version}, ${ROWS} rows x ${COLUMNS} columns, load ${loadavg()[0]!.toFixed(1)}`);
const source = host("source", { rows: ROWS, columns: COLUMNS });
const file: Uint8Array[] = [];
let start = performance.now();
const reader = source.reads.openExport({});
console.log(`export, open         ${ms(performance.now() - start)}`);
console.log(`export               ${each(reader, (piece) => file.push(piece))}`);
const bytes = Buffer.concat(file);
start = performance.now();
const counted = source.reads.inspectExport({});
console.log(`inspect export       ${ms(performance.now() - start)}, ${counted.rows} rows, file ${megabytes(bytes.byteLength)}`);

// A whole column is written while the export goes on.
const columnId = source.reads.schema.columns[0]!.id;
const whole = source.reads.openQuery("w", { query: { definition: {} }, windows: [] });
let changed = false;
console.log(`export, 1 column cleared after the first piece: ${each(source.reads.openExport({}), () => {
	if (changed) return;
	changed = true;
	source.edit({ changeId: "chg_clear", client: { queries: new Map([["w", whole.query]]) }, ops: [{ op: "range.clear", range: { queryId: "w", revision: whole.query.revision, from: 0, to: ROWS, columnIds: [columnId] } }] });
})}`);
whole.query.close();

start = performance.now();
const { format } = previewCsv(bytes.subarray(0, 1024 * 1024));
console.log(`preview              ${ms(performance.now() - start)}`);
/** The columns of the source, so that every type is read. */
const columns = source.reads.schema.columns.map((column): CsvColumnTarget => ({ to: "new", column: column as TableColumn }));
const target = host("target");
start = performance.now();
let chunks = 0;
for (let at = 0; at < bytes.byteLength; at += 1024 * 1024) target.imports.receive("imp_perf", chunks++, bytes.subarray(at, at + 1024 * 1024));
console.log(`upload               ${ms(performance.now() - start)} in ${chunks} chunks`);
// Two open queries on it, one of them sorted by text, as others have.
const sorted = target.reads.openQuery("q", { query: { definition: { sorts: [{ columnId: target.reads.schema.primaryColumnId, direction: "asc" }] } }, windows: [{ from: 0, to: 100 }] });
globalThis.gc?.();
let peak = 0;
const watch = setInterval(() => (peak = Math.max(peak, process.memoryUsage().heapUsed)), 5);
const heap = process.memoryUsage().heapUsed;
pieces = [];
start = resumed = performance.now();
const result = await target.imports.commit("imp_perf", { chunks, bytes: bytes.byteLength, format: { ...format, header: true }, columns, invalid: "refuse" });
const total = performance.now() - start;
clearInterval(watch);
if (result.rows !== ROWS || target.reads.rowCount !== ROWS) throw new Error(`${result.rows} rows`);
const ordered = [...pieces].sort((a, b) => a - b);
// Each deleted chunk ends a step; the first of these steps also has the change that makes the rows visible.
const change = pieces[pieces.length - chunks]!;
console.log(`import               ${ms(total)} in ${pieces.length} steps: median ${ms(ordered[ordered.length >> 1]!)}, 99% ${ms(ordered[Math.floor(ordered.length * 0.99)]!)}, longest ${ms(ordered.at(-1)!)}; the change itself ${ms(change)}`);
console.log(`heap during import   ${megabytes(heap)} -> at most ${megabytes(peak)}, seen between the steps`);
start = performance.now();
sorted.query.others();
console.log(`open sorted query    ${ms(performance.now() - start)}`);
sorted.query.close();
start = performance.now();
await target.imports.cancel("imp_perf");
console.log(`cancel afterwards    ${ms(performance.now() - start)}, blocked for all of it`);
if (target.reads.rowCount !== 0) throw new Error("rows are left");
rmSync(directory, { recursive: true });
