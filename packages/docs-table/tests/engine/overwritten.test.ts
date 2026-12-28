import type { TableOp } from "@pika/documents/table";
import { expect, it } from "vitest";
import { TableEngine } from "../../src/engine/index.ts";
import { openDatabase } from "./database.ts";
import { OWNER, PI } from "./world.ts";

it("changes from before the marks said who wrote later are never taken for overwritten, and new ones are followed", () => {
	const sql = openDatabase();
	const first = new TableEngine(sql);
	first.create({ changeId: "create", author: OWNER });
	const column = first.schema.primaryColumnId;
	const set = (value: string): TableOp[] => [{ op: "cells.set", rows: [{ rowId: "row_1", cells: { [column]: value } }] }];
	first.edit({ changeId: "fill", author: OWNER, ops: [{ op: "rows.insert", rows: [{ rowId: "row_1", cells: {} }], place: "start" }] });
	first.edit({ changeId: "old", author: PI, ops: set("old") });
	sql.raw.exec("DROP INDEX tbl_marks_standing");
	for (const [table, name] of [["tbl_changes", "cells"], ["tbl_marks", "owner"], ["tbl_marks", "hidden"]]) sql.raw.exec(`ALTER TABLE ${table} DROP COLUMN ${name}`);

	const engine = new TableEngine(sql);
	engine.edit({ changeId: "new", author: PI, ops: set("new") });
	const { touched } = engine.edit({ changeId: "mine", author: OWNER, ops: set("mine") });
	expect(engine.overwritten(touched!.overwritten)).toEqual(new Map([["old", false], ["new", true]]));
	expect(engine.overwritten(engine.reverse({ changeId: "undo", author: OWNER, target: "mine" }).touched!.overwritten)).toEqual(new Map([["old", false], ["new", false]]));
});

it("a change that wrote into a row that is gone for good is never taken for overwritten", () => {
	const engine = new TableEngine(openDatabase());
	engine.create({ changeId: "create", author: OWNER });
	const column = engine.schema.primaryColumnId;
	const set = (...rowIds: string[]): TableOp[] => [{ op: "cells.set", rows: rowIds.map((rowId) => ({ rowId, cells: { [column]: `by ${rowIds.length}` } })) }];
	engine.edit({ changeId: "fill", author: OWNER, ops: [{ op: "rows.insert", rows: [{ rowId: "row_1", cells: {} }, { rowId: "row_2", cells: {} }], place: "start" }] });
	engine.edit({ changeId: "agent", author: PI, ops: set("row_1", "row_2") });
	engine.edit({ changeId: "delete", author: OWNER, ops: [{ op: "rows.delete", rowIds: ["row_2"] }] });
	engine.edit({ changeId: "last", author: OWNER, ops: [{ op: "rows.insert", rows: [{ rowId: "row_3", cells: {} }], place: "start" }] });
	engine.trimHistory(0);
	const { touched } = engine.edit({ changeId: "mine", author: OWNER, ops: set("row_1") });
	expect(engine.overwritten(touched!.overwritten)).toEqual(new Map([["agent", false]]));
});
