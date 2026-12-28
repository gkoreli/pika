/** Random changes, made to the plain arrays and returned as operations for the engine. */
import type { Author } from "@pika/documents";
import type { RowPlace, TableOp } from "@pika/documents/table";
import type { World } from "./world.ts";

function place(world: World): RowPlace {
	const { random } = world;
	const id = () => (world.rows.length > 0 && random.chance(0.8) ? random.pick(world.rows).id : random.chance(0.3) ? "row_gone" : null);
	return random.chance(0.15) ? "start" : { after: id(), before: id() };
}
/** One change on both sides. */
export function step(world: World, author: Author): TableOp[] {
	const { random } = world;
	const kind = random.int(world.rows.length < 5 ? 1 : 6);
	const ids = () => random.some(world.rows, 4).map((row) => row.id);
	if (kind === 0) {
		const rows = Array.from({ length: 1 + random.int(5) }, () => ({ rowId: world.newRowId(), cells: random.cells(8) }));
		const at = place(world);
		world.put(rows.map((row) => world.make(row.rowId, row.cells, author)), at);
		return [{ op: "rows.insert", rows, place: at }];
	}
	if (kind === 1) {
		const rowIds = ids();
		world.rows = world.rows.filter((row) => !rowIds.includes(row.id));
		return [{ op: "rows.delete", rowIds }];
	}
	if (kind === 2) {
		const rowIds = ids();
		const at = place(world);
		const set = random.chance(0.4) ? random.cells(2) : undefined;
		if (set) for (const id of rowIds) world.set(world.byId(id), set, author);
		move(world, rowIds, at);
		return [{ op: "rows.move", rowIds, place: at, ...(set && { set }) }];
	}
	const rows = ids().map((rowId) => ({ rowId, cells: random.cells() }));
	for (const { rowId, cells } of rows) world.set(world.byId(rowId), cells, author);
	return [{ op: "cells.set", rows }];
}
/** A neighbour that moves along is replaced by the next one that stays. */
function move(world: World, rowIds: string[], at: RowPlace): void {
	const moving = new Set(rowIds);
	const rows = rowIds.map((id) => world.byId(id));
	if (at === "start") return world.put(rows, at);
	const index = (id: string | null) => world.rows.findIndex((row) => row.id === id);
	let after = index(at.after);
	const known = after >= 0;
	while (after >= 0 && moving.has(world.rows[after]!.id)) after--;
	let before = index(at.before);
	while (before >= 0 && before < world.rows.length && moving.has(world.rows[before]!.id)) before++;
	if (after >= 0) world.put(rows, { after: world.rows[after]!.id, before: null });
	else if (before >= 0 && before < world.rows.length) world.put(rows, { after: null, before: world.rows[before]!.id });
	else world.put(rows, known ? "start" : { after: null, before: null });
}
