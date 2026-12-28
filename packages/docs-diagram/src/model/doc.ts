import {
	bounds,
	byOrder,
	COLOR_TOKENS,
	type Dash,
	isHex,
	readRich,
	type RichText,
	type TextStyle,
	unionBounds,
	type YMap,
} from "@pika/docs-canvas";
import * as Y from "yjs";
import { placeLabels } from "../render/labels.ts";
import { wordsOf } from "../render/page.ts";
import { connect } from "../route/connect.ts";
import { type DiagramTheme, THEMES, themeById } from "./themes.ts";
import { type Bend, type Diagram, type DiagramElement, HEADS, type NodeElement, type Page, ROUTES, SHAPES } from "./types.ts";

/**
 * How a diagram is stored. Root map "diagram":
 *   theme: id of a theme
 *   pages: Y.Map<id, Y.Map { order, name, els: Y.Map<id, Y.Map> }>
 * An element is a flat Y.Map, so that each field merges on its own. `pos` of a node is measured from the corner of the
 * nearest container it is in: moving a container is one write, and whatever somebody puts into it meanwhile moves too.
 * A line keeps the places of its ends (`p1`, `p2`) beside what they are attached to. They count when that is gone.
 */

export const contentOf = (doc: Y.Doc): YMap => doc.getMap("diagram");
export function pagesOf(content: YMap): Y.Map<YMap> {
	const pages = content.get("pages");
	if (!pages) throw new Error('Not a diagram: "pages" is missing');
	return pages;
}
export const elsOf = (page: YMap): Y.Map<YMap> => page.get("els");

export function findPage(content: YMap, id: string): YMap {
	const page = pagesOf(content).get(id);
	if (!page) throw new Error(`No page "${id}"`);
	return page;
}
export function findElement(content: YMap, id: string): { pageId: string; page: YMap; el: YMap } {
	for (const [pageId, page] of pagesOf(content)) {
		const el = elsOf(page).get(id);
		if (el) return { pageId, page, el };
	}
	throw new Error(`No element "${id}"`);
}

const rich = (value: unknown): RichText => (value instanceof Y.Text ? readRich(value) : [{ runs: [], attrs: {} }]);
const none = (value: string | undefined, fallback: string): string | null => ((value ?? fallback) === "none" ? null : (value ?? fallback));

const STYLE_KEYS = ["font", "color", "bold", "italic", "align", "vAlign", "lineHeight", "gap", "list", "inset"] as const;

function textStyle(el: YMap, theme: DiagramTheme, defaults: Partial<TextStyle>): TextStyle {
	const style: TextStyle = {
		font: "body",
		size: theme.sizes.body,
		color: "text",
		bold: false,
		italic: false,
		align: "center",
		vAlign: "middle",
		lineHeight: 1.2,
		gap: 0.2,
		list: null,
		inset: 6,
		...defaults,
	};
	for (const key of STYLE_KEYS) if (el.get(key) !== undefined) Object.assign(style, { [key]: el.get(key) });
	style.size = el.get("fontSize") ?? style.size;
	return style;
}

