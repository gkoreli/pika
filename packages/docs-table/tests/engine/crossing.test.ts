/** Own inserts and moves that name places which others changed meanwhile: when nothing waits, an open query is what a new one would be. */
import type { QueryDefinition, RowPlace, TableOp } from "@pika/documents/table";
import { expect, it, onTestFailed } from "vitest";
import { Client, OWNER, PI, World } from "./world.ts";

const SEEDS = process.env.PIKA_TABLE_SEED ? [Number(process.env.PIKA_TABLE_SEED)] : Array.from({ length: Number(process.env.PIKA_TABLE_SEEDS ?? 60) }, (_, i) => 20_000 + i);
const INPUTS: QueryDefinition[] = [
	{},
	{ group: { columnId: "col_sel" } },
	{ group: { columnId: "col_sel", showEmptyGroups: true }, filter: { columnId: "col_check", type: "checkbox", op: "is", value: false } },
	{ sorts: [{ columnId: "col_num", direction: "asc" }] },
	{ group: { columnId: "col_sel" }, sorts: [{ columnId: "col_num", direction: "desc" }] },
];

it.each(SEEDS)("seed %i", (seed) => {
	onTestFailed(() => console.error(`repeat with PIKA_TABLE_SEED=${seed}`));
	const world = new World(seed);
	const { random, engine } = world;
	const cells = () => ({ col_sel: random.pick(["opt_todo", "opt_doing", "opt_done", null]), col_num: random.int(6), ...(random.chance(0.2) && { col_check: true }) });
	const edit = (author: typeof OWNER, ops: TableOp[], clients: Client[] = []) =>
		engine.edit({ changeId: world.newChangeId(), author, ops, ...(clients.length > 0 && { client: { queries: new Map(clients.map((client, i) => [`q${i}`, client.query])) } }) });
	edit(OWNER, [{ op: "rows.insert", rows: Array.from({ length: 12 }, () => ({ rowId: world.newRowId(), cells: cells() })), place: "start" }]);
	const clients = INPUTS.map((definition, i) => new Client(world, `q${i}`, { definition }));
	/** Rows the owner put somewhere. */
	const placed = new Set<string>();
	for (let i = 0; i < 40; i++) {
		world.now += 1_000;
		// What the others do is not told before the owner acts on what is shown.
		for (let k = random.int(3); k > 0; k--) {
			const rows = engine.query({ limit: 500 }).rows.map((row) => row.id);
			if (rows.length < 4) break;
			const [a, b] = [random.pick(rows), random.pick(rows)];
			edit(PI, [random.pick<TableOp>([
				{ op: "cells.set", rows: [{ rowId: a, cells: cells() }] },
				{ op: "cells.set", rows: [{ rowId: a, cells: { col_sel: random.pick(["opt_todo", "opt_doing", "opt_done"]) } }] },
				{ op: "rows.move", rowIds: [a], place: { after: a === b ? null : b, before: null } },
				{ op: "rows.insert", rows: [{ rowId: world.newRowId(), cells: cells() }], place: { after: b, before: null } },
				{ op: "rows.delete", rowIds: [a] },
			])]);
		}
		const shown = random.pick(clients);
		const at = random.int(shown.ids.length + 1);
		const place: RowPlace = random.chance(0.1) ? "start" : { after: shown.ids[at - 1] ?? null, before: shown.ids[at] ?? null };
		const row = random.pick(shown.ids);
		const op = random.pick<TableOp>([
			{ op: "rows.move", rowIds: [row], place },
			{ op: "rows.move", rowIds: [row], place, set: { col_sel: random.pick(["opt_todo", "opt_doing"]) } },
			{ op: "rows.insert", rows: [{ rowId: world.newRowId(), cells: cells() }], place },
			{ op: "cells.set", rows: [{ rowId: row, cells: cells() }] },
		]);
		if (op.op === "rows.move") placed.add(row);
		if (op.op === "rows.insert") placed.add(op.rows[0]!.rowId);
		const { messages, result } = edit(OWNER, [op], clients);
		if (result.ok) clients.forEach((client, q) => void client.receive(messages.filter((message) => "q" in message && message.q === `q${q}`)));
		for (const client of clients) client.receive(client.query.others());
		if (random.chance(0.3)) for (const client of clients) if (client.waiting > 0) client.apply();
		for (const [q, client] of clients.entries()) {
			if (client.waiting > 0) continue;
			const fresh = new Client(world, "fresh", { definition: INPUTS[q]! });
			const moved = new Set(client.shown().filter((one) => one.moved).map((one) => one.id));
			// In a sorted or filtered query an own row stays where it was put, and says so, until the caret leaves it or something is applied.
			if (q < 2) expect([...moved], `${q} after ${JSON.stringify(op)}`).toEqual([]);
			else for (const id of moved) expect(placed, `${q}`).toContain(id);
			expect(client.ids.filter((id) => !moved.has(id)), `${q} after ${JSON.stringify(op)}`).toEqual(fresh.ids.filter((id) => !moved.has(id)));
			if (moved.size > 0 && random.chance(0.3)) {
				client.apply();
				expect(client.ids, `${q} applied`).toEqual(fresh.ids);
			}
			fresh.query.close();
		}
	}
});
