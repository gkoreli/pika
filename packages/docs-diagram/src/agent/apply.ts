import {
	attrsAt,
	type Check,
	flag,
	fromMarkup,
	newId,
	number,
	one,
	paint,
	paintOrNone,
	plainText,
	point,
	type Random,
	readRich,
	replaceText,
	type RichText,
	setField,
	updateRich,
	word,
	type YMap,
} from "@pika/docs-canvas";
import { type Conflict, DocumentError } from "@pika/documents";
import * as Y from "yjs";
import { ICON_NAMES, ICONS } from "../render/icons.ts";
import { arrangePage, type Flow, type Hint, sizeFor } from "../layout/arrange.ts";
import { growLabels } from "../layout/grow.ts";
import { contentOf, elsOf, findElement, findPage, pagesOf, readDiagram, readElement, readPage, readTheme } from "../model/doc.ts";
import { addPage, applyBoxes, pinDrawn, snapshot } from "../model/edit.ts";
import { pair, Sheet } from "../model/sheet.ts";
import { themeById } from "../model/themes.ts";
import { type Diagram, type EdgeEnd, HEADS, type NodeElement, type Page, ROUTES, SHAPES } from "../model/types.ts";
import { checkPages, type Finding, MAX_FINDINGS } from "./check.ts";
import { elementRev, hintsOf, pageRev, PARTS, partOf, type ReadArgs, readForAgent } from "./read.ts";

export type Op = { op: string } & Record<string, unknown>;
export interface Applied {
	created: Record<string, string>;
	pages: string[];
	elements: string[];
	/** At most `MAX_FINDINGS`, some of each kind. */
	findings: Finding[];
	moreFindings: boolean;
}

export const OP_NAMES = [
	"add",
	"update",
	"replace_text",
	"delete",
	"move_into",
	"group",
	"ungroup",
	"hint",
	"delete_hint",
	"layout",
	"add_page",
	"rename_page",
	"delete_page",
	"theme",
] as const;
const HINTS = ["left_of", "above", "same_row", "same_column"] as const;

const TEXT: Record<string, Check> = {
	font: one(["heading", "body", "mono"]),
	size: number(4, 200),
	color: paint,
	bold: flag,
	italic: flag,
	align: one(["left", "center", "right"]),
	vAlign: one(["top", "middle", "bottom"]),
};
const icon: Check = (value) => {
	if (typeof value === "string" && Object.hasOwn(ICONS, value)) return value;
	const like =
		typeof value === "string"
			? ICON_NAMES.filter((name) => value.length > 2 && (name.includes(value) || value.includes(name.replace("logo-", ""))))
			: [];
	throw new Error(
		`must be the name of an icon${like.length > 0 ? `, such as ${like.slice(0, 5).join(", ")}` : `: ${ICON_NAMES.join(" ")}`}`,
	);
};
const STROKE: Record<string, Check> = { strokeWidth: number(0, 20), dash: one(["solid", "dash", "dot"]) };
const NODE: Record<string, Check> = {
	...TEXT,
	...STROKE,
	stroke: paintOrNone,
	fill: paintOrNone,
	shape: one(SHAPES),
	rot: number(-360, 360),
	opacity: number(0, 1),
	asset: word,
	icon,
	alt: word,
	container: flag,
	pinned: flag,
};
const EDGE: Record<string, Check> = {
	...TEXT,
	...STROKE,
	stroke: paint,
	route: one(ROUTES),
	startHead: one(HEADS),
	endHead: one(HEADS),
	labelAt: number(0, 1),
	labelOff: number(-200, 200),
	p1: point,
	p2: point,
};
const BOX: Record<string, Check> = {
	x: number(-100_000, 100_000),
	y: number(-100_000, 100_000),
	w: number(4, 20_000),
	h: number(4, 20_000),
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const list = (value: unknown, what: string): Record<string, unknown>[] => {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.some((entry) => entry === null || typeof entry !== "object"))
		throw new Error(`"${what}" must be a list of objects`);
	return value as Record<string, unknown>[];
};

function markup(value: unknown): RichText {
	if (typeof value !== "string") throw new Error("text must be a string");
	const rich = fromMarkup(value, { maths: true });
	for (const run of rich.flatMap((para) => para.runs)) {
		if (run.attrs.color !== undefined) paint(run.attrs.color);
		if (run.attrs.link !== undefined && !/^(https?:|mailto:)/i.test(run.attrs.link))
			throw new Error(`Link "${run.attrs.link}" must start with https:, http: or mailto:`);
	}
	return rich;
}