/** One element by itself: its place is still the one inside of what holds it, and a group has no box yet. */
export function readElement(id: string, el: YMap, theme: DiagramTheme): DiagramElement {
	const base = { id, order: el.get("order") as string, parent: (el.get("parent") as string | undefined) ?? null };
	const type = el.get("type") as DiagramElement["type"];
	const dash = (el.get("dash") as Dash | undefined) ?? "solid";
	if (type === "group") return { ...base, type, x: 0, y: 0, w: 0, h: 0 };
	if (type === "node") {
		const [x, y] = (el.get("pos") as [number, number] | undefined) ?? [0, 0];
		const [w, h] = (el.get("size") as [number, number] | undefined) ?? [120, 60];
		const shape = el.get("shape") ?? "rect";
		const container = el.get("container") ?? false;
		const look = container ? theme.container : theme.node;
		const bare = shape === "text" || shape === "image" || shape === "icon";
		const fill = none(el.get("fill"), bare || shape === "bracket" ? "none" : look.fill);
		return {
			...base,
			type,
			shape,
			x,
			y,
			w,
			h,
			rot: el.get("rot") ?? 0,
			container,
			pinned: el.get("pinned") ?? false,
			fill,
			stroke: none(el.get("stroke"), bare ? "none" : look.stroke),
			strokeWidth: el.get("strokeWidth") ?? look.strokeWidth,
			dash,
			opacity: el.get("opacity") ?? 1,
			asset: el.get("asset") ?? null,
			icon: el.get("icon") ?? null,
			alt: el.get("alt") ?? "",
			style: textStyle(el, theme, {
				...(container ? { vAlign: "top", bold: true } : {}),
				...(shape === "actor" || shape === "icon" ? { vAlign: "top", inset: 2 } : {}),
				...(shape === "bracket" ? { align: "left" } : {}),
				...(fill?.startsWith("accent") ? { color: "onAccent" } : {}),
			}),
			text: rich(el.get("text")),
		};
	}
	if (type !== "edge") throw new Error(`Element "${id}" has the unknown type "${String(type)}"`);
	const point = (key: string, fallback: [number, number]) => {
		const [x, y] = (el.get(key) as [number, number] | undefined) ?? fallback;
		return { x, y };
	};
	return {
		...base,
		type,
		from: el.get("from") ?? null,
		to: el.get("to") ?? null,
		p1: point("p1", [0, 0]),
		p2: point("p2", [100, 0]),
		route: el.get("route") ?? "elbow",
		bends: [...((el.get("bends") as YMap | undefined) ?? [])]
			.map(([key, value]) => ({ id: key, ...(value as Omit<Bend, "id">) }))
			.sort(byOrder),
		stroke: el.get("stroke") ?? theme.edge.stroke,
		strokeWidth: el.get("strokeWidth") ?? theme.edge.strokeWidth,
		dash,
		startHead: el.get("startHead") ?? "none",
		endHead: el.get("endHead") ?? "arrow",
		labelAt: el.get("labelAt") ?? 0.5,
		labelOff: el.get("labelOff") ?? 0,
		style: textStyle(el, theme, { size: theme.sizes.caption, inset: 2 }),
		text: rich(el.get("text")),
		points: [],
		blocked: false,
	};
}

/** Parents that do not hold: missing ones, lines, and rings that two people can make at once by putting two groups into each other. */
export function repairParents(
	elements: readonly { id: string; type: DiagramElement["type"]; container?: boolean; parent: string | null }[],
): void {
	const byId = new Map(elements.map((el) => [el.id, el]));
	for (const el of elements) {
		const seen = new Set([el.id]);
		for (let up = el.parent; up !== null; up = byId.get(up)?.parent ?? null) {
			const parent = byId.get(up);
			if (seen.has(up) || !parent || parent.type === "edge" || (parent.type === "node" && !parent.container)) {
				el.parent = null;
				break;
			}
			seen.add(up);
		}
	}
}

/** Boxes of groups, the course of all lines, of the given ones, or of none, and with lines the places of all labels. The editor calls it again on copies while something is dragged. */
export function settle(elements: readonly DiagramElement[], theme: DiagramTheme, lines: boolean | ReadonlySet<string> = true): void {
	const depth = (el: DiagramElement): number => (el.parent === null ? 0 : 1 + depth(byId.get(el.parent)!));
	const byId = new Map(elements.map((el) => [el.id, el]));
	const members = new Map<string, Exclude<DiagramElement, { type: "edge" }>[]>();
	for (const el of elements) if (el.type === "group") members.set(el.id, []);
	for (const el of elements) if (el.parent !== null && el.type !== "edge") members.get(el.parent)?.push(el);
	for (const group of elements.filter((el) => el.type === "group").sort((a, b) => depth(b) - depth(a))) {
		const boxes = members.get(group.id)!.map((el) => (el.type === "node" ? bounds(el) : el));
		const { x, y, w, h } = unionBounds(boxes);
		Object.assign(group, { x, y, w, h });
	}
	if (!lines) return;
	const titles = elements.flatMap((el) => {
		const words = el.type === "node" && el.container && el.rot === 0 ? wordsOf(el, theme) : null;
		return words ? [[el.id, words] as const] : [];
	});
	connect(elements, new Map(titles), lines === true ? undefined : lines);
	placeLabels(elements, theme);
}

