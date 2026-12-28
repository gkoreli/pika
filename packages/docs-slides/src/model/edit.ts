import {
	keysAfter,
	rekeyIn,
	setField,
	byOrder,
	type Color,
	isEmptyRich,
	newId,
	newYText,
	ordersBetween,
	type Random,
	readRich,
	richFromPlain,
	type RichText,
	type Theme,
	rawFields,
} from "@pika/docs-canvas";
import * as Y from "yjs";
import {
	contentOf,
	elsOf,
	findElement,
	findSlide,
	readElement,
	readLayouts,
	readSlide,
	readTheme,
	slidesOf,
	storedFills,
	themeEntries,
	type YMap,
} from "./doc.ts";
import { type ElementInit, type Restack, Sheet } from "./sheet.ts";
import { defaultLayouts, themeById } from "./themes.ts";
import type { Slide, SlideElement } from "./types.ts";

/** Plain writes to a deck. Callers wrap them in `doc.transact` with their origin; nothing here opens a transaction. */

export interface InitOptions {
	title?: string;
	aspect?: "16:9" | "4:3";
	theme?: string;
	random?: Random;
}

export function initDeck(doc: Y.Doc, options: InitOptions = {}): void {
	const content = contentOf(doc);
	if (content.size > 0) throw new Error("The document already has content");
	doc.transact(() => {
		const w = options.aspect === "4:3" ? 960 : 1280;
		content.set("size", [w, 720]);
		content.set("theme", new Y.Map(themeEntries(themeById(options.theme ?? "graphite"))));
		content.set("layouts", new Y.Map(defaultLayouts(w).map((layout) => [layout.id, layout])));
		content.set("slides", new Y.Map());
		const id = addSlide(content, { layout: "title", random: options.random });
		if (options.title) setPlaceholderText(content, id, "title", richFromPlain(options.title));
	});
}

export function setTheme(content: YMap, theme: Theme): void {
	const map = content.get("theme") as YMap;
	for (const [key, value] of themeEntries(theme)) if (map.get(key) !== value) map.set(key, value);
}

const slideOrders = (content: YMap): { id: string; order: string }[] =>
	[...slidesOf(content)].map(([id, slide]) => ({ id, order: slide.get("order") as string })).sort(byOrder);

export function addSlide(content: YMap, options: { layout: string; after?: string | null; random?: Random }): string {
	const slides = slidesOf(content);
	const layout = readLayouts(content)[options.layout];
	if (!layout) throw new Error(`Unknown layout "${options.layout}". Layouts: ${Object.keys(readLayouts(content)).join(", ")}`);
	const id = newId("s_", (key) => slides.has(key), options.random);
	const slide = new Y.Map() as YMap;
	slide.set("order", keysAfter(slideOrders(content), options.after, 1, rekeyIn(slides), options.random)[0]);
	slide.set("layout", layout.id);
	slide.set("notes", newYText([]));
	slide.set("els", new Y.Map());
	slides.set(id, slide);
	fillPlaceholders(content, id, options.random);
	return id;
}

/** Gives the slide an element for every placeholder of its layout that has none. */
function fillPlaceholders(content: YMap, slideId: string, random?: Random): void {
	const slide = findSlide(content, slideId);
	const layout = readLayouts(content)[slide.get("layout")]!;
	const used = new Set([...elsOf(slide).values()].map((el) => el.get("ph")));
	for (const ph of layout.placeholders) {
		if (used.has(ph.id)) continue;
		insertElement(content, slideId, ph.kind === "image" ? { type: "image", ph: ph.id } : { type: "text", ph: ph.id, text: [] }, random);
	}
}

const isBlank = (el: YMap): boolean => {
	if (el.get("type") === "image") return !el.get("asset");
	const text = el.get("text");
	return el.get("type") === "text" && (!(text instanceof Y.Text) || isEmptyRich(readRich(text)));
};

/** Which placeholder of another layout takes over the content of one that the new layout does not have. */
const FALLBACK: Record<string, string[]> = {
	body: ["left", "subtitle", "caption"],
	left: ["body", "subtitle"],
	right: ["body", "caption"],
	subtitle: ["caption", "body", "left"],
	caption: ["subtitle", "body"],
	title: ["body"],
};

