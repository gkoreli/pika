import { type RichText, richFromPlain } from "@pika/docs-canvas";
import * as Y from "yjs";
import { readColor, readLabel } from "./drawio/label.ts";
import { decodeEntities } from "./drawio/xml.ts";
import { applyBoxes, initDiagram, insertEdge, insertNode, pinEnds, setBox } from "./model/edit.ts";
import { contentOf, findPage, readDiagram } from "./model/doc.ts";
import type { Head, ShapeKind } from "./model/types.ts";
import { arrangePage, type Flow, sizeFor } from "./layout/arrange.ts";

/** Flow charts in the language of Mermaid (https://mermaid.js.org/syntax/flowchart.html), without Mermaid itself. */

export interface FlowNode {
	id: string;
	text: string;
	shape: ShapeKind;
	/** Subgraph that it is in. */
	in: string | null;
	style: Record<string, string>;
}
export interface FlowEdge {
	from: string;
	to: string;
	text: string;
	dash: "solid" | "dot";
	thick: boolean;
	startHead: Head;
	endHead: Head;
	style: Record<string, string>;
}
export interface FlowChart {
	flow: Flow;
	nodes: FlowNode[];
	/** Subgraphs, outer ones first. */
	groups: { id: string; text: string; in: string | null; style: Record<string, string> }[];
	edges: FlowEdge[];
	lost: string[];
}

/** Brackets around the text of a node, longest first. */
const BRACKETS: readonly [open: string, close: string, shape: ShapeKind, near?: string][] = [
	["(((", ")))", "ellipse", "double circles"],
	["([", "])", "roundRect"],
	["[[", "]]", "rect", "subroutine shapes"],
	["[(", ")]", "cylinder"],
	["((", "))", "ellipse"],
	["{{", "}}", "hexagon"],
	["[/", "/]", "parallelogram"],
	["[\\", "\\]", "parallelogram", "parallelograms that lean to the left"],
	["[/", "\\]", "parallelogram", "trapezoids"],
	["[\\", "/]", "parallelogram", "trapezoids"],
	["[", "]", "rect"],
	["(", ")", "roundRect"],
	["{", "}", "diamond"],
	[">", "]", "note", "flags"],
];
/** Names of the `@{ shape: … }` form. */
const NAMED: Record<string, ShapeKind> = {
	rect: "rect",
	rectangle: "rect",
	proc: "rect",
	process: "rect",
	rounded: "roundRect",
	event: "roundRect",
	stadium: "roundRect",
	pill: "roundRect",
	terminal: "roundRect",
	cyl: "cylinder",
	cylinder: "cylinder",
	database: "cylinder",
	db: "cylinder",
	circle: "ellipse",
	circ: "ellipse",
	diam: "diamond",
	diamond: "diamond",
	decision: "diamond",
	question: "diamond",
	hex: "hexagon",
	hexagon: "hexagon",
	prepare: "hexagon",
	"lean-r": "parallelogram",
	"in-out": "parallelogram",
	doc: "document",
	document: "document",
	"notch-rect": "note",
	card: "note",
	cloud: "cloud",
	brace: "bracket",
	comment: "bracket",
	text: "text",
};

const unquote = (text: string): string => {
	const plain = text.trim();
	return /^"[\s\S]*"$/.test(plain) ? plain.slice(1, -1).replace(/^`([\s\S]*)`$/, "$1") : plain;
};
const styleOf = (text: string): Record<string, string> =>
	Object.fromEntries(
		text.split(/(?<!\\),/).flatMap((rule) => {
			const at = rule.indexOf(":");
			return at === -1 ? [] : [[rule.slice(0, at).trim(), rule.slice(at + 1).trim()]];
		}),
	);

/** Cuts the text into statements: at line ends and semicolons that are not inside of quotes or brackets. */
function statements(source: string): { text: string; line: number }[] {
	const out: { text: string; line: number }[] = [];
	let [text, line, start, quoted, depth] = ["", 1, 1, false, 0];
	const push = (): void => {
		if (text.trim()) out.push({ text: text.trim(), line: start });
		text = "";
		start = line;
	};
	for (let i = 0; i < source.length; i += 1) {
		const c = source[i]!;
		if (c === '"') quoted = !quoted;
		else if (!quoted && "[({".includes(c)) depth += 1;
		else if (!quoted && "])}".includes(c)) depth = Math.max(0, depth - 1);
		// An entity such as `#quot;` ends in a semicolon too.
		const ends = c === "\n" ? !quoted || depth === 0 : c === ";" && !quoted && depth === 0;
		if (c === "\n") line += 1;
		if (ends) {
			quoted = false;
			depth = 0;
			push();
		} else text += c;
	}
	push();
	return out;
}

