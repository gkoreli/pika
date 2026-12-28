import { readFileSync } from "node:fs";
import { contentOf, elsOf, findSlide, plainText, readDeck, richToMarkup, slidesModule } from "@pika/docs-slides";
import { DocumentAuthority } from "@pika/documents/authority";
import { createMemoryStorage } from "@pika/documents/storage";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { runDocumentScript, type ScriptRequest } from "../src/index.ts";

const wasm = new WebAssembly.Module(readFileSync(new URL("../generated/quickjs.wasm", import.meta.url)));
function setup() {
	const authority = DocumentAuthority.create(
		{ module: slidesModule, storage: createMemoryStorage(), now: Date.now, emit: () => {} },
		{ id: "doc_1", title: "Draft" },
	);
	let n = 0;
	const run = (script: string, opts: Partial<ScriptRequest> & { changeId?: string } = {}) =>
		runDocumentScript(wasm, () => authority, {
			script,
			seen: authority.revision,
			changeId: "chg_" + ++n,
			agent: { sessionId: "agent_1", name: "A" },
			turnId: "turn_1",
			...opts,
		});
	const deck = () => readDeck(authority.doc);
	const title = () => deck().slides[0]!.elements.find((e) => e.ph === "title")!;
	return { authority, run, deck, title };
}
it("names the individual element and captures both sides for its margin card", async () => {
	const { run, authority, title } = setup();
	await run('doc.slide(1).placeholder("title").text = "Winter hours"');
	const [change] = authority.changes();
	expect(change?.anchors).toMatchObject([{ kind: "element", label: "Slide 1 · Title", data: { el: title().id } }]);
	expect(change?.edits).toMatchObject([{ label: "Slide 1 · Title", before: { text: "Draft" }, after: { text: "Winter hours" } }]);
});

