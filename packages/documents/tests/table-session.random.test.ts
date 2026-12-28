/** Random edits of two sides that cross each other: at the end everybody shows what the server has, and splices never lie on the way. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TableOp, TableQuery, TableQueryInput } from "../src/table.ts";
import { DocumentError } from "../src/types.ts";
import { connectTo, FakeTable } from "./fake-table-server.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const NAME = "col_name";
const STATUS = "col_status";
/** What ranges clear: nothing is sorted or grouped by it. */
const NOTE = "col_note";
/** Values of the column, and the groups they make. */
const VALUES = ["opt_a", "opt_b", ""];
const GROUPS = ["=opt_a", "=opt_b", ""];

function random(seed: number): (below: number) => number {
	let state = seed * 2_654_435_761 + 1;
	return (below) => {
		state = (Math.imul(state ^ (state >>> 15), 2_246_822_507) + 0x9e3779b9) | 0;
		return ((state ^ (state >>> 13)) >>> 0) % below;
	};
}

/** Follows a query as a UI does, by its changes alone, and compares places. */
function watch(query: TableQuery, scopes: (string | undefined)[]): void {
	let revision = query.state.get().revision;
	let loaded = new Map<string | undefined, Map<number, string>>();
	const read = () =>
		new Map(
			scopes.map((s) => [
				s,
				new Map(
					Array.from({ length: 60 }, (_, i) => [i, query.rows.get().at(i, s)?.id] as const).filter((x): x is [number, string] => !!x[1]),
				),
			]),
		);
	const look = () => {
		const state = query.state.get();
		const now = read();
		if (state.revision !== revision) {
			expect(state.change === undefined || state.change.from === revision).toBe(true);
			for (const splice of state.change?.spliced ?? []) {
				loaded = new Map(
					[...loaded].map(([scope, rows]) => {
						if (scope !== undefined && scope !== splice.groupKey) return [scope, rows];
						return [
							scope,
							new Map(
								[...rows].flatMap(([i, id]): [number, string][] =>
									i < splice.index ? [[i, id]] : i < splice.index + splice.removed ? [] : [[i + splice.inserted - splice.removed, id]],
								),
							),
						];
					}),
				);
			}
			if (!state.change?.spliced) loaded = now;
			revision = state.revision;
		}
		for (const [scope, rows] of loaded) for (const [i, id] of rows) if (now.get(scope)!.has(i)) expect(now.get(scope)!.get(i)).toBe(id);
		loaded = now;
	};
	query.state.subscribe(look);
	query.rows.subscribe(look);
}

function serverWith(count: number): FakeTable {
	const rows = Array.from({ length: count }, (_, i) => ({ id: `row_${i}s`, cells: { [NAME]: `n${i}`, [STATUS]: VALUES[i % 2]!, [NOTE]: `x${i}` } }));
	return new FakeTable(
		{
			revision: 1,
			primaryColumnId: NAME,
			views: [{ id: "viw_all", name: "All", type: "table", columns: [] }],
			columns: [
				{ id: NAME, name: "Name", type: "text", options: {} },
				{ id: NOTE, name: "Note", type: "text", options: {} },
				{
					id: STATUS,
					name: "Status",
					type: "select",
					options: {
						options: [
							{ id: "opt_a", name: "A", color: "red" },
							{ id: "opt_b", name: "B", color: "red" },
						],
					},
				},
			],
		},
		rows,
	);
}

