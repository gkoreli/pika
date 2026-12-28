import { describe, expect, it } from "vitest";
import { DOCUMENT_LIMITS, DocumentError, type JsonValue } from "../src/index.ts";
import {
	addressOfPlace, cellAnchor, columnAnchor, isFilterGroup, isKnownColumn, isStaleRevision, placeOfAddress, placeOfAnchor, rangeIdsOfAnchor, rangeLabel, rangeOfAnchor, resolveColumn,
	rowAnchor, servesTables, staleRevision, TABLE_FEATURE, type TableColumn, type TablePlace, tableAnchor,
} from "../src/table.ts";

const shown = { quote: "12", label: "Price" };
const codeOf = (run: () => unknown) => {
	try {
		run();
	} catch (error) {
		return error instanceof DocumentError ? error.code : String(error);
	}
	return "no error";
};

describe("table places", () => {
	const places: TablePlace[] = [
		{ kind: "cell", rowId: "row_1", columnId: "col_1" },
		{ kind: "row", rowId: "row_1" },
		{ kind: "column", columnId: "col_1" },
	];
	it("gives equal places equal JSON, whatever the order of the keys", () => {
		const other: TablePlace = { columnId: "col_1", rowId: "row_1", kind: "cell" };
		expect(JSON.stringify(tableAnchor(other, shown))).toBe(JSON.stringify(cellAnchor("row_1", "col_1", shown)));
		expect(JSON.stringify(cellAnchor("row_1", "col_1", shown).data)).toBe('{"rowId":"row_1","columnId":"col_1"}');
		expect(JSON.stringify(rowAnchor("row_1", shown))).toBe(JSON.stringify(tableAnchor(places[1]!, shown)));
		expect(JSON.stringify(columnAnchor("col_1", shown))).toBe(JSON.stringify(tableAnchor(places[2]!, shown)));
	});
	it("goes from a place to its anchor and address and back", () => {
		for (const place of places) {
			expect(placeOfAnchor(tableAnchor(place, shown))).toEqual(place);
			expect(placeOfAddress(addressOfPlace(place))).toEqual(place);
		}
		expect(places.map(addressOfPlace)).toEqual(["row:row_1/col_1", "row:row_1", "column:col_1"]);
	});
	it("refuses what is no place", () => {
		for (const address of ["", "row:", "row:a b c d", "column:col_1/col_2", "main.typ:1-2"]) expect(placeOfAddress(address)).toBeUndefined();
		expect(placeOfAnchor({ kind: "text", data: { rowId: "row_1" }, ...shown })).toBeUndefined();
		expect(placeOfAnchor({ kind: "table.cell", data: { rowId: "row_1" }, ...shown })).toBeUndefined();
		expect(placeOfAnchor({ kind: "table.row", data: null, ...shown })).toBeUndefined();
		expect(codeOf(() => rowAnchor("a/b", shown))).toBe("invalid_request");
	});
	it("keeps an anchor within its limit and its text well formed", () => {
		const anchor = cellAnchor("r".repeat(64), "c".repeat(64), { quote: "😀".repeat(9_000), label: "中".repeat(9_000) });
		expect(new TextEncoder().encode(JSON.stringify(anchor)).byteLength).toBeLessThanOrEqual(DOCUMENT_LIMITS.anchorBytes);
		expect(/\p{Cs}/u.test(anchor.quote)).toBe(false);
		const control = cellAnchor("row_1", "col_1", { quote: "\u0001".repeat(9_000), label: "\u0001".repeat(9_000) });
		expect(JSON.stringify(control).length).toBeLessThanOrEqual(DOCUMENT_LIMITS.anchorBytes);
	});
});

