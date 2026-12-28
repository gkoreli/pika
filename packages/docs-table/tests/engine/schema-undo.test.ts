/** Undo and redo of columns, options, and views, in any order. */
import type { SelectOption, TableColumn, TableOp } from "@pika/documents/table";
import { afterAll, describe, expect, it, onTestFailed } from "vitest";
import { canonical } from "../../src/engine/schema.ts";
import { checkColumns, checkOrder } from "./sql-columns.ts";
import { OWNER, PI, World } from "./world.ts";

const SEEDS = process.env.PIKA_TABLE_SEED ? [Number(process.env.PIKA_TABLE_SEED)] : Array.from({ length: Number(process.env.PIKA_TABLE_SEEDS ?? 40) }, (_, i) => 9_000 + i);
const ROWS = ["row_a", "row_b", "row_c", "row_d"];

/** Everything that can be changed on its own, by name. */
type Things = Map<string, string>;
function thingsOf(world: World): Things {
	const things: Things = new Map();
	const { schema, numbers } = JSON.parse([...world.sql.exec("SELECT value FROM tbl_meta WHERE key = 'schema'")][0]!.value as string) as { schema: World["engine"]["schema"]; numbers: Record<string, number> };
	const put = (name: string, value: unknown) => value !== undefined && things.set(name, canonical(value));
	const rows = world.engine.rowMessages(ROWS).map((message) => message.row!);
	for (const { id, name, type, options } of schema.columns) {
		const { options: list, ...settings } = options as { options?: SelectOption[] };
		put(`column ${id}`, true);
		put(`column ${id} name`, name);
		// A converted column has other cells, also when it has its old type again.
		put(`column ${id} type`, [type, numbers[id]]);
		for (const [key, value] of Object.entries(settings)) put(`column ${id} ${key}`, value);
		for (const option of list ?? []) {
			put(`column ${id} option ${option.id}`, true);
			put(`column ${id} option ${option.id} name`, option.name);
			put(`column ${id} option ${option.id} color`, option.color);
		}
		if (list) put(`order of options of ${id}`, list.map((option) => option.id));
		for (const row of rows) if (type !== "edited_time" && type !== "edited_by") put(`column ${id} cell ${row.id}`, row.cells[id]);
	}
	for (const { id, ...view } of schema.views) {
		put(`view ${id}`, true);
		for (const [key, value] of Object.entries(view)) put(`view ${id} ${key}`, value);
	}
	put("order of columns", schema.columns.map((column) => column.id));
	put("order of views", schema.views.map((view) => view.id));
	put("primary", schema.primaryColumnId);
	return things;
}
const differing = (a: Things, b: Things) => [...new Set([...a.keys(), ...b.keys()])].filter((name) => a.get(name) !== b.get(name));