it("one edit, grouped by slide, replay and revert", async () => {
	const { authority, run, deck } = setup();
	const script = `doc.slide(1).placeholder("title").text="Pilot";
	const s=doc.addSlide({layout:"heading",title:"Trend",notes:"Bring the sample"});
	const [a,b]=s.area().split("row",2,16);
	s.addChart({at:a,type:"bar",data:[["Q","N"],["Q1",17]]});
	const t=s.addTable({at:b,cells:[["Place","Value"],["North",2]],banded:true});
	show(s); return [s.id,t.measure().height]`;
	const result = await run(script, { summary: "Reviewed the pilot." });
	expect(result.status).toBe("applied");
	expect(result.result.value).toEqual([deck().slides[1]!.id, expect.any(Number)]);
	expect(authority.changes()).toHaveLength(1);
	expect(authority.changes()[0]?.anchors).toHaveLength(2);
	expect((await run(script, { changeId: "chg_1", seen: 0 })).replayed).toBe(true);
	expect(deck().slides).toHaveLength(2);
	authority.execute({ type: "change.revert", changeId: "chg_1" });
	expect(deck().slides).toHaveLength(1);
});
it("reverts and undoes one slide place of a multi-place Direct script without losing the other", async () => {
	const { authority, run, deck, title } = setup();
	await run(
		'doc.slide(1).placeholder("title").text="Winter"; const s=doc.addSlide({layout:"heading",title:"Spring"}); show(s);',
		{ changeId: "chg_two" },
	);
	const [change] = authority.changes();
	expect(change?.places?.length).toBe(2);
	const titlePlace = change!.places!.find((p) => p.label.includes("Slide 1"))!;
	// Revert only Slide 1's title: Slide 2 stays!
	authority.execute({ type: "change.revert", changeId: "chg_two", placeKey: titlePlace.key });
	const revertedTitle = title();
	expect("text" in revertedTitle && plainText(revertedTitle.text)).toBe("Draft");
	expect(deck().slides).toHaveLength(2);
	expect(authority.changes()[0]?.places?.find((p) => p.key === titlePlace.key)?.status).toBe("reverted");
	// Undo that per-place revert: "Winter" returns and place is pending again.
	authority.execute({ type: "change.undoRevert", changeId: "chg_two", placeKey: titlePlace.key });
	const restoredTitle = title();
	expect("text" in restoredTitle && plainText(restoredTitle.text)).toBe("Winter");
	expect(authority.changes()[0]?.places?.find((p) => p.key === titlePlace.key)?.status).toBe("pending");
});
it("reverts the whole change after one place, or the rest, was reverted and came back", async () => {
	const { authority, run, deck, title } = setup();
	await run('doc.slide(1).placeholder("title").text="Winter"; doc.addSlide({layout:"heading",title:"Spring"})', { changeId: "chg_two" });
	const { key } = authority.changes()[0]!.places!.find((p) => p.label.includes("Slide 1"))!;
	const one = { changeId: "chg_two", placeKey: key };
	const whole = { changeId: "chg_two" };
	const text = () => {
		const el = title();
		return "text" in el && plainText(el.text);
	};
	authority.execute({ type: "change.revert", ...one });
	authority.execute({ type: "change.undoRevert", ...one });
	authority.execute({ type: "change.revert", ...whole });
	expect([text(), deck().slides.length, authority.changes()[0]!.status]).toEqual(["Draft", 1, "reverted"]);
	authority.execute({ type: "change.undoRevert", ...whole });
	expect([text(), deck().slides.length, authority.changes()[0]!.status]).toEqual(["Winter", 2, "pending"]);

	// The place first, then the rest, and both back in turn.
	authority.execute({ type: "change.revert", ...one });
	authority.execute({ type: "change.revert", ...whole });
	authority.execute({ type: "change.undoRevert", ...whole });
	authority.execute({ type: "change.undoRevert", ...one });
	expect([text(), deck().slides.length]).toEqual(["Winter", 2]);
	authority.execute({ type: "change.revert", ...whole });
	expect([text(), deck().slides.length, authority.changes()[0]!.status]).toEqual(["Draft", 1, "reverted"]);
});
it("keeps plain strings literal and surrounding rich runs intact", async () => {
	const { run, title } = setup();
	await run('doc.slide(1).placeholder("title").markup="**Bold** Friday"');
	await run('const t=doc.slides[0].placeholder("title"); t.text=t.text.replace("Friday","Tuesday")');
	const el = title();
	expect("text" in el && richToMarkup(el.text)).toBe("**Bold** Tuesday");
	const answer = await run('doc.slide(1).placeholder("subtitle").text="**CSV**"');
	expect(answer.result.problems).toEqual(expect.arrayContaining([expect.objectContaining({ message: expect.stringMatching(/markup/) })]));
});
it("checks a 60-cell layout immediately and refuses excessive host work", async () => {
	const { run, deck } = setup();
	const r = await run(
		`const s=doc.addSlide({layout:"heading",title:"Sales"});
	const [main,key]=s.area().split("column",[5,1],16);
	s.grid(data.map(row=>row.map(n=>({text:String(n),fill:n<50?"surface":"accent"}))),{at:main,gap:4});
	s.row(["Below 50","50+"],{at:key});
	return s.shapes[0].box.w`,
		{ data: Array.from({ length: 5 }, (_, r) => Array.from({ length: 12 }, (_, c) => r * 12 + c)) },
	);
	expect(r.result.value).toBeGreaterThan(10);
	expect(deck().slides[1]!.elements).toHaveLength(63);
	await expect(run("for(let i=0;i<10000;i++)doc.find('shape')")).rejects.toThrow(/host work|limit|document data/);
	await expect(run(`const t=doc.slide(1).placeholder("title");t.text="X".repeat(8000); for(;;)t.measure()`)).rejects.toThrow(
		/host work|limit/,
	);
});
it("does not publish partial results, even on a caught native error, timeout or preview", async () => {
	const { authority, run } = setup();
	const before = authority.encodeState();
	for (const suffix of [
		'throw Error("rollback")',
		"while(true){}",
		"try {doc.slide(90)} catch {}",
		's.addShape({fill:"bad"})',
		"s.shapes.push(1)",
		's.unknown="x"',
	]) {
		await expect(run('const s=doc.addSlide({layout:"blank"});\n' + suffix)).rejects.toThrow();
	}
	expect((await run('doc.addSlide({layout:"blank"})', { dryRun: true })).status).toBe("preview");
	expect(authority.encodeState()).toEqual(before);
	expect(authority.changes()).toHaveLength(0);
});
it("compares blind fields at the observed revision without overwriting a concurrent title", async () => {
	const { authority, run, title, deck } = setup();
	const owner = new Y.Doc();
	Y.applyUpdate(owner, authority.encodeState());
	const t = elsOf(findSlide(contentOf(owner), deck().slides[0]!.id))
		.get(title().id)!
		.get("text") as Y.Text;
	t.delete(0, t.length);
	t.insert(0, "Final");
	authority.applyOwnerUpdate(Y.encodeStateAsUpdate(owner, authority.stateVector()));
	for (let n = 0; n < 2; n++) await expect(run('doc.slide(1).placeholder("title").text="Ready"', { seen: 0 })).rejects.toThrow(/Final/);
	const result = await run('doc.slide(1).placeholder("title").color="accent"', { seen: 0 });
	expect(result.result.otherChanges).toHaveLength(1);
	const el = title();
	expect("text" in el && plainText(el.text)).toBe("Final");
});
it("limits comments to sent threads and publishes replies together with the edit", async () => {
	const { authority, run, title } = setup();
	const { elementAnchor } = await import("@pika/docs-slides");
	const anchor = elementAnchor(authority.doc, title().id);
	const agent = { sessionId: "agent_1", name: "A" };
	for (const threadId of ["thread_sent", "thread_draft"])
		authority.execute({ type: "thread.create", threadId, messageId: "msg_" + threadId, anchor, text: "Review the title" });
	authority.execute({ type: "batch.create", batchId: "batch_1", threadIds: ["thread_sent"], to: agent });
	const body = 'if(doc.comments.length!==1)throw Error("draft leaked");const c=doc.comments[0];c.target.text="Pilot";c.reply("Done")';
	const messages = () => authority.scriptComments(agent)[0]!.messages;
	const before = authority.encodeState();
	await expect(run(body + ';throw Error("cancel")')).rejects.toThrow("cancel");
	await run(body, { dryRun: true });
	expect(messages()).toHaveLength(1);
	expect(authority.encodeState()).toEqual(before);
	const opts = { changeId: "reply_once", seen: authority.revision };
	await run(body, opts);
	await run(body, opts);
	expect(messages().map((m) => m.text)).toEqual(["Review the title", "Done"]);
	expect(authority.changes()).toHaveLength(1);
});
it("distinguishes label strings from handles and reports aliases without accepting contradictions", async () => {
	const { run, deck } = setup();
	const first = await run('return doc.slide(1).addShape({text:"Source",fontSize:18,fill:"accent1"}).id');
	const id = first.result.value as string;
	expect(first.result.notices).toHaveLength(2);
	await run("doc.slide(1).row([data,data])", { data: id });
	const shapes = deck().slides[0]!.elements.filter((e) => e.type === "shape");
	expect(shapes.map((s) => "text" in s && plainText(s.text))).toEqual(["Source", id, id]);
	await expect(run("doc.get(data).set({w:5,width:4})", { data: id })).rejects.toThrow("one spelling");
});
it("checks all changes before publishing and shrinks a large result to a valid stored receipt", async () => {
	const { run, authority } = setup();
	const r = await run('doc.addSlide({layout:"blank"});return "\\n".repeat(10000)');
	expect(r.result.value).toMatchObject({ omittedCharacters: expect.any(Number) });
	expect(JSON.stringify(r.result).length).toBeLessThan(8000);
	await expect(
		run(
			'const s=doc.addSlide({layout:"blank"});for(let n=0;n<2;n++)s.grid(Array.from({length:2100},()=>({fill:"accent"})),{cols:60,gap:0})',
		),
	).rejects.toThrow(/4,000|limit/);
	expect(authority.changes()).toHaveLength(1);
});
it("reads duplicated elements and native layout slots before committing", async () => {
	const { run, deck, authority } = setup();
	const result = await run(`
 const s=doc.slide(1);
 s.placeholder("title").text="One";
 const copy=s.duplicate();
 if(copy.placeholder("title").text!=="One")throw Error("stale clone");
 copy.set({layout:"content"});
 copy.placeholder("title").text="Two";
 copy.placeholder("body").text="Three";
 return [copy.id,copy.placeholder("title").id]`);
	const second = deck().slides[1]!;
	expect(result.result.value).toEqual([second.id, second.elements.find((e) => e.ph === "title")!.id]);
	expect(second.elements.filter((e) => "text" in e).map((e) => "text" in e && plainText(e.text))).toEqual(
		expect.arrayContaining(["Two", "Three"]),
	);
	expect(authority.changes()).toHaveLength(1);
});

