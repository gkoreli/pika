/** Rich text, its styles, and the themes that give names to colours and fonts. Font sizes are in points, everything else in units of 1/96 inch. */

export const COLOR_TOKENS = [
	"bg",
	"text",
	"muted",
	"surface",
	"line",
	"accent",
	"accent2",
	"accent3",
	"accent4",
	"accent5",
	"onAccent",
] as const;
export type ColorToken = (typeof COLOR_TOKENS)[number];
/** A theme token or "#rrggbb". */
export type Color = string;

export const FONT_ROLES = ["heading", "body", "mono"] as const;
export type FontRole = (typeof FONT_ROLES)[number];
/** Fonts that Office brings along, so that PowerPoint shows a slide in the same font as we do. */
export const FONT_FAMILIES = ["arial", "georgia", "courier-new"] as const;
export type FontFamily = (typeof FONT_FAMILIES)[number];

export const SIZE_ROLES = ["display", "title", "heading", "body", "caption"] as const;
export type SizeRole = (typeof SIZE_ROLES)[number];

export interface Theme {
	id: string;
	name: string;
	colors: Record<ColorToken, string>;
	fonts: Record<FontRole, FontFamily>;
	sizes: Record<SizeRole, number>;
}

export type Align = "left" | "center" | "right";
export type VAlign = "top" | "middle" | "bottom";
export type ListKind = "bullet" | "number";

export interface RunAttrs {
	bold?: boolean;
	italic?: boolean;
	underline?: boolean;
	strike?: boolean;
	color?: Color;
	/** Points. */
	size?: number;
	font?: FontRole;
	link?: string;
}
export interface ParaAttrs {
	align?: Align;
	list?: ListKind;
	indent?: number;
}
export interface Run {
	text: string;
	attrs: RunAttrs;
}
export interface Paragraph {
	runs: Run[];
	attrs: ParaAttrs;
}
export type RichText = Paragraph[];

export interface TextStyle {
	font: FontRole;
	/** Points. */
	size: number;
	color: Color;
	bold: boolean;
	italic: boolean;
	align: Align;
	vAlign: VAlign;
	/** Multiple of the font size. */
	lineHeight: number;
	/** Space after a paragraph, as a multiple of the font size. */
	gap: number;
	/** List kind of paragraphs that do not say otherwise. */
	list: ListKind | null;
	/** Space between the edge of the box and its text, in units. */
	inset: number;
}

export type Dash = "solid" | "dash" | "dot";
