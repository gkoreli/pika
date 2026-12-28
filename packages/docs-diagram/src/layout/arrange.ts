import { type Box, isEmptyRich, layoutText, overlaps, unionBounds } from "@pika/docs-canvas";
import type { DiagramTheme } from "../model/themes.ts";
import type { NodeElement, Page } from "../model/types.ts";
import { layoutLabel, textBox } from "../render/page.ts";
import { NAME } from "../render/shape.ts";
import { type Item, layered, type Link, type Rules } from "./layered.ts";

export type Flow = "down" | "right";
/** Wishes about where things stand, kept with the page and honoured by every automatic layout. */
export interface Hint {
	kind: "left_of" | "above" | "same_row" | "same_column";
	ids: string[];
}
export interface LayoutOptions {
	flow?: Flow;
	tree?: boolean;
	/** Only these, with what is in them. Everything else stays. */
	ids?: readonly string[];
	hints?: readonly Hint[];
	/** Move also what was placed by hand. */
	pinned?: boolean;
}

export const PAD = 20;
const TITLE = 26;
const MATHS = { maths: true };

/** Size that a shape needs for its text. Words stay whole. */
export function sizeFor(node: NodeElement, theme: DiagramTheme): { w: number; h: number } {
	if (node.shape === "actor" || (node.shape === "icon" && !isEmptyRich(node.text))) {
		const name = layoutText(node.text, { w: 10_000, h: 100 }, { ...node.style, align: "left" }, theme, MATHS);
		return { w: Math.max(48, Math.ceil(name.width + 2 * node.style.inset + 4)), h: (node.shape === "icon" ? 40 : 64) + NAME };
	}
	if (node.shape === "icon") return { w: 40, h: 40 };
	if (node.shape === "image") return { w: node.w, h: node.h };
	const least = node.shape === "text" ? { w: 20, h: 16 } : { w: 96, h: 44 };
	if (isEmptyRich(node.text)) return { w: Math.max(least.w, 120), h: Math.max(least.h, 60) };
	const { inset } = node.style;
	const fits = (w: number, h: number): boolean => {
		const box = textBox({ ...node, w, h });
		const layout = layoutText(node.text, box, node.style, theme, MATHS);
		return (
			layout.overflowX === 0 && layout.overflowY === 0 && !layout.lines.some((line, i) => cut(node, line.end, layout.lines[i + 1]?.start))
		);
	};
	const free = layoutText(node.text, { w: 10_000, h: 10_000 }, { ...node.style, align: "left", vAlign: "top" }, theme, MATHS);
	const wish = Math.max(least.w, Math.min(180, free.width + 2 * inset + 12));
	for (let w = wish; w < 1200; w += 12) {
		const text = layoutText(
			node.text,
			{ w: Math.max(1, textBox({ ...node, w, h: 60 }).w), h: 10_000 },
			{ ...node.style, vAlign: "top" },
			theme,
			MATHS,
		);
		for (let h = Math.max(least.h, text.height + 2 * inset); h < Math.max(120, w * 1.2); h += 6)
			if (fits(w, h)) return { w: Math.ceil(w), h: Math.ceil(h) };
	}
	return { w: Math.ceil(free.width + 2 * inset + 40), h: Math.ceil(free.height * 3 + 2 * inset) };
}
const plain = (node: NodeElement): string => node.text.map((para) => para.runs.map((run) => run.text).join("")).join("\n");
/** Whether a line ends inside of a word. */
function cut(node: NodeElement, end: number, next: number | undefined): boolean {
	const text = plain(node);
	return (
		next === end &&
		/[\p{L}\p{N}]/u.test(text[end - 1] ?? "") &&
		/[\p{L}\p{N}]/u.test(text[end] ?? "") &&
		!/[\u2e80-\uffff]/.test(text[end]!)
	);
}

/** The nearest place where a box overlaps nothing. */
export function freePlace(box: Box, taken: readonly Box[], gap = 24): Box {
	const clear = (b: Box): boolean =>
		!taken.some((other) => overlaps({ x: b.x - gap, y: b.y - gap, w: b.w + 2 * gap, h: b.h + 2 * gap }, other));
	if (clear(box)) return box;
	// Beside every obstacle there are four places worth a try; one beside a pair of them needs both coordinates.
	const xs = [box.x, ...taken.flatMap((b) => [b.x - box.w - gap, b.x + b.w + gap])];
	const ys = [box.y, ...taken.flatMap((b) => [b.y - box.h - gap, b.y + b.h + gap])];
	let best: Box | null = null;
	let least = Number.POSITIVE_INFINITY;
	for (const x of xs)
		for (const y of ys) {
			const distance = Math.hypot(x - box.x, y - box.y);
			if (distance < least && clear({ ...box, x, y })) {
				best = { ...box, x, y };
				least = distance;
			}
		}
	return best!;
}

