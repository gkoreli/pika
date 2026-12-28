import { byOrder, copyInto, type NamedPicture, plainText } from "@pika/docs-canvas";
import {
	type AgentOp,
	type AnchorResolution,
	type ApplyResult,
	type DocAnchor,
	DocumentError,
	type DocumentTypeModule,
	encodeTextRange,
	type JsonObject,
	resolveTextRange,
	type TextRangeData,
} from "@pika/documents";
import * as Y from "yjs";
import { type Applied, type Op, runEdit, runOps } from "./agent/apply.ts";
import { checkPages, type Finding, MAX_FINDINGS } from "./agent/check.ts";
import { HELP } from "./agent/help.ts";
import { elementRev, hintsOf, isPage, pageRev, readForAgent } from "./agent/read.ts";
import { contentOf, findElement, findPage, pagesOf, readDiagram, validateDiagram } from "./model/doc.ts";
import { initDiagram } from "./model/edit.ts";
import { diagramReview } from "./model/review.ts";
import type { DiagramElement, Page } from "./model/types.ts";
import { extentOf, pageMarkup, renderPage } from "./render/page.ts";

const cut = (text: string, length = 120): string => (text.length > length ? `${text.slice(0, length - 1)}…` : text);
const textIn = (el: DiagramElement): string => (el.type === "group" ? "" : plainText(el.text));
const NAMES: Partial<Record<string, string>> = { roundRect: "Rounded rectangle", rect: "Rectangle" };
const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** What people call an element: its first words, or else its kind. */
export function nameOf(el: DiagramElement): string {
	const words = textIn(el).replace(/\s+/g, " ").trim();
	if (words) return cut(words, 32);
	if (el.type !== "node") return el.type === "edge" ? "Line" : "Group";
	return el.container ? "Container" : (NAMES[el.shape] ?? capital(el.shape));
}

function locate(doc: Y.Doc, id: string): { page: Page; index: number; order: number; el: DiagramElement; many: boolean } | null {
	const { pages } = readDiagram(doc, false);
	for (const [index, page] of pages.entries()) {
		const order = page.elements.findIndex((el) => el.id === id);
		if (order !== -1) return { page, index, order, el: page.elements[order]!, many: pages.length > 1 };
	}
	return null;
}
const labelOf = ({ page, el, many }: { page: Page; el: DiagramElement; many: boolean }): string =>
	many ? `${page.name} · ${nameOf(el)}` : nameOf(el);

export function pageAnchor(doc: Y.Doc, pageId: string): DocAnchor {
	const page = findPage(contentOf(doc), pageId);
	return { kind: "page", data: { page: pageId }, quote: "", label: page.get("name") || "Page" };
}
export function elementAnchor(doc: Y.Doc, id: string): DocAnchor {
	const found = locate(doc, id);
	if (!found) throw new Error(`No element "${id}"`);
	return anchorOf(found);
}
const anchorOf = (found: { page: Page; el: DiagramElement; many: boolean }): DocAnchor => ({
	kind: "element",
	data: { page: found.page.id, el: found.el.id },
	quote: cut(textIn(found.el)),
	label: labelOf(found),
});
export type TextAnchorData = TextRangeData & { page: string; el: string };
export function textAnchor(doc: Y.Doc, id: string, from: number, to: number): DocAnchor {
	const base = elementAnchor(doc, id);
	const text = textAt(doc, id);
	if (!text) throw new Error(`"${id}" has no text`);
	return {
		...base,
		kind: "text",
		data: { ...(base.data as JsonObject), ...encodeTextRange(text, from, to) },
		quote: text.toString().slice(from, to),
	};
}
export function textAt(doc: Y.Doc, id: string): Y.Text | null {
	try {
		const text = findElement(contentOf(doc), id).el.get("text");
		return text instanceof Y.Text ? text : null;
	} catch {
		return null;
	}
}

