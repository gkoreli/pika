import { canvasReview, type NamedPicture, plainText, readRich } from "@pika/docs-canvas";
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
import { HELP } from "./agent/help.ts";
import { elementRev, Groups, readForAgent, slideRev } from "./agent/read.ts";
import { contentOf, elsOf, findElement, findSlide, readDeck, slidesOf, validateDeck, type YMap } from "./model/doc.ts";
import { type InitOptions, initDeck } from "./model/edit.ts";
import { restoreDeck } from "./model/restore.ts";
import type { Deck, Slide, SlideElement } from "./model/types.ts";
import { exportPptx } from "./pptx/index.ts";
import { checkSlides, type Finding, MAX_FINDINGS } from "./render/check.ts";
import { renderSlide } from "./render/slide.ts";

// Anchors ------------------------------------------------------------------

const KIND_NAMES: Record<SlideElement["type"], string> = {
	text: "Text",
	shape: "Shape",
	line: "Line",
	image: "Image",
	table: "Table",
	chart: "Chart",
	group: "Group",
};
const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);
const nameOf = (el: SlideElement): string => (el.ph ? capital(el.ph) : KIND_NAMES[el.type]);
const cut = (text: string, length = 120): string => (text.length > length ? `${text.slice(0, length - 1)}…` : text);

function elementText(el: SlideElement): string {
	if (el.type === "text" || el.type === "shape") return plainText(el.text);
	if (el.type === "table")
		return el.rows.map((row) => el.cols.map((col) => plainText(el.cells[`${row.id}:${col.id}`] ?? [])).join(" | ")).join("\n");
	if (el.type === "chart") return el.series.map((series) => series.name).join(", ");
	return el.alt;
}
const slideTitle = (slide: Slide): string => {
	const title = slide.elements.find((el) => el.ph === "title") ?? slide.elements.find((el) => el.type === "text");
	return title ? cut(elementText(title).replace(/\n/g, " "), 60) : "";
};

export interface SlideAnchorData extends JsonObject {
	slide: string;
}
/** `cell` is "row:col" in a table. */
export type TextAnchorData = TextRangeData & { slide: string; el: string; cell?: string };

export function slideAnchor(doc: Y.Doc, slideId: string, { slides }: Deck = readDeck(doc)): DocAnchor {
	const index = slides.findIndex((slide) => slide.id === slideId);
	if (index === -1) throw new Error(`No slide "${slideId}"`);
	return { kind: "slide", data: { slide: slideId }, quote: slideTitle(slides[index]!), label: `Slide ${index + 1}` };
}

function locate(doc: Y.Doc, elementId: string): { index: number; slide: Slide; order: number; el: SlideElement } | null {
	const { slides } = readDeck(doc);
	for (const [index, slide] of slides.entries()) {
		const order = slide.elements.findIndex((el) => el.id === elementId);
		if (order !== -1) return { index, slide, order, el: slide.elements[order]! };
	}
	return null;
}

export function elementAnchor(doc: Y.Doc, elementId: string): DocAnchor {
	const found = locate(doc, elementId);
	if (!found) throw new Error(`No element "${elementId}"`);
	return anchorOf(found);
}
const anchorOf = ({ index, slide, el }: { index: number; slide: Slide; el: SlideElement }): DocAnchor => ({
	kind: "element",
	data: { slide: slide.id, el: el.id },
	quote: cut(elementText(el)),
	label: `Slide ${index + 1} · ${nameOf(el)}`,
});

export function textAnchor(doc: Y.Doc, elementId: string, from: number, to: number, cell?: string): DocAnchor {
	const base = elementAnchor(doc, elementId);
	const text = textAt(doc, elementId, cell);
	if (!text) throw new Error(`"${elementId}" has no text${cell ? ` in cell ${cell}` : ""}`);
	return {
		...base,
		kind: "text",
		data: { ...(base.data as JsonObject), ...(cell ? { cell } : {}), ...encodeTextRange(text, from, to) },
		quote: text.toString().slice(from, to),
	};
}

export function textAt(doc: Y.Doc, elementId: string, cell?: string): Y.Text | null {
	let el: YMap;
	try {
		el = findElement(contentOf(doc), elementId).el;
	} catch {
		return null;
	}
	if (cell !== undefined) {
		// A row and a column added at once can leave the text of a cell that no longer shows.
		const [row, col] = cell.split(":");
		if (el.get("type") !== "table" || !el.get("rows").has(row) || !el.get("cols").has(col)) return null;
	}
	const text = cell === undefined ? el.get("text") : (el.get("cells") as YMap).get(cell);
	return text instanceof Y.Text ? text : null;
}

