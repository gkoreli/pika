import type { SvgNode } from "@pika/docs-canvas";

/**
 * Colours of a figure in the dark editor. The figure itself is made for white paper and stays as it is; only the editor
 * draws it with light and dark exchanged and every hue kept, so white becomes the ground of the app and black nearly white.
 */
const known = new Map<string, string>();

const toLinear = (v: number): number => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const fromLinear = (v: number): number => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);

export function darkInk(color: string): string {
	if (!/^#[0-9a-f]{6}$/i.test(color)) return color;
	let found = known.get(color);
	if (found) return found;
	const [r, g, b] = [1, 3, 5].map((at) => toLinear(Number.parseInt(color.slice(at, at + 2), 16) / 255)) as [number, number, number];
	// OKLab (Björn Ottosson, public domain): equal steps of its lightness look equal.
	const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
	const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
	const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
	const light = 0.96 - 0.755 * (0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s);
	const u = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
	const v = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
	const [x, y, z] = [
		(light + 0.3963377774 * u + 0.2158037573 * v) ** 3,
		(light - 0.1055613458 * u - 0.0638541728 * v) ** 3,
		(light - 0.0894841775 * u - 1.291485548 * v) ** 3,
	];
	found = `#${[
		4.0767416621 * x - 3.3077115913 * y + 0.2309699292 * z,
		-1.2684380046 * x + 2.6097574011 * y - 0.3413193965 * z,
		-0.0041960863 * x - 0.7034186147 * y + 1.707614701 * z,
	]
		.map((value) =>
			Math.round(255 * fromLinear(Math.max(0, Math.min(1, value))))
				.toString(16)
				.padStart(2, "0"),
		)
		.join("")}`;
	known.set(color, found);
	return found;
}

export function darkened(node: SvgNode): SvgNode {
	const attrs = { ...node.attrs };
	for (const name of ["fill", "stroke"]) if (typeof attrs[name] === "string") attrs[name] = darkInk(attrs[name]);
	return { ...node, attrs, children: node.children.map((child) => (typeof child === "string" ? child : darkened(child))) };
}