/** `typing`: the inputs of the queries change as well, mostly while the server has not answered the one before. */
async function play(seed: number, typing = false): Promise<void> {
	const below = random(seed);
	const server = serverWith(24);
	server.style = (["runs", "rows", "whole"] as const)[seed % 3]!;
	const net = connectTo(server);
	const session = net.client.open("doc_table");
	await vi.advanceTimersByTimeAsync(0);
	const table = session.table!;
	const inputs: TableQueryInput[] = [
		{ viewId: "viw_all" },
		{ definition: { sorts: [{ columnId: NAME, direction: "asc" }] } },
		{ definition: { group: { columnId: STATUS, showEmptyGroups: true } } },
	];
	const [all, sorted, board] = inputs.map((input) => table.openQuery(input)) as [TableQuery, TableQuery, TableQuery];
	/** The window as a UI knows it: what it asked for last, or where a revision moved it. */
	let window = { from: 0, to: 12 };
	let seen: unknown;
	all.state.subscribe(() => {
		const { change } = all.state.get();
		if (change !== seen && change?.windows) window = change.windows[0]!;
		seen = change;
	});
	all.setWindow(0, 12);
	sorted.setWindow(0, 60);
	for (const key of GROUPS) board.setWindow(0, 8, key);
	await vi.advanceTimersByTimeAsync(0);
	watch(all, [undefined]);
	watch(sorted, [undefined]);
	watch(board, GROUPS);
	const results: Promise<unknown>[] = [];
	const queries = [all, sorted, board];
	const errors = new Set<string>();
	for (const { state } of queries) state.subscribe(() => void errors.add(state.get().error?.code ?? ""));
	/** The connection was lost, or the query was refused: they are told, too. */
	const ended = (error: unknown) => {
		if (!(error instanceof DocumentError && ["unavailable", "too_large"].includes(error.code))) throw error;
	};
	/** Something that waits for the answer, or a change of the input. */
	const type = () => {
		const at = below(3);
		const query = queries[at]!;
		switch (below(8)) {
			case 0:
				results.push(query.indexOf(some()).catch(ended));
				break;
			case 1:
				results.push(query.apply().catch(ended));
				break;
			case 2: {
				const { revision, total } = all.state.get();
				const from = below(total || 1);
				results.push(table.edit([{ op: "range.clear", range: { queryId: all.id, revision, from, to: Math.min(total, from + 2), columnIds: [NOTE] } }]).result);
				break;
			}
			case 3:
				if (below(3) === 0) server.refuse = "table.subscribe";
				break;
			default: {
				const search = ["", "n", "n1", "v", "1"][below(5)]!;
				query.update({ ...inputs[at]!, ...(search && { search }) });
			}
		}
	};
	let made = 0;
	const some = () => sorted.rows.get().at(below(sorted.state.get().total || 1))?.id ?? "row_0s";
	const operation = (): TableOp => {
		const [a, b] = [some(), some()];
		switch (below(6)) {
			case 0:
			case 1:
				return { op: "cells.set", rows: [{ rowId: a, cells: { [NAME]: below(12) === 0 ? "BAD" : `v${below(99)}` } }] };
			case 2:
				return {
					op: "rows.insert",
					rows: [0, 1].map((i) => ({ rowId: `row_m${++made}x`, cells: { [NAME]: `m${made}`, [STATUS]: VALUES[(i + made) % 2]! } })),
					place: below(4) ? { after: a, before: null } : "start",
				};
			case 3:
				return { op: "rows.delete", rowIds: [...new Set([a, b])] };
			case 4:
				return { op: "rows.move", rowIds: [a], place: { after: b === a ? null : b, before: null } };
			default:
				return { op: "rows.move", rowIds: [a], place: { after: b === a ? null : b, before: null }, set: { [STATUS]: VALUES[below(2)]! } };
		}
	};
	let release: (() => void) | undefined;
	for (let step = 0; step < 50; step++) {
		switch (below(12)) {
			case 0:
			case 1:
			case 2:
			case 3:
				results.push(table.edit([operation()]).result);
				break;
			case 4:
			case 5:
				server.others([operation() as never]);
				break;
			case 6:
				if (table.canUndo.get()) results.push(table.undo());
				break;
			case 7:
				if (table.canRedo.get()) results.push(table.redo());
				break;
			case 8:
				net.pause((["up", "down", undefined] as const)[below(3)]);
				break;
			case 9:
				net.resume();
				break;
			case 10:
				if (below(3) === 0) {
					net.setOnline(false);
					await vi.advanceTimersByTimeAsync(below(10));
					net.setOnline(true);
				} else if (release) {
					release();
					release = undefined;
				} else release = all.hold();
				break;
			default: {
				const from = below(12);
				window = { from, to: from + 12 };
				all.setWindow(from, from + 12);
				all.keepInView([all.rows.get().at(from)?.id ?? "row_none"]);
			}
		}
		if (typing) for (let times = below(4); times > 0; times--) type();
		await vi.advanceTimersByTimeAsync(below(3) === 0 ? below(300) : 0);
		if (typing && below(3) === 0) net.step();
	}
	release?.();
	server.refuse = undefined;
	if (typing) queries.forEach((query, i) => query.update({ ...inputs[i]!, timeZone: "Europe/Zurich" }));
	net.resume();
	net.setOnline(true);
	await vi.advanceTimersByTimeAsync(3_000);
	await Promise.all(results);
	expect(net.mostUnanswered()).toBe(1);
	// Only the refusals made here.
	expect([...errors].filter((code) => code !== "" && code !== "too_large")).toEqual([]);
	expect(session.connection.get()).toMatchObject({ state: "live", unsavedUpdates: 0 });
	const cells = new Map(server.rows.map((r) => [r.id, r.cells]));
	const order = server.ids();
	const byName = [...server.rows]
		.sort((a, b) => (String(a.cells[NAME]) < String(b.cells[NAME]) ? -1 : String(a.cells[NAME]) > String(b.cells[NAME]) ? 1 : 0))
		.map((r) => r.id);
	const check = (query: TableQuery, expected: string[], from: number, to: number, key?: string) => {
		for (let i = from; i < Math.min(to, expected.length); i++) {
			const row = query.rows.get().at(i, key);
			expect(row?.id, `${key ?? "row"} ${i}`).toBe(expected[i]);
			expect(row?.cells).toEqual(cells.get(row!.id));
			expect(row?.unconfirmed).toBeUndefined();
		}
	};
	for (const query of [all, sorted, board])
		expect(query.state.get()).toMatchObject({ status: "ready", total: order.length, waiting: { count: 0 } });
	// `sorted` keeps own inserts and moves where they were put, so it is compared after a fresh look.
	sorted.update({ ...inputs[1]!, timeZone: "UTC" });
	board.update({ ...inputs[2]!, timeZone: "UTC" });
	await vi.advanceTimersByTimeAsync(0);
	check(sorted, byName, 0, 60);
	check(all, order, window.from, window.to);
	for (const key of GROUPS)
		check(
			board,
			order.filter((id) => (cells.get(id)![STATUS] ?? "") === VALUES[GROUPS.indexOf(key)]),
			0,
			8,
			key,
		);
	session.close();
}

