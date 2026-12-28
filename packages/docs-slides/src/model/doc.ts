import {
	bounds,
	byOrder,
	type Color,
	COLOR_TOKENS,
	FONT_FAMILIES,
	FONT_ROLES,
	isHex,
	plainText,
	readRich,
	type RichText,
	type TextStyle,
	type Theme,
	unionBounds,
	type YMap,
} from "@pika/docs-canvas";

export type { YMap } from "@pika/docs-canvas";
import * as Y from "yjs";
import type {
	ChartElement,
	Deck,
	Layout,
	LineElement,
	LineEnd,
	Placeholder,
	Problem,
	Side,
	Slide,
	SlideElement,
	TableElement,
} from "./types.ts";
import { CHART_KINDS, SHAPES } from "./types.ts";

/**
 * How a deck is stored. Root map "content":
 *   size: [w, h]
 *   theme: Y.Map, one flat key per value ("color.bg", "font.body", "size.title"), so that two edits of a theme merge
 *   layouts: Y.Map<id, Layout>
 *   slides: Y.Map<id, Y.Map { order, layout, bg, notes: Y.Text, els: Y.Map<id, Y.Map> }>
 * An element is a flat Y.Map: each field merges on its own. `pos` and `size` are pairs and change as a whole. Order is a
 * string key on the slide or element (see order.ts), so moving something never deletes and re-creates it, and an edit
 * made meanwhile inside it survives. What a table or chart holds is in maps inside of the element. One of them, cellFills:
 * Y.Map<"row:col", Color | "none">, is missing in tables that are older than it.
 */

export const contentOf = (doc: Y.Doc): YMap => doc.getMap("content");
export const slidesOf = (content: YMap): Y.Map<YMap> => required(content, "slides");
export const elsOf = (slide: YMap): Y.Map<YMap> => required(slide, "els");

function required(map: YMap, key: string): any {
	const value = map.get(key);
	if (value === undefined) throw new Error(`Not a slide deck: "${key}" is missing`);
	return value;
}

export function findSlide(content: YMap, id: string): YMap {
	const slide = slidesOf(content).get(id);
	if (!slide) throw new Error(`No slide "${id}"`);
	return slide;
}

export function findElement(content: YMap, id: string): { slideId: string; slide: YMap; el: YMap } {
	for (const [slideId, slide] of slidesOf(content)) {
		const el = elsOf(slide).get(id);
		if (el) return { slideId, slide, el };
	}
	throw new Error(`No element "${id}"`);
}

export function readTheme(content: YMap): Theme {
	const map = required(content, "theme") as YMap;
	const theme = { id: map.get("id"), name: map.get("name"), colors: {}, fonts: {}, sizes: {} } as Theme;
	for (const [key, value] of map) {
		const [group, name] = key.split(".");
		if (name === undefined) continue;
		if (group === "color") theme.colors[name as keyof Theme["colors"]] = value;
		else if (group === "font") theme.fonts[name as keyof Theme["fonts"]] = value;
		else if (group === "size") theme.sizes[name as keyof Theme["sizes"]] = value;
	}
	return theme;
}

export function themeEntries(theme: Theme): [string, unknown][] {
	return [
		["id", theme.id],
		["name", theme.name],
		...Object.entries(theme.colors).map(([key, value]): [string, unknown] => [`color.${key}`, value]),
		...Object.entries(theme.fonts).map(([key, value]): [string, unknown] => [`font.${key}`, value]),
		...Object.entries(theme.sizes).map(([key, value]): [string, unknown] => [`size.${key}`, value]),
	];
}

export function readLayouts(content: YMap): Record<string, Layout> {
	return Object.fromEntries((required(content, "layouts") as YMap).entries()) as Record<string, Layout>;
}

const TEXT_DEFAULTS: TextStyle = {
	font: "body",
	size: 18,
	color: "text",
	bold: false,
	italic: false,
	align: "left",
	vAlign: "top",
	lineHeight: 1.3,
	gap: 0.3,
	list: null,
	inset: 8,
};

