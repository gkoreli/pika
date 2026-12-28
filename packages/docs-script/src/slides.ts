import { readRich } from "@pika/docs-canvas";
import {
	contentOf,
	type Deck,
	elementRev,
	elsOf,
	findSlide,
	fromMarkup,
	plainText,
	readDeck,
	richFromPlain,
	richToMarkup,
	runOps,
	type SlideElement,
	slideRev,
	themeById,
	themeRev,
} from "@pika/docs-slides";
import { DocumentError } from "@pika/documents";
import type { AgentThreadView } from "@pika/documents/authority";
import type * as Y from "yjs";
import { Draft, type Fields, number, object, type Part, ref, richFields, same, string } from "./draft.ts";
import { type Box, boxOf, cells, chartData, defaultStyle, gridCells, measure, split } from "./layout.ts";
import { refuse } from "./runtime.ts";

type SlidePart = Part & { items: Part[] };
const axes = ["x", "y", "w", "h"];
const collections: Record<string, string> = {
	shapes: "shape",
	texts: "text",
	lines: "line",
	charts: "chart",
	tables: "table",
	images: "image",
	groups: "group",
};
const readingOrder = (a: Part, b: Part) => Number(a.fields.y) - Number(b.fields.y) || Number(a.fields.x) - Number(b.fields.x);
const layouts: Record<string, string> = {
	"title-only": "heading",
	"Title Only": "heading",
	"title-and-body": "content",
	"Title and Content": "content",
};
const literal = (value: unknown) => richToMarkup(richFromPlain(string(value, "plain text")));

function project(el: SlideElement, place: string): Part {
	const { id, type, ph, ...rest } = el;
	const fields: Fields = { ...rest, type, placeholder: ph };
	delete fields.style;
	if ("style" in el) Object.assign(fields, el.style);
	const part: Part = { id, type, place, fields };
	if ("text" in el) {
		part.rich = el.text;
		Object.assign(fields, richFields(el.text));
	}
	if (el.type === "table") {
		fields.cells = el.rows.map((r) => el.cols.map((c) => richToMarkup(el.cells[r.id + ":" + c.id] ?? [])));
		fields.cellFills = el.rows.map((r) => el.cols.map((c) => el.cellFills[r.id + ":" + c.id] ?? null));
		fields.colWidths = el.cols.map((c) => c.w);
	}
	if (el.type === "chart") {
		fields.size = el.fontSize;
		fields.data = [
			["", ...el.series.map((s) => s.name)],
			...el.cats.map((c) => [c.label, ...el.series.map((s) => el.vals[s.id + ":" + c.id] ?? null)]),
		];
	}
	return part;
}

export class SlideDraft extends Draft {
	readonly kind = "slides";
	readonly deck: Deck;
	readonly doc: Y.Doc;
	readonly slides: SlidePart[] = [];
	readonly originalOrder: string[] = [];
	readonly priorOrder: string[] = [];
	readonly fits = new Map<string, { options: Fields; ceiling: number }>();
	readonly otherChanges: { id: string; kind: string; label: string }[] = [];
	readonly resolved: Record<string, string> = Object.create(null);
	private readonly logical = new Map<string, string>();
	private indexed = false;
	private readonly priorItems = new Map<string, Part[]>();
	private readonly shifted = new Set<string>();
	materialized = false;
	private manual = 0;

