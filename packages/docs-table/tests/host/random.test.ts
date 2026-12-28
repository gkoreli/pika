/** Three windows and an agent that edit at random over lines that break: at the end all show what the engine has. */
import type { TableOp, TableQuery } from "@pika/documents/table";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { randomFrom } from "../../src/engine/seed.ts";
import { groupKeyOf } from "../../src/index.ts";
import { ada, ALL, BOARD, COUNT, ID, loadText, NAME, pass, rowId, type Setup, setup, SORTED, STATUS } from "./setup.ts";

let made: Setup | undefined;
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
	made?.close();
	vi.useRealTimers();
});

async function play(seed: number): Promise<void> {
	const random = randomFrom(seed);
	const below = (n: number) => Math.floor(random() * n);
	const pick = <T>(list: readonly T[]): T => list[below(list.length)]!;
	const { sourceOf } = await loadText();
	made = await setup(24);
	const { tables, open } = made;
	/** Another one after the server slept. */
	const server = () => tables.table(ID);
	const agent = tables.tableAgent(ada);
	const status = server().reads.schema.columns.find((column) => column.id === STATUS)!;
	const groups = ["opt_a", "opt_b", null].map((id) => (id === null ? "" : groupKeyOf(status, id)!));
	const windows = await Promise.all([tables, tables.addClient(), tables.addClient()].map(async (net) => {
		const { session, table } = await open(net);
		const [all, sorted, board] = [ALL, SORTED, BOARD].map((input) => table.openQuery(input)) as [TableQuery, TableQuery, TableQuery];
		all.setWindow(0, 200);
		sorted.setWindow(0, 200);
		for (const key of groups) board.setWindow(0, 200, key);
		const page = table.openRowText(rowId(0));
		return { net, session, table, all, sorted, board, page, release: undefined as (() => void) | undefined };
	}));
	await pass();
	let count = 0;
	const results: Promise<unknown>[] = [];
	for (let step = 0; step < 70; step++) {
		const window = pick(windows);
		const { table, all, net } = window;
		const some = () => all.rows.get().at(below(all.state.get().total || 1))?.id ?? rowId(0);
		const [a, b] = [some(), some()];
		const place = random() < 0.2 ? ("start" as const) : { after: a === b ? null : b, before: null };
		const cells = () => ({ [NAME]: `v${below(30)}`, ...(random() < 0.5 && { [STATUS]: pick(["opt_a", "opt_b", null]) }), ...(random() < 0.05 && { [COUNT]: "bad" }) });
		const ops = (): TableOp => {
			switch (below(5)) {
				case 0: return { op: "rows.insert", rows: [0, 1].map(() => ({ rowId: `row_new${++count}`, cells: cells() })), place };
				case 1: return { op: "rows.delete", rowIds: [...new Set([a, b])] };
				case 2: return { op: "rows.move", rowIds: [a], place, ...(random() < 0.5 && { set: { [STATUS]: pick(["opt_a", "opt_b"]) } }) };
				default: return { op: "cells.set", rows: [{ rowId: a, cells: cells() }] };
			}
		};
		switch (below(16)) {
			case 0: case 1: case 2: case 3: case 4:
				results.push(table.edit([ops()]).result);
				break;
			case 5:
				if (table.canUndo.get()) results.push(table.undo().catch(() => undefined));
				break;
			case 6:
				if (table.canRedo.get()) results.push(table.redo().catch(() => undefined));
				break;
			case 7: case 8: {
				const { rows } = agent.query(ID, { limit: 500 });
				if (rows.length < 3) break;
				const [x, y] = [pick(rows), pick(rows)];
				const expected = { Name: x.cells.Name ?? null };
				agent.editRows(ID, [{ update: x.id, cells: { Name: `a${step}` }, expected }, { insert: { Name: `i${step}` }, after: y.id }, ...(x !== y && random() < 0.3 ? [{ delete: y.id, expected: { Name: y.cells.Name ?? null } }] : [])]);
				break;
			}
			case 9: {
				const change = pick(server().changes().filter((c) => c.status === "pending"));
				if (change) results.push((random() < 0.5 ? window.session.revertChange(change.id) : Promise.resolve(window.session.keepChange(change.id))).catch(() => undefined));
				break;
			}
			case 10:
				net.setOnline(false);
				await pass(below(20));
				net.setOnline(true);
				break;
			case 11:
				if (random() < 0.3) {
					// An object does not sleep while it still has to tell others something.
					await pass(600);
					tables.hibernate(ID);
				}
				else if (window.release) {
					window.release();
					window.release = undefined;
				} else window.release = all.hold();
				break;
			case 13: case 14: {
				// Only the rows that were there when it was asked, whatever happened on the way.
				const total = all.state.get().total;
				if (total < 3) break;
				const [from, marker] = [below(total - 2), 1_000 + step];
				const wanted = new Set([from, from + 1].map((i) => all.rows.get().at(i)?.id));
				const { revision } = all.state.get();
				const edit = table.edit([{ op: "range.set", range: { queryId: all.id, revision, from, to: from + 2, columnIds: [COUNT] }, values: [[marker]] }]);
				results.push(edit.result.then((result) => {
					const marked = server().reads.query({ limit: 500 }).rows.filter((row) => row.cells.Count === marker).map((row) => row.id);
					if (!result.ok) expect(marked).toEqual([]);
					for (const id of marked) expect(wanted.has(id), `${id} of ${[...wanted]}`).toBe(true);
				}));
				break;
			}
			case 12:
				window.page.doc.transact(() => sourceOf(window.page.doc).insert(below(sourceOf(window.page.doc).length + 1), `${step} `), window.page.localOrigin);
				break;
			default:
				if (random() < 0.5) net.pause();
				else net.resume();
		}
		if (random() < 0.6) await pass(random() < 0.3 ? below(700) : 0);
	}
	for (const window of windows) {
		window.release?.();
		window.net.resume();
	}
	await pass(3_000);
	await Promise.all(results);
	const rows = server().reads.query({ limit: 500 }).rows;
	const live = server().reads.rowMessages(rows.map((row) => row.id));
	const sorted = [...live].sort((x, y) => {
		const [p, q] = [x, y].map(({ row }) => row!.cells[NAME] as string | undefined);
		return p === q ? 0 : p === undefined ? 1 : q === undefined ? -1 : p < q ? -1 : 1;
	});
	for (const { session, all, sorted: byName, board, page } of windows) {
		expect(session.connection.get()).toMatchObject({ state: "live", unsavedUpdates: 0 });
		const show = (query: TableQuery, key?: string) => Array.from({ length: 200 }, (_, i) => query.rows.get().at(i, key)).flatMap((row) => (row ? [[row.id, row.cells]] : []));
		const expected = (list: typeof live) => list.map(({ rowId: id, row }) => [id, row!.cells]);
		for (const query of [all, byName, board]) expect(query.state.get()).toMatchObject({ status: "ready", total: rows.length, waiting: { count: 0 } });
		expect(show(all)).toEqual(expected(live));
		// In a sorted query, rows an own edit placed stay there until it is asked anew.
		byName.update({ ...SORTED, timeZone: "UTC" });
		await pass();
		const numbered = (list: typeof live) => expected(list).map(([id, cells]) => `${String((cells as Record<string, unknown>)[NAME] ?? "")} ${id}`);
		expect(new Set(show(byName).map(([id]) => id))).toEqual(new Set(sorted.map((row) => row.rowId)));
		expect(numbered(sorted)).toHaveLength(show(byName).length);
		for (const [i, key] of groups.entries()) {
			const option = ["opt_a", "opt_b", undefined][i];
			expect(show(board, key)).toEqual(expected(live.filter(({ row }) => row!.cells[STATUS] === option)));
		}
		expect(session.changes.get().map(({ id, status: state }) => [id, state])).toEqual(server().changes().map(({ id, status: state }) => [id, state]));
		if (page.connection.get().state === "live") expect(sourceOf(page.doc).toString()).toBe(sourceOf(windows.find((w) => w.page.connection.get().state === "live")!.page.doc).toString());
	}
}

const first = Number(process.env.TABLE_SEED ?? 1);
for (let seed = first; seed < first + Number(process.env.TABLE_SEEDS ?? 60); seed++) it(`converges with seed ${seed}`, () => play(seed));
