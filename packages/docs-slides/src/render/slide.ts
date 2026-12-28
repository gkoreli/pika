import { isEmptyRich, n, resolveColor, svg, type SvgNode, type Theme, toMarkup, textNodes } from "@pika/docs-canvas";
import type { Deck, ImageElement, LineElement, Slide, SlideElement, TextElement } from "../model/types.ts";
import { chartNodes } from "./chart.ts";
import { arrowHead, dashArray, linePoints, shapePath, shorten } from "./shape.ts";
import { tableNodes } from "./table.ts";
import { layoutElementText, textBox } from "./text.ts";

export interface RenderOptions {
	/** Address of an image, or null when it is not there. */
	asset(id: string): string | null;
	/** Editor only: show the prompts of empty placeholders. */
	prompts?: boolean;
	/** Editor only: the element whose text is being edited. It shows no prompt. */
	editing?: string | null;
	/** Makes clip path ids unique when several slides share a page. */
	scope?: string;
}

const paint = (color: string | null, theme: Theme): string => (color === null ? "none" : resolveColor(color, theme));

function textElement(el: TextElement, theme: Theme, prompt: string | null): SvgNode[] {
	const out: SvgNode[] = [];
	if (el.type === "shape" || el.fill !== null || el.stroke !== null) {
		out.push(
			svg("path", {
				d: shapePath(el.type === "text" ? "rect" : el.shape, el.w, el.h, el.radius),
				fill: paint(el.fill, theme),
				stroke: el.stroke === null ? undefined : paint(el.stroke, theme),
				"stroke-width": el.stroke === null ? undefined : el.strokeWidth,
				"stroke-dasharray": el.stroke === null ? undefined : dashArray(el.dash, el.strokeWidth),
				"stroke-linejoin": "round",
			}),
		);
	}
	const box = textBox(el);
	if (prompt !== null) {
		const ghost = { ...el, text: [{ runs: [{ text: prompt, attrs: {} }], attrs: {} }] };
		out.push(svg("g", { opacity: 0.4, "data-prompt": "" }, ...textNodes(layoutElementText(ghost, theme), box.x, box.y)));
	} else out.push(...textNodes(layoutElementText(el, theme), box.x, box.y));
	return out;
}

function lineElement(el: LineElement, theme: Theme): SvgNode[] {
	const stroke = paint(el.stroke, theme);
	let points = linePoints(el);
	const heads: SvgNode[] = [];
	const back = el.strokeWidth * 2 + 3;
	if (el.endArrow) {
		heads.push(svg("path", { d: arrowHead(points.at(-2)!, points.at(-1)!, el.strokeWidth), fill: stroke }));
		points = shorten(points, back);
	}
	if (el.startArrow) {
		heads.push(svg("path", { d: arrowHead(points[1]!, points[0]!, el.strokeWidth), fill: stroke }));
		points = shorten([...points].reverse(), back).reverse();
	}
	const d = `M${points.map(([x, y]) => `${n(x)} ${n(y)}`).join("L")}`;
	return [
		svg("path", {
			d,
			stroke,
			"stroke-width": el.strokeWidth,
			"stroke-dasharray": dashArray(el.dash, el.strokeWidth),
			"stroke-linejoin": "round",
			fill: "none",
		}),
		...heads,
	];
}

function imageElement(el: ImageElement, theme: Theme, options: RenderOptions, scope: string): SvgNode[] {
	const href = el.asset === null ? null : options.asset(el.asset);
	const frame = shapePath(el.radius > 0 ? "roundRect" : "rect", el.w, el.h, el.radius);
	if (href === null) {
		if (el.asset === null && !options.prompts) return [];
		return [
			svg("path", { d: frame, fill: paint("surface", theme) }),
			svg("path", { d: frame, fill: "none", stroke: paint("line", theme), "stroke-width": 2, "stroke-dasharray": "8 6" }),
			svg(
				"text",
				{
					x: n(el.w / 2),
					y: n(el.h / 2 + 6),
					"text-anchor": "middle",
					"font-family": "Arial, sans-serif",
					"font-size": 18,
					fill: paint("muted", theme),
				},
				el.asset === null ? "Add an image" : "Image not available",
			),
		];
	}
	const clip = `${scope}-${el.id}`;
	return [
		svg("clipPath", { id: clip }, svg("path", { d: frame })),
		svg("image", {
			href,
			width: n(el.w),
			height: n(el.h),
			preserveAspectRatio: el.fit === "cover" ? "xMidYMid slice" : "xMidYMid meet",
			"clip-path": `url(#${clip})`,
		}),
	];
}

export function renderElement(el: SlideElement, deck: Deck, slide: Slide, options: RenderOptions): SvgNode {
	const { theme } = deck;
	let inner: SvgNode[];
	switch (el.type) {
		case "text":
		case "shape": {
			const ph = el.ph === null ? undefined : deck.layouts[slide.layout]?.placeholders.find((entry) => entry.id === el.ph);
			const prompt = options.prompts && ph && options.editing !== el.id && isEmptyRich(el.text) ? ph.prompt : null;
			inner = textElement(el, theme, prompt);
			break;
		}
		case "line":
			inner = lineElement(el, theme);
			break;
		case "image":
			inner = imageElement(el, theme, options, `${options.scope ?? "s"}-${slide.id}`);
			break;
		case "table":
			inner = tableNodes(el, theme);
			break;
		case "chart":
			inner = chartNodes(el, theme);
			break;
		case "group":
			inner = [];
	}
	const turn = el.rot === 0 ? "" : ` rotate(${n(el.rot)} ${n(el.w / 2)} ${n(el.h / 2)})`;
	const node = svg(
		"g",
		{
			"data-el": el.id,
			transform: el.type === "line" ? undefined : `translate(${n(el.x)} ${n(el.y)})${turn}`,
			opacity: el.opacity === 1 ? undefined : el.opacity,
			role: el.alt ? "img" : undefined,
			"aria-label": el.alt || undefined,
		},
		...inner,
	);
	node.key = el.id;
	return node;
}

export function slideBackground(deck: Deck, slide: Slide): string {
	return resolveColor(slide.bg ?? "bg", deck.theme);
}

/** The whole slide as an `<svg>` whose viewBox is the slide. */
export function renderSlide(deck: Deck, slide: Slide, options: RenderOptions): SvgNode {
	const { w, h } = deck.size;
	return svg(
		"svg",
		{
			xmlns: "http://www.w3.org/2000/svg",
			viewBox: `0 0 ${w} ${h}`,
			// The layout engine places glyphs by their plain widths, so nothing may move them afterwards.
			style: "font-kerning:none;font-variant-ligatures:none",
		},
		svg("rect", { width: w, height: h, fill: slideBackground(deck, slide) }),
		...slide.elements.filter((el) => el.type !== "group").map((el) => renderElement(el, deck, slide, options)),
	);
}

export function slideMarkup(deck: Deck, slide: Slide, options: RenderOptions & { width?: number }): string {
	const node = renderSlide(deck, slide, options);
	if (options.width) Object.assign(node.attrs, { width: options.width, height: Math.round((options.width * deck.size.h) / deck.size.w) });
	return toMarkup(node);
}
