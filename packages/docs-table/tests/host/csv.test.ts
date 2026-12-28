/** Import of CSV files on the server, and all of CSV in a session without one. */
import { type CsvCommit, type DocumentError, type DocumentSession, newId } from "@pika/documents";
import { createTestModule } from "@pika/documents/testing";
import { type CsvColumnTarget, type SelectOption, TABLE_LIMITS, type TableColumn, type TableSchema } from "@pika/documents/table";
import { afterEach, describe, expect, it, onTestFailed } from "vitest";
import { TableAuthority } from "../../src/host/index.ts";
import { readCsv } from "../../src/index.ts";
import { createMemoryTables } from "../../src/memory/index.ts";
import { createDatabaseStorage } from "../../src/memory/storage.ts";
import { COLUMNS, Random } from "../engine/world.ts";
import { loadText, openDatabase } from "./setup.ts";

const HOUR = 3_600_000;
const option = (id: string, name: string): SelectOption => ({ id, name, color: "gray" });
const COLS: TableColumn[] = [
	{ id: "col_name", name: "Name", type: "text", options: {} },
	{ id: "col_count", name: "Count", type: "number", options: {} },
	{ id: "col_state", name: "State", type: "select", options: { options: [option("opt_open", "Open")] } },
	{ id: "col_made", name: "Made", type: "created_time", options: {} },
];
const schemaOf = (columns: TableColumn[]): TableSchema => ({ revision: 1, columns, primaryColumnId: columns[0]!.id, views: [{ id: "viw_all", name: "All", type: "table", columns: [] }] });
const bytes = (text: string) => new TextEncoder().encode(text);

function host(columns = COLS) {
	const db = openDatabase();
	const at = { now: 1_800_000_000_000, pause: (): void => {}, pauses: 0 };
	const events: string[] = [];
	const settings = {
		storage: createDatabaseStorage(db), sql: db, pages: createTestModule(), now: () => at.now,
		emit: (event: { type: string }) => void events.push(event.type),
		pause: async () => {
			at.pauses++;
			at.pause();
		},
	};
	const self = {
		db, at, events,
		table: TableAuthority.create(settings, { id: "doc_table", title: "Table", schema: schemaOf(columns) }),
		restart() {
			self.table.imports.stop();
			self.table = new TableAuthority(settings);
		},
		text: (query?: object) => {
			const decoder = new TextDecoder();
			return [...self.table.reads.openExport(query ? { query: query as never } : {})].map((piece) => decoder.decode(piece, { stream: true })).join("");
		},
		/** Nothing of any import is left but its record. */
		traces: () => ["SELECT 1 FROM tbl_staged", `SELECT 1 FROM tbl_rows WHERE gone >= ${2 ** 52}`, `SELECT 1 FROM tbl_columns WHERE gone >= ${2 ** 52}`, "SELECT 1 FROM doc_blobs WHERE key LIKE 'csv:%'"].flatMap((sql) => [...db.exec(sql)]).length,
	};
	return self;
}
type Host = ReturnType<typeof host>;
/** Uploads the text in chunks and returns how to commit it. */
function upload({ table }: Host, text: string, columns: CsvColumnTarget[], extra: Partial<CsvCommit> = {}, chunk = 1024 * 1024): { id: string; input: CsvCommit } {
	const [id, all] = [newId("imp"), bytes(text)];
	let chunks = 0;
	for (let at = 0; at < all.byteLength; at += chunk) table.imports.receive(id, chunks++, all.subarray(at, at + chunk));
	return { id, input: { chunks, bytes: all.byteLength, format: { delimiter: ",", header: true, conventions: {} }, columns, invalid: "refuse", ...extra } };
}
const into = (columnId: string): CsvColumnTarget => ({ to: "column", columnId });
const NEW_TAGS: TableColumn = { id: "col_tags", name: "Tags", type: "multi_select", options: { options: [option("opt_red", "red")] } };
const failure = (promise: Promise<unknown>) => promise.then(() => new Error("no error"), (error: DocumentError) => error);
const lines = (count: number, line: (i: number) => string) => Array.from({ length: count }, (_, i) => line(i)).join("\n");
/** More than one piece of 64 KiB, so that a commit pauses in the middle. */
const long = (count = 3_000) => `Name,Count\n${lines(count, (i) => `${"n".repeat(40)}${i},${i}`)}\n`;