function textStyle(el: YMap, ph: Placeholder | undefined, theme: Theme, defaults: Partial<TextStyle>): TextStyle {
	const { size, ...rest } = ph?.style ?? {};
	const style = { ...TEXT_DEFAULTS, ...defaults, ...rest };
	if (size !== undefined) style.size = typeof size === "number" ? size : theme.sizes[size];
	for (const key of Object.keys(TEXT_DEFAULTS) as (keyof TextStyle)[]) {
		const own = el.get(key === "size" ? "fontSize" : key);
		if (own !== undefined) (style as Record<string, unknown>)[key] = own;
	}
	return style;
}

const rich = (value: unknown): RichText => (value instanceof Y.Text ? readRich(value) : [{ runs: [], attrs: {} }]);

/** Text on this fill reads best in this colour, when the element does not set one. */
export const inkOn = (fill: Color | null): Color => (fill?.startsWith("accent") ? "onAccent" : "text");

/** The fills that are stored for cells. A client that does not know the field pastes it as a plain object. */
export function storedFills(table: YMap): Record<string, Color> {
	const fills = table.get("cellFills") as Y.Map<Color> | Record<string, Color> | undefined;
	return fills instanceof Y.Map ? Object.fromEntries(fills) : (fills ?? {});
}

export function sidePoint(box: { x: number; y: number; w: number; h: number; rot: number }, side: Side): [number, number] {
	const cx = box.x + box.w / 2;
	const cy = box.y + box.h / 2;
	const dx = side === "left" ? -box.w / 2 : side === "right" ? box.w / 2 : 0;
	const dy = side === "top" ? -box.h / 2 : side === "bottom" ? box.h / 2 : 0;
	const a = (box.rot * Math.PI) / 180;
	return [cx + dx * Math.cos(a) - dy * Math.sin(a), cy + dx * Math.sin(a) + dy * Math.cos(a)];
}

/** Placeholder that an element takes its place and look from. `own` is the one of the slide's layout. */
function placeholderOf(
	el: YMap,
	layout: Layout | undefined,
	layouts: Record<string, Layout>,
): { own: Placeholder | undefined; ph: Placeholder | undefined } {
	const find = (from: Layout | undefined) => from?.placeholders.find((entry) => entry.id === el.get("ph"));
	const own = find(layout);
	// Two people can choose different layouts at once. A text of the losing one keeps the place it had there.
	return { own, ph: own ?? (el.has("ph") ? Object.values(layouts).map(find).find(Boolean) : undefined) };
}
const boxIn = (el: YMap, ph: Placeholder | undefined): { x: number; y: number; w: number; h: number; rot: number } => {
	const pos = (el.get("pos") as [number, number] | undefined) ?? (ph ? [ph.x, ph.y] : [0, 0]);
	const size = (el.get("size") as [number, number] | undefined) ?? (ph ? [ph.w, ph.h] : [200, 100]);
	return { x: pos[0], y: pos[1], w: size[0], h: size[1], rot: (el.get("rot") as number | undefined) ?? 0 };
};
/** Where an element is that is neither a line nor a group, without reading what is in it. */
export const basePlace = (el: YMap, slide: YMap, layouts: Record<string, Layout>): ReturnType<typeof boxIn> =>
	boxIn(el, placeholderOf(el, layouts[slide.get("layout")], layouts).ph);