/** Switches the layout. Content stays: it moves to the matching placeholder, or keeps its place when there is none. */
export function setLayout(content: YMap, slideId: string, layoutId: string, random?: Random): void {
	const slide = findSlide(content, slideId);
	const layouts = readLayouts(content);
	const next = layouts[layoutId];
	if (!next) throw new Error(`Unknown layout "${layoutId}". Layouts: ${Object.keys(layouts).join(", ")}`);
	const before = readSlide(slideId, slide, layouts, readTheme(content));
	const els = elsOf(slide);
	const taken = new Set<string>();
	const orphans: SlideElement[] = [];
	for (const el of before.elements) {
		if (el.ph === null) continue;
		if (next.placeholders.some((ph) => ph.id === el.ph)) taken.add(el.ph);
		else if (isBlank(els.get(el.id)!)) els.delete(el.id);
		else orphans.push(el);
	}
	slide.set("layout", layoutId);
	for (const el of orphans) {
		const map = els.get(el.id)!;
		const kind = el.type === "image" ? "image" : "text";
		const target = next.placeholders.find(
			(ph) => ph.kind === kind && !taken.has(ph.id) && (kind === "image" || (FALLBACK[el.ph!] ?? []).includes(ph.id)),
		);
		if (target) {
			map.set("ph", target.id);
			taken.add(target.id);
		} else {
			if (el.type === "text") for (const [key, value] of Object.entries(el.style)) setField(map, key === "size" ? "fontSize" : key, value);
			map.set("pos", [el.x, el.y]);
			map.set("size", [el.w, el.h]);
			map.delete("ph");
		}
	}
	fillPlaceholders(content, slideId, random);
}

/** Puts slides after `after` in the order they are given. */
export function moveSlides(content: YMap, ids: string[], after: string | null, random?: Random): void {
	const orders = keysAfter(slideOrders(content), after, ids.length, rekeyIn(slidesOf(content)), random, new Set(ids));
	ids.forEach((id, i) => findSlide(content, id).set("order", orders[i]!));
}

export function deleteSlides(content: YMap, ids: string[]): void {
	for (const id of ids) {
		findSlide(content, id);
		slidesOf(content).delete(id);
	}
}

export function duplicateSlide(content: YMap, id: string, random?: Random): string {
	return insertSlideClip(content, copySlide(content, id), id, random);
}

export function setPlaceholderText(content: YMap, slideId: string, ph: string, text: RichText): string {
	for (const [id, el] of elsOf(findSlide(content, slideId))) {
		if (el.get("ph") !== ph) continue;
		el.set("text", newYText(text));
		return id;
	}
	throw new Error(`Slide "${slideId}" has no placeholder "${ph}"`);
}

export function insertElement(content: YMap, slideId: string, init: ElementInit, random?: Random): string {
	return new Sheet(content, slideId).insert(init, random);
}

/** Moves and sizes one element. Lines move by their ends, and an end that is attached stays attached. */
export function setBox(content: YMap, id: string, box: { x?: number; y?: number; w?: number; h?: number; rot?: number }): void {
	new Sheet(content, findElement(content, id).slideId).setBox(id, box);
}

/** The elements themselves, with every group replaced by what it holds. */
export function leavesOf(slide: Slide, ids: readonly string[]): SlideElement[] {
	const want = new Set(ids);
	const byId = new Map(slide.elements.map((el) => [el.id, el]));
	return slide.elements.filter((el) => {
		if (el.type === "group") return false;
		for (let at: SlideElement | undefined = el; at; at = at.parent === null ? undefined : byId.get(at.parent))
			if (want.has(at.id)) return true;
		return false;
	});
}

/** Everything that goes away or gets copied with `ids`: the elements and all members of groups among them. */
export function withMembers(slide: Slide, ids: readonly string[]): SlideElement[] {
	const all = new Set(ids);
	for (let grew = true; grew; ) {
		grew = false;
		for (const el of slide.elements) {
			if (el.parent !== null && all.has(el.parent) && !all.has(el.id)) {
				all.add(el.id);
				grew = true;
			}
		}
	}
	return slide.elements.filter((el) => all.has(el.id));
}