function resolveAnchor(doc: Y.Doc, anchor: DocAnchor): AnchorResolution {
	const data = anchor.data as Partial<TextAnchorData>;
	if (anchor.kind === "slide") {
		const { slides } = readDeck(doc);
		const index = slides.findIndex((slide) => slide.id === data.slide);
		if (index === -1) return { state: "detached" };
		return {
			state: "attached",
			order: index * 1e6,
			address: slides[index]!.id,
			label: `Slide ${index + 1}`,
			excerpt: slideTitle(slides[index]!),
		};
	}
	const found = locate(doc, String(data.el));
	if (!found) return { state: "detached" };
	const base = {
		state: "attached" as const,
		order: found.index * 1e6 + (found.order + 1) * 100,
		address: found.el.id,
		label: `Slide ${found.index + 1} · ${nameOf(found.el)}`,
	};
	if (anchor.kind !== "text") return { ...base, excerpt: cut(elementText(found.el)) };
	const text = textAt(doc, found.el.id, data.cell);
	const range = text ? resolveTextRange(doc, text, data as TextRangeData, anchor.quote) : null;
	if (range) return { ...base, excerpt: text!.toString().slice(range.from, range.to) };
	// All of the marked words are gone, but what held them is not: the comment is about that now.
	if (data.cell !== undefined && !text) return { state: "detached" };
	return { ...base, excerpt: cut(text ? plainText(readRich(text)) : elementText(found.el)) };
}

// Agent interface ------------------------------------------------------------

function findingLines({ findings, moreFindings }: { findings: readonly Finding[]; moreFindings: boolean }): string[] {
	const lines = findings.map((entry) => `- ${entry.kind} ${entry.slide} ${entry.element}: ${entry.message}`);
	if (moreFindings) lines.push(`There are more problems than these ${findings.length}. Solve these and read with "check" again.`);
	return lines;
}

const encoder = new TextEncoder();

