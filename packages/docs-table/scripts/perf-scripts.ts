/**
 * What one script of an agent costs the engine, in one change, in a table of 100,000 rows and 30 columns, with a query open that is sorted
 * by a column the script writes. On node:sqlite, NOT in a Durable Object. Each case runs in a process of its own, for its peak memory.
 * `edits`: the time in the engine without the time the script needs to make them.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import type { Author } from "@pika/documents";
import type { AgentCell, AgentRowEdit } from "@pika/documents/table";
import { PATCH_LIMITS, SCRIPT_LIMITS, type ScriptRowEdit, TableEngine, type TransactTable } from "../src/engine/index.ts";
import { randomFrom } from "../src/engine/seed.ts";
import { openDatabase } from "../tests/engine/database.ts";

const ROWS = 100_000;
const OWNER: Author = { kind: "owner" };
const PI: Author = { kind: "agent", agent: { sessionId: "s", name: "Pi" } };
/** `since`: `rows` with a revision in place of expected values, after the owner changed a column of all rows. */
type Kind = "patch" | "rows" | "insert" | "since";
const CASES: [Kind, columns: number, sizes: number[]][] = [
	["patch", 1, [1_000, 10_000, 50_000, 100_000]],
	["patch", 3, [1_000, 10_000, 30_000]],
	["rows", 1, [1_000, 5_000, 10_000, 20_000]],
	["rows", 3, [1_000, 5_000, 10_000, 20_000]],
	["insert", 10, [5_000, 10_000, 20_000]],
	["since", 1, [1_000, 10_000]],
];
const LIMITS = { patch: PATCH_LIMITS.cells, rows: SCRIPT_LIMITS.rows, insert: SCRIPT_LIMITS.insertedRows, since: SCRIPT_LIMITS.rows };