interface Made {
	id: string;
	before: Things;
	after: Things;
}
class Editing {
	readonly world: World;
	readonly made: Made[] = [];
	#count = 0;
	constructor(seed: number) {
		this.world = new World(seed);
		this.world.engine.edit({ changeId: "rows", author: OWNER, ops: [{ op: "rows.insert", rows: ROWS.map((rowId) => ({ rowId, cells: this.world.random.cells(8) })), place: "start" }] });
	}
	id(what: string): string {
		return `${what}_${++this.#count}x`;
	}
	record(run: (changeId: string) => void): Made {
		const before = thingsOf(this.world);
		const id = this.world.newChangeId();
		run(id);
		const made = { id, before, after: thingsOf(this.world) };
		this.made.push(made);
		return made;
	}
	edit(ops: TableOp[]): Made {
		return this.record((changeId) => expect(this.world.engine.edit({ changeId, author: this.world.random.pick([OWNER, PI]), ops }).result).toMatchObject({ ok: true }));
	}
	/** Changes what nobody changed since, and says of the rest that it did not. */
	reverse(target: Made): Made {
		const now = thingsOf(this.world);
		let refused: { message: string }[] = [];
		const made = this.record((changeId) => void ({ refused } = this.world.engine.reverse({ changeId, author: OWNER, target: target.id }).result));
		const changed = differing(target.before, target.after);
		const elsewhere = changed.filter((name) => now.get(name) !== target.after.get(name));
		/** Some of it is neither as this change left it nor as it was before. */
		/** What the change deleted is there again already: nothing is left to do for it. */
		const isBack = (name: string) => {
			const owners = [/^(column|view) \S+/, /^column \S+ option \S+/].flatMap((owner) => owner.exec(name)?.[0] ?? []);
			return owners.some((owner) => target.before.has(owner) && !target.after.has(owner) && now.has(owner));
		};
		const lost = elsewhere.some((name) => now.get(name) !== target.before.get(name) && !name.startsWith("order") && !isBack(name));
		/** The column of something it changed has another type now, or is gone: as good as changed itself. */
		const moved = changed.some((name) => {
			const column = /^column \S+/.exec(name)?.[0];
			return column !== undefined && target.after.has(column) && now.get(`${column} type`) !== target.after.get(`${column} type`);
		});
		const named = target.before.get("primary");
		const unnamed = changed.includes("primary") && named !== undefined && target.after.has(`column ${JSON.parse(named)}`) && !now.has(`column ${JSON.parse(named)}`);
		if (moved || unnamed) {
			if (refused.length === 0) for (const name of changed) if (!name.startsWith("order") && !isBack(name)) expect(made.after.get(name), name).toEqual(target.before.get(name));
			seen.refused += Number(refused.length > 0);
		} else if (elsewhere.length === 0) {
			// The lists had other members, or the option is in use.
			const uses = changed.filter((name) => / option \S+$/.test(name) && !target.before.has(name)).some((name) => {
				const column = name.split(" option ")[0]!;
				return target.before.has(column) && differing(now, target.after).some((other) => other.startsWith(`${column} cell`));
			});
			const primary = changed.some((name) => /^column \S+$/.test(name) && !target.before.has(name) && now.get("primary") === JSON.stringify(name.slice(7)) && target.after.get("primary") !== now.get("primary"));
			// Cells of a column that this change made or converted are its own: others may have filled those that it left empty.
			const own = changed.flatMap((name) => /^(column \S+)(?: type)?$/.exec(name)?.[1] ?? []).filter((column) => target.after.has(column) && now.has(column));
			const filled = own.some((column) => differing(now, target.after).some((other) => other.startsWith(`${column} `)));
			if (!uses && !primary && !filled) {
				expect(refused, JSON.stringify({ changed, since: differing(now, target.after) })).toEqual([]);
				for (const name of changed) expect(made.after.get(name), name).toEqual(target.before.get(name));
				seen.exact++;
			}
		} else if (lost) {
			expect(refused, elsewhere.join()).not.toEqual([]);
			seen.refused++;
		}
		// Nothing else moves.
		// A column that comes back has the cells it had when it went, also those written after this change.
		const cameBack = (name: string) => {
			const column = /^(column \S+) cell /.exec(name)?.[1];
			return column !== undefined && changed.includes(column) && !made.before.has(column) && made.after.has(column);
		};
		const others = differing(made.before, made.after).filter((name) => !changed.includes(name) && !name.startsWith("order") && !cameBack(name));
		expect(others).toEqual([]);
		return made;
	}
}
const seen = { exact: 0, refused: 0 };
afterAll(() => {
	if (SEEDS.length > 1) for (const [what, times] of Object.entries(seen)) expect(times, what).toBeGreaterThan(0);
});