/** Cuts at a line end, so that no element description is torn in two unless it is larger than the limit by itself. */
function page(content: string, cursor: string | undefined, maxBytes: number): { content: string; next?: string } {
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

function summarize(deck: Deck, ops: Op[], slides: string[]): string {
	const touched = new Set(slides);
	const numbers = deck.slides.map((slide, i) => (touched.has(slide.id) ? i + 1 : 0)).filter((value) => value > 0);
	const where =
		numbers.length === 0
			? ""
			: ` on slide${numbers.length > 1 ? "s" : ""} ${numbers.length > 6 ? `${numbers.slice(0, 6).join(", ")}…` : numbers.join(", ")}`;
	const count = (names: string[]): number => ops.filter((op) => names.includes(op.op)).length;
	const parts: string[] = [];
	const say = (amount: number, verb: string, noun: string) => {
		if (amount > 0) parts.push(`${verb} ${amount === 1 ? `${/^[aeiou]/.test(noun) ? "an" : "a"} ${noun}` : `${amount} ${noun}s`}`);
	};
	say(count(["add_slide", "duplicate_slide"]), "added", "slide");
	say(count(["delete_slide"]), "deleted", "slide");
	say(count(["move_slide"]), "moved", "slide");
	say(count(["update_slide"]), "changed", "slide layout or note");
	say(count(["add", "duplicate"]), "added", "element");
	say(count(["delete"]), "deleted", "selection");
	say(count(["update", "replace_text", "add_row", "add_col", "delete_row", "delete_col"]), "edited", "element");
	say(count(["arrange", "stack", "group", "ungroup"]), "arranged", "selection");
	if (count(["theme"]) > 0) parts.push("changed the theme");
	return `${capital(parts.join(", "))}${where}`;
}

const MAX_ANCHORS = 50;

function apply(doc: Y.Doc, ops: AgentOp[]): ApplyResult & { applied: Applied } {
	const { applied: result, deck } = runEdit(doc, ops as Op[]);
	const content = contentOf(doc);
	const whole = new Set(
		ops.filter((op) => op.op === "add_slide" || op.op === "duplicate_slide").length > 0
			? Object.values(result.created).filter((id) => id.startsWith("s_"))
			: [],
	);
	const inWhole = new Set([...whole].flatMap((id) => [...elsOf(findSlide(content, id)).keys()]));
	const elements = result.elements.filter((id) => !inWhole.has(id));
	const touched = new Set(result.slides);
	const places = new Map(
		deck.slides.flatMap((slide, index) =>
			touched.has(slide.id) ? slide.elements.map((el) => [el.id, { index, slide, el }] as const) : [],
		),
	);
	const covered = new Set(elements.map((id) => places.get(id)!.slide.id));
	const anchors = [
		...result.slides.filter((id) => whole.has(id) || !covered.has(id)).map((id) => () => slideAnchor(doc, id, deck)),
		...elements.map((id) => () => anchorOf(places.get(id)!)),
	]
		.slice(0, MAX_ANCHORS)
		.map((make) => make());
	// A theme or a deleted slide has no place of its own.
	const first = deck.slides[0];
	if (anchors.length === 0 && first && ops.some((op) => op.op === "theme")) anchors.push(slideAnchor(doc, first.id, deck));
	const lines: string[] = [];
	const created = Object.entries(result.created);
	if (created.length > 0) lines.push(`created: ${created.map(([name, id]) => `${name}=${id}`).join(" ")}`);
	const groups = new Groups();
	const revs = [
		...result.slides.map((id) => `${id}=${slideRev(findSlide(content, id))}`),
		...result.elements.map((id) => `${id}=${elementRev(findElement(content, id).el, groups)}`),
	];
	if (revs.length > 0) lines.push(`revs: ${revs.join(" ")}`);
	if (result.findings.length > 0) lines.push("problems on these slides, please fix:", ...findingLines(result));
	else lines.push("check: no problems");
	return { summary: summarize(deck, ops as Op[], result.slides), anchors, output: lines.join("\n"), applied: result };
}

/** A slide as a picture, by its id or that of something on it. Without an address the first one. */
export function slidePicture(doc: Y.Doc, address?: string): NamedPicture {
	const deck = readDeck(doc);
	const index =
		address === undefined ? 0 : deck.slides.findIndex((slide) => slide.id === address || slide.elements.some((el) => el.id === address));
	const slide = deck.slides[index];
	if (!slide)
		throw new DocumentError("address_not_found", address === undefined ? "The deck has no slides" : `No slide or element "${address}"`);
	const title = slideTitle(slide);
	return {
		size: deck.size,
		images: [...new Set(slide.elements.flatMap((el) => (el.type === "image" && el.asset !== null ? [el.asset] : [])))],
		node: (asset) => renderSlide(deck, slide, { asset }),
		label: `Slide ${index + 1}${title ? ` · ${title}` : ""}`,
	};
}

/** A deck as import source: `{ "aspect": "4:3", "theme": "ink", "ops": [...] }`, each part optional. */
interface Source extends Pick<InitOptions, "aspect" | "theme"> {
	ops?: Op[];
}

/** `apply` also answers what `runOps` did, for callers that go on with it. */
export const slidesModule: Omit<DocumentTypeModule, "apply"> & { readonly type: "slides"; readonly apply: typeof apply } = {
	type: "slides",
	schemaVersion: 1,
	reviewPlaces: canvasReview("slides"),
	roots: { content: "map" },
	initialize(doc, { title, source }) {
		const { aspect, theme, ops } = source ? (JSON.parse(source) as Source) : ({} as Source);
		initDeck(doc, { title, aspect, theme });
		if (!ops) return;
		for (const [id] of slidesOf(contentOf(doc))) slidesOf(contentOf(doc)).delete(id);
		runOps(doc, ops);
	},
	validate: (doc) => validateDeck(doc).map((problem) => `${problem.target}: ${problem.message}`),
	read(doc, { address, cursor, maxBytes, options }) {
		const args: Parameters<typeof readForAgent>[1] = { outline: options?.outline === true };
		if (address !== undefined) {
			const slides = slidesOf(contentOf(doc));
			if (slides.has(address)) args.slides = [address];
			else if (locate(doc, address)) args.element = address;
			else throw new DocumentError("address_not_found", `No slide or element "${address}"`);
		}
		let content = readForAgent(doc, args);
		if (options?.check === true) {
			const result = checkSlides(readDeck(doc), args.slides, { limit: MAX_FINDINGS });
			content += `\n\n${result.findings.length === 0 ? "check: no problems" : ["problems:", ...findingLines(result)].join("\n")}`;
		}
		return page(content, cursor, maxBytes);
	},
	apply,
	resolveAnchor,
	restore: restoreDeck,
	exportFormats: ["pptx"],
	async export(doc, format, assets) {
		if (format !== "pptx") throw new DocumentError("invalid_request", `Slides cannot be exported as "${format}" here`);
		const bytes = await exportPptx(readDeck(doc), (id) => assets.get(id));
		return { bytes, mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation", extension: "pptx" };
	},
	help: HELP,
};
