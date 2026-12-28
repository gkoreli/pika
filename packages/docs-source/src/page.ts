import { type DefaultTreeAdapterTypes, parse, parseFragment } from "parse5";

/**
 * A web document's source as a tree of elements with their exact places in the source. The preview, the sidebar,
 * and comment anchors all use it, so none of them has to believe what the running page says about itself.
 */

/** Marks each element of the rendered page with its index in {@link PageTree.elements}. */
export const ELEMENT_ATTRIBUTE = "data-pika-id";

export interface PageText {
	/** The place of the raw text, character references included. */
	start: number;
	end: number;
	/** The decoded text. */
	value: string;
}

export interface PageElement {
	id: number;
	tag: string;
	/** `id`, else the first class, for telling elements apart in lists. */
	name: string;
	/** The whole element, from `<` of the start tag. */
	start: number;
	end: number;
	/** The end of the start tag, where the content begins. */
	contentStart: number;
	/** Where the end tag begins; equals `end` without one. */
	contentEnd: number;
	parent: number | null;
	children: number[];
	/** Direct text children in order. */
	texts: PageText[];
	/** Whether it holds only text and `<br>`, all with a place, so the text can be edited as text: see {@link elementText}. */
	plainText: boolean;
	/** Whether a line break in it is a `<br>`. In `<pre>`, SVG and an `<option>` it is a line end of the source. */
	breaksWithTag: boolean;
}

export interface PageTree {
	source: string;
	elements: PageElement[];
	roots: number[];
	/** Where the `http-equiv` attributes begin that make the page load again or leave. */
	refreshes: number[];
}

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

/** Elements whose text is code, not prose. */
const RAW_TEXT = new Set(["script", "style", "template", "noscript", "iframe", "textarea", "title"]);
const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";
/** HTML elements in which a line end of the source is a line break, or which cannot hold a `<br>`. */
const LINE_ENDS = new Set(["pre", "listing", "option"]);

export function parsePage(source: string): PageTree {
	const elements: PageElement[] = [];
	const roots: number[] = [];
	const refreshes: number[] = [];

	const visit = (node: Node, parent: PageElement | null) => {
		if (!("childNodes" in node)) return;
		if ("tagName" in node && node.tagName === "meta") {
			const at = node.sourceCodeLocation?.attrs?.["http-equiv"];
			if (at && node.attrs.some((attr) => attr.name === "http-equiv" && attr.value.trim().toLowerCase() === "refresh")) refreshes.push(at.startOffset);
		}
		let next = parent;
		const place = "tagName" in node ? (node as Element).sourceCodeLocation : null;
		// An element the parser made up (an omitted <body>, or one repeated by misnested tags) has no start tag.
		if (place?.startTag && "tagName" in node) {
			const attribute = (name: string) => node.attrs.find((attr) => attr.name === name)?.value.trim();
			const firstClass = attribute("class")?.split(/\s+/)[0];
			const texts: PageText[] = [];
			for (const child of node.childNodes) {
				if (child.nodeName !== "#text" || !("value" in child) || !child.sourceCodeLocation) continue;
				texts.push({ start: child.sourceCodeLocation.startOffset, end: child.sourceCodeLocation.endOffset, value: child.value });
			}
			next = {
				id: elements.length,
				tag: node.tagName,
				name: attribute("id") ? `#${attribute("id")}` : firstClass ? `.${firstClass}` : "",
				start: place.startOffset,
				end: place.endOffset,
				contentStart: place.startTag.endOffset,
				contentEnd: place.endTag?.startOffset ?? place.endOffset,
				parent: parent?.id ?? null,
				children: [],
				texts,
				plainText: false,
				breaksWithTag: (parent?.breaksWithTag ?? true) && node.namespaceURI === HTML_NAMESPACE && !LINE_ENDS.has(node.tagName),
			};
			let at = next.contentStart;
			for (const child of node.childNodes) {
				const own = child.nodeName === "#text" || (child.nodeName === "br" && (child as Element).sourceCodeLocation?.startTag) ? child.sourceCodeLocation : undefined;
				at = own?.startOffset === at ? own.endOffset : Number.NaN;
			}
			next.plainText = !RAW_TEXT.has(next.tag) && node.childNodes.length > 0 && at === next.contentEnd;
			elements.push(next);
			(parent ? parent.children : roots).push(next.id);
		}
		for (const child of node.childNodes) visit(child, next);
	};
	visit(parse(source, { sourceCodeLocationInfo: true }), null);
	return { source, elements, roots, refreshes };
}