const snapshotOf = (content: YMap, slideId: string): Slide =>
	readSlide(slideId, findSlide(content, slideId), readLayouts(content), readTheme(content));

export function deleteElements(content: YMap, slideId: string, ids: readonly string[]): void {
	new Sheet(content, slideId).delete(ids);
}

export function restack(content: YMap, slideId: string, ids: readonly string[], how: Restack, random?: Random): void {
	new Sheet(content, slideId).restack(ids, how, random);
}

export const groupElements = (content: YMap, slideId: string, ids: readonly string[], random?: Random): string =>
	new Sheet(content, slideId).group(ids, random);

export const ungroupElement = (content: YMap, slideId: string, id: string): string[] => new Sheet(content, slideId).ungroup(id);

// Tables and charts keep rows, columns, categories and series as { id: { order, ... } }.

export function deleteEntry(el: YMap, kind: "rows" | "cols" | "cats" | "series", id: string): void {
	const map = el.get(kind) as YMap;
	if (!map.has(id)) throw new Error(`No entry "${id}"`);
	if (map.size === 1) throw new Error("The last one cannot be deleted; delete the element instead");
	map.delete(id);
	const values = el.get(kind === "rows" || kind === "cols" ? "cells" : "vals") as YMap;
	const part = kind === "rows" || kind === "series" ? 0 : 1;
	const of = (key: string): boolean => key.split(":")[part] === id;
	for (const key of [...values.keys()]) if (of(key)) values.delete(key);
	const fills = Object.keys(storedFills(el)).filter(of);
	setCellFills(el, Object.fromEntries(fills.map((key) => [key, null])));
}

/** Changes the fills of the cells that are named. "none" is a fill of its own; null gives the cell back to the shading of its row. */
export function setCellFills(table: YMap, fills: Readonly<Record<string, Color | null>>): void {
	const entries = Object.entries(fills);
	let map = table.get("cellFills") as Y.Map<Color>;
	if (!(map instanceof Y.Map)) {
		if (entries.every(([key, fill]) => fill === null && !(key in storedFills(table)))) return;
		map = new Y.Map(Object.entries(storedFills(table)));
		table.set("cellFills", map);
	}
	for (const [key, fill] of entries) setField(map, key, fill);
}

/** The text of a cell, made on first use. */
export function cellText(table: YMap, key: string): Y.Text {
	const cells = table.get("cells") as Y.Map<Y.Text>;
	const [row, col] = key.split(":");
	if (!(table.get("rows") as YMap).has(row!) || !(table.get("cols") as YMap).has(col!)) throw new Error(`No cell "${key}"`);
	const found = cells.get(key);
	if (found) return found;
	const text = newYText([]);
	cells.set(key, text);
	return text;
}

export function tableInit(
	rows: readonly (readonly RichText[])[],
	random: Random = Math.random,
): Pick<ElementInit, "rows" | "cols" | "cells"> {
	const width = Math.max(...rows.map((row) => row.length));
	const rowIds: string[] = [];
	const colIds: string[] = [];
	for (let i = 0; i < rows.length; i += 1) rowIds.push(newId("r_", (id) => rowIds.includes(id), random));
	for (let i = 0; i < width; i += 1) colIds.push(newId("c_", (id) => colIds.includes(id), random));
	const rowOrders = ordersBetween(null, null, rowIds.length, random);
	const colOrders = ordersBetween(null, null, colIds.length, random);
	const cells: Record<string, RichText> = {};
	rows.forEach((row, i) => {
		for (let j = 0; j < width; j += 1) cells[`${rowIds[i]}:${colIds[j]}`] = row[j] ?? [];
	});
	return {
		rows: Object.fromEntries(rowIds.map((id, i) => [id, { order: rowOrders[i], h: 1 }])),
		cols: Object.fromEntries(colIds.map((id, i) => [id, { order: colOrders[i], w: 1 }])),
		cells,
	};
}

export interface ChartData {
	categories: string[];
	series: { name: string; values: (number | null)[]; color?: string | null }[];
}