function resolveAnchor(doc: Y.Doc, anchor: DocAnchor): AnchorResolution {
	const data = anchor.data as Partial<TextAnchorData>;
	if (anchor.kind === "page") {
		const { pages } = readDiagram(doc, false);
		const index = pages.findIndex((page) => page.id === data.page);
		return index === -1
			? { state: "detached" }
			: { state: "attached", order: index * 1e6, address: pages[index]!.id, label: pages[index]!.name || "Page", excerpt: "" };
	}
	const found = locate(doc, String(data.el));
	if (!found) return { state: "detached" };
	const base = {
		state: "attached" as const,
		order: found.index * 1e6 + (found.order + 1) * 10,
		address: found.el.id,
		label: labelOf(found),
	};
	if (anchor.kind !== "text") return { ...base, excerpt: cut(textIn(found.el)) };
	const text = textAt(doc, found.el.id);
	const range = text && resolveTextRange(doc, text, data as TextRangeData, anchor.quote);
	// Without its words a comment is about the shape or the line that held them.
	return { ...base, excerpt: range ? text.toString().slice(range.from, range.to) : cut(textIn(found.el)) };
}

const lines = ({ findings, moreFindings }: { findings: readonly Finding[]; moreFindings: boolean }): string[] => [
	...findings.map((entry) => `- ${entry.kind}: ${entry.message}`),
	...(moreFindings ? [`There are more problems than these ${findings.length}. Solve these and read with "check" again.`] : []),
];
const encoder = new TextEncoder();

/** Cuts at a line end, unless one line alone is larger than the limit. */
function part(content: string, cursor: string | undefined, maxBytes: number): { content: string; next?: string } {
	const from = cursor === undefined ? 0 : Number(cursor);
	if (!Number.isInteger(from) || from < 0) throw new DocumentError("invalid_request", `Bad cursor "${cursor}"`);
	let end = from;
	let bytes = 0;
	while (end < content.length) {
		const stop = content.indexOf("\n", end);
		const next = stop === -1 ? content.length : stop + 1;
		const size = encoder.encode(content.slice(end, next)).length;
		if (bytes + size > maxBytes) break;
		bytes += size;
		end = next;
	}
	if (end === from && end < content.length) {
		end = Math.min(content.length, from + Math.max(1, Math.floor(maxBytes / 4)));
		if (/[\ud800-\udbff]/.test(content[end - 1]!) && end - from > 1) end -= 1;
	}
	return { content: content.slice(from, end), ...(end < content.length ? { next: String(end) } : {}) };
}

function summarize(ops: readonly Op[]): string {
	const parts: string[] = [];
	const say = (count: number, verb: string, one: string, many = `${one}s`) => {
		if (count > 0) parts.push(`${verb} ${count === 1 ? (/^[aeiou]/.test(one) ? "an" : "a") : count} ${count === 1 ? one : many}`);
	};
	const count = (...names: string[]): number => ops.filter((op) => names.includes(op.op)).length;
	const made = (key: string): number => ops.reduce((sum, op) => sum + (op.op === "add" && Array.isArray(op[key]) ? op[key].length : 0), 0);
	say(made("nodes"), "added", "shape");
	say(made("edges"), "added", "line");
	say(count("update", "replace_text"), "edited", "element");
	say(
		ops.reduce((sum, op) => sum + (op.op === "delete" && Array.isArray(op.ids) ? op.ids.length : 0), 0),
		"deleted",
		"element",
	);
	say(count("move_into", "group", "ungroup"), "regrouped", "selection");
	if (count("layout", "hint", "delete_hint") > 0) parts.push("changed the layout");
	say(count("add_page"), "added", "page");
	say(count("delete_page"), "deleted", "page");
	say(count("rename_page"), "renamed", "page");
	if (count("theme") > 0) parts.push("changed the theme");
	return capital(parts.join(", "));
}

const MAX_ANCHORS = 50;

function apply(doc: Y.Doc, ops: AgentOp[]): ApplyResult & { applied: Applied } {
	const { applied: result, drawn } = runEdit(doc, ops as Op[]);
	const content = contentOf(doc);
	const many = pagesOf(content).size > 1;
	const wanted = new Map<string, DocAnchor | null>(result.elements.slice(0, MAX_ANCHORS).map((id) => [id, null]));
	for (const page of drawn.values()) for (const el of page.elements) if (wanted.has(el.id)) wanted.set(el.id, anchorOf({ page, el, many }));
	const anchors =
		wanted.size > 0 ? [...wanted.values()].map((anchor) => anchor!) : result.pages.slice(0, MAX_ANCHORS).map((id) => pageAnchor(doc, id));
	if (anchors.length === 0) {
		const first = [...pagesOf(content)].map(([id, page]) => ({ id, order: page.get("order") as string })).sort(byOrder)[0];
		if (first) anchors.push(pageAnchor(doc, first.id));
	}
	const out: string[] = [];
	const created = Object.entries(result.created);
	if (created.length > 0) out.push(`created: ${created.map(([name, id]) => `${name}=${id}`).join(" ")}`);
	const revs = [
		...result.pages.map((id) => `${id}=${pageRev(findPage(content, id))}`),
		...result.elements.map((id) => `${id}=${elementRev(findElement(content, id).el)}`),
	];
	if (revs.length > 0) out.push(`revs: ${revs.join(" ")}`);
	out.push(...(result.findings.length > 0 ? ["problems on these pages:", ...lines(result)] : ["check: no problems"]));
	return { summary: summarize(ops as Op[]), anchors, output: out.join("\n"), applied: result };
}

