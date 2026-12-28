import type { DocumentSession } from "@pika/documents";
import { createMemoryDocuments } from "@pika/documents/memory";
import { replaceText } from "@pika/docs-canvas";
import { describe, expect, it } from "vitest";
import {
	contentOf,
	diagramModule,
	type EdgeElement,
	elementAnchor,
	elementRev,
	findElement,
	moveElements,
	type NodeElement,
	OP_NAMES,
	readDiagram,
	textAnchor,
	textAt,
} from "../src/index.ts";
import { apply, get, make, refused } from "./helpers.ts";

const two = () => {
	const doc = make();
	const { created } = apply(doc, [
		{
			op: "add",
			nodes: [
				{ as: "$a", text: "Alpha" },
				{ as: "$b", text: "Beta" },
			],
			edges: [{ as: "$l", from: "$a", to: "$b", text: "calls" }],
		},
	]);
	const rev = (id: string) => elementRev(findElement(contentOf(doc), id).el);
	return { doc, a: created.$a!, b: created.$b!, l: created.$l!, rev };
};

describe("operations", () => {
	it("refuse what they do not know, name the place, and leave nothing behind", () => {
		const { doc, a, rev } = two();
		expect(refused(doc, [{ op: "add", nodes: [{ text: "x" }, { text: "y", colour: "red" }] }]).message).toMatch(
			/nodes\[1\]: "colour" is not known here/,
		);
		expect(refused(doc, [{ op: "add", nodes: [{ text: "x", x: 5 }] }]).message).toMatch(/"x" and "y" belong together/);
		expect(refused(doc, [{ op: "add", edges: [{ from: a, to: "$nobody" }] }]).message).toMatch(
			/edges\[0\]: "to" Nothing in this batch was created as/,
		);
		expect(refused(doc, [{ op: "add", edges: [{ from: a }] }]).message).toMatch(/"to" is missing/);
		expect(refused(doc, [{ op: "update", id: a, base: rev(a), set: { fill: "red" } }]).message).toMatch(/#rrggbb/);
		expect(refused(doc, [{ op: "replace_text", id: a, find: "zzz", replace: "" }]).message).toMatch(/not in the text/);
	});
	it("need a base for what they replace, and refuse a stale one with what is there", () => {
		const { doc, a, rev } = two();
		expect(refused(doc, [{ op: "update", id: a, set: { text: "x" } }]).code).toBe("expected_required");
		expect(refused(doc, [{ op: "delete", ids: ["e_gone"], base: { e_gone: "x" } }]).code).toBe("address_not_found");
		const base = rev(a);
		apply(doc, [{ op: "update", id: a, base, set: { text: "First" } }]);
		const error = refused(doc, [{ op: "update", id: a, base, set: { text: "Second" } }]);
		expect(error).toMatchObject({
			code: "conflict",
			details: { conflicts: [{ address: a, field: "content", current: expect.stringContaining("First") }] },
		});
		// The owner moved it meanwhile: another part, so no conflict.
		const now = rev(a);
		moveElements(contentOf(doc), readDiagram(doc).pages[0]!.id, [a], { x: 5, y: 5 }, { pin: true });
		apply(doc, [{ op: "update", id: a, base: now, set: { text: "Third" } }]);
		expect(get<NodeElement>(doc, a).pinned).toBe(true);
	});
	it("change lines: ends, sides, bends, heads", () => {
		const { doc, a, l, rev } = two();
		apply(doc, [{ op: "update", id: l, base: rev(l), set: { from: `${a}.left`, bends: [[-100, 80]], endHead: "open", route: "curve" } }]);
		const line = get<EdgeElement>(doc, l);
		expect(line).toMatchObject({ from: { el: a, port: [0, 0.5] }, endHead: "open", bends: [{ x: -100, y: 80 }] });
		apply(doc, [{ op: "update", id: l, base: rev(l), set: { bends: null, endHead: null } }]);
		expect(get<EdgeElement>(doc, l)).toMatchObject({ bends: [], endHead: "arrow" });
	});
	it("put things into a container and make room for them", () => {
		const { doc, a, b, rev } = two();
		const { created } = apply(doc, [{ op: "add", nodes: [{ as: "$c", container: true, text: "Box" }] }]);
		const { findings } = apply(doc, [{ op: "move_into", ids: [a, b], into: created.$c, base: { [a]: rev(a), [b]: rev(b) } }]);
		expect(findings.filter((entry) => entry.kind === "outside" || entry.kind === "overlap")).toEqual([]);
		expect(get(doc, a).parent).toBe(created.$c);
		apply(doc, [{ op: "ungroup", id: created.$c }]);
		expect(readDiagram(doc).pages[0]!.elements).toHaveLength(3);
	});
	it("work with pages", () => {
		const { doc } = two();
		const { created } = apply(doc, [
			{ op: "add_page", as: "$p", name: "Detail" },
			{ op: "add", page: "$p", nodes: [{ text: "x" }] },
		]);
		expect(readDiagram(doc).pages.map((page) => page.name)).toEqual(["Page 1", "Detail"]);
		expect(refused(doc, [{ op: "delete_page", page: created.$p, base: "old" }]).code).toBe("conflict");
	});
	it("are all described in the help, which is short enough", () => {
		expect(new TextEncoder().encode(diagramModule.help).length).toBeLessThan(6 * 1024);
		for (const name of OP_NAMES) expect(diagramModule.help).toContain(`"op":"${name}"`);
	});
});

describe("the check", () => {
	const kinds = (nodes: object[], edges: object[] = []) => {
		const doc = make();
		return apply(doc, [{ op: "add", nodes, edges } as any]).findings.map((entry) => entry.kind);
	};
	const at = (as: string, x: number, y: number, more: object = {}) => ({ as, x, y, w: 100, h: 60, text: as, ...more });
	it("finds nothing wrong with a good figure", () =>
		expect(kinds([at("$a", 0, 0), at("$b", 300, 0)], [{ from: "$a", to: "$b" }])).toEqual([]));
	it("finds overlaps and text that does not fit", () => {
		expect(kinds([at("$a", 0, 0), at("$b", 50, 20)])).toEqual(["overlap"]);
		expect(kinds([at("$a", 0, 0, { text: "word ".repeat(40) })])).toEqual(["overflow"]);
	});
	it("finds a straight line through a shape, crossings, and loose ends", () => {
		expect(kinds([at("$a", 0, 0), at("$b", 200, 0), at("$c", 400, 0)], [{ from: "$a", to: "$c", route: "straight" }])).toEqual(["through"]);
		expect(
			kinds(
				[at("$a", 0, 0), at("$b", 300, 300), at("$c", 300, 0), at("$d", 0, 300)],
				[
					{ from: "$a", to: "$b", route: "straight" },
					{ from: "$c", to: "$d", route: "straight" },
				],
			),
		).toEqual(["crossings"]);
		expect(kinds([at("$a", 0, 0)], [{ from: "$a", p2: [300, 30] }])).toEqual(["loose"]);
	});
	it("finds things outside of their container", () =>
		expect(kinds([at("$c", 0, 0, { container: true, w: 300, h: 200, text: "" }), at("$a", 500, 0, { in: "$c" })])).toEqual(["outside"]));
});

describe("diagrams as a document type", () => {
	const live = (session: DocumentSession) =>
		new Promise<void>((resolve) => {
			const check = () => session.connection.get().state === "live" && resolve();
			session.connection.subscribe(check);
			check();
		});
	const open = async () => {
		const documents = createMemoryDocuments({ modules: [diagramModule] });
		const { id } = await documents.client.create({ type: "diagram", title: "Figure", idempotencyKey: "k" });
		const session = documents.client.open(id);
		await live(session);
		return { id, session, agent: documents.agent({ sessionId: "s", name: "Atlas" }) };
	};
	it("reverts one change of an agent and keeps the owner's", async () => {
		const { id, session, agent } = await open();
		agent.edit(id, [
			{
				op: "add",
				nodes: [
					{ as: "$a", text: "A" },
					{ as: "$b", text: "B" },
				],
				edges: [{ from: "$a", to: "$b" }],
			},
		]);
		await session.flush();
		const before = readDiagram(session.doc);
		const [a, b] = before.pages[0]!.elements.filter((el) => el.type === "node").map((el) => el.id) as [string, string];
		const { change } = agent.edit(id, [{ op: "add", nodes: [{ as: "$c", text: "C" }], edges: [{ from: a, to: "$c" }] }]);
		expect(change.summary).toBe("Added a shape, added a line");
		await session.flush();
		session.doc.transact(() => moveElements(contentOf(session.doc), before.pages[0]!.id, [b], { x: 300, y: 0 }), session.localOrigin);
		await session.flush();
		expect(await session.revertChange(change.id)).toEqual({ ok: true });
		await session.flush();
		const after = readDiagram(session.doc).pages[0]!.elements;
		expect(after).toHaveLength(3);
		expect((after.find((el) => el.id === b) as NodeElement).x).toBe(
			(before.pages[0]!.elements.find((el) => el.id === b) as NodeElement).x + 300,
		);
	});
	it("keeps comments on shapes and words through a restored version", async () => {
		const { id, session, agent } = await open();
		agent.edit(id, [{ op: "add", nodes: [{ text: "one two" }] }]);
		await session.flush();
		const el = readDiagram(session.doc).pages[0]!.elements[0]!.id;
		const word = textAnchor(session.doc, el, 4, 7);
		const version = await session.createVersion("v");
		session.doc.transact(() => replaceText(textAt(session.doc, el)!, 0, 3, "three", {}), session.localOrigin);
		await session.flush();
		await session.restoreVersion(version.id);
		await session.flush();
		expect(diagramModule.resolveAnchor(session.doc, word)).toMatchObject({ state: "attached", excerpt: "two", address: el });
		expect(diagramModule.resolveAnchor(session.doc, elementAnchor(session.doc, el))).toMatchObject({ label: "one two" });
	});
	it("keeps a comment on its shape when all of its words are replaced, until the shape is deleted", async () => {
		const { id, session, agent } = await open();
		agent.edit(id, [{ op: "add", nodes: [{ text: "one two" }] }]);
		await session.flush();
		const { doc } = session;
		const el = readDiagram(doc).pages[0]!.elements[0]!.id;
		const word = textAnchor(doc, el, 4, 7);
		doc.transact(() => replaceText(textAt(doc, el)!, 0, 7, "three", {}), session.localOrigin);
		expect(diagramModule.resolveAnchor(doc, word)).toMatchObject({ state: "attached", address: el, excerpt: "three" });
		doc.transact(() => replaceText(textAt(doc, el)!, 0, 5, "one two", {}), session.localOrigin);
		expect(diagramModule.resolveAnchor(doc, word)).toMatchObject({ state: "attached", excerpt: "two" });
		await session.flush();
		agent.edit(id, [{ op: "delete", ids: [el], base: elementRev(findElement(contentOf(doc), el).el) }]);
		await session.flush();
		expect(diagramModule.resolveAnchor(doc, word)).toEqual({ state: "detached" });
	});
	it("answers what the operations did, for a caller that goes on with it", () => {
		const doc = make();
		const { applied } = diagramModule.apply(doc, [
			{ op: "add", nodes: [{ as: "$a", text: "A" }], edges: [{ from: "$a", p2: [500, 500] }] },
		]);
		expect(applied).toMatchObject({
			pages: [readDiagram(doc).pages[0]!.id],
			elements: Object.values(applied.created),
			findings: [{ kind: "loose" }],
			moreFindings: false,
		});
		expect(applied.created.$a).toMatch(/^e_/);
	});
	it("exports a figure as SVG that is cut to it", async () => {
		const { id, session, agent } = await open();
		agent.edit(id, [{ op: "add", nodes: [{ text: "A < B", x: 500, y: 400, w: 100, h: 50 }] }]);
		await session.flush();
		const { bytes } = await diagramModule.export(session.doc, "svg", session.assets);
		const text = new TextDecoder().decode(bytes);
		expect(text).toMatch(/viewBox="0 0 10\d 5\d"/);
		expect(text).toContain("A &lt; B");
	});
});