const NESTED_PAGE = /srcdoc/gi;

/**
 * The source as it runs in the preview: each element's id is written into its start tag, and nested srcdoc frames are
 * switched off (`bridge.js` says why, and does the same for what scripts write later). A page that loads itself again
 * would leave an error page behind, so that is off too. Lines stay the same.
 * `still` is for a browser that cannot keep the page off the network: see {@link withoutConnections}.
 * `head` goes after the doctype, so that it neither switches to quirks mode nor lets a page script run first.
 */
export function annotate(tree: PageTree, head = "", still = false): string {
	const { source, elements } = tree;
	const scripts = elements.filter((element) => element.tag === "script");
	const edits = elements.map((element) => {
		const at = element.start + 1 + element.tag.length;
		return { at, to: at, text: ` ${ELEMENT_ATTRIBUTE}="${element.id}"` };
	});
	for (const { index } of source.matchAll(NESTED_PAGE)) {
		// In a script, an escape keeps the program's meaning; the bridge stops what it then does.
		const inScript = scripts.some((script) => script.contentStart <= index && index < script.contentEnd);
		edits.push(inScript ? { at: index + 5, to: index + 6, text: source[index + 5] === "c" ? "\\u0063" : "\\u0043" } : { at: index, to: index + 6, text: "data-off" });
	}
	// A page that is only shown loses the whole element below.
	if (!still) for (const at of tree.refreshes) edits.push({ at, to: at + "http-equiv".length, text: "data-off" });
	edits.sort((a, b) => a.at - b.at);
	let html = "";
	let from = 0;
	for (const { at, to, text } of edits) {
		html += source.slice(from, at) + text;
		from = to;
	}
	html += source.slice(from);
	if (still) html = withoutConnections(html);
	const doctype = /^\s*(?:<!--[\s\S]*?-->\s*)*<!doctype[^>]*>/i.exec(html)?.[0] ?? "";
	return doctype + head + html.slice(doctype.length);
}

/** Elements that load or go somewhere by themselves. */
const CONNECTING = new Set(["script", "link", "base", "iframe", "frame", "object", "embed", "portal", "fencedframe"]);

/** Removes everything that makes a page without scripts connect to an address: such elements, and where links and forms lead. */
export function withoutConnections(html: string): string {
	let now = html;
	// Removing a piece can change how the rest is read, so repeat until nothing is found.
	for (let round = 0; round < 20; round++) {
		const cuts: { from: number; to: number }[] = [];
		const visit = (node: Node) => {
			if ("tagName" in node) {
				const place = node.sourceCodeLocation;
				const names = new Set(node.attrs.map((attr) => attr.name));
				// SVG animation can give a link its address later.
				const animatesLink = node.attrs.some((attr) => attr.name === "attributeName" && /href/i.test(attr.value));
				if (place && (CONNECTING.has(node.tagName) || (node.tagName === "meta" && names.has("http-equiv")) || animatesLink)) {
					cuts.push({ from: place.startOffset, to: place.endOffset });
				} else {
					// An SVG link can have both `href` and `xlink:href`; the parser calls both "href".
					const local = node.attrs.every((attr) => attr.name !== "href" || attr.value.startsWith("#"));
					for (const [name, at] of Object.entries(place?.attrs ?? {})) {
						const link = (name === "href" || name === "xlink:href") && ["a", "area"].includes(node.tagName);
						if ((link && !local) || ["ping", "action", "formaction"].includes(name)) cuts.push({ from: at.startOffset, to: at.endOffset });
					}
				}
			}
			if ("content" in node) visit(node.content);
			if ("childNodes" in node) node.childNodes.forEach(visit);
		};
		visit(parse(now, { sourceCodeLocationInfo: true }));
		if (cuts.length === 0) return now;
		cuts.sort((a, b) => a.from - b.from || b.to - a.to);
		let out = "";
		let at = 0;
		for (const { from, to } of cuts) {
			if (from >= at) out += now.slice(at, from);
			at = Math.max(at, to);
		}
		now = out + now.slice(at);
	}
	throw new Error("This page cannot be made safe to show");
}

export function elementAt(tree: PageTree, offset: number): PageElement | null {
	let found: PageElement | null = null;
	let candidates = tree.roots;
	for (;;) {
		const id = candidates.find((candidate) => {
			const element = tree.elements[candidate];
			return element !== undefined && element.start <= offset && offset < element.end;
		});
		if (id === undefined) return found;
		found = tree.elements[id] ?? null;
		if (!found) return null;
		candidates = found.children;
	}
}

