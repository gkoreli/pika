import {
	type Box,
	byOrder,
	newId,
	newYText,
	orderBetween,
	type Point,
	type Random,
	type RichText,
	setField,
	type YMap,
} from "@pika/docs-canvas";
import * as Y from "yjs";
import { elsOf, findPage, pagesOf, repairParents } from "./doc.ts";
import type { DiagramElement, EdgeEnd, Page } from "./types.ts";

export const round = (value: number): number => Math.round(value * 100) / 100;
export const pair = (p: Point): [number, number] => [round(p.x), round(p.y)];

export interface MoveOptions {
	/** Marks what is moved as placed by hand. */
	pin?: boolean;
}

interface Entry {
	id: string;
	order: string;
	type: DiagramElement["type"];
	container: boolean;
	/** What it is in, as readers see it: a stored parent that does not hold is null here. */
	parent: string | null;
	members: Set<string>;
}

/**
 * A page while it is edited: what is in what, which lines end where, and the order, read once and kept with every write.
 * All other fields are read from the document when they are needed. Whoever keeps a sheet for several edits makes every
 * change of `parent`, `from`, `to` and `container`, and every insertion and deletion, through it. `confirm` finds out if not.
 */
export class Sheet {
	readonly content: YMap;
	readonly pageId: string;
	readonly #els: Y.Map<YMap>;
	readonly #entries = new Map<string, Entry>();
	/** Lines by what they are attached to. */
	readonly #lines = new Map<string, Set<string>>();
	/** Everything back to front. New things go to the end; what is deleted stays until it is the last. */
	#stack: { id: string; order: string }[] = [];
	/** A stored parent does not hold. Then one write can change what others are in, so each one is followed by a new reading. */
	#odd = false;

	constructor(content: YMap, pageId: string) {
		this.content = content;
		this.pageId = pageId;
		this.#els = elsOf(findPage(content, pageId));
		this.#read();
	}