/** Splits what the agent wrote into stored fields, and refuses what it does not know. */
function fields(checks: Record<string, Check>, set: Record<string, unknown>, own: readonly string[]): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(set)) {
		if (own.includes(key)) continue;
		const check = checks[key];
		if (!check) throw new Error(`"${key}" is not known here. Known: ${[...own, ...Object.keys(checks)].join(", ")}`);
		try {
			out[key === "size" ? "fontSize" : key] = value === null ? null : check(value);
		} catch (error) {
			throw new Error(`"${key}" ${messageOf(error)}`);
		}
	}
	return out;
}

class Runner {
	readonly content: YMap;
	readonly random: Random;
	readonly refs = new Map<string, string>();
	readonly created: Record<string, string> = {};
	readonly pages = new Set<string>();
	readonly elements = new Set<string>();
	readonly newWords = new Set<string>();
	readonly sized = new Set<string>();
	/** Pages whose lines may end elsewhere now. */
	readonly pins = new Set<string>();
	readonly #sheets = new Map<string, Sheet>();

	constructor(doc: Y.Doc, random: Random) {
		this.content = contentOf(doc);
		this.random = random;
	}

	/** The page as all operations before this one left it, read once. */
	sheet(pageId: string): Sheet {
		let sheet = this.#sheets.get(pageId);
		if (!sheet) {
			sheet = new Sheet(this.content, pageId);
			this.#sheets.set(pageId, sheet);
		}
		return sheet;
	}

	id(value: unknown, what: string): string {
		if (typeof value !== "string") throw new Error(`"${what}" must be an id`);
		if (!value.startsWith("$")) return value;
		const found = this.refs.get(value);
		if (!found) throw new Error(`Nothing in this batch was created as "${value}"`);
		return found;
	}
	page(op: Op): string {
		let id: string | undefined;
		if (op.page !== undefined) id = this.id(op.page, "page");
		else {
			let least: string | undefined;
			for (const [key, page] of pagesOf(this.content))
				if (least === undefined || page.get("order") < least) [id, least] = [key, page.get("order")];
		}
		if (!id) throw new Error("The diagram has no page");
		findPage(this.content, id);
		this.pages.add(id);
		return id;
	}
	element(value: unknown, what = "id"): { id: string; pageId: string; el: YMap } {
		const id = this.id(value, what);
		const { pageId, el } = findElement(this.content, id);
		this.pages.add(pageId);
		this.elements.add(id);
		return { id, pageId, el };
	}
	/** Ids of elements on one page. */
	ids(value: unknown): { ids: string[]; pageId: string } {
		if (!Array.isArray(value) || value.length === 0) throw new Error('"ids" must be a list of ids');
		const found = value.map((entry) => this.element(entry, "ids"));
		if (new Set(found.map((entry) => entry.pageId)).size > 1) throw new Error("The elements are on different pages");
		return { ids: [...new Set(found.map((entry) => entry.id))], pageId: found[0]!.pageId };
	}
	name(as: unknown, id: string, fallback: string): void {
		if (as === undefined) {
			this.created[fallback] = id;
			return;
		}
		if (typeof as !== "string" || !as.startsWith("$")) throw new Error('"as" must be a name that starts with "$"');
		if (this.refs.has(as)) throw new Error(`"${as}" is used twice`);
		this.refs.set(as, id);
		this.created[as] = id;
	}

	/** "e_1", or "e_1.right", or "e_1@1,0.25" for a place on the shape. */
	end(value: unknown, pageId: string): EdgeEnd {
		const match = typeof value === "string" ? value.match(/^([^.@]+)(?:\.(top|right|bottom|left)|@([\d.]+),([\d.]+))?$/) : null;
		if (!match) throw new Error('must be an id, "id.right" (top, right, bottom, left), or "id@fx,fy" with fractions of the shape');
		const id = this.id(match[1], "id");
		const target = findElement(this.content, id);
		if (target.pageId !== pageId) throw new Error(`leads to ${id}, which is on another page`);
		if (target.el.get("type") !== "node") throw new Error(`leads to ${id}, which is not a shape`);
		const sides = { top: [0.5, 0], right: [1, 0.5], bottom: [0.5, 1], left: [0, 0.5] } as const;
		const port = match[2] ? sides[match[2] as keyof typeof sides] : match[3] ? [Number(match[3]), Number(match[4])] : null;
		if (port?.some((f) => !(f >= 0 && f <= 1))) throw new Error("needs fractions from 0 to 1");
		return { el: id, port: port ? [port[0]!, port[1]!] : null };
	}

