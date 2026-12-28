import {
	bounds,
	type Box,
	type Dash,
	isEmptyRich,
	layoutText,
	n,
	resolveColor,
	type SvgNode,
	svg,
	type TextLayout,
	textNodes,
	type TextStyle,
	toMarkup,
	unionBounds,
} from "@pika/docs-canvas";
import { passes } from "../agent/tree.ts";
import type { DiagramTheme } from "../model/themes.ts";
import type { DiagramElement, EdgeElement, NodeElement, Page } from "../model/types.ts";
import { along } from "../route/connect.ts";
import { courseOf, edgeNodes, headSize } from "./edge.ts";
import { ICONS } from "./icons.ts";
import { NAME, outline } from "./shape.ts";

export interface RenderOptions {
	/** Address of an image, or null when it is not there. */
	asset(id: string): string | null;
	/** Makes ids unique when several pages share a document. */
	scope?: string;
	/** Fill behind the figure. None by default, so that a figure fits on any page. */
	background?: string | null;
}

export const dashes = (dash: Dash, width: number): string | undefined => {
	const w = Math.max(1, width);
	return dash === "dash" ? `${n(w * 5)} ${n(w * 4)}` : dash === "dot" ? `${n(w)} ${n(w * 2.5)}` : undefined;
};

/** Widest line of a label. Longer ones wrap. */
export const LABEL_WIDTH = 160;

/** Height that an icon has for itself. Its name, if it has one, stands below it. */
export const iconRoom = (el: NodeElement): number => (isEmptyRich(el.text) && !el.raw ? el.h : Math.max(8, el.h - NAME));

/** Where the text of a node may go, in the node's own coordinates. */
export function textBox(el: NodeElement): Box {
	if (el.shape === "icon") return { x: 0, y: iconRoom(el), w: Math.max(1, el.w), h: NAME };
	const [l, t, r, b] = outline(el.shape, el.w, el.h).insets;
	return { x: l, y: t, w: Math.max(1, el.w - l - r), h: Math.max(1, el.h - t - b) };
}

const cache = new WeakMap<object, { theme: DiagramTheme; layout: TextLayout }>();

export function layoutNode(el: NodeElement, theme: DiagramTheme): TextLayout {
	const hit = cache.get(el);
	if (hit?.theme === theme) return hit.layout;
	const layout = layoutText(el.text, textBox(el), el.style, theme, { maths: !el.raw });
	cache.set(el, { theme, layout });
	return layout;
}

/** What the words of a node cover, on the page. Null without text. Of a turned node it is the box around them. */
export function wordsOf(el: NodeElement, theme: DiagramTheme): Box | null {
	if (isEmptyRich(el.text)) return null;
	const [box, text] = [textBox(el), layoutNode(el, theme)];
	const left = Math.min(...text.lines.map((line) => line.x));
	const right = Math.max(...text.lines.map((line) => line.x + line.width));
	return { x: el.x + box.x + left, y: el.y + box.y + text.top, w: right - left, h: text.height };
}

interface LabelText {
	layout: TextLayout;
	w: number;
	h: number;
}
/** By the text, which copies of a line share. Labels are laid out for the page, the check, the pointer and the picture. */
const labels = new WeakMap<object, { theme: DiagramTheme; style: TextStyle; raw: boolean; sizes: Map<number, LabelText> }>();

/** The text of a label with lines of at most this width, and the size of its box. */
export function labelText(el: EdgeElement, theme: DiagramTheme, most = LABEL_WIDTH): LabelText {
	const raw = el.raw === true;
	let hit = labels.get(el.text);
	if (hit?.theme !== theme || hit.style !== el.style || hit.raw !== raw || hit.sizes.size > 16) {
		hit = { theme, style: el.style, raw, sizes: new Map() };
		labels.set(el.text, hit);
	}
	let made = hit.sizes.get(most);
	if (!made) {
		const maths = { maths: !raw };
		const free = layoutText(el.text, { w: most, h: 0 }, { ...el.style, align: "left", vAlign: "top" }, theme, maths);
		const w = Math.min(most, free.width + 2 * el.style.inset + 0.5);
		const h = free.height + 2 * el.style.inset;
		made = { layout: layoutText(el.text, { w, h }, { ...el.style, vAlign: "top" }, theme, maths), w, h };
		hit.sizes.set(most, made);
	}
	return made;
}

/** The label of a line and the box it covers, or null when it has none. With `empty` also the place where one would be. */
export function layoutLabel(el: EdgeElement, theme: DiagramTheme, empty = false): { layout: TextLayout; box: Box; gap: Box | null } | null {
	if ((isEmptyRich(el.text) && !empty) || el.points.length < 2) return null;
	const place = el.label ?? { at: el.labelAt, off: el.labelOff, w: LABEL_WIDTH };
	const { layout, w, h } = labelText(el, theme, place.w);
	const course = courseOf(el);
	const spot = along(course, place.at, place.off);
	const box = { x: spot.x - w / 2, y: spot.y - h / 2, w, h };
	const crosses = el.label ? passes(course, box) : Math.abs(place.off) < h / 2;
	return { layout, box, gap: crosses ? box : null };
}

