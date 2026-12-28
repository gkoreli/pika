import { hash, rawFields, richToMarkup, type YMap } from "@pika/docs-canvas";
import type * as Y from "yjs";
import type { Hint } from "../layout/arrange.ts";
import { contentOf, elsOf, findElement, findPage, pagesOf, readDiagram } from "../model/doc.ts";
import type { Diagram, DiagramElement, EdgeEnd, Page } from "../model/types.ts";

/** Fields by what a change to them means. A replacing edit conflicts only with a change of the same part. */
const PLACE = new Set(["pos", "size", "rot", "p1", "p2", "parent", "pinned", "bends"]);
const CONTENT = new Set(["text", "from", "to", "asset", "icon", "shape", "container"]);
export const PARTS = ["place", "content", "look"] as const;
export type Part = (typeof PARTS)[number];
export const partOf = (field: string): Part => (PLACE.has(field) ? "place" : CONTENT.has(field) ? "content" : "look");

/** "place.content.look" */
export function elementRev(el: YMap): string {
	const fields = Object.entries(rawFields(el)).filter(([key]) => key !== "order");
	return PARTS.map((part) => hash(Object.fromEntries(fields.filter(([key]) => partOf(key) === part)))).join(".");
}
export const pageRev = (page: YMap): string =>
	hash([page.get("name"), Object.fromEntries([...elsOf(page)].map(([id, el]) => [id, rawFields(el)]))]);

export const hintsOf = (page: YMap): (Hint & { id: string })[] =>
	[...((page.get("hints") as Y.Map<Hint> | undefined) ?? [])].map(([id, hint]) => ({ ...hint, id }));

const num = (value: number): string => String(Math.round(value));
const LOOK = [
	"fill",
	"stroke",
	"strokeWidth",
	"dash",
	"font",
	"fontSize",
	"color",
	"bold",
	"italic",
	"align",
	"vAlign",
	"rot",
	"opacity",
	"route",
	"startHead",
	"endHead",
	"labelAt",
	"labelOff",
	"icon",
	"asset",
	"alt",
] as const;

const endText = (end: EdgeEnd | null, p: { x: number; y: number }): string =>
	end ? `${end.el}${end.port ? `@${end.port.map((v) => Math.round(v * 100) / 100).join(",")}` : ""}` : `(${num(p.x)},${num(p.y)})`;

function describe(el: DiagramElement, raw: YMap): string {
	const words = [el.id];
	if (el.type === "edge") words.push(`${endText(el.from, el.p1)} -> ${endText(el.to, el.p2)}`);
	else if (el.type === "group") words.push("group");
	else words.push(el.container ? "container" : el.shape, `x=${num(el.x)} y=${num(el.y)} w=${num(el.w)} h=${num(el.h)}`);
	if (el.parent) words.push(`in=${el.parent}`);
	if (el.type === "node" && el.pinned) words.push("pinned");
	if (el.type === "edge" && el.bends.length > 0) words.push(`bends=${el.bends.length}`);
	for (const key of LOOK) {
		const value = raw.get(key);
		if (value !== undefined)
			words.push(`${key === "fontSize" ? "size" : key}=${typeof value === "string" && /\s/.test(value) ? JSON.stringify(value) : value}`);
	}
	words.push(`rev=${elementRev(raw)}`);
	const text = el.type === "group" ? "" : richToMarkup(el.text, { maths: true });
	return [words.join(" "), ...(text === "" ? [] : text.split("\n").map((line) => `  | ${line}`))].join("\n");
}

const titleOf = (page: Page, i: number): string => `page ${page.id} ${i + 1}. ${JSON.stringify(page.name)}`;

export interface ReadArgs {
	page?: string;
	element?: string;
	/** Pages only. */
	outline?: boolean;
}

/** Several readings of a document that does not change in between can share one `diagram`. The course of the lines is not needed. */
export function readForAgent(doc: Y.Doc, args: ReadArgs = {}, { theme, pages }: Diagram = readDiagram(doc, false)): string {
	const content = contentOf(doc);
	if (args.element) {
		const { el } = findElement(content, args.element);
		for (const page of pages) {
			const found = page.elements.find((entry) => entry.id === args.element);
			if (found) return describe(found, el);
		}
	}
	const out = [`diagram theme=${theme.id} pages=${pages.length}`];
	pages.forEach((page, i) => {
		if (args.page && page.id !== args.page) return;
		const map = findPage(content, page.id);
		if (args.outline) {
			out.push(`${titleOf(page, i)} ${page.elements.length} elements`);
			return;
		}
		out.push("", `${titleOf(page, i)} flow=${map.get("flow") ?? "down"} rev=${pageRev(map)}`);
		for (const hint of hintsOf(map)) out.push(`hint ${hint.id} ${hint.kind} ${hint.ids.join(" ")}`);
		for (const type of ["node", "group", "edge"])
			for (const el of page.elements) if (el.type === type) out.push(describe(el, elsOf(map).get(el.id)!));
	});
	return out.join("\n");
}

export const isPage = (content: YMap, id: string): boolean => pagesOf(content).has(id);