	#read(): void {
		this.#entries.clear();
		this.#lines.clear();
		this.#odd = false;
		const list = [...this.#els].map(
			([id, el]): Entry => ({
				id,
				order: el.get("order"),
				type: el.get("type"),
				container: el.get("container") ?? false,
				parent: el.get("parent") ?? null,
				members: new Set(),
			}),
		);
		list.sort(byOrder);
		const stored = list.map((entry) => entry.parent);
		repairParents(list);
		for (const entry of list) this.#entries.set(entry.id, entry);
		list.forEach((entry, i) => {
			if (entry.parent !== stored[i]) this.#odd = true;
			if (entry.parent !== null) this.#entries.get(entry.parent)!.members.add(entry.id);
			if (entry.type === "edge") for (const key of ["from", "to"] as const) this.#tie(entry.id, this.#els.get(entry.id)!.get(key));
		});
		this.#stack = list.map(({ id, order }) => ({ id, order }));
	}
	#tie(id: string, end: EdgeEnd | null | undefined): void {
		if (!end) return;
		const lines = this.#lines.get(end.el);
		if (lines) lines.add(id);
		else this.#lines.set(end.el, new Set([id]));
	}

	/** Throws when something was written past the sheet. `page` is a fresh reading of the same page. */
	confirm(page: Page): void {
		const same = page.elements.length === this.#entries.size && page.elements.every((el) => this.#entries.get(el.id)?.parent === el.parent);
		if (!same) throw new Error(`The page ${this.pageId} was changed past its sheet`);
	}

	get size(): number {
		return this.#entries.size;
	}
	isHolding(id: string): boolean {
		return (this.#entries.get(id)?.members.size ?? 0) > 0;
	}
	#field(id: string): YMap {
		return this.#els.get(id)!;
	}

	/** Corner that places inside of `parent` are measured from. */
	#origin(parent: string | null): Point {
		const holder = this.#nearest(parent);
		return holder === null ? { x: 0, y: 0 } : this.#corner(holder);
	}
	/** The container that places inside of `parent` are measured from. */
	#nearest(parent: string | null): string | null {
		let up = parent;
		while (up !== null) {
			const entry = this.#entries.get(up);
			if (!entry) return null;
			if (entry.type === "node") break;
			up = entry.parent;
		}
		return up;
	}
	#corner(id: string): Point {
		const [x, y] = (this.#field(id).get("pos") as [number, number] | undefined) ?? [0, 0];
		const origin = this.#origin(this.#entries.get(id)!.parent);
		return { x: origin.x + x, y: origin.y + y };
	}
	/** Where a node is on the page. */
	boxOf(id: string): Box {
		const [w, h] = (this.#field(id).get("size") as [number, number] | undefined) ?? [120, 60];
		return { ...this.#corner(id), w, h };
	}

	/** Those of the elements that are nodes, back to front as they are on the page. */
	nodesAmong(ids: readonly string[]): string[] {
		const path = (id: string): Entry[] => {
			const out: Entry[] = [];
			for (let at: string | null = id; at !== null; at = out[0]!.parent) out.unshift(this.#entries.get(at)!);
			return out;
		};
		const ahead = (a: Entry[], b: Entry[]): number => {
			const i = a.findIndex((entry, k) => entry !== b[k]);
			return i === -1 ? a.length - b.length : i === b.length ? 1 : byOrder(a[i]!, b[i]!);
		};
		return ids
			.filter((id) => this.#entries.get(id)?.type === "node")
			.map((id) => ({ id, path: path(id) }))
			.sort((a, b) => ahead(a.path, b.path))
			.map(({ id }) => id);
	}
	#inside(ids: Iterable<string>): Set<string> {
		const all = new Set(ids);
		// The set grows while it is gone through.
		for (const id of all) for (const member of this.#entries.get(id)?.members ?? []) all.add(member);
		return all;
	}
	/** Those of the elements that are not inside of another one of them. */
	#outermost(ids: readonly string[]): string[] {
		const all = new Set(ids);
		return ids.filter((id) => {
			for (let up = this.#entries.get(id)?.parent ?? null; up !== null; up = this.#entries.get(up)!.parent) if (all.has(up)) return false;
			return this.#entries.has(id);
		});
	}
	/** The nodes that are measured from the same corner as what is in `id`: its own and those of groups in it. */
	#measured(id: string): string[] {
		const holders = [id];
		const out: string[] = [];
		for (const holder of holders)
			for (const member of this.#entries.get(holder)!.members) {
				const { type } = this.#entries.get(member)!;
				if (type === "node") out.push(member);
				else if (type === "group") holders.push(member);
			}
		return out;
	}

	insert(fields: Record<string, unknown>, random?: Random): string {
		const pages = [...pagesOf(this.content).values()];
		const id = newId("e_", (key) => pages.some((page) => elsOf(page).has(key)), random);
		const map = new Y.Map() as YMap;
		for (const [key, value] of Object.entries(fields)) {
			if (value === undefined || value === null) continue;
			if (key === "text") map.set("text", newYText(value as RichText));
			else if (key === "bends") map.set("bends", new Y.Map(Object.entries(value as object)));
			else map.set(key, value);
		}
		if (fields.type !== "group" && fields.text === undefined) map.set("text", newYText([]));
		while (this.#stack.length > 0 && !this.#entries.has(this.#stack.at(-1)!.id)) this.#stack.pop();
		const order = orderBetween(this.#stack.at(-1)?.order ?? null, null, random);
		map.set("order", order);
		this.#els.set(id, map);

		const parent = (fields.parent as string | null | undefined) ?? null;
		const holder = parent === null ? null : this.#entries.get(parent);
		if (
			this.#odd ||
			holder === undefined ||
			holder?.type === "edge" ||
			(holder?.type === "node" && !this.#field(holder.id).get("container"))
		) {
			this.#read();
			return id;
		}
		const type = fields.type as Entry["type"];
		this.#entries.set(id, { id, order, type, container: fields.container === true, parent, members: new Set() });
		this.#stack.push({ id, order });
		holder?.members.add(id);
		if (type === "edge") for (const key of ["from", "to"]) this.#tie(id, fields[key] as EdgeEnd | null | undefined);
		return id;
	}
	/** As `insert`, for a node with the absolute corner `at`. */
	insertAt(fields: Record<string, unknown>, at: Point, random?: Random): string {
		const origin = this.#origin((fields.parent as string | null | undefined) ?? null);
		return this.insert({ ...fields, pos: pair({ x: at.x - origin.x, y: at.y - origin.y }) }, random);
	}

	attach(id: string, key: "from" | "to", end: EdgeEnd | null): void {
		const map = this.#field(id);
		const before = [map.get("from"), map.get("to")] as (EdgeEnd | undefined)[];
		setField(map, key, end);
		for (const old of before) if (old) this.#lines.get(old.el)?.delete(id);
		for (const now of [map.get("from"), map.get("to")]) this.#tie(id, now);
	}
	setContainer(id: string, value: boolean | null): void {
		const map = this.#field(id);
		const before = map.get("container") ?? false;
		setField(map, "container", value);
		// Only a change decides anew whether what is in it holds.
		if (before !== (value ?? false) && (this.#odd || this.isHolding(id))) this.#read();
	}

	move(ids: readonly string[], by: Point, options: MoveOptions = {}): void {
		if (by.x === 0 && by.y === 0) return;
		const tops = this.#outermost(ids);
		// A group has no place of its own, so its members move instead.
		const moved = new Set(
			tops.flatMap((id) => {
				const { type } = this.#entries.get(id)!;
				return type === "node" ? [id] : type === "group" ? this.#measured(id) : [];
			}),
		);
		for (const id of moved) {
			const map = this.#field(id);
			const [x, y] = map.get("pos") ?? [0, 0];
			map.set("pos", pair({ x: x + by.x, y: y + by.y }));
			if (options.pin) setField(map, "pinned", true);
		}
		const inside = this.#inside(tops);
		const lines = new Set<string>();
		for (const id of inside) {
			if (this.#entries.get(id)!.type === "edge") lines.add(id);
			for (const line of this.#lines.get(id) ?? []) lines.add(line);
		}
		for (const id of lines) {
			const map = this.#field(id);
			const [from, to] = [map.get("from") as EdgeEnd | undefined, map.get("to") as EdgeEnd | undefined];
			const [a, b, own] = [from !== undefined && inside.has(from.el), to !== undefined && inside.has(to.el), inside.has(id)];
			const shift = (key: string, fallback: [number, number]): void => {
				const [x, y] = map.get(key) ?? fallback;
				map.set(key, pair({ x: x + by.x, y: y + by.y }));
			};
			if (!from && own) shift("p1", [0, 0]);
			if (!to && own) shift("p2", [100, 0]);
			// Bends belong to a line between two things that move together, and to a line that is moved itself.
			if ((a || !from) && (b || !to) && (own || (from && to))) {
				const bends = map.get("bends") as YMap | undefined;
				for (const [key, bend] of [...(bends ?? [])]) bends!.set(key, { ...bend, x: round(bend.x + by.x), y: round(bend.y + by.y) });
			}
		}
	}

	setBox(id: string, box: Partial<Box & { rot: number }>, options: MoveOptions = {}): void {
		if (this.#entries.get(id)?.type !== "node") throw new Error(`"${id}" has no box of its own`);
		const el = this.#field(id);
		const now = this.boxOf(id);
		const next = { ...now, ...box };
		const shift = { x: next.x - now.x, y: next.y - now.y };
		setField(el, "size", [round(Math.max(1, next.w)), round(Math.max(1, next.h))]);
		if (box.rot !== undefined) setField(el, "rot", round(((box.rot % 360) + 360) % 360));
		const [x, y] = el.get("pos") ?? [0, 0];
		setField(el, "pos", pair({ x: x + shift.x, y: y + shift.y }));
		if (options.pin) setField(el, "pinned", true);
		// Resizing a container from its left or top edge leaves what is in it where it is.
		const resized = next.w !== now.w || next.h !== now.h;
		if (!resized || (shift.x === 0 && shift.y === 0)) return;
		for (const child of this.#measured(id)) {
			const map = this.#field(child);
			const [cx, cy] = map.get("pos") ?? [0, 0];
			map.set("pos", pair({ x: cx - shift.x, y: cy - shift.y }));
		}
	}

	/** Puts elements into a container or group, or out of all (null), without moving them on the page. */
	setParent(ids: readonly string[], parent: string | null): void {
		const tops = this.#outermost(ids);
		if (parent !== null && this.#inside(tops).has(parent)) throw new Error("Something cannot be put into itself");
		const to = this.#origin(parent);
		// Members of a group are measured from the container around the group.
		const places = tops
			.flatMap((id) => {
				const { type } = this.#entries.get(id)!;
				return type === "node" ? [id] : type === "group" ? this.#measured(id) : [];
			})
			.map((id) => [id, this.#corner(id)] as const);
		for (const id of tops) {
			setField(this.#field(id), "parent", parent);
			this.#hold(id, parent);
		}
		for (const [id, at] of places) this.#field(id).set("pos", pair({ x: at.x - to.x, y: at.y - to.y }));
		if (this.#odd) this.#read();
	}
	#hold(id: string, parent: string | null): void {
		const entry = this.#entries.get(id)!;
		if (entry.parent !== null) this.#entries.get(entry.parent)?.members.delete(id);
		entry.parent = parent;
		if (parent !== null) this.#entries.get(parent)?.members.add(id);
	}

	group(ids: readonly string[], random?: Random): string {
		const tops = this.#outermost(ids);
		if (tops.length < 2) throw new Error("A group needs at least two elements");
		const parents = new Set(tops.map((id) => this.#entries.get(id)!.parent));
		if (parents.size > 1) throw new Error("Only elements of one container can be grouped");
		const [parent] = parents;
		const id = this.insert({ type: "group", parent: parent ?? undefined }, random);
		for (const member of tops) {
			this.#field(member).set("parent", id);
			this.#hold(member, id);
		}
		if (this.#odd) this.#read();
		return id;
	}
	/** Takes a group or container away and leaves what is in it where it is. */
	dissolve(id: string): string[] {
		const entry = this.#entries.get(id);
		if (!entry || entry.type === "edge" || (entry.type === "node" && !this.#field(id).get("container")))
			throw new Error(`"${id}" is not a group or container`);
		const members = [...entry.members]
			.map((member) => this.#entries.get(member)!)
			.sort(byOrder)
			.map((member) => member.id);
		if (members.length > 0) this.setParent(members, entry.parent);
		this.delete([id]);
		return members;
	}
	/** Deletes elements with everything inside, and the lines that were attached to them. */
	delete(ids: readonly string[]): string[] {
		const gone = this.#inside(ids);
		for (const id of [...gone]) for (const line of this.#lines.get(id) ?? []) gone.add(line);
		for (const id of gone) {
			const entry = this.#entries.get(id);
			if (!entry) continue;
			if (entry.type === "edge")
				for (const key of ["from", "to"]) this.#lines.get((this.#field(id).get(key) as EdgeEnd | undefined)?.el ?? "")?.delete(id);
			this.#hold(id, null);
			this.#entries.delete(id);
			this.#els.delete(id);
		}
		if (this.#odd) this.#read();
		return [...gone];
	}
}
