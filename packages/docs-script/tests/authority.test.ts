import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { SqlRow } from "@pika/docs-table/engine";
import { createMemoryTables, nestedTransactions } from "@pika/docs-table/memory";
import { TABLE_LIMITS } from "@pika/documents/table";
import { createTestModule } from "@pika/documents/testing";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { scriptHelp } from "../src/reference.ts";
import { prepareTableDocumentScript } from "../src/table.ts";

const wasm = new WebAssembly.Module(readFileSync(new URL("../generated/quickjs.wasm", import.meta.url)));

describe("table scripts in the host", () => {
	async function setup() {
		const db = new DatabaseSync(":memory:");
		vi.useFakeTimers();
		onTestFinished(() => {
			// The table hub batches notifications on a timer. Deliver them before closing SQLite.
			vi.runOnlyPendingTimers();
			vi.useRealTimers();
			db.close();
		});
		const id = "doc_sheet";
		const memory = await createMemoryTables({
			text: createTestModule(),
			openDatabase: () => ({
				exec: (sql, ...args) => db.prepare(sql).all(...args) as SqlRow[],
				transaction: nestedTransactions((sql) => db.exec(sql)),
			}),
			tables: [
				{
					id,
					title: "Orders",
					schema: {
						revision: 1,
						columns: [{ id: "col_name", name: "Name", type: "text", options: {} }],
						primaryColumnId: "col_name",
						views: [{ id: "viw_all", name: "All", type: "table", columns: [] }],
					},
				},
			],
		});
		const authority = memory.table(id);
		const initial = authority.reads.revision;
		const run = async (script: string, changeId: string, dryRun = false, seen = initial) => {
			const input = {
				script,
				changeId,
				dryRun,
				seen,
				summary: "Record the two orders.",
				turnId: "turn_1",
				agent: { sessionId: "session_1", name: "A" },
			};
			const prepared = await prepareTableDocumentScript(wasm, input);
			try {
				return prepared.answer(authority.runScript(input, prepared.run));
			} finally {
				prepared.dispose();
			}
		};
		const seedPages = (pages: Record<string, string>) => {
			const result = authority.editRows({
				changeId: "chg_seed",
				agent: { sessionId: "seed", name: "Seed" },
				turnId: "seed",
				request: { edits: Object.entries(pages).map(([Name, page]) => ({ insert: { Name }, page })) },
			});
			if (!result.ok) throw Error(JSON.stringify(result.refused));
			return result.rows.map(({ row }) => row);
		};
		return { authority, initial, run, seedPages };
	}

	it("commits a table script once in the host, with preview, fresh reads, rollback and reversal", async () => {
		const { authority, initial, run } = await setup();
		const body =
			'doc.addColumn({name:"Qty",type:"number"});doc.insert([{Name:"Apples",Qty:3},{Name:"Pears",Qty:4}]);return doc.rows.summarize({sum:"Qty"})';
		expect(await run(body, "chg_1", true)).toMatchObject({ status: "preview", result: { value: { sum: 7 } } });
		expect(authority.reads.revision).toBe(initial);
		const applied = await run(body, "chg_1");
		expect(applied).toMatchObject({ status: "applied", seen: authority.reads.revision, result: { value: { sum: 7 } } });
		expect(await run(body, "chg_1")).toMatchObject({ status: "replayed", changeId: applied.changeId, result: { value: { sum: 7 } } });
		await expect(run('doc.rows("all").set({Qty:999});throw Error("cancel")', "chg_2", false, applied.seen)).rejects.toThrow(/cancel/);
		expect(authority.changes()).toHaveLength(1);
		expect(authority.changes()[0]?.summary).toBe("Record the two orders.");
		expect(authority.reads.query({}).rows.map((row) => row.cells.Qty)).toEqual([3, 4]);
		authority.execute({ type: "change.revert", changeId: "chg_1" });
		expect(authority.reads.query({}).rows).toHaveLength(0);
		expect(authority.reads.describe().columns).toHaveLength(1);
	});

	it("duplicates three rows with their own pages in one reversible script, only when requested", async () => {
		const { authority, run, seedPages } = await setup();
		const names = ["Apples", "Pears", "Plums"];
		seedPages(Object.fromEntries(names.map((name) => [name, "Orders for " + name])));
		const rows = () => authority.reads.query({}).rows.map(({ id, cells }) => [cells.Name, authority.reads.row({ row: id }).page?.content]);
		const originals = rows();
		expect(originals).toEqual(names.map((name) => [name, "Orders for " + name + "\n---\n"]));
		// Written from the table quick start alone.
		const script = `const originalRows = [...doc.rows];

for (const row of originalRows) {
  doc.insert(row.cells, { pageOf: row.id });
}`;
		expect(await run(script, "chg_copy", true)).toMatchObject({ status: "preview", result: { inserted: 3 } });
		expect(rows()).toEqual(originals);
		await run(script, "chg_copy");
		expect(rows()).toEqual([...originals, ...originals]);
		authority.execute({ type: "change.revert", changeId: "chg_copy" });
		expect(rows()).toEqual(originals);

		await run("doc.insert(doc.rows.take(1)[0].cells)", "chg_plain");
		expect(rows().at(-1)).toEqual(["Apples", undefined]);
		await run("const r = doc.rows.take(4)[3]; doc.insert({Name:'No page'}, {pageOf:r.id})", "chg_empty");
		expect(rows().at(-1)).toEqual(["No page", undefined]);
	});

	it("can propose the copy shown in the quick start and apply its pages on acceptance", async () => {
		const { authority, run, seedPages } = await setup();
		seedPages({ A: "first", B: "second", C: "third" });
		authority.execute({ type: "agent.writes", mode: "review" });
		const example = scriptHelp("table")!.split("\n").find((line) => line.includes("pageOf:row.id"))!;
		expect(scriptHelp("table", "rows")).toContain("pageOf:Id");
		const answer = await run(example, "chg_propose", false, authority.reads.revision);
		expect(answer.status).toBe("proposed");
		expect(authority.reads.rowCount).toBe(3);
		authority.execute({ type: "proposal.accept", items: answer.proposals! });
		const pages = authority.reads.query({}).rows.map(({ id }) => authority.reads.row({ row: id }).page?.content);
		expect(pages).toHaveLength(6);
		expect(pages.slice(3)).toEqual(pages.slice(0, 3));
	});

	it("names the source row that exceeds the shared page budget and rolls back earlier copies", async () => {
		const { authority, run, seedPages } = await setup();
		const [, last] = seedPages({ Large: "x".repeat(TABLE_LIMITS.copiedPageBytes / 8 - 100), Last: "y".repeat(1024) });
		const revision = authority.reads.revision;
		await expect(run(`
			const [large, last] = doc.rows.take(2);
			for (let i = 0; i < 8; ++i) doc.insert(large.cells, {pageOf: large.id});
			doc.insert(last.cells, {pageOf: last.id});
		`, "chg_big")).rejects.toMatchObject({ code: "too_large", message: expect.stringMatching(new RegExp(last + ".*8 MiB")) });
		expect(authority.reads.revision).toBe(revision);
		expect(authority.reads.describe().rows).toBe(2);
	});
});
