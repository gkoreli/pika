import type { JsonValue } from "@pika/documents";
import { authorKey, type FilterNode, type QueryDefinition, type SummaryKind, type TableQueryInput } from "@pika/documents/table";
import { afterAll, describe, expect, it, onTestFailed } from "vitest";
import { canonical } from "../../src/engine/schema.ts";
import { columnType } from "../../src/index.ts";
import { compute, type PlainRow, summarize } from "./naive.ts";
import { step } from "./steps.ts";
import { ADA, Client, COLUMNS, OWNER, PI, type Random, World } from "./world.ts";

const SEEDS = process.env.PIKA_TABLE_SEED ? [Number(process.env.PIKA_TABLE_SEED)] : Array.from({ length: Number(process.env.PIKA_TABLE_SEEDS ?? 40) }, (_, i) => 1_000 + i);
const ZONES = ["UTC", "Europe/Berlin", "America/New_York", "Pacific/Kiritimati", "Asia/Shanghai"];
const KNOWN = COLUMNS.filter((column) => column.type !== "formula");

function condition(random: Random): FilterNode {
	const column = random.pick(KNOWN);
	const op = random.pick(columnType(column.type).operators);
	const value = (): JsonValue => {
		if (random.chance(0.05)) return null;
		if (["any_of", "none_of", "all_of"].includes(op)) {
			return column.type.endsWith("_by") ? random.some([OWNER, PI, ADA].map(authorKey), 2) : random.some(["opt_todo", "opt_doing", "opt_done", "opt_gone"], 2);
		}
		if (["text", "link", "file"].includes(column.type)) return random.pick(["zurich", "É", "京", "a", "A.org", "ss", "ß", "https://a.org", "PDF", "%", "fi", "1", "\n", ""]);
		if (column.type === "checkbox") return random.chance(0.5);
		if (column.type === "number") return random.pick([0, 1, 1234.5, 0.30000000000000004, -5, 1e21]);
		return random.chance(0.4) ? { daysFromToday: random.int(5) - 2 } : random.pick(["2026-03-28", "2026-03-29", "2026-04-01", "2026-03-30T10:00".slice(0, 10)]);
	};
	return { columnId: column.id, type: column.type, op, ...(!op.includes("empty") && { value: value() }) } as FilterNode;
}
function filter(random: Random, depth = 0): FilterNode {
	if (depth > 2 || random.chance(0.4)) return condition(random);
	return { op: random.pick(["and", "or"] as const), filters: Array.from({ length: random.int(4) }, () => filter(random, depth + 1)) };
}
function query(random: Random): TableQueryInput & { definition: QueryDefinition } {
	const summed = random.some(KNOWN, 4);
	return {
		definition: {
			...(random.chance(0.5) && { filter: filter(random) }),
			...(random.chance(0.7) && { sorts: random.some(KNOWN, 3).map((column) => ({ columnId: column.id, direction: random.pick(["asc", "desc"] as const) })) }),
			...(random.chance(0.5) && {
				group: {
					columnId: random.pick(KNOWN.filter((column) => columnType(column.type).groupable)).id,
					...(random.chance(0.5) && { direction: random.pick(["asc", "desc"] as const) }),
					...(random.chance(0.5) && { showEmptyGroups: true }),
				},
			}),
			summaries: summed.map((column) => ({ columnId: column.id, kinds: random.some(columnType(column.type).summaries, 3) })),
		},
		...(random.chance(0.25) && { search: random.pick(["zurich", "京", "1,234", "1234", "2026-03-2", "to do", "成", "pi", "Owner", "09:30", "a"]) }),
		...(random.chance(0.2) && { quickFilter: condition(random) }),
		...(random.chance(0.6) && { timeZone: random.pick(ZONES) }),
	};
}

function check(world: World, client: Client): void {
	const expected = compute(world.columns, world.rows, client.input, world.now);
	expect(client.waiting).toBe(0);
	expect(client.ids, JSON.stringify(client.input)).toEqual(expected.ids);
	expect(client.groups?.map(({ key, count, from }) => ({ key, count, from }))).toEqual(expected.groups);
	const cells = (row: PlainRow) => ({ id: row.id, cells: row.cells });
	expect(client.shown().map((row) => ({ id: row.id, cells: row.cells }))).toEqual(expected.rows.map(cells));
	expect(client.shown().filter((row) => row.moved || row.deleted)).toEqual([]);
	summaries(world, client, expected.rows, client.summaries);
	for (const group of client.groups ?? []) summaries(world, client, expected.rows.slice(group.from, group.from + group.count), group.summaries);
}
function summaries(world: World, client: Client, rows: PlainRow[], given: unknown): void {
	for (const { columnId, kinds } of client.input.definition.summaries ?? []) {
		const column = world.columns.find((c) => c.id === columnId)!;
		for (const kind of kinds as SummaryKind[]) {
			const [got, wanted] = [(given as Record<string, Record<string, unknown>>)[columnId]![kind], summarize(column, kind, rows)];
			if (kind === "sum" || kind === "average") {
				if (wanted === null) expect(got).toBeNull();
				else expect(Math.abs((got as number) - (wanted as number))).toBeLessThanOrEqual(Math.max(1e-9, Math.abs(wanted as number) * 1e-9 + 1e-6 * 1e10 * Number(rows.some((row) => Math.abs((row.cells.col_num as number) ?? 0) > 1e18))));
			} else expect(got).toEqual(wanted);
		}
	}
}
let spliced = 0;
/** A single seed can have queries without rows. */
afterAll(() => {
	if (SEEDS.length > 1) expect(spliced).toBeGreaterThan(0);
});
function announce(seed: number): void {
	onTestFailed(() => console.error(`repeat with PIKA_TABLE_SEED=${seed}`));
}

