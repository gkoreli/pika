/** The text of row pages in versions: kept when it is first written after a version, read, restored, and trimmed. */
import type { DocumentVersion } from "@pika/documents";
import type { DocumentStorage } from "@pika/documents/storage";
import * as Y from "yjs";
import { afterEach, beforeEach, describe, expect, it, onTestFailed, vi } from "vitest";
import { randomFrom } from "../../src/engine/seed.ts";
import { ada, codeOf, ID, loadText, opened, pass, rowId, type Setup, setup } from "./setup.ts";

let made: Setup | undefined;
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
	made?.close();
	made = undefined;
	vi.useRealTimers();
});
async function start(count = 10) {
	const { sourceOf } = await loadText();
	made = await setup(count);
	const { tables } = made;
	const first = await made.open();
	const server = () => tables.table(ID);
	const textOf = (state: Uint8Array | undefined): string => {
		const doc = new Y.Doc();
		if (state) Y.applyUpdate(doc, state);
		return sourceOf(doc).toString();
	};
	/** As another window would write it. */
	const write = (i: number, text: string) => {
		const doc = new Y.Doc();
		Y.applyUpdate(doc, server().pageContent(rowId(i), new Uint8Array([0])));
		const before = Y.encodeStateVector(doc);
		const source = sourceOf(doc) as ReturnType<typeof sourceOf> & { delete(at: number, length: number): void };
		doc.transact(() => {
			source.delete(0, source.length);
			source.insert(0, text);
		});
		server().applyPageUpdate(rowId(i), Y.encodeStateAsUpdate(doc, before));
	};
	const now = (i: number) => textOf(server().pageContent(rowId(i), new Uint8Array([0])));
	const at = (versionId: string, i: number) => textOf(server().pageOfVersion(versionId, rowId(i)));
	const name = (id: string) => (server().execute({ type: "version.create", versionId: id, name: id }) as unknown as DocumentVersion).id;
	const restore = (versionId: string, id: string) => void server().execute({ type: "version.restore", versionId, newVersionId: id });
	const drop = (id: string) => {
		const authority = server() as unknown as { step(run: () => void): void; dropVersions(ids: string[]): void };
		authority.step(() => authority.dropVersions([id]));
	};
	return { ...made, ...first, sourceOf, server, write, now, at, name, restore, drop, agent: tables.tableAgent(ada) };
}
type Server = ReturnType<Awaited<ReturnType<typeof start>>["server"]>;
const storageOf = (server: Server) => (server as unknown as { storage: DocumentStorage }).storage;
const pastOf = (server: Server, versionId: string) => storageOf(server).listRecords(`page-past:${versionId}`) as { rowId: string; bytes: number }[];