	/** Gives a shape the size of its text. */
	fit(id: string, pageId: string): void {
		const theme = readTheme(this.content);
		const node = readElement(id, findElement(this.content, id).el, theme) as NodeElement;
		if (!node.container) this.sheet(pageId).setBox(id, sizeFor(node, theme));
	}

	hint(spec: Record<string, unknown>, pageId: string, fallback: string): void {
		const [kind, ...more] = HINTS.filter((entry) => spec[entry] !== undefined);
		if (!kind || more.length > 0) throw new Error(`A hint has one of: ${HINTS.join(", ")}`);
		const ids = spec[kind];
		if (!Array.isArray(ids) || ids.length < 2) throw new Error(`"${kind}" must be a list of at least two ids`);
		const known = ids.map((entry) => {
			const id = this.id(entry, kind);
			if (elsOf(findPage(this.content, pageId)).get(id)?.get("type") !== "node")
				throw new Error(`"${kind}" names ${id}, which is not a shape on this page`);
			return id;
		});
		const page = findPage(this.content, pageId);
		if (!page.get("hints")) page.set("hints", new Y.Map());
		const map = page.get("hints") as Y.Map<Hint>;
		const id = newId("h_", (key) => map.has(key), this.random);
		map.set(id, { kind, ids: known });
		this.name(spec.as, id, fallback);
	}

	layout(pageId: string, options: { ids?: string[]; tree?: boolean; pinned?: boolean }): void {
		const theme = readTheme(this.content);
		const map = findPage(this.content, pageId);
		const page = snapshot(this.content, pageId);
		applyBoxes(
			this.content,
			pageId,
			arrangePage(page, theme, { flow: (map.get("flow") as Flow | undefined) ?? "down", hints: hintsOf(map), ...options }),
			page,
		);
		this.pins.add(pageId);
	}

	add(op: Op, index: number): void {
		const pageId = this.page(op);
		const sheet = this.sheet(pageId);
		const empty = sheet.size === 0;
		if (op.flow !== undefined) findPage(this.content, pageId).set("flow", one(["down", "right"])(op.flow));
		const nodes = list(op.nodes, "nodes");
		const edges = list(op.edges, "edges");
		const hints = list(op.hints, "hints");
		if (nodes.length + edges.length + hints.length === 0) throw new Error('"add" needs nodes, edges or hints');
		const free: string[] = [];
		const inside = nodes.map((spec, i) => {
			try {
				const own = ["as", "text", "in", "x", "y", "w", "h"];
				const look = fields(NODE, spec, own);
				const box = Object.fromEntries(
					Object.entries(BOX).flatMap(([key, check]) => (spec[key] === undefined ? [] : [[key, check(spec[key])]])),
				) as Partial<Record<"x" | "y" | "w" | "h", number>>;
				const placed = box.x !== undefined && box.y !== undefined;
				if (!placed && (box.x !== undefined || box.y !== undefined))
					throw new Error('"x" and "y" belong together. Without both the shape is placed for you');
				const id = sheet.insertAt(
					{
						...look,
						type: "node",
						size: pair({ x: box.w ?? 120, y: box.h ?? 60 }),
						...(placed ? { pinned: true } : {}),
						...(spec.text === undefined ? {} : { text: markup(spec.text) }),
					},
					{ x: box.x ?? 0, y: box.y ?? 0 },
					this.random,
				);
				this.name(spec.as, id, `op${index}.node${i}`);
				this.elements.add(id);
				if (box.w === undefined && box.h === undefined) this.fit(id, pageId);
				else if (box.w === undefined || box.h === undefined)
					throw new Error('"w" and "h" belong together. Without both the shape takes the size of its text');
				else this.sized.add(id);
				if (!placed) free.push(id);
				return { id, parent: spec.in };
			} catch (error) {
				throw new Error(`nodes[${i}]: ${messageOf(error)}`);
			}
		});
		// Containers may come after what is in them.
		inside.forEach(({ id, parent }, i) => {
			if (parent === undefined || parent === null) return;
			try {
				this.into([id], pageId, this.id(parent, "in"));
			} catch (error) {
				throw new Error(`nodes[${i}]: ${messageOf(error)}`);
			}
		});
		edges.forEach((spec, i) => {
			try {
				const look = fields(EDGE, spec, ["as", "text", "from", "to"]);
				const ends = Object.fromEntries(
					(["from", "to"] as const).map((key) => {
						if (spec[key] === undefined && look[key === "from" ? "p1" : "p2"] === undefined) throw new Error(`"${key}" is missing`);
						try {
							return [key, spec[key] === undefined ? null : this.end(spec[key], pageId)];
						} catch (error) {
							throw new Error(`"${key}" ${messageOf(error)}`);
						}
					}),
				);
				const id = sheet.insert(
					{ ...look, ...ends, type: "edge", ...(spec.text === undefined ? {} : { text: markup(spec.text) }) },
					this.random,
				);
				this.name(spec.as, id, `op${index}.edge${i}`);
				this.elements.add(id);
			} catch (error) {
				throw new Error(`edges[${i}]: ${messageOf(error)}`);
			}
		});
		hints.forEach((spec, i) => {
			this.hint(spec, pageId, `op${index}.hint${i}`);
		});
		// An empty page is laid out as a whole. Later, only what is new looks for a place.
		if (edges.length > 0) this.pins.add(pageId);
		if (free.length > 0) this.layout(pageId, empty ? {} : { ids: free });
	}