describe("random queries and changes agree with a plain computation", () => {
	it.each(SEEDS)("seed %i: orders are patched and applied", (seed) => {
		announce(seed);
		const world = new World(seed);
		const { random, engine } = world;
		for (let i = 0; i < 12; i++) engine.edit({ changeId: world.newChangeId(), author: OWNER, ops: step(world, OWNER) });
		const clients = Array.from({ length: 4 }, (_, i) => new Client(world, `q${i}`, query(random)));
		for (const client of clients) check(world, client);
		for (let i = 0; i < 40; i++) {
			world.now += random.pick([1, 60_000, 3_600_000, 20 * 3_600_000]);
			const author = random.pick([OWNER, PI, ADA]);
			const result = engine.edit({ changeId: world.newChangeId(), author, ops: step(world, author) }).result;
			expect(result).toMatchObject({ ok: true });
			// Some changes come together.
			if (random.chance(0.3)) continue;
			for (const client of clients) {
				client.receive(client.query.others());
				client.apply();
				check(world, client);
			}
		}
	});

	it.each(SEEDS)("seed %i: own edits are spliced in, the edits of others wait", (seed) => {
		announce(seed);
		const world = new World(seed);
		const { random, engine } = world;
		for (let i = 0; i < 12; i++) engine.edit({ changeId: world.newChangeId(), author: OWNER, ops: step(world, OWNER) });
		const own = Array.from({ length: 2 }, (_, i) => new Client(world, `q${i}`, query(random)));
		const other = new Client(world, "q9", query(random));
		const queries = new Map(own.map((client, i) => [`q${i}`, client.query]));
		const history: { changeId: string; before: PlainRow[] }[] = [];
		for (let i = 0; i < 40; i++) {
			world.now += 60_000;
			const changeId = world.newChangeId();
			const mine = random.chance(0.7);
			const undo = mine && history.length > 0 && random.chance(0.3);
			if (undo) {
				const { changeId: target, before } = history.pop()!;
				const present = new Map(world.rows.map((row) => [row.id, row]));
				const { messages, result } = engine.reverse({ changeId, author: OWNER, target, client: { queries } });
				expect(result.refused).toEqual([]);
				// Same cells as before; edited now, where something was taken back.
				const strip = (row: PlainRow) => canonical({ ...row.cells, col_edit: 0, col_editby: 0 });
				world.rows = before;
				for (const row of world.rows) {
					const now = present.get(row.id);
					if (!now) continue;
					const changed = strip(now) !== strip(row);
					row.cells.col_edit = now.cells.col_edit!;
					row.cells.col_editby = now.cells.col_editby!;
					if (changed) world.edited(row, OWNER);
				}
				for (const [q, client] of own.entries()) client.receive(messages.filter((m) => "q" in m && m.q === `q${q}`));
			} else {
				const before = world.copy();
				const author = mine ? OWNER : PI;
				const ops = step(world, author);
				const { messages, result } = engine.edit({ changeId, author, ops, ...(mine && { client: { queries } }) });
				expect(result).toMatchObject({ ok: true });
				if (mine) {
					history.push({ changeId, before });
					for (const [q, client] of own.entries()) {
						const sent = messages.filter((m) => "q" in m && m.q === `q${q}`);
						expect(sent.filter((m) => m.t === "table.revision").length).toBeLessThanOrEqual(1);
						client.receive(sent);
					}
				} else {
					history.length = 0;
					const places = own.map((client) => [...client.ids]);
					for (const client of own) client.receive(client.query.others());
					expect(own.map((client) => client.ids)).toEqual(places);
				}
			}
			for (const client of [...own, other]) {
				client.receive(client.query.others());
				// Whatever the places are, the values are the present ones.
				for (const row of client.shown()) {
					const plain = world.rows.find((r) => r.id === row.id);
					if (plain) expect(row.cells).toEqual(plain.cells);
					else expect(row.deleted).toBe(true);
				}
				// Rows without a mark are where they belong.
				const expected = compute(world.columns, world.rows, client.input, world.now).ids;
				const settled = client.shown().filter((row) => !row.moved && !row.deleted).map((row) => row.id);
				expect(settled).toEqual(expected.filter((id) => settled.includes(id)));
				if (client.waiting === 0 && !client.shown().some((row) => row.moved)) expect(client.ids).toEqual(expected);
			}
			if (random.chance(0.2)) {
				for (const client of [...own, other]) {
					client.apply();
					check(world, client);
				}
			}
		}
		for (const client of own) spliced += client.spliced;
	});
});