describe("the label of a range", () => {
	const view = "All";
	const columns = { first: "Task", last: "Estimate", count: 2 };
	const cell = (label: string, quote = "a\nb") => cellAnchor("row_1", "col_1", { quote, label });
	it("names columns, rows, and view, and is known again as such", () => {
		const labels = [
			rangeLabel({ columns, rows: { count: 2_500, from: 2 }, view }),
			rangeLabel({ columns: { first: "Task", last: "Task", count: 1 }, rows: { count: 3, from: 1_204 }, view }),
			rangeLabel({ columns, rows: { count: 1, from: 5 }, view }),
			rangeLabel({ columns, rows: { count: 40 }, view }),
			rangeLabel({ rows: { count: 2, from: 9 }, view }),
			rangeLabel({ rows: { count: 3, cards: true }, view }),
			rangeLabel({ columns: { ...columns, count: 7 }, view }),
		];
		expect(labels).toEqual([
			"Task to Estimate, 2,500 rows, from row 2, view “All”",
			"Task, 3 rows, from row 1,204, view “All”",
			"Task to Estimate, row 5, view “All”",
			"Task to Estimate, all 40 rows, view “All”",
			"2 rows, from row 9, view “All”",
			"3 cards, view “All”",
			"Task to Estimate, 7 columns, view “All”",
		]);
		for (const label of labels) for (const anchor of [cell(label), rowAnchor("row_1", { quote: "a\nb", label }), columnAnchor("col_1", { quote: "a\nb", label })]) expect(rangeOfAnchor(anchor)).toBe(label);
	});
	it("keeps count, row, and view when every name is as long as it can be, and never looks like the label of a cell", () => {
		const long = "列 · 😀".repeat(40);
		const label = rangeLabel({ columns: { first: long, last: long, count: 60 }, rows: { count: 100_000, from: 100_000 }, view: `${long}”\n· x` });
		expect(label.length).toBeLessThanOrEqual(200);
		expect(label).toContain(", 100,000 rows, from row 100,000, view “");
		expect(/\p{Cs}/u.test(label)).toBe(false);
		expect(rangeOfAnchor(cell(label))).toBe(label);
		expect(cell(label).label).toBe(label);
	});
	it("is not taken for one when a single cell, row, or column has such words itself", () => {
		const words = rangeLabel({ columns, rows: { count: 3, from: 2 }, view });
		for (const title of [words, words.repeat(6)]) {
			expect(rangeOfAnchor(cell(`${title} · Name`, title))).toBeUndefined();
			expect(rangeOfAnchor(cell(`Name · ${title}`, title))).toBeUndefined();
			expect(rangeOfAnchor(rowAnchor("row_1", { quote: title, label: title }))).toBeUndefined();
			expect(rangeOfAnchor(columnAnchor("col_1", { quote: title, label: title }))).toBeUndefined();
		}
		// An older comment on several cells has the label of the first, and a comment in another type is none of a table.
		expect(rangeOfAnchor(cell("Task 1 · Estimate"))).toBeUndefined();
		expect(rangeOfAnchor({ kind: "text", data: {}, quote: "a", label: words })).toBeUndefined();
	});
});

describe("table helpers", () => {
	const columns: TableColumn[] = [
		{ id: "col_a", name: "Name", type: "text", options: {} },
		{ id: "col_b", name: "Twice", type: "number", options: {} },
		{ id: "col_c", name: "Twice", type: "formula", options: { source: "1+1" } },
		{ id: "col_d", name: "col_a", type: "text", options: {} },
	];
	it("finds a column by id first, then by a name that is unique", () => {
		expect(resolveColumn(columns, "col_a").id).toBe("col_a");
		expect(resolveColumn(columns, " Name ").id).toBe("col_a");
		expect(codeOf(() => resolveColumn(columns, "Twice"))).toBe("ambiguous");
		expect(codeOf(() => resolveColumn(columns, "name"))).toBe("address_not_found");
	});
	it("tells known shapes from those of a newer version", () => {
		expect(columns.map(isKnownColumn)).toEqual([true, true, false, true]);
		expect(isFilterGroup({ op: "and", filters: [] })).toBe(true);
		expect(isFilterGroup({ columnId: "col_a", type: "text", op: "is", value: "x" })).toBe(false);
	});
	it("recognizes a stale revision and a server with tables", () => {
		expect(isStaleRevision(staleRevision("r2"))).toBe(true);
		expect(isStaleRevision(new DocumentError("conflict", "x"))).toBe(false);
		expect([servesTables({}), servesTables({ features: ["other"] }), servesTables({ features: [TABLE_FEATURE] })]).toEqual([false, false, true]);
	});
});