	constructor(doc: Y.Doc, old: Y.Doc | null, threads: AgentThreadView[] = []) {
		super(threads, old === doc ? "same" : old === null ? "unknown" : "compare");
		this.doc = doc;
		this.deck = readDeck(doc);
		if (old && old !== doc) {
			const prior = readDeck(old);
			this.prior.set("theme", { theme: prior.theme });
			for (const slide of prior.slides) {
				this.priorOrder.push(slide.id);
				this.prior.set(slide.id, { layout: slide.layout, bg: slide.bg, notes: slide.notes });
				const items = slide.elements.map((el) => project(el, slide.id));
				this.priorItems.set(slide.id, items);
				for (const item of items) this.prior.set(item.id, item.fields);
			}
			const current = new Map(this.deck.slides.map((s, i) => [s.id, { s, i }]));
			const previous = new Map(prior.slides.map((s, i) => [s.id, { s, i }]));
			for (const id of new Set([...current.keys(), ...previous.keys()])) {
				const a = previous.get(id),
					b = current.get(id);
				if (!a || !b || a.i !== b.i || !same(a.s, b.s))
					this.otherChanges.push({ id, kind: a ? (b ? "replaced" : "deleted") : "inserted", label: "Slide " + ((b ?? a)!.i + 1) });
			}
			if (!same(prior.theme, this.deck.theme)) this.otherChanges.push({ id: "theme", kind: "replaced", label: "Theme" });
		}
		for (const slide of this.deck.slides) {
			const p: SlidePart = {
				id: slide.id,
				type: "slide",
				place: slide.id,
				fields: { layout: slide.layout, bg: slide.bg, notes: slide.notes },
				items: slide.elements.map((el) => project(el, slide.id)),
			};
			this.slides.push(p);
			this.originalOrder.push(p.id);
			this.parts.set(p.id, p);
			for (const item of p.items) this.parts.set(item.id, item);
		}
	}

