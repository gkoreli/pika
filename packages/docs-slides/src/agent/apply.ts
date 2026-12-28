import {
	attrsAt,
	type Color,
	COLOR_TOKENS,
	FONT_FAMILIES,
	FONT_ROLES,
	fromMarkup,
	isHex,
	newYText,
	plainText,
	type Random,
	readRich,
	replaceText,
	type RichText,
	type Theme,
	updateRich,
	insertEntry,
	setField,
	type Check,
	number,
	flag,
	word,
	one,
	paint,
	paintOrNone,
	point,
} from "@pika/docs-canvas";
import { type Conflict, DocumentError } from "@pika/documents";
import type * as Y from "yjs";
import {
	cellText,
	chartInit,
	type ChartData,
	copyElements,
	deleteEntry,
	deleteSlides,
	duplicateSlide,
	moveSlides,
	setCellFills,
	setLayout,
	setTheme,
	tableInit,
	addSlide,
} from "../model/edit.ts";
import { type ElementInit, type Restack, Sheet } from "../model/sheet.ts";
import { contentOf, elsOf, findElement, findSlide, readDeck, readTheme, slidesOf, type YMap } from "../model/doc.ts";
import { arrange, type Arrangement } from "../model/arrange.ts";
import { themeById } from "../model/themes.ts";
import { CHART_KINDS, SHAPES, SIDES, type Deck, type LineEnd } from "../model/types.ts";
import { checkSlides, type Finding, MAX_FINDINGS } from "../render/check.ts";
import { elementRev, Groups, PARTS, partOf, type ReadArgs, readForAgent, slideRev, themeRev } from "./read.ts";

export type Op = { op: string } & Record<string, unknown>;

export interface Applied {
	created: Record<string, string>;
	/** Slides with changes, and what changed on them. */
	slides: string[];
	elements: string[];
	/** At most `MAX_FINDINGS`, some of each kind. */
	findings: Finding[];
	moreFindings: boolean;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// Fields an agent can set, by element type. Each check returns the stored value or throws what is wrong.

const COMMON: Record<string, Check> = { opacity: number(0, 1), alt: word };
const STROKE: Record<string, Check> = { stroke: paintOrNone, strokeWidth: number(0, 40), dash: one(["solid", "dash", "dot"]) };
const TEXT: Record<string, Check> = {
	font: one(FONT_ROLES),
	size: number(4, 400),
	color: paint,
	bold: flag,
	italic: flag,
	align: one(["left", "center", "right"]),
	vAlign: one(["top", "middle", "bottom"]),
	lineHeight: number(0.8, 3),
	gap: number(0, 5),
	list: one(["bullet", "number"]),
	inset: number(0, 200),
};
const LOOKS: Record<string, Record<string, Check>> = {
	text: { ...COMMON, ...STROKE, ...TEXT, fill: paintOrNone },
	shape: { ...COMMON, ...STROKE, ...TEXT, fill: paintOrNone, shape: one(SHAPES), radius: number(0, 400) },
	line: { ...COMMON, ...STROKE, stroke: paint, route: one(["straight", "elbow"]), startArrow: flag, endArrow: flag, p1: point, p2: point },
	image: { ...COMMON, asset: word, fit: one(["cover", "contain"]), radius: number(0, 400), natural: point },
	table: { ...COMMON, ...TEXT, headerRow: flag, banded: flag },
	chart: {
		...COMMON,
		chart: one(CHART_KINDS),
		stacked: flag,
		horizontal: flag,
		legend: flag,
		labels: flag,
		size: number(4, 100),
		yTitle: word,
	},
	group: {},
};
const BOX: Record<string, Check> = {
	x: number(-5000, 5000),
	y: number(-5000, 5000),
	w: number(1, 5000),
	h: number(1, 5000),
	rot: number(-360, 360),
};

const sizeInText = (value: number): void => {
	if (value < 4 || value > 400) throw new Error(`<size ${value}> must be from 4 to 400`);
};

function markup(value: unknown): RichText {
	if (typeof value !== "string") throw new Error("text must be a string");
	const rich = fromMarkup(value);
	for (const para of rich)
		for (const run of para.runs) {
			if (run.attrs.color !== undefined) paint(run.attrs.color);
			if (run.attrs.size !== undefined) sizeInText(run.attrs.size);
			if (run.attrs.link !== undefined && !(/^(https?:|mailto:)/i.test(run.attrs.link) && URL.canParse(run.attrs.link)))
				throw new Error(`Link "${run.attrs.link}" must be an address and must start with https:, http: or mailto:`);
		}
	return rich;
}

/** Cells are printed on one line each, with "<br>" between their paragraphs. */
const cellMarkup = (value: unknown): RichText =>
	markup(typeof value === "string" ? value.replace(/\\[\s\S]|<br>/g, (part) => (part === "<br>" ? "\n" : part)) : value);

function distance(op: Op, key: string): number | undefined {
	if (op[key] === undefined) return undefined;
	try {
		return number(-5000, 5000)(op[key]) as number;
	} catch (error) {
		throw new Error(`"${key}" ${messageOf(error)}`);
	}
}

class Runner {
	readonly doc: Y.Doc;
	readonly content: YMap;
	readonly random: Random;
	readonly refs = new Map<string, string>();
	readonly created: Record<string, string> = {};
	readonly touched = new Set<string>();
	readonly elements = new Set<string>();
	/** Slides as all operations before the present one left them, read once. */
	readonly sheets = new Map<string, Sheet>();