	into(ids: string[], pageId: string, parent: string | null): void {
		if (parent !== null) {
			const target = findElement(this.content, parent);
			if (target.pageId !== pageId) throw new Error(`${parent} is on another page`);
			if (target.el.get("type") !== "node") throw new Error(`${parent} cannot hold anything`);
			this.sheet(pageId).setContainer(parent, true);
		}
		this.sheet(pageId).setParent(ids, parent);
	}

	update(op: Op): void {
		const { id, pageId, el } = this.element(op.id);
		const set = op.set as Record<string, unknown>;
		const type = el.get("type") as string;
		if (type === "group") throw new Error("A group has no fields of its own. Update its members");
		if (type === "node") {
			const look = fields(NODE, set, ["text", "x", "y", "w", "h", "fit"]);
			if (look.container === false && this.sheet(pageId).isHolding(id))
				throw new Error('This container is not empty. Use "ungroup" to take it away and keep what is in it');
			for (const [key, value] of Object.entries(look))
				if (key === "container") this.sheet(pageId).setContainer(id, value as boolean | null);
				else setField(el, key, value === false && key === "pinned" ? null : value);
			const box = Object.fromEntries(
				Object.entries(BOX).flatMap(([key, check]) => (set[key] === undefined ? [] : [[key, check(set[key])]])),
			);
			if (set.text !== undefined) {
				const next = markup(set.text);
				if (plainText(readRich(el.get("text"))) !== plainText(next)) this.newWords.add(id);
				updateRich(el.get("text"), next);
			}
			if (set.w !== undefined || set.h !== undefined || set.fit === true) this.sized.add(id);
			if (Object.keys(box).length > 0) this.sheet(pageId).setBox(id, box, { pin: set.x !== undefined || set.y !== undefined });
			if (set.fit === true) this.fit(id, pageId);
			return;
		}
		const look = fields(EDGE, set, ["text", "from", "to", "bends"]);
		for (const [key, value] of Object.entries(look)) setField(el, key, value);
		if (set.text !== undefined) updateRich(el.get("text"), markup(set.text));
		for (const key of ["from", "to"] as const) {
			if (set[key] === undefined) continue;
			try {
				this.sheet(pageId).attach(id, key, set[key] === null ? null : this.end(set[key], pageId));
			} catch (error) {
				throw new Error(`"${key}" ${messageOf(error)}`);
			}
		}
		if (set.bends !== undefined) {
			if (set.bends !== null && !Array.isArray(set.bends))
				throw new Error('"bends" must be a list of [x, y], or null to let the line find its way');
			el.delete("bends");
			const bends = (set.bends as unknown[] | null) ?? [];
			if (bends.length > 0)
				el.set(
					"bends",
					new Y.Map(
						bends.map((entry, i) => {
							const [x, y] = point(entry) as [number, number];
							return [`b_${i}`, { order: String(i).padStart(4, "0"), x, y }];
						}),
					),
				);
		}
		this.pins.add(pageId);
	}

