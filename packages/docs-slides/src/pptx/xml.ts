import { escapeXml } from "@pika/docs-canvas";

export type Attrs = Record<string, string | number | boolean | undefined>;

/** An element. Children are finished XML; text goes through `text`. */
export function x(tag: string, attrs: Attrs = {}, ...children: (string | false | null | undefined)[]): string {
	const list = Object.entries(attrs)
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => ` ${key}="${escapeXml(typeof value === "boolean" ? (value ? "1" : "0") : String(value))}"`)
		.join("");
	const inner = children.filter(Boolean).join("");
	return inner === "" ? `<${tag}${list}/>` : `<${tag}${list}>${inner}</${tag}>`;
}
export const text = escapeXml;
export const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

/** Slide units to EMU. */
export const emu = (units: number): number => Math.round(units * 9525);

export const NS = {
	"xmlns:a": "http://schemas.openxmlformats.org/drawingml/2006/main",
	"xmlns:r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
	"xmlns:p": "http://schemas.openxmlformats.org/presentationml/2006/main",
};
const OFFICE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

export class Rels {
	readonly #items: string[] = [];
	add(type: string, target: string, external = false): string {
		const id = `rId${this.#items.length + 1}`;
		const full = type.startsWith("http") ? type : `${OFFICE}/${type}`;
		this.#items.push(x("Relationship", { Id: id, Type: full, Target: target, TargetMode: external ? "External" : undefined }));
		return id;
	}
	xml(): string {
		return HEAD + x("Relationships", { xmlns: "http://schemas.openxmlformats.org/package/2006/relationships" }, ...this.#items);
	}
}