	override token(p: Part) {
		return ref(this.logical.get(p.id) ?? p.id, p.type);
	}
	// Layout changes can fill, remap or discard slots. Duplicating also creates
	// fresh ids for every nested element. Ask the native model for the resulting
	// tree on our private copy. No writes reach the owner's document here.
	private materialize() {
		this.charge(10000 + this.parts.size * 30);
		const result = runOps(this.doc, this.ops);
		this.materialized = true;
		Object.assign(this.resolved, result.created);
		this.ops.length = 0;
		this.lines.length = 0;
		const deck = readDeck(this.doc);
		const existing = new Set(this.parts.keys());
		this.slides.length = 0;
		this.parts.clear();
		for (const slide of deck.slides) {
			const item: SlidePart = {
				id: slide.id,
				type: "slide",
				place: slide.id,
				fields: { layout: slide.layout, bg: slide.bg, notes: slide.notes },
				items: slide.elements.map((el) => project(el, slide.id)),
			};
			this.slides.push(item);
			this.parts.set(item.id, item);
			for (const p of item.items) this.parts.set(p.id, p);
		}
		for (const id of this.parts.keys()) if (!existing.has(id)) this.made.add(id);
		for (const [alias, id] of Object.entries(this.resolved)) {
			const p = this.parts.get(id);
			if (!p) continue;
			this.parts.set(alias, p);
			this.logical.set(id, alias);
			const changed = this.changed.get(alias);
			if (changed) {
				this.changed.set(id, changed);
				this.changed.delete(alias);
			}
			const fitting = this.fits.get(alias);
			if (fitting) this.fits.set(id, fitting);
		}
	}
	private base(p: Part) {
		if (p.id.startsWith("$")) return undefined;
		const slide = findSlide(contentOf(this.doc), p.place);
		return (p.base ??= p.type === "slide" ? slideRev(slide) : elementRev(elsOf(slide).get(p.id)!));
	}
	private slide(value: unknown): SlidePart {
		if (typeof value === "number") {
			this.indexed = true;
			const slide = this.slides[value - 1];
			if (!slide) refuse(`There is no slide ${value}. Use numbers from 1 to ${this.slides.length}.`);
			return slide;
		}
		return this.part(value, "slide") as SlidePart;
	}
	private checkIndex(p: Part) {
		if (this.shifted.has(p.id))
			throw DocumentError.conflict("The order of the selected items changed. Read the slide again or use doc.get(id).", [
				{ address: p.id, current: p.id },
			]);
		if (!this.indexed || this.previous !== "compare" || p.place.startsWith("$")) return;
		const index = this.originalOrder.indexOf(p.place);
		if (index >= 0 && this.priorOrder[index] !== p.place)
			throw DocumentError.conflict(`Slide ${index + 1} is now ${p.place}. Read again and use the intended slide id.`, [
				{ address: p.place, current: p.place },
			]);
	}
	private layout(name: unknown) {
		const raw = string(name, "layout");
		const key = Object.hasOwn(layouts, raw) ? layouts[raw]! : raw;
		if (raw !== key) this.note(`${raw} means ${key}`);
		if (!Object.hasOwn(this.deck.layouts, key)) refuse(`Unknown layout ${raw}. Use ${Object.keys(this.deck.layouts).join(", ")}.`);
		return this.deck.layouts[key]!;
	}
	private area(s: SlidePart, at?: unknown): Box {
		if (typeof at === "string") {
			const slot = this.layout(s.fields.layout).placeholders.find((x) => x.id === at);
			if (!slot) refuse(`No ${at} slot on ${s.fields.layout}. Use area() for the interior.`);
			return boxOf({ ...slot });
		}
		if (at !== undefined) return boxOf(object(at, "at"));
		const title = s.items.find((p) => p.fields.placeholder === "title");
		const top = title ? Number(title.fields.y) + Number(title.fields.h) + 16 : 48;
		return { x: 56, y: top, w: this.deck.size.w - 112, h: this.deck.size.h - top - 48 };
	}
	private addSlide(input: Fields) {
		const layout = this.layout(input.layout ?? "content");
		const { notes = "", bg, after, ...values } = input;
		delete values.layout;
		const id = this.name();
		const slide: SlidePart = { id, place: id, type: "slide", fields: { notes, bg: bg ?? null, layout: layout.id }, items: [] };
		const content: Fields = {},
			placeholders: Fields = {};
		for (const slot of layout.placeholders) {
			const { x, y, w, h } = slot;
			const type = slot.kind;
			const ph: Part = {
				id: this.name(),
				place: id,
				type,
				fields: { ...defaultStyle(type), ...slot.style, type, x, y, w, h, placeholder: slot.id },
			};
			if (typeof slot.style?.size === "string") ph.fields.size = this.deck.theme.sizes[slot.style.size];
			placeholders[slot.id] = ph.id;
			if (type === "text") {
				const patch = { text: values[slot.id] ?? "" };
				this.words(ph, patch);
				if (values[slot.id] !== undefined) content[slot.id] = patch.text;
			} else if (values[slot.id] !== undefined) content[slot.id] = ph.fields.asset = values[slot.id];
			this.parts.set(ph.id, ph);
			slide.items.push(ph);
			delete values[slot.id];
		}
		if (Object.keys(values).length)
			refuse(
				`Layout ${layout.id} has no ${Object.keys(values)[0]} slot. Its slots are ${Object.keys(placeholders).join(", ") || "none"}. Use content for a body.`,
			);
		const op = {
			op: "add_slide",
			as: id,
			layout: layout.id,
			notes: literal(notes),
			bg,
			after: after == null ? after : this.slide(after).id,
			content,
			placeholders,
		};
		const pos = after === undefined ? this.slides.length : after === null ? 0 : this.slides.indexOf(this.slide(after)) + 1;
		this.slides.splice(pos, 0, slide);
		this.parts.set(id, slide);
		this.queue(op);
		this.track(id, id);
		return this.token(slide);
	}