/** One edit of the schema, with cells or without. */
function change(editing: Editing): TableOp[] | undefined {
	const { random, engine } = editing.world;
	const { columns, views, primaryColumnId } = engine.schema;
	const column = random.pick(columns);
	const known = columns.filter((c) => ["text", "number", "select", "multi_select"].includes(c.type));
	const optionsOf = (c: TableColumn) => (c.options as { options: SelectOption[] }).options;
	const lists = known.filter((c) => c.type.endsWith("select") && optionsOf(c).length > 1);
	const after = (list: readonly { id: string }[], id?: string) => random.pick([null, ...list.map((item) => item.id).filter((other) => other !== id)]);
	const fill = (id: string, type: string): TableOp => ({ op: "cells.set", rows: random.some(ROWS, 3).map((rowId) => ({ rowId, cells: { [id]: type === "text" ? `Text ${random.int(9)}` : random.int(100) } })) });
	switch (random.int(16)) {
		case 0: case 1: {
			const added = { id: editing.id("col"), name: editing.id("Column"), type: random.pick(["text", "number"]), options: {} } as TableColumn;
			return [{ op: "column.add", column: added, after: after(columns) }, ...(random.chance(0.7) ? [fill(added.id, added.type)] : [])];
		}
		case 2: case 3: case 4:
			return column.id === primaryColumnId || columns.length < 5 ? undefined : [{ op: "column.delete", columnId: column.id }];
		case 5:
			return [{ op: "column.update", columnId: column.id, name: editing.id("Name") }];
		case 6: {
			const number = known.find((c) => c.type === "number");
			return number && [{ op: "column.update", columnId: number.id, options: { decimals: random.int(8) } }];
		}
		case 7:
			return [{ op: "column.move", columnId: column.id, after: after(columns, column.id) }];
		case 8:
			return known.length === 0 ? undefined : [{ op: "column.set_primary", columnId: random.pick(known).id }];
		case 9: case 10: {
			if (known.length === 0) return undefined;
			const { id, type } = random.pick(known);
			const next = random.pick(["text", "number", "select", "multi_select"].filter((other) => other !== type));
			const to = { type: next, options: next.endsWith("select") ? { options: [] } : {} } as never;
			return [{ op: "column.convert", columnId: id, to, token: engine.previewColumnChange(id, to).token }];
		}
		case 11: {
			if (lists.length === 0) return undefined;
			const list = random.pick(lists);
			const options = optionsOf(list);
			const [option, other] = [random.pick(options), random.pick(options)];
			const added = { id: editing.id("opt"), name: editing.id("Option"), color: "gray" };
			return random.pick<TableOp[]>([
				[{ op: "option.add", columnId: list.id, options: [added], after: after(options) }],
				[{ op: "option.update", columnId: list.id, optionId: option.id, name: editing.id("Option") }],
				[{ op: "option.move", columnId: list.id, optionId: option.id, after: after(options, option.id) }],
				[{ op: "option.delete", columnId: list.id, optionId: option.id, ...(other !== option && { replaceWith: other.id }) }],
			]);
		}
		case 12: {
			const view = random.pick(views);
			return random.pick<TableOp[] | undefined>([
				[{ op: "view.add", view: { id: editing.id("viw"), name: "View", type: "board", columns: [] }, after: after(views) }],
				[{ op: "view.update", viewId: view.id, name: editing.id("View") }],
				[{ op: "view.move", viewId: view.id, after: after(views, view.id) }],
				views.length < 2 ? undefined : [{ op: "view.delete", viewId: view.id }],
			]);
		}
		// Two things at once.
		case 13: {
			const next = random.pick(columns);
			return next.id === primaryColumnId || columns.length < 5 ? undefined : [{ op: "column.set_primary", columnId: next.id }, { op: "column.delete", columnId: primaryColumnId }];
		}
		default: {
			if (known.length === 0) return undefined;
			const { id, type } = random.pick(known);
			return type.endsWith("select") ? undefined : [fill(id, type)];
		}
	}
}

describe("undo and redo of the schema", () => {
	it.each(SEEDS)("seed %i: in any order, as long as nobody changed the same thing", (seed) => {
		onTestFailed(() => console.error(`repeat with PIKA_TABLE_SEED=${seed}`));
		const editing = new Editing(seed);
		const { world, made } = editing;
		const { random, engine, sql } = world;
		const versions: string[] = [];
		for (let i = 0; i < 60; i++) {
			world.now += 60_000;
			const kind = random.int(10);
			if (kind < 5) {
				const ops = change(editing);
				if (ops) editing.edit(ops);
			} else if (kind < 8) {
				const open = made.filter(({ id }) => engine.change(id)?.revertible);
				if (open.length > 0) editing.reverse(random.chance(0.6) ? open.at(-1)! : random.pick(open));
			} else if (kind === 8) {
				const id = `v${i}`;
				engine.recordVersion({ id, kind: "named", at: world.now });
				versions.push(id);
			} else if (versions.length > 0) editing.record((changeId) => void engine.restoreVersion({ changeId, author: OWNER, versionId: random.pick(versions) }));
			checkColumns(sql);
			checkOrder(sql);
		}
	});
	it.each(SEEDS)("seed %i: all the way back, and all the way forth again, twice", (seed) => {
		onTestFailed(() => console.error(`repeat with PIKA_TABLE_SEED=${seed}`));
		const editing = new Editing(seed + 50_000);
		const { world } = editing;
		const steps: Made[] = [];
		while (steps.length < 12) {
			if (world.random.chance(0.15)) world.engine.recordVersion({ id: "v", kind: "named", at: 1 });
			const ops = change(editing);
			if (ops) steps.push(editing.edit(ops));
			if (steps.length === 9 && world.engine.versions().length > 0) steps.push(editing.record((changeId) => void world.engine.restoreVersion({ changeId, author: OWNER, versionId: "v" })));
		}
		let targets = steps;
		for (let round = 0; round < 4; round++) {
			targets = targets.toReversed().map((target) => {
				const reversed = editing.reverse(target);
				expect(differing(reversed.after, target.before)).toEqual([]);
				return reversed;
			});
		}
	});
});

