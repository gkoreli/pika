import type { Theme } from "@pika/docs-canvas";

/** A theme also says how a shape and a line look that do not say it themselves. */
export interface DiagramTheme extends Theme {
	node: { fill: string; stroke: string; strokeWidth: number };
	container: { fill: string; stroke: string; strokeWidth: number };
	edge: { stroke: string; strokeWidth: number };
}

const SIZES: Theme["sizes"] = { display: 28, title: 18, heading: 14, body: 11, caption: 9 };
const SANS: Theme["fonts"] = { heading: "arial", body: "arial", mono: "courier-new" };
const SERIF: Theme["fonts"] = { heading: "georgia", body: "georgia", mono: "courier-new" };

export const THEMES: readonly DiagramTheme[] = [
	{
		id: "graphite",
		name: "Graphite",
		colors: {
			bg: "#ffffff",
			text: "#171716",
			muted: "#5f5c56",
			surface: "#f3f2ef",
			line: "#a8a49b",
			accent: "#1f4fd1",
			accent2: "#0f766e",
			accent3: "#b45309",
			accent4: "#7c3aed",
			accent5: "#be2f4b",
			onAccent: "#ffffff",
		},
		fonts: SANS,
		sizes: SIZES,
		node: { fill: "surface", stroke: "line", strokeWidth: 1.25 },
		container: { fill: "none", stroke: "line", strokeWidth: 1.25 },
		edge: { stroke: "muted", strokeWidth: 1.5 },
	},
	{
		id: "paper",
		name: "Paper",
		colors: {
			bg: "#ffffff",
			text: "#000000",
			muted: "#444444",
			surface: "#f2f2f2",
			line: "#000000",
			accent: "#333333",
			accent2: "#555555",
			accent3: "#777777",
			accent4: "#999999",
			accent5: "#bbbbbb",
			onAccent: "#ffffff",
		},
		fonts: SERIF,
		sizes: SIZES,
		node: { fill: "bg", stroke: "line", strokeWidth: 0.75 },
		container: { fill: "none", stroke: "line", strokeWidth: 0.75 },
		edge: { stroke: "line", strokeWidth: 0.75 },
	},
	{
		id: "paper-sans",
		name: "Paper, sans serif",
		colors: {
			bg: "#ffffff",
			text: "#000000",
			muted: "#444444",
			surface: "#eeeeee",
			line: "#000000",
			accent: "#1b4f9c",
			accent2: "#a33b20",
			accent3: "#2f6b3a",
			accent4: "#6a4a8c",
			accent5: "#8a6d00",
			onAccent: "#ffffff",
		},
		fonts: SANS,
		sizes: SIZES,
		node: { fill: "bg", stroke: "line", strokeWidth: 0.75 },
		container: { fill: "surface", stroke: "line", strokeWidth: 0.5 },
		edge: { stroke: "line", strokeWidth: 0.75 },
	},
];

export function themeById(id: string): DiagramTheme {
	const theme = THEMES.find((entry) => entry.id === id);
	if (!theme) throw new Error(`Unknown theme "${id}". Themes: ${THEMES.map((entry) => entry.id).join(", ")}`);
	return theme;
}
