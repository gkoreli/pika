/**
 * A proposal stores the changed fields, including the old values. A whole
 * inserted/deleted slide is one field. An edit of an existing slide names
 * only the fields it changes. Keep the canvas's ids, order keys and rich
 * text intact across partial decisions and subsequent edits by the agent.
 */
import * as Y from "yjs";
import { byOrder } from "./order.ts";
import { newYText, plainText, readRich, updateRich } from "./text/rich.ts";
import type { RichText } from "./text/types.ts";
import type { YMap } from "./ymap.ts";

type Value = ["v", unknown] | ["m", [string, Value][]] | ["t", RichText] | null;
type Field = [path: string[], before: Value, after: Value];
interface Part {
	detail?: string;
	key: string;
	label: string;
	kind: "inserted" | "deleted" | "replaced";
	anchor?: { kind: string; data: Record<string, string>; label: string; quote: string };
	payload: Field[];
	elements?: { id: string; kind: Part["kind"] }[];
}
const keys = (a: YMap, b: YMap) => new Set([...a.keys(), ...b.keys()]);
function value(x: unknown): Value {
	if (x === undefined) return null;
	if (x instanceof Y.Map) return ["m", [...x.keys()].sort().map((k): [string, Value] => [k, value(x.get(k))])];
	if (x instanceof Y.Text) return ["t", readRich(x)];
	return ["v", x];
}
function unpack(x: Value): unknown {
	if (x === null) return;
	if (x[0] === "t") return newYText(x[1]);
	if (x[0] === "m") return new Y.Map(x[1].map(([key, v]) => [key, unpack(v)] as [string, unknown]));
	return x[1];
}
function diff(before: unknown, after: unknown, path: string[], fields: Field[]) {
	if (before === after) return;
	if (before instanceof Y.Map && after instanceof Y.Map) {
		for (const k of keys(before, after)) diff(before.get(k), after.get(k), [...path, k], fields);
		return;
	}
	const old = value(before),
		next = value(after);
	if (JSON.stringify(old) !== JSON.stringify(next)) fields.push([path, old, next]);
}
function target(root: YMap, path: string[]): YMap | undefined {
	let here = root;
	for (let i = 0; i < path.length - 1; i++) {
		here = here.get(path[i]!);
		if (!(here instanceof Y.Map)) return;
	}
	return here;
}
function write(root: YMap, fields: Field[]) {
	for (const [path, , next] of fields) {
		const container = target(root, path)!;
		const key = path.at(-1)!;
		const current = container.get(key);
		if (!next) container.delete(key);
		else if (current instanceof Y.Text && next[0] === "t") updateRich(current, next[1]);
		else container.set(key, unpack(next));
	}
}

/** Derive text from the saved patch, including proposals made before cards
 * showed words. Do not store another copy or change the comparison values. */
function words(path: string[], entry: Value): string | undefined {
	if (!entry) return;
	if (entry[0] === "t") return plainText(entry[1]);
	if (entry[0] === "m") {
		const lines: string[] = [];
		for (const [k, v] of entry[1]) {
			const text = words([...path, k], v);
			if (text) lines.push(text);
		}
		return lines.length ? lines.join("\n") : undefined;
	}
	const v = entry[1];
	switch (path.at(-2)) {
		case "cats":
			return (v as { label: string }).label;
		case "series":
			return (v as { name: string }).name;
		case "vals":
			return String(v);
	}
	if (["name", "text", "yTitle", "notes"].includes(path.at(-1)!) && typeof v === "string") return v;
}

function styles(text: RichText): string {
	// Splitting a run when typing does not itself change its formatting.
	const marks = new Set<string>();
	for (const para of text) {
		if (Object.keys(para.attrs).length) marks.add(JSON.stringify(para.attrs));
		for (const run of para.runs) if (Object.keys(run.attrs).length) marks.add(JSON.stringify(run.attrs));
	}
	return [...marks].join("\n");
}

