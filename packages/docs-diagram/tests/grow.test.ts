import { plainText } from "@pika/docs-canvas";
import { expect, it } from "vitest";
import * as Y from "yjs";
import { contentOf, type EdgeElement, elementRev, findElement, layoutNode, type NodeElement, readDiagram, THEMES } from "../src/index.ts";
import { apply, get, make, seeded } from "./helpers.ts";

const words = "今天晚上交接钥匙确认时间地点负责人";
const shape = (as: string, x: number, y: number, text = as) => ({ as, x, y, w: 96, h: 44, text });
function points(extra: ReturnType<typeof shape>[] = []) {
	const doc = make();
	const { created } = apply(doc, [
		{
			op: "add",
			nodes: [shape("$a", 0, 0, "Library"), shape("$b", 0, 100, "Key desk"), shape("$c", 0, 200, "Lobby"), ...extra],
			edges: [{ as: "$line", from: "$b.bottom", to: "$c.top", text: "Pass" }],
		},
	]);
	const node = (key: string) => get<NodeElement>(doc, created[key]!);
	const edge = () => get<EdgeElement>(doc, created.$line!);
	const id = created.$b!;
	const edit = (set: object) => apply(doc, [{ op: "update", id, base: elementRev(findElement(contentOf(doc), id).el), set }]);
	return { doc, id, node, edge, edit };
}

it("takes both sides before growing down, leaving Lobby and the line in place where there is space", () => {
	const { doc, id, node, edge } = points();
	apply(doc, [{ op: "replace_text", id, find: "Key desk", replace: "Key desk" + words }]);
	const b = node("$b");
	expect(b).toMatchObject({ x: -48, y: 100, w: 192 });
	expect(layoutNode(b, THEMES[0]!).overflowY).toBe(0);
	expect(node("$a")).toMatchObject({ x: 0, y: 0 });
	expect(node("$c")).toMatchObject({ x: 0, y: 200 });
	expect(edge().points[0]).toEqual({ x: 48, y: b.y + b.h });
	expect(plainText(edge().text)).toBe("Pass");
});

it("uses the free side, shifts just the chain in its way by the missing clearance and keeps the line attached", () => {
	const { node, edge, edit } = points([
		shape("$left", -120, 100),
		shape("$right", 150, 100),
		shape("$d", 0, 280),
		shape("$side", 150, 220),
	]);
	const before = [node("$left"), node("$right"), node("$side")];
	edit({ text: words.repeat(5) });
	const b = node("$b"),
		c = node("$c"),
		d = node("$d");
	expect(b).toMatchObject({ x: 0, y: 100, w: 126 });
	expect(c.y).toBeGreaterThan(200);
	expect(c.y).toBe(b.y + b.h + 24);
	expect(d.y).toBe(c.y + c.h + 24);
	expect(edge().points.at(-1)).toEqual({ x: 48, y: c.y });
	expect([node("$left"), node("$right"), node("$side")]).toEqual(before);
});

it("honours an explicit size, including a later operation in the batch, and never repairs old sizes on read", () => {
	const { doc, id, node, edit } = points();
	edit({ text: words.repeat(4), w: 96, h: 44 });
	const saved = Y.encodeStateAsUpdate(doc);
	const reopened = new Y.Doc();
	Y.applyUpdate(reopened, saved);
	expect(readDiagram(reopened)).toEqual(readDiagram(doc));
	expect(Y.encodeStateAsUpdate(reopened)).toEqual(saved);
	edit({ fill: "#ffffff" });
	expect(node("$b")).toMatchObject({ x: 0, y: 100, w: 96, h: 44 });
	const base = elementRev(findElement(contentOf(doc), id).el);
	apply(doc, [
		{ op: "update", id, base, set: { text: words.repeat(6) } },
		{ op: "update", id, base, set: { w: 104, h: 58 } },
	]);
	expect(node("$b")).toMatchObject({ x: 0, y: 100, w: 104, h: 58 });
	expect(node("$c").y).toBe(200);
});

it("pushes the minimum distance in a batch, like checking every earlier shape in turn", () => {
	const random = seeded(712);
	const doc = make();
	const nodes = Array.from({ length: 96 }, (_, i) => shape(`$s${i}`, Math.floor(random() * 640) - 320, 68 * i - 500, "A"));
	const { created } = apply(doc, [{ op: "add", nodes }]);
	const edits = nodes
		.filter((_, i) => i % 4 === 0)
		.map((n) => ({
			op: "replace_text",
			id: created[n.as],
			find: "A",
			replace: words.repeat(2 + Math.floor(random() * 8)),
		}));
	apply(doc, edits);
	const after = readDiagram(doc).pages[0]!.elements.filter((el) => el.type === "node");
	expect(after).toHaveLength(nodes.length);
	const floors: { x: number; w: number; y: number }[] = [];
	for (const [i, node] of after.entries()) {
		const original = nodes[i]!;
		expect(node.x + node.w / 2).toBe(original.x + original.w / 2);
		const blockers = floors.filter((b) => b.x < node.x + node.w && node.x < b.x + b.w);
		const y = Math.max(original.y, ...blockers.map((b) => b.y));
		expect(node.y).toBe(y);
		if (y > original.y || node.h > original.h) floors.push({ x: node.x, w: node.w, y: y + node.h + 24 });
	}
});

it("leaves the height alone when just a little extra width fits the words", () => {
	const { node, edit } = points();
	edit({ text: "今天晚上交接钥匙" });
	const b = node("$b");
	expect(b.w).toBeGreaterThan(96);
	expect(b.w).toBeLessThan(192);
	expect(b.h).toBe(44);
	expect(b.x + b.w / 2).toBe(48);
	expect(layoutNode(b, THEMES[0]!).overflowY).toBe(0);
	expect(node("$c").y).toBe(200);
});