it("refuses a shifted ordinal but still allows an edit to a known id", async () => {
	const { run, authority } = setup();
	const inserted = await run('return doc.slide(1).row(["first","second"]).map(e=>e.id)');
	const seen = authority.revision;
	const ids = inserted.result.value as string[];
	await run("doc.get(data).y=5", { data: ids[1] });
	await expect(run('doc.slide(1).shapes[0].fill="accent"', { seen })).rejects.toThrow(/order/);
	const result = await run('doc.get(data).fill="accent"', { seen, data: ids[0] });
	expect(result.status).toBe("applied");
});
it("checks the addressed slide cell without losing edits elsewhere", async () => {
	const { run, authority } = setup();
	const created = await run('return doc.slide(1).addTable({cells:[["a","b"],["c","d"]]}).id');
	const data = created.result.value as string,
		seen = authority.revision;
	await run('doc.get(data).setCell(0,0,"Owner")', { data });
	await expect(run('doc.get(data).setCell(0,0,"Overwritten")', { data, seen })).rejects.toThrow(/Owner/);
	const result = await run('const t=doc.get(data);t.setCell(1,1,"Old");t.setCell(1,1,"Mine");return t.cells', { data, seen });
	expect(result.result.value).toEqual([
		["Owner", "b"],
		["c", "Mine"],
	]);
});
it("bounds even the expanded form of repeated ids and commits a named placeholder only once", async () => {
	const { run, deck } = setup();
	const result = await run(
		'const title=doc.addSlide({layout:"heading"}).placeholder("title");title.text="One";title.text="Two";return Array(500).fill(title.id)',
	);
	expect(result.result.value).toMatchObject({ omittedCharacters: expect.any(Number) });
	expect(JSON.stringify(result.result).length).toBeLessThan(8000);
	const element = deck().slides[1]!.elements[0]!;
	expect("text" in element && plainText(element.text)).toBe("Two");
});