function excerpt(text: string, other: string) {
	const limit = 2000,
		context = 72;
	if (text.length <= limit) return { text };
	// Two long notes may have the same first 2,000 characters. Keep the
	// first actual difference in the excerpt, including for an owner edit.
	let same = 0;
	while (same < text.length && text[same] === other[same]) same++;
	let start = same < limit - context ? 0 : same - context;
	if (start && /[\uDC00-\uDFFF]/.test(text[start]!)) start--;
	const prefix = start ? "…" : "";
	let end = start + limit - prefix.length;
	if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end]!)) end--;
	return { text: prefix + text.slice(start, end), cut: true as const, fullText: text };
}

const LOOKS = new Set([
	"fill",
	"stroke",
	"strokeWidth",
	"dash",
	"shape",
	"radius",
	"opacity",
	"bg",
	"bold",
	"italic",
	"underline",
	"color",
	"font",
	"fontSize",
	"align",
	"vAlign",
	"lineHeight",
	"gap",
	"list",
	"inset",
	"headerRow",
	"banded",
	"cellFills",
	"chart",
	"stacked",
	"horizontal",
	"legend",
	"labels",
	"startHead",
	"endHead",
	"startArrow",
	"endArrow",
	"route",
]);

function describeFields(fields: Field[], live?: YMap) {
	const current: string[] = [];
	let missing = false;
	const before: string[] = [],
		after: string[] = [];
	let formatting = false;
	for (const [path, a, b] of fields) {
		const left = words(path, a),
			right = words(path, b);
		if (live) {
			const container = target(live, path);
			const now = value(container?.get(path.at(-1)!));
			if (!container || (a?.[0] === "m" && !now)) missing = true;
			const text = words(path, now);
			if (text !== undefined && (left !== right || text !== left)) current.push(text);
			if (right !== undefined && left === right && text !== left) after.push(right);
		}
		if (left !== right) {
			if (left !== undefined) before.push(left);
			if (right !== undefined) after.push(right);
		}
		if (a?.[0] === "t" && b?.[0] === "t") {
			formatting ||= left === right || styles(a[1]) !== styles(b[1]);
		} else if (LOOKS.has(path[4] ?? path[2]!)) {
			formatting = true;
		}
	}
	const was = before.join("\n");
	const proposed = after.join("\n");
	const now = current.join("\n");
	return {
		...(current.length && { current: excerpt(now, proposed) }),
		...(missing && { missing: true }),
		...(before.length && { before: excerpt(was, proposed) }),
		...(after.length && { after: excerpt(proposed, current.length ? now : was) }),
		...(formatting && { formatting }),
	};
}

/** A comparison belongs to the field that produced it. The order of the
 * patch (often notes first) need not be the order of elements on the page. */