/** Without `lines` the course of the lines is left out, which is most of the work and which most edits do not need. */
export function readPage(id: string, page: YMap, theme: DiagramTheme, lines = true): Page {
	const elements = [...elsOf(page)].map(([key, el]) => readElement(key, el, theme)).sort(byOrder);
	repairParents(elements);
	const byId = new Map(elements.map((el) => [el.id, el]));
	const placed = new Map<string, { x: number; y: number }>();
	/** Corner that the stored place of something inside of `parent` is measured from. */
	const origin = (parent: string | null): { x: number; y: number } => {
		const el = parent === null ? undefined : byId.get(parent);
		if (!el) return { x: 0, y: 0 };
		if (el.type !== "node") return origin(el.parent);
		let found = placed.get(el.id);
		if (!found) {
			const up = origin(el.parent);
			found = { x: up.x + el.x, y: up.y + el.y };
			placed.set(el.id, found);
		}
		return found;
	};
	const corners = new Map(elements.flatMap((el) => (el.type === "node" ? [[el.id, origin(el.parent)] as const] : [])));
	for (const el of elements)
		if (el.type === "node") placed.set(el.id, { x: el.x + corners.get(el.id)!.x, y: el.y + corners.get(el.id)!.y });
	for (const el of elements) if (el.type === "node") Object.assign(el, placed.get(el.id));
	// A container lies below what is in it, whoever moved it to the front.
	const rank = new Map<string, DiagramElement[]>();
	for (const el of elements) {
		const list = rank.get(el.parent ?? "");
		if (list) list.push(el);
		else rank.set(el.parent ?? "", [el]);
	}
	const stack = (parent: string): DiagramElement[] => (rank.get(parent) ?? []).flatMap((el) => [el, ...stack(el.id)]);
	const sorted = stack("");
	settle(sorted, theme, lines);
	return { id, order: page.get("order"), name: page.get("name") ?? "", elements: sorted };
}

export const readTheme = (content: YMap): DiagramTheme => themeById(content.get("theme") ?? THEMES[0]!.id);

export function readDiagram(doc: Y.Doc, lines = true): Diagram {
	const content = contentOf(doc);
	const theme = readTheme(content);
	return { theme, pages: [...pagesOf(content)].map(([id, page]) => readPage(id, page, theme, lines)).sort(byOrder) };
}

/** Keeps a `Diagram` up to date with a live document. Pages nobody touched keep their identity. */
export class DiagramReader {
	diagram: Diagram;
	readonly #doc: Y.Doc;
	readonly #listeners = new Set<() => void>();
	readonly #observer: (events: Y.YEvent<any>[]) => void;

	constructor(doc: Y.Doc) {
		this.#doc = doc;
		this.diagram = readDiagram(doc);
		this.#observer = (events) => {
			this.diagram = this.#next(events);
			for (const listener of this.#listeners) listener();
		};
		contentOf(doc).observeDeep(this.#observer);
	}

	#next(events: Y.YEvent<any>[]): Diagram {
		const touched = new Set<string>();
		for (const event of events) {
			if (event.path[0] !== "pages") return readDiagram(this.#doc);
			if (event.path.length > 1) touched.add(String(event.path[1]));
			else for (const key of event.changes.keys.keys()) touched.add(key);
		}
		const map = pagesOf(contentOf(this.#doc));
		const pages = this.diagram.pages.filter((page) => !touched.has(page.id));
		for (const id of touched) {
			const page = map.get(id);
			if (page) pages.push(readPage(id, page, this.diagram.theme));
		}
		return { theme: this.diagram.theme, pages: pages.sort(byOrder) };
	}

	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};

	destroy(): void {
		contentOf(this.#doc).unobserveDeep(this.#observer);
		this.#listeners.clear();
	}
}

/** Everything that breaks a rule of the model. An empty list means that every reader can draw it. */
export function validateDiagram(doc: Y.Doc): string[] {
	let diagram: Diagram;
	try {
		diagram = readDiagram(doc);
	} catch (error) {
		return [error instanceof Error ? error.message : String(error)];
	}
	const out: string[] = [];
	const color = (value: string | null): boolean => value === null || isHex(value) || COLOR_TOKENS.includes(value as never);
	for (const el of diagram.pages.flatMap((page) => page.elements)) {
		const bad = (message: string) => out.push(`${el.id}: ${message}`);
		if (typeof el.order !== "string") bad("the order is missing");
		if (el.type === "group") continue;
		if (!color(el.stroke) || !color(el.style.color) || (el.type === "node" && !color(el.fill))) bad("a colour is not known");
		if (el.type === "node") {
			if (![el.x, el.y, el.w, el.h, el.rot].every(Number.isFinite) || el.w <= 0 || el.h <= 0) bad("the place or size is not valid");
			if (!SHAPES.includes(el.shape)) bad(`unknown shape "${el.shape}"`);
		} else {
			if (!el.points.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y))) bad("the line has no valid course");
			if (!ROUTES.includes(el.route)) bad(`unknown route "${el.route}"`);
			if (!HEADS.includes(el.startHead) || !HEADS.includes(el.endHead)) bad("unknown arrow head");
		}
	}
	return out;
}

export const nodesOf = (page: Page): NodeElement[] => page.elements.filter((el) => el.type === "node");
