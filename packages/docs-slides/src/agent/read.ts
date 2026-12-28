import { richToMarkup as toMarkup, rawFields, hash } from "@pika/docs-canvas";
import type * as Y from "yjs";
import { contentOf, elsOf, findElement, findSlide, readDeck, type YMap } from "../model/doc.ts";
import type { Deck, Slide, SlideElement } from "../model/types.ts";
import { chartValue } from "../render/chart.ts";

/** Fields by what a change to them means. A replacing edit conflicts only with a change of the same part. */
const PLACE = new Set(["pos", "size", "rot", "p1", "p2", "from", "to", "parent", "ph"]);
const CONTENT = new Set(["text", "cells", "rows", "cols", "cats", "series", "vals", "asset", "natural", "chart"]);
export const PARTS = ["place", "content", "look"] as const;
export type Part = (typeof PARTS)[number];
export const partOf = (field: string): Part => (PLACE.has(field) ? "place" : CONTENT.has(field) ? "content" : "look");

/** What is in which group, by the map of elements, read when a group is first asked for. It holds until something is written. */
export class Groups {
	readonly #read = new Map<Y.Map<YMap>, { ids: Map<YMap, string>; members: Map<string, [string, YMap][]> }>();
	/** The elements whose stored parent is this group. */
	membersOf(group: YMap): readonly [string, YMap][] {
		const els = group.parent as Y.Map<YMap>;
		let known = this.#read.get(els);
		if (!known) {
			known = { ids: new Map(), members: new Map() };
			for (const [id, el] of els) {
				known.ids.set(el, id);
				const parent = el.get("parent") as string | undefined;
				if (parent === undefined) continue;
				const list = known.members.get(parent);
				if (list) list.push([id, el]);
				else known.members.set(parent, [[id, el]]);
			}
			this.#read.set(els, known);
		}
		return known.members.get(known.ids.get(group)!) ?? [];
	}
}

/** Fields of an element, and under their ids those of everything in it: deleting or moving a group does it to them. */
function fieldsByPart(el: YMap, part: Part, groups: Groups, seen: ReadonlySet<YMap> = new Set()): Record<string, unknown> {
	const out = Object.fromEntries(Object.entries(rawFields(el)).filter(([key]) => key !== "order" && partOf(key) === part));
	if (el.get("type") !== "group") return out;
	const inside = new Set([...seen, el]);
	for (const [key, entry] of groups.membersOf(el)) if (!inside.has(entry)) out[key] = fieldsByPart(entry, part, groups, inside);
	return out;
}

/** "place.content.look". The revs of several elements can share `groups` as long as nothing is written in between. */
export const elementRev = (el: YMap, groups: Groups = new Groups()): string =>
	PARTS.map((part) => hash(fieldsByPart(el, part, groups))).join(".");

export const themeRev = (content: YMap): string => hash(rawFields(content.get("theme")));

/** "own.all": layout, background and notes, and then the same with everything on the slide. */
export function slideRev(slide: YMap): string {
	const own = { layout: slide.get("layout"), bg: slide.get("bg") ?? null, notes: slide.get("notes").toDelta() };
	return `${hash(own)}.${hash([own, Object.fromEntries([...elsOf(slide)].map(([id, el]) => [id, rawFields(el)]))])}`;
}

export interface ReadArgs {
	/** Slide ids. Everything when left out. */
	slides?: string[];
	/** One line per slide instead of its elements. */
	outline?: boolean;
	/** Only this element. */
	element?: string;
}

const num = (value: number): string => String(Math.round(value * 10) / 10);
const LOOK = [
	"fill",
	"stroke",
	"strokeWidth",
	"dash",
	"radius",
	"font",
	"fontSize",
	"color",
	"bold",
	"italic",
	"align",
	"vAlign",
	"lineHeight",
	"gap",
	"list",
	"inset",
	"opacity",
	"fit",
	"headerRow",
	"banded",
	"stacked",
	"horizontal",
	"legend",
	"labels",
	"yTitle",
	"alt",
] as const;

const cell = (text: string): string => text.replace(/\|/g, "\\|").replace(/\n/g, "<br>");