describe("an import", () => {
	it("skips, fills, and adds columns, as one change", async () => {
		const h = host();
		const text = "\uFEFFWho;x;How many;Tags\r\nAnna;1;1,5;red\r\n\r\n\"B;\"\"erta\";2;;\r\n";
		const { id, input } = upload(h, text, [into("col_name"), { to: "skip" }, into("col_count"), { to: "new", column: NEW_TAGS }], { format: { delimiter: ";", header: true, conventions: { decimal: "," } } }, 7);
		const before = h.text();
		h.events.length = 0;
		expect(await h.table.imports.commit(id, input)).toEqual({ changeId: id, rows: 2, invalidCells: 0, invalid: [] });
		expect(h.events.filter((type) => type === "table")).toHaveLength(1);
		expect(readCsv(h.text(), { header: true }).rows.map((row) => [row[0], row[1], row[2], row[4]])).toEqual([["Anna", "1.5", "", "red"], ['B;"erta', "", "", ""]]);
		expect(h.traces()).toBe(0);
		expect(h.table.reverse({ changeId: "chg_undo", target: id }).result).toMatchObject({ refused: [] });
		expect(h.text()).toBe(before);
	});

	it("names what cannot be read, by the line of a spreadsheet, or leaves it empty", async () => {
		const h = host();
		const text = "Name,Count,State\na,1,Open\n\nb,two,Closed\nc,3,,extra\n";
		const columns = [into("col_name"), into("col_count"), into("col_state")];
		const { id, input } = upload(h, text, columns);
		const error = (await failure(h.table.imports.commit(id, input))) as DocumentError;
		expect(error).toMatchObject({ code: "invalid_operation", details: { invalidCells: 3 } });
		const cells = error.details.invalid as { line: number; column: string; text: string; refusal: { reason: string } }[];
		expect(cells.map((cell) => [cell.line, cell.column, cell.text, cell.refusal.reason])).toEqual([[4, "Count", "two", "invalid"], [4, "State", "Closed", "unknown_option"], [5, "Column 4", "extra", "invalid"]]);
		expect(h.table.reads.rowCount).toBe(0);
		// The same upload, with another wish.
		expect(await h.table.imports.commit(id, { ...input, invalid: "empty" })).toMatchObject({ rows: 3, invalidCells: 3, invalid: cells });
		expect(readCsv(h.text(), { header: true }).rows.map((row) => row.slice(0, 3))).toEqual([["a", "1", "Open"], ["b", "", ""], ["c", "3", ""]]);
	});

	it("makes options that are missing when asked, in the same change", async () => {
		const h = host();
		const text = `Name,State,Tags\n${lines(5_000, (i) => `${"n".repeat(30)}${i},OPEN,Red`)}\nlast,Archived,"blue, archived"\nagain,archived,Blue\n`;
		const columns = [into("col_name"), into("col_state"), { to: "new", column: NEW_TAGS } as const];
		const { id, input } = upload(h, text, columns);
		expect((await failure(h.table.imports.commit(id, input))).message).toMatch(/^4 cells cannot be read. The first: line 5002, column "State": .*Archived/);
		const before = h.table.reads.schema;
		// Its keys depend on the options.
		expect(await h.table.imports.commit(id, { ...input, createOptions: true })).toEqual({ changeId: id, rows: 5_002, invalidCells: 0, invalid: [], createdOptions: 3 });
		const names = () => h.table.reads.schema.columns.map((column) => ((column.options as { options?: SelectOption[] }).options ?? []).map((o) => o.name));
		expect(names()).toEqual([[], [], ["Open", "Archived"], [], ["red", "blue", "archived"]]);
		expect(readCsv(h.text({ definition: { columnIds: ["col_name", "col_state", "col_tags"] } }), { header: true }).rows.slice(-2)).toEqual([["last", "Archived", "blue, archived"], ["again", "Archived", "blue"]]);
		const { message } = h.table.reads.openQuery("q", { query: { definition: { sorts: [{ columnId: "col_state", direction: "desc" }, { columnId: "col_tags", direction: "desc" }] } }, windows: [{ from: 0, to: 2 }] });
		expect(message.windows[0]!.rows.map((row) => row.cells.col_name)).toEqual(["last", "again"]);
		h.table.reverse({ changeId: "chg_undo", target: id });
		expect(h.table.reads.schema.columns).toEqual(before.columns);
		h.table.reverse({ changeId: "chg_redo", target: "chg_undo" });
		expect(names()[2]).toEqual(["Open", "Archived"]);
	});

	it("makes no more options than a column can have", async () => {
		const h = host();
		const text = `State\n${lines(TABLE_LIMITS.optionsPerColumn + 4, (i) => `s${i}`)}\n`;
		const { id, input } = upload(h, text, [into("col_state")], { createOptions: true, invalid: "empty" });
		expect(await h.table.imports.commit(id, input)).toMatchObject({ rows: 504, createdOptions: 499, invalidCells: 5 });
	});

	it("lets others edit meanwhile, and shows nothing before the end", async () => {
		const h = host();
		const { id, input } = upload(h, long(), [into("col_name"), into("col_count")]);
		let edits = 0;
		h.at.pause = () => {
			expect(h.table.reads.rowCount).toBe(edits);
			h.table.edit({ changeId: newId("chg"), ops: [{ op: "rows.insert", rows: [{ rowId: `row_${++edits}`, cells: { col_name: `own ${edits}` } }], place: { after: null, before: null } }] });
			// A name is no reason to begin again.
			h.table.edit({ changeId: newId("chg"), ops: [{ op: "column.update", columnId: "col_count", name: `Count ${edits}` }] });
		};
		const running = h.table.imports.commit(id, input);
		h.at.pause = ((before) => () => (h.table.reads.rowCount > 1_000 ? undefined : before()))(h.at.pause);
		expect((await running).rows).toBe(3_000);
		expect(edits).toBeGreaterThan(1);
		const names = readCsv(h.text(), { header: true }).rows.map((row) => row[0]!);
		const first = names.findIndex((name) => name.startsWith("nnn"));
		expect(names.slice(first, first + 3_000)).toEqual(Array.from({ length: 3_000 }, (_, i) => `${"n".repeat(40)}${i}`));
		expect(names).toHaveLength(3_000 + edits);
	});

	it("begins again when a column gets another type or options, and gives up when that goes on", async () => {
		const h = host();
		const { id, input } = upload(h, `Name,State\n${lines(4_000, (i) => `${"n".repeat(40)}${i},Open`)}\n`, [into("col_name"), into("col_state")]);
		let changes = 0;
		const add = () => h.table.edit({ changeId: newId("chg"), ops: [{ op: "option.add", columnId: "col_state", options: [option(`opt_${++changes}x`, `New ${changes}`)] }] });
		h.at.pause = () => void (changes === 0 && add());
		expect((await h.table.imports.commit(id, input)).rows).toBe(4_000);
		expect([h.table.reads.rowCount, h.traces()]).toEqual([4_000, 0]);
		const again = upload(h, long(), [into("col_name"), into("col_count")].map((_, i) => (i === 0 ? into("col_state") : { to: "skip" as const })), { invalid: "empty" });
		h.at.pause = () => void add();
		expect(await failure(h.table.imports.commit(again.id, again.input))).toMatchObject({ code: "conflict" });
		expect(h.table.reads.rowCount).toBe(4_000);
	});

	it("goes on after the process ended in the middle, and answers a repeated commit with the first result", async () => {
		const h = host();
		const { id, input } = upload(h, long(), [into("col_name"), { to: "new", column: { id: "col_new", name: "New", type: "number", options: {} } }]);
		h.at.pause = () => void (h.at.pauses === 2 && h.restart());
		expect(await failure(h.table.imports.commit(id, input))).toMatchObject({ code: "unavailable" });
		expect(h.traces()).toBeGreaterThan(0);
		expect(h.table.reads.rowCount).toBe(0);
		const both = await Promise.all([h.table.imports.commit(id, input), h.table.imports.commit(id, input)]);
		expect(both[0]).toMatchObject({ rows: 3_000 });
		expect(both[1]).toEqual(both[0]);
		h.restart();
		expect(await h.table.imports.commit(id, input)).toEqual(both[0]);
		expect([h.table.reads.rowCount, h.traces()]).toEqual([3_000, 0]);
	});

	it("can be cancelled before, during, and after, and never comes back", async () => {
		const h = host();
		const columns = [into("col_name"), { to: "new", column: { id: "col_new", name: "New", type: "number", options: {} } } as const];
		const gone = async ({ id, input }: { id: string; input: CsvCommit }) => {
			await h.table.imports.cancel(id);
			expect(await failure(h.table.imports.commit(id, input))).toMatchObject({ code: "not_found" });
			expect(() => h.table.imports.receive(id, input.chunks, bytes("x"))).toThrow(/cancelled/);
			expect([h.table.reads.rowCount, h.table.reads.schema.columns.length, h.traces()]).toEqual([0, 4, 0]);
		};
		await gone({ id: "imp_never", input: { chunks: 1, bytes: 1, format: { delimiter: ",", header: true, conventions: {} }, columns, invalid: "refuse" } });
		const before = upload(h, long(), columns);
		h.at.now += 2 * HOUR;
		await h.table.imports.expire();
		expect(await failure(h.table.imports.commit(before.id, before.input))).toMatchObject({ code: "not_found" });

		const during = upload(h, long(), columns);
		h.at.pauses = 0;
		h.at.pause = () => void (h.at.pauses === 2 && h.table.imports.cancel(during.id));
		expect(await failure(h.table.imports.commit(during.id, during.input))).toMatchObject({ code: "not_found" });
		await gone(during);

		// The id of the new column is free again. While it cleans up, the rows are there already.
		const late = upload(h, long(), columns);
		h.at.pause = () => void (h.table.reads.rowCount > 0 && h.table.imports.cancel(late.id));
		expect(await failure(h.table.imports.commit(late.id, late.input))).toMatchObject({ code: "not_found" });
		await gone(late);

		const after = upload(h, long(), columns.map((column, i) => (i === 0 ? column : { to: "new" as const, column: { id: "col_new2", name: "New", type: "number" as const, options: {} } })));
		h.at.pause = () => {};
		await h.table.imports.commit(after.id, after.input);
		await gone(after);
	});

	it("removes an upload an hour after its last chunk, and says when", async () => {
		const h = host();
		expect(h.table.imports.nextExpiry()).toBeUndefined();
		const start = h.at.now;
		const { id, input } = upload(h, "Name\na\n", [into("col_name")]);
		h.at.now += HOUR / 2;
		h.table.imports.receive(id, 1, bytes("b\n"));
		expect(h.table.imports.nextExpiry()).toBe(start + 1.5 * HOUR);
		h.at.now += HOUR - 1;
		expect(await h.table.imports.expire()).toBe(start + 1.5 * HOUR);
		expect(h.traces()).toBe(2);
		h.at.now += 1;
		expect(await h.table.imports.expire()).toBeUndefined();
		expect(h.traces()).toBe(0);
		expect(await failure(h.table.imports.commit(id, input))).toMatchObject({ code: "not_found" });
	});

	it("checks chunks and wishes", async () => {
		const h = host();
		const { imports } = h.table;
		const { id, input } = upload(h, "Name\na\n", [into("col_name")]);
		imports.receive(id, 0, bytes("Name\na\n"));
		expect(() => imports.receive(id, 2, bytes("x"))).toThrow(/Chunk 1 is the next/);
		expect(() => imports.receive("imp_new1", 1, bytes("x"))).toThrow(/Chunk 0/);
		expect(() => imports.receive(id, 1, new Uint8Array(1024 * 1024 + 1))).toThrow(/at most/);
		expect(() => imports.receive("no", 0, bytes("x"))).toThrow(/Malformed id/);
		for (let i = 0; i < 7; i++) imports.receive(`imp_more${i}`, 0, bytes("x"));
		expect(() => imports.receive("imp_toomany", 0, bytes("x"))).toThrow(/At most 8/);
		const text = into("col_name");
		for (const [change, code] of [
			[{ chunks: 2 }, "invalid_request"], [{ bytes: 1 }, "invalid_request"], [{ invalid: "maybe" }, "invalid_request"], [{ createOptions: 1 }, "invalid_request"], [{ columns: "x" }, "invalid_request"],
			[{ columns: [null] }, "invalid_request"], [{ format: { delimiter: ",,", header: true, conventions: {} } }, "invalid_request"], [{ format: null }, "invalid_request"],
			[{ format: { delimiter: ",", header: true, conventions: { timeZone: "Nowhere" } } }, "invalid_request"], [{ columns: [{ to: "skip" }] }, "invalid_operation"], [{ columns: [text, text] }, "invalid_operation"],
			[{ columns: [into("col_gone")] }, "address_not_found"], [{ columns: [into("col_made")] }, "invalid_operation"], [{ columns: [{ to: "new", column: COLS[0] }] }, "invalid_operation"],
		] as [object, string][]) expect([change, (await failure(imports.commit(id, { ...input, ...change })) as DocumentError).code]).toEqual([change, code]);
		expect(await imports.commit(id, input)).toMatchObject({ rows: 1 });
		const latin = new Uint8Array([0x4e, 0x0a, 0xfc, 0x0a]);
		await imports.cancel("imp_more1");
		imports.receive("imp_latin", 0, latin);
		expect((await failure(imports.commit("imp_latin", { ...input, chunks: 1, bytes: 4 }))).message).toMatch(/not UTF-8/);
	});

	it("refuses more rows than a table has room for, and leaves nothing", async () => {
		const h = host();
		const { id, input } = upload(h, `Name\n${"a\n".repeat(TABLE_LIMITS.rows + 1)}`, [into("col_name")]);
		expect(await failure(h.table.imports.commit(id, input))).toMatchObject({ code: "too_large", details: { limit: TABLE_LIMITS.rows } });
		await h.table.imports.cancel(id);
		expect([h.table.reads.rowCount, h.traces()]).toEqual([0, 0]);
	}, 30_000);

	it("gives the same cells again after an export, for random values of all types", async () => {
		const seed = Number(process.env.PIKA_TEST_SEED ?? Date.now() % 1e9);
		onTestFailed(() => console.log(`PIKA_TEST_SEED=${seed}`));
		const random = new Random(seed);
		const columns = COLUMNS.filter((column) => !/_time$|_by$|^file$|^formula$/.test(column.type));
		const parts = ["a", "Ü", "京", "😀", '"', ",", ";", "\n", " ", "=", "'", "\t", "\u0000", "\uFEFF", "1", "-"];
		for (let round = 0; round < 15; round++) {
			const [from, to] = [host(columns), host(columns)];
			const rows = Array.from({ length: 100 }, (_, i) => ({
				rowId: `row_${i}`,
				cells: Object.fromEntries(columns.map((column) => [column.id, column.type === "text" && random.chance(0.7) ? Array.from({ length: random.int(8) }, () => random.pick(parts)).join("") : random.value(column.type)])),
			}));
			expect(from.table.edit({ changeId: "chg_rows", ops: [{ op: "rows.insert", rows, place: "start" }] }).result).toMatchObject({ ok: true });
			const text = from.text();
			const { id, input } = upload(to, text, columns.map((column) => into(column.id)), {}, 1 + random.int(3_000));
			expect(await to.table.imports.commit(id, input)).toMatchObject({ rows: 100, invalidCells: 0 });
			const cells = ({ table }: Host) => table.reads.openQuery(newId("q"), { query: { definition: {} }, windows: [{ from: 0, to: 100 }] }).message.windows[0]!.rows.map((row) => row.cells);
			expect(cells(to)).toEqual(cells(from));
		}
	});
});