/** One element by itself: a line does not follow what it is attached to yet, and a group has no box. */
export function readElement(id: string, el: YMap, layout: Layout | undefined, layouts: Record<string, Layout>, theme: Theme): SlideElement {
	const { own, ph } = placeholderOf(el, layout, layouts);
	const base = {
		id,
		order: el.get("order") as string,
		parent: (el.get("parent") as string | undefined) ?? null,
		ph: (el.get("ph") as string | undefined) ?? null,
		...boxIn(el, ph),
		opacity: (el.get("opacity") as number | undefined) ?? 1,
		alt: (el.get("alt") as string | undefined) ?? "",
		inherited: own !== undefined && el.get("pos") === undefined && el.get("size") === undefined,
	};
	const type = el.get("type") as SlideElement["type"];
	const stroke = {
		strokeWidth: (el.get("strokeWidth") as number | undefined) ?? 2,
		dash: el.get("dash") ?? "solid",
	};
	switch (type) {
		case "text":
		case "shape": {
			const fill = (el.get("fill") as string | undefined) ?? (type === "shape" ? "surface" : null);
			return {
				...base,
				type,
				shape: el.get("shape") ?? "rect",
				fill: fill === "none" ? null : fill,
				stroke: el.get("stroke") === "none" ? null : (el.get("stroke") ?? null),
				...stroke,
				radius: el.get("radius") ?? 12,
				style: textStyle(el, ph, theme, type === "shape" ? { align: "center", vAlign: "middle", color: inkOn(fill), size: 16 } : {}),
				text: rich(el.get("text")),
			};
		}
		case "line":
			return {
				...base,
				type,
				p1: el.get("p1") ?? [0, 0],
				p2: el.get("p2") ?? [100, 0],
				from: el.get("from") ?? null,
				to: el.get("to") ?? null,
				route: el.get("route") ?? "straight",
				stroke: el.get("stroke") ?? "text",
				...stroke,
				startArrow: el.get("startArrow") ?? false,
				endArrow: el.get("endArrow") ?? false,
			};
		case "image":
			return {
				...base,
				type,
				asset: el.get("asset") ?? null,
				fit: el.get("fit") ?? "cover",
				radius: el.get("radius") ?? 0,
				natural: el.get("natural") ?? null,
			};
		case "table": {
			const cells: Record<string, RichText> = {};
			for (const [key, value] of (el.get("cells") as YMap | undefined) ?? []) cells[key] = rich(value);
			const list = <T>(name: string): T[] =>
				[...((el.get(name) as YMap | undefined) ?? [])].map(([key, value]) => ({ id: key, ...value })).sort(byOrder) as T[];
			const [rows, cols] = [list<TableElement["rows"][number]>("rows"), list<TableElement["cols"][number]>("cols")];
			// Only of cells that are there: one can be filled while somebody deletes its row.
			const fills = storedFills(el);
			const filled = rows.flatMap((row) => cols.map((col) => `${row.id}:${col.id}`)).filter((key) => fills[key] !== undefined);
			return {
				...base,
				type,
				rows,
				cols,
				cells,
				cellFills: Object.fromEntries(filled.map((key) => [key, fills[key]!])),
				headerRow: el.get("headerRow") ?? true,
				banded: el.get("banded") ?? false,
				ownColor: el.has("color"),
				style: textStyle(el, undefined, theme, { size: 14, vAlign: "middle", inset: 8, gap: 0.2 }),
			};
		}
		case "chart": {
			const list = <T>(name: string): T[] =>
				[...((el.get(name) as YMap | undefined) ?? [])].map(([key, value]) => ({ id: key, ...value })).sort(byOrder) as T[];
			return {
				...base,
				type,
				chart: el.get("chart") ?? "bar",
				cats: list<ChartElement["cats"][number]>("cats"),
				series: list<ChartElement["series"][number]>("series").map((entry) => ({ ...entry, color: entry.color ?? null })),
				vals: Object.fromEntries((el.get("vals") as Y.Map<number> | undefined)?.entries() ?? []),
				stacked: el.get("stacked") ?? false,
				horizontal: el.get("horizontal") ?? false,
				legend: el.get("legend") ?? true,
				labels: el.get("labels") ?? false,
				fontSize: el.get("fontSize") ?? 13,
				yTitle: el.get("yTitle") ?? "",
			};
		}
		case "group":
			return { ...base, type };
		default:
			throw new Error(`Element "${id}" has the unknown type "${String(type)}"`);
	}
}