/**
 * Own edits at the edges of a window that moves, with answers that come late. Nothing the server sends may change what an own edit showed:
 * the revision is the one the edit made, and every loaded row stays at its place.
 */
async function playAtEdges(seed: number): Promise<void> {
	const below = random(seed);
	const server = serverWith(90);
	server.style = (["runs", "rows"] as const)[seed % 2]!;
	const net = connectTo(server);
	const session = net.client.open("doc_table");
	await vi.advanceTimersByTimeAsync(0);
	const table = session.table!;
	const grouped = below(2) === 0;
	/** What others do to the order waits for the end of the hold. An undo is left out then: its place can be beside a row that waits. */
	const crossed = below(3) === 0;
	const query = table.openQuery({ definition: grouped ? { group: { columnId: STATUS, showEmptyGroups: true } } : {} });
	const keys = grouped ? GROUPS.slice(0, 2) : [undefined];
	const windows = new Map(keys.map((key) => [key, { from: 12, to: 20 }]));
	for (const [key, { from, to }] of windows) query.setWindow(from, to, key);
	const release = query.hold();
	await vi.advanceTimersByTimeAsync(0);

	const look = () =>
		new Map(
			[...windows].flatMap(([key, { from, to }]) =>
				Array.from({ length: to - from }, (_, i) => [`${key} ${from + i}`, query.rows.get().at(from + i, key)] as const).flatMap(([at, row]) =>
					row ? [[at, crossed ? row.id : JSON.stringify([row.id, Object.entries(row.cells).sort()])] as const] : [],
				),
			),
		);
	const wrong: string[] = [];
	let shown = look();
	let revision = query.state.get().revision;
	let local = false;
	/** Edits on the way that the server answers with something new: refused ones, and what could not be shown at once. */
	let open = 0;
	const check = () => {
		const now = look();
		if (!local && open === 0) {
			if (query.state.get().revision !== revision) wrong.push(`${revision} became ${JSON.stringify(query.state.get().change)}`);
			for (const [at, row] of shown) if (inView(at) && now.get(at) !== row) wrong.push(`${at}: ${row} became ${now.get(at)}`);
		}
		[shown, revision] = [now, query.state.get().revision];
	};
	const inView = (at: string) => {
		const [key, index] = [at.slice(0, at.lastIndexOf(" ")), Number(at.slice(at.lastIndexOf(" ") + 1))];
		const window = windows.get(grouped ? key : undefined)!;
		return index >= window.from && index < window.to;
	};
	query.state.subscribe(check);
	query.rows.subscribe(check);
	const results: Promise<unknown>[] = [];
	/** Without an answer yet; true: counted in `open`. */
	const waiting = new Map<Promise<unknown>, boolean>();
	const act = (run: () => Promise<unknown>, expected: "places" | "values" | "refusal") => {
		const before = query.state.get().revision;
		local = true;
		const result = run();
		local = false;
		const unknown = expected === "refusal" || (expected === "places" && query.state.get().revision === before);
		if (unknown) open++;
		waiting.set(result, unknown);
		void result.then(() => {
			if (waiting.get(result)) open--;
			waiting.delete(result);
			if (expected !== "refusal") return;
			// Later edits can name rows whose places were taken back: only the server knows where that is now.
			for (const [later, counted] of waiting) {
				if (!counted) open++;
				waiting.set(later, true);
			}
		});
		results.push(result);
	};
	let made = 0;
	/** A loaded row, mostly at an edge. */
	const some = (): string | undefined => {
		const key = keys[below(keys.length)];
		const { from, to } = windows.get(key)!;
		const last = Math.min(to, grouped ? query.state.get().groups!.find((g) => g.key === key)!.count : query.state.get().total) - 1;
		return query.rows.get().at([from, from, from + 1, last, last, last - 1, from + below(to - from)][below(7)]!, key)?.id;
	};
	for (let step = 0; step < 60; step++) {
		const [a, b] = [some(), some()];
		switch (below(12)) {
			case 0:
			case 1:
			case 2:
			case 3: {
				if (!a || !b || a === b) break;
				const place = below(2) ? { after: b, before: null } : { after: null, before: b };
				const status = query.rows.get().byId(b)?.cells[STATUS] ?? "opt_a";
				const refused = below(10) === 0;
				const move: TableOp = { op: "rows.move", rowIds: [a], place, ...((grouped || below(2)) && { set: { [STATUS]: status } }) };
				const bad: TableOp = { op: "cells.set", rows: [{ rowId: b, cells: { [NAME]: "BAD" } }] };
				act(() => table.edit(refused ? [move, bad] : [move]).result, refused ? "refusal" : "places");
				break;
			}
			case 4:
				if (a) act(() => table.edit([{ op: "rows.delete", rowIds: [...new Set([a, b ?? a])] }]).result, "places");
				break;
			case 5: {
				if (!b) break;
				const cells = { [NAME]: `m${++made}`, [STATUS]: query.rows.get().byId(b)?.cells[STATUS] ?? "opt_a" };
				act(() => table.edit([{ op: "rows.insert", rows: [{ rowId: `row_m${made}x`, cells }], place: { after: b, before: null } }]).result, "places");
				break;
			}
			case 6:
				if (a) act(() => table.edit([{ op: "cells.set", rows: [{ rowId: a, cells: { [NAME]: `v${step}` } }] }]).result, "values");
				break;
			case 7:
				// While something is refused, it is not known what is taken back.
				if (!crossed && open === 0 && table.canUndo.get()) act(() => (below(3) && table.canRedo.get() ? table.redo() : table.undo()), "places");
				break;
			case 8:
				if (!crossed) break;
				if (below(2) && a) server.others([{ op: "cells.set", rows: [{ rowId: a, cells: { [NAME]: `o${step}` } }] }]);
				else server.others([{ op: "rows.insert", rows: [{ rowId: `row_o${step}x`, cells: { [NAME]: "other", [STATUS]: "opt_a" } }], place: "start" }]);
				break;
			case 9:
				if (below(2)) net.pause((["up", "down", undefined] as const)[below(3)]);
				else net.resume();
				break;
			default: {
				const key = keys[below(keys.length)];
				const old = windows.get(key)!;
				const from = below(5) === 0 ? below(30) : Math.max(0, old.from + below(3) - 1);
				windows.set(key, { from, to: from + 6 + below(5) });
				query.setWindow(from, windows.get(key)!.to, key);
				shown = look();
			}
		}
		if (below(2)) net.step();
		if (below(3)) await vi.advanceTimersByTimeAsync(below(3) === 0 ? below(600) : 0);
		expect(wrong, `step ${step}`).toEqual([]);
	}
	net.resume();
	await vi.advanceTimersByTimeAsync(100);
	await Promise.all(results);
	expect(wrong).toEqual([]);
	release();
	await vi.advanceTimersByTimeAsync(2_000);
	// Rows stay where own edits put them, so the order is compared after a fresh look.
	query.update({ definition: grouped ? { group: { columnId: STATUS, showEmptyGroups: true } } : {}, timeZone: "UTC" });
	for (const key of keys) query.setWindow(0, 200, key);
	await vi.advanceTimersByTimeAsync(0);
	expect(query.state.get()).toMatchObject({ status: "ready", total: server.rows.length, waiting: { count: 0 } });
	for (const key of keys) {
		const rows = server.rows.filter((row) => !grouped || `=${row.cells[STATUS]}` === key);
		expect(rows.map((_, i) => query.rows.get().at(i, key))).toMatchObject(rows.map(({ id, cells }) => ({ id, cells })));
	}
	const asked = server.of("table.window").length;
	await vi.advanceTimersByTimeAsync(2_000);
	expect(server.of("table.window")).toHaveLength(asked);
	session.close();
}