	constructor(doc: Y.Doc, random: Random) {
		this.doc = doc;
		this.content = contentOf(doc);
		this.random = random;
	}

	sheet(slideId: string): Sheet {
		let sheet = this.sheets.get(slideId);
		if (!sheet) {
			sheet = new Sheet(this.content, slideId);
			this.sheets.set(slideId, sheet);
		}
		return sheet;
	}

	id(value: unknown, what = "id"): string {
		if (typeof value !== "string") throw new Error(`"${what}" must be an id`);
		if (!value.startsWith("$")) return value;
		const found = this.refs.get(value);
		if (!found) throw new Error(`Nothing in this batch was created as "${value}"`);
		return found;
	}
	ids(value: unknown): string[] {
		if (!Array.isArray(value) || value.length === 0) throw new Error('"ids" must be a list of ids');
		const ids = [...new Set(value.map((entry) => this.id(entry, "ids")))];
		for (const id of ids) {
			this.touched.add(findElement(this.content, id).slideId);
			this.elements.add(id);
		}
		return ids;
	}
	/** The slide all of the elements are on. */
	slideOf(ids: string[]): string {
		const slides = new Set(ids.map((id) => findElement(this.content, id).slideId));
		if (slides.size !== 1) throw new Error("The elements are on different slides");
		return [...slides][0]!;
	}
	made(op: Op, id: string, index: number): void {
		if (op.as !== undefined) {
			if (typeof op.as !== "string" || !op.as.startsWith("$")) throw new Error('"as" must be a name that starts with "$"');
			this.refs.set(op.as, id);
			this.created[op.as] = id;
		} else this.created[`op${index}`] = id;
	}

	lineEnd(value: unknown, slideId: string): { el: string; side: string } | null {
		if (value === null) return null;
		const match = typeof value === "string" ? value.match(/^(.+)\.(top|right|bottom|left)$/) : null;
		if (!match) throw new Error(`must be "<element id>.<side>" with a side of ${SIDES.join(", ")}`);
		const id = this.id(match[1]);
		const target = findElement(this.content, id);
		if (target.slideId !== slideId) throw new Error(`leads to ${id}, which is on another slide`);
		if (["line", "group"].includes(target.el.get("type")))
			throw new Error(`leads to ${id}: a line cannot end at a ${target.el.get("type")}`);
		return { el: id, side: match[2]! };
	}