/** A page as a picture, by its id or that of something on it. Without an address the first one. */
export function diagramPicture(doc: Y.Doc, address?: string): NamedPicture {
	const { pages, theme } = readDiagram(doc);
	const page =
		address === undefined ? pages[0] : pages.find((entry) => entry.id === address || entry.elements.some((el) => el.id === address));
	if (!page) throw new DocumentError("address_not_found", `No page or element "${address}"`);
	const { w, h } = extentOf(page, theme, MARGIN);
	return {
		size: { w, h },
		images: [...new Set(page.elements.flatMap((el) => (el.type === "node" && el.asset !== null ? [el.asset] : [])))],
		node: (asset) => renderPage(page, theme, { asset, margin: MARGIN, background: "bg" }),
		label: page.name || "Page",
	};
}
const MARGIN = 16;

/** A diagram as import source: `{ "theme": "paper", "ops": [...] }`, each part optional. */
interface Source {
	theme?: string;
	ops?: Op[];
}

/** `apply` also answers what `runOps` did, for callers that go on with it. */
export const diagramModule: Omit<DocumentTypeModule, "apply"> & { readonly type: "diagram"; readonly apply: typeof apply } = {
	type: "diagram",
	schemaVersion: 1,
	reviewPlaces: diagramReview,
	roots: { diagram: "map" },
	initialize(doc, { source }) {
		const { theme, ops } = source ? (JSON.parse(source) as Source) : ({} as Source);
		initDiagram(doc, { theme });
		if (ops) runOps(doc, ops);
	},
	validate: validateDiagram,
	read(doc, { address, cursor, maxBytes, options }) {
		const content = contentOf(doc);
		const args: Parameters<typeof readForAgent>[1] = { outline: options?.outline === true };
		if (address !== undefined) {
			if (isPage(content, address)) args.page = address;
			else if (locate(doc, address)) args.element = address;
			else throw new DocumentError("address_not_found", `No page or element "${address}"`);
		}
		let text = readForAgent(doc, args);
		if (options?.check === true) {
			const { pages, theme } = readDiagram(doc);
			const result = checkPages(
				pages
					.filter((page) => !args.page || page.id === args.page)
					.map((page) => ({ page, hints: hintsOf(pagesOf(content).get(page.id)!) })),
				theme,
				{ limit: MAX_FINDINGS },
			);
			text += `\n\n${result.findings.length === 0 ? "check: no problems" : ["problems:", ...lines(result)].join("\n")}`;
		}
		return part(text, cursor, maxBytes);
	},
	apply,
	resolveAnchor,
	restore: (live, old) => copyInto(contentOf(live), contentOf(old)),
	exportFormats: ["svg"],
	async export(doc, format, assets) {
		if (format !== "svg") throw new DocumentError("invalid_request", `A diagram cannot be exported as "${format}" here`);
		const { pages, theme } = readDiagram(doc);
		const page = pages[0]!;
		const ids = [...new Set(page.elements.flatMap((el) => (el.type === "node" && el.asset !== null ? [el.asset] : [])))];
		const urls = new Map(
			await Promise.all(
				ids.map(async (id) => {
					const { bytes, mimeType } = await assets.get(id);
					let binary = "";
					for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
					return [id, `data:${mimeType};base64,${btoa(binary)}`] as const;
				}),
			),
		);
		return {
			bytes: encoder.encode(pageMarkup(page, theme, { asset: (id) => urls.get(id) ?? null })),
			mimeType: "image/svg+xml",
			extension: "svg",
		};
	},
	help: HELP,
};