describe("examples", () => {
	const text = (id: string): TableColumn => ({ id, name: id, type: "text", options: {} });
	it("a column with cells is deleted again", () => {
		const editing = new Editing(1);
		const deletion = editing.edit([{ op: "column.delete", columnId: "col_num" }]);
		const undo = editing.reverse(deletion);
		const redo = editing.reverse(undo);
		expect(differing(redo.after, deletion.after)).toEqual([]);
		expect(differing(editing.reverse(redo).after, deletion.before)).toEqual([]);
	});
	it("but not when a cell of it was written meanwhile, or a row with one came", () => {
		for (const op of [
			{ op: "cells.set", rows: [{ rowId: "row_a", cells: { col_num: 77 } }] },
			{ op: "rows.insert", rows: [{ rowId: "row_new", cells: { col_num: 77 } }], place: "start" },
		] satisfies TableOp[]) {
			const { world, ...editing } = new Editing(1);
			const { engine } = world;
			expect(editing).toBeDefined();
			const reverse = (changeId: string, target: string) => engine.reverse({ changeId, author: OWNER, target }).result.refused;
			engine.edit({ changeId: "del", author: OWNER, ops: [{ op: "column.delete", columnId: "col_num" }] });
			expect(reverse("undo", "del")).toEqual([]);
			engine.edit({ changeId: "write", author: OWNER, ops: [op] });
			expect(reverse("redo", "undo")).toMatchObject([{ columnId: "col_num", code: "conflict" }]);
			expect(engine.schema.columns.some((column) => column.id === "col_num")).toBe(true);
		}
	});
	it("a conversion is not undone when the column got the same type a second time", () => {
		const { world } = new Editing(1);
		const { engine } = world;
		const convert = (changeId: string, type: string) => {
			const to = { type, options: {} } as never;
			engine.edit({ changeId, author: OWNER, ops: [{ op: "column.convert", columnId: "col_name", to, token: engine.previewColumnChange("col_name", to).token }] });
		};
		const name = () => engine.rowMessages(["row_a"])[0]!.row!.cells.col_name;
		convert("first", "number");
		convert("back", "text");
		engine.edit({ changeId: "write", author: OWNER, ops: [{ op: "cells.set", rows: [{ rowId: "row_a", cells: { col_name: "77" } }] }] });
		convert("again", "number");
		expect(name()).toBe(77);
		expect(engine.reverse({ changeId: "u", author: OWNER, target: "first" }).result).toMatchObject({ undone: 0, refused: [{ columnId: "col_name", code: "conflict" }] });
		expect(name()).toBe(77);
	});
	it("a change of a column that is gone is refused, and not silently forgotten", () => {
		const editing = new Editing(1);
		const { engine } = editing.world;
		engine.edit({ changeId: "name", author: OWNER, ops: [{ op: "column.update", columnId: "col_num", name: "Other" }] });
		engine.edit({ changeId: "del", author: OWNER, ops: [{ op: "column.delete", columnId: "col_num" }] });
		expect(engine.reverse({ changeId: "u", author: OWNER, target: "name" }).result).toMatchObject({ undone: 0, refused: [{ columnId: "col_num", code: "conflict" }] });
	});
	it("a restored version that brought back the first column and the only view is undone", () => {
		const editing = new Editing(1);
		editing.world.engine.recordVersion({ id: "v", kind: "named", at: 1 });
		editing.edit([
			{ op: "column.add", column: text("col_other") }, { op: "column.set_primary", columnId: "col_other" }, { op: "column.delete", columnId: "col_name" },
			{ op: "view.add", view: { id: "viw_other", name: "Other", type: "table", columns: [] } }, { op: "view.delete", viewId: "viw_table" },
		]);
		const restored = editing.record((changeId) => void editing.world.engine.restoreVersion({ changeId, author: OWNER, versionId: "v" }));
		expect(differing(editing.reverse(restored).after, restored.before)).toEqual([]);
	});
});
