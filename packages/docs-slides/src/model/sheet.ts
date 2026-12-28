import {
	type Box,
	bounds,
	byOrder,
	keysAfter,
	newId,
	newYText,
	orderBetween,
	ordersBetween,
	type Random,
	type RichText,
	setField,
	unionBounds,
	type YMap,
} from "@pika/docs-canvas";
import * as Y from "yjs";
import { basePlace, elsOf, findSlide, followEnds, readLayouts, repairParents, slidesOf } from "./doc.ts";
import type { Layout, LineElement, LineEnd, Slide, SlideElement } from "./types.ts";

/** Fields of a new element. `pos` and `size` may be left out for a placeholder. */
export type ElementInit = { type: SlideElement["type"]; text?: RichText; cells?: Record<string, RichText> } & Record<string, unknown>;

const NESTED = ["rows", "cols", "cats", "series", "vals", "cellFills"] as const;

function buildElement(init: ElementInit): YMap {
	const map = new Y.Map() as YMap;
	for (const [key, value] of Object.entries(init)) {
		if (value === undefined || value === null) continue;
		if (key === "text") map.set("text", newYText(value as RichText));
		else if (key === "cells")
			map.set("cells", new Y.Map(Object.entries(value as Record<string, RichText>).map(([k, v]) => [k, newYText(v)])));
		else if ((NESTED as readonly string[]).includes(key)) map.set(key, new Y.Map(Object.entries(value as object)));
		else map.set(key, value);
	}
	if ((init.type === "text" || init.type === "shape") && init.text === undefined) map.set("text", newYText([]));
	// It is there from the start: of two maps made at once for the first fills, one would be lost.
	if (init.type === "table" && !init.cellFills) map.set("cellFills", new Y.Map());
	return map;
}

const round = (value: number): number => Math.round(value * 100) / 100;

export type Restack = "front" | "back" | "forward" | "backward";

type Placed = Box & { rot: number };
type LineEnds = Pick<LineElement, "from" | "to" | "p1" | "p2">;

interface Entry {
	id: string;
	order: string;
	type: SlideElement["type"];
	/** Group it is in, as readers see it: a stored parent that does not hold is null here. */
	parent: string | null;
	members: Set<string>;
	/** Place in the map of elements, which is the order that taking a group apart answers in. */
	seq: number;
}

/**
 * A slide while it is edited: what is in which group, which lines are attached to what, and the stack, read once and kept
 * with every write. All other fields are read from the document when they are needed. Whoever keeps a sheet for several
 * edits makes every change of `parent`, `order`, `from` and `to`, and every insertion and deletion, through it.
 * `confirm` finds out if not.
 */
export class Sheet {
	readonly content: YMap;
	readonly slideId: string;
	readonly #slide: YMap;
	readonly #els: Y.Map<YMap>;
	readonly #entries = new Map<string, Entry>();
	/** Lines by what they are attached to. */
	readonly #lines = new Map<string, Set<string>>();
	/** Back to front, when `#sorted`. */
	#stack: Entry[] = [];
	#sorted = true;
	#seq = 0;
	/** A stored parent does not hold. Then one write can change which groups others are in, so each one is followed by a new reading. */
	#odd = false;

	constructor(content: YMap, slideId: string) {
		this.content = content;
		this.slideId = slideId;
		this.#slide = findSlide(content, slideId);
		this.#els = elsOf(this.#slide);
		this.#read();
	}

