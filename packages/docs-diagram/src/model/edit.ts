import {
	bounds,
	type Box,
	byOrder,
	keysAfter,
	newId,
	type Point,
	type Random,
	rekeyIn,
	type RichText,
	setField,
	unionBounds,
	type YMap,
} from "@pika/docs-canvas";
import * as Y from "yjs";
import { contentOf, elsOf, findElement, findPage, pagesOf, readPage, readTheme } from "./doc.ts";
import { type MoveOptions, pair, round, Sheet } from "./sheet.ts";
import { themeById } from "./themes.ts";
import type { DiagramElement, EdgeEnd, NodeElement, Page } from "./types.ts";

/** Plain writes to a diagram, in absolute places. Callers wrap them in `doc.transact` with their origin. */

const orders = (maps: Y.Map<YMap>): { id: string; order: string }[] =>
	[...maps].map(([id, map]) => ({ id, order: map.get("order") as string })).sort(byOrder);

export function initDiagram(doc: Y.Doc, options: { theme?: string; random?: Random } = {}): void {
	const content = contentOf(doc);
	if (content.size > 0) throw new Error("The document already has content");
	doc.transact(() => {
		content.set("theme", themeById(options.theme ?? "graphite").id);
		content.set("pages", new Y.Map());
		addPage(content, { name: "Page 1", random: options.random });
	});
}

export function addPage(content: YMap, options: { name: string; after?: string | null; random?: Random }): string {
	const pages = pagesOf(content);
	const id = newId("p_", (key) => pages.has(key), options.random);
	const page = new Y.Map() as YMap;
	page.set("order", keysAfter(orders(pages), options.after, 1, rekeyIn(pages), options.random)[0]!);
	page.set("name", options.name);
	page.set("els", new Y.Map());
	pages.set(id, page);
	return id;
}

/** The page without the course of its lines. */
export const snapshot = (content: YMap, pageId: string): Page => readPage(pageId, findPage(content, pageId), readTheme(content), false);

export type ElementInit = { type: DiagramElement["type"]; text?: RichText } & Record<string, unknown>;

export function insertNode(content: YMap, pageId: string, init: Omit<ElementInit, "type"> & Box, random?: Random): string {
	const { x, y, w, h, ...rest } = init;
	return new Sheet(content, pageId).insertAt({ ...rest, type: "node", size: [round(w), round(h)] }, { x, y }, random);
}

/** Any element from its stored fields. `at` is the absolute corner of a node. */
export function insertElement(content: YMap, pageId: string, fields: ElementInit, at: Point | null, random?: Random): string {
	const sheet = new Sheet(content, pageId);
	return at ? sheet.insertAt(fields, at, random) : sheet.insert(fields, random);
}

/** The caller stores the places of attached ends with `pinEnds` once all of its edits are done: that needs the course of every line. */
export function insertEdge(
	content: YMap,
	pageId: string,
	init: Omit<ElementInit, "type"> & { from?: EdgeEnd | null; to?: EdgeEnd | null },
	random?: Random,
): string {
	return new Sheet(content, pageId).insert({ ...init, type: "edge" }, random);
}

/** Stores where attached ends are now, for the case that somebody deletes what they are attached to at this moment. */
export function pinEnds(content: YMap, pageId: string, ids?: readonly string[]): void {
	pinDrawn(content, readPage(pageId, findPage(content, pageId), readTheme(content)), ids);
}

/** As `pinEnds`, for a page that was just read with its lines. Says whether the page has to be read again, because a line is drawn from a place that was rounded here. */
export function pinDrawn(content: YMap, page: Page, ids?: readonly string[]): boolean {
	const els = elsOf(findPage(content, page.id));
	const nodes = new Set(page.elements.flatMap((el) => (el.type === "node" ? [el.id] : [])));
	const chosen = ids && new Set(ids);
	let stale = false;
	for (const el of page.elements) {
		if (el.type !== "edge" || (chosen && !chosen.has(el.id))) continue;
		for (const [end, key, p] of [
			[el.from, "p1", el.points[0]!],
			[el.to, "p2", el.points.at(-1)!],
		] as const) {
			if (!end) continue;
			const [x, y] = pair(p);
			setField(els.get(el.id)!, key, [x, y]);
			if (!nodes.has(end.el) && (x !== el[key].x || y !== el[key].y)) stale = true;
		}
	}
	return stale;
}

