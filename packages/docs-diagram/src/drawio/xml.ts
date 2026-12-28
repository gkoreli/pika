/** As much XML as draw.io files and HTML labels need. Throws where the text is not well formed; `loose` accepts HTML. */
export interface XmlNode {
	name: string;
	attrs: Record<string, string>;
	children: (XmlNode | string)[];
}

const ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: "\u00a0",
	ndash: "–",
	mdash: "—",
	hellip: "…",
	rarr: "→",
	larr: "←",
	times: "×",
	middot: "·",
	bull: "•",
};

export function decodeEntities(text: string): string {
	return text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (whole, name: string) => {
		if (name[0] !== "#") return ENTITIES[name] ?? whole;
		const code = /^#x/i.test(name) ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
		return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
	});
}
export const escapeXml = (text: string): string =>
	text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/\n/g, "&#xa;");

const VOID = new Set(["br", "hr", "img", "input", "meta", "link", "wbr"]);
/** Deeper files are made to break a reader, not to be read. */
const DEEPEST = 200;

export function parseXml(source: string, loose = false): XmlNode {
	const top: XmlNode = { name: "", attrs: {}, children: [] };
	const open = [top];
	const token =
		/<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<![^>]*>|<\/([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[^\s=>/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*)\s*(\/?)>/g;
	const text = (raw: string): void => {
		if (!loose && raw.includes("<")) throw new Error("The file is not well-formed XML");
		if (raw !== "") open.at(-1)!.children.push(decodeEntities(raw));
	};
	let at = 0;
	for (const match of source.matchAll(token)) {
		text(source.slice(at, match.index));
		at = match.index + match[0].length;
		const [, cdata, end, start, attrs, closed] = match;
		if (cdata !== undefined) open.at(-1)!.children.push(cdata);
		else if (end !== undefined) {
			const name = loose ? end.toLowerCase() : end;
			const depth = open.findLastIndex((node, i) => i > 0 && node.name === name);
			if (!loose && depth !== open.length - 1) throw new Error(`The file is not well-formed XML: </${end}> closes nothing`);
			if (depth > 0) open.length = depth;
		} else if (start !== undefined) {
			const node: XmlNode = { name: loose ? start.toLowerCase() : start, attrs: {}, children: [] };
			for (const [, key, double, single, bare] of (attrs ?? "").matchAll(/([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g))
				node.attrs[key!] = decodeEntities(double ?? single ?? bare ?? "");
			open.at(-1)!.children.push(node);
			if (!closed && !(loose && VOID.has(node.name))) open.push(node);
			if (open.length > DEEPEST) throw new Error("The file is nested too deeply");
		}
	}
	text(source.slice(at));
	if (!loose && open.length > 1) throw new Error(`The file is not well-formed XML: <${open.at(-1)!.name}> is not closed`);
	return top;
}

export const elementsIn = (node: XmlNode, name?: string): XmlNode[] =>
	node.children.filter((child): child is XmlNode => typeof child !== "string" && (name === undefined || child.name === name));
export const textIn = (node: XmlNode): string => node.children.map((child) => (typeof child === "string" ? child : textIn(child))).join("");
