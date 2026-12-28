/** SQLite as WebAssembly, and that it stays out of what is shipped. */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { DocumentSession } from "@pika/documents";
import { afterEach, expect, it } from "vitest";
import { createMemoryTables } from "../../src/memory/index.ts";
import { ada, loadText, openDatabase } from "./setup.ts";

const sessions: DocumentSession[] = [];
afterEach(() => {
	for (const session of sessions.splice(0)) session.close();
});
async function until(check: () => boolean): Promise<void> {
	for (let i = 0; i < 400 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
	expect(check()).toBe(true);
}

it("opens a table on the official WebAssembly build, with rows, edits, and rollback", async () => {
	const { textModule } = await loadText();
	const memory = await createMemoryTables({ text: textModule, tables: [{ id: "doc_1", title: "Seeded", rows: 2_000, columns: 12 }] });
	const session = memory.client.open("doc_1");
	sessions.push(session);
	await until(() => session.connection.get().state === "live");
	const table = session.table!;
	const primary = table.schema.get()!.primaryColumnId;
	const query = table.openQuery({ definition: { sorts: [{ columnId: primary, direction: "asc" }] } });
	query.setWindow(0, 50);
	await until(() => query.state.get().status === "ready" && query.rows.get().at(49) !== undefined);
	expect(query.state.get().total).toBe(2_000);
	expect(await table.edit([{ op: "cells.set", rows: [{ rowId: "row_0000001", cells: { [primary]: "中文 ä" } }] }]).result).toMatchObject({ ok: true });
	const agent = memory.tableAgent(ada);
	const primaryName = table.schema.get()!.columns[0]!.name;
	expect(agent.editRows("doc_1", [{ insert: { [primaryName]: "x" }, page: "text" }, { update: "row_0000001", cells: { [primaryName]: "no" }, expected: { [primaryName]: "wrong" } }])).toMatchObject({ ok: false });
	expect(agent.describe("doc_1").rows).toBe(2_000);
	const [version] = memory.table("doc_1").listVersions().items;
	const old = await session.openVersion(version!.id);
	sessions.push(old);
	expect(old.table!.schema.get()?.columns).toHaveLength(12);
	const created = await memory.client.create({ type: "table", title: "New", idempotencyKey: "k" });
	expect(memory.table(created.id).reads.rowCount).toBe(0);
	expect((await memory.client.list()).items).toHaveLength(2);
}, 30_000);

it("gives the same rows for the same seed on both databases", async () => {
	const { textModule } = await loadText();
	const seed = { id: "doc_1", title: "T", rows: 200, columns: 10, seed: 7 };
	const both = await Promise.all([createMemoryTables({ text: textModule, tables: [seed] }), createMemoryTables({ text: textModule, tables: [seed], openDatabase })]);
	const texts = both.map((memory) => memory.table("doc_1").reads.query({ limit: 200 }).rows.map((row) => JSON.stringify(row.cells)));
	expect(texts[0]).toEqual(texts[1]);
}, 30_000);

it("answers after a delay, in order", async () => {
	const { textModule } = await loadText();
	const memory = await createMemoryTables({ text: textModule, openDatabase, tables: [{ id: "doc_1", title: "T", rows: 10, columns: 3 }] });
	memory.setDelay(40);
	const started = Date.now();
	const session = memory.client.open("doc_1");
	sessions.push(session);
	await until(() => session.connection.get().state === "live");
	expect(Date.now() - started).toBeGreaterThanOrEqual(110);
	memory.failNext("get");
	await expect(memory.client.get("doc_1")).rejects.toMatchObject({ code: "unavailable" });
	expect((await memory.client.get("doc_1")).title).toBe("T");
});

const PACKAGE = resolve(import.meta.dirname, "../..");
/** Every file that `entry` imports, with `import()` too, as far as it belongs to the package; and the packages it names. */
function reached(entry: string): { files: Set<string>; packages: Set<string> } {
	const [files, packages] = [new Set<string>(), new Set<string>()];
	const visit = (file: string) => {
		if (files.has(file)) return;
		files.add(file);
		for (const [, name] of readFileSync(file, "utf8").matchAll(/(?:from|import)\s*\(?\s*"([^"]+)"/g)) {
			if (name!.startsWith(".")) visit(join(dirname(file), name!));
			else packages.add(name!);
		}
	};
	visit(entry);
	return { files, packages };
}

it("keeps SQLite out of everything but the entry for development", () => {
	const manifest = JSON.parse(readFileSync(join(PACKAGE, "package.json"), "utf8")) as { exports: Record<string, string>; dependencies: object; devDependencies: object };
	expect(manifest.dependencies).not.toHaveProperty(["@sqlite.org/sqlite-wasm"]);
	expect(manifest.devDependencies).toHaveProperty(["@sqlite.org/sqlite-wasm"]);
	for (const [name, entry] of Object.entries(manifest.exports)) {
		const { files, packages } = reached(join(PACKAGE, entry));
		const uses = packages.has("@sqlite.org/sqlite-wasm") || [...files].some((file) => file.includes("/src/memory/"));
		expect([name, uses]).toEqual([name, name === "./memory"]);
	}
	// Who uses it loads it on demand, where the bundler can drop it from what is shipped.
	const users: string[] = [];
	const search = (dir: string) => {
		for (const name of readdirSync(dir)) {
			const path = join(dir, name);
			if (name === "node_modules" || name === "dist") continue;
			if (statSync(path).isDirectory()) search(path);
			else if (/\.tsx?$/.test(name) && readFileSync(path, "utf8").includes("@pika/docs-table/memory")) users.push(path);
		}
	};
	for (const dir of ["../../apps/web/src", "../../workers/pika-docs/src", "../documents/src"]) if (existsSync(join(PACKAGE, dir))) search(join(PACKAGE, dir));
	for (const path of users) {
		const text = readFileSync(path, "utf8");
		expect(text, path).not.toMatch(/^import (?!type).*@pika\/docs-table\/memory/m);
		expect(text, path).toMatch(/import\.meta\.env\.DEV/);
	}
});
