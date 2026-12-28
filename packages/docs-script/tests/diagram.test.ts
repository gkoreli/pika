import { readFileSync } from "node:fs";
import { plainText } from "@pika/docs-canvas";
import { diagramModule, readDiagram, runOps } from "@pika/docs-diagram";
import { DocumentAuthority } from "@pika/documents/authority";
import { createMemoryStorage } from "@pika/documents/storage";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { runDocumentScript, type ScriptRequest } from "../src/index.ts";

const wasm = new WebAssembly.Module(readFileSync(new URL("../generated/quickjs.wasm", import.meta.url)));
function setup() {
	const authority = DocumentAuthority.create(
		{ module: diagramModule, storage: createMemoryStorage(), now: Date.now, emit: () => {} },
		{ id: "doc_1", title: "Systems" },
	);
	let n = 0;
	const run = (script: string, opts: Partial<ScriptRequest> = {}) =>
		runDocumentScript(wasm, () => authority, {
			script,
			seen: authority.revision,
			changeId: "chg_" + ++n,
			agent: { sessionId: "agent_1", name: "A" },
			turnId: "turn_1",
			...opts,
		});
	const page = () => readDiagram(authority.doc).pages[0]!;
	return { authority, run, page };
}
it("places a graph in groups once, and reports a match or an omission when repeated", async () => {
	const { page, run, authority } = setup();
	const nodes = [
		...Array.from({ length: 5 }, (_, i) => ({ ref: "g" + i, text: "Tier " + i, container: true })),
		...Array.from({ length: 40 }, (_, i) => ({ ref: "s" + i, text: "Service " + i, in: "g" + Math.floor(i / 8) })),
	];
	const edges = Array.from({ length: 39 }, (_, i) => ({ from: "s" + i, to: "s" + (i + 1), text: "read" }));
	const script = "const p=doc.page();p.graph(data);show(p);return [p.nodes.length,p.edges.length]";
	const first = await run(script, { data: { nodes, edges } });
	expect(first.result.value).toEqual([45, 39]);
	expect(page().elements).toHaveLength(84);
	const result = await run(script, { data: { nodes: nodes.slice(0, -1), edges: edges.slice(0, -1) } });
	expect(result.result.graph).toEqual(expect.arrayContaining([expect.objectContaining({ status: "matched" })]));
	expect(page().elements).toHaveLength(84);
	expect(authority.changes()).toHaveLength(1);
});
it("retains the first edge and its label and the positions of existing nodes", async () => {
	const { page, run } = setup();
	await run(
		'const g=doc.addGroup({text:"Service"});doc.connect(doc.addNode({text:"Gateway",in:g}),doc.addNode({text:"Orders",in:g,icon:"database"}),{text:"read"})',
	);
	const earlier = page().elements.filter((x) => x.type === "node" && !x.container);
	const line = page().elements.find((x) => x.type === "edge")!;
	await run('const a=doc.node("Gateway"), b=doc.node("Orders");doc.edge(a,b).split(doc.addNode({text:"Cache",in:b.parent}),{text:"miss"})');
	const now = page().elements;
	expect(now.filter((x) => x.type === "edge")).toHaveLength(2);
	const one = now.find((x) => x.id === line.id)!;
	expect("text" in one && plainText(one.text)).toBe("read");
	for (const n of earlier) if (n.type === "node") expect(now.find((x) => x.id === n.id)).toMatchObject({ x: n.x, y: n.y });
});
it("rejects hidden movement, premature geometry, ambiguity and malformed graph references", async () => {
	const { page, run } = setup();
	for (const code of [
		"doc.addNode({x:10,y:10})",
		"return doc.addNode({text:'A'}).box",
		"doc.addNode({text:'A'});doc.addNode({text:'A'});doc.node('A')",
		"doc.graph({nodes:[{ref:'a',text:'A',in:'a'}]})",
		"doc.layout({pinned:true})",
	]) {
		await expect(run(code)).rejects.toThrow();
	}
	expect(page().elements).toHaveLength(0);
});
it("keeps a hand-placed node fixed across layout and refuses to relocate it into a container", async () => {
	const { page, run, authority } = setup();
	const owner = new Y.Doc();
	Y.applyUpdate(owner, authority.encodeState());
	runOps(owner, [{ op: "add", nodes: [{ text: "Pinned", x: 250, y: 100 }] }]);
	authority.applyOwnerUpdate(Y.encodeStateAsUpdate(owner, authority.stateVector()));
	await run('doc.addGroup({text:"Service"});doc.layout({flow:"right"})');
	await expect(run('doc.node("Pinned").moveInto(doc.node("Service"))')).rejects.toThrow(/pinned/);
	expect(page().elements.find((e) => e.type === "node" && e.pinned)).toMatchObject({ x: 250, y: 100, parent: null });
	owner.destroy();
});
it("refuses heavy routing before calling the native router", async () => {
	const { page, run, authority } = setup();
	await expect(
		run(`
  const nodes=Array.from({length:600},(_,i)=>doc.addNode({text:"Node "+i}));
  for(let i=0;i<nodes.length;i++)doc.connect(nodes[i],nodes[(i+1)%nodes.length])`),
	).rejects.toThrow(/lines and obstacles/);
	expect(page().elements).toHaveLength(0);
	expect(authority.changes()).toHaveLength(0);
});

it("grows edited labels and moves the obstruction in one script change unless the script specifies the size", async () => {
	const { page, run, authority } = setup();
	const owner = new Y.Doc();
	Y.applyUpdate(owner, authority.encodeState());
	runOps(owner, [
		{
			op: "add",
			nodes: [
				{ text: "Desk", x: 0, y: 0, w: 96, h: 44 },
				{ text: "Lobby", x: 0, y: 100, w: 96, h: 44 },
			],
		},
	]);
	authority.applyOwnerUpdate(Y.encodeStateAsUpdate(owner, authority.stateVector()));
	const nodes = () => page().elements.filter((el) => el.type === "node");
	await run('doc.node("Desk").text = "今天晚上交接钥匙确认时间地点负责人".repeat(5)');
	const [desk, lobby] = nodes();
	expect(desk).toMatchObject({ x: -48, y: 0, w: 192 });
	expect(lobby!.y).toBe(desk!.h + 24);
	expect(authority.changes()).toHaveLength(1);
	await run('doc.node("Lobby").set({w:96,h:44,text:"Long line ".repeat(20)})');
	expect(nodes()[1]).toMatchObject({ x: 0, y: lobby!.y, w: 96, h: 44 });
	owner.destroy();
});