function describeParts(part: Part, page: YMap | undefined, live: YMap | undefined) {
	const names = new Map<string, string>();
	const saved = new Map<string, Value>();
	for (const [path, a, b] of part.payload) {
		if (path.length === 4 && path[2] === "els") saved.set(path[3]!, b ?? a);
		if (path.length === 2) {
			const map = b ?? a;
			const els = map?.[0] === "m" && map[1].find(([name]) => name === "els")?.[1];
			if (els && els[0] === "m") for (const [id, value] of els[1]) saved.set(id, value);
		}
	}
	const element = (id: string): YMap | undefined => page?.get("els")?.get(id);
	const prop = (id: string, key: string) => {
		const map = saved.get(id);
		const value = map?.[0] === "m" && map[1].find(([name]) => name === key)?.[1];
		return element(id)?.get(key) ?? (value ? value[1] : undefined);
	};
	const counts = new Map<string, number>();
	for (const { id } of part.elements ?? []) {
		const type = prop(id, "type");
		const name =
			prop(id, "ph") === "title"
				? "Title"
				: type === "text"
					? "Text box"
					: type === "table"
						? "Table cell"
						: type === "edge"
							? "Line"
							: type === "node"
								? "Shape"
								: type
									? type[0].toUpperCase() + type.slice(1)
									: "Element";
		names.set(id, name);
		counts.set(name, (counts.get(name) ?? 0) + 1);
	}
	const ordinal = new Map<string, number>();
	for (const [id, name] of names) {
		if (counts.get(name)! < 2) continue;
		const index = (ordinal.get(name) ?? 0) + 1;
		ordinal.set(name, index);
		names.set(id, name + " " + index);
	}
	const indices = new Map<string, Map<string, number>>();
	function number(id: string, axis: string, key: string) {
		const cache = id + ":" + axis;
		let positions = indices.get(cache);
		if (!positions) {
			const entries: { id: string; order: string }[] = [];
			const source = element(id)?.get(axis) as YMap | undefined;
			for (const [id, item] of source ?? []) entries.push({ id, order: item.order });
			const map = saved.get(id);
			const added = map?.[0] === "m" && map[1].find(([name]) => name === axis)?.[1];
			if (!entries.length && added && added[0] === "m") {
				for (const [id, item] of added[1]) if (item?.[0] === "v") entries.push({ id, order: (item[1] as { order: string }).order });
			}
			positions = new Map(entries.sort(byOrder).map((item, i) => [item.id, i + 1]));
			indices.set(cache, positions);
		}
		return positions.get(key) ?? key;
	}
	function label(path: string[]) {
		if (path[2] === "notes") return "Speaker notes";
		if (path[2] === "name") return "Page name";
		if (path[2] !== "els") return part.label;
		const id = path[3] ?? "";
		const name = names.get(id) ?? (prop(id, "type") === "edge" ? "Line" : "Shape");
		const [a, b] = (path[5] ?? "").split(":");
		if (path[4] === "yTitle") return name + " · Axis title";
		if (a && b && path[4] === "cells") return name + " · R" + number(id, "rows", a) + " C" + number(id, "cols", b);
		if (a && b && path[4] === "vals") return name + " · Series " + number(id, "series", a) + " · Category " + number(id, "cats", b);
		if (a && path[4] === "series") return name + " · Series " + number(id, "series", a);
		if (a && path[4] === "cats") return name + " · Category " + number(id, "cats", a);
		return name;
	}
	const comparisons: ({ label: string } & ReturnType<typeof describeFields>)[] = [];
	function collect(path: string[], a: Value, b: Value) {
		// A newly added or removed slide/element is stored as one map.
		if (!a && b?.[0] === "m") {
			for (const [key, value] of b[1]) collect([...path, key], null, value);
		} else if (!b && a?.[0] === "m") {
			for (const [key, value] of a[1]) collect([...path, key], value, null);
		} else {
			const pair = describeFields([[path, a, b]], live);
			if (pair.before || pair.after || pair.current) comparisons.push({ label: label(path), ...pair });
		}
	}
	for (const field of part.payload) collect(...field);
	const targets = [...names.values()];
	if (part.payload.some(([path]) => path[2] === "notes")) targets.push("Speaker notes");
	return { ...(comparisons.length && { comparisons }), ...(part.kind === "replaced" && targets.length && { targets }) };
}

/** The two models share ordered pages and an els map. A slide is
 * decided as a unit. A diagram additionally admits individual elements. */
