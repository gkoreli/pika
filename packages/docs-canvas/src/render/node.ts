/** An SVG tree as data. The browser turns it into React elements, everything else into a string. */
export interface SvgNode {
	tag: string;
	attrs: Record<string, string | number | undefined>;
	children: (SvgNode | string)[];
	key?: string;
}

export function svg(tag: string, attrs: SvgNode["attrs"], ...children: (SvgNode | string | null | false)[]): SvgNode {
	return { tag, attrs, children: children.filter((child): child is SvgNode | string => child !== null && child !== false) };
}

/** Two decimals: enough for any zoom, and short. */
export const n = (value: number): number => Math.round(value * 100) / 100;

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
// XML 1.0 has no way to write these at all.
const FORBIDDEN =
	/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
export const escapeXml = (text: string): string => text.replace(FORBIDDEN, "").replace(/[&<>"]/g, (char) => ESCAPES[char]!);

export function toMarkup(node: SvgNode | string): string {
	if (typeof node === "string") return escapeXml(node);
	const attrs = Object.entries(node.attrs)
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => ` ${key}="${escapeXml(String(value))}"`)
		.join("");
	return node.children.length === 0
		? `<${node.tag}${attrs}/>`
		: `<${node.tag}${attrs}>${node.children.map(toMarkup).join("")}</${node.tag}>`;
}
