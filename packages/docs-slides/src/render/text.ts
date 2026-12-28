import { layoutText, type RichText, type TextLayout, type TextStyle, type Theme } from "@pika/docs-canvas";
import type { TextElement } from "../model/types.ts";
import { textInsets } from "./shape.ts";

/** Part of a text box or shape that text may use, in the element's own coordinates. */
export function textBox(el: Pick<TextElement, "type" | "shape" | "w" | "h" | "radius">): { x: number; y: number; w: number; h: number } {
	const [l, t, r, b] = textInsets(el.type === "text" ? "rect" : el.shape, el.w, el.h, el.radius);
	return { x: l, y: t, w: el.w - l - r, h: el.h - t - b };
}

const cache = new WeakMap<object, { theme: Theme; layout: TextLayout }>();

export function layoutElementText(el: TextElement, theme: Theme): TextLayout {
	const hit = cache.get(el);
	if (hit?.theme === theme) return hit.layout;
	const layout = layoutText(el.text, textBox(el), el.style, theme);
	cache.set(el, { theme, layout });
	return layout;
}

/** One line of plain text, as charts use it. */
export function label(text: string, style: TextStyle, theme: Theme): { layout: TextLayout; w: number; h: number } {
	const rich: RichText = [{ runs: text === "" ? [] : [{ text, attrs: {} }], attrs: {} }];
	const layout = layoutText(rich, { w: 100_000, h: 100_000 }, { ...style, align: "left", vAlign: "top", inset: 0, list: null }, theme);
	return { layout, w: layout.width, h: layout.height };
}