export function canvasReview(kind: "slides" | "diagram") {
	const deck = kind === "slides";
	const root = (doc: Y.Doc) => doc.getMap<unknown>(deck ? "content" : "diagram");
	const list = deck ? "slides" : "pages";
	const singular = deck ? "slide" : "page";
	const pages = (doc: Y.Doc) => root(doc).get(list) as Y.Map<YMap>;
	function compare(before: Y.Doc, after: Y.Doc): Part[] {
		const parts: Part[] = [];
		const a = root(before),
			b = root(after);
		for (const key of keys(a, b)) {
			if (key === list) continue;
			const payload: Field[] = [];
			diff(a.get(key), b.get(key), [key], payload);
			if (payload.length) parts.push({ key: "document:" + key, label: key[0]!.toUpperCase() + key.slice(1), kind: "replaced", payload });
		}
		const old = pages(before),
			next = pages(after);
		const ordered = [...keys(old, next)].map((id) => ({ id, order: (next.get(id) ?? old.get(id))!.get("order") as string })).sort(byOrder);
		const numbers = new Map(
			[...next]
				.map(([id, page]) => ({ id, order: page.get("order") as string }))
				.sort(byOrder)
				.map(({ id }, i) => [id, i + 1]),
		);
		for (const [index, { id }] of ordered.entries()) {
			const left = old.get(id),
				right = next.get(id);
			const page = (right ?? left)!;
			const number = numbers.get(id) ?? index + 1;
			const name: string = deck ? (right ? "Slide " + number : "Slide") : page.get("name") || "Page " + number;
			const add = (payload: Field[], from: unknown, to: unknown, el?: string) => {
				if (!payload.length) return;
				const item = (to ?? from) as YMap;
				const elements = new Map<string, Part["kind"]>();
				if (!el && (!from || !to)) {
					for (const key of (item.get("els") as YMap).keys()) elements.set(key, from ? "deleted" : "inserted");
				} else if (!el) {
					for (const [path, a, b] of payload) {
						if (path[2] !== "els" || !path[3]) continue;
						elements.set(path[3], path.length > 4 ? "replaced" : !a ? "inserted" : !b ? "deleted" : "replaced");
					}
				}
				const type = item.get("type");
				const noun = !el ? singular : type === "edge" ? "line" : type === "group" ? "group" : "shape";
				const text = String(item.get("text") ?? "").replace(/\n$/, "");
				const bodies = deck ? [...(page.get("els") as Y.Map<YMap>).values()] : [];
				const title = String(
					(bodies.find((e) => e.get("ph") === "title") ?? bodies.find((e) => String(e.get("text") ?? "").trim()))?.get("text") ?? "",
				)
					.trim()
					.replace(/\s+/g, " ");
				// Keep the whole name for the card's tooltip and accessible name.
				// The compact anchor names the page by number only when needed.
				const words = text.trim().replace(/\s+/g, " ") || noun[0]!.toUpperCase() + noun.slice(1);
				const showPage = !!el && next.size > 1;
				const label = el ? (showPage ? name + " · " : "") + words : title ? name + " · " + title : name;
				const anchorLabel = showPage ? "P" + number + " · " + words : label;
				const keysChanged = new Set(payload.map(([path]) => path[4] ?? path[2]));
				const fieldsChanged = [
					keysChanged.has("text") && "text",
					["color", "fill", "stroke"].some((k) => keysChanged.has(k)) && "colour",
					["pos", "x", "y", "order"].some((k) => keysChanged.has(k)) && "position",
				]
					.filter(Boolean)
					.join(" and ");
				const added = [...elements.values()].filter((kind) => kind === "inserted").length;
				const deleted = [...elements.values()].filter((kind) => kind === "deleted").length;
				const edited = elements.size - added - deleted;
				const count = (n: number) => n + (n === 1 ? " element" : " elements");
				const detail = !from
					? "New " + noun
					: !to
						? "Deleted " + noun
						: elements.size
							? [
									edited && (fieldsChanged || "Edits") + " · " + count(edited),
									added && "Adds " + count(added),
									deleted && "Deletes " + count(deleted),
								]
									.filter(Boolean)
									.join(", ")
							: fieldsChanged || "Edits " + noun;
				parts.push({
					key: el ? "el:" + id + ":" + el : singular + ":" + id,
					label,
					detail,
					anchor: {
						kind: el ? "element" : singular,
						data: { [singular]: id, ...(el && { el }) },
						label: anchorLabel.slice(0, 180),
						quote: text.slice(0, 180),
					},
					...(elements.size && { elements: [...elements].map(([id, kind]) => ({ id, kind })) }),
					kind: !from ? "inserted" : !to ? "deleted" : "replaced",
					payload,
				});
			};
			const fields: Field[] = [];
			if (!left || !right || deck) diff(left, right, [list, id], fields);
			else {
				for (const k of keys(left, right)) {
					if (k !== "els") diff(left.get(k), right.get(k), [list, id, k], fields);
				}
				const l = left.get("els") as YMap,
					r = right.get("els") as YMap;
				for (const el of keys(l, r)) {
					const change: Field[] = [];
					diff(l.get(el), r.get(el), [list, id, "els", el], change);
					add(change, l.get(el), r.get(el), el);
				}
			}
			add(fields, left, right);
		}
		return parts;
	}
	function inspect(live: Y.Doc, places: readonly Part[]): Map<string, string> {
		const conflicts = new Map<string, string>();
		const content = root(live);
		for (const place of places) {
			for (const [path, old] of place.payload) {
				const object = target(content, path);
				if (!object || JSON.stringify(value(object.get(path.at(-1)!))) !== JSON.stringify(old)) {
					conflicts.set(place.key, "This place has changed since the proposal.");
					break;
				}
			}
		}
		if (!deck) checkLinks(pages(live), places, conflicts);
		return conflicts;
	}
	return {
		compare,
		inspect,
		describe(live: Y.Doc, part: Part, stale: boolean) {
			const rootMap = stale ? root(live) : undefined;
			const pageId = part.anchor?.data[singular];
			const page = pageId ? pages(live).get(pageId) : undefined;
			const description = { ...describeFields(part.payload, rootMap), ...describeParts(part, page, rootMap) };
			if (deck && part.kind === "deleted" && part.anchor?.kind === "slide") {
				// Existing open proposals may still have the old ordinal. The
				// action already says “Deleted”, so keep just the slide title.
				return { ...description, label: part.label.replace(/^(?:Deleted slide|Slide \d+)(?= · |$)/, "Slide") };
			}
			if (!deck || part.kind !== "replaced" || !part.anchor?.data.slide) return description;
			const notes = part.payload.find(([path]) => path[2] === "notes");
			if (!notes) return description;
			return {
				...description,
				notes: { before: words(notes[0], notes[1]) ?? "", after: words(notes[0], notes[2]) ?? "" },
				anchor: { ...part.anchor, data: { ...part.anchor.data, notes: "1" } },
			};
		},
		write(doc: Y.Doc, places: readonly Part[], showRemoved = false) {
			const content = root(doc);
			doc.transact(() => {
				for (const place of places) {
					const fields = showRemoved
						? place.payload.filter(
								([path, , next]) => next || path[0] !== list || !(path.length === 2 || (deck && path.length === 4 && path[2] === "els")),
							)
						: place.payload;
					write(content, fields);
				}
			});
		},
	};
}

