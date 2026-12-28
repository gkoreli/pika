import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { type SqlRow, TableEngine } from "@pika/docs-table/engine";
import type { JsonValue } from "@pika/documents";
import type { AgentThreadView } from "@pika/documents/authority";
import { afterEach, expect, it } from "vitest";
import { scriptHelp } from "../src/reference.ts";
import { prepareScript } from "../src/runtime.ts";
import { executeTableScript } from "../src/table.ts";

const wasm = new WebAssembly.Module(readFileSync(new URL("../generated/quickjs.wasm", import.meta.url)));
const opened: DatabaseSync[] = [];
afterEach(() => {
	for (const db of opened.splice(0)) db.close();
});
function setup(comments: AgentThreadView[] = []) {
	const db = new DatabaseSync(":memory:");
	opened.push(db);
	let depth = 0;
	const engine = new TableEngine({
		exec: (sql, ...args) => db.prepare(sql).all(...args) as SqlRow[],
		transaction(run) {
			const id = "t" + depth++;
			db.exec("SAVEPOINT " + id);
			try {
				return run();
			} catch (error) {
				db.exec("ROLLBACK TO " + id);
				throw error;
			} finally {
				db.exec("RELEASE " + id);
				depth--;
			}
		},
	});
	engine.create(
		{ changeId: "initial", author: { kind: "owner" } },
		{
			revision: 1,
			columns: [{ id: "col_name", name: "Name", type: "text", options: {} }],
			primaryColumnId: "col_name",
			views: [{ id: "viw_all", name: "All", type: "table", columns: [] }],
		},
	);
	let call = 0;
	const run = async (script: string, data?: JsonValue, dryRun = false, seen = engine.revision) => {
		const current = engine.revision;
		const input = { script, data, seen };
		const vm = await prepareScript(wasm, input, Date.parse("2026-10-01T12:30:00Z"));
		try {
			const { result } = engine.transact(
				{ changeId: "c" + ++call, author: { kind: "agent", agent: { name: "A", sessionId: "a" } }, turnId: "turn", dryRun },
				(t) => executeTableScript(vm, Object.assign(t, { revision: current, timeZone: vm.timeZone, comments: () => comments }), input),
			);
			if (!result.ok) throw Error(JSON.stringify(result).slice(0, 350));
			return JSON.parse(result.value.output);
		} finally {
			vm.dispose();
		}
	};
	return { run, engine };
}
const seed = `
 for(const [name,type] of [["Qty","number"],["Price","number"],["Done","checkbox"],["Due","date"],["Owner","text"]])doc.addColumn({name,type});
 doc.insert(data)`;
