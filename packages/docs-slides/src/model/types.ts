/**
 * A deck as plain data. Positions and sizes are in slide units: a 16:9 slide is 1280 x 720, a 4:3 slide 960 x 720, and
 * one unit is 1/96 inch. Font sizes are in points (one point is 4/3 units), as in PowerPoint.
 */

import type { Color, Dash, RichText, SizeRole, TextStyle, Theme } from "@pika/docs-canvas";

export interface Placeholder {
	id: string;
	kind: "text" | "image";
	prompt: string;
	x: number;
	y: number;
	w: number;
	h: number;
	style?: Partial<Omit<TextStyle, "size">> & { size?: SizeRole | number };
}
export interface Layout {
	id: string;
	name: string;
	bg?: Color;
	placeholders: Placeholder[];
}

export const SHAPES = ["rect", "roundRect", "ellipse", "triangle", "diamond", "parallelogram", "hexagon", "chevron", "rightArrow"] as const;
export type ShapeKind = (typeof SHAPES)[number];

interface ElementBase {
	id: string;
	order: string;
	/** Group this element belongs to. */
	parent: string | null;
	/** Placeholder of the slide's layout this element fills. */
	ph: string | null;
	x: number;
	y: number;
	w: number;
	h: number;
	/** Degrees, clockwise, about the centre. */
	rot: number;
	opacity: number;
	alt: string;
	/** True when position and size come from the layout. */
	inherited: boolean;
}
export interface TextElement extends ElementBase {
	type: "text" | "shape";
	shape: ShapeKind;
	fill: Color | null;
	stroke: Color | null;
	strokeWidth: number;
	dash: Dash;
	radius: number;
	style: TextStyle;
	text: RichText;
}
export const SIDES = ["top", "right", "bottom", "left"] as const;
export type Side = (typeof SIDES)[number];
export interface LineEnd {
	el: string;
	side: Side;
}
export type LineRoute = "straight" | "elbow";
export interface LineElement extends ElementBase {
	type: "line";
	/** Ends in slide units, after following the elements they are attached to. */
	p1: [number, number];
	p2: [number, number];
	from: LineEnd | null;
	to: LineEnd | null;
	route: LineRoute;
	stroke: Color;
	strokeWidth: number;
	dash: Dash;
	startArrow: boolean;
	endArrow: boolean;
}
export interface ImageElement extends ElementBase {
	type: "image";
	asset: string | null;
	fit: "cover" | "contain";
	radius: number;
	/** Pixel size of the file, needed to place it without loading it. */
	natural: [number, number] | null;
}
export interface TableElement extends ElementBase {
	type: "table";
	rows: { id: string; order: string; h: number }[];
	cols: { id: string; order: string; w: number }[];
	/** Keyed by `row:col`. */
	cells: Record<string, RichText>;
	/**
	 * Keyed by `row:col`, with only the cells that have a fill of their own. "none" is one: such a cell shows no fill, also in
	 * a shaded row. A cell that is not here has the shading of its row.
	 */
	cellFills: Record<string, Color>;
	headerRow: boolean;
	banded: boolean;
	/** Whether the table sets a text colour. If not, `style.color` is the default, and text on an accent fill has its own. */
	ownColor: boolean;
	style: TextStyle;
}
export const CHART_KINDS = ["bar", "line", "area", "pie", "scatter"] as const;
export type ChartKind = (typeof CHART_KINDS)[number];
export interface ChartElement extends ElementBase {
	type: "chart";
	chart: ChartKind;
	cats: { id: string; order: string; label: string }[];
	series: { id: string; order: string; name: string; color: Color | null }[];
	/** Keyed by `series:cat`. */
	vals: Record<string, number>;
	stacked: boolean;
	horizontal: boolean;
	legend: boolean;
	labels: boolean;
	/** Points. */
	fontSize: number;
	yTitle: string;
}
export interface GroupElement extends ElementBase {
	type: "group";
}
export type SlideElement = TextElement | LineElement | ImageElement | TableElement | ChartElement | GroupElement;
export type ElementType = SlideElement["type"];

export interface Slide {
	id: string;
	order: string;
	layout: string;
	bg: Color | null;
	notes: string;
	/** Back to front. */
	elements: SlideElement[];
}
export interface Deck {
	size: { w: number; h: number };
	theme: Theme;
	layouts: Record<string, Layout>;
	slides: Slide[];
}

export interface Problem {
	target: string;
	message: string;
}
