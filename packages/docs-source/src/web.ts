/** The `web` document type: one HTML page as text, and the images it uses as `assets/<name>`. */
import {
	type AssetRef,
	type DocAnchor,
	DocumentError,
	type DocumentTypeModule,
	encodeTextRange,
	normalizeNewlines,
	replaceText,
	resolveTextRange,
	type TextRangeData,
	textProposalPlace,
	toBase64,
} from "@pika/documents";
import type * as Y from "yjs";
import { elementText, escapeText, inlineAssets, type PageElement, type PageTree, parsePage, textOf } from "./page.ts";
import { applyTextOp, assetField, checkBase, lineOf, readPage, revisionOf, stringField } from "./source.ts";

export const webSource = (doc: Y.Doc): Y.Text => doc.getText("source");
export const webAssets = (doc: Y.Doc): Y.Map<AssetRef> => doc.getMap<AssetRef>("assets");

export function cleanAssetName(raw: string): string {
	const name = raw.trim().replace(/^assets\//, "");
	if (!/^[\w.-]{1,100}$/.test(name)) throw new DocumentError("invalid_operation", `"${raw}" is not usable; use letters, digits, ".", "-" and "_"`);
	return name;
}

/** "body/main/section[2]/h2": the position among siblings with the same tag, left out when it is the only one. */
export function elementPath(tree: PageTree, element: PageElement): string {
	const parts: string[] = [];
	for (let at: PageElement | undefined = element; at; at = at.parent === null ? undefined : tree.elements[at.parent]) {
		const { tag, id, parent } = at;
		const siblings = (parent === null ? tree.roots : tree.elements[parent]!.children).filter((other) => tree.elements[other]!.tag === tag);
		parts.unshift(siblings.length > 1 ? `${tag}[${siblings.indexOf(id) + 1}]` : tag);
	}
	return parts.join("/");
}

/** Finds an element by "#id" or by the path of {@link elementPath}. */
export function findElement(tree: PageTree, address: string): PageElement | null {
	if (address.startsWith("#")) {
		const hits = tree.elements.filter((element) => element.name === address);
		return hits.length === 1 ? hits[0]! : null;
	}
	let candidates = tree.roots;
	let found: PageElement | null = null;
	for (const part of address.split("/")) {
		const match = /^([^[\]]+)(?:\[(\d+)\])?$/.exec(part);
		if (!match) return null;
		const same = candidates.filter((id) => tree.elements[id]!.tag === match[1]!.toLowerCase());
		if (!match[2] && same.length > 1) return null;
		const id = same[Number(match[2] ?? 1) - 1];
		if (id === undefined) return null;
		found = tree.elements[id]!;
		candidates = found.children;
	}
	return found;
}

export const elementLabel = (element: PageElement): string => `<${element.tag}>${element.name && ` ${element.name}`}`;

export interface WebElementData extends TextRangeData {
	tag: string;
	name: string;
}

export function elementAnchor(doc: Y.Doc, tree: PageTree, element: PageElement): DocAnchor {
	const data: WebElementData = { ...encodeTextRange(webSource(doc), element.start, element.end), tag: element.tag, name: element.name };
	return { kind: "element", data, quote: textOf(tree, element).slice(0, 2_000), label: elementLabel(element) };
}

export function sourceAnchor(doc: Y.Doc, from: number, to: number): DocAnchor {
	const text = webSource(doc);
	const content = text.toString();
	return { kind: "range", data: encodeTextRange(text, from, to), quote: content.slice(from, Math.min(to, from + 2_000)), label: `Line ${lineOf(content, from)}` };
}

export interface WebPlace {
	from: number;
	to: number;
	element?: PageElement;
}

export function resolveWebAnchor(doc: Y.Doc, anchor: DocAnchor, tree?: PageTree): WebPlace | null {
	const text = webSource(doc);
	if (anchor.kind === "range") return resolveTextRange(doc, text, anchor.data as TextRangeData, anchor.quote);
	if (anchor.kind !== "element") return null;
	const data = anchor.data as WebElementData;
	const page = tree ?? parsePage(text.toString());
	const place = (element: PageElement): WebPlace => ({ from: element.start, to: element.end, element });
	// By its characters. The quote is what the page shows and not source, so it cannot help here.
	const range = resolveTextRange(doc, text, data, "");
	const own = range && page.elements.find((element) => element.start >= range.from && element.end <= range.to && element.tag === data.tag);
	if (own) return place(own);
	// Written anew: by its id, else by its text, and only when one element fits.
	const same = page.elements.filter((element) => element.tag === data.tag);
	const named = data.name.startsWith("#") ? same.filter((element) => element.name === data.name) : [];
	if (named.length === 1) return place(named[0]!);
	const alike = anchor.quote ? same.filter((element) => textOf(page, element).slice(0, 2_000) === anchor.quote) : [];
	return alike.length === 1 ? place(alike[0]!) : null;
}

/**
 * Changes the text of an element that holds only text and `<br>`, as {@link elementText} gives it: a line break becomes a
 * `<br>`. The source of what stays the same stays the same. `element` is of `tree`, the present page. Call it in a transaction.
 */
export function setElementText(doc: Y.Doc, tree: PageTree, element: PageElement, value: string): void {
	if (!element.plainText) throw new DocumentError("invalid_operation", `${elementLabel(element)} holds more than text; edit its source`);
	const { text, units } = elementText(tree, element);
	const next = normalizeNewlines(value);
	if (next === text) return;
	let [head, first, tail, last] = [0, 0, 0, units.length];
	for (; first < last && next.startsWith(units[first]!.value, head); first++) head += units[first]!.value.length;
	for (; last > first; last--) {
		const unit = units[last - 1]!.value;
		if (next.length - tail - unit.length < head || !next.endsWith(unit, next.length - tail)) break;
		tail += unit.length;
	}
	const written = escapeText(next.slice(head, next.length - tail));
	// Between two units there is nothing; before the first and after the last there may be line ends of the source.
	const from = units[first]?.start ?? units.at(-1)?.end ?? element.contentStart;
	const to = last > first ? units[last - 1]!.end : from;
	replaceText(webSource(doc), from, to, element.breaksWithTag ? written.replaceAll("\n", "<br>") : written);
}

/** An element whose text somebody edits outside the document, held by its characters: numbers and paths name another one after a change above it. */
export interface HeldElement {
	/** As {@link elementText} gave it. */
	readonly text: string;
	readonly tag: string;
	/** The first character of the start tag. */
	readonly begin: TextRangeData;
	/** All that is between the tags. */
	readonly content: TextRangeData;
}

/** Holds an element with `plainText`. */
export function holdElement(doc: Y.Doc, tree: PageTree, element: PageElement): HeldElement {
	const range = (from: number, to: number) => encodeTextRange(webSource(doc), from, to);
	return {
		text: elementText(tree, element).text,
		tag: element.tag,
		begin: range(element.start, element.start + 1),
		content: range(element.contentStart, element.contentEnd),
	};
}

/**
 * The held element in `tree`, the present page. It is "same" only when the characters that were its content are still
 * the whole content of an element, and read the same: one that merely looks alike is never taken for it. An undone
 * deletion brings it back.
 */
export function findHeldElement(doc: Y.Doc, tree: PageTree, held: HeldElement): { state: "same" | "changed"; element: PageElement } | { state: "gone" } {
	const place = (range: TextRangeData) => resolveTextRange(doc, webSource(doc), range, "");
	const content = place(held.content);
	if (content) {
		const same = tree.elements.find((element) => element.plainText && element.contentStart === content.from && element.contentEnd === content.to);
		if (same && elementText(tree, same).text === held.text) return { state: "same", element: same };
	}
	const begin = place(held.begin);
	const own =
		(begin && tree.elements.find((element) => element.start === begin.from)) ??
		(content && tree.elements.findLast((element) => element.tag === held.tag && element.contentStart <= content.from && content.to <= element.contentEnd));
	return own ? { state: "changed", element: own } : { state: "gone" };
}

/** The page as one file, with its images inside. */
export async function standalonePage(
	doc: Y.Doc,
	get: (id: string) => Promise<{ bytes: Uint8Array; mimeType: string }>,
): Promise<{ html: string; missing: string[] }> {
	const source = webSource(doc).toString();
	const used = [...webAssets(doc).entries()].filter(([name]) => source.includes(name) || source.includes(encodeURIComponent(name)));
	const urls = await Promise.all(
		used.map(async ([name, ref]) => {
			const { bytes, mimeType } = await get(ref.id);
			return [name, `data:${mimeType};base64,${toBase64(bytes)}`] as const;
		}),
	);
	return inlineAssets(source, new Map(urls));
}

function newPage(title: string): string {
	const name = escapeText(title);
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${name}</title>
<style>
	body { margin: 0 auto; max-width: 42rem; padding: 3rem 1.5rem; font: 16px/1.6 system-ui, sans-serif; color: #1c1b1a; }
</style>
</head>
<body>
	<h1>${name}</h1>
	<p>Start here.</p>
</body>
</html>
`;
}

export const webModule: DocumentTypeModule & { readonly type: "web" } = {
	type: "web",
	schemaVersion: 1,
	roots: { source: "text", assets: "map" },

	initialize(doc, { title, source }) {
		webSource(doc).insert(0, normalizeNewlines(source ?? newPage(title)));
	},

	validate(doc) {
		const urls = new Map([...webAssets(doc).keys()].map((name) => [name, "data:,"]));
		return inlineAssets(webSource(doc).toString(), urls).missing.map((name) => `The image assets/${name} is missing`);
	},

	proposalPlace: (live, after) => textProposalPlace(webSource(live), webSource(after).toString(), "Web page", "range"),
	read(doc, request) {
		const source = webSource(doc).toString();
		if (request.address) {
			const element = findElement(parsePage(source), request.address);
			if (!element) throw new DocumentError("address_not_found", `No single element at ${request.address}`, { address: request.address });
			return readPage(source.slice(element.start, element.end), request);
		}
		const assets = [...webAssets(doc).entries()].map(([name, ref]) => `assets/${name} (${ref.mimeType}, ${ref.size} bytes)`);
		return readPage(`base=${revisionOf(source)}\nImages: ${assets.join(", ") || "none"}\n\n${source}`, request);
	},

	apply(doc, ops) {
		const text = webSource(doc);
		const anchors: DocAnchor[] = [];
		const done: string[] = [];
		for (const op of ops) {
			if (op.op === "add_image") {
				const name = cleanAssetName(stringField(op, "name"));
				if (webAssets(doc).has(name)) throw new DocumentError("invalid_operation", `An image "${name}" already exists`);
				webAssets(doc).set(name, assetField(op));
				done.push(`Added assets/${name}`);
				continue;
			}
			const tree = parsePage(text.toString());
			const element = op.address ? findElement(tree, op.address) : null;
			if (op.address && !element) throw new DocumentError("address_not_found", `No single element at ${op.address}`, { address: op.address });
			if (op.op === "set_text") {
				if (!element) throw new DocumentError("invalid_operation", 'set_text needs the "address" of an element');
				// The text as the source has it, with its line ends, counts too.
				const raw = element.texts.map((part) => part.value).join("");
				const asInSource = !element.plainText || (element.children.length === 0 && (op.base === undefined ? op.expected !== undefined && normalizeNewlines(op.expected) === raw : op.base === revisionOf(raw)));
				checkBase(op, op.address!, asInSource ? raw : elementText(tree, element).text);
				const content = stringField(op, "content");
				setElementText(doc, tree, element, content);
				const next = parsePage(text.toString());
				const changed = next.elements.find((item) => item.start === element.start);
				if (changed) anchors.push(elementAnchor(doc, next, changed));
				done.push(`Changed the text of ${elementLabel(element)}`);
				continue;
			}
			if (op.op === "rewrite" && element) throw new DocumentError("invalid_operation", "rewrite replaces the whole page; it takes no address");
			const range = applyTextOp(text, op, { address: op.address ?? "the page", from: element?.start ?? 0, to: element?.end ?? text.length });
			if (!range) throw new DocumentError("invalid_operation", `Web pages have no operation "${op.op}"`);
			if (range.to > range.from) anchors.push(sourceAnchor(doc, range.from, range.to));
			done.push(op.op === "rewrite" ? "Rewrote the page" : `Edited line ${lineOf(text.toString(), range.from)}`);
		}
		return {
			summary: done.length === 1 ? done[0]! : `${done.length} edits: ${[...new Set(done)].slice(0, 3).join("; ")}`,
			anchors,
			output: `${done.join("\n")}\nbase=${revisionOf(text.toString())}`,
		};
	},

	resolveAnchor(doc, anchor) {
		const source = webSource(doc).toString();
		const tree = parsePage(source);
		const place = resolveWebAnchor(doc, anchor, tree);
		if (!place) return { state: "detached" };
		const holder = place.element ?? tree.elements.findLast((element) => element.start <= place.from && place.to <= element.end);
		return {
			state: "attached",
			order: place.from,
			address: holder ? elementPath(tree, holder) : "",
			label: place.element ? elementLabel(place.element) : `Line ${lineOf(source, place.from)}`,
			excerpt: source.slice(place.from, Math.min(place.to, place.from + 2_000)),
		};
	},

	exportFormats: ["html"],
	async export(doc, _format, assets) {
		const { html } = await standalonePage(doc, (id) => assets.get(id));
		return { bytes: new TextEncoder().encode(html), mimeType: "text/html", extension: "html" };
	},

	help: `One self-contained HTML page: markup, CSS in <style>, JavaScript in <script>.
The page runs in a locked frame with NO network: no external scripts, styles, fonts, images, fetch or nested frames, no localStorage or cookies, and links to other addresses do not open. Put everything into the page. Images of the document are at assets/<name>; draw others as inline SVG.
An address is an element: "#id", or a path such as "html/body/main/section[2]/h2" (the number counts siblings with the same tag). Without an address, an operation looks at the whole page.
Text in "expected", "before" and "after" is source text and must occur exactly once in the addressed place.
{"op":"replace","address":"#pricing","expected":"<b>10</b>","content":"<b>12</b>"}
{"op":"insert","before":"</main>","content":"<section id=\\"faq\\">...</section>\\n"}   ("after" works too)
{"op":"set_text","address":"html/body/h1","expected":"Old title","content":"New title"}   For an element that holds only text and <br>; content is plain text, not HTML. In "expected" and "content" a line break stands for <br>, so do not wrap long lines.
{"op":"add_image","name":"plot.png","asset":"<asset id>","mimeType":"image/png","size":1234}   After document_upload; then use src="assets/plot.png".
{"op":"rewrite","base":"<base from read>","content":"<!doctype html>..."}   Prefer replace: it keeps the owner's comments in place.`,
};