it("reads speaker notes as plain text before and after committing a deck", async () => {
	const { run, deck } = setup();
	await run('doc.slide(1).notes="**sample**";doc.addSlide({layout:"blank",notes:"Second"})');
	const answer = await run('const s=doc.slide(1);s.notes+=" notes";return doc.slides.map(slide=>slide.notes)');
	expect(answer.result.value).toEqual(["**sample** notes", "Second"]);
	expect(deck().slides[0]!.notes).toBe("**sample** notes");
});
it("bounds findings on both a large edit and a later inspection without changes", async () => {
	const { run, authority } = setup();
	const edit = await run(`
 const s=doc.addSlide({layout:"blank"});
 for(let i=0;i<85;i++)s.addShape({text:"Overflow "+i,x:100,y:100,w:50,h:20});
 show(s)`);
	const preview = await run("show(doc.slide(2))");
	for (const answer of [edit, preview]) {
		expect(answer.result.moreFindings).toBe(true);
		const problems = answer.result.problems;
		expect(Array.isArray(problems) && problems.length > 0 && problems.length <= 50).toBe(true);
	}
	expect(authority.changes()).toHaveLength(1);
});
it("sets native table fills and compares one fill separately from its text and neighbors", async () => {
	const { run, authority, deck } = setup();
	const first = await run(`
  const t=doc.slide(1).addTable({cells:[["Header","Qty"],["Pen",7]],cellFills:[["accent1","accent"],[null,null]]});
  t.setCellFill(1,1,"#fde68a");
  return [t.id,t.cellFills]`);
	const [data, fills] = first.result.value as [string, unknown];
	expect(fills).toEqual([
		["accent", "accent"],
		[null, "#fde68a"],
	]);
	const seen = authority.revision;
	await run('doc.get(data).setCellFill(0,0,"none")', { data });
	await expect(run('doc.get(data).setCellFill(0,0,"accent2")', { data, seen })).rejects.toThrow(/none/);
	await run('const t=doc.get(data);t.setCell(0,0,"New");t.setCellFill(1,1,null)', { data, seen });
	const result = await run("const t=doc.get(data);return [t.cells[0][0],t.cellFills]", { data });
	expect(result.result.value).toEqual([
		"New",
		[
			["none", "accent"],
			[null, null],
		],
	]);
	const table = deck().slides[0]!.elements.find((e) => e.type === "table")!;
	expect(Object.values(table.cellFills).sort()).toEqual(["accent", "none"]);
	await expect(run('doc.get(data).cellFills=[["accent"]]', { data })).rejects.toThrow(/cellFills/);
	await run("doc.get(data).cellFills=null", { data });
	expect((await run("return doc.get(data).cellFills", { data })).result.value).toEqual([
		[null, null],
		[null, null],
	]);
});
