/** Times of the engine for 100,000 rows and 30 columns, beside those measured with plain SQL in workerd before it was written. */
import { mkdtempSync, rmSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import type { Author } from "@pika/documents";
import type { AgentRowEdit, QueryDefinition, TableOp } from "@pika/documents/table";
import { type LiveQuery, TableEngine } from "../src/engine/index.ts";
import { openDatabase } from "../tests/engine/database.ts";

const ROWS = Number(process.argv[2] ?? 100_000);
const OWNER: Author = { kind: "owner" };
const PI: Author = { kind: "agent", agent: { sessionId: "s", name: "Pi" } };
const directory = mkdtempSync(join(tmpdir(), "docs-table-perf-"));
const database = openDatabase(join(directory, "table.sqlite"));
const engine = new TableEngine(database);

const load = () => loadavg()[0]!.toFixed(1);
/** `probe`: milliseconds of the measurement before. */
function time(name: string, run: () => unknown, { probe, runs = 5, before }: { probe?: number; runs?: number; before?: () => void } = {}): void {
	const times: number[] = [];
	for (let i = 0; i < runs; i++) {
		before?.();
		const start = performance.now();
		run();
		times.push(performance.now() - start);
	}
	const median = [...times].sort((a, b) => a - b)[times.length >> 1]!;
	const ms = (value: number) => value.toFixed(value < 10 ? 2 : 0).padStart(7);
	const factor = probe === undefined ? "" : `${(median / probe).toFixed(1)}x${median > 2 * probe ? "  SLOWER" : ""}`;
	console.log(`${name.padEnd(46)}${ms(median)} max ${ms(Math.max(...times))}  probe ${String(probe ?? "-").padStart(5)}  ${factor.padEnd(14)} load ${load()}`);
}

let changes = 0;
const edit = (ops: TableOp[], author: Author = PI, queries?: Map<string, LiveQuery>) => {
	const changeId = `c${++changes}`;
	const { result, messages, touched } = engine.edit({ changeId, author, ops, ...(queries && { client: { queries } }) });
	if (!result.ok) throw new Error(result.message);
	return { changeId, messages, touched };
};
const undo = (target: string) => engine.reverse({ changeId: `c${++changes}`, author: OWNER, target }).result;

console.log(`node ${process.version}, ${ROWS} rows x 30 columns, load ${load()}`);
time("seed", () => engine.seed({ rows: ROWS, columns: 30 }), { runs: 1 });
const { columns } = engine.schema;
const [name, number, status, date] = columns.map((column) => column.id) as [string, string, string, string];
const rowId = (i: number) => `row_${String(i + 1).padStart(7, "0")}`;
let random = 1;
const pick = (n: number) => (random = (random * 48271) % 2147483647) % n;
/** Not among the rows that are deleted later. */
const cells = (count: number): TableOp => ({ op: "cells.set", rows: [...new Set(Array.from({ length: count }, () => 200 + pick(ROWS - 10_200)))].map((i) => ({ rowId: rowId(i), cells: { [number]: pick(10_000) } })) });

const windows = [{ from: Math.floor(ROWS / 2), to: Math.floor(ROWS / 2) + 100 }];
const open = (definition: QueryDefinition, more = {}) => engine.openQuery("q", { query: { definition, ...more }, windows });
const queries: [string, QueryDefinition, object, number | undefined][] = [
	["manual order", {}, {}, 30],
	["sort by number", { sorts: [{ columnId: number, direction: "asc" }] }, {}, 96],
	["sort by text", { sorts: [{ columnId: name, direction: "asc" }] }, {}, 118],
	["filter, 2 sorts", { filter: { columnId: number, type: "number", op: "lt", value: 3_000 }, sorts: [{ columnId: status, direction: "asc" }, { columnId: date, direction: "desc" }] }, {}, 52],
	["search in 30 columns", {}, { search: "zurich" }, 124],
	["group by status", { group: { columnId: status, showEmptyGroups: true } }, {}, 57],
	["5 summaries", { summaries: [{ columnId: number, kinds: ["sum", "average", "min", "max", "filled"] }] }, {}, 83],
];
for (const [label, definition, more, probe] of queries) {
	time(`first open: ${label}`, () => open(definition, more).query.close(), { runs: 1 });
	time(`open: ${label}`, () => open(definition, more).query.close(), { ...(probe !== undefined && { probe }) });
}

const sorted = open(queries[1]![1]);
let at = 0;
time("window of 100 rows at any offset", () => sorted.query.setWindows(sorted.query.revision, [{ from: (at = (at + 37_123) % (ROWS - 200)), to: at + 100 }]), { runs: 50, probe: 1.8 });
time("indexOf", () => sorted.query.indexOf(sorted.query.revision, rowId(pick(ROWS))), { runs: 50 });
for (const [count, probe] of [[1, 0.98], [1_000, 66], [10_000, 402]] as const) {
	const author = count === 10_000 ? OWNER : PI;
	time(`edit ${count} cells, no query looks`, () => edit([cells(count)], author), { runs: 5, probe });
}
sorted.query.apply({ revision: sorted.query.revision, windows });
for (const [count, probe] of [[1, 1.3], [5, 1.7], [100, 13.5], [500, 108]] as const) {
	time(`others: patch a sorted query, ${count} rows`, () => sorted.query.others(), { before: () => edit([cells(count)]), probe });
}
time("apply with 100 kept rows", () => sorted.query.apply({ revision: sorted.query.revision, windows, keep: [{ rowIds: Array.from({ length: 100 }, (_, i) => rowId(i)) }] }), { before: () => edit([cells(5)]) });
const own = new Map([["q", sorted.query]]);
time("own cell edit that moves its row", () => edit([cells(1)], OWNER, own));

const five = [sorted.query, ...[0, 2, 3, 5].map((i) => open(queries[i]![1], queries[i]![2]).query)];
time("5 open queries, 25 rows changed, all applied", () => {
	edit([cells(25)]);
	for (const query of five) query.apply({ revision: query.revision, windows });
}, { probe: 14.6 });
for (const query of five.slice(1)) query.close();

const whole = open({});
const range = () => ({ queryId: "w", revision: whole.query.revision, from: 0, to: whole.message.total });
const client = new Map([["w", whole.query]]);
let last = "";
const text = columns[6]!.id;
const bulk: [string, () => TableOp, number, number][] = [
	["clear a column", () => ({ op: "range.clear", range: { ...range(), columnIds: [text] } }), 1289, 1360],
	["fill a column", () => ({ op: "range.fill", range: { ...range(), columnIds: [text] }, source: { from: 0, to: 1 } }), 1394, 1391],
	["delete all rows", () => ({ op: "range.delete_rows", range: range() }), 1816, 3032],
];
engine.recordVersion({ id: "before", kind: "named", at: Date.now() });
sorted.query.close();
for (const [label, op, probe, undoProbe] of bulk) {
	time(label, () => {
		last = edit([op()], OWNER, client).changeId;
	}, { runs: 1, probe });
	time(`undo: ${label}`, () => {
		const result = engine.reverse({ changeId: `c${++changes}`, author: OWNER, target: last, client: { queries: client } }).result;
		if (result.refused.length > 0) throw new Error(result.refused[0]!.message);
	}, { runs: 1, probe: undoProbe });
}
whole.query.close();
// Room below the limit of rows.
edit([{ op: "rows.delete", rowIds: Array.from({ length: 10_000 }, (_, i) => rowId(ROWS - 1 - i)) }], OWNER);
const again = open(queries[1]![1]);
own.set("q", again.query);
time("own insert, spliced", () => edit([{ op: "rows.insert", rows: [{ rowId: `row_new${changes}`, cells: { [number]: 5 } }], place: { after: rowId(50), before: null } }], OWNER, own));
again.query.close();
edit([{ op: "rows.delete", rowIds: Array.from({ length: 5 }, (_, i) => rowId(i + 100)) }], OWNER);
time("insert 10,000 rows", () => {
	last = edit([{ op: "rows.insert", rows: Array.from({ length: 10_000 }, (_, i) => ({ rowId: `row_big${i}`, cells: { [name]: "x", [number]: i } })), place: "start" }], OWNER).changeId;
}, { runs: 1, probe: 329 });
const to = { type: "text" as const, options: {} };
let token = "";
time("preview number -> text", () => void ({ token } = engine.previewColumnChange(number, to)), { runs: 3 });
time("convert number -> text", () => void (last = edit([{ op: "column.convert", columnId: number, to, token }], OWNER).changeId), { runs: 1, probe: 515 });
time("undo: convert", () => undo(last), { runs: 1 });
time("agent: describe", () => engine.describe());
time("agent: query 500 rows, sorted", () => engine.query({ sorts: [{ column: number }], columns: [name, number], limit: 500 }));
for (const [count, wrong] of [[100, 0], [1_000, 0], [1_000, 50]] as const) {
	let edits: AgentRowEdit[] = [];
	time(`agent: ${count} row edits, ${wrong} not as expected`, () => {
		const { result } = engine.editRows({ changeId: `c${++changes}`, author: PI, request: { edits } });
		if (result.ok ? wrong > 0 : result.refused.length !== wrong) throw new Error(JSON.stringify(result).slice(0, 500));
	}, {
		before() {
			const start = pick(ROWS / 2);
			const ids = Array.from({ length: count }, (_, i) => rowId(1_000 + start + i));
			const present = new Map(engine.rowMessages(ids).map((m) => [m.rowId, m.row!.cells[number] ?? null]));
			edits = ids.map((id, i) => ({ update: id, cells: { [number]: String(pick(1_000_000)) }, expected: { [number]: i < wrong ? "not this" : present.get(id)! } }));
		},
	});
}
let given = new Map<string, string>();
for (const [label, calls] of [["1 call of 1,000 rows", 1], ["1,000 calls of 1 row", 1_000]] as const) {
	time(`agent: in one change, ${label}`, () => {
		const size = 1_000 / calls;
		const { result } = engine.transact({ changeId: `c${++changes}`, author: PI }, (table) => {
			for (let call = 0; call < calls; call++) table.editRows(Array.from({ length: size }, (_, i) => ({ update: rowId(1_000 + call * size + i), cells: { [date]: "2026-01-02" }, expected: { [date]: given.get(rowId(1_000 + call * size + i))! } })));
		});
		if (!result.ok) throw new Error(JSON.stringify(result).slice(0, 500));
	}, {
		before() {
			edit([{ op: "cells.set", rows: Array.from({ length: 1_000 }, (_, i) => ({ rowId: rowId(1_000 + i), cells: { [date]: { start: "2025-01-01" } } })) }]);
			given = new Map(engine.rowMessages(Array.from({ length: 1_000 }, (_, i) => rowId(1_000 + i))).map((m) => [m.rowId, "2025-01-01"]));
		},
	});
}
time("record a version", () => engine.recordVersion({ id: `v${++changes}`, kind: "auto", at: Date.now() }));
const version = engine.openVersion(engine.versions().at(-1)!.id);
edit([cells(100)]);
const near = version.openQuery("v", { query: { definition: {} }, windows });
time("old version: window, 100 cells changed since", () => near.query.setWindows(near.query.revision, [{ from: (at = (at + 3_000) % (ROWS / 2)), to: at + 100 }]));
const far = engine.openVersion("before");
let opened: ReturnType<typeof far.openQuery>;
time("old version: open, bulk changes since", () => void (opened = far.openQuery("v", { query: { definition: {} }, windows })), { runs: 1 });
time("old version: window, bulk changes since", () => opened.query.setWindows(opened.query.revision, [{ from: 0, to: 100 }]), { runs: 1 });
time("restore, bulk changes since", () => engine.restoreVersion({ changeId: "restore", author: OWNER, versionId: "before" }), { runs: 1 });
console.log(`history ${(engine.historyBytes() / 1e6).toFixed(1)} MB`);
time("trim history to 1 MB", () => {
	while (engine.trimHistory(1_000_000).more);
}, { runs: 1 });
console.log(`history ${(engine.historyBytes() / 1e6).toFixed(1)} MB, resident ${(process.memoryUsage().rss / 1e6).toFixed(0)} MB`);
database.raw.close();
rmSync(directory, { recursive: true });
