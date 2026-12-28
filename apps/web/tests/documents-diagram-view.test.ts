import { plainText } from "@pika/docs-canvas";
import {
	contentOf,
	diagramModule,
	type EdgeElement,
	type GroupElement,
	layoutNode,
	type NodeElement,
	readDiagram,
	THEMES,
	validateDiagram,
} from "@pika/docs-diagram";
import { createMemoryDocuments } from "@pika/documents/memory";
import { waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { DRAWN } from "../src/documents/modes/diagram/shapes";
import { type DiagramView, moveChanges, viewOf } from "../src/documents/modes/diagram/view";

async function setup() {
	const backend = createMemoryDocuments({
		modules: [diagramModule],
		seed: [
			{ id: "a", type: "diagram", title: "A" },
			{ id: "b", type: "diagram", title: "B" },
		],
	});
	const open = async (id: string): Promise<DiagramView> => {
		const session = backend.client.open(id);
		await waitFor(() => expect(session.connection.get().state).toBe("live"));
		const view = viewOf(session);
		await waitFor(() => expect(view.get().diagram).not.toBeNull());
		return view;
	};
	const view = await open("a");
	/** A shape with its corner at a place on the grid. */
	const shape = (x: number, y: number, more: Record<string, unknown> = {}): string => {
		const { w, h } = { ...(more.container ? { w: 320, h: 200 } : { w: 120, h: 60 }), ...(more.size as object | undefined) };
		return view.insertShape("rect", { x: x + w / 2, y: y + h / 2 }, more);
	};
	const line = (from: string, to: string): string =>
		view.connect({ el: from, port: null }, { el: to, port: null }, { x: 0, y: 0 }, { x: 0, y: 0 });
	return { view, open, shape, line };
}
const node = (view: DiagramView, id: string) => view.element(id) as NodeElement;
const edge = (view: DiagramView, id: string) => view.element(id) as EdgeElement;
const at = (view: DiagramView, id: string) => {
	const { x, y } = node(view, id);
	return [x, y];
};
/** All that is stored, and all that a reader makes of it. */
const everything = (view: DiagramView) =>
	structuredClone({ stored: contentOf(view.session.doc).toJSON(), read: readDiagram(view.session.doc) });

/** Runs a command, and checks that it is one step of undo that restores exactly what was there, and that can be done again. */
function oneStep<T>(view: DiagramView, command: () => T, check: (made: T) => void): void {
	const steps = view.undo.undoStack.length;
	const before = everything(view);
	const made = command();
	const after = everything(view);
	expect(after).not.toEqual(before);
	expect(validateDiagram(view.session.doc)).toEqual([]);
	expect(view.undo.undoStack).toHaveLength(steps + 1);
	check(made);
	view.undo.undo();
	expect(everything(view)).toEqual(before);
	view.undo.redo();
	expect(everything(view)).toEqual(after);
}
const clipboard = (): DataTransfer => {
	const data = new Map<string, string>();
	return {
		files: [],
		getData: (type: string) => data.get(type) ?? "",
		setData: (type: string, value: string) => data.set(type, value),
	} as unknown as DataTransfer;
};

describe("commands of the diagram editor", () => {
	it("follows the current page into a fresh comparison and the nearest surviving page back", async () => {
		const { default: mode } = await import("../src/documents/modes/diagram/index");
		const { view } = await setup();
		const first = view.get().pageId!;
		view.addPage();
		const middle = view.get().pageId!;
		view.addPage();
		const last = view.get().pageId!;
		view.open(middle);
		const preview = () => view.session.review!.preview(Y.encodeStateAsUpdate(view.session.doc));
		const proposed = preview();
		const refreshed = preview();
		try {
			mode.followReview!(view.session, proposed);
			expect(viewOf(proposed).get().pageId).toBe(middle);
			viewOf(proposed).open(last);
			mode.followReview!(proposed, refreshed);
			expect(viewOf(refreshed).get().pageId).toBe(last);
			mode.followReview!(refreshed, view.session);
			expect(view.get().pageId).toBe(last);
			viewOf(refreshed).open(middle);
			view.deletePage(middle);
			view.open(first);
			mode.followReview!(refreshed, view.session);
			expect(view.get().pageId).toBe(last);
			view.deletePage(last);
			expect(view.get().pageId).toBe(first);
		} finally {
			proposed.close();
			refreshed.close();
		}
	});

	it("inserts a shape into the innermost container under the point", async () => {
		const { view, shape } = await setup();
		const outer = shape(0, 0, { container: true, size: { w: 600, h: 400 } });
		const inner = shape(100, 100, { container: true });
		expect(node(view, inner).parent).toBe(outer);
		oneStep(
			view,
			() => view.insertShape("ellipse", { x: 200, y: 200 }),
			(id) => {
				expect(node(view, id)).toMatchObject({ shape: "ellipse", parent: inner, x: 140, y: 170, w: 120, h: 60 });
				expect(view.get().selected).toEqual([id]);
			},
		);
		expect(node(view, shape(700, 0)).parent).toBeNull();
	});

	it.each(DRAWN)("makes a %s in which one short word fits, on the grid", async (kind) => {
		const { view } = await setup();
		const id = view.insertShape(kind, { x: 200, y: 200 });
		view.run(() => view.textOf(id).insert(0, "Data"));
		for (const { id: theme } of THEMES) {
			view.setTheme(theme);
			const { overflowX, overflowY, lines } = layoutNode(node(view, id), view.get().diagram!.theme);
			expect({ theme, overflowX, overflowY, lines: lines.length }).toEqual({ theme, overflowX: 0, overflowY: 0, lines: 1 });
		}
		// The name of an actor stands below it, in a room of its own.
		if (kind !== "actor") expect([node(view, id).w % 10, node(view, id).h % 10]).toEqual([0, 0]);
	});

	it("connects two shapes, and a shape with an empty place", async () => {
		const { view, shape } = await setup();
		const [a, b] = [shape(0, 0), shape(400, 0)];
		oneStep(
			view,
			() => view.connect({ el: a, port: null }, { el: b, port: null }, { x: 1, y: 1 }, { x: 2, y: 2 }),
			(id) => {
				const { points, p1, p2 } = edge(view, id);
				expect([points[0], points.at(-1)]).toEqual([
					{ x: 120, y: 30 },
					{ x: 400, y: 30 },
				]);
				// The places are stored too, for the time when a shape is gone.
				expect([p1, p2]).toEqual([points[0], points.at(-1)]);
			},
		);
		oneStep(
			view,
			() => view.connect({ el: a, port: [0.5, 1] }, null, { x: 0, y: 0 }, { x: 60, y: 300 }),
			(id) => expect(edge(view, id)).toMatchObject({ to: null, p1: { x: 60, y: 60 }, p2: { x: 60, y: 300 } }),
		);
	});

	it("extends a shape by a line to another one of its kind and look", async () => {
		const { view, shape } = await setup();
		const a = shape(0, 0);
		view.setShape("hexagon");
		view.setField("node", "fill", "accent2");
		oneStep(
			view,
			() => view.extend(node(view, a), { x: 300, y: 30 }),
			() => {
				const { id } = view.get().editing!;
				expect(node(view, id)).toMatchObject({ shape: "hexagon", fill: "accent2", x: 240, y: 0, w: 120, h: 60 });
				expect(view.page()!.elements.filter((el) => el.type === "edge")).toMatchObject([{ from: { el: a }, to: { el: id } }]);
			},
		);
	});

	it("extends an icon by the same icon, and not by one that cannot be seen", async () => {
		const { view } = await setup();
		const id = view.insertShape("icon", { x: 20, y: 20 }, { icon: "database" });
		view.extend(node(view, id), { x: 200, y: 20 });
		expect(node(view, view.get().editing!.id)).toMatchObject({ shape: "icon", icon: "database" });
	});

	it("aligns, spaces evenly, and makes the same size", async () => {
		const { view, shape } = await setup();
		const a = shape(0, 0);
		const b = shape(200, 100, { size: { w: 60, h: 100 } });
		const c = shape(500, 300);
		const box = shape(700, 0, { container: true });
		const inside = shape(740, 40);
		view.select([a, b, c]);
		oneStep(
			view,
			() => view.align("left"),
			() =>
				expect([a, b, c].map((id) => at(view, id))).toEqual([
					[0, 0],
					[0, 100],
					[0, 300],
				]),
		);
		view.undo.undo();
		view.select([a, b, c]);
		oneStep(
			view,
			() => view.align("row"),
			// 620 wide with 300 of shapes: 160 between each two.
			() =>
				expect([a, b, c].map((id) => at(view, id))).toEqual([
					[0, 0],
					[280, 100],
					[500, 300],
				]),
		);
		view.undo.undo();
		view.select([a, b, c]);
		oneStep(
			view,
			() => view.align("same-size"),
			() =>
				expect([a, b, c].map((id) => node(view, id))).toMatchObject([
					{ x: 0, y: -20, w: 120, h: 100 },
					{ x: 170, y: 100, w: 120, h: 100 },
					{ x: 500, y: 280, w: 120, h: 100 },
				]),
		);
		// What is in a container goes along, once.
		view.select([a, box, inside]);
		oneStep(
			view,
			() => view.align("left"),
			() =>
				expect([at(view, box), at(view, inside)]).toEqual([
					[0, 0],
					[40, 40],
				]),
		);
	});

	it("groups, moves, and ungroups", async () => {
		const { view, shape, line } = await setup();
		const [a, b] = [shape(0, 0), shape(300, 200)];
		const joined = line(a, b);
		view.select([a, joined, b]);
		oneStep(
			view,
			() => view.group(),
			() => {
				const [id] = view.get().selected;
				expect(view.element(id!) as GroupElement).toMatchObject({ type: "group", x: 0, y: 0, w: 420, h: 260 });
				expect([node(view, a).parent, node(view, b).parent]).toEqual([id, id]);
			},
		);
		const group = node(view, a).parent!;
		view.select([group]);
		oneStep(
			view,
			() => view.nudge(10, 20),
			() =>
				expect([at(view, a), at(view, b)]).toEqual([
					[10, 20],
					[310, 220],
				]),
		);
		view.select([group]);
		oneStep(
			view,
			() => view.ungroup(),
			() => {
				expect(view.element(group)).toBeUndefined();
				expect([...view.get().selected].sort()).toEqual([a, b].sort());
				expect([node(view, a), node(view, b)]).toMatchObject([
					{ parent: null, x: 10, y: 20 },
					{ parent: null, x: 310, y: 220 },
				]);
			},
		);
	});

	it("groups the outermost of the selected shapes, and says why it cannot", async () => {
		const { view, shape } = await setup();
		const box = shape(0, 0, { container: true });
		const [inside, alone, other] = [shape(100, 100), shape(500, 0), shape(700, 0)];
		const before = everything(view);
		const none = [[], [alone], [box, inside]];
		for (const ids of none) {
			view.select(ids);
			expect(view.offers(view.get()).group).toBe(false);
			expect(view.group()).toBeNull();
		}
		view.select([inside, alone]);
		expect(view.offers(view.get()).group).toBe(false);
		expect(view.group()).toBe("Only shapes in the same container can be grouped.");
		expect(everything(view)).toEqual(before);
		// A container with its own child is one shape.
		view.select([inside, box, other]);
		expect(view.offers(view.get()).group).toBe(true);
		oneStep(
			view,
			() => view.group(),
			() => {
				const [id] = view.get().selected;
				expect([node(view, box).parent, node(view, other).parent, node(view, inside).parent]).toEqual([id, id, box]);
			},
		);
	});

	it("aligns, spaces, and wraps a group as one thing", async () => {
		const { view, shape } = await setup();
		const box = shape(0, 0, { container: true });
		const [a, b] = [shape(400, 300), shape(600, 400)];
		view.select([a, b]);
		view.group();
		const [group] = view.get().selected;
		const c = shape(1000, 700);
		const places = () => [a, b].map((id) => at(view, id));
		const cases = [
			// The group is 320 x 160 at 400, 300, and the frame of all is 1120 x 760.
			[
				"left",
				[
					[0, 300],
					[200, 400],
				],
			],
			[
				"center",
				[
					[400, 300],
					[600, 400],
				],
			],
			[
				"right",
				[
					[800, 300],
					[1000, 400],
				],
			],
			[
				"top",
				[
					[400, 0],
					[600, 100],
				],
			],
			[
				"middle",
				[
					[400, 300],
					[600, 400],
				],
			],
			[
				"bottom",
				[
					[400, 600],
					[600, 700],
				],
			],
			[
				"row",
				[
					[500, 300],
					[700, 400],
				],
			],
			[
				"column",
				[
					[400, 370],
					[600, 470],
				],
			],
		] as const;
		for (const [how, wanted] of cases) {
			view.select([group!, box, c]);
			const before = everything(view);
			const steps = view.undo.undoStack.length;
			view.align(how);
			expect({ how, places: places() }).toEqual({ how, places: wanted });
			if (view.undo.undoStack.length > steps) view.undo.undo();
			expect(everything(view)).toEqual(before);
		}
		view.select([group!, box, c]);
		oneStep(
			view,
			() => view.align("same-size"),
			() => {
				expect(places()).toEqual([
					[400, 300],
					[600, 400],
				]);
				expect(node(view, a)).toMatchObject({ w: 120, h: 60 });
				expect(node(view, c)).toMatchObject({ w: 320, h: 200 });
			},
		);
		view.undo.undo();
		view.select([group!, c]);
		oneStep(
			view,
			() => view.wrap(),
			() => {
				const { id } = view.get().editing!;
				expect(node(view, id)).toMatchObject({ container: true, x: 380, y: 256, w: 760, h: 524 });
				expect([view.element(group!)!.parent, node(view, c).parent, node(view, a).parent]).toEqual([id, id, group]);
				expect(places()).toEqual([
					[400, 300],
					[600, 400],
				]);
			},
		);
	});

	it("offers what can have an effect", async () => {
		const { view, shape, line } = await setup();
		const offers = (ids: string[]) => {
			view.select(ids);
			return view.offers(view.get());
		};
		const a = shape(0, 0);
		expect(offers([a])).toEqual({ group: false, align: false, spread: false, sameSize: false, wrap: true, fit: true, stack: false });
		const [b, c, d] = [shape(200, 0), shape(400, 0), shape(600, 0)];
		const joined = line(a, b);
		expect(offers([joined])).toEqual({ group: false, align: false, spread: false, sameSize: false, wrap: false, fit: false, stack: true });
		expect(offers([a, b, c])).toEqual({ group: true, align: true, spread: true, sameSize: true, wrap: true, fit: true, stack: true });
		view.select([a, b]);
		view.group();
		const [first] = view.get().selected;
		view.select([c, d]);
		view.group();
		const [second] = view.get().selected;
		expect(offers([first!, second!])).toMatchObject({ group: true, align: true, spread: false, sameSize: false, wrap: true, fit: false });
		const box = shape(0, 400, { container: true });
		const inside = shape(100, 500);
		expect(offers([box, inside])).toMatchObject({ group: false, align: false, wrap: true, fit: false });
		// The only thing beside it is its container, which is always below.
		expect(offers([inside]).stack).toBe(false);
	});

	it("puts a container around shapes, in the container they are in, and takes it away again", async () => {
		const { view, shape } = await setup();
		const outer = shape(0, 0, { container: true, size: { w: 800, h: 500 } });
		const [a, b] = [shape(100, 100), shape(300, 200)];
		view.select([a, b]);
		oneStep(
			view,
			() => view.wrap(),
			() => {
				const { id } = view.get().editing!;
				expect(node(view, id)).toMatchObject({ container: true, parent: outer, x: 80, y: 56, w: 360, h: 224 });
				expect([node(view, a), node(view, b)]).toMatchObject([
					{ parent: id, x: 100, y: 100 },
					{ parent: id, x: 300, y: 200 },
				]);
			},
		);
		const made = node(view, a).parent!;
		view.select([made]);
		oneStep(
			view,
			() => view.ungroup(),
			() =>
				expect([node(view, a), node(view, b)]).toMatchObject([
					{ parent: outer, x: 100, y: 100 },
					{ parent: outer, x: 300, y: 200 },
				]),
		);
	});

	it("lays out the page, or only what is selected", async () => {
		const { view, shape, line } = await setup();
		const [a, b, c] = [shape(300, 300), shape(310, 310), shape(900, 0)];
		line(a, b);
		view.select([]);
		oneStep(
			view,
			() => view.layout("right"),
			() => {
				expect(node(view, b).x).toBeGreaterThanOrEqual(node(view, a).x + 120);
				expect(everything(view).stored.pages[view.get().pageId!].flow).toBe("right");
			},
		);
		const place = at(view, c);
		view.select([a, b]);
		oneStep(
			view,
			() => view.layout("down"),
			() => {
				expect(node(view, b).y).toBeGreaterThanOrEqual(node(view, a).y + 60);
				expect(at(view, c)).toEqual(place);
			},
		);
	});

	it("brings to the front and sends to the back, in the order there was", async () => {
		const { view, shape } = await setup();
		const [a, b, c, d] = [shape(0, 0), shape(10, 10), shape(20, 20), shape(30, 30)];
		const order = () => view.page()!.elements.map((el) => el.id);
		view.select([b, a]);
		oneStep(
			view,
			() => view.stack("front"),
			() => expect(order()).toEqual([c, d, a, b]),
		);
		view.select([d, b]);
		oneStep(
			view,
			() => view.stack("back"),
			() => expect(order()).toEqual([d, b, c, a]),
		);
	});

	it("sets a field of all selected shapes and of no line", async () => {
		const { view, shape, line } = await setup();
		const [a, b] = [shape(0, 0), shape(300, 0)];
		const joined = line(a, b);
		const { stroke } = edge(view, joined);
		view.select([a, b, joined]);
		oneStep(
			view,
			() => view.setField("node", "stroke", "accent3"),
			() => expect([node(view, a).stroke, node(view, b).stroke, edge(view, joined).stroke]).toEqual(["accent3", "accent3", stroke]),
		);
	});

	it("gives the look of one shape to others, with what it does not set, and not to lines", async () => {
		const { view, shape, line } = await setup();
		const [a, b] = [shape(0, 0), shape(300, 0)];
		const joined = line(a, b);
		const lineBefore = edge(view, joined);
		view.select([a]);
		view.setField("node", "fill", "accent");
		view.formatText({ bold: true });
		view.select([b]);
		view.setField("node", "dash", "dot");
		view.select([a]);
		view.takeLook();
		oneStep(
			view,
			() => view.paint([b, joined]),
			() => {
				expect(node(view, b)).toMatchObject({ fill: "accent", dash: "solid", style: { bold: true }, x: 300, w: 120 });
				expect(edge(view, joined)).toEqual(lineBefore);
			},
		);
	});

	it("resets the bends and the label of a line", async () => {
		const { view, shape, line } = await setup();
		const [a, b] = [shape(0, 0), shape(400, 0)];
		const joined = line(a, b);
		const straight = edge(view, joined).points;
		view.commit(new Map([[joined, { bends: [{ x: 250, y: 200 }], labelAt: 0.25, labelOff: 12 }]]));
		expect(edge(view, joined)).toMatchObject({ bends: [{ x: 250, y: 200 }], labelAt: 0.25, labelOff: 12 });
		view.select([joined]);
		oneStep(
			view,
			() => view.resetLine(),
			() => expect(edge(view, joined)).toMatchObject({ bends: [], labelAt: 0.5, labelOff: 0, points: straight }),
		);
	});

	it("joins repeated arrow keys into one step", async () => {
		const { view, shape } = await setup();
		const a = shape(100, 100);
		view.undo.stopCapturing();
		for (let i = 0; i < 5; i += 1) view.nudge(1, 0);
		expect(at(view, a)).toEqual([105, 100]);
		view.undo.undo();
		expect(at(view, a)).toEqual([100, 100]);
	});
});

describe("dragging into and out of containers", () => {
	const drag = (view: DiagramView, ids: string[], by: { x: number; y: number }, into: string | null) => () =>
		view.commit(moveChanges(view.page()!, ids, by), { moved: { ids, by }, into });

	it("puts a shape into a container and takes it out, at the place where it was dropped", async () => {
		const { view, shape } = await setup();
		const box = shape(400, 100, { container: true });
		const a = shape(0, 0);
		oneStep(view, drag(view, [a], { x: 450, y: 150 }, box), () => expect(node(view, a)).toMatchObject({ parent: box, x: 450, y: 150 }));
		view.select([box]);
		view.nudge(10, 0);
		expect(at(view, a)).toEqual([460, 150]);
		oneStep(view, drag(view, [a], { x: -460, y: 0 }, null), () => expect(node(view, a)).toMatchObject({ parent: null, x: 0, y: 150 }));
		view.select([box]);
		view.nudge(10, 0);
		expect(at(view, a)).toEqual([0, 150]);
	});

	it("leaves a member in its group, and takes a whole group along", async () => {
		const { view, shape } = await setup();
		const box = shape(400, 100, { container: true, size: { w: 600, h: 400 } });
		const [a, b] = [shape(0, 0), shape(200, 0)];
		view.select([a, b]);
		view.group();
		const [group] = view.get().selected;
		drag(view, [a], { x: 450, y: 150 }, box)();
		expect(node(view, a)).toMatchObject({ parent: group, x: 450, y: 150 });
		expect(view.element(group!)).toMatchObject({ parent: null, x: 200, y: 0 });
		oneStep(view, drag(view, [group!], { x: 250, y: 150 }, box), () => {
			expect(view.element(group!)!.parent).toBe(box);
			expect([node(view, a), node(view, b)]).toMatchObject([
				{ parent: group, x: 700, y: 300 },
				{ parent: group, x: 450, y: 150 },
			]);
		});
	});

	it("moves what is in a dragged container only once", async () => {
		const { view, shape } = await setup();
		const box = shape(0, 0, { container: true });
		const a = shape(50, 50);
		drag(view, [box, a], { x: 100, y: 0 }, null)();
		expect(node(view, box)).toMatchObject({ x: 100, y: 0 });
		expect(node(view, a)).toMatchObject({ parent: box, x: 150, y: 50 });
	});
});

describe("copy and paste in a diagram", () => {
	it("takes lines between copied shapes along, and frees the end at a shape that is not copied", async () => {
		const { view, shape, line } = await setup();
		const [a, b, c] = [shape(0, 0), shape(300, 0), shape(600, 0)];
		const between = line(a, b);
		const out = line(b, c);
		const end = edge(view, out).points.at(-1)!;
		// The first line is not selected: it belongs to its two shapes.
		view.select([a, b, out]);
		const data = clipboard();
		expect(view.copy(data)).toBe(true);
		const known = new Set(view.page()!.elements.map((el) => el.id));
		const steps = view.undo.undoStack.length;
		await view.paste(data);
		expect(view.undo.undoStack).toHaveLength(steps + 1);
		const made = view.page()!.elements.filter((el) => !known.has(el.id));
		const nodes = made.filter((el) => el.type === "node");
		const lines = made.filter((el) => el.type === "edge");
		expect(nodes.map((el) => [el.x, el.y])).toEqual([
			[20, 20],
			[320, 20],
		]);
		expect(lines).toHaveLength(2);
		expect(lines[0]).toMatchObject({ from: { el: nodes[0]!.id }, to: { el: nodes[1]!.id } });
		expect(lines[1]).toMatchObject({ from: { el: nodes[1]!.id }, to: null, p2: { x: end.x + 20, y: end.y + 20 } });
		expect(edge(view, between)).toMatchObject({ from: { el: a }, to: { el: b } });
		await view.paste(data);
		expect(
			view
				.elements()
				.filter((el) => el.type === "node")
				.map((el) => [el.x, el.y]),
		).toEqual([
			[40, 40],
			[340, 40],
		]);
	});

	it("keeps the places in nested containers, also in another diagram", async () => {
		const { view, open, shape } = await setup();
		const outer = shape(100, 100, { container: true, size: { w: 600, h: 400 } });
		const inner = shape(200, 200, { container: true });
		shape(250, 250);
		view.select([outer]);
		const data = clipboard();
		view.copy(data);
		const other = await open("b");
		await other.paste(data);
		const [top, middle, leaf] = other.page()!.elements as NodeElement[];
		expect(other.get().selected).toEqual([top!.id]);
		expect([top, middle, leaf]).toMatchObject([
			{ parent: null, x: 100, y: 100, w: 600, h: 400 },
			{ parent: top!.id, x: 200, y: 200 },
			{ parent: middle!.id, x: 250, y: 250 },
		]);
		view.select([inner]);
		view.duplicate([inner], { x: 0, y: 300 });
		const [copy] = view.elements() as NodeElement[];
		expect(copy).toMatchObject({ x: 200, y: 500 });
		expect(view.page()!.elements.filter((el) => el.parent === copy!.id)).toMatchObject([{ x: 250, y: 550 }]);
	});

	it("moves the bends of copied lines along", async () => {
		const { view, shape, line } = await setup();
		const [a, b] = [shape(0, 0), shape(400, 0)];
		view.commit(new Map([[line(a, b), { bends: [{ x: 250, y: 200 }] }]]));
		view.duplicate([a, b], { x: 0, y: 500 });
		const copies = view.page()!.elements.filter((el): el is EdgeElement => el.type === "edge");
		expect(copies.map((el) => el.bends.map(({ x, y }) => [x, y]))).toEqual([[[250, 200]], [[250, 700]]]);
	});

	it("makes a text of pasted words", async () => {
		const { view } = await setup();
		const data = clipboard();
		data.setData("text/plain", "two\r\nlines");
		await view.paste(data);
		const [made] = view.elements() as NodeElement[];
		expect(made).toMatchObject({ shape: "text" });
		expect(plainText(made!.text)).toBe("two\nlines");
	});
});

describe("an empty text", () => {
	const leave: [string, (view: DiagramView, other: string) => void][] = [
		["editing ends", (view) => view.endEditing()],
		["something else is selected", (view, other) => view.select([other])],
		["another text is edited", (view, other) => view.edit({ id: other }, "all")],
		["a shape is inserted", (view) => void view.insertShape("rect", { x: 900, y: 900 })],
		["another page is opened", (view) => view.addPage()],
	];
	it.each(leave)("disappears when %s", async (_name, run) => {
		const { view, shape } = await setup();
		const other = shape(0, 0);
		const { pageId } = view.get();
		view.insertText(undefined, { x: 400, y: 400 });
		const { id } = view.get().editing!;
		expect(node(view, id).shape).toBe("text");
		run(view, other);
		const page = view.get().diagram!.pages.find((entry) => entry.id === pageId)!;
		expect(page.elements.map((el) => el.id)).not.toContain(id);
		expect(page.elements.map((el) => el.id)).toContain(other);
	});

	it("stays when it has words, and so does an empty shape of another kind", async () => {
		const { view, shape } = await setup();
		const a = shape(0, 0);
		view.edit({ id: a }, "all");
		view.endEditing();
		view.insertText(undefined, { x: 400, y: 400 });
		const { id } = view.get().editing!;
		view.run(() => view.textOf(id).insert(0, "words"));
		view.endEditing();
		expect(view.page()!.elements.map((el) => el.id)).toEqual([a, id]);
	});
});

describe("the history of a text without words", () => {
	const words = (view: DiagramView, id: string, text: string) => view.run(() => view.textOf(id).insert(0, text), true);
	const all = (view: DiagramView) => view.get().diagram!.pages.flatMap((page) => page.elements.map((el) => el.id));

	it("is empty: undo goes to the step before, and redo does not bring it back", async () => {
		const { view, shape } = await setup();
		const a = shape(0, 0);
		view.nudge(10, 0);
		const before = everything(view);
		const steps = view.undo.undoStack.length;
		view.insertText(undefined, { x: 400, y: 400 });
		view.endEditing();
		expect(everything(view)).toEqual(before);
		expect(view.undo.undoStack).toHaveLength(steps);
		view.undo.undo();
		expect(at(view, a)).toEqual([0, 0]);
		view.undo.redo();
		expect(everything(view)).toEqual(before);
		expect(view.get().canRedo).toBe(false);
	});

	it("is empty also when words were written and taken away, or undone", async () => {
		const { view, shape } = await setup();
		const a = shape(0, 0);
		const steps = view.undo.undoStack.length;
		view.insertText(undefined, { x: 400, y: 400 });
		const { id } = view.get().editing!;
		words(view, id, "ab");
		view.formatText({ bold: true });
		view.run(() => view.textOf(id).delete(0, 2));
		view.endEditing();
		expect(view.undo.undoStack).toHaveLength(steps);
		view.insertText(undefined, { x: 400, y: 400 });
		words(view, view.get().editing!.id, "ab");
		view.undo.undo();
		view.endEditing();
		expect(all(view)).toEqual([a]);
		expect(view.get()).toMatchObject({ canUndo: true, canRedo: false });
		view.undo.redo();
		expect(all(view)).toEqual([a]);
	});

	it("does not come back when undo took the text away while it was edited", async () => {
		const { view, shape } = await setup();
		const a = shape(0, 0);
		view.insertText(undefined, { x: 400, y: 400 });
		view.undo.undo();
		expect(view.get()).toMatchObject({ editing: null, canRedo: false });
		view.undo.redo();
		expect(all(view)).toEqual([a]);
	});

	it("keeps the steps of other elements that came in between", async () => {
		const { view, shape } = await setup();
		const a = shape(0, 0);
		const { pageId } = view.get();
		view.insertText(undefined, { x: 400, y: 400 });
		view.commit(new Map([[a, {}]]), { moved: { ids: [a], by: { x: 50, y: 0 } } });
		view.renamePage(pageId!, "Renamed");
		view.endEditing();
		expect(all(view)).toEqual([a]);
		expect([at(view, a), view.page()!.name]).toEqual([[50, 0], "Renamed"]);
		view.undo.undo();
		expect([at(view, a), view.page()!.name]).toEqual([[50, 0], "Page 1"]);
		view.undo.undo();
		expect(at(view, a)).toEqual([0, 0]);
		view.undo.undo();
		expect(all(view)).toEqual([]);
		for (let i = 0; i < 3; i += 1) view.undo.redo();
		expect(view.get().canRedo).toBe(false);
		expect([all(view), at(view, a), view.page()!.name]).toEqual([[a], [50, 0], "Renamed"]);
	});

	it("takes the line to it along when it was pulled out of another text", async () => {
		const { view } = await setup();
		view.insertText("words", { x: 60, y: 60 });
		const [a] = view.get().selected;
		const steps = view.undo.undoStack.length;
		view.extend(node(view, a!), { x: 400, y: 60 });
		view.endEditing();
		expect(all(view)).toEqual([a]);
		expect(view.undo.undoStack).toHaveLength(steps);
	});

	it("is kept for a text that had words before: undo brings them back", async () => {
		const { view } = await setup();
		view.insertText("words", { x: 60, y: 60 });
		const [id] = view.get().selected;
		view.edit({ id: id! }, "all");
		view.run(() => view.textOf(id!).delete(0, 5));
		view.endEditing();
		expect(all(view)).toEqual([]);
		view.undo.undo();
		view.undo.undo();
		expect(plainText(node(view, id!).text)).toBe("words");
	});
});

describe("the page and the view after undo and redo", () => {
	/** Three pages with a shape each, in a canvas of 1000 by 700. */
	async function three() {
		const base = await setup();
		const { view, shape } = base;
		view.resize({ w: 1000, h: 700 });
		const pages = [view.get().pageId!];
		const shapes = [shape(100, 100)];
		for (let i = 1; i < 3; i += 1) {
			view.addPage();
			pages.push(view.get().pageId!);
			shapes.push(shape(100, 100));
		}
		view.undo.clear();
		const at = () => [pages.indexOf(view.get().pageId!), view.get().selected.map((id) => shapes.indexOf(id))];
		const inView = (id: string) => {
			const [{ x, y, w, h }, { port }] = [node(view, id), view.get()];
			const [left, top] = [port.x + x * port.k, port.y + y * port.k];
			return left >= 0 && top >= 48 && left + w * port.k <= 1000 && top + h * port.k <= 700;
		};
		return { ...base, pages, shapes, at, inView };
	}

	it("belong to the change, also from an open text", async () => {
		const { view, pages, shapes, at, inView } = await three();
		for (const i of [0, 1]) {
			view.open(pages[i]!);
			view.select([shapes[i]!]);
			view.nudge(10, 0);
			view.undo.stopCapturing();
		}
		view.open(pages[2]!);
		view.edit({ id: shapes[2]! }, "all");
		for (const [way, i] of [
			["undo", 1],
			["undo", 0],
			["redo", 0],
			["redo", 1],
		] as const) {
			view.undo[way]();
			expect([at(), view.get().editing, inView(shapes[i]!)]).toEqual([[i, [i]], null, true]);
		}
	});

	it("stay in an open text for a step in it, and leave it for another shape", async () => {
		const { view, shape, shapes } = await three();
		const other = shape(400, 100);
		view.edit({ id: shapes[2]! }, "all");
		view.run(() => view.textOf(shapes[2]!).insert(0, "ab"));
		const { editing, port } = view.get();
		view.undo.undo();
		expect(view.get().editing).toBe(editing);
		view.undo.redo();
		view.select([other]);
		view.nudge(10, 0);
		view.edit({ id: shapes[2]! }, "all");
		view.undo.undo();
		expect(view.get()).toMatchObject({ editing: null, selected: [other] });
		expect(view.get().port).toBe(port);
	});

	it("bring a shape into view that is far outside, and the place of one that is taken away", async () => {
		const { view, shape, inView } = await three();
		const far = shape(6000, 4000);
		view.nudge(10, 0);
		view.zoom(1);
		view.reveal({ x: 0, y: 0, w: 300, h: 300 });
		expect(inView(far)).toBe(false);
		const place = node(view, far);
		view.undo.undo();
		expect([inView(far), view.get().port.k]).toEqual([true, 1]);
		const { port } = view.get();
		// Now it can be seen, and nothing moves.
		view.undo.redo();
		expect(view.get().port).toBe(port);
		view.undo.undo();
		view.reveal({ x: 0, y: 0, w: 300, h: 300 });
		view.undo.undo();
		expect(view.element(far)).toBeUndefined();
		const now = view.get().port;
		expect(now.x + place.x).toBeGreaterThan(0);
		expect(now.x + place.x).toBeLessThan(1000);
		expect(now.y + place.y).toBeGreaterThan(0);
		expect(now.y + place.y).toBeLessThan(700);
	});

	it("do not fit a page anew that has just been opened", async () => {
		const { view, shape, pages } = await three();
		shape(3000, 100);
		view.nudge(10, 0);
		view.open(pages[0]!);
		view.open(pages[2]!);
		const { port } = view.get();
		view.undo.undo();
		view.undo.undo();
		expect(view.get().port).toBe(port);
	});

	it("are the page where one was added, and the neighbour of one that is deleted again", async () => {
		const { view, pages, shapes, at, inView } = await three();
		view.open(pages[0]!);
		view.addPage();
		view.open(pages[2]!);
		view.undo.undo();
		expect([at(), inView(shapes[0]!)]).toEqual([[0, []], true]);
		view.undo.clear();
		view.deletePage(pages[1]!);
		view.open(pages[2]!);
		view.undo.undo();
		expect([at(), inView(shapes[1]!)]).toEqual([[1, []], true]);
	});

	it("keep redo when a text is left that the steps have emptied", async () => {
		const { view, pages, shapes, at } = await three();
		view.open(pages[0]!);
		view.select([shapes[0]!]);
		view.nudge(10, 0);
		view.open(pages[2]!);
		view.insertText("", { x: 500, y: 500 });
		const text = view.get().selected[0]!;
		// As if somebody else had made it: only the step on the first page is left.
		view.undo.undoStack.length = 1;
		view.edit({ id: text }, "all");
		view.undo.undo();
		expect([at(), view.get().canRedo]).toEqual([[0, [0]], true]);
		view.undo.redo();
		expect(node(view, shapes[0]!).x).toBe(110);
	});

	it("forget a fresh text without words also when undo leaves it", async () => {
		const { view, pages, shapes, at } = await three();
		view.insertText(undefined, { x: 500, y: 500 });
		const { id } = view.get().editing!;
		view.run(() => view.renamePage(pages[0]!, "First"));
		view.undo.undo();
		expect([at(), view.get().editing, view.get().canUndo]).toEqual([[0, []], null, false]);
		expect(view.get().diagram!.pages[2]!.elements.map((el) => el.id)).toEqual([shapes[2]]);
		view.undo.redo();
		expect(view.get().diagram!.pages.flatMap((page) => page.elements.map((el) => el.id))).not.toContain(id);
	});
});