/** A board without a connection: every card is there once, in the column of its status unless it is pinned or held, and the counts are right. */
async function playOffline(seed: number): Promise<void> {
	const below = random(seed);
	const server = serverWith(16);
	const net = connectTo(server);
	const session = net.client.open("doc_table");
	await vi.advanceTimersByTimeAsync(0);
	const table = session.table!;
	const sorts = [{ columnId: NAME, direction: "asc" as const }];
	const query = table.openQuery({ definition: { group: { columnId: STATUS, showEmptyGroups: true }, ...(below(2) && { sorts }) } });
	for (const key of GROUPS) query.setWindow(0, 60, key);
	await vi.advanceTimersByTimeAsync(0);
	const cards = () => GROUPS.map((key) => Array.from({ length: 60 }, (_, i) => query.rows.get().at(i, key)).filter((row) => row !== undefined));
	const wrong: string[] = [];
	const check = () => {
		const { groups, total } = query.state.get();
		const shown = cards();
		const all = shown.flat().map((row) => row.id);
		if (all.length !== total || new Set(all).size !== total) wrong.push(`${total} cards: ${all}`);
		groups!.forEach((group, i) => {
			if (group.count !== shown[i]!.length) wrong.push(`${group.key} has ${shown[i]!.length} cards, not ${group.count}`);
		});
	};
	query.state.subscribe(check);
	query.rows.subscribe(check);
	for (let round = 0; round < 3; round++) {
		net.setOnline(false);
		await vi.advanceTimersByTimeAsync(0);
		let release: (() => void) | undefined;
		let made = 0;
		for (let step = 0; step < 14; step++) {
			const all = cards().flat();
			const [a, b] = [all[below(all.length)]!, all[below(all.length)]!];
			const value = VALUES[below(3)]! || null;
			switch (below(10)) {
				case 0:
				case 1:
				case 2:
				case 3:
					table.edit([{ op: "cells.set", rows: [{ rowId: a.id, cells: { [STATUS]: value } }, ...(below(3) || a === b ? [] : [{ rowId: b.id, cells: { [STATUS]: VALUES[below(2)]! } }])] }]);
					break;
				case 4:
					if (a !== b) table.edit([{ op: "rows.move", rowIds: [a.id], place: { after: b.id, before: null }, set: { [STATUS]: b.cells[STATUS] ?? null } }]);
					break;
				case 5:
					if (below(2)) table.edit([{ op: "rows.insert", rows: [{ rowId: `row_f${round}${++made}x`, cells: { [NAME]: `f${made}`, [STATUS]: value } }], place: { after: a.id, before: null } }]);
					else if (all.length > 4) table.edit([{ op: "rows.delete", rowIds: [a.id] }]);
					break;
				case 6:
					if (table.canUndo.get()) void table.undo();
					break;
				case 7:
					if (table.canRedo.get()) void table.redo();
					break;
				case 8:
					query.pin(below(2) ? a.id : null);
					break;
				default:
					if (release) release();
					release = release ? undefined : query.hold();
			}
			if (below(2)) await vi.advanceTimersByTimeAsync(0);
			expect(wrong, `step ${step}`).toEqual([]);
		}
		release?.();
		query.pin(null);
		await vi.advanceTimersByTimeAsync(0);
		cards().forEach((rows, i) => {
			for (const row of rows) expect(row.cells[STATUS] ?? "", row.id).toBe(VALUES[i]);
		});
		const counts = cards().map((rows) => rows.length);
		const seen = new Set<string>();
		const stop = query.state.subscribe(() => void seen.add(query.state.get().groups!.map((group) => group.count).join()));
		net.setOnline(true);
		await vi.advanceTimersByTimeAsync(1_500);
		stop();
		expect([...seen].filter((now) => now !== counts.join())).toEqual([]);
		expect(wrong).toEqual([]);
		expect(query.state.get()).toMatchObject({ total: server.rows.length, waiting: { count: 0 } });
		cards().forEach((rows, i) => {
			const expected = server.rows.filter((row) => (row.cells[STATUS] || "") === VALUES[i]);
			// Places in a sorted group are those of the server, which other tests compare.
			expect(rows.map((row) => [row.id, row.cells[NAME]]).sort()).toEqual(expected.map((row) => [row.id, row.cells[NAME]]).sort());
		});
	}
	session.close();
}

describe("random crossing edits", () => {
	const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env;
	const first = Number(env?.TABLE_SEED ?? 1);
	const count = Number(env?.TABLE_SEEDS ?? 150);
	for (let seed = first; seed < first + count; seed++) it(`converge with seed ${seed}`, () => play(seed));
	for (let seed = first; seed < first + count; seed++) it(`converge while the inputs change with seed ${seed}`, () => play(seed, true));
	for (let seed = first; seed < first + count; seed++) it(`never flicker at the edges of a window with seed ${seed}`, () => playAtEdges(seed));
	for (let seed = first; seed < first + Math.min(count, 100); seed++) it(`keep every card in its column offline with seed ${seed}`, () => playOffline(seed));
});