it("gives the first row as the target of a comment on a range, and null for columns, as the help says", async () => {
	const on = (id: string, address: string): AgentThreadView => ({ id, address, status: "open", place: "a range of a table", range: true, detached: false, quote: "q", messages: [] });
	const { run } = setup([on("thr_cells", "row:row_first/col_name"), on("thr_rows", "row:row_first"), on("thr_columns", "column:col_name")]);
	const { value } = await run("return doc.comments.map(c=>[c.place,c.target===null?null:c.target.id])");
	expect(value).toEqual([
		["a range of a table", "row_first"],
		["a range of a table", "row_first"],
		["a range of a table", null],
	]);
	expect(scriptHelp("table")).toContain("target is only its first row, or null for columns.");
});
it("gives the ids of a range in the form that doc.get takes, as the help says", async () => {
	const thread = (id: string, more: object): AgentThreadView => ({ id, address: "row:row_first/col_name", status: "open", place: "a range of a table", range: true, detached: false, quote: "q", messages: [], ...more });
	const { run } = setup([thread("thr_ids", { rangeIds: { rows: ["row_1"], deletedRows: ["row_2"] } }), thread("thr_old", {})]);
	const { value } = await run("return doc.comments.map(c=>c.rangeIds===null?null:[c.rangeIds.rows.map(id=>doc.get(id).id),c.rangeIds.columns===undefined,c.rangeIds.deletedRows])");
	expect(value).toEqual([[["row_1"], true, ["row_2"]], null]);
	expect(scriptHelp("table")).toContain("comment.rangeIds has the ids of its rows and columns");
});
it("streams multiple pages, checks empties, writes and summarizes the result as one reversible change", async () => {
	const { run, engine } = setup();
	await run(
		seed,
		Array.from({ length: 1000 }, (_, i) => ({
			Name: "n" + i,
			Qty: i === 0 ? null : 2,
			Price: 3.5,
			Owner: i % 2 ? "A" : "B",
			Due: i % 5 ? "2026-09-20" : null,
			Done: i % 2 === 1,
		})),
	);
	const result = await run(`
 doc.addColumn({name:"Overdue",type:"checkbox"});
 doc.addColumn({name:"Amount",type:"number"});
 doc.rows({Due:{before:today}, Done:false}).set({Overdue:true});
 doc.rows.update(row => {
   const qty = row.get("Qty");
   const price = row.get("Price");
   return {Amount:qty == null || price == null ? null : qty * price};
 });
 doc.addView({name:"By owner",groupBy:"Owner"});
 return doc.rows({Overdue:true}).summarize({by:"Owner",count:true,sum:"Amount"})`);
	expect(result.value).toMatchObject({ count: 400, sum: 2800, groups: [{ value: "B", count: 400, sum: 2800 }] });
	expect(engine.query({ limit: 1 }).rows[0]!.cells.Amount).toBeUndefined();
	const undo = engine.reverse({ changeId: "undo", author: { kind: "owner" }, target: "c2" });
	expect(undo.result.refused).toEqual([]);
	expect(engine.describe().columns.map((c) => c.name)).not.toContain("Amount");
});
it("refuses unselected columns, NaN and silent formula conversions, and rolls back schema and rows", async () => {
	const { run, engine } = setup();
	await run(seed, [{ Name: "Empty" }]);
	const revision = engine.revision;
	await expect(run('doc.addColumn({name:"Amount",type:"number"});doc.rows.update(r=>({Amount:r.get("Qty")*5}))')).rejects.toThrow(
		/Row .*Amount/,
	);
	await expect(run('doc.rows.update(r=>r.get("Price"),{columns:["Qty"]})')).rejects.toThrow(/unselected column Price/);
	await expect(run('doc.addColumn({name:"Amount",formula:"Qty*5"})')).rejects.toThrow(/once/);
	await expect(run('doc.insert({Name:"bad"}); for(;;){}')).rejects.toThrow(/limit/);
	expect(engine.revision).toBe(revision);
	expect(engine.describe().rows).toBe(1);
	expect(
		(await run('const row=doc.rows.take(1)[0];return [row.get("Qty")===undefined,row.get("Due")<today,row.get("Done")]')).value,
	).toEqual([true, false, false]);
});
it("reads its own changes, leaves previews alone and charges repeated host scans", async () => {
	const { run, engine } = setup();
	await run(seed, [
		{ Name: "First", Qty: 1 },
		{ Name: "Second", Qty: 2 },
	]);
	const rev = engine.revision;
	const answer = await run(
		'for(const r of doc.rows){r.set("Qty",r.get("Qty")+1); if(r.cells.Qty<2)throw Error("stale");}return doc.rows.summarize({sum:"Qty"})',
		undefined,
		true,
	);
	expect(answer.value).toEqual({ sum: 5 });
	expect(engine.revision).toBe(rev);
	await expect(run("for(let i=0;i<1000;i++)doc.rows.take(1)")).rejects.toThrow(/scans|host work|limit/);
	expect((await run('return doc.rows.summarize({sum:"Qty"})')).value).toEqual({ sum: 3 });
});
it("uses stable cell revisions for blind writes and lets a script compare the live value explicitly", async () => {
	const { run, engine } = setup();
	await run(seed, [{ Name: "Item", Qty: 1, Price: 5 }]);
	const seen = engine.revision;
	const id = engine.query({}).rows[0]!.id;
	await run('doc.get(data).set("Qty",3)', id);
	await run('doc.get(data).set("Price",7)', id, false, seen);
	for (let retry = 0; retry < 2; retry++) {
		await expect(run('doc.get(data).set("Qty",8)', id, false, seen)).rejects.toThrow(/conflict/);
		await expect(run('doc.rows("all").set({Qty:8})', id, false, seen)).rejects.toThrow(/conflict/);
	}
	expect(engine.query({}).rows[0]!.cells).toMatchObject({ Qty: 3, Price: 7 });
	await run('const r=doc.get(data);if(r.get("Qty")===3)r.set("Qty",4)', id, false, seen);
	expect(engine.query({}).rows[0]!.cells.Qty).toBe(4);
});
it("binds pageOf to one new row and refuses an invalid source without leaving partial inserts", async () => {
	const { run, engine } = setup();
	await run('[{Name:"A"},{Name:"B"}].forEach(doc.insert)');
	const revision = engine.revision;
	await expect(run('doc.insert([{Name:"C"},{Name:"D"}], {pageOf:doc.rows.take(1)[0].id})')).rejects.toThrow(/one row at a time/);
	await expect(run('doc.insert({Name:"C"}); doc.insert({Name:"D"}, {pageOf:"row_gone"})')).rejects.toThrow(/row_gone/);
	await expect(run('doc.insert({Name:"E"}, {pageOf:123})')).rejects.toThrow(/pageOf/);
	expect(engine.revision).toBe(revision);
	expect(engine.describe().rows).toBe(2);
});
it("uses a separate bulk insert budget and reads its own row writes", async () => {
	const { run, engine } = setup();
	const r = await run("doc.insert(Array.from({length:5000},(_,i)=>({Name:String(i)})));return doc.rows.summarize({count:true})");
	expect(r).toMatchObject({ inserted: 5000, value: { count: 5000 } });
	expect(engine.describe().rows).toBe(5000);
	const changed = await run(`
		doc.addColumn({name:"Due",type:"checkbox"});
		const result=doc.rows({Due:false}).set({Due:true});
		return [result.changed,doc.rows({Due:true}).summarize({count:true}).count]`);
	expect(changed.value).toEqual([5000, 5000]);
	const undo = engine.reverse({ changeId: "undo", author: { kind: "owner" }, target: "c2" });
	expect(undo.result.refused).toHaveLength(0);
	expect(engine.describe().columns.map((c) => c.name)).toEqual(["Name"]);
});
it("uses columns for reading and accepts results in other columns", async () => {
	const { run, engine } = setup();
	await run(seed, [{ Name: "Part", Qty: 3, Price: 4 }]);
	const result = await run(`
  doc.addColumn({name:"Amount",type:"number"});
  doc.rows.update(r=>({Amount:r.get("Qty")*r.get("Price")}),{columns:["Qty","Price"]});
  const first=doc.rows.take(1)[0];
  doc.rows.update(r=>({Price:6}),{columns:["Name"]});
  return [first.get("Price"), first.get("Amount")]`);
	expect(result.value).toEqual([6, 12]);
	const seen = engine.revision;
	await expect(run('doc.insert({Name:"Rollback"});try{doc.rows.take(1)[0].set("Qty",NaN)}catch{}')).rejects.toThrow(/Qty/);
	expect(engine.revision).toBe(seen);
});

