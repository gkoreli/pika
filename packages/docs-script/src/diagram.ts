import {
	contentOf,
	type Diagram,
	type DiagramElement,
	elementRev,
	elsOf,
	findPage,
	hintsOf,
	pageRev,
	readDiagram,
	readPage,
} from "@pika/docs-diagram";
import type { AgentThreadView } from "@pika/documents/authority";
import type * as Y from "yjs";
import { Draft, type Fields, type Operation, object, type Part, ref, richFields, same, string } from "./draft.ts";
import { limit, refuse } from "./runtime.ts";

type Page = Part & { items: Part[] };
type Batch = Operation & { nodes: Fields[]; edges: Fields[]; hints: Fields[] };
function project(el: DiagramElement, place: string): Part {
	const fields: Fields = { ...el };
	const p: Part = { id: el.id, type: el.type, fields, place };
	if ("text" in el) {
		p.rich = el.text;
		Object.assign(fields, el.style, richFields(el.text));
	}
	if (el.type === "edge") {
		fields.from = el.from?.el ?? null;
		fields.to = el.to?.el ?? null;
	}
	return p;
}

export class DiagramDraft extends Draft {
	readonly kind = "diagram";
	readonly pages: Page[] = [];
	readonly diagram: Diagram;
	readonly doc: Y.Doc;
	readonly batches = new Map<string, Batch>();
	readonly otherChanges: { id: string; kind: string; label: string }[] = [];
	readonly graphChanges: { id: string; status: "matched" | "new" | "unlisted"; text: string }[] = [];
	private changes = 0;
	constructor(doc: Y.Doc, old: Y.Doc | null, threads: AgentThreadView[] = []) {
		super(threads, old === doc ? "same" : old === null ? "unknown" : "compare");
		this.doc = doc;
		// Existing line paths are not part of the editing interface. Route only
		// the pages that need checking, after accounting for the work.
		this.diagram = readDiagram(doc, false);
		if (old && old !== doc) {
			const earlier = readDiagram(old, false);
			this.prior.set("theme", { theme: earlier.theme.id });
			const pages = new Map(this.diagram.pages.map((p) => [p.id, p]));
			for (const page of earlier.pages) {
				this.prior.set(page.id, { name: page.name });
				for (const el of page.elements) this.prior.set(el.id, project(el, page.id).fields);
				const current = pages.get(page.id);
				if (!same(page, current)) this.otherChanges.push({ id: page.id, label: page.name, kind: current ? "replaced" : "deleted" });
				pages.delete(page.id);
			}
			for (const p of pages.values()) this.otherChanges.push({ id: p.id, label: p.name, kind: "inserted" });
			if (!same(earlier.theme, this.diagram.theme)) this.otherChanges.push({ id: "theme", label: "Theme", kind: "replaced" });
		}
		for (const page of this.diagram.pages) {
			const p: Page = {
				id: page.id,
				type: "page",
				place: page.id,
				fields: { name: page.name },
				items: page.elements.map((e) => project(e, page.id)),
			};
			this.pages.push(p);
			this.parts.set(p.id, p);
			for (const el of p.items) this.parts.set(el.id, el);
		}
	}
	/** Routing is native host work. Every line can meet every obstacle and
	 * other line on its page. Charge the resulting page, even for one edit. */
	checkWork() {
		for (const page of this.pages) {
			if (!this.changed.has(page.id) && !this.pictures.has(page.id)) continue;
			let edges = 0;
			for (const item of page.items) if (item.type === "edge") edges++;
			const pairs = edges * page.items.length;
			if (pairs > 500_000) limit("Too many lines and obstacles to route at once. Split the diagram into smaller pages.");
			this.charge(pairs);
		}
	}
	pagesToShow() {
		return [...this.pictures].map((id) => {
			const map = findPage(contentOf(this.doc), id);
			return { page: readPage(id, map, this.diagram.theme), hints: hintsOf(map) };
		});
	}
	private page(id: unknown = 1): Page {
		if (typeof id === "number") return this.pages[id - 1] ?? refuse("Use a page number starting at 1.");
		return this.part(id, "page") as Page;
	}
	private batch(page: Page) {
		let op = this.batches.get(page.id);
		if (!op) {
			op = { op: "add", page: page.id, nodes: [], edges: [], hints: [] };
			this.queue(op);
			this.batches.set(page.id, op);
		}
		return op;
	}
	private base(p: Part) {
		if (p.id.startsWith("$")) return;
		const page = findPage(contentOf(this.doc), p.place);
		return (p.base ??= p.type === "page" ? pageRev(page) : elementRev(elsOf(page).get(p.id)!));
	}
	private node(page: Page, value: unknown) {
		const name = string(value, "node");
		const known = this.parts.get(name);
		if (known?.place === page.id && known.type === "node") return known;
		this.charge(page.items.length);
		const candidates = page.items.filter((p) => p.type === "node" && p.fields.text === name);
		if (candidates.length !== 1) refuse(`Expected one node named ${name}, found ${candidates.length}. Use its id.`);
		return candidates[0]!;
	}
	private spec(raw: Fields) {
		const spec = this.fields(raw);
		if (["x", "y", "pinned", "pos", "bends", "p1", "p2"].some((key) => key in spec))
			refuse("Pika places diagram nodes and routes lines. Use hint or layout and leave hand-placed nodes pinned.");
		if (("w" in spec) !== ("h" in spec)) refuse("Give w and h together to set a shape's size.");
		if ("icon" in spec || "asset" in spec) {
			if ("icon" in spec && "asset" in spec) refuse("Choose icon or asset.");
			const shape = "icon" in spec ? "icon" : "image";
			if (spec.shape !== undefined && spec.shape !== shape) refuse(`This field needs shape ${shape}.`);
			spec.shape = shape;
		}
		return spec;
	}
	private add(page: Page, type: "node" | "edge", input: Fields) {
		if (++this.changes > 4000) limit("A diagram script may change up to 4,000 items.");
		const spec = this.spec(input);
		if ("as" in spec || "ref" in spec) refuse("Use ref only inside graph.");
		const p: Part = {
			id: this.name(),
			place: page.id,
			type,
			fields: { type, parent: null, pinned: false, container: false, fill: null, stroke: null, text: "", markup: "" },
		};
		// New nodes are placed together. Layout can compare each new node
		// with every node already on the page, including previous additions.
		if (type === "node") this.charge(Math.ceil(page.items.length / 2));
		if (type === "node" && spec.in != null) {
			const parent = this.node(page, spec.in);
			if (!parent.fields.container) refuse("A parent must be a container. Use addGroup.");
			p.fields.parent = spec.in = parent.id;
		}
		if (type === "edge") {
			spec.from = this.node(page, spec.from).id;
			spec.to = this.node(page, spec.to).id;
		}
		this.words(p, spec);
		for (const [k, v] of Object.entries(spec)) if (k !== "text" && k !== "in") p.fields[k] = v;
		this.batch(page)[type === "edge" ? "edges" : "nodes"].push({ ...spec, as: p.id });
		this.parts.set(p.id, p);
		page.items.push(p);
		this.track(page.id, p.id);
		return p;
	}
	private update(p: Part, raw: Fields) {
		const spec = this.spec(raw);
		for (const key of Object.keys(spec)) {
			// Repeating the existing size still prevents automatic growth if
			// another call in the same script changes this shape's words.
			if (key !== "w" && key !== "h" && same(spec[key], p.fields[key])) delete spec[key];
			else this.guard(p, key);
		}
		if (!Object.keys(spec).length) return this.token(p);
		if (++this.changes > 4000) limit("A diagram script may change up to 4,000 items.");
		if (p.type === "page") {
			if (Object.keys(spec).some((k) => k !== "name")) refuse("A page can be renamed with page.name.");
			p.fields.name = string(spec.name, "name");
			this.queue({ op: "rename_page", page: p.id, name: spec.name });
		} else {
			if ("in" in spec || "parent" in spec) refuse("Use moveInto(group) to put a node in a container.");
			this.words(p, spec);
			for (const [key, value] of Object.entries(spec)) if (key !== "text") p.fields[key] = value;
			this.queue({ op: "update", id: p.id, base: this.base(p), set: spec });
		}
		this.track(p.place, p.id);
		return this.token(p);
	}
	private graph(page: Page, spec: Fields) {
		if (!Array.isArray(spec.nodes) || !Array.isArray(spec.edges ?? [])) refuse("graph needs a nodes list and an optional edges list.");
		const nodes = spec.nodes.map((n) => object(n, "node")),
			edges = (spec.edges ?? []) as unknown[];
		if (nodes.length + edges.length > 4000) limit("A graph may have at most 4,000 nodes and edges together.");
		this.charge(page.items.length + nodes.length + edges.length);
		const earlier = page.items.slice(),
			matched = new Set<string>(),
			names = new Map<string, Part[]>(),
			ends = new Map<string, Part[]>();
		const key = (a: unknown, b: unknown) => JSON.stringify([a, b]);
		for (const p of earlier) {
			const map = p.type === "node" ? names : ends;
			const k = p.type === "node" ? key(p.fields.parent, p.fields.text) : key(p.fields.from, p.fields.to);
			const list = map.get(k) ?? [];
			list.push(p);
			map.set(k, list);
		}
		const pending = new Map<string, Fields>(),
			refs = new Map<string, Part>();
		for (const { ref: name, ...node } of nodes) {
			const id = string(name, "ref");
			if (!id || pending.has(id)) refuse(`Give every node a different ref. Duplicate: ${id}.`);
			pending.set(id, node);
		}
		const resolving = new Set<string>(),
			used = new Set<string>();
		const record = (p: Part, status: "matched" | "new" | "unlisted") => {
			if (p.type === "node") this.graphChanges.push({ id: p.id, status, text: String(p.fields.text ?? "").slice(0, 100) });
			matched.add(p.id);
		};
		const resolve = (name: unknown): Part => {
			const id = string(name, "ref");
			const known = refs.get(id);
			if (known) return known;
			const node = pending.get(id);
			if (!node) return this.node(page, id);
			if (resolving.has(id) || resolving.size >= 32) refuse("A graph contains a cycle or more than 32 levels of containers.");
			resolving.add(id);
			const parent = node.in == null ? null : resolve(node.in).id;
			const text = string(node.text ?? node.label, "graph node text");
			const k = key(parent, text);
			const candidates = names.get(k) ?? [];
			if (used.has(k) || candidates.length > 1) refuse(`Ambiguous node ${text} in this container. Use ids or addNode.`);
			used.add(k);
			const existing = candidates[0];
			const { in: _parent, ...rest } = node;
			const p = existing ?? this.add(page, "node", { ...rest, in: parent });
			if (existing) this.update(existing, rest);
			refs.set(id, p);
			resolving.delete(id);
			record(p, existing ? "matched" : "new");
			return p;
		};
		for (const id of pending.keys()) resolve(id);
		const pairs = new Set<string>();
		for (const raw of edges) {
			const { from, to, ...rest } = object(raw, "edge");
			const a = resolve(from).id,
				b = resolve(to).id,
				k = key(a, b);
			const candidates = ends.get(k) ?? [];
			if (pairs.has(k) || candidates.length > 1) refuse("Parallel lines need explicit connect calls or edge ids.");
			pairs.add(k);
			const edge = candidates[0];
			if (edge) {
				this.update(edge, rest);
				matched.add(edge.id);
			} else this.add(page, "edge", { from: a, to: b, ...rest });
		}
		for (const p of earlier) if (p.type === "node" && !matched.has(p.id)) record(p, "unlisted");
		const batch = this.batches.get(page.id);
		if (batch && spec.flow !== undefined) batch.flow = spec.flow;
		return Object.fromEntries([...refs].map(([k, p]) => [k, this.token(p)]));
	}

