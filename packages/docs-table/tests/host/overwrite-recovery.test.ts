/** When the owner writes over another's value, the owner's stays, Undo brings the other's back, and an older version in History shows it. */
import type { DocumentSession } from "@pika/documents";
import { createMemoryLocalStore } from "@pika/documents/browser";
import type { CellValue } from "@pika/documents/table";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ada, ID, names, opened, pass, rowId, type Setup, set, setup } from "./setup.ts";

let made: Setup | undefined;
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
	made?.close();
	made = undefined;
	vi.useRealTimers();
});

async function start(count = 10) {
	made = await setup(count);
	const local = createMemoryLocalStore();
	const net = made.tables.addClient({ local });
	const first = await made.open(net);
	const query = await opened(first.table);
	return { ...made, local, net, ...first, query, server: () => made!.tables.table(ID) };
}
type World = Awaited<ReturnType<typeof start>>;

function agentWrite({ tables }: World, i: number, value: CellValue, agent = ada): void {
	const writer = tables.tableAgent(agent);
	const expected = writer.row(ID, { row: rowId(i) }).row.cells.Name ?? null;
	expect(writer.editRows(ID, [{ update: rowId(i), cells: { Name: value as never }, expected: { Name: expected } }])).toMatchObject({ ok: true });
}
const stored = (world: World, i: number) => world.server().reads.row({ row: rowId(i) }).row.cells.Name ?? null;

async function versionValues(session: DocumentSession, i: number): Promise<CellValue[]> {
	const listing = session.listVersions();
	await pass(500);
	const { items } = await listing;
	const values: CellValue[] = [];
	for (const v of items) {
		const opening = session.openVersion(v.id);
		await pass(500);
		const view = await opening;
		try {
			const query = await opened(view.table!);
			values.push(names(query, i, i + 1)[0] ?? null);
		} finally {
			view.close();
		}
	}
	return values;
}

describe("after overwriting another's value in a table", () => {
	it("online: the owner's value stays, Undo brings the agent's value back, and History shows it", async () => {
		const world = await start();
		agentWrite(world, 1, "South gate");
		await pass(1_000);
		expect(stored(world, 1)).toBe("South gate");

		const edit = world.table.edit(set(rowId(1), "Mine"));
		await pass(1_000);
		expect(await edit.result).toMatchObject({ ok: true });
		expect(stored(world, 1)).toBe("Mine");
		expect(names(world.query, 1, 2)).toEqual(["Mine"]);

		// History has an older version with the agent's value.
		expect(await versionValues(world.session, 1)).toContain("South gate");

		// Undo brings the agent's value back.
		const undoing = world.table.undo();
		await pass(1_000);
		expect(await undoing).toMatchObject({ undone: 1, refused: [] });
		expect(stored(world, 1)).toBe("South gate");
		expect(names(world.query, 1, 2)).toEqual(["South gate"]);
	});

	it("offline: on reconnect, Undo brings the agent's value back and History shows it", async () => {
		const world = await start();
		world.net.setOnline(false);
		await pass(100);
		const edit = world.table.edit(set(rowId(1), "Mine"));
		await pass(100);
		agentWrite(world, 1, "South gate");
		world.net.setOnline(true);
		await pass(1_000);
		expect(await edit.result).toMatchObject({ ok: true });
		expect(stored(world, 1)).toBe("Mine");

		expect(await versionValues(world.session, 1)).toContain("South gate");

		const undoing = world.table.undo();
		await pass(1_000);
		expect(await undoing).toMatchObject({ undone: 1, refused: [] });
		expect(stored(world, 1)).toBe("South gate");
	});

	it("offline across a reload: History still has an older version with the agent's value", async () => {
		const world = await start();
		world.net.setOnline(false);
		await pass(100);
		world.table.edit(set(rowId(1), "Mine"));
		await pass(100);
		world.session.close();
		await pass(100);
		agentWrite(world, 1, "South gate");

		const again = await world.open(world.tables.addClient({ local: world.local }));
		await pass(1_000);
		expect(stored(world, 1)).toBe("Mine");

		expect(await versionValues(again.session, 1)).toContain("South gate");
	});

	it("another owner window: Undo brings the other window's value back", async () => {
		const world = await start();
		const second = await world.open(world.tables.addClient());
		const otherEdit = second.table.edit(set(rowId(1), "Other window"));
		await pass(1_000);
		expect(await otherEdit.result).toMatchObject({ ok: true });

		const edit = world.table.edit(set(rowId(1), "Mine"));
		await pass(1_000);
		expect(await edit.result).toMatchObject({ ok: true });
		expect(stored(world, 1)).toBe("Mine");

		const undoing = world.table.undo();
		await pass(1_000);
		expect(await undoing).toMatchObject({ undone: 1, refused: [] });
		expect(stored(world, 1)).toBe("Other window");
	});
});