	run(op: Op, index: number): void {
		const { content, random } = this;
		switch (op.op) {
			case "add":
				return this.add(op, index);
			case "update":
				return this.update(op);
			case "replace_text": {
				const { id, el } = this.element(op.id);
				const text = el.get("text") as Y.Text | undefined;
				if (!text) throw new Error("This element has no text");
				const plain = plainText(readRich(text));
				const find = String(op.find);
				const at = plain.indexOf(find);
				if (find === "" || at === -1) throw new Error(`"${find}" is not in the text`);
				if (plain.indexOf(find, at + 1) !== -1) throw new Error(`"${find}" is there more than once; give more of the text around it`);
				if (el.get("type") === "node" && find !== String(op.replace)) this.newWords.add(id);
				return replaceText(text, at, at + find.length, String(op.replace), attrsAt(readRich(text), at + 1));
			}
			case "delete": {
				const { ids, pageId } = this.ids(op.ids);
				for (const id of this.sheet(pageId).delete(ids)) this.elements.delete(id);
				return;
			}
			case "move_into": {
				const { ids, pageId } = this.ids(op.ids);
				const into = op.into === null ? null : this.id(op.into, "into");
				this.into(ids, pageId, into);
				if (into === null) return;
				// What lay outside of the container needs a place in it.
				const sheet = this.sheet(pageId);
				const holder = sheet.boxOf(into);
				const out = sheet
					.nodesAmong(ids)
					.map((id) => ({ id, ...sheet.boxOf(id) }))
					.filter((el) => el.x < holder.x || el.y < holder.y || el.x + el.w > holder.x + holder.w || el.y + el.h > holder.y + holder.h);
				if (out.length > 0) {
					for (const el of out) sheet.move([el.id], { x: holder.x + 20 - el.x, y: holder.y + 40 - el.y });
					this.layout(pageId, { ids: out.map((el) => el.id) });
				}
				return;
			}
			case "group": {
				const { ids, pageId } = this.ids(op.ids);
				return this.name(op.as, this.sheet(pageId).group(ids, random), `op${index}`);
			}
			case "ungroup": {
				const { id, pageId } = this.element(op.id);
				this.elements.delete(id);
				for (const member of this.sheet(pageId).dissolve(id)) this.elements.add(member);
				return;
			}
			case "hint":
				return this.hint(
					Object.fromEntries(Object.entries(op).filter(([key]) => key !== "op" && key !== "page")),
					this.page(op),
					`op${index}`,
				);
			case "delete_hint": {
				const map = findPage(content, this.page(op)).get("hints") as YMap | undefined;
				const id = this.id(op.id, "id");
				if (!map?.has(id)) throw new Error(`No hint "${id}"`);
				map.delete(id);
				return;
			}
			case "layout": {
				const chosen = op.ids === undefined ? null : this.ids(op.ids);
				const pageId = chosen?.pageId ?? this.page(op);
				if (op.flow !== undefined) findPage(content, pageId).set("flow", one(["down", "right"])(op.flow));
				if (op.kind !== undefined) one(["layered", "tree"])(op.kind);
				if (op.pinned !== undefined) flag(op.pinned);
				return this.layout(pageId, { ...(chosen ? { ids: chosen.ids } : {}), tree: op.kind === "tree", pinned: op.pinned === true });
			}
			case "add_page": {
				const id = addPage(content, {
					name: String(op.name ?? "Page"),
					after: op.after === undefined ? undefined : op.after === null ? null : this.id(op.after, "after"),
					random,
				});
				this.pages.add(id);
				return this.name(op.as, id, `op${index}`);
			}
			case "rename_page":
				findPage(content, this.page(op)).set("name", word(op.name));
				return;
			case "delete_page": {
				const id = this.page(op);
				if (pagesOf(content).size === 1) throw new Error("The last page cannot be deleted");
				pagesOf(content).delete(id);
				this.pages.delete(id);
				this.#sheets.delete(id);
				return;
			}
			case "theme":
				content.set("theme", themeById(String(op.id)).id);
				return;
			default:
				throw new Error(`Unknown operation. Operations: ${OP_NAMES.join(", ")}`);
		}
	}
}

const FIELD_OF: Record<string, string> = { x: "pos", y: "pos", w: "size", h: "size", fit: "size", size: "fontSize" };