	private cellFill(value: unknown) {
		if (value === "accent1") {
			this.note("accent1 means accent");
			return "accent";
		}
		return value === null ? null : string(value, "cell fill");
	}
	private encode(p: Part, patch: Fields) {
		if ("markup" in patch || "text" in patch) {
			if (!["shape", "text"].includes(p.type)) refuse("Use text on a shape or text box. For tables use setCell.");
			this.words(p, patch);
		}
		const { text, ...rest } = patch;
		Object.assign(p.fields, rest);
		if ("data" in patch) patch.data = chartData(patch.data);
		if ("cells" in patch) p.fields.cells = patch.cells = cells(patch.cells);
		if (p.type === "table" && ("cellFills" in patch || !p.fields.cellFills)) {
			const grid = p.fields.cells as string[][] | undefined;
			if (!grid) refuse("A table needs cells.");
			const fills = patch.cellFills;
			if (
				fills != null &&
				(!Array.isArray(fills) ||
					fills.length !== grid.length ||
					fills.some((row, i) => !Array.isArray(row) || row.length !== grid[i]!.length))
			)
				refuse("cellFills needs a colour or null for each cell. Use setCellFill(row,column,fill) for one cell.");
			this.charge(grid.length * grid[0]!.length);
			p.fields.cellFills = grid.map((row, r) => row.map((_, c) => this.cellFill(fills?.[r]?.[c] ?? null)));
			if ("cellFills" in patch) patch.cellFills = p.fields.cellFills;
		}
	}
	private add(s: SlidePart, type: string, input: Fields, grid = false) {
		const opts = this.fields(input);
		if (type === "chart") {
			opts.chart = opts.type;
			delete opts.type;
		}
		if ("type" in opts) refuse("Use the add method for the desired element type.");
		const { at, ...patch } = opts;
		if (type !== "line") {
			const manual = axes.some((k) => k in patch);
			if (at !== undefined && manual) refuse("Use either at or a box with x, y, w and h.");
			if (!manual) Object.assign(patch, this.area(s, at));
			else {
				boxOf(patch);
				if (!grid && ++this.manual === 12) this.note("For equal hand-placed shapes, try slide.grid(items,{cols:4}).");
			}
		}
		const p: Part = {
			id: this.name(),
			type,
			place: s.id,
			fields: { type, placeholder: null, ...defaultStyle(type), fill: null, stroke: null, opacity: 1, rot: 0 },
		};
		if (type === "shape" || type === "text") {
			patch.text ??= patch.markup === undefined ? "" : undefined;
			if (patch.markup !== undefined && patch.text === undefined) delete patch.text;
		}
		this.encode(p, patch);
		const op = { op: "add", as: p.id, slide: s.id, element: { type, ...patch } };
		this.queue(op);
		this.parts.set(p.id, p);
		s.items.push(p);
		this.track(s.id, p.id);
		return this.token(p);
	}
	private update(p: Part, input: Fields, refit = true) {
		this.checkIndex(p);
		const patch = this.fields(input);
		if (p.type === "slide") {
			for (const k of Object.keys(patch))
				if (!["notes", "bg", "layout"].includes(k))
					refuse(`Use slide.placeholder("${k}").text for slide content. Slide fields are layout, notes and bg.`);
			if ("layout" in patch) patch.layout = this.layout(patch.layout).id;
		}
		for (const k of Object.keys(patch)) {
			if (same(p.fields[k], patch[k]) && k !== "cells") delete patch[k];
			else this.guard(p, k);
		}
		if (!Object.keys(patch).length) return this.token(p);
		const base = this.base(p);
		if (p.type === "slide") {
			Object.assign(p.fields, patch);
			if ("notes" in patch) {
				// readDeck returns plain notes. Recover the current runs only
				// when editing existing notes so unchanged text keeps its style.
				if (!p.rich && !p.id.startsWith("$")) p.rich = readRich(findSlide(contentOf(this.doc), p.id).get("notes") as Y.Text);
				p.rich = this.plainEdit(p.rich, string(patch.notes, "notes"));
				patch.notes = richToMarkup(p.rich);
			}
			this.queue({ op: "update_slide", slide: p.id, base, ...patch });
			if ("layout" in patch) {
				this.track(p.place, p.id);
				this.materialize();
				return this.token(this.part(p.id));
			}
		} else {
			this.encode(p, patch);
			if (Object.keys(patch).length) this.queue({ op: "update", id: p.id, base, set: patch });
		}
		this.track(p.place, p.id);
		const fit = this.fits.get(p.id);
		if (refit && fit) {
			if ("size" in input) fit.ceiling = number(input.size, "size");
			this.fit(p, fit.options, fit.ceiling);
		}
		return this.token(p);
	}
	private fit(p: Part, options: Fields, ceiling = number(p.fields.size, "font size")) {
		const minimum = number(options.minSize ?? 12, "minSize");
		const lines = number(options.lines ?? Number.MAX_SAFE_INTEGER, "lines");
		if (minimum < 4 || minimum > 400 || !Number.isInteger(lines) || lines < 1)
			refuse("Use minSize between 4 and 400 and a positive line count.");
		this.fits.set(p.id, { options, ceiling });
		const fits = (size: number) => {
			const m = measure({ ...p, fields: { ...p.fields, size } }, this.deck.theme, (cost) => this.charge(cost));
			return m.lines <= lines && m.overflowX === 0 && m.overflowY === 0;
		};
		let lo = Math.ceil(minimum),
			hi = Math.max(lo, Math.floor(ceiling)),
			best = minimum;
		while (lo <= hi) {
			const mid = Math.floor((lo + hi) / 2);
			if (fits(mid)) {
				best = mid;
				lo = mid + 1;
			} else hi = mid - 1;
		}
		this.update(p, { size: best }, false);
		return fits(best);
	}