/** Two agents can group and ungroup at once, or put two groups into each other. Such a parent does not count. */
export function repairParents(elements: readonly { id: string; type: SlideElement["type"]; parent: string | null }[]): void {
	const byId = new Map(elements.map((el) => [el.id, el]));
	for (const el of elements) {
		const seen = new Set([el.id]);
		for (let up = el.parent; up !== null; up = byId.get(up)?.parent ?? null) {
			if (seen.has(up) || byId.get(up)?.type !== "group") {
				el.parent = null;
				break;
			}
			seen.add(up);
		}
	}
}

/** Puts the attached ends of a line to where their targets are, and its box around it. `at` knows what a line can end at. */
export function followEnds<T extends Pick<LineElement, "from" | "to" | "p1" | "p2" | "x" | "y" | "w" | "h" | "rot">>(
	line: T,
	at: (id: string) => Parameters<typeof sidePoint>[0] | undefined,
): T {
	const end = (point: LineEnd | null, own: [number, number]): [number, number] => {
		const target = point ? at(point.el) : undefined;
		return point && target ? sidePoint(target, point.side) : own;
	};
	line.p1 = end(line.from, line.p1);
	line.p2 = end(line.to, line.p2);
	line.x = Math.min(line.p1[0], line.p2[0]);
	line.y = Math.min(line.p1[1], line.p2[1]);
	line.w = Math.abs(line.p1[0] - line.p2[0]);
	line.h = Math.abs(line.p1[1] - line.p2[1]);
	line.rot = 0;
	return line;
}

/**
 * Works out what follows from other elements: which groups hold, where attached lines end, and how large groups are.
 * Elements must be in stack order. The editor calls it again on copies while something is dragged.
 */
export function settle(elements: SlideElement[]): void {
	const byId = new Map(elements.map((el) => [el.id, el]));
	repairParents(elements);
	for (const el of elements)
		if (el.type === "line")
			followEnds(el, (id) => {
				const target = byId.get(id);
				return target && target.type !== "line" && target.type !== "group" ? target : undefined;
			});
	const members = new Map<string, SlideElement[]>();
	for (const el of elements) if (el.type === "group") members.set(el.id, []);
	for (const el of elements) if (el.parent !== null) members.get(el.parent)!.push(el);
	// Inner groups first, so that an outer group sees their boxes.
	const depth = (el: SlideElement): number => (el.parent === null ? 0 : 1 + depth(byId.get(el.parent)!));
	for (const group of elements.filter((el) => el.type === "group").sort((a, b) => depth(b) - depth(a))) {
		Object.assign(group, unionBounds(members.get(group.id)!.map(bounds)), { rot: 0 });
	}
}

export function readSlide(id: string, slide: YMap, layouts: Record<string, Layout>, theme: Theme): Slide {
	const layout = layouts[slide.get("layout")];
	const elements = [...elsOf(slide)].map(([key, el]) => readElement(key, el, layout, layouts, theme)).sort(byOrder);
	settle(elements);
	return {
		id,
		order: slide.get("order"),
		layout: slide.get("layout"),
		bg: slide.get("bg") ?? layout?.bg ?? null,
		notes: plainText(rich(slide.get("notes"))),
		elements,
	};
}

export function readDeck(doc: Y.Doc): Deck {
	const content = contentOf(doc);
	const [w, h] = required(content, "size") as [number, number];
	const theme = readTheme(content);
	const layouts = readLayouts(content);
	const slides = [...slidesOf(content)].map(([id, slide]) => readSlide(id, slide, layouts, theme)).sort(byOrder);
	return { size: { w, h }, theme, layouts, slides };
}

/**
 * Keeps a `Deck` up to date with a live document. Slides nobody touched keep their identity, so that React and the
 * layout cache skip them.
 */
export class DeckReader {
	deck: Deck;
	readonly #doc: Y.Doc;
	readonly #listeners = new Set<() => void>();
	readonly #observer: (events: Y.YEvent<any>[]) => void;