function nodeNodes(el: NodeElement, theme: DiagramTheme, options: RenderOptions): SvgNode[] {
	const { path, detail } = outline(el.shape, el.w, el.h);
	const color = (value: string | null): string => (value === null ? "none" : resolveColor(value, theme));
	const line =
		el.stroke === null || el.strokeWidth === 0
			? {}
			: {
					stroke: color(el.stroke),
					"stroke-width": el.strokeWidth,
					"stroke-dasharray": dashes(el.dash, el.strokeWidth),
					"stroke-linejoin": "round",
				};
	const out: SvgNode[] = [];
	if (path !== "" && (el.fill !== null || el.stroke !== null)) out.push(svg("path", { d: path, fill: color(el.fill), ...line }));
	if (detail && el.stroke !== null) out.push(svg("path", { d: detail, fill: "none", ...line, "stroke-dasharray": undefined }));
	if (el.shape === "image") {
		const href = el.asset === null ? null : options.asset(el.asset);
		if (href !== null) out.push(svg("image", { href, width: n(el.w), height: n(el.h), preserveAspectRatio: "xMidYMid meet" }));
		else
			out.push(
				svg("path", { d: `M0 0H${n(el.w)}V${n(el.h)}H0Z`, fill: color("surface"), stroke: color("line"), "stroke-dasharray": "6 4" }),
			);
	}
	if (el.shape === "icon" && el.icon !== null) {
		const icon = Object.hasOwn(ICONS, el.icon) ? ICONS[el.icon]! : null;
		const tall = iconRoom(el);
		const size = Math.min(el.w, tall);
		const ink = color(el.style.color);
		if (icon)
			out.push(
				svg(
					"g",
					{ transform: `translate(${n((el.w - size) / 2)} ${n((tall - size) / 2)}) scale(${n(size / 24)})` },
					...icon.paths.map((d) =>
						svg(
							"path",
							icon.filled
								? { d, fill: ink }
								: { d, fill: "none", stroke: ink, "stroke-width": 1.5, "stroke-linecap": "round", "stroke-linejoin": "round" },
						),
					),
				),
			);
		else out.push(svg("path", { d: `M0 0H${n(el.w)}V${n(el.h)}H0Z`, fill: "none", stroke: ink, "stroke-dasharray": "3 3" }));
	}
	if (!isEmptyRich(el.text)) {
		const box = textBox(el);
		out.push(...textNodes(layoutNode(el, theme), box.x, box.y));
	}
	return out;
}

export function renderElement(el: DiagramElement, theme: DiagramTheme, options: RenderOptions): SvgNode | null {
	if (el.type === "group") return null;
	let node: SvgNode;
	if (el.type === "node") {
		const turn = el.rot === 0 ? "" : ` rotate(${n(el.rot)} ${n(el.w / 2)} ${n(el.h / 2)})`;
		node = svg(
			"g",
			{
				"data-el": el.id,
				transform: `translate(${n(el.x)} ${n(el.y)})${turn}`,
				opacity: el.opacity === 1 ? undefined : el.opacity,
				role: el.alt ? "img" : undefined,
				"aria-label": el.alt || undefined,
			},
			...nodeNodes(el, theme, options),
		);
	} else {
		const bg = options.background ? resolveColor(options.background, theme) : theme.colors.bg;
		const label = layoutLabel(el, theme);
		node = svg(
			"g",
			{ "data-el": el.id },
			...edgeNodes(el, resolveColor(el.stroke, theme), bg, dashes(el.dash, el.strokeWidth), label?.gap ?? null),
			...(label ? textNodes(label.layout, label.box.x, label.box.y) : []),
		);
	}
	node.key = el.id;
	return node;
}

/** What an element covers on the page, with its line width, heads and text. */
export function inkOf(el: DiagramElement, theme: DiagramTheme): Box | null {
	if (el.type === "group") return null;
	if (el.type === "edge") {
		if (el.points.length < 2) return null;
		const reach = Math.max(el.strokeWidth / 2, headSize(el.startHead, el.strokeWidth) / 2, headSize(el.endHead, el.strokeWidth) / 2);
		const label = layoutLabel(el, theme);
		return unionBounds([
			...el.points.map((p) => ({ x: p.x - reach, y: p.y - reach, w: 2 * reach, h: 2 * reach })),
			...(label ? [label.box] : []),
		]);
	}
	const half = el.stroke === null ? 0 : el.strokeWidth / 2;
	const shape = { x: el.x - half, y: el.y - half, w: el.w + 2 * half, h: el.h + 2 * half, rot: el.rot };
	const words = wordsOf(el, theme);
	return bounds({ ...(words ? unionBounds([shape, words]) : shape), rot: el.rot });
}

/** The box around the whole figure, in whole units. */
export function extentOf(page: Page, theme: DiagramTheme, margin = 0): Box {
	const boxes = page.elements.flatMap((el) => inkOf(el, theme) ?? []);
	if (boxes.length === 0) return { x: 0, y: 0, w: 100, h: 60 };
	const { x, y, w, h } = unionBounds(boxes);
	const [left, top] = [Math.floor(x - margin), Math.floor(y - margin)];
	return { x: left, y: top, w: Math.ceil(x + w + margin) - left, h: Math.ceil(y + h + margin) - top };
}

/** The figure as an `<svg>` that is cut to it. */
export function renderPage(page: Page, theme: DiagramTheme, options: RenderOptions & { margin?: number }): SvgNode {
	const box = extentOf(page, theme, options.margin ?? 0);
	const paint = options.background ? svg("rect", { width: box.w, height: box.h, fill: resolveColor(options.background, theme) }) : null;
	return svg(
		"svg",
		{ xmlns: "http://www.w3.org/2000/svg", viewBox: `0 0 ${box.w} ${box.h}`, style: "font-kerning:none;font-variant-ligatures:none" },
		paint,
		svg("g", { transform: `translate(${-box.x} ${-box.y})` }, ...page.elements.flatMap((el) => renderElement(el, theme, options) ?? [])),
	);
}

export function pageMarkup(page: Page, theme: DiagramTheme, options: RenderOptions & { margin?: number }): string {
	const node = renderPage(page, theme, options);
	const { w, h } = extentOf(page, theme, options.margin ?? 0);
	Object.assign(node.attrs, { width: w, height: h });
	return toMarkup(node);
}
