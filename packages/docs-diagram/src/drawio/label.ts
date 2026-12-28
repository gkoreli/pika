import {
	type Color,
	findMaths,
	type ListKind,
	type ParaAttrs,
	PT,
	resolveColor,
	type RichText,
	type RunAttrs,
	type TextStyle,
	type Theme,
} from "@pika/docs-canvas";
import { escapeXml, parseXml, type XmlNode } from "./xml.ts";

/** "#rrggbb" of a CSS colour, or null for one that is not known here. */
export function readColor(value: string): Color | null {
	const text = value.trim().toLowerCase();
	// A pair for the light and the dark theme: a figure on paper is light.
	const pair = /^light-dark\(\s*((?:rgba?\([^)]*\)|[^,()]+))\s*,/.exec(text);
	if (pair) return readColor(pair[1]!);
	if (/^#[0-9a-f]{6}$/.test(text)) return text;
	if (/^#[0-9a-f]{8}$/.test(text)) return text.slice(0, 7);
	if (/^#[0-9a-f]{3}$/.test(text)) return `#${[...text.slice(1)].map((c) => c + c).join("")}`;
	const rgb = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/.exec(text);
	if (rgb)
		return `#${rgb
			.slice(1, 4)
			.map((c) => Math.min(255, Number(c)).toString(16).padStart(2, "0"))
			.join("")}`;
	return NAMED[text] ?? null;
}
const NAMED: Record<string, string> = {
	black: "#000000",
	white: "#ffffff",
	red: "#ff0000",
	green: "#008000",
	blue: "#0000ff",
	yellow: "#ffff00",
	orange: "#ffa500",
	gray: "#808080",
	grey: "#808080",
	purple: "#800080",
};

const isMono = (family: string): boolean => /courier|mono|consol|menlo/i.test(family);
const BLOCKS = new Set(["div", "p", "li", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6", "table", "tr", "blockquote", "hr"]);
const KNOWN = new Set([
	...BLOCKS,
	"b",
	"strong",
	"i",
	"em",
	"u",
	"s",
	"strike",
	"del",
	"span",
	"font",
	"br",
	"a",
	"td",
	"th",
	"tbody",
	"code",
	"",
]);
/** Sizes of `<font size="1">` to "7", in CSS pixels. */
const FONT_SIZES = [10, 13, 16, 18, 24, 32, 48];

/** An HTML label as rich text. `lost` is told what a label here cannot hold. */
export function readLabel(html: string, lost: (what: string) => void): RichText {
	const out: RichText = [{ runs: [], attrs: {} }];
	const breakLine = (attrs: ParaAttrs): void => void out.push({ runs: [], attrs });
	const add = (text: string, attrs: RunAttrs): void => {
		if (text === "") return;
		const para = out.at(-1)!;
		const last = para.runs.at(-1);
		if (last && JSON.stringify(last.attrs) === JSON.stringify(attrs)) last.text += text;
		else para.runs.push({ text, attrs });
	};
	const walk = (node: XmlNode, given: RunAttrs, para: ParaAttrs): void => {
		const { name } = node;
		if (!KNOWN.has(name)) lost(`<${name}> in labels`);
		const run: RunAttrs = { ...given };
		const block: ParaAttrs = { ...para };
		if (name === "b" || name === "strong" || name === "th" || /^h\d$/.test(name)) run.bold = true;
		if (name === "i" || name === "em") run.italic = true;
		if (name === "u") run.underline = true;
		if (name === "s" || name === "strike" || name === "del") run.strike = true;
		if (name === "code") run.font = "mono";
		if (name === "a" && /^(https?|mailto):/i.test(node.attrs.href ?? "")) run.link = node.attrs.href!;
		if (name === "font") {
			const color = node.attrs.color && readColor(node.attrs.color);
			if (color) run.color = color;
			const step = FONT_SIZES[Number(node.attrs.size) - 1];
			if (step) run.size = step / PT;
			if (node.attrs.face && isMono(node.attrs.face)) run.font = "mono";
		}
		for (const rule of (node.attrs.style ?? "").split(";")) {
			const at = rule.indexOf(":");
			const [key, value] = [rule.slice(0, at).trim().toLowerCase(), rule.slice(at + 1).trim()];
			if (key === "color") {
				const color = readColor(value);
				if (color) run.color = color;
			} else if (key === "font-size" && /^[\d.]+(px|pt)$/.test(value))
				run.size = Math.round((Number.parseFloat(value) / (value.endsWith("px") ? PT : 1)) * 100) / 100;
			else if (key === "font-weight") {
				if (/^(bold|[6-9]00)/.test(value)) run.bold = true;
				else if (run.bold) run.bold = false;
			} else if (key === "font-style" && value === "italic") run.italic = true;
			else if (key === "font-family" && isMono(value)) run.font = "mono";
			else if (key === "text-decoration") {
				if (value.includes("underline")) run.underline = true;
				if (value.includes("line-through")) run.strike = true;
			} else if (key === "text-align" && /^(left|center|right)$/.test(value)) block.align = value as "left";
		}
		if (name === "ul" || name === "ol") {
			const list: ListKind = name === "ul" ? "bullet" : "number";
			if (para.list) block.indent = (para.indent ?? 0) + 1;
			block.list = list;
		}
		if (name === "br") return breakLine(para);
		const isBlock = BLOCKS.has(name);
		if (isBlock && name !== "ul" && name !== "ol") {
			if (out.at(-1)!.runs.length > 0) breakLine(block);
			else out.at(-1)!.attrs = block;
		}
		if (name === "td" || name === "th") {
			if (out.at(-1)!.runs.length > 0) add("  ", given);
		}
		if (name === "hr") lost("rules in labels");
		for (const child of node.children) {
			if (typeof child !== "string") walk(child, run, block);
			else {
				if (isBlock && out.at(-1)!.runs.length === 0 && child.trim() !== "") out.at(-1)!.attrs = block;
				const start = out.at(-1)!.runs.length === 0;
				const words = child.replace(/[ \t\r\n]+/g, " ").replace(/\\\((.+?)\\\)/g, "$$$1$$");
				add((start ? words.replace(/^ /, "") : words).replaceAll("\u00a0", " "), run);
			}
		}
		// What follows a block starts on a line of its own.
		if (isBlock && name !== "ul" && name !== "ol" && out.at(-1)!.runs.length > 0) breakLine(para);
	};
	walk(parseXml(html, true), {}, {});
	// A block at the end left an empty line behind, and so does the filler that browsers write into empty blocks.
	while (out.length > 1 && out.at(-1)!.runs.length === 0) out.pop();
	while (out.length > 1 && out[0]!.runs.length === 0) out.shift();
	return out;
}

/** draw.io writes maths between "\\(" and "\\)". */
export function withDrawioMaths(text: string): string {
	let out = "";
	let at = 0;
	for (const { from, to, source } of findMaths(text)) {
		out += `${text.slice(at, from)}\\(${source}\\)`;
		at = to;
	}
	return out + text.slice(at);
}

/** Rich text as the HTML of a label. Only what differs from the style of the element is written. */
export function writeLabel(rich: RichText, base: TextStyle, theme: Theme): string {
	const parts: string[] = [];
	let list: ListKind | null = null;
	for (const { runs, attrs } of rich) {
		const words = runs
			.map(({ text, attrs: run }) => {
				let html = escapeXml(withDrawioMaths(text)).replace(/ {2}/g, " &nbsp;");
				if (run.bold === true && !base.bold) html = `<b>${html}</b>`;
				if (run.bold === false && base.bold) html = `<span style="font-weight:normal">${html}</span>`;
				if (run.italic === true && !base.italic) html = `<i>${html}</i>`;
				if (run.underline) html = `<u>${html}</u>`;
				if (run.strike) html = `<s>${html}</s>`;
				const css = [
					...(run.color !== undefined ? [`color:${resolveColor(run.color, theme)}`] : []),
					...(run.size !== undefined ? [`font-size:${Math.round(run.size * PT * 100) / 100}px`] : []),
					...(run.font === "mono" && base.font !== "mono" ? ["font-family:Courier New"] : []),
				];
				if (css.length > 0) html = `<span style="${css.join(";")}">${html}</span>`;
				return run.link ? `<a href="${escapeXml(run.link)}">${html}</a>` : html;
			})
			.join("");
		const kind = attrs.list ?? base.list;
		if (kind !== list) {
			if (list) parts.push(list === "bullet" ? "</ul>" : "</ol>");
			if (kind) parts.push(kind === "bullet" ? "<ul>" : "<ol>");
			list = kind;
		}
		const align = attrs.align && attrs.align !== base.align ? ` style="text-align:${attrs.align}"` : "";
		const tag = kind ? "li" : "div";
		parts.push(rich.length === 1 && !kind && !align ? words : `<${tag}${align}>${words || "<br>"}</${tag}>`);
	}
	if (list) parts.push(list === "bullet" ? "</ul>" : "</ol>");
	return parts.join("");
}
