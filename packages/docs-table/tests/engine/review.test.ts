import { TABLE_LIMITS, type TableSchema } from "@pika/documents/table";
import { expect, it } from "vitest";
import { compareTable, inspectTable, tableKey } from "../../src/review.ts";

it("compares the chosen cells independently against a matrix with insertions, deletions and concurrent writes", () => {
	let seed = 679;
	const random = () => (seed = (seed * 16807) % 2147483647);
	const schema = { columns: ["a", "b", "c"].map((id) => ({ id, type: "number" })), views: [] } as unknown as TableSchema;
	const image = (matrix: number[][]) => ({
		schema,
		rows: new Map(
			matrix.flatMap((r, i) =>
				r.length ? [[String(i), { ord: String(i), cells: Object.fromEntries(r.map((value, k) => ["abc"[k]!, value])) }] as const] : [],
			),
		),
	});
	for (let n = 0; n < 200; n++) {
		const rows = () => Array.from({ length: 12 }, () => (random() % 7 ? [random() % 4, random() % 4, random() % 4] : []));
		const a = rows(),
			b = rows(),
			now = rows();
		const expected = new Map<string, boolean>();
		for (const [i, row] of a.entries()) {
			if (!!row.length !== !!b[i]!.length) expected.set("row:" + i, JSON.stringify(row) !== JSON.stringify(now[i]));
			else for (const [j, v] of row.entries()) if (v !== b[i]![j]) expected.set("cell:" + i + ":" + "abc"[j], now[i]![j] !== v);
		}
		const ops = compareTable(image(a), image(b));
		expect(new Set(ops.map(tableKey))).toEqual(new Set(expected.keys()));
		const selected = ops.filter(() => random() % 2);
		const bad = inspectTable(image(now), selected);
		expect(new Set(bad.keys())).toEqual(new Set(selected.map(tableKey).filter((key) => expected.get(key))));
	}
});

it("keeps unrelated writes when a concurrent addition fills the schema or a chosen deletion removes the last view", () => {
	const columns = Array.from({ length: TABLE_LIMITS.columns }, (_, i) => ({ id: String(i), type: "number" }));
	const schema = { columns, views: [{ id: "v", columns: [] }] } as unknown as TableSchema;
	const before = { schema, rows: new Map([["r", { ord: "0", cells: { "0": 1 } }]]) };
	const after = {
		schema: { ...schema, columns: [...schema.columns, { id: "extra", type: "number" }], views: [] } as TableSchema,
		rows: new Map([["r", { ord: "0", cells: { "0": 2, extra: 1 } }]]),
	};
	expect(new Set(inspectTable(before, compareTable(before, after)).keys())).toEqual(
		new Set(["view:v", "column:extra", "cell:r:extra"]),
	);
});