describe("the pages of a version", () => {
	it("cost nothing until they are written, and then once", async () => {
		const world = await start();
		for (let i = 0; i < 5; i++) world.write(i, `page ${i}`);
		world.name("ver_1");
		expect(pastOf(world.server(), "ver_1")).toEqual([]);
		for (let i = 0; i < 20; i++) world.write(2, `new ${i}`);
		expect(pastOf(world.server(), "ver_1")).toMatchObject([{ rowId: rowId(2) }]);
		expect([world.at("ver_1", 1), world.at("ver_1", 2), world.now(2)]).toEqual(["page 1", "page 2", "new 19"]);
		// An agent writes them too, and a refused edit leaves nothing.
		world.name("ver_2");
		expect(world.agent.editRows(ID, [{ page: rowId(3), ops: [{ op: "append", content: "x" } as never] }, { update: rowId(1), cells: { Name: "x" }, expected: { Name: "wrong" } }])).toMatchObject({ ok: false });
		expect(pastOf(world.server(), "ver_2")).toEqual([]);
	});
	it("come back as new edits in open windows, and restoring what was before takes that back", async () => {
		const world = await start();
		world.write(1, "one two three");
		world.write(2, "stays");
		const page = world.table.openRowText(rowId(1));
		await pass();
		// Of a word that does not change, as an anchor has it.
		const place = Y.createRelativePositionFromTypeIndex(world.sourceOf(page.doc) as never, 8);
		const saving = world.session.createVersion("v");
		await pass();
		const version = await saving;
		page.doc.transact(() => world.sourceOf(page.doc).insert(0, "zero "), page.localOrigin);
		await pass(1_000);
		expect(world.now(1)).toBe("zero one two three");
		const restoring = world.session.restoreVersion(version.id);
		await pass(1_000);
		await restoring;
		expect([world.now(1), world.sourceOf(page.doc).toString(), world.now(2)]).toEqual(["one two three", "one two three", "stays"]);
		expect(Y.createAbsolutePositionFromRelativePosition(place, page.doc)?.index).toBe(8);
		page.doc.transact(() => world.sourceOf(page.doc).insert(0, "still live: "), page.localOrigin);
		await pass(1_000);
		expect(page.connection.get()).toMatchObject({ state: "live", unsavedUpdates: 0 });
		expect(world.now(1)).toBe("still live: one two three");
		// The version before the restore has everything it replaced.
		const items = world.server().listVersions().items;
		const before = items[items.findIndex((item) => item.kind === "restore") + 1]!;
		expect(before.kind).toBe("auto");
		const back = world.session.restoreVersion(before.id);
		await pass(1_000);
		await back;
		expect([world.now(1), world.sourceOf(page.doc).toString()]).toEqual(["zero one two three", "zero one two three"]);
	});
	it("come with rows that come back, and go where there were none", async () => {
		const world = await start();
		const query = await opened(world.table);
		world.write(1, "old");
		world.name("ver_1");
		world.write(1, "newer");
		world.write(2, "made later");
		world.table.edit([{ op: "rows.delete", rowIds: [rowId(1)] }]);
		await pass(1_000);
		expect(query.rows.get().byId(rowId(2))?.hasPage).toBe(true);
		const opening = world.session.openVersion("ver_1");
		await pass();
		const old = await opened((await opening).table!);
		expect([1, 2].map((i) => old.rows.get().byId(rowId(i))?.hasPage ?? false)).toEqual([true, false]);
		world.restore("ver_1", "ver_r");
		await pass(1_000);
		expect([world.now(1), world.now(2)]).toEqual(["old", ""]);
		expect([1, 2].map((i) => query.rows.get().byId(rowId(i))?.hasPage ?? false)).toEqual([true, false]);
	});
	it("can be read in an old version, but not written", async () => {
		const world = await start();
		world.write(1, "old");
		world.name("ver_1");
		world.write(1, "new");
		world.write(2, "later");
		world.table.edit([{ op: "rows.insert", rows: [{ rowId: "row_new", cells: {} }], place: "start" }]);
		const opening = world.session.openVersion("ver_1");
		await pass();
		const version = await opening;
		const pages = [rowId(1), rowId(2), "row_new"].map((id) => version.table!.openRowText(id));
		expect(pages[0]!.connection.get().state).toBe("connecting");
		await pass();
		expect(pages.map((page) => world.sourceOf(page.doc).toString())).toEqual(["old", "", ""]);
		expect(pages.map((page) => page.connection.get().state)).toEqual(["live", "live", "rejected"]);
		expect(pages[2]!.connection.get().error?.code).toBe("not_found");
		expect(pages.every((page) => page.readOnly)).toBe(true);
		pages[0]!.doc.transact(() => world.sourceOf(pages[0]!.doc).insert(0, "x"), pages[0]!.localOrigin);
		await pass(1_000);
		expect([world.now(1), world.at("ver_1", 1)]).toEqual(["new", "old"]);
		// The line breaks while it is asked for.
		world.tables.setDelay(50);
		const again = version.table!.openRowText(rowId(1));
		await pass(20);
		world.tables.setOnline(false);
		await pass(100);
		expect(again.connection.get().state).not.toBe("live");
		world.tables.setOnline(true);
		await pass(5_000);
		expect([world.sourceOf(again.doc).toString(), again.connection.get().state]).toEqual(["old", "live"]);
		again.close();
		expect(await codeOf(Promise.resolve().then(() => world.server().pageOfVersion("ver_none", rowId(1))))).toBe("not_found");
	});
	it("stay within their size: automatic versions go, named ones stay whole", async () => {
		const world = await start();
		const big = (i: number) => `${i} ${"x".repeat(1_500_000)}`;
		world.write(1, big(0));
		world.name("ver_named");
		for (let i = 1; i <= 12; i++) {
			// Another version every ten minutes.
			await pass(11 * 60_000);
			world.write(1, big(i));
		}
		const kinds = () => world.server().listVersions().items.map((version) => version.kind);
		expect(kinds().filter((kind) => kind === "auto").length).toBeGreaterThan(8);
		for (let i = 0; i < 64; i++) world.server().edit({ changeId: `chg_s${i}`, ops: [{ op: "cells.set", rows: [{ rowId: rowId(3), cells: { col_name: `v${i}` } }] }] });
		await pass(5_000);
		while (world.server().maintain());
		const { items } = world.server().listVersions();
		const kept = items.reduce((sum, { id }) => sum + pastOf(world.server(), id).reduce((all, { bytes }) => all + bytes, 0), 0);
		expect(kept).toBeLessThanOrEqual(8 * 1024 * 1024);
		expect(kept).toBeGreaterThan(4 * 1024 * 1024);
		expect(world.at("ver_named", 1)).toBe(big(0));
	}, 60_000);
});