describe("in a session without a server", () => {
	const sessions: DocumentSession[] = [];
	afterEach(() => {
		for (const session of sessions.splice(0)) session.close();
	});
	it("previews, imports, undoes, counts, and exports", async () => {
		const { textModule } = await loadText();
		// SQLite as WebAssembly, as on the development page.
		const memory = await createMemoryTables({ text: textModule, tables: [{ id: "doc_1", title: "Table", schema: schemaOf(COLS) }] });
		const session = memory.client.open("doc_1");
		sessions.push(session);
		await expect.poll(() => session.connection.get().state).toBe("live");
		const table = session.table!;
		const file = bytes(`Who,Tag\n${lines(3_000, (i) => `=${"n".repeat(30)}${i},${i % 2 ? "odd" : "even"}`)}\nlast,Archived\n`);
		const preview = await table.previewCsv(file.subarray(0, 50_000));
		expect(preview.columns.map((column) => column.suggested.type)).toEqual(["text", "select"]);
		const { format } = preview;
		const columns: CsvColumnTarget[] = [into("col_name"), { to: "new", column: preview.columns[1]!.suggested }];
		const chunks = async function* () {
			yield file;
		};
		const refused = await failure(table.importCsv({ chunks: chunks(), format, columns, invalid: "refuse" }).result);
		expect(refused).toMatchObject({ code: "invalid_operation", details: { invalid: [{ line: 3_002, text: "Archived" }] } });
		const job = table.importCsv({ chunks: chunks(), format, columns, invalid: "refuse", createOptions: true });
		expect(await job.result).toMatchObject({ rows: 3_001, createdOptions: 1 });
		expect(job.progress.get()).toMatchObject({ state: "done", rows: 3_001 });
		expect(await table.inspectCsvExport({})).toEqual({ rows: 3_001, formulaCells: 3_000 });
		const query = { definition: { columnIds: ["col_name", preview.columns[1]!.suggested.id] } };
		let text = "";
		const decoder = new TextDecoder();
		for await (const piece of table.exportCsv({ query })) text += decoder.decode(piece, { stream: true });
		expect(text.split("\n").slice(1)).toEqual(new TextDecoder().decode(file).split("\n").slice(1));
		for await (const _ of table.exportCsv({ query })) break;
		expect(await table.undo()).toMatchObject({ refused: [] });
		expect(await table.inspectCsvExport({})).toEqual({ rows: 0, formulaCells: 0 });
	}, 30_000);
});