/** New boxes of nodes, absolute, for a page or part of it. Containers grow or shrink around what is in them. */
export function arrangePage(page: Page, theme: DiagramTheme, options: LayoutOptions = {}): Map<string, Box> {
	const { flow = "down", hints = [] } = options;
	const byId = new Map(page.elements.map((el) => [el.id, el]));
	const nodes = page.elements.filter((el) => el.type === "node");
	/** Container of a node. Groups do not count: their members are laid out one by one. */
	const holder = (id: string): string | null => {
		for (let up = byId.get(id)?.parent ?? null; up !== null; up = byId.get(up)?.parent ?? null)
			if (byId.get(up)?.type === "node") return up;
		return null;
	};
	const inside = new Map<string | null, NodeElement[]>();
	for (const node of nodes) inside.set(holder(node.id), [...(inside.get(holder(node.id)) ?? []), node]);
	const path = (id: string): (string | null)[] => {
		const out: (string | null)[] = [];
		for (let at: string | null = id; at !== null; at = holder(at)) out.unshift(at);
		return [null, ...out];
	};
	const chosen = options.ids ? new Set(options.ids) : null;
	const isChosen = (id: string): boolean => {
		if (!chosen) return true;
		for (let at: string | null = id; at !== null; at = byId.get(at)?.parent ?? null) if (chosen.has(at)) return true;
		return false;
	};
	const stays = (node: NodeElement): boolean => (node.pinned && !options.pinned) || !isChosen(node.id);

	/** Every line, on the level where its two ends first stand apart. */
	const links = new Map<string | null, Link[]>();
	const lift = (a: string, b: string): { level: string | null; from: string; to: string } | null => {
		const [p, q] = [path(a), path(b)];
		let i = 0;
		while (i < p.length && i < q.length && p[i] === q[i]) i += 1;
		const [from, to] = [p[i], q[i]];
		return from != null && to != null ? { level: p[i - 1]!, from, to } : null;
	};
	for (const el of page.elements) {
		if (el.type !== "edge" || !el.from || !el.to || byId.get(el.from.el)?.type !== "node" || byId.get(el.to.el)?.type !== "node") continue;
		const at = lift(el.from.el, el.to.el);
		if (!at) continue;
		const label = layoutLabel(
			// The room that is kept is for the label as it is wished, not as it was squeezed into the room there was.
			el.points.length > 1
				? { ...el, label: undefined }
				: {
						...el,
						points: [
							{ x: 0, y: 0 },
							{ x: 1, y: 0 },
						],
					},
			theme,
		);
		links.set(at.level, [
			...(links.get(at.level) ?? []),
			{ from: at.from, to: at.to, ...(label ? { label: flow === "down" ? label.box.h : label.box.w } : {}) },
		]);
	}
	const rulesOf = (level: string | null): Rules => {
		const rules = {
			sameLayer: [] as string[][],
			inLine: [] as string[][],
			before: [] as [string, string][],
			beside: [] as [string, string][],
		};
		for (const { kind, ids } of hints) {
			const pairs = ids
				.slice(1)
				.flatMap((id, i) => (byId.has(id) && byId.has(ids[i]!) ? (lift(ids[i]!, id) ?? []) : []))
				.filter((pair) => pair.level === level);
			for (const { from, to } of pairs) {
				if (kind === "same_row" || kind === "same_column") {
					if ((kind === "same_row") === (flow === "down")) rules.sameLayer.push([from, to]);
					else {
						// Two things on one line along the flow need two layers. The first named comes first.
						rules.inLine.push([from, to]);
						rules.before.push([from, to]);
					}
				} else if ((kind === "above") === (flow === "down")) rules.before.push([from, to]);
				else rules.beside.push([from, to]);
			}
		}
		return { ...rules, tree: options.tree };
	};

	/** Places what is on one level, with its corner at 0,0, and the boxes of everything deeper relative to its holder. */
	const local = new Map<string, Box>();
	const sizes = new Map<string, { w: number; h: number }>();
	const level = (id: string | null): { w: number; h: number } => {
		const list = inside.get(id) ?? [];
		for (const node of list) {
			const size = node.container && inside.has(node.id) ? level(node.id) : { w: node.w, h: node.h };
			// A container that stays where the owner put it may still have to grow.
			sizes.set(node.id, stays(node) && node.container ? { w: Math.max(size.w, node.w), h: Math.max(size.h, node.h) } : size);
		}
		const items = list.map((node): Item => {
			const { w, h } = sizes.get(node.id)!;
			return { id: node.id, du: flow === "down" ? h : w, dv: flow === "down" ? w : h };
		});
		const boxes = place(items, links.get(id) ?? [], rulesOf(id), flow);
		const fixed = list.filter(stays);
		if (fixed.length > 0) {
			// The ideal figure is laid over what stays, and the rest goes to the nearest place that is free there.
			const corner = id === null ? { x: 0, y: 0 } : (byId.get(id) as NodeElement);
			const median = (values: number[]): number => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
			const dx = median(fixed.map((node) => node.x - corner.x - boxes.get(node.id)!.x));
			const dy = median(fixed.map((node) => node.y - corner.y - boxes.get(node.id)!.y));
			const taken = fixed.map((node): Box => ({ x: node.x - corner.x, y: node.y - corner.y, ...sizes.get(node.id)! }));
			fixed.forEach((node, i) => boxes.set(node.id, taken[i]!));
			for (const node of list) {
				if (fixed.includes(node)) continue;
				const wish = boxes.get(node.id)!;
				const found = freePlace({ ...wish, x: wish.x + dx, y: wish.y + dy }, taken);
				boxes.set(node.id, found);
				taken.push(found);
			}
		}
		const frame = unionBounds([...boxes.values()]);
		const title = id !== null && !isEmptyRich((byId.get(id) as NodeElement).text) ? TITLE : 0;
		// Inside of a container that has fixed contents the corner stays, elsewhere the contents move to the padding.
		const [ox, oy] = fixed.length > 0 ? [0, 0] : [PAD - frame.x, PAD + title - frame.y];
		for (const [key, box] of boxes) local.set(key, { ...box, x: box.x + ox, y: box.y + oy });
		return { w: Math.max(frame.x + frame.w + ox + PAD, 96), h: Math.max(frame.y + frame.h + oy + PAD, 44) };
	};
	level(null);

	const out = new Map<string, Box>();
	const settle = (id: string | null, x: number, y: number): void => {
		for (const node of inside.get(id) ?? []) {
			const box = local.get(node.id)!;
			const at = { ...box, x: Math.round(x + box.x), y: Math.round(y + box.y) };
			if (!stays(node) || node.container) out.set(node.id, at);
			settle(node.id, at.x, at.y);
		}
	};
	// The figure keeps its corner on the page, so that a new layout does not jump out of view.
	const top = (inside.get(null) ?? []).filter((node) => !stays(node));
	const before = unionBounds(top);
	const after = unionBounds(top.map((node) => local.get(node.id)!));
	const still = top.length === (inside.get(null) ?? []).length;
	settle(null, still ? before.x - after.x : 0, still ? before.y - after.y : 0);
	return out;
}

