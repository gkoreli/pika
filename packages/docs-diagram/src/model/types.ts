import type { Color, Dash, Point, RichText, TextStyle } from "@pika/docs-canvas";
import type { DiagramTheme } from "./themes.ts";

/** A diagram as plain data. All positions here are absolute on the page, in units of 1/96 inch; pages have no edges. */

export const SHAPES = [
	"rect",
	"roundRect",
	"ellipse",
	"diamond",
	"parallelogram",
	"hexagon",
	"cylinder",
	"cloud",
	"document",
	"note",
	"actor",
	"bracket",
	"text",
	"image",
	"icon",
] as const;
export type ShapeKind = (typeof SHAPES)[number];
export const ROUTES = ["straight", "elbow", "curve"] as const;
export type RouteKind = (typeof ROUTES)[number];
export const HEADS = ["none", "arrow", "open", "triangle", "diamond", "diamondOpen", "dot"] as const;
export type Head = (typeof HEADS)[number];

interface ElementBase {
	id: string;
	order: string;
	/** Container or group this element is in. */
	parent: string | null;
}
export interface NodeElement extends ElementBase {
	type: "node";
	shape: ShapeKind;
	x: number;
	y: number;
	w: number;
	h: number;
	/** Degrees, clockwise, about the centre. */
	rot: number;
	/** Holds other elements, which move with it. Its text is a title at the top. */
	container: boolean;
	/** Set by the editor while the text is edited: maths is shown as it is written. */
	raw?: true;
	/** Placed by hand: automatic layout leaves it where it is. */
	pinned: boolean;
	fill: Color | null;
	stroke: Color | null;
	strokeWidth: number;
	dash: Dash;
	opacity: number;
	asset: string | null;
	icon: string | null;
	alt: string;
	style: TextStyle;
	text: RichText;
}
export interface EdgeEnd {
	el: string;
	/** Place on the shape as fractions of its width and height, or null for whatever side is best. */
	port: [number, number] | null;
}
export interface Bend extends Point {
	id: string;
	order: string;
}
export interface LabelPlace {
	/** As `labelAt` and `labelOff`. */
	at: number;
	off: number;
	/** Longer lines wrap. */
	w: number;
}
export interface EdgeElement extends ElementBase {
	type: "edge";
	from: EdgeEnd | null;
	to: EdgeEnd | null;
	/** Stored places of the ends. They count for an end that is attached to nothing, or to something that is gone. */
	p1: Point;
	p2: Point;
	route: RouteKind;
	/** Points moved by hand. */
	bends: Bend[];
	stroke: Color;
	strokeWidth: number;
	dash: Dash;
	startHead: Head;
	endHead: Head;
	/** Where the label is: a fraction of the length, and a distance from the line. */
	labelAt: number;
	labelOff: number;
	/** Where the label stands instead, and its widest line, when it would cover something there. Derived like `points`, and never stored. */
	label?: LabelPlace;
	style: TextStyle;
	text: RichText;
	/** As in a node. */
	raw?: true;
	/** The line as it is drawn, from outline to outline. */
	points: Point[];
	/** Derived side route when the attached ends meet. Never stored. */
	detour?: true;
	/** No way around the shapes was found. */
	blocked: boolean;
}
export interface GroupElement extends ElementBase {
	type: "group";
	x: number;
	y: number;
	w: number;
	h: number;
}
export type DiagramElement = NodeElement | EdgeElement | GroupElement;

export interface Page {
	id: string;
	order: string;
	name: string;
	/** Back to front. */
	elements: DiagramElement[];
}
export interface Diagram {
	theme: DiagramTheme;
	pages: Page[];
}