	/** Splits what the agent wrote into stored fields. */
	fields(
		type: string,
		set: Record<string, unknown>,
		slideId: string,
	): {
		box: Record<string, number>;
		look: Record<string, unknown>;
		text?: RichText;
		data?: ChartData;
		cells?: string[][];
		colWidths?: number[];
		cellFills?: CellFills;
	} {
		const looks = LOOKS[type];
		if (!looks) throw new Error(`Unknown element type "${type}". Types: text, shape, line, image, table, chart`);
		const out: ReturnType<Runner["fields"]> = { box: {}, look: {} };
		for (const [key, value] of Object.entries(set)) {
			try {
				if (type !== "line" && key in BOX) out.box[key] = BOX[key]!(value) as number;
				else if (key === "text" && (type === "text" || type === "shape")) out.text = markup(value);
				else if (key === "data" && type === "chart") out.data = chartData(value);
				else if (key === "cells" && type === "table") out.cells = grid(value);
				else if (key === "colWidths" && type === "table")
					out.colWidths = (value as unknown[]).map((entry) => number(0.01, 5000)(entry) as number);
				else if (key === "cellFills" && type === "table") out.cellFills = cellFills(value);
				else if ((key === "from" || key === "to") && type === "line") out.look[key] = this.lineEnd(value, slideId);
				else if (key in looks) out.look[key === "size" ? "fontSize" : key] = value === null ? null : looks[key]!(value);
				else
					throw new Error(
						`is not a field of ${type}. Fields: ${[...(type === "line" ? ["from", "to"] : Object.keys(BOX)), ...Object.keys(looks)].join(", ")}`,
					);
			} catch (error) {
				throw new Error(`"${key}" ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		return out;
	}

	add(slideId: string, spec: Record<string, unknown>): string {
		const { type, ...set } = spec;
		if (typeof type !== "string" || type === "group")
			throw new Error('The element needs a "type": text, shape, line, image, table or chart');
		const { box, look, text, data, cells, colWidths, cellFills: fills } = this.fields(type, set, slideId);
		const init: ElementInit = { type: type as ElementInit["type"], ...look };
		if (type === "line") {
			for (const [end, own] of [
				["from", "p1"],
				["to", "p2"],
			] as const)
				if (!look[end] && !look[own]) throw new Error(`A line needs "${end}" or "${own}"`);
			for (const own of ["p1", "p2"]) init[own] ??= [0, 0];
		} else {
			for (const key of ["x", "y", "w", "h"])
				if (box[key] === undefined) throw new Error(`"${key}" is missing. For a slide without coordinates use "add_slide" with a layout`);
			init.pos = [box.x, box.y];
			init.size = [box.w, box.h];
			init.rot = box.rot || undefined;
		}
		if (text) init.text = text;
		if (type === "chart") {
			if (!data) throw new Error('A chart needs "data": { categories, series: [{ name, values }] }');
			Object.assign(init, chartInit(data, this.random));
		}
		if (type === "table") {
			if (!cells) throw new Error('A table needs "cells": a list of rows, each a list of strings');
			Object.assign(
				init,
				tableInit(
					cells.map((row) => row.map(cellMarkup)),
					this.random,
				),
			);
		}
		const id = this.sheet(slideId).insert(init, this.random);
		if (colWidths) this.widths(findElement(this.content, id).el, colWidths);
		if (fills) {
			if (!Array.isArray(fills)) throw new Error('"cellFills" of a new table must be a list of rows, as "cells"');
			this.fills(findElement(this.content, id).el, fills);
		}
		if (type === "line") this.sheet(slideId).pinEnds(id);
		this.elements.add(id);
		return id;
	}

	widths(el: YMap, widths: number[]): void {
		const cols = sorted(el.get("cols"));
		if (cols.length !== widths.length) throw new Error(`"colWidths" has ${widths.length} values for ${cols.length} columns`);
		cols.forEach((id, i) => el.get("cols").set(id, { ...el.get("cols").get(id), w: widths[i] }));
	}

	fills(el: YMap, fills: CellFills): void {
		const rows = sorted(el.get("rows"));
		const cols = sorted(el.get("cols"));
		const keys = rows.map((row) => cols.map((col) => `${row}:${col}`));
		if (Array.isArray(fills)) {
			if (fills.length !== rows.length || fills.some((row) => row.length !== cols.length))
				throw new Error(`"cellFills" must have ${rows.length} rows of ${cols.length}, one value for each cell`);
			setCellFills(el, Object.fromEntries(keys.flatMap((row, r) => row.map((key, c) => [key, fills[r]![c]!]))));
			return;
		}
		const there = new Set(keys.flat());
		for (const key of Object.keys(fills ?? {}))
			if (!there.has(key)) throw new Error(`"cellFills" names "${key}", and there is no such cell`);
		setCellFills(el, fills ?? Object.fromEntries([...there].map((key) => [key, null])));
	}

	update(id: string, set: Record<string, unknown>): void {
		const { slideId, el } = findElement(this.content, id);
		const type = el.get("type") as string;
		const { box, look, text, data, cells, colWidths, cellFills: fills } = this.fields(type, set, slideId);
		if (type === "line")
			for (const [end, own] of [
				["from", "p1"],
				["to", "p2"],
			] as const) {
				if (look[own]) look[end] ??= null;
				else if (look[end] === null) look[own] = this.sheet(slideId).line(id)[own];
			}
		if (Object.keys(box).length > 0) this.sheet(slideId).setBox(id, box);
		for (const [key, value] of Object.entries(look))
			if (key === "from" || key === "to") this.sheet(slideId).attach(id, key, value as LineEnd | null);
			else setField(el, key, value);
		if (type === "line") this.sheet(slideId).pinEnds(id);
		if (text) updateRich(el.get("text"), text);
		if (data) this.chart(el, data);
		if (cells) {
			const rows = sorted(el.get("rows"));
			const cols = sorted(el.get("cols"));
			if (cells.length !== rows.length || cells.some((row) => row.length !== cols.length))
				throw new Error(
					`"cells" must have ${rows.length} rows of ${cols.length}. Use add_row, add_col, delete_row, delete_col to change the size first`,
				);
			cells.forEach((row, r) => row.forEach((value, c) => updateRich(cellText(el, `${rows[r]}:${cols[c]}`), cellMarkup(value))));
		}
		if (colWidths) this.widths(el, colWidths);
		if (fills !== undefined) this.fills(el, fills);
	}

	/** Keeps the ids of categories and series that keep their name, so that somebody editing a value there loses nothing. */
	chart(el: YMap, data: ChartData): void {
		const next = chartInit(data, this.random);
		const rename = new Map<string, string>();
		for (const [kind, name] of [
			["cats", "label"],
			["series", "name"],
		] as const) {
			const old = new Map(sorted(el.get(kind)).map((key) => [el.get(kind).get(key)[name], key]));
			for (const [key, entry] of Object.entries(next[kind] as Record<string, any>)) {
				rename.set(key, old.get(entry[name]) ?? key);
				old.delete(entry[name]);
			}
			const map = el.get(kind) as YMap;
			const keep = new Set<string>();
			for (const [key, entry] of Object.entries(next[kind] as Record<string, any>)) {
				const target = rename.get(key)!;
				keep.add(target);
				const color = entry.color ?? map.get(target)?.color;
				const value = kind === "series" ? { ...entry, color: color ?? null } : entry;
				if (JSON.stringify(map.get(target)) !== JSON.stringify(value)) map.set(target, value);
			}
			for (const key of [...map.keys()]) if (!keep.has(key)) map.delete(key);
		}
		const vals = el.get("vals") as Y.Map<number>;
		const want = new Map(
			Object.entries(next.vals as Record<string, number>).map(([key, value]) => [
				key
					.split(":")
					.map((part) => rename.get(part)!)
					.join(":"),
				value,
			]),
		);
		for (const key of [...vals.keys()]) if (!want.has(key)) vals.delete(key);
		for (const [key, value] of want) if (vals.get(key) !== value) vals.set(key, value);
	}

	run(op: Op, index: number): void {
		const { content, random } = this;
		const slide = (): string => {
			const id = this.id(op.slide, "slide");
			findSlide(content, id);
			this.touched.add(id);
			return id;
		};
		const element = (): { id: string; el: YMap } => {
			const id = this.id(op.id);
			const { slideId, el } = findElement(content, id);
			this.touched.add(slideId);
			this.elements.add(id);
			return { id, el };
		};
		switch (op.op) {
			case "add_slide": {
				const after = op.after === undefined ? undefined : op.after === null ? null : this.id(op.after, "after");
				const id = addSlide(content, { layout: String(op.layout ?? "content"), after, random });
				this.made(op, id, index);
				this.touched.add(id);
				const els = elsOf(findSlide(content, id));
				const byPh = new Map([...els].map(([key, el]) => [el.get("ph") as string, { key, el }]));
				const all = new Map(byPh);
				const missing = (ph: string, there: ReadonlyMap<string, unknown>): Error =>
					new Error(`Layout "${op.layout ?? "content"}" has no placeholder "${ph}". It has: ${[...there.keys()].join(", ") || "none"}`);
				for (const [ph, value] of Object.entries((op.content as Record<string, unknown> | undefined) ?? {})) {
					const target = byPh.get(ph);
					if (!target) throw missing(ph, byPh);
					if (target.el.get("type") === "image") setField(target.el, "asset", word(value));
					else target.el.set("text", newYText(markup(value)));
					byPh.delete(ph);
				}
				for (const [ph, name] of namesOf(op.placeholders)) {
					const target = all.get(ph);
					if (!target) throw missing(ph, all);
					this.made({ op: "add", as: name }, target.key, index);
					byPh.delete(ph);
				}
				// An agent never sees the prompts, so a placeholder it neither filled nor named would only be left over.
				for (const { key } of byPh.values()) els.delete(key);
				if (op.bg !== undefined) setField(findSlide(content, id), "bg", paint(op.bg));
				if (op.notes !== undefined) updateRich(findSlide(content, id).get("notes"), markup(op.notes));
				for (const spec of (op.elements as Record<string, unknown>[] | undefined) ?? []) {
					const { as, ...rest } = spec;
					const made = this.add(id, rest);
					if (as !== undefined) this.made({ op: "add", as }, made, index);
				}
				return;
			}
			case "update_slide": {
				const id = slide();
				if (op.layout !== undefined) {
					setLayout(content, id, String(op.layout), random);
					this.sheets.delete(id);
				}
				if (op.bg !== undefined) setField(findSlide(content, id), "bg", op.bg === null ? null : paint(op.bg));
				if (op.notes !== undefined) updateRich(findSlide(content, id).get("notes"), markup(op.notes));
				return;
			}
			case "duplicate_slide":
				this.made(op, duplicateSlide(content, slide(), random), index);
				return;
			case "move_slide":
				moveSlides(content, [slide()], op.after === null ? null : this.id(op.after, "after"), random);
				return;
			case "delete_slide": {
				const id = slide();
				deleteSlides(content, [id]);
				this.touched.delete(id);
				this.sheets.delete(id);
				return;
			}
			case "add": {
				const id = this.add(slide(), op.element as Record<string, unknown>);
				this.made(op, id, index);
				return;
			}
			case "update":
				this.update(element().id, op.set as Record<string, unknown>);
				return;
			case "replace_text": {
				const { el } = element();
				const text = (op.cell === undefined ? el.get("text") : cellText(el, String(op.cell))) as Y.Text | undefined;
				if (!text) throw new Error("This element has no text");
				const plain = plainText(readRich(text));
				const find = String(op.find);
				const at = plain.indexOf(find);
				if (find === "" || at === -1) throw new Error(`"${find}" is not in the text`);
				if (plain.indexOf(find, at + 1) !== -1) throw new Error(`"${find}" is there more than once; give more of the text around it`);
				replaceText(text, at, at + find.length, String(op.replace), attrsAt(readRich(text), at + 1));
				return;
			}
			case "delete": {
				const ids = this.ids(op.ids);
				const id = this.slideOf(ids);
				this.touched.add(id);
				this.sheet(id).delete(ids);
				return;
			}
			case "duplicate": {
				const ids = this.ids(op.ids);
				const from = this.slideOf(ids);
				const to = op.slide === undefined ? from : slide();
				this.touched.add(to);
				const clip = copyElements(content, from, ids, this.sheet(from));
				const made = this.sheet(to).paste(clip.elements, [distance(op, "dx") ?? 0, distance(op, "dy") ?? 0], random);
				made.forEach((id, i) => (this.created[`op${index}.${i}`] = id));
				return;
			}
			case "stack": {
				const ids = this.ids(op.ids);
				one(["front", "back", "forward", "backward"])(op.to);
				this.sheet(this.slideOf(ids)).restack(ids, op.to as Restack, random);
				return;
			}
			case "group": {
				const ids = this.ids(op.ids);
				this.made(op, this.sheet(this.slideOf(ids)).group(ids, random), index);
				return;
			}
			case "ungroup": {
				const id = this.id(op.id);
				const slideId = this.slideOf([id]);
				this.touched.add(slideId);
				for (const member of this.sheet(slideId).ungroup(id)) this.elements.add(member);
				return;
			}
			case "arrange": {
				const ids = this.ids(op.ids);
				const id = this.slideOf(ids);
				this.touched.add(id);
				arrange(content, id, ids, op.how as Arrangement, distance(op, "gap"), this.sheet(id));
				return;
			}
			case "add_row":
			case "add_col": {
				const { el } = element();
				if (el.get("type") !== "table") throw new Error("This element is not a table");
				const row = op.op === "add_row";
				const map = el.get(row ? "rows" : "cols") as YMap;
				const after = op.after === undefined ? undefined : op.after === null ? null : this.id(op.after, "after");
				const id = insertEntry(map, row ? "r_" : "c_", after, row ? { h: 1 } : { w: 1 }, random);
				const others = sorted(el.get(row ? "cols" : "rows"));
				const values = (op.cells as unknown[] | undefined) ?? [];
				if (values.length > others.length) throw new Error(`"cells" has ${values.length} values for ${others.length} places`);
				values.forEach((value, i) =>
					(el.get("cells") as YMap).set(row ? `${id}:${others[i]}` : `${others[i]}:${id}`, newYText(cellMarkup(value))),
				);
				this.made(op, id, index);
				return;
			}
			case "delete_row":
			case "delete_col": {
				const { el } = element();
				const row = op.op === "delete_row";
				deleteEntry(el, row ? "rows" : "cols", this.id(row ? op.row : op.col, row ? "row" : "col"));
				return;
			}
			case "theme": {
				const theme: Theme = op.id === undefined ? readTheme(content) : themeById(String(op.id));
				for (const [key, value] of Object.entries((op.colors as Record<string, unknown> | undefined) ?? {})) {
					if (!COLOR_TOKENS.includes(key as never)) throw new Error(`Unknown colour "${key}". Colours: ${COLOR_TOKENS.join(", ")}`);
					if (!isHex(value)) throw new Error(`Colour ${key} must be "#rrggbb"`);
					theme.colors[key as keyof Theme["colors"]] = value;
				}
				for (const [key, value] of Object.entries((op.fonts as Record<string, unknown> | undefined) ?? {})) {
					one(FONT_ROLES)(key);
					theme.fonts[key as keyof Theme["fonts"]] = one(FONT_FAMILIES)(value) as Theme["fonts"]["body"];
				}
				setTheme(content, theme);
				return;
			}
			default:
				throw new Error(`Unknown operation. Operations: ${OP_NAMES.join(", ")}`);
		}
	}
}

const sorted = (map: YMap): string[] =>
	[...map].sort(([a, x], [b, y]) => (x.order < y.order ? -1 : x.order > y.order ? 1 : a < b ? -1 : 1)).map(([id]) => id);

function chartData(value: unknown): ChartData {
	const data = value as ChartData;
	if (!Array.isArray(data?.categories) || !Array.isArray(data.series))
		throw new Error("must be { categories: [..], series: [{ name, values }] }");
	for (const series of data.series) {
		if (typeof series?.name !== "string" || !Array.isArray(series.values)) throw new Error("needs a name and values in every series");
		if (series.values.some((entry) => entry !== null && !Number.isFinite(entry)))
			throw new Error(`has a value in "${series.name}" that is not a number or null`);
		if (series.color != null) paint(series.color);
	}
	return { categories: data.categories.map(String), series: data.series };
}
/** Names for the placeholders of a new slide, by placeholder. */
function namesOf(value: unknown): [string, string][] {
	if (value === undefined) return [];
	const names = value !== null && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : null;
	if (!names?.every((entry): entry is [string, string] => typeof entry[1] === "string"))
		throw new Error('"placeholders" must be an object of names, such as { "title": "$t" }');
	return names;
}
function grid(value: unknown): string[][] {
	if (!Array.isArray(value) || value.length === 0 || !value.every((row) => Array.isArray(row) && row.length > 0))
		throw new Error("must be a list of rows, each a list of strings");
	return value.map((row: unknown[]) => row.map(String));
}

/** A grid for every cell, or only some cells by "row:col". Null as a whole takes all fills away, as it does for any field. */
type CellFills = (Color | null)[][] | Record<string, Color | null> | null;
function cellFills(value: unknown): CellFills {
	if (value === null) return null;
	const fill = (entry: unknown, where: string): Color | null => {
		try {
			return entry === null ? null : (paintOrNone(entry) as Color);
		} catch (error) {
			throw new Error(`${where} ${messageOf(error)}, or "none", or null`);
		}
	};
	if (Array.isArray(value) && value.every(Array.isArray))
		return value.map((row: unknown[], r) => row.map((entry, c) => fill(entry, `in row ${r + 1}, column ${c + 1}`)));
	if (typeof value !== "object" || Array.isArray(value))
		throw new Error('must be a list of rows, each a list of colours, or in "update" an object such as {"r_1:c_1":"accent"}');
	return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, fill(entry, `for ${key}`)]));
}

export const OP_NAMES = [
	"add_slide",
	"update_slide",
	"duplicate_slide",
	"move_slide",
	"delete_slide",
	"add",
	"update",
	"replace_text",
	"delete",
	"duplicate",
	"stack",
	"group",
	"ungroup",
	"arrange",
	"add_row",
	"add_col",
	"delete_row",
	"delete_col",
	"theme",
] as const;

const FIELD_OF: Record<string, string> = { x: "pos", y: "pos", w: "size", h: "size", size: "fontSize", data: "vals", colWidths: "cols" };

const TABLE_OPS = ["replace_text", "add_row", "add_col", "delete_row", "delete_col"];

/** Compares what the agent read with what is there now, for every operation that replaces or removes something. */
function checkBases(content: YMap, ops: Op[]): void {
	const conflicts: Conflict[] = [];
	const inBatch = (id: unknown): boolean => typeof id === "string" && id.startsWith("$");
	// Nothing is written before all bases are compared, so one reading serves all of them.
	const groups = new Groups();
	let deck: Deck | undefined;
	const read = (args: ReadArgs): string => {
		deck ??= readDeck(content.doc!);
		return readForAgent(content.doc!, args, deck);
	};
	ops.forEach((op, index) => {
		const compare = (
			address: string,
			base: unknown,
			current: string,
			parts: readonly string[],
			names: readonly string[],
			show: () => string,
		) => {
			if (typeof base !== "string")
				throw new DocumentError(
					"expected_required",
					`Operation ${index} (${op.op}): "base" is missing: pass the rev of ${address} that you read last`,
					{ op: index },
				);
			const was = base.split(".");
			const is = current.split(".");
			names.forEach((name, i) => {
				if (parts.includes(name) && was[i] !== is[i]) conflicts.push({ address, field: name, expected: base, current: show() });
			});
		};
		const element = (id: string): { el: YMap; show: () => string } => {
			try {
				const { el } = findElement(content, id);
				return { el, show: () => read({ element: id }) };
			} catch {
				throw new DocumentError("address_not_found", `Operation ${index} (${op.op}): ${id} does not exist (any more)`, { op: index });
			}
		};
		if (op.op === "update" && !inBatch(op.id)) {
			const id = String(op.id);
			const { el, show } = element(id);
			if (!op.set || typeof op.set !== "object")
				throw new DocumentError("invalid_operation", `Operation ${index} (update): "set" is missing`, { op: index });
			compare(
				id,
				op.base,
				elementRev(el, groups),
				[...new Set(Object.keys(op.set).map((key) => partOf(FIELD_OF[key] ?? key)))],
				PARTS,
				show,
			);
		} else if (op.op === "arrange" || op.op === "delete") {
			if (!Array.isArray(op.ids)) return;
			const bases =
				typeof op.base === "string" && op.ids.length === 1
					? { [String(op.ids[0])]: op.base }
					: ((op.base ?? {}) as Record<string, unknown>);
			for (const id of op.ids.map(String)) {
				if (inBatch(id)) continue;
				const { el, show } = element(id);
				compare(id, bases[id], elementRev(el, groups), op.op === "delete" ? PARTS : ["place"], PARTS, show);
			}
		} else if (TABLE_OPS.includes(op.op) && !inBatch(op.id)) {
			// Adding overwrites nothing, and the words that replace_text looks for are what it expects. A base is still compared.
			if (op.base === undefined && !op.op.startsWith("delete_")) return;
			const id = String(op.id);
			const { el, show } = element(id);
			compare(id, op.base, elementRev(el, groups), ["content"], PARTS, show);
		} else if (op.op === "theme") {
			compare("theme", op.base, themeRev(content), ["theme"], ["theme"], () => read({ slides: [] }));
		} else if ((op.op === "update_slide" || op.op === "delete_slide") && !inBatch(op.slide)) {
			const id = String(op.slide);
			const slide = slidesOf(content).get(id);
			if (!slide)
				throw new DocumentError("address_not_found", `Operation ${index} (${op.op}): ${id} does not exist (any more)`, { op: index });
			compare(id, op.base, slideRev(slide), op.op === "delete_slide" ? ["slide", "elements"] : ["slide"], ["slide", "elements"], () =>
				read({ slides: [id] }),
			);
		}
	});
	if (conflicts.length > 0)
		throw DocumentError.conflict("Nothing was changed: what you want to replace has changed after you read it", conflicts);
}

/**
 * Runs the operations in order and throws at the first problem. The caller works on a copy inside of a transaction (the
 * document authority does), so that a throw leaves nothing behind.
 */
export const runOps = (doc: Y.Doc, ops: Op[], random: Random = Math.random): Applied => runEdit(doc, ops, random).applied;

/** As `runOps`, with the deck as it is afterwards. */
export function runEdit(doc: Y.Doc, ops: Op[], random: Random = Math.random): { applied: Applied; deck: Deck } {
	if (!Array.isArray(ops) || ops.length === 0) throw new DocumentError("invalid_operation", "There are no operations");
	const plain = ops.map(withAddress);
	const content = contentOf(doc);
	checkBases(content, plain);
	const runner = new Runner(doc, random);
	plain.forEach((op, index) => {
		try {
			runner.run(op, index);
		} catch (error) {
			throw new DocumentError("invalid_operation", `Operation ${index} (${op.op}): ${messageOf(error)}`, { op: index });
		}
	});
	const slides = [...runner.touched].filter((id) => slidesOf(content).has(id));
	const there = new Set(slides.flatMap((id) => [...elsOf(findSlide(content, id)).keys()]));
	const deck = readDeck(doc);
	for (const slide of deck.slides) runner.sheets.get(slide.id)?.confirm(slide);
	const applied = {
		created: runner.created,
		slides,
		elements: [...runner.elements].filter((id) => there.has(id)),
		...checkSlides(deck, slides, { limit: MAX_FINDINGS }),
	};
	return { applied, deck };
}

/** The contract's `address` names a slide or an element, whichever the operation is about. */
function withAddress(op: Op): Op {
	if (typeof op?.op !== "string") throw new DocumentError("invalid_operation", 'Every operation needs "op"');
	if (typeof op.address !== "string") return op;
	const { address, ...rest } = op;
	return (address as string).startsWith("s_") ? { slide: address, ...rest } : { id: address, ...rest };
}