/** All text inside an element, with whitespace collapsed. */
export function textOf(tree: PageTree, element: PageElement): string {
	const parts: PageText[] = [];
	const visit = (item: PageElement) => {
		if (RAW_TEXT.has(item.tag) && item !== element) return;
		parts.push(...item.texts);
		for (const id of item.children) {
			const child = tree.elements[id];
			if (child) visit(child);
		}
	};
	visit(element);
	parts.sort((a, b) => a.start - b.start);
	return parts
		.map((part) => part.value)
		.join("")
		.replace(/\s+/g, " ")
		.trim();
}

const REFERENCE = /&(?:#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]*);?/y;

/** A piece of text that is written or left out as a whole, and its place in the source. */
export interface TextUnit {
	value: string;
	start: number;
	end: number;
}

/** The letters and character references of a text. */
function* unitsOf(source: string, text: PageText): Generator<TextUnit> {
	const before = source.slice(0, text.end);
	for (let at = text.start; at < text.end; ) {
		REFERENCE.lastIndex = at;
		const reference = source[at] === "&" ? REFERENCE.exec(before)?.[0] : undefined;
		const node = reference ? parseFragment(reference).childNodes[0] : undefined;
		// "&notit;" decodes to "¬it;": only a whole reference is one step.
		const decoded = node && "value" in node && node.value !== reference ? node.value : undefined;
		const end = at + (decoded === undefined ? 1 : reference!.length);
		yield { value: decoded ?? source[at]!, start: at, end };
		at = end;
	}
}

/** Maps an offset in a text's decoded value to the source; a place inside a character reference maps to its start. */
export function textOffsetToSource(source: string, text: PageText, offset: number): number {
	let decoded = 0;
	for (const { value, start } of unitsOf(source, text)) {
		if (decoded + value.length > offset) return start;
		decoded += value.length;
	}
	return text.end;
}

/**
 * The text of an element with `plainText` as somebody writes it: a `<br>` is a line break, and where the source only
 * goes on in the next line, a space, or nothing beside a `<br>` and at both ends, as the page shows it. Each unit says
 * which piece of the source it stands for.
 */
export function elementText(tree: PageTree, element: PageElement): { text: string; units: TextUnit[] } {
	const { source, elements } = tree;
	const breaks = element.children.map((id) => ({ value: "\n", start: elements[id]!.start, end: elements[id]!.end }));
	const pieces: TextUnit[] = [];
	for (const text of element.texts) {
		while (breaks[0] && breaks[0].start < text.start) pieces.push(breaks.shift()!);
		pieces.push(...unitsOf(source, text));
	}
	pieces.push(...breaks);
	const text = () => units.map((unit) => unit.value).join("");
	let units = pieces;
	if (!element.breaksWithTag) return { text: text(), units };
	units = [];
	for (let i = 0; i < pieces.length; ) {
		const from = i;
		while (i < pieces.length && pieces[i]!.end - pieces[i]!.start === 1 && /[ \t\n\f]/.test(pieces[i]!.value)) i++;
		const space = pieces.slice(from, i);
		if (!space.some((unit) => unit.value === "\n")) units.push(...space);
		else {
			const [before, after] = [units.at(-1), pieces[i]];
			const { end } = space.at(-1)!;
			// Taken along by the `<br>` beside it, so that it goes when that goes.
			if (before?.value === "\n") before.end = end;
			else if (after?.value === "\n") after.start = space[0]!.start;
			else if (before && after) units.push({ value: " ", start: space[0]!.start, end });
		}
		if (i < pieces.length) units.push(pieces[i++]!);
	}
	return { text: text(), units };
}

export function escapeText(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Replaces each `assets/<name>` address (in an attribute or a CSS `url()`) with the asset's `data:` URL: the page
 * has no network, so it cannot load them itself.
 */
export function inlineAssets(source: string, assets: ReadonlyMap<string, string>): { html: string; missing: string[] } {
	const missing = new Set<string>();
	const html = source.replace(/(["'(=]\s*)(?:\.\/)?assets\/([\w.\-%]+)/g, (whole, before: string, raw: string) => {
		let name = raw;
		try {
			name = decodeURIComponent(raw);
		} catch {
			// Not percent-encoded; the raw name is the name.
		}
		const url = assets.get(name);
		if (url) return before + url;
		missing.add(name);
		return whole;
	});
	return { html, missing: [...missing] };
}