	private remove(p: Part) {
		const page = this.page(p.place);
		const removed = new Set([p.id]);
		// Removal cascades to contents and attached lines. Protect every target.
		for (let changed = true; changed; ) {
			changed = false;
			this.charge(page.items.length);
			for (const item of page.items) {
				if (removed.has(item.id)) continue;
				if (p.type === "page" || ["parent", "from", "to"].some((k) => removed.has(String(item.fields[k])))) {
					removed.add(item.id);
					changed = true;
				}
			}
		}
		for (const key of removed) this.guard(this.part(key), "*");
		if (p.type === "page") {
			this.queue({ op: "delete_page", page: p.id, base: this.base(p) });
			this.pages.splice(this.pages.indexOf(page), 1);
		} else this.queue({ op: "delete", ids: [p.id], base: this.base(p) });
		page.items = page.items.filter((x) => !removed.has(x.id));
		for (const key of removed) {
			this.track(p.place, key);
			this.parts.delete(key);
		}
	}

	handle(id: string, method: string, args: unknown[]): unknown {
		const [a, b, c] = args;
		if (id === "doc") {
			if (method === "read" && a === "pages") return this.pages.map((p) => this.token(p));
			if (method === "page") return this.token(this.page(a));
			if (method === "addPage") {
				const key = this.name(),
					name = string(a, "page name");
				const p: Page = { id: key, type: "page", fields: { name }, place: key, items: [] };
				this.queue({ op: "add_page", name, as: key });
				this.parts.set(key, p);
				this.pages.push(p);
				this.track(key, key);
				return this.token(p);
			}
			if (method === "setTheme") {
				this.guard({ id: "theme", type: "theme", place: "theme", fields: { theme: this.diagram.theme.id } }, "theme");
				this.queue({ op: "theme", id: string(a, "theme") });
				for (const page of this.pages) this.track(page.id, page.id);
				return null;
			}
			if (this.pages.length !== 1) refuse("Select a page with doc.page(number) before editing a multi-page diagram.");
			id = this.pages[0]!.id;
		}
		const p = this.part(id),
			page = this.page(p.place);
		if (method === "remove") return this.remove(p);
		if (method === "set") return this.update(p, object(a, "set"));
		if (method === "read") {
			const key = string(a, "property");
			if (p.type === "page" && (key === "nodes" || key === "edges")) {
				this.charge(page.items.length);
				return page.items.filter((item) => item.type === key.slice(0, -1)).map((item) => this.token(item));
			}
			if (["from", "to", "parent"].includes(key)) {
				const target = this.read(p, key);
				return target ? ref(String(target), "node") : null;
			}
			if (key === "box") {
				if (id.startsWith("$")) refuse("New diagram nodes are placed after the script. Call show(page) to inspect them.");
				const { x, y, w, h } = p.fields;
				return { x, y, w, h };
			}
			return this.read(p, key);
		}
		if (p.type === "page") {
			if (["find", "one", "inspect"].includes(method)) return this.search(page.items, method, a);
			if (method === "graph") return this.graph(page, object(a, "graph"));
			if (method === "node") return this.token(this.node(page, a));
			if (method === "addGroup" || method === "addNode")
				return this.token(this.add(page, "node", { ...object(a), ...(method === "addGroup" && { container: true }) }));
			if (method === "connect") return this.token(this.add(page, "edge", { ...object(c ?? {}), from: a, to: b }));
			if (method === "edge") {
				const start = this.node(page, a),
					end = this.node(page, b);
				this.charge(page.items.length);
				const found = page.items.filter((el) => el.type === "edge" && el.fields.from === start.id && el.fields.to === end.id);
				if (found.length !== 1) refuse(`Expected one directed line, found ${found.length}. Choose a line from page.edges by id.`);
				return this.token(found[0]!);
			}
			if (method === "hint") {
				const kind = string(a, "hint");
				if (!["left_of", "above", "same_row", "same_column"].includes(kind) || !Array.isArray(b))
					refuse("Use left_of, above, same_row or same_column and an array of nodes.");
				const ids = b.map((v) => this.node(page, v).id);
				const add = this.batches.get(id);
				if (add) add.hints.push({ [kind]: ids });
				else this.queue({ op: "hint", page: id, [kind]: ids });
				this.track(id, id);
				return null;
			}
			if (method === "layout") {
				const { flow, kind, items, ...extra } = object(a ?? {});
				if (Object.keys(extra).length) refuse("Layout accepts flow, kind and items. Pinned nodes always stay in place.");
				if (items !== undefined && !Array.isArray(items)) refuse("items must be a list of handles.");
				this.charge(page.items.length * 40);
				const ids = items?.map((v) => this.node(page, v).id);
				this.queue({ op: "layout", page: id, flow, kind, ids });
				this.batches.delete(id);
				this.track(id, id);
				return null;
			}
		}
		if (method === "replaceText") {
			const before = string(p.fields.text, "text"),
				match = string(a, "find"),
				replace = string(b, "replacement");
			const at = before.indexOf(match);
			if (!match || at === -1 || before.indexOf(match, at + 1) !== -1)
				refuse(`Expected one occurrence of ${match}. Current text: ${before.slice(0, 300)}.`);
			this.seen(p, "text");
			return this.update(p, { text: before.slice(0, at) + replace + before.slice(at + match.length) });
		}
		if (method === "moveInto" && p.type === "node") {
			const into = a === null ? null : this.node(page, a).id;
			if (into === p.fields.parent) return null;
			if (p.fields.pinned) refuse("A hand-placed node is pinned. Leave it in its current container.");
			this.guard(p, "parent");
			if (into) this.charge(page.items.length * 40);
			this.queue({ op: "move_into", ids: [p.id], into, base: this.base(p) });
			p.fields.parent = into;
			this.track(p.place, id);
			return null;
		}
		if (method === "split" && p.type === "edge") {
			const node = this.node(page, a),
				end = p.fields.to;
			if (!end) refuse("Cannot split an edge with a loose end.");
			this.update(p, { to: node.id });
			return this.token(this.add(page, "edge", { ...object(b ?? {}), from: node.id, to: end }));
		}
		return refuse(`Unknown ${p.type} method ${method}. Use addNode, addGroup or connect on a page.`);
	}
}