export function parseFlowChart(source: string): FlowChart {
	const lost = new Set<string>();
	const clean = source
		.replace(/^\ufeff/, "")
		.replace(/\r\n?/g, "\n")
		.replace(/^\s*---\n[\s\S]*?\n---[ \t]*(?=\n)/, (head) => head.replace(/[^\n]/g, ""))
		.replace(/%%\{[\s\S]*?\}%%/g, (head) => head.replace(/[^\n]/g, ""))
		.replace(/^\s*%%.*$/gm, "");
	const [head, ...rest] = statements(clean);
	const kind = /^(flowchart(?:-elk)?|graph)\b[ \t]*(TB|TD|BT|LR|RL)?\s*$/i.exec(head?.text ?? "");
	if (!kind) {
		const word = /^\w+/.exec(head?.text ?? "")?.[0];
		throw new Error(word ? `Only flow charts can be imported from Mermaid, and this is a "${word}"` : "The file has no Mermaid flow chart");
	}
	const direction = (kind[2] ?? "TB").toUpperCase();
	if (direction === "BT") lost.add("the direction from bottom to top, now from top to bottom");
	if (direction === "RL") lost.add("the direction from right to left, now from left to right");

	const nodes = new Map<string, FlowNode>();
	const groups = new Map<string, FlowChart["groups"][number]>();
	const edges: FlowEdge[] = [];
	const classes = new Map<string, Record<string, string>>();
	const uses: [id: string, name: string][] = [];
	const stack: string[] = [];

	for (const { text, line } of rest) {
		const fail = (why: string): never => {
			throw new Error(`Line ${line} of the Mermaid file cannot be read: ${why}`);
		};
		const word = /^[A-Za-z]+/.exec(text)?.[0] ?? "";
		if (word === "subgraph") {
			const body = text.slice(8).trim();
			const titled = /^([^\s[]+)\s*\[([\s\S]*)\]$/.exec(body);
			const id = titled ? titled[1]! : unquote(body) || `subgraph-${groups.size + 1}`;
			if (groups.has(id)) fail(`the subgraph "${id}" is there twice`);
			groups.set(id, { id, text: titled ? unquote(titled[2]!) : unquote(body), in: stack.at(-1) ?? null, style: {} });
			stack.push(id);
			continue;
		}
		if (text === "end") {
			if (stack.pop() === undefined) fail('"end" without a subgraph');
			continue;
		}
		if (word === "direction" && /^direction\s+(TB|TD|BT|LR|RL)$/.test(text)) {
			lost.add("directions of single subgraphs");
			continue;
		}
		if (word === "classDef") {
			const [, names, rules] = /^classDef\s+(\S+)\s+([\s\S]+)$/.exec(text) ?? fail("a class needs a name and a style");
			for (const name of names!.split(",")) classes.set(name, styleOf(rules!));
			continue;
		}
		if (word === "class" && /^class\s+\S+(\s*,\s*\S+)*\s+\S+$/.test(text)) {
			const [, ids, name] = /^class\s+([\s\S]+)\s+(\S+)$/.exec(text)!;
			for (const id of ids!.split(",")) uses.push([id.trim(), name!]);
			continue;
		}
		if (word === "style" && /^style\s+\S+\s+\S/.test(text)) {
			const [, id, rules] = /^style\s+(\S+)\s+([\s\S]+)$/.exec(text)!;
			classes.set(`style:${id}`, { ...classes.get(`style:${id}`), ...styleOf(rules!) });
			uses.push([id!, `style:${id}`]);
			continue;
		}
		if (word === "linkStyle") {
			const [, which, rules] = /^linkStyle\s+([\d,\s]+|default)\s+([\s\S]+)$/.exec(text) ?? fail("a line style needs the number of a line");
			const list = which === "default" ? edges : which!.split(",").map((n) => edges[Number(n)] ?? fail(`there is no line ${n.trim()}`));
			for (const edge of list) Object.assign(edge.style, styleOf(rules!));
			continue;
		}
		if (word === "click" || word === "accTitle" || word === "accDescr") {
			lost.add(word === "click" ? "links and actions on a click" : "descriptions for screen readers");
			continue;
		}

		// A chain: nodes joined by "&", with lines between them.
		let at = 0;
		const skip = (): void => {
			while (/\s/.test(text[at] ?? "")) at += 1;
		};
		const readNode = (): string => {
			skip();
			const id =
				/^(?:[\p{L}\p{N}_](?:[\p{L}\p{N}_.]|-(?![-.>=ox]))*)/u.exec(text.slice(at))?.[0] ??
				fail(`a node is missing before "${text.slice(at, at + 20)}"`);
			at += id.length;
			if (groups.has(id)) return id;
			let node = nodes.get(id);
			if (!node) {
				node = { id, text: id, shape: "rect", in: stack.at(-1) ?? null, style: {} };
				nodes.set(id, node);
			} else if (stack.length > 0 && node.in === null) node.in = stack.at(-1)!;
			if (text.startsWith("@{", at)) {
				const end = text.indexOf("}", at);
				if (end === -1) fail('"@{" is not closed');
				const body = text.slice(at + 2, end);
				const shape = /\bshape\s*:\s*"?([\w-]+)/.exec(body)?.[1];
				const label = /\blabel\s*:\s*("[^"]*"|[^,]+)/.exec(body)?.[1];
				if (label) node.text = unquote(label);
				if (shape) {
					const found = NAMED[shape];
					if (!found) lost.add(`the shape "${shape}", drawn as a rectangle`);
					node.shape = found ?? "rect";
				}
				at = end + 1;
			} else {
				const rest = text.slice(at);
				const fits = BRACKETS.filter(([open]) => rest.startsWith(open));
				if (fits.length > 0) {
					let best: { end: number; entry: (typeof BRACKETS)[number] } | null = null;
					for (const entry of fits) {
						const [open, close] = entry;
						const quoted = new RegExp(`^${open.replace(/[\\[\](){}|/]/g, "\\$&")}\\s*"[^"]*"\\s*`).exec(rest);
						const end = quoted ? (rest.startsWith(close, quoted[0].length) ? quoted[0].length : -1) : rest.indexOf(close, open.length);
						if (end !== -1 && (!best || open.length > best.entry[0].length || (open.length === best.entry[0].length && end < best.end)))
							best = { end, entry };
					}
					if (!best) return fail(`"${rest.slice(0, 12)}" is not closed`);
					const [open, close, shape, near] = best.entry;
					if (near) lost.add(`details of ${near}`);
					node.text = unquote(rest.slice(open.length, best.end));
					node.shape = shape;
					at += best.end + close.length;
				}
			}
			const named = /^:::([\w-]+)/.exec(text.slice(at));
			if (named) {
				uses.push([id, named[1]!]);
				at += named[0].length;
			}
			return id;
		};
		const readSet = (): string[] => {
			const ids = [readNode()];
			for (;;) {
				skip();
				if (text[at] !== "&") return ids;
				at += 1;
				ids.push(readNode());
			}
		};
		const HEAD: Record<string, Head> = { "<": "arrow", ">": "arrow", o: "dot", x: "none", "": "none" };
		const readLine = (): Omit<FlowEdge, "from" | "to"> | null => {
			const rest = text.slice(at);
			const whole = /^(?:[\w-]+@)?([<ox]?)(--+|==+|-\.+-|~~~+)([>ox]?)(?:\s*\|([^|]*)\|)?/.exec(rest);
			// "-- text -->", "== text ==>" and "-. text .->"
			const split = /^([<ox]?)(--|==|-\.)\s*([^\s>\-=.][\s\S]*?|"[^"]*")\s*(--+|==+|\.+-)([>ox]?)/.exec(rest);
			const plain = whole && !(split && /^(--|==)$/.test(whole[2]!) && !whole[3]) ? whole : null;
			const found = plain ?? split;
			if (!found) return null;
			at += found[0].length;
			const [start, body, stop, words] = plain
				? [found[1]!, found[2]!, found[3]!, found[4] ?? ""]
				: [found[1]!, found[2]!, found[5]!, found[3]!];
			if (body[0] === "~") lost.add("invisible lines, now drawn");
			if (start === "x" || stop === "x") lost.add("crosses at the ends of lines");
			return {
				text: unquote(words),
				dash: body.startsWith("-.") ? "dot" : "solid",
				thick: body[0] === "=",
				startHead: HEAD[start]!,
				endHead: HEAD[stop]!,
				style: {},
			};
		};
		let from = readSet();
		for (;;) {
			skip();
			if (at >= text.length) break;
			const line = readLine() ?? fail(`"${text.slice(at, at + 20)}" is neither a line nor a node`);
			const to = readSet();
			for (const a of from) for (const b of to) edges.push({ ...line, from: a, to: b, style: {} });
			from = to;
		}
	}
	if (stack.length > 0) throw new Error(`The subgraph "${stack.at(-1)}" of the Mermaid file has no "end"`);
	// A name used before its subgraph was opened is that subgraph.
	for (const id of groups.keys()) nodes.delete(id);
	const base = classes.get("default");
	if (base) for (const node of nodes.values()) node.style = { ...base };
	for (const [id, name] of uses) {
		const target = nodes.get(id) ?? groups.get(id);
		const rules = classes.get(name);
		if (target && rules) target.style = { ...target.style, ...rules };
	}
	return {
		flow: direction === "LR" || direction === "RL" ? "right" : "down",
		nodes: [...nodes.values()],
		groups: [...groups.values()],
		edges,
		lost: [...lost],
	};
}

/** Fills a new document with a flow chart, laid out here. Says what did not come over. */
export function importMermaid(doc: Y.Doc, source: string): string[] {
	const chart = parseFlowChart(source);
	const lost = new Set(chart.lost);
	if (chart.nodes.length === 0) throw new Error("The Mermaid flow chart is empty");
	const rich = (text: string): RichText => {
		const plain = text
			.replace(/#(\w+);/g, (_, name: string) => decodeEntities(/^\d+$/.test(name) ? `&#${name};` : `&${name};`))
			.replace(/\\n/g, "\n");
		if (!/<\/?[a-z][^>]*>|&\w+;/i.test(plain)) return richFromPlain(plain);
		return readLabel(plain.replace(/\n/g, "<br>"), (what) => lost.add(what));
	};
	const look = (style: Record<string, string>, line = false): Record<string, unknown> => {
		const out: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(style)) {
			const color = readColor(value);
			const width = Number.parseFloat(value);
			if (key === "fill" && line) continue;
			if (key === "fill" || key === "stroke" || key === "color") {
				if (value === "none" || value === "transparent") out[key] = "none";
				else if (color) out[key] = color;
				else lost.add(`the colour "${value}"`);
			} else if (key === "stroke-width" && width >= 0) out.strokeWidth = width;
			else if (key === "stroke-dasharray") out.dash = "dash";
			else if (key === "font-weight" && value === "bold") out.bold = true;
			else lost.add(`the style "${key}"`);
		}
		return out;
	};
	doc.transact(() => {
		const content = contentOf(doc);
		if (content.size === 0) initDiagram(doc);
		const [page, ...others] = readDiagram(doc).pages;
		if (others.length > 0 || page!.elements.length > 0) throw new Error("A file can only be imported into an empty diagram");
		const ids = new Map<string, string>();
		const box = { x: 0, y: 0, w: 120, h: 60 };
		const parent = (id: string | null) => (id === null ? {} : { parent: ids.get(id)! });
		const holds = new Set([...chart.nodes, ...chart.groups].map((entry) => entry.in));
		for (const group of chart.groups) {
			// A frame around nothing would have no size.
			if (!holds.has(group.id)) lost.add("empty subgraphs, now shapes");
			ids.set(
				group.id,
				insertNode(content, page!.id, {
					...box,
					container: holds.has(group.id),
					text: rich(group.text),
					...look(group.style),
					...parent(group.in),
				}),
			);
		}
		for (const node of chart.nodes)
			ids.set(
				node.id,
				insertNode(content, page!.id, { ...box, shape: node.shape, text: rich(node.text), ...look(node.style), ...parent(node.in) }),
			);
		for (const { from, to, text, dash, thick, startHead, endHead, style } of chart.edges)
			insertEdge(content, page!.id, {
				from: { el: ids.get(from)!, port: null },
				to: { el: ids.get(to)!, port: null },
				...(text ? { text: rich(text) } : {}),
				...(dash === "dot" ? { dash } : {}),
				...(thick ? { strokeWidth: 3 } : {}),
				startHead,
				endHead,
				...look(style, true),
			});
		findPage(content, page!.id).set("flow", chart.flow);
		const made = readDiagram(doc);
		for (const el of made.pages[0]!.elements) if (el.type === "node" && !el.container) setBox(content, el.id, sizeFor(el, made.theme));
		const now = readDiagram(doc);
		applyBoxes(content, page!.id, arrangePage(now.pages[0]!, now.theme, { flow: chart.flow, pinned: true }));
		pinEnds(content, page!.id);
	});
	return [...lost];
}