function measure(file: string, kind: Kind, size: number, width: number): void {
	const database = openDatabase(file);
	const engine = new TableEngine(database);
	const ask = (sql: string) => Object.values([...database.exec(sql)][0]!)[0] as number;
	const megabytes = () => (ask("PRAGMA page_count") * ask("PRAGMA page_size")) / 1e6;
	const { columns } = engine.schema;
	const [number, text, done] = [1, 6, 4].map((i) => columns[i]!.id) as [string, string, string];
	const random = randomFrom(5);
	const { query } = engine.openQuery("q", { query: { definition: { sorts: [{ columnId: number, direction: "asc" }] } }, windows: [{ from: 0, to: 100 }] });

	let write: (table: TransactTable) => unknown;
	if (kind === "patch") {
		const below = size >= ROWS ? undefined : ask(`SELECT c2 FROM tbl_rows WHERE c2 IS NOT NULL ORDER BY c2 LIMIT 1 OFFSET ${size}`);
		const where = below === undefined ? ("all" as const) : { filter: { column: number, op: "lt", value: below } };
		write = (table) => table.patch([{ where, set: { [number]: 77_777, ...(width > 1 && { [text]: "set by a script 项目", [done]: null }) } }]);
	} else if (kind === "since") {
		const ids = Array.from({ length: size }, (_, i) => `row_${String(i * Math.floor(ROWS / size) + 1).padStart(7, "0")}`);
		const { revision } = engine;
		const whole = engine.openQuery("w", { query: { definition: {} }, windows: [] }).query;
		const range = { queryId: "w", revision: whole.revision, from: 0, to: ROWS, columnIds: [text] };
		if (!engine.edit({ changeId: "bulk", author: OWNER, ops: [{ op: "range.clear", range }], client: { queries: new Map([["w", whole]]) } }).result.ok) throw new Error("not cleared");
		whole.close();
		query.others();
		// One other change of the column that is written makes the check read everything since.
		const rounds = [0, 1].map((round) => ids.map((update, i): ScriptRowEdit => ({ update, cells: { [number]: round * 1e6 + i + 0.25 }, since: revision })));
		engine.edit({ changeId: "touch", author: OWNER, ops: [{ op: "cells.set", rows: [{ rowId: "row_0000002", cells: { [number]: 1 } }] }] });
		write = (table) => {
			// The second time after the undo.
			const since = rounds.length === 2 ? revision : engine.revision;
			table.editRows(rounds.shift()!.map((edit) => ({ ...edit, since }) as ScriptRowEdit));
		};
	} else if (kind === "rows") {
		const edits = (round: number) =>
			engine.rowMessages(Array.from({ length: size }, (_, i) => `row_${String(i * Math.floor(ROWS / size) + 1).padStart(7, "0")}`)).map(({ rowId, row }, i): AgentRowEdit => {
				const now = (id: string) => (row!.cells[id] ?? null) as AgentCell;
				return {
					update: rowId,
					cells: { [number]: round * 1e6 + i + 0.25, ...(width > 1 && { [text]: `computed ${round} ${i}`, [done]: now(done) !== true }) },
					expected: { [number]: now(number), ...(width > 1 && { [text]: now(text), [done]: now(done) }) },
				};
			});
		const rounds = [edits(1)];
		write = (table) => table.editRows(rounds.pop() ?? edits(2));
	} else {
		const names = (n: number, column: number) => ((columns[column]!.options as { options: { name: string }[] }).options[n % 5]!.name);
		const day = (i: number) => `${String((i % 28) + 1).padStart(2, "0")}/0${(i % 9) + 1}/2026`;
		const rows = Array.from({ length: size }, (_, i): AgentCell[] => [
			`Customer ${i} 客户`, `1.234,${String(Math.floor(random() * 100)).padStart(2, "0")}`, names(i, 2), day(i), i % 2 ? "yes" : "", names(i, 5), `note ${i} about the project`, `https://example.com/${i}`, String(i), `text ${i}`,
		]);
		write = (table) => table.insertRows({ columns: columns.slice(0, 10).map((column) => column.id), rows, conventions: { dateOrder: "dmy", decimal: "," } });
	}
	const peak = () => process.resourceUsage().maxRSS / 1024;
	const state = () => ({ size: megabytes(), written: ask("SELECT total_changes()"), peak: peak(), log: engine.historyBytes() / 1e6 });
	const timed = (run: () => unknown) => {
		const start = performance.now();
		run();
		return Math.round(performance.now() - start);
	};
	const run = (changeId: string) => {
		const { result, touched } = engine.transact({ changeId, author: PI }, (table) => void write(table));
		if (!result.ok) throw new Error(JSON.stringify(result).slice(0, 500));
		return touched!.rows.size;
	};
	const before = state();
	let rows = 0;
	const change = timed(() => (rows = run("first")));
	const others = timed(() => query.others());
	const after = state();
	const undo = timed(() => {
		const { result } = engine.reverse({ changeId: "undo", author: OWNER, target: "first", client: { queries: new Map([["q", query]]) } });
		if (result.refused.length > 0) throw new Error(result.refused[0]!.message);
	});
	run("second");
	const keep = timed(() => engine.keep("second"));
	const cell = (value: number | string, places: number) => String(value).padStart(places);
	console.log(
		`${kind.padEnd(6)} ${cell(rows, 6)} rows x ${cell(width, 2)}: engine ${cell(change, 5)} ms, open query ${cell(others, 4)} ms, undo ${cell(undo, 5)} ms, keep ${cell(keep, 4)} ms, ` +
			`log +${(after.log - before.log).toFixed(1)} MB, database +${(after.size - before.size).toFixed(1)} MB, written ${cell(after.written - before.written, 6)}, ` +
			`peak ${before.peak.toFixed(0)} -> ${after.peak.toFixed(0)} MB, load ${loadavg()[0]!.toFixed(1)}`,
	);
	database.raw.close();
}

const [, , path, kindWanted, size, width] = process.argv;
if (path !== undefined) measure(path, kindWanted as Kind, Number(size), Number(width));
else {
	const directory = mkdtempSync(join(tmpdir(), "docs-table-scripts-"));
	try {
		console.log(`node ${process.version}, node:sqlite (not a Durable Object), ${ROWS} rows x 30 columns; inserts start with ${ROWS - 20_000} rows`);
		for (const [name, rows] of [["full", ROWS], ["room", ROWS - 20_000]] as const) {
			const database = openDatabase(join(directory, name));
			new TableEngine(database).seed({ rows, columns: 30 });
			database.raw.close();
		}
		for (const [kind, columns, sizes] of CASES) {
			for (const count of sizes) {
				if ((kind === "patch" ? count * columns : count) > LIMITS[kind]) continue;
				const file = join(directory, "case");
				for (const suffix of ["", "-wal", "-shm"]) rmSync(file + suffix, { force: true });
				copyFileSync(join(directory, kind === "insert" ? "room" : "full"), file);
				const { status } = spawnSync(process.execPath, [process.argv[1]!, file, kind, String(count), String(columns)], { stdio: "inherit" });
				if (status !== 0) throw new Error(`the case ${kind} ${count} x ${columns} ended with ${status}`);
			}
		}
	} finally {
		rmSync(directory, { recursive: true });
	}
}