/** validateDiagram allows detached lines (they draw at stored endpoints).
 * A decision must not silently detach one. Check both a proposed line
 * whose target was lost, and a live line left by a partial deletion. */
function checkLinks(pages: Y.Map<YMap>, places: readonly Part[], bad: Map<string, string>) {
	const affected = new Map<string, Part[]>();
	for (const part of places) {
		const page = part.anchor?.data.page;
		if (!page || !part.anchor?.data.el) continue;
		if (!affected.has(page)) affected.set(page, []);
		affected.get(page)!.push(part);
	}
	for (const [id, parts] of affected) {
		const live = pages.get(id)?.get("els") as YMap | undefined;
		if (!live) continue;
		const byId = new Map(parts.map((p) => [p.anchor!.data.el!, p]));
		const refs = (el: YMap) => [el.get("from")?.el, el.get("to")?.el, el.get("parent")] as (string | undefined)[];
		// Excluding a dependent edit can invalidate another. Each pass
		// either removes a choice or reaches a fixed point.
		let changed = true;
		while (changed) {
			changed = false;
			const accepted = (el: string) => {
				const part = byId.get(el);
				return part && !bad.has(part.key) ? part : undefined;
			};
			for (const name of new Set([...live.keys(), ...byId.keys()])) {
				const part = accepted(name);
				if (part?.kind === "deleted") continue;
				const old = live.get(name);
				const ends = old ? refs(old) : [];
				if (part) {
					for (const [path, , next] of part.payload) {
						if (path.length === 4 && next?.[0] === "m") {
							const values = new Map(next[1]);
							for (const [index, k] of ["from", "to", "parent"].entries()) {
								const x = values.get(k);
								if (x?.[0] === "v") ends[index] = index === 2 ? (x[1] as string) : (x[1] as { el?: string } | null)?.el;
							}
						} else {
							const index = ["from", "to", "parent"].indexOf(path[4]!);
							if (index < 0) continue;
							const x = next?.[0] === "v" ? next[1] : undefined;
							ends[index] = index === 2 ? (x as string) : (x as { el?: string } | undefined)?.el;
						}
					}
				}
				for (const end of ends) {
					if (!end) continue;
					const target = accepted(end);
					const refused = target?.kind === "deleted" ? target : !target && !live.has(end) ? part : undefined;
					if (refused && !bad.has(refused.key)) {
						bad.set(refused.key, "A line or group needs a shape that would be missing.");
						changed = true;
					}
				}
			}
		}
	}
}