it("stages row writes during result serialization and rolls back caught bad values", async () => {
	const { run, engine } = setup();
	await run(seed, [{ Name: "Item", Qty: 3 }]);
	await run('const r=doc.rows.take(1)[0];return {get value(){r.set("Qty",4);return r.get("Qty")}}');
	expect(engine.query({}).rows[0]!.cells.Qty).toBe(4);
	await expect(
		run('const r=doc.rows.take(1)[0];r.set("Qty",5);return {get value(){try{r.set("Qty",NaN)}catch{}return 0}}'),
	).rejects.toThrow(/Qty/);
	expect(engine.query({}).rows[0]!.cells.Qty).toBe(4);
});

it("imports real quoted CSV, preserving literal text, dates and leading zeroes in one reversible change", async () => {
	const { run, engine } = setup();
	const csv = 'Item,SKU,Qty,Done,Due\r\n"**Tea**, red",0004,2,yes,2026-02-03\r\n"Tea\nblue",0007,3,no,';
	const result = await run(
		`
  doc.importCsv(data,{types:{Item:"text",SKU:"text",Qty:"number",Done:"checkbox",Due:"date"}});
  return doc.rows.take(2).map(r=>[r.get("Item"),r.get("SKU"),r.get("Qty"),r.get("Done"),r.get("Due")??null])`,
		csv,
	);
	expect(result.inserted).toBe(2);
	expect(result.value).toEqual([
		["**Tea**, red", "0004", 2, true, "2026-02-03"],
		["Tea\nblue", "0007", 3, false, null],
	]);
	expect(engine.describe().columns.map((c) => c.name)).toEqual(["Item", "SKU", "Qty", "Done", "Due"]);
	expect(engine.reverse({ target: "c1", changeId: "undo", author: { kind: "owner" } }).result.refused).toEqual([]);
	expect(engine.describe().rows).toBe(0);
	expect(engine.describe().columns.map((c) => c.name)).toEqual(["Name"]);
});
it("refuses ambiguous or invalid imports before publishing any columns or rows", async () => {
	const { run, engine } = setup();
	const original = engine.revision;
	const code = 'doc.importCsv(data,{types:{Due:"date",Qty:"number"}})';
	await expect(run(code, "Item,Due,Qty\nPen,03/04/2026,2")).rejects.toThrow(/dateOrder/);
	await expect(run(code, "Item,Due,Qty\nPen,2026-04-03,2\nPencil,2026-04-02,bad")).rejects.toThrow();
	await expect(run("doc.importCsv(data)", "a,b\n1,2\n" + "3\n".repeat(20000))).rejects.toThrow(/rows|limit|file/i);
	expect(engine.revision).toBe(original);
	expect(engine.describe().columns.map((c) => c.name)).toEqual(["Name"]);
	const out = await run(
		'doc.importCsv(data,{delimiter:";",conventions:{dateOrder:"dmy",decimal:","},types:{Due:"date",Qty:"number"}});return doc.rows.take(1)[0].cells',
		"Item;Due;Qty\nPen;03/04/2026;1,25",
	);
	expect(out.value).toMatchObject({ Due: "2026-04-03", Qty: 1.25 });
});
it("imports 5,000 CSV rows and summarizes them before commit", async () => {
	const { run } = setup();
	const csv = ["Item,SKU,Qty", ...Array.from({ length: 5000 }, (_, i) => "Part,00" + i + ",2")].join("\n");
	const r = await run(
		'doc.importCsv(data,{types:{Item:"text",SKU:"text",Qty:"number"}});return doc.rows.summarize({count:true,sum:"Qty"})',
		csv,
	);
	expect(r).toMatchObject({ inserted: 5000, value: { count: 5000, sum: 10000 } });
});
it("checks the whole CSV rectangle before padding, including with a detected delimiter", async () => {
	const { run, engine } = setup();
	const before = engine.revision;
	const header = Array.from({ length: 50 }, (_, i) => "Item" + i).join(";");
	const huge = [header, ...Array(3).fill(header), ...Array(10000).fill("x")].join("\n");
	await expect(run('doc.insert({Name:"First"});doc.importCsv(data)', huge)).rejects.toThrow(/too many cells/);
	expect(engine.revision).toBe(before);
	expect(engine.describe().rows).toBe(0);
	const result = await run('doc.importCsv(data);return doc.rows.take(1)[0].get("Name")', "Name;Count\nTea;4");
	expect(result.value).toBe("Tea");
});
it("refreshes aliases of the same row and pending rows of a streamed page after nested writes", async () => {
	const { run } = setup();
	await run(seed, [
		{ Name: "First", Qty: 1 },
		{ Name: "Second", Qty: 2 },
	]);
	const answer = await run(`
  const [a,b]=doc.rows.take(2);
  const other=doc.get(a.id);
  other.set("Qty",5);
  const values=[a.get("Qty")];
  a.set("Qty",7);
  values.push(other.get("Qty"));
  for(const r of doc.rows){
    if(r.id===a.id)doc.get(b.id).set("Qty",23);
    values.push(r.get("Qty"));
  }
  return values`);
	expect(answer.value).toEqual([5, 7, 7, 23]);
});
it("compares only the blind cells when one row mixes a read and a blind replacement", async () => {
	const { run, engine } = setup();
	await run(seed, [{ Name: "Tea", Qty: 2, Price: 10 }]);
	const seen = engine.revision;
	await run('doc.rows.take(1)[0].set("Qty",3)');
	const mixed = 'const r=doc.rows.take(1)[0];r.set({Qty:r.get("Qty")+1,Price:11})';
	expect((await run(mixed, undefined, false, seen)).changedRows).toBe(1);
	expect(engine.query({}).rows[0]!.cells).toMatchObject({ Qty: 4, Price: 11 });
	await expect(run(mixed.replace("Price:11", "Price:12"), undefined, false, seen)).rejects.toThrow(/conflict/);
	expect(engine.query({}).rows[0]!.cells).toMatchObject({ Qty: 4, Price: 11 });
});
it("refuses every way to write over what the owner wrote since the agent's last look, and says what is there", async () => {
	const { run, engine } = setup();
	await run(`doc.addColumn({name:"State",type:"text"});doc.insert([{Name:"East gate",State:"open"},{Name:"Other",State:"open"}])`);
	const { id } = engine.query({}).rows[0]!;
	const agent = { kind: "agent" as const, agent: { name: "A", sessionId: "a" } };
	expect(engine.editRows({ changeId: "south", author: agent, request: { edits: [{ update: id, cells: { Name: "South gate" }, expected: { Name: "East gate" } }] } }).result.ok).toBe(true);
	// The last look of the agent is its own answer. Then the owner replaces the value.
	const seen = engine.revision;
	engine.edit({ changeId: "owner", author: { kind: "owner" }, ops: [{ op: "cells.set", rows: [{ rowId: id, cells: { col_name: "East gate 2" } }] }] });
	const present = () => engine.row({ row: id }).row.cells.Name;

	for (const edit of [
		{ update: id, cells: { Name: "Mine" }, expected: { Name: "South gate" } },
		{ delete: id, expected: { Name: "South gate" } },
		{ update: id, cells: { Name: "Mine" } },
	]) {
		const { result } = engine.editRows({ changeId: `rows ${JSON.stringify(edit)}`, author: agent, request: { edits: [edit as never] } });
		expect(result).toMatchObject({ ok: false, refused: [{ row: id, code: "expected" in edit ? "conflict" : "expected_required" }] });
		if ("expected" in edit) expect(JSON.stringify(result)).toContain("East gate 2");
	}
	for (const script of [
		"doc.get(data).set('Name','Mine')",
		"doc.get(data).set({Name:'Mine'})",
		"doc.get(data).remove()",
		"for(const row of doc.rows)row.set('Name','Mine')",
		"doc.rows.update(()=>({Name:'Mine'}))",
		"doc.rows('all').set({Name:'Mine'})",
		"doc.rows({State:'open'}).set({Name:'Mine'})",
	]) {
		await expect(run(script, id, false, seen), script).rejects.toThrow(/East gate 2/);
		expect(present(), script).toBe("East gate 2");
	}
	// Whoever reads the value in the same script knows it, and what the owner did not touch can be written.
	await run("const row=doc.get(data);if(row.get('Name')!=='East gate 2')throw Error('changed');row.set('Name','West gate')", id, false, seen);
	await run("doc.get(data).set('State','shut')", id, false, seen);
	expect(engine.row({ row: id }).row.cells).toEqual({ Name: "West gate", State: "shut" });
});