	#read(): void {
		this.#entries.clear();
		this.#lines.clear();
		this.#odd = false;
		this.#seq = 0;
		const list = [...this.#els].map(([id, el]): Entry => {
			this.#seq += 1;
			return { id, order: el.get("order"), type: el.get("type"), parent: el.get("parent") ?? null, members: new Set(), seq: this.#seq };
		});
		list.sort(byOrder);
		const stored = list.map((entry) => entry.parent);
		repairParents(list);
		for (const entry of list) this.#entries.set(entry.id, entry);
		list.forEach((entry, i) => {
			if (entry.parent !== stored[i]) this.#odd = true;
			if (entry.parent !== null) this.#entries.get(entry.parent)!.members.add(entry.id);
			if (entry.type === "line") this.#tie(entry.id);
		});
		this.#stack = list;
		this.#sorted = true;
	}
	#tie(id: string): void {
		for (const key of ["from", "to"]) {
			const end = this.#field(id).get(key) as LineEnd | undefined;
			if (!end) continue;
			const lines = this.#lines.get(end.el);
			if (lines) lines.add(id);
			else this.#lines.set(end.el, new Set([id]));
		}
	}
	#untie(id: string): void {
		for (const key of ["from", "to"]) this.#lines.get((this.#field(id).get(key) as LineEnd | undefined)?.el ?? "")?.delete(id);
	}
	#field(id: string): YMap {
		return this.#els.get(id)!;
	}

	/** Throws when something was written past the sheet. `slide` is a fresh reading of the same slide. */
	confirm(slide: Slide): void {
		const stack = this.#ordered();
		const same =
			slide.elements.length === stack.length && slide.elements.every((el, i) => stack[i]!.id === el.id && stack[i]!.parent === el.parent);
		if (!same) throw new Error(`The slide ${this.slideId} was changed past its sheet`);
	}

	#ordered(): Entry[] {
		if (!this.#sorted) {
			this.#stack = this.#stack.filter((entry) => this.#entries.get(entry.id) === entry).sort(byOrder);
			this.#sorted = true;
		}
		return this.#stack;
	}
	/** Everything that goes away or gets copied with `ids`: the elements and all members of groups among them, back to front. */
	withMembers(ids: Iterable<string>): string[] {
		const all = new Set<string>();
		for (const id of ids) if (this.#entries.has(id)) all.add(id);
		// The set grows while it is gone through.
		for (const id of all) for (const member of this.#entries.get(id)!.members) all.add(member);
		return [...all]
			.map((id) => this.#entries.get(id)!)
			.sort(byOrder)
			.map((entry) => entry.id);
	}

	/** Where an element is on the slide. */
	place(id: string): Placed {
		return this.#place(id, readLayouts(this.content));
	}
	#place(id: string, layouts: Record<string, Layout>): Placed {
		const { type, members } = this.#entries.get(id)!;
		if (type === "group") return { ...unionBounds([...members].map((member) => bounds(this.#place(member, layouts)))), rot: 0 };
		return type === "line" ? this.#line(id, layouts) : basePlace(this.#field(id), this.#slide, layouts);
	}
	/** A line as it is drawn, with its attached ends worked out. */
	line(id: string): Placed & LineEnds {
		return this.#line(id, readLayouts(this.content));
	}
	#line(id: string, layouts: Record<string, Layout>): Placed & LineEnds {
		const el = this.#field(id);
		const line = {
			...{ x: 0, y: 0, w: 0, h: 0, rot: 0 },
			from: (el.get("from") as LineEnd | undefined) ?? null,
			to: (el.get("to") as LineEnd | undefined) ?? null,
			p1: (el.get("p1") as [number, number] | undefined) ?? [0, 0],
			p2: (el.get("p2") as [number, number] | undefined) ?? [100, 0],
		} satisfies Placed & LineEnds;
		return followEnds(line, (target) => {
			const type = this.#entries.get(target)?.type;
			return type === undefined || type === "line" || type === "group" ? undefined : this.#place(target, layouts);
		});
	}
	/** Stores where the attached ends of a line are now, for the case that somebody is deleting what is there at this moment. */
	pinEnds(id: string): void {
		const line = this.line(id);
		if (line.from) setField(this.#field(id), "p1", line.p1);
		if (line.to) setField(this.#field(id), "p2", line.p2);
	}
	attach(id: string, key: "from" | "to", end: LineEnd | null): void {
		this.#untie(id);
		setField(this.#field(id), key, end);
		this.#tie(id);
	}

	#enter(id: string, map: YMap): void {
		this.#els.set(id, map);
		const parent = (map.get("parent") as string | undefined) ?? null;
		const entry: Entry = { id, order: map.get("order"), type: map.get("type"), parent, members: new Set(), seq: ++this.#seq };
		this.#entries.set(id, entry);
		// New things come to the front.
		this.#ordered().push(entry);
		if (parent !== null) this.#entries.get(parent)?.members.add(id);
		if (entry.type === "line") this.#tie(id);
	}
	/** Whether the parents above an element are groups and lead out of all of them. */
	#holds(id: string): boolean {
		const seen = new Set<string>();
		for (let up = this.#entries.get(id)!.parent; up !== null; up = this.#entries.get(up)!.parent) {
			if (seen.has(up) || this.#entries.get(up)?.type !== "group") return false;
			seen.add(up);
		}
		return true;
	}
	readonly #taken = (id: string): boolean => {
		for (const slide of slidesOf(this.content).values()) if (elsOf(slide).has(id)) return true;
		return false;
	};
	insert(init: ElementInit, random?: Random): string {
		const id = newId("e_", this.#taken, random);
		const map = buildElement(init);
		map.set("order", orderBetween(this.#ordered().at(-1)?.order ?? null, null, random));
		this.#enter(id, map);
		if (this.#odd || !this.#holds(id)) this.#read();
		return id;
	}
	/** Copies from a clip, shifted. Answers the ids of what is in no other element of it. */
	paste(elements: readonly { id: string; fields: Record<string, unknown> }[], offset: [number, number], random?: Random): string[] {
		const ids = new Map<string, string>();
		const used = new Set<string>();
		for (const entry of elements) {
			const id = newId("e_", (key) => used.has(key) || this.#taken(key), random);
			ids.set(entry.id, id);
			used.add(id);
		}
		const orders = ordersBetween(this.#ordered().at(-1)?.order ?? null, null, elements.length, random);
		elements.forEach((entry, i) => {
			const fields = { ...entry.fields, order: orders[i] } as Record<string, any>;
			if (fields.parent !== undefined) fields.parent = ids.get(fields.parent);
			for (const key of ["from", "to"]) {
				if (!fields[key]) continue;
				const target = ids.get(fields[key].el);
				fields[key] = target ? { ...fields[key], el: target } : undefined;
			}
			for (const key of ["pos", "p1", "p2"]) if (fields[key]) fields[key] = [fields[key][0] + offset[0], fields[key][1] + offset[1]];
			this.#enter(ids.get(entry.id)!, buildElement(fields as ElementInit));
		});
		// A member may have come before its group.
		for (const id of used) {
			const { parent } = this.#entries.get(id)!;
			if (parent !== null) this.#entries.get(parent)?.members.add(id);
		}
		if (this.#odd || ![...used].every((id) => this.#holds(id))) this.#read();
		return elements.filter((entry) => !ids.has(String(entry.fields.parent))).map((entry) => ids.get(entry.id)!);
	}

	/** Moves and sizes one element. Lines move by their ends, and an end that is attached stays attached. */
	setBox(id: string, box: { x?: number; y?: number; w?: number; h?: number; rot?: number }): void {
		const { type } = this.#entries.get(id)!;
		const el = this.#field(id);
		const line = type === "line" ? this.line(id) : null;
		const now = line ?? this.place(id);
		const x = box.x ?? now.x;
		const y = box.y ?? now.y;
		const w = Math.max(1, box.w ?? now.w);
		const h = Math.max(1, box.h ?? now.h);
		if (line) {
			const map = (p: [number, number]): [number, number] => [
				round(x + (now.w === 0 ? 0 : ((p[0] - now.x) / now.w) * w)),
				round(y + (now.h === 0 ? 0 : ((p[1] - now.y) / now.h) * h)),
			];
			if (!line.from) setField(el, "p1", map(line.p1));
			if (!line.to) setField(el, "p2", map(line.p2));
			return;
		}
		if (type === "group") {
			const kx = now.w === 0 ? 1 : w / now.w;
			const ky = now.h === 0 ? 1 : h / now.h;
			const leaves = this.withMembers([id]).filter((member) => this.#entries.get(member)!.type !== "group");
			for (const { leaf, at } of leaves.map((member) => ({ leaf: member, at: this.place(member) })))
				this.setBox(leaf, { x: x + (at.x - now.x) * kx, y: y + (at.y - now.y) * ky, w: at.w * kx, h: at.h * ky });
			return;
		}
		if (x !== now.x || y !== now.y) setField(el, "pos", [round(x), round(y)]);
		if (w !== now.w || h !== now.h) setField(el, "size", [round(w), round(h)]);
		if (box.rot !== undefined && box.rot !== now.rot) setField(el, "rot", round(((box.rot % 360) + 360) % 360));
	}

	delete(ids: readonly string[]): void {
		const gone = new Set(this.withMembers(ids));
		// A line keeps the place it had when the thing it was attached to goes away.
		const left = new Set([...gone].flatMap((id) => [...(this.#lines.get(id) ?? [])]).filter((id) => !gone.has(id)));
		for (const id of left) {
			const line = this.line(id);
			const map = this.#field(id);
			this.#untie(id);
			if (line.from && gone.has(line.from.el)) {
				map.set("p1", line.p1);
				map.delete("from");
			}
			if (line.to && gone.has(line.to.el)) {
				map.set("p2", line.p2);
				map.delete("to");
			}
			this.#tie(id);
		}
		for (const id of gone) this.#drop(id);
		if (this.#odd) this.#read();
	}
	#drop(id: string): void {
		const entry = this.#entries.get(id)!;
		if (entry.type === "line") this.#untie(id);
		if (entry.parent !== null) this.#entries.get(entry.parent)?.members.delete(id);
		this.#entries.delete(id);
		this.#els.delete(id);
		this.#sorted = false;
	}

	#setOrder = (id: string, order: string): void => {
		this.#field(id).set("order", order);
		this.#entries.get(id)!.order = order;
		this.#sorted = false;
	};
	restack(ids: readonly string[], how: Restack, random?: Random): void {
		const moving = this.withMembers(ids);
		const set = new Set(moving);
		const list = [...this.#ordered()];
		const rest = list.filter((entry) => !set.has(entry.id));
		if (rest.length === 0) return;
		const below = (index: number): number => list.slice(0, Math.max(0, index)).filter((entry) => !set.has(entry.id)).length;
		const lowest = below(list.findIndex((entry) => set.has(entry.id)));
		const highest = below(list.findLastIndex((entry) => set.has(entry.id)));
		const index =
			how === "front" ? rest.length : how === "back" ? 0 : how === "forward" ? Math.min(rest.length, highest + 1) : Math.max(0, lowest - 1);
		const orders = keysAfter(list, index === 0 ? null : rest[index - 1]!.id, moving.length, this.#setOrder, random, set);
		moving.forEach((id, i) => {
			this.#setOrder(id, orders[i]!);
		});
		if (this.#odd) this.#read();
	}

	group(ids: readonly string[], random?: Random): string {
		if (new Set(ids).size < 2) throw new Error("A group needs at least two elements");
		for (const id of ids) if (!this.#els.has(id)) throw new Error(`No element "${id}" on slide "${this.slideId}"`);
		const parents = new Set(ids.map((id) => (this.#field(id).get("parent") as string | undefined) ?? null));
		if (parents.size > 1) throw new Error("Only elements of one group, or outside of every group, can be grouped");
		const [parent] = parents;
		const id = this.insert({ type: "group", parent: parent ?? undefined }, random);
		for (const member of ids) this.#field(member).set("parent", id);
		if (this.#odd) this.#read();
		else for (const member of ids) this.#hold(member, id);
		// Members become neighbours in the stack, right below the highest one: PowerPoint has no other kind of group.
		const members = this.withMembers([id]).filter((member) => this.#entries.get(member)!.type !== "group");
		const top = members.pop();
		if (!top) return id;
		const moving = new Set(members);
		const below = this.#ordered().filter((entry) => !moving.has(entry.id));
		const at = below.findIndex((entry) => entry.id === top);
		const orders = keysAfter(below, below[at - 1]?.id ?? null, members.length, this.#setOrder, random);
		members.forEach((member, i) => {
			this.#setOrder(member, orders[i]!);
		});
		if (this.#odd) this.#read();
		return id;
	}
	#hold(id: string, parent: string | null): void {
		const entry = this.#entries.get(id)!;
		if (entry.parent !== null) this.#entries.get(entry.parent)?.members.delete(id);
		entry.parent = parent;
		if (parent !== null) this.#entries.get(parent)?.members.add(id);
	}
	ungroup(id: string): string[] {
		const group = this.#els.get(id);
		if (group?.get("type") !== "group") throw new Error(`"${id}" is not a group`);
		const members = this.#odd
			? [...this.#els].flatMap(([key, el]) => (el.get("parent") === id ? [key] : []))
			: [...this.#entries.get(id)!.members].sort((a, b) => this.#entries.get(a)!.seq - this.#entries.get(b)!.seq);
		const { parent } = this.#entries.get(id)!;
		for (const member of members) {
			setField(this.#field(member), "parent", group.get("parent"));
			this.#hold(member, parent);
		}
		this.#drop(id);
		if (this.#odd) this.#read();
		return members;
	}
}