	private arrange(s: SlidePart, method: string, args: unknown[]) {
		if (!Array.isArray(args[0]) || args[0].length < 2) refuse("Select at least two elements.");
		const items = args[0].map((id: unknown) => this.part(id));
		if (items.some((p) => p.place !== s.id || p.type === "line" || p.type === "slide")) refuse("Arrange boxes on a single slide.");
		this.charge(items.length * 4);
		const how = string(args[1], "alignment");
		const x = method === "distribute" ? how === "x" : ["left", "center", "right"].includes(how);
		if (!(method === "distribute" ? ["x", "y"] : ["left", "center", "right", "top", "middle", "bottom"]).includes(how))
			refuse("Use left, center, right, top, middle or bottom for align, and x or y for distribute.");
		const axis = x ? "x" : "y",
			dim = x ? "w" : "h";
		const start = (p: Part) => number(p.fields[axis], axis),
			size = (p: Part) => number(p.fields[dim], dim);
		const a = Math.min(...items.map(start)),
			b = Math.max(...items.map((p) => start(p) + size(p)));
		if (method === "distribute") {
			const gap = args[2] === undefined ? (b - a - items.reduce((n, p) => n + size(p), 0)) / (items.length - 1) : number(args[2], "gap");
			let pos = a;
			for (const p of items.sort((x, y) => start(x) - start(y))) {
				this.update(p, { [axis]: pos });
				pos += size(p) + gap;
			}
		} else
			for (const p of items)
				this.update(p, {
					[axis]: ["left", "top"].includes(how) ? a : ["right", "bottom"].includes(how) ? b - size(p) : (a + b - size(p)) / 2,
				});
	}

	private onSlide(s: SlidePart, method: string, args: unknown[]): unknown {
		const [arg, opts] = args;
		if (method === "read") {
			const key = string(arg, "slide property");
			if (key === "elements" || key === "stackingOrder" || Object.hasOwn(collections, key)) {
				this.charge(s.items.length);
				const ordered = (list: Part[]) =>
					key === "stackingOrder" ? list : list.filter((p) => key === "elements" || p.type === collections[key]).sort(readingOrder);
				const items = ordered(s.items);
				const earlier = this.priorItems.get(s.id);
				if (earlier) {
					// Compare the two original snapshots. Moving an item inside the
					// script must not make a later selection conflict with itself.
					const initial = this.deck.slides.find((slide) => slide.id === s.id)!;
					this.charge(earlier.length + initial.elements.length);
					const before = ordered(earlier);
					const current = ordered(initial.elements.map((el) => project(el, s.id)));
					for (const [i, item] of current.entries()) if (before[i]?.id !== item.id) this.shifted.add(item.id);
				}
				return items.map((p) => this.token(p));
			}
			if (key === "title") refuse('Use slide.placeholder("title").text.');
			return this.read(s, key);
		}
		if (method === "area") return { ...this.area(s, arg), $area: true };
		if (method === "placeholder") {
			this.charge(s.items.length);
			const target = s.items.find((p) => p.fields.placeholder === arg);
			return target ? this.token(target) : null;
		}
		if (["addShape", "addText", "addTable", "addChart", "addImage"].includes(method))
			return this.add(s, method.slice(3).toLowerCase(), object(arg));
		if (["grid", "column", "row"].includes(method)) {
			const options = object(opts ?? {});
			const rows = gridCells(arg, options, this.area(s, options.at), method);
			this.charge(rows.length);
			return rows.map(({ item, style, box }) => {
				if (typeof item === "string" && this.parts.has(item)) {
					const p = this.part(item);
					if (p.place !== s.id || p.type === "slide" || p.type === "line") refuse("Only arrange existing boxes from this slide.");
					return this.update(p, { ...style, ...box });
				}
				const values = typeof item === "string" || typeof item === "number" ? { text: String(item) } : object(item, "grid item");
				if ([...axes, "at", "width", "height"].some((k) => k in values || k in style))
					refuse("Grid sets the box. Omit the position and size of each cell.");
				return this.add(s, "shape", { ...style, ...values, ...box }, true);
			});
		}
		if (method === "align" || method === "distribute") return this.arrange(s, method, args);
		if (method === "connect") {
			const a = this.part(arg),
				b = this.part(opts);
			if (a.place !== s.id || b.place !== s.id) refuse("Both ends must be on this slide.");
			return this.add(s, "line", { ...object(args[2] ?? {}), from: a.id + ".right", to: b.id + ".left" });
		}
		if (method === "moveAfter") {
			const other = arg === null ? null : this.slide(arg);
			if (other === s) refuse("Choose a different slide to follow.");
			this.checkIndex(s);
			this.slides.splice(this.slides.indexOf(s), 1);
			this.slides.splice(other ? this.slides.indexOf(other) + 1 : 0, 0, s);
			this.queue({ op: "move_slide", slide: s.id, after: other?.id ?? null });
			this.track(s.id, s.id);
			return null;
		}
		if (method === "duplicate") {
			const id = this.name();
			this.queue({ op: "duplicate_slide", slide: s.id, as: id });
			this.track(id, id);
			this.materialize();
			return this.token(this.part(id));
		}
		return refuse(`Unknown slide method ${method}. Try placeholder, addShape or grid.`);
	}