const SEEDS = process.env.TABLE_SEED ? [Number(process.env.TABLE_SEED)] : Array.from({ length: Number(process.env.TABLE_SEEDS ?? 40) }, (_, i) => i + 1);
it.each(SEEDS)("versions keep every page as it was, whatever is written, restored, and deleted: seed %i", async (seed) => {
	onTestFailed(() => console.error(`repeat with TABLE_SEED=${seed}`));
	const random = randomFrom(seed);
	const below = (n: number) => Math.floor(random() * n);
	const world = await start(6);
	const { server } = world;
	let present = new Map<number, string>();
	let gone = new Set<number>();
	const versions = new Map<string, { pages: Map<number, string>; gone: Set<number> }>();
	const known = (id: string) => versions.set(id, { pages: new Map(present), gone: new Set(gone) });
	for (let step = 0; step < 60; step++) {
		await pass(1_000);
		const i = below(6);
		switch (below(9)) {
			case 0: case 1: case 2: case 3:
				if (gone.has(i)) break;
				present.set(i, `${step} ${"word ".repeat(below(5))}`);
				world.write(i, present.get(i)!);
				break;
			case 4: case 5:
				known(world.name(`ver_${step}`));
				break;
			case 6: {
				const id = [...versions.keys()][below(versions.size || 1)];
				if (!id) break;
				world.restore(id, `ver_r${step}`);
				// Pages of rows that this deletes stay as they are, unseen, until the rows come back.
				const old = versions.get(id)!;
				present = new Map([...present].filter(([k]) => old.gone.has(k)));
				for (const [k, text] of old.pages) if (!old.gone.has(k)) present.set(k, text);
				gone = new Set(old.gone);
				known(`ver_r${step}`);
				break;
			}
			case 7: {
				const id = [...versions.keys()][below(versions.size || 1)];
				if (!id) break;
				world.drop(id);
				versions.delete(id);
				break;
			}
			default:
				if (random() < 0.4) world.tables.hibernate(ID);
				else if (gone.size < 3 && !gone.has(i)) {
					gone.add(i);
					server().edit({ changeId: `chg_d${step}`, ops: [{ op: "rows.delete", rowIds: [rowId(i)] }] });
				}
		}
		for (let k = 0; k < 6; k++) if (!gone.has(k)) expect(world.now(k), `now ${k}`).toBe(present.get(k) ?? "");
		// Reading an old version costs as much as restoring it.
		if (step % 6 > 0 && step < 59) continue;
		for (const [id, version] of versions) {
			for (let k = 0; k < 6; k++) if (!version.gone.has(k)) expect(world.at(id, k), `${id} ${k} at step ${step}`).toBe(version.pages.get(k) ?? "");
		}
	}
	const { items } = server().listVersions(undefined, 500);
	const pastBytes = storageOf(server()).getRecord("page-past", "bytes") ?? 0;
	expect(pastBytes).toBe(items.reduce((sum, { id }) => sum + pastOf(server(), id).reduce((all, { bytes }) => all + bytes + 100, 0), 0));
}, 30_000);