function describe(el: SlideElement, raw: YMap, groups: Groups): string {
	const kind = el.type === "shape" ? `shape ${el.shape}` : el.type === "chart" ? `chart ${el.chart}` : el.type;
	const head = [el.id, kind];
	if (el.ph) head.push(`ph=${el.ph}`);
	if (el.parent) head.push(`in=${el.parent}`);
	if (el.type === "line") {
		const end = (at: typeof el.from, point: [number, number]) => (at ? `${at.el}.${at.side}` : `${num(point[0])},${num(point[1])}`);
		head.push(`${end(el.from, el.p1)} -> ${end(el.to, el.p2)}`, el.route);
		if (el.startArrow) head.push("startArrow");
		if (el.endArrow) head.push("endArrow");
	} else head.push(`x=${num(el.x)} y=${num(el.y)} w=${num(el.w)} h=${num(el.h)}${el.inherited ? " (from layout)" : ""}`);
	if (el.rot !== 0) head.push(`rot=${num(el.rot)}`);
	for (const key of LOOK) {
		const value = raw.get(key);
		if (value !== undefined)
			head.push(`${key === "fontSize" ? "size" : key}=${typeof value === "string" && /\s/.test(value) ? JSON.stringify(value) : value}`);
	}
	if (el.type === "image") head.push(`asset=${el.asset ?? "none"}`);
	head.push(`rev=${elementRev(raw, groups)}`);
	const lines = [head.join(" ")];
	if (el.type === "text" || el.type === "shape")
		lines.push(
			...toMarkup(el.text)
				.split("\n")
				.map((line) => `  | ${line}`),
		);
	else if (el.type === "table") {
		lines.push(`  cols: ${el.cols.map((col) => `${col.id}(${num(col.w)})`).join(" ")}`);
		for (const row of el.rows)
			lines.push(`  ${row.id}: ${el.cols.map((col) => cell(toMarkup(el.cells[`${row.id}:${col.id}`] ?? []))).join(" | ")}`);
		const fills = new Map<string, string[]>();
		for (const [key, fill] of Object.entries(el.cellFills)) fills.set(fill, [...(fills.get(fill) ?? []), key]);
		if (fills.size > 0) lines.push(`  cellFills: ${[...fills].map(([fill, keys]) => `${fill}=${keys.join(",")}`).join(" ")}`);
	} else if (el.type === "chart") {
		lines.push(`  categories: ${JSON.stringify(el.cats.map((cat) => cat.label))}`);
		el.series.forEach((series, s) => {
			lines.push(
				`  series ${JSON.stringify(series.name)}${series.color ? ` ${series.color}` : ""}: ${JSON.stringify(el.cats.map((_, c) => chartValue(el, s, c)))}`,
			);
		});
	}
	return lines.join("\n");
}

const titleOf = (slide: Slide): string => {
	const el = slide.elements.find((entry) => entry.ph === "title") ?? slide.elements.find((entry) => entry.type === "text");
	return el && "text" in el ? toMarkup(el.text).split("\n")[0]! : "";
};

/** Several readings of a document that does not change in between can share one `deck`. */
export function readForAgent(doc: Y.Doc, args: ReadArgs = {}, deck: Deck = readDeck(doc)): string {
	const groups = new Groups();
	const content = contentOf(doc);
	if (args.element) {
		const { slideId, el } = findElement(content, args.element);
		const { elements } = deck.slides.find((slide) => slide.id === slideId)!;
		return describe(elements.find((entry) => entry.id === args.element)!, el, groups);
	}
	for (const id of args.slides ?? []) findSlide(content, id);
	const colors = Object.entries(deck.theme.colors)
		.map(([key, value]) => `${key}=${value}`)
		.join(" ");
	const out = [
		`deck ${deck.size.w}x${deck.size.h} theme=${deck.theme.id} slides=${deck.slides.length} rev=${themeRev(content)}`,
		`colours: ${colors}`,
		`layouts: ${Object.values(deck.layouts)
			.map((layout) => `${layout.id}(${layout.placeholders.map((ph) => ph.id).join(",")})`)
			.join(" ")}`,
	];
	deck.slides.forEach((slide, i) => {
		if (args.slides && !args.slides.includes(slide.id)) return;
		const map = findSlide(content, slide.id);
		if (args.outline) {
			out.push(`${slide.id} ${i + 1}. ${titleOf(slide) || "(no title)"} [${slide.layout}, ${slide.elements.length} elements]`);
			return;
		}
		out.push(
			"",
			`slide ${slide.id} ${i + 1}/${deck.slides.length} layout=${slide.layout}${map.get("bg") ? ` bg=${map.get("bg")}` : ""} rev=${slideRev(map)}`,
		);
		for (const el of slide.elements) out.push(describe(el, elsOf(map).get(el.id)!, groups));
		if (slide.notes) out.push(...slide.notes.split("\n").map((line) => `notes| ${line}`));
	});
	return out.join("\n");
}
