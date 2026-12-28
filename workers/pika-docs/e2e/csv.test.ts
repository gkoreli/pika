/** CSV files through the public address of the edge. See `stack.ts` for what it needs. */
import { randomUUID } from "node:crypto";
import { loadavg } from "node:os";
import { type DocumentSession, newId } from "@pika/documents";
import type { CsvColumnTarget, CsvImport, TableColumn, TableSession } from "@pika/documents/table";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ask, type Caller, clientOf, joinNode, type Node, ownerToken, send, signIn, until } from "./people.ts";
import { Stack } from "./stack.ts";
import { seedTable } from "./table-seed.ts";

const DOCUMENTS = "/api/v1/documents";
const FORMAT = { delimiter: ",", header: true, conventions: {} };
const stack = new Stack();
let owner: Caller;
let token: Caller;
let node: Node;
const sessions: DocumentSession[] = [];

beforeAll(async () => {
	await stack.start();
	owner = await signIn(`${stack.origin}/u/alice`, stack.password);
	token = await ownerToken(owner);
	node = await joinNode(owner, "writer", { documentAccess: true });
});
afterEach(({ task }) => {
	for (const session of sessions.splice(0)) session.close();
	if (task.result?.state === "fail") console.error(stack.output());
});
afterAll(() => stack.remove());

async function open(who: Caller, id: string): Promise<{ id: string; session: DocumentSession; table: TableSession }> {
	const session = clientOf(who).open(id);
	sessions.push(session);
	await until(() => session.connection.get().state === "live" && session.table?.schema.get() !== undefined, "a live table");
	return { id, session, table: session.table! };
}
const newTable = async () => open(owner, (await clientOf(owner).create({ type: "table", title: "CSV", idempotencyKey: randomUUID() })).id);
const newColumn = (name: string): CsvColumnTarget => ({ to: "new", column: { id: newId("col"), name, type: "text", options: {} } as TableColumn });
async function* bytesOf(text: string | Uint8Array): AsyncGenerator<Uint8Array> {
	yield typeof text === "string" ? new TextEncoder().encode(text) : text;
}
const importing = (table: TableSession, file: string | Uint8Array, columns: CsvColumnTarget[], more: Partial<CsvImport> = {}) =>
	table.importCsv({ chunks: bytesOf(file), format: FORMAT, columns, invalid: "refuse", ...more });
async function download(pieces: AsyncIterable<Uint8Array>): Promise<Buffer> {
	const parts: Uint8Array[] = [];
	for await (const piece of pieces) parts.push(piece);
	return Buffer.concat(parts);
}
/** About 6 MB. */
const LARGE = `Title,Text\n${Array.from({ length: 3_000 }, (_, i) => `row ${i},${`${i} `.repeat(400)}`).join("\n")}\n`;
const LARGE_COLUMNS = () => [newColumn("Title"), newColumn("Text")];
const rename = (table: TableSession, rowId: string, value: string) => table.edit([{ op: "cells.set", rows: [{ rowId, cells: { [table.schema.get()!.primaryColumnId]: value } }] }]).result;

describe("a CSV file through the edge", () => {
	it("is previewed, imported, and exported by the owner, and by nobody else", async () => {
		const { id, table } = await newTable();
		const text = 'Title,Zeit\n"a, ""b""",Zürich\nc,\n';
		expect((await table.previewCsv(new TextEncoder().encode(text))).columns.map(({ name }) => name)).toEqual(["Title", "Zeit"]);
		expect(await importing(table, text, [{ to: "column", columnId: table.schema.get()!.primaryColumnId }, newColumn("Zeit")]).result).toMatchObject({ rows: 2 });
		expect((await download(table.exportCsv({}))).toString()).toBe(text.replace("Title", "Name"));
		const answer = await send(owner, "POST", `${DOCUMENTS}/${id}/csv/export`, {});
		expect(Object.fromEntries(answer.headers)).toMatchObject({ "content-type": "text/csv; charset=utf-8", "content-disposition": "attachment", "cache-control": "no-store" });
		await answer.arrayBuffer();
		expect((await ask(node, "POST", `${DOCUMENTS}/${id}/csv/export`, {})).status).toBe(403);
		expect((await ask(node, "POST", `/api/node/agent/documents/${id}/csv/export`, {})).status).toBe(404);
		expect((await ask({ base: owner.base, headers: {} }, "POST", `${DOCUMENTS}/${id}/csv/export`, {})).status).toBe(401);
		// A page of another site cannot send a file, with whatever type.
		for (const headers of [{ "content-type": "text/csv", origin: "https://evil.example" }, { "content-type": "text/plain" }] as Record<string, string>[]) {
			const preview = await send(owner, "POST", `${DOCUMENTS}/${id}/csv/preview`, new TextEncoder().encode(text), headers);
			expect([preview.status, headers["content-type"]]).toEqual(["origin" in headers ? 403 : 415, headers["content-type"]]);
		}
	});

	it("whose export is cancelled frees the server at once", async () => {
		const { table } = await newTable();
		await importing(table, LARGE, LARGE_COLUMNS()).result;
		// At most 8 run at the same time, so one that went on would refuse a later one.
		const times: number[] = [];
		for (let i = 0; i < 24; i++) {
			const start = performance.now();
			for (;;) {
				const reader = table.exportCsv({})[Symbol.asyncIterator]();
				try {
					// Also before the first piece.
					const first = reader.next();
					if (i % 2 === 0) expect((await first).done).toBe(false);
					await reader.return!();
					await first;
					break;
				} catch (error) {
					if ((error as { code?: string }).code !== "unavailable" || performance.now() - start > 10_000) throw error;
					await new Promise((resolve) => setTimeout(resolve, 20));
				}
			}
			times.push(performance.now() - start);
		}
		console.log(`24 cancelled exports, the slowest after ${Math.max(...times).toFixed(0)} ms`);
		expect((await download(table.exportCsv({}))).toString()).toContain("row 2999,");
	});

	it("whose import is cancelled leaves nothing, while it is applied and afterwards", async () => {
		const { id, table } = await newTable();
		const job = importing(table, LARGE, LARGE_COLUMNS());
		await until(() => job.progress.get().state === "applying", "the commit");
		job.cancel();
		await expect(job.result).rejects.toMatchObject({ details: { reason: "cancelled" } });
		await until(() => job.progress.get().state === "cancelled", "the end");
		expect((await download(table.exportCsv({}))).toString()).toBe("Name\n");
		const { changeId } = await importing(table, LARGE, LARGE_COLUMNS()).result;
		expect((await send(owner, "DELETE", `${DOCUMENTS}/${id}/csv/imports/${changeId}`)).status).toBe(204);
		expect((await download(table.exportCsv({}))).toString()).toBe("Name\n");
	});

	it("goes on when another window is signed out, stops where the own one is, and fails when the document is deleted", async () => {
		const { id, table } = await newTable();
		const leaving = await signIn(`${stack.origin}/u/alice`, stack.password);
		const theirs = await open(leaving, id);
		const mine = importing(table, LARGE, LARGE_COLUMNS());
		let sent = () => {};
		const slow = theirs.table.importCsv({
			format: FORMAT, columns: LARGE_COLUMNS(), invalid: "refuse",
			chunks: (async function* () {
				yield new Uint8Array(1024 * 1024).fill(97);
				await new Promise<void>((resolve) => (sent = resolve));
				yield new Uint8Array(1024 * 1024).fill(97);
			})(),
		});
		await until(() => slow.progress.get().bytesSent > 0, "the first chunk");
		expect((await ask(leaving, "POST", "/api/v1/logout", {})).status).toBe(200);
		sent();
		await expect(slow.result).rejects.toMatchObject({ code: "unauthorized" });
		expect(await mine.result).toMatchObject({ rows: 3_000 });

		const reader = table.exportCsv({})[Symbol.asyncIterator]();
		await reader.next();
		expect((await ask(owner, "DELETE", `${DOCUMENTS}/${id}`)).status).toBe(204);
		const rest = async () => {
			while (!(await reader.next()).done);
		};
		await expect(rest()).rejects.toMatchObject({ code: "unavailable" });
	});
});

