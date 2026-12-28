import type { Theme } from "@pika/docs-canvas";
import type { Layout, Placeholder } from "./types.ts";

const SIZES: Theme["sizes"] = { display: 54, title: 34, heading: 24, body: 20, caption: 13 };
const SANS: Theme["fonts"] = { heading: "arial", body: "arial", mono: "courier-new" };

export const THEMES: readonly Theme[] = [
	{
		id: "graphite",
		name: "Graphite",
		colors: {
			bg: "#ffffff",
			text: "#171716",
			muted: "#5f5c56",
			surface: "#f3f2ef",
			line: "#d8d6d0",
			accent: "#1f4fd1",
			accent2: "#0f766e",
			accent3: "#b45309",
			accent4: "#7c3aed",
			accent5: "#be2f4b",
			onAccent: "#ffffff",
		},
		fonts: SANS,
		sizes: SIZES,
	},
	{
		id: "ink",
		name: "Ink",
		colors: {
			bg: "#141413",
			text: "#f3f2ec",
			muted: "#aeaba2",
			surface: "#242421",
			line: "#45443f",
			accent: "#7fb2ff",
			accent2: "#5fd4b4",
			accent3: "#f3bd55",
			accent4: "#c0a2ff",
			accent5: "#ff8f9f",
			onAccent: "#141413",
		},
		fonts: SANS,
		sizes: SIZES,
	},
	{
		id: "paper",
		name: "Paper",
		colors: {
			bg: "#fbf8f1",
			text: "#2a2520",
			muted: "#6d6358",
			surface: "#f0eade",
			line: "#d9cfbe",
			accent: "#9a3412",
			accent2: "#3f6212",
			accent3: "#1e5a7a",
			accent4: "#854d0e",
			accent5: "#7a2e5d",
			onAccent: "#ffffff",
		},
		fonts: { heading: "georgia", body: "georgia", mono: "courier-new" },
		sizes: SIZES,
	},
	{
		id: "plain",
		name: "Plain",
		colors: {
			bg: "#ffffff",
			text: "#111827",
			muted: "#4b5563",
			surface: "#eef2f7",
			line: "#cbd5e1",
			accent: "#0b5cad",
			accent2: "#c2410c",
			accent3: "#15803d",
			accent4: "#6d28d9",
			accent5: "#be123c",
			onAccent: "#ffffff",
		},
		fonts: SANS,
		sizes: SIZES,
	},
];

const TITLE: Placeholder = {
	id: "title",
	kind: "text",
	prompt: "Title",
	x: 80,
	y: 52,
	w: 1120,
	h: 72,
	style: { font: "heading", size: "title", bold: true, vAlign: "middle", lineHeight: 1.15, inset: 0 },
};
const body = (id: string, prompt: string, x: number, w: number, y = 156, h = 484): Placeholder => ({
	id,
	kind: "text",
	prompt,
	x,
	y,
	w,
	h,
	style: { size: "body", lineHeight: 1.35, gap: 0.5, inset: 0 },
});

/** The boxes of the title and section slides have room for two lines of text. */
const WIDE: readonly Layout[] = [
	{
		id: "title",
		name: "Title",
		placeholders: [
			{
				id: "title",
				kind: "text",
				prompt: "Deck title",
				x: 96,
				y: 176,
				w: 1088,
				h: 184,
				style: { font: "heading", size: "display", bold: true, vAlign: "bottom", lineHeight: 1.1, inset: 0 },
			},
			{
				id: "subtitle",
				kind: "text",
				prompt: "Subtitle",
				x: 96,
				y: 384,
				w: 1088,
				h: 100,
				style: { size: "heading", color: "muted", lineHeight: 1.3, inset: 0 },
			},
		],
	},
	{
		id: "section",
		name: "Section",
		bg: "surface",
		placeholders: [
			{
				id: "title",
				kind: "text",
				prompt: "Section title",
				x: 96,
				y: 224,
				w: 1088,
				h: 156,
				style: { font: "heading", size: 44, bold: true, vAlign: "bottom", lineHeight: 1.15, inset: 0 },
			},
			{
				id: "subtitle",
				kind: "text",
				prompt: "One line about it",
				x: 96,
				y: 396,
				w: 1088,
				h: 84,
				style: { color: "muted", lineHeight: 1.35, inset: 0 },
			},
		],
	},
	{ id: "content", name: "Title and content", placeholders: [TITLE, body("body", "Text", 80, 1120)] },
	{ id: "two", name: "Two columns", placeholders: [TITLE, body("left", "Left", 80, 536), body("right", "Right", 664, 536)] },
	{
		id: "image",
		name: "Text and image",
		placeholders: [TITLE, body("body", "Text", 80, 520), { id: "image", kind: "image", prompt: "Image", x: 640, y: 156, w: 560, h: 484 }],
	},
	{
		id: "statement",
		name: "Statement",
		placeholders: [
			{
				id: "body",
				kind: "text",
				prompt: "One sentence",
				x: 140,
				y: 190,
				w: 1000,
				h: 260,
				style: { font: "heading", size: 38, bold: true, align: "center", vAlign: "middle", lineHeight: 1.25, inset: 0 },
			},
			{
				id: "caption",
				kind: "text",
				prompt: "Source",
				x: 140,
				y: 474,
				w: 1000,
				h: 50,
				style: { size: 16, color: "muted", align: "center", inset: 0 },
			},
		],
	},
	{ id: "heading", name: "Title only", placeholders: [TITLE] },
	{ id: "blank", name: "Blank", placeholders: [] },
];

/** The layouts of a new deck. A deck keeps its own copy, so that a later change here does not move anything in it. */
export function defaultLayouts(width: number): Layout[] {
	const k = width / 1280;
	return WIDE.map((layout) => ({
		...layout,
		placeholders: layout.placeholders.map((ph) => ({ ...ph, x: Math.round(ph.x * k), w: Math.round(ph.w * k) })),
	}));
}

export function themeById(id: string): Theme {
	const theme = THEMES.find((entry) => entry.id === id);
	if (!theme) throw new Error(`Unknown theme "${id}". Themes: ${THEMES.map((entry) => entry.id).join(", ")}`);
	return theme;
}