export function chartInit(data: ChartData, random: Random = Math.random): Pick<ElementInit, "cats" | "series" | "vals"> {
	const catIds: string[] = [];
	const seriesIds: string[] = [];
	for (let i = 0; i < data.categories.length; i += 1) catIds.push(newId("k_", (id) => catIds.includes(id), random));
	for (let i = 0; i < data.series.length; i += 1) seriesIds.push(newId("d_", (id) => seriesIds.includes(id), random));
	const catOrders = ordersBetween(null, null, catIds.length, random);
	const seriesOrders = ordersBetween(null, null, seriesIds.length, random);
	const vals: Record<string, number> = {};
	data.series.forEach((series, s) => {
		if (series.values.length !== data.categories.length)
			throw new Error(`Series "${series.name}" has ${series.values.length} values for ${data.categories.length} categories`);
		series.values.forEach((value, c) => {
			if (value !== null) vals[`${seriesIds[s]}:${catIds[c]}`] = value;
		});
	});
	return {
		cats: Object.fromEntries(catIds.map((id, i) => [id, { order: catOrders[i], label: data.categories[i] }])),
		series: Object.fromEntries(
			seriesIds.map((id, i) => [id, { order: seriesOrders[i], name: data.series[i]!.name, color: data.series[i]!.color ?? null }]),
		),
		vals,
	};
}

// Copy and paste. A clip is JSON, so it goes through the system clipboard and into another deck.

export interface Clip {
	kind: "pika-slides-elements";
	/** Raw fields by the id the element had. */
	elements: { id: string; fields: Record<string, unknown> }[];
}
export interface SlideClip {
	kind: "pika-slides-slide";
	layout: string;
	bg: string | null;
	notes: RichText;
	elements: Clip["elements"];
}

/** Elements as they look now: what they took from the layout is written out, since the target may have another layout. */
export function copyElements(content: YMap, slideId: string, ids: readonly string[], sheet: Sheet = new Sheet(content, slideId)): Clip {
	const slide = findSlide(content, slideId);
	const [layouts, theme] = [readLayouts(content), readTheme(content)];
	return {
		kind: "pika-slides-elements",
		elements: sheet.withMembers(ids).map((id) => {
			const map = elsOf(slide).get(id)!;
			const el = readElement(id, map, layouts[slide.get("layout")], layouts, theme);
			const fields = rawFields(map);
			delete fields.ph;
			if (el.type === "line") {
				const { p1, p2 } = sheet.line(id);
				Object.assign(fields, { p1, p2 });
			} else if (el.type !== "group") Object.assign(fields, { pos: [el.x, el.y], size: [el.w, el.h] });
			if (el.type === "text" && el.ph !== null) {
				const { size, list, ...style } = el.style;
				Object.assign(fields, style, { fontSize: size }, list === null ? {} : { list });
			}
			return { id, fields };
		}),
	};
}

export function pasteElements(content: YMap, slideId: string, clip: Clip, offset: [number, number] = [0, 0], random?: Random): string[] {
	return new Sheet(content, slideId).paste(clip.elements, offset, random);
}

export function copySlide(content: YMap, slideId: string): SlideClip {
	const slide = findSlide(content, slideId);
	return {
		kind: "pika-slides-slide",
		layout: slide.get("layout"),
		bg: slide.get("bg") ?? null,
		notes: readRich(slide.get("notes")),
		elements: snapshotOf(content, slideId).elements.map((el) => ({ id: el.id, fields: rawFields(elsOf(slide).get(el.id)!) })),
	};
}

export function insertSlideClip(content: YMap, clip: SlideClip, after: string | null, random?: Random): string {
	const id = addSlide(content, { layout: readLayouts(content)[clip.layout] ? clip.layout : "blank", after, random });
	const slide = findSlide(content, id);
	const els = elsOf(slide);
	for (const key of [...els.keys()]) els.delete(key);
	setField(slide, "bg", clip.bg);
	slide.set("notes", newYText(clip.notes));
	pasteElements(content, id, { kind: "pika-slides-elements", elements: clip.elements }, [0, 0], random);
	return id;
}