/** Lays out each connected part by itself and puts the parts side by side, the single things in rows at the end. */
function place(items: readonly Item[], links: readonly Link[], rules: Rules, flow: Flow): Map<string, Box> {
	const group = new Map(items.map((item) => [item.id, item.id]));
	const root = (id: string): string => (group.get(id) === id ? id : root(group.get(id)!));
	const ties = [
		...links.map((link) => [link.from, link.to]),
		...(rules.sameLayer ?? []),
		...(rules.inLine ?? []),
		...(rules.before ?? []),
		...(rules.beside ?? []),
	];
	for (const ids of ties) for (const id of ids.slice(1)) group.set(root(id), root(ids[0]!));
	const parts = new Map<string, Item[]>();
	for (const item of items) parts.set(root(item.id), [...(parts.get(root(item.id)) ?? []), item]);
	const singles = [...parts.values()].filter((part) => part.length === 1).flat();
	const out = new Map<string, Box>();
	const box = (item: Item, u: number, v: number): Box =>
		flow === "down"
			? { x: v - item.dv / 2, y: u - item.du / 2, w: item.dv, h: item.du }
			: { x: u - item.du / 2, y: v - item.dv / 2, w: item.du, h: item.dv };
	let v = 0;
	for (const part of parts.values()) {
		if (part.length === 1) continue;
		const ids = new Set(part.map((item) => item.id));
		const places = layered(
			part,
			links.filter((link) => ids.has(link.from)),
			rules,
		);
		const spans = part.map((item) => ({ item, ...places.get(item.id)! }));
		const lowV = Math.min(...spans.map((s) => s.v - s.item.dv / 2));
		const lowU = Math.min(...spans.map((s) => s.u - s.item.du / 2));
		for (const s of spans) out.set(s.item.id, box(s.item, s.u - lowU, v + s.v - lowV));
		v += Math.max(...spans.map((s) => s.v + s.item.dv / 2)) - lowV + 48;
	}
	if (singles.length > 0) {
		const columns = Math.ceil(Math.sqrt(singles.length * (parts.size === singles.length ? 1.6 : 1)));
		let u = 0;
		for (let i = 0; i < singles.length; i += columns) {
			const row = singles.slice(i, i + columns);
			let at = v;
			for (const item of row) {
				out.set(item.id, box(item, u + item.du / 2, at + item.dv / 2));
				at += item.dv + 32;
			}
			u += Math.max(...row.map((item) => item.du)) + 32;
		}
	}
	return out;
}