describe("the ids of a range", () => {
	const label = rangeLabel({ columns: { first: "Name", last: "Gate", count: 2 }, rows: { count: 2, from: 3 }, view: "All" });
	const range = { rowIds: ["row_1", "row_2"], columnIds: ["col_1", "col_2"] };
	const cell: TablePlace = { kind: "cell", rowId: "row_1", columnId: "col_1" };
	const bytes = (anchor: unknown) => new TextEncoder().encode(JSON.stringify(anchor)).byteLength;

	it("are kept beside the first place, which an older client reads as before", () => {
		const anchor = tableAnchor(cell, { quote: "a\nb", label }, range);
		expect(JSON.stringify(anchor.data)).toBe('{"rowId":"row_1","columnId":"col_1","range":{"rowIds":["row_1","row_2"],"columnIds":["col_1","col_2"]}}');
		expect([rangeIdsOfAnchor(anchor), placeOfAnchor(anchor), rangeOfAnchor(anchor)]).toEqual([range, cell, label]);
		// By the ids, whatever the label is.
		expect(rangeOfAnchor(tableAnchor(cell, { quote: "a", label: "Task · Name" }, range))).toBe("Task · Name");
	});
	it("leave out the columns of whole rows and the rows of whole columns", () => {
		const rows = tableAnchor({ kind: "row", rowId: "row_1" }, { quote: "a", label }, { rowIds: range.rowIds });
		const columns = tableAnchor({ kind: "column", columnId: "col_1" }, { quote: "a", label }, { columnIds: range.columnIds });
		expect([rows, columns].map(rangeIdsOfAnchor)).toEqual([{ rowIds: range.rowIds }, { columnIds: range.columnIds }]);
		expect(rangeIdsOfAnchor(rows)).not.toHaveProperty("columnIds");
	});
	it("are there whole or not at all, up to the last byte that the server takes", () => {
		const shown = { quote: "中".repeat(1_000), label };
		const plain = tableAnchor(cell, shown);
		const many = (n: number, last = 4) => ({ rowIds: [...Array.from({ length: n }, (_, i) => `row_${String(i).padStart(20, "0")}`), "r".repeat(last)] });
		let n = 1;
		while (rangeIdsOfAnchor(tableAnchor(cell, shown, many(n + 1)))) n++;
		const room = DOCUMENT_LIMITS.anchorBytes - bytes(tableAnchor(cell, shown, many(n)));
		const full = tableAnchor(cell, shown, many(n, 4 + room));
		expect([bytes(full), rangeIdsOfAnchor(full)?.rowIds?.length]).toEqual([DOCUMENT_LIMITS.anchorBytes, n + 1]);
		expect(tableAnchor(cell, shown, many(n, 5 + room))).toEqual(plain);
		expect(rangeOfAnchor(plain)).toBe(label);
	});
	it("are refused when they are none, and ignored when they are malformed", () => {
		for (const ids of [{}, { rowIds: [] }, { rowIds: ["row_1"], columnIds: [] }, { rowIds: ["a/b"] }]) expect(codeOf(() => tableAnchor(cell, shown, ids))).toBe("invalid_request");
		const malformed: JsonValue[] = [null, "row_1", [], {}, { rowIds: [] }, { rowIds: "row_1" }, { rowIds: ["row_1", 2] }, { rowIds: ["row_1"], columnIds: ["a/b"] }];
		for (const bad of malformed) {
			const anchor = { ...cellAnchor("row_1", "col_1", shown), data: { rowId: "row_1", columnId: "col_1", range: bad } };
			expect([rangeIdsOfAnchor(anchor), rangeOfAnchor(anchor)]).toEqual([undefined, undefined]);
		}
		expect(rangeIdsOfAnchor({ kind: "text", data: { range: { rowIds: ["row_1"] } }, quote: "", label: "" })).toBeUndefined();
	});
});