describe.each([10, 30])("a file with 100,000 rows and %i columns", (count) => {
	it("is exported and imported while another window edits, and taken back", async () => {
		const lines: string[] = [];
		const load = loadavg()[0]!.toFixed(1);
		const seconds = (ms: number) => `${(ms / 1_000).toFixed(1)} s`;
		/** `edit` again and again until the work is done; the slowest edit is how long somebody waits. */
		const during = async <T>(what: string, table: TableSession, rowId: string, work: () => Promise<T>): Promise<T> => {
			let [running, edits, slowest] = [true, 0, 0];
			const start = performance.now();
			const done = work().finally(() => (running = false));
			done.catch(() => {});
			while (running) {
				const from = performance.now();
				const result = await rename(table, rowId, `Edit ${++edits}`);
				if (!result.ok) throw result.error;
				slowest = Math.max(slowest, performance.now() - from);
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
			const value = await done;
			lines.push(`${what.padEnd(24)} ${seconds(performance.now() - start).padStart(7)}, slowest of ${edits} edits ${slowest.toFixed(0)} ms`);
			return value;
		};
		const source = await newTable();
		await seedTable(source.table, 100_000, count);
		const other = await open(token, source.id);
		const file = await during("export", other.table, "row_0000001", () => download(source.table.exportCsv({})));

		const target = await newTable();
		const window = await open(token, target.id);
		const { primaryColumnId, columns } = source.table.schema.get()!;
		const [first] = target.table.schema.get()!.columns;
		await window.table.edit([{ op: "rows.insert", rows: [{ rowId: "row_edited", cells: { [first!.id]: "Mine" } }], place: "start" }]).result;
		const query = window.table.openQuery({ definition: { sorts: [{ columnId: first!.id, direction: "asc" }] } });
		query.setWindow(0, 100);
		// A table has at most 100,000 rows, and one is there already.
		const part = file.subarray(0, file.lastIndexOf(10, file.byteLength - 2) + 1);
		const targets = columns.map((column): CsvColumnTarget => (column.id === primaryColumnId ? { to: "column", columnId: first!.id } : { to: "new", column: { ...column, id: newId("col") } }));
		const result = await during("import", window.table, "row_edited", () => importing(target.table, part, targets).result);
		expect(result).toMatchObject({ rows: 99_999, invalidCells: 0 });
		await until(() => query.state.get().total === 100_000, "the rows in the other window");
		const again = await during("export of the import", window.table, "row_edited", () => download(target.table.exportCsv({})));
		expect(again.byteLength).toBeGreaterThan(part.byteLength - 1_000);
		await during("undo of the import", window.table, "row_edited", async () => {
			expect((await send(owner, "DELETE", `${DOCUMENTS}/${target.id}/csv/imports/${result.changeId}`)).status).toBe(204);
		});
		await until(() => query.state.get().total === 1, "one row");
		console.log(`100,000 rows x ${count} columns, file ${(file.byteLength / 1e6).toFixed(1)} MB, local workerd, load ${load} to ${loadavg()[0]!.toFixed(1)}\n${lines.join("\n")}`);
	}, 280_000);
});