	constructor(doc: Y.Doc) {
		this.#doc = doc;
		this.deck = readDeck(doc);
		this.#observer = (events) => {
			this.deck = this.#next(events);
			for (const listener of this.#listeners) listener();
		};
		contentOf(doc).observeDeep(this.#observer);
	}

	#next(events: Y.YEvent<any>[]): Deck {
		const touched = new Set<string>();
		for (const event of events) {
			if (event.path[0] !== "slides") return readDeck(this.#doc);
			if (event.path.length > 1) touched.add(String(event.path[1]));
			else for (const key of event.changes.keys.keys()) touched.add(key);
		}
		const { theme, layouts, size } = this.deck;
		const map = slidesOf(contentOf(this.#doc));
		const slides = this.deck.slides.filter((slide) => !touched.has(slide.id));
		for (const id of touched) {
			const slide = map.get(id);
			if (slide) slides.push(readSlide(id, slide, layouts, theme));
		}
		return { size, theme, layouts, slides: slides.sort(byOrder) };
	}

	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};
	snapshot = (): Deck => this.deck;

	destroy(): void {
		contentOf(this.#doc).unobserveDeep(this.#observer);
		this.#listeners.clear();
	}
}

/** Everything in the document that breaks a rule of the model. An empty list means that every reader can draw it. */
export function validateDeck(doc: Y.Doc): Problem[] {
	let deck: Deck;
	try {
		deck = readDeck(doc);
	} catch (error) {
		return [{ target: "deck", message: error instanceof Error ? error.message : String(error) }];
	}
	const out: Problem[] = [];
	for (const token of COLOR_TOKENS)
		if (!isHex(deck.theme.colors[token])) out.push({ target: "theme", message: `Colour ${token} is not "#rrggbb"` });
	for (const role of FONT_ROLES)
		if (!FONT_FAMILIES.includes(deck.theme.fonts[role])) out.push({ target: "theme", message: `Unknown font "${deck.theme.fonts[role]}"` });
	const known = (color: unknown): boolean => color == null || isHex(color) || COLOR_TOKENS.includes(color as never);
	for (const slide of deck.slides) {
		const bad = (target: string, message: string) => out.push({ target, message });
		if (!deck.layouts[slide.layout]) bad(slide.id, `Unknown layout "${slide.layout}"`);
		if (!known(slide.bg)) bad(slide.id, `Unknown colour "${slide.bg}"`);
		for (const el of slide.elements) {
			if (typeof el.order !== "string") bad(el.id, "Order is missing");
			if (![el.x, el.y, el.w, el.h, el.rot].every(Number.isFinite)) bad(el.id, "Position or size is not a number");
			if ((el.type === "text" || el.type === "shape") && !SHAPES.includes(el.shape)) bad(el.id, `Unknown shape "${el.shape}"`);
			const texts = el.type === "table" ? Object.values(el.cells) : "text" in el ? [el.text] : [];
			const runs = texts.flat().flatMap((para) => para.runs.map((run) => run.attrs));
			const style = "style" in el ? [el.style] : [];
			const colors = [
				...("stroke" in el ? [el.stroke] : []),
				...("fill" in el ? [el.fill] : []),
				...(el.type === "table" ? Object.values(el.cellFills).filter((fill) => fill !== "none") : []),
				...(el.type === "chart" ? el.series.map((series) => series.color) : []),
				...[...style, ...runs].map((entry) => entry.color),
			];
			for (const color of new Set(colors)) if (!known(color)) bad(el.id, `Unknown colour "${color}"`);
			for (const font of new Set([...style, ...runs].map((entry) => entry.font)))
				if (font !== undefined && !FONT_ROLES.includes(font)) bad(el.id, `Unknown font "${font}"`);
			if (![...style, ...runs].every((entry) => entry.size === undefined || entry.size > 0)) bad(el.id, "A text size is not above 0");
			if (el.type === "chart" && !CHART_KINDS.includes(el.chart)) bad(el.id, `Unknown chart "${el.chart}"`);
		}
	}
	return out;
}