/** The elements and everything inside of them. */
export function withInside(page: Page, ids: Iterable<string>): Set<string> {
	const all = new Set(ids);
	// Parents come before what is in them.
	for (const el of page.elements) if (el.parent !== null && all.has(el.parent)) all.add(el.id);
	return all;
}

/** Those of the elements that are not inside of another one of them. */
export function outermost(page: Page, ids: readonly string[]): string[] {
	const byId = new Map(page.elements.map((el) => [el.id, el]));
	const all = new Set(ids);
	return ids.filter((id) => {
		for (let up = byId.get(id)?.parent ?? null; up !== null; up = byId.get(up)?.parent ?? null) if (all.has(up)) return false;
		return byId.has(id);
	});
}

export function moveElements(content: YMap, pageId: string, ids: readonly string[], by: Point, options: MoveOptions = {}): void {
	new Sheet(content, pageId).move(ids, by, options);
}

export function setBox(content: YMap, id: string, box: Partial<Box & { rot: number }>, options: MoveOptions = {}): void {
	new Sheet(content, findElement(content, id).pageId).setBox(id, box, options);
}

/** Puts elements into a container or group, or out of all (null), without moving them on the page. */
export function setParent(content: YMap, pageId: string, ids: readonly string[], parent: string | null): void {
	new Sheet(content, pageId).setParent(ids, parent);
}

export const groupElements = (content: YMap, pageId: string, ids: readonly string[], random?: Random): string =>
	new Sheet(content, pageId).group(ids, random);

/** Takes a group or container away and leaves what is in it where it is. */
export const dissolve = (content: YMap, pageId: string, id: string): string[] => new Sheet(content, pageId).dissolve(id);

/** Deletes elements with everything inside, and the lines that were attached to them. */
export const deleteElements = (content: YMap, pageId: string, ids: readonly string[]): string[] => new Sheet(content, pageId).delete(ids);

export function frameOf(page: Page, ids: readonly string[]): Box {
	return unionBounds(
		page.elements.flatMap((el): Box[] => {
			if (!ids.includes(el.id)) return [];
			if (el.type === "node") return [bounds(el)];
			return el.type === "group" ? [el] : el.points.map((p) => ({ ...p, w: 0, h: 0 }));
		}),
	);
}

/** The container that places inside of `parent` are measured from. */
function nearest(byId: ReadonlyMap<string, DiagramElement>, parent: string | null): NodeElement | null {
	for (let up = parent; up !== null; ) {
		const el = byId.get(up);
		if (!el) return null;
		if (el.type === "node") return el;
		up = el.parent;
	}
	return null;
}

/** Writes the result of an automatic layout. Lines find their way anew, so bends set for the old places go. */
export function applyBoxes(content: YMap, pageId: string, boxes: ReadonlyMap<string, Box>, page: Page = snapshot(content, pageId)): void {
	const els = elsOf(findPage(content, pageId));
	const byId = new Map(page.elements.map((el) => [el.id, el]));
	const moved = new Set<string>();
	for (const el of page.elements) {
		if (el.type !== "node") continue;
		const box = boxes.get(el.id) ?? el;
		const old = nearest(byId, el.parent) ?? { id: "", x: 0, y: 0 };
		const origin = boxes.get(old.id) ?? old;
		// What is not in the result keeps its place inside of its container.
		const at = boxes.has(el.id) ? { x: box.x - origin.x, y: box.y - origin.y } : { x: el.x - old.x, y: el.y - old.y };
		const map = els.get(el.id)!;
		if (box.x !== el.x || box.y !== el.y) moved.add(el.id);
		setField(map, "pos", pair(at));
		setField(map, "size", [round(box.w), round(box.h)]);
	}
	for (const el of page.elements)
		if (el.type === "edge" && el.bends.length > 0 && ((el.from && moved.has(el.from.el)) || (el.to && moved.has(el.to.el))))
			els.get(el.id)!.delete("bends");
}