	handle(id: string, method: string, args: unknown[]): unknown {
		const [arg, second] = args;
		if (id === "doc") {
			if (method === "read") {
				if (arg === "slides") {
					this.indexed = true;
					this.charge(this.slides.length);
					return this.slides.map((s) => this.token(s));
				}
				if (arg === "layouts") return Object.values(this.deck.layouts);
				if (arg === "size") return this.deck.size;
				if (arg === "width" || arg === "height") {
					this.note("doc." + arg + " means doc.size." + (arg === "width" ? "w" : "h"));
					return arg === "width" ? this.deck.size.w : this.deck.size.h;
				}
				if (arg === "theme") {
					this.seen({ id: "theme", type: "theme", place: "theme", fields: {} }, "theme");
					return this.deck.theme;
				}
			}
			if (method === "splitArea") return split(boxOf(object(arg)), second, args[2], args[3]);
			if (method === "slide") return this.token(this.slide(arg));
			if (method === "addSlide") return this.addSlide(object(arg, "addSlide"));
			if (method === "setTheme") {
				this.guard({ id: "theme", type: "theme", place: "theme", fields: { theme: this.deck.theme } }, "theme");
				const name = string(arg, "theme");
				const theme = themeById(name);
				this.deck.theme = { ...theme, colors: { ...theme.colors, ...object(second ?? {}) } };
				this.queue({ op: "theme", base: themeRev(contentOf(this.doc)), id: name, colors: second });
				for (const s of this.slides) this.track(s.id, s.id);
				return null;
			}
			if (["find", "one", "inspect"].includes(method))
				return this.search(
					this.slides.flatMap((s) => s.items),
					method,
					arg,
				);
			refuse(`Unknown deck member ${String(arg ?? method)}. Try slides, slide(1), addSlide or get(id).`);
		}
		const p = this.part(id);
		if (method === "set") return this.update(p, object(arg, "set"));
		if (method === "remove") {
			this.checkIndex(p);
			this.guard(p, "*");
			const s = this.slide(p.place);
			if (p.type === "slide") {
				for (const el of s.items) {
					this.guard(el, "*");
					this.parts.delete(el.id);
				}
				this.queue({ op: "delete_slide", slide: p.id, base: this.base(p) });
				this.slides.splice(this.slides.indexOf(s), 1);
			} else {
				this.queue({ op: "delete", ids: [p.id], base: this.base(p) });
				s.items.splice(s.items.indexOf(p), 1);
			}
			this.parts.delete(id);
			this.parts.delete(p.id);
			this.track(s.id, p.id);
			return null;
		}
		if (p.type === "slide") {
			const slide = p as SlidePart;
			if (["find", "one", "inspect"].includes(method)) return this.search(slide.items, method, arg);
			return this.onSlide(slide, method, args);
		}
		if (method === "read") {
			if (arg === "box") return { ...boxOf(p.fields), $area: true };
			if (arg === "slide") return this.token(this.part(p.place));
			if (arg === "cells" && p.type === "table") {
				this.seen(p, "cells");
				return (p.fields.cells as string[][]).map((row) => row.map((v) => plainText(fromMarkup(v))));
			}
			return this.read(p, string(arg, "property"));
		}
		if (method === "replaceText") {
			const before = string(p.fields.text, "element text"),
				match = string(arg, "find"),
				next = string(second, "replacement");
			const at = before.indexOf(match);
			if (!match || at === -1 || before.indexOf(match, at + 1) !== -1)
				refuse(`Expected one occurrence of ${match}. Current text: ${before.slice(0, 300)}.`);
			this.seen(p, "text");
			return this.update(p, { text: before.slice(0, at) + next + before.slice(at + match.length) });
		}
		if (method === "measure") return measure(p, this.deck.theme, (n) => this.charge(n));
		if (method === "fit") return this.fit(p, object(arg ?? {}));
		if ((method === "setCell" || method === "setCellFill") && p.type === "table") {
			const field = method === "setCell" ? "cells" : "cellFills";
			const r = number(arg, "row"),
				c = number(second, "column");
			const grid = p.fields[field] as (string | null)[][];
			if (!Number.isInteger(r) || !Number.isInteger(c) || grid[r]?.[c] === undefined)
				refuse("Use a zero-based row and column within the table.");
			// Compare the selected field and row/column identities only.
			// Start any replacement matrix from the live slide.
			const old = this.prior.get(p.id);
			const priorCells = old?.[field] as (string | null)[][] | undefined;
			const sameSlot = (key: "rows" | "cols", index: number) => {
				const id = (f?: Fields) => (f?.[key] as { id: string }[] | undefined)?.[index]?.id;
				return id(old) === id(p.fields);
			};
			const key = field + "[" + r + "][" + c + "]";
			const read = this.reads.get(p.id);
			const current = grid[r]![c]!;
			const text = args[2];
			if (field === "cells" && text !== null && typeof text !== "string" && typeof text !== "number")
				refuse("Set a cell to a string, number or null.");
			const value = field === "cells" ? literal(String(text ?? "")) : this.cellFill(text);
			if (value === current) return this.token(p);
			if (this.previous !== "same" && !p.id.startsWith("$") && !this.made.has(p.id) && !read?.has(field) && !read?.has(key)) {
				if (!sameSlot("rows", r) || !sameSlot("cols", c) || priorCells?.[r]?.[c] !== current) {
					const present = field === "cells" ? plainText(fromMarkup(current)).slice(0, 320) : current;
					throw DocumentError.conflict(
						`${p.id}.${key} changed or has no retained observation. Current value: ${JSON.stringify(present)}. Read table.${field} before replacing it.`,
						[{ address: p.id, field: key, current: present }],
					);
				}
			}
			this.seen(p, key);
			this.charge(grid.length * grid[0]!.length);
			const next = grid.map((row) => row.slice());
			next[r]![c] = value;
			p.fields[field] = next;
			const row = (p.fields.rows as { id: string }[] | undefined)?.[r];
			const col = (p.fields.cols as { id: string }[] | undefined)?.[c];
			const set = field === "cellFills" && row && col ? { cellFills: { [row.id + ":" + col.id]: value } } : { [field]: next };
			this.queue({ op: "update", id: p.id, base: this.base(p), set });
			this.track(p.place, p.id);
			return this.token(p);
		}
		return refuse(`Unknown ${p.type} method ${method}. Use set({...}) or remove().`);
	}
}