/** Compares what the agent read with what is there now, for everything that replaces or removes something. */
function checkBases(content: YMap, ops: readonly Op[]): void {
	const conflicts: Conflict[] = [];
	// Nothing is written before all bases are compared, so one reading serves all conflicts.
	let diagram: Diagram | undefined;
	const show = (args: ReadArgs): string => {
		diagram ??= readDiagram(content.doc!, false);
		return readForAgent(content.doc!, args, diagram);
	};
	const inBatch = (id: unknown): boolean => typeof id === "string" && id.startsWith("$");
	const problem = (code: "expected_required" | "address_not_found" | "invalid_operation", index: number, op: Op, message: string) =>
		new DocumentError(code, `Operation ${index} (${op.op}): ${message}`, { op: index });
	ops.forEach((op, index) => {
		const compare = (id: string, base: unknown, parts: readonly string[]): void => {
			let el: YMap;
			try {
				el = findElement(content, id).el;
			} catch {
				throw problem("address_not_found", index, op, `${id} does not exist (any more)`);
			}
			if (typeof base !== "string")
				throw problem("expected_required", index, op, `"base" is missing: pass the rev of ${id} that you read last`);
			const [was, is] = [base.split("."), elementRev(el).split(".")];
			PARTS.forEach((name, i) => {
				if (parts.includes(name) && was[i] !== is[i])
					conflicts.push({ address: id, field: name, expected: base, current: show({ element: id }) });
			});
		};
		if (op.op === "update" && !inBatch(op.id)) {
			if (!op.set || typeof op.set !== "object") throw problem("invalid_operation", index, op, '"set" is missing');
			compare(String(op.id), op.base, [...new Set(Object.keys(op.set).map((key) => partOf(FIELD_OF[key] ?? key)))]);
		} else if (op.op === "delete" || op.op === "move_into") {
			if (!Array.isArray(op.ids)) return;
			const bases =
				typeof op.base === "string" && op.ids.length === 1
					? { [String(op.ids[0])]: op.base }
					: ((op.base ?? {}) as Record<string, unknown>);
			for (const id of op.ids.map(String)) if (!inBatch(id)) compare(id, bases[id], op.op === "delete" ? PARTS : ["place"]);
		} else if (op.op === "delete_page" && !inBatch(op.page)) {
			const id = String(op.page);
			const page = pagesOf(content).get(id);
			if (!page) throw problem("address_not_found", index, op, `${id} does not exist (any more)`);
			if (typeof op.base !== "string")
				throw problem("expected_required", index, op, `"base" is missing: pass the rev of ${id} that you read last`);
			if (op.base !== pageRev(page)) conflicts.push({ address: id, field: "page", expected: op.base, current: show({ page: id }) });
		}
	});
	if (conflicts.length > 0)
		throw DocumentError.conflict("Nothing was changed: what you want to replace has changed after you read it", conflicts);
}

/** The contract's `address` names a page or an element, whichever the operation is about. */
function withAddress(op: Op): Op {
	if (typeof op?.op !== "string") throw new DocumentError("invalid_operation", 'Every operation needs "op"');
	if (typeof op.address !== "string") return op;
	const { address, ...rest } = op;
	return (address as string).startsWith("p_") ? { page: address, ...rest } : { id: address, ...rest };
}

/** Runs the operations in order and throws at the first problem. The caller works on a copy inside of a transaction. */
export const runOps = (doc: Y.Doc, ops: readonly Op[], random: Random = Math.random): Applied => runEdit(doc, ops, random).applied;

/** As `runOps`, with the pages it touched as they are afterwards. */
export function runEdit(
	doc: Y.Doc,
	ops: readonly Op[],
	random: Random = Math.random,
): { applied: Applied; drawn: ReadonlyMap<string, Page> } {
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
	const theme = readTheme(content);
	const drawn = new Map<string, Page>();
	// See the final text and explicit dimensions of the whole batch. Leave
	// pages alone on a read, and route only after all movements are written.
	for (const id of runner.sized) runner.newWords.delete(id);
	for (const id of runner.pages) {
		if (!pagesOf(content).has(id)) continue;
		const read = (): Page => readPage(id, findPage(content, id), theme);
		if (runner.newWords.size) {
			for (const changed of growLabels(content, snapshot(content, id), theme, runner.newWords)) runner.elements.add(changed);
		}
		let page = read();
		if (runner.pins.has(id) && pinDrawn(content, page)) page = read();
		runner.sheet(id).confirm(page);
		drawn.set(id, page);
	}
	const there = new Set([...drawn.values()].flatMap((page) => page.elements.map((el) => el.id)));
	const pages = [...drawn].map(([id, page]) => ({ page, hints: hintsOf(findPage(content, id)) }));
	const applied = {
		created: runner.created,
		pages: [...drawn.keys()],
		elements: [...runner.elements].filter((id) => there.has(id)),
		...checkPages(pages, theme, { limit: MAX_FINDINGS }),
	};
	return { applied, drawn };
}
