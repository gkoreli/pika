import type { AgentOp } from "@pika/documents";

const node = (as: string, x: number, y: number, w: number, text: string, fill = "surface"): Record<string, unknown> => ({
	as,
	type: "shape",
	shape: "roundRect",
	x,
	y,
	w,
	h: 92,
	fill,
	size: 17,
	radius: 10,
	text,
	...(fill === "surface" ? { stroke: "line", strokeWidth: 1.5 } : {}),
});
const arrow = (from: string, to: string, route = "straight"): Record<string, unknown> => ({
	type: "line",
	from,
	to,
	route,
	endArrow: true,
	stroke: "muted",
	strokeWidth: 2,
});

/** Ten slides about Pika, written the way an agent writes them. Numbers are lines of source at v0.9.1. */
export function pikaDeck(iconAsset: string): AgentOp[] {
	const slides: Record<string, unknown>[] = [
		{
			layout: "title",
			content: { title: "Pika", subtitle: "One place for coding agents on all of your machines" },
			notes: "Start with the problem: agents run everywhere, and nobody sees all of them.",
		},
		{
			layout: "content",
			content: {
				title: "What Pika does",
				body: "- **Runs agents** on every machine that has a `pika-node` daemon\n- **Records every session** and makes it searchable\n- **Connects them**: agents message each other through Relay\n- **Opens in a browser** or in the desktop app\n  - Terminals, files and diffs stay end-to-end encrypted",
			},
		},
		{
			layout: "heading",
			content: { title: "How the parts fit together" },
			elements: [
				node("$web", 80, 190, 250, "**Web and desktop**\n<size 14>React, Electron</size>"),
				node("$edge", 515, 190, 250, "**pika-edge**\n<size 14>Cloudflare Worker</size>", "accent"),
				node("$conv", 950, 190, 250, "**pika-conv**\n<size 14>Cloud conversations</size>"),
				node("$mac", 330, 450, 250, "**pika-node**\n<size 14>Your Mac</size>"),
				node("$linux", 700, 450, 250, "**pika-node**\n<size 14>Linux servers</size>"),
				arrow("$web.right", "$edge.left"),
				arrow("$edge.right", "$conv.left"),
				arrow("$mac.top", "$edge.bottom", "elbow"),
				arrow("$linux.top", "$edge.bottom", "elbow"),
				{
					type: "text",
					x: 80,
					y: 590,
					w: 1120,
					h: 50,
					inset: 0,
					size: 16,
					color: "muted",
					text: "<center>Nodes connect outwards over one WebSocket, so no machine has to open a port.",
				},
			],
		},
		{
			layout: "image",
			content: {
				title: "One app, every agent",
				body: "- Sessions grouped by workspace, project, or machine\n- Five modes: Agent, Code, Writing, Browser, Desktop\n- The same agent stays docked on the right",
				image: iconAsset,
			},
		},
		{
			layout: "heading",
			content: { title: "Where the code is" },
			elements: [
				{
					type: "chart",
					chart: "bar",
					horizontal: true,
					labels: true,
					x: 80,
					y: 150,
					w: 1120,
					h: 470,
					size: 15,
					alt: "Lines of source by part",
					data: {
						categories: ["Web app", "Rust crates", "Agent modules", "Node daemon", "Workers", "Desktop", "E2E tests", "Protocol"],
						series: [{ name: "Lines of source", values: [186748, 149734, 75202, 67518, 54240, 12087, 10169, 6071] }],
					},
				},
			],
			notes: "Counted at v0.9.1: .rs, .ts, .tsx, .mjs and .css files.",
		},
		{ layout: "section", content: { title: "Documents", subtitle: "Write together with your agents" }, bg: "surface" },
		{
			layout: "two",
			content: {
				title: "Comment on the exact spot",
				left: "<size 24>**You**</size>\n- Edit the text directly\n- Comment on a word, a shape, or a slide\n- Send all comments as one batch",
				right:
					"<size 24>**The agent**</size>\n- Reads each comment with its place\n- Answers, and changes the document\n- Never resolves a thread by itself",
			},
		},
		{
			layout: "heading",
			content: { title: "Five kinds of documents" },
			elements: [
				{
					type: "table",
					x: 80,
					y: 160,
					w: 1120,
					h: 320,
					size: 17,
					colWidths: [2, 4, 4],
					cells: [
						["Type", "On the left", "Canvas"],
						["**Text**", "Outline", "Rich text, or its Markdown source"],
						["**Typst**", "Files and outline", "Source and typeset preview"],
						["**LaTeX**", "Files and outline", "Source, and the pages your machine makes of it"],
						["**Slides**", "The slides, in a strip beside the canvas", "The slide itself, editable in place"],
						["**Web page**", "Page elements", "Live preview and source"],
					],
				},
				{
					type: "text",
					x: 80,
					y: 520,
					w: 1120,
					h: 60,
					inset: 0,
					size: 16,
					color: "muted",
					text: "Comments, history, and the docked agent are the same in all five.",
				},
			],
		},
		{
			layout: "content",
			content: {
				title: "中文同样是一等公民",
				body: "- 直接在幻灯片上输入，候选窗口跟随光标\n- 标点不会出现在行首，换行与导出结果一致\n- 中英文混排，例如 `pika-node` 与 **Cloudflare Workers**",
			},
		},
		{
			layout: "statement",
			content: {
				body: "The document in the cloud is the source of truth.",
				caption: "It opens and stays editable with every machine offline.",
			},
		},
	];
	return slides.map(
		({ elements, content, notes, layout, bg }) =>
			({
				op: "add_slide",
				layout,
				content,
				...(notes ? { notes } : {}),
				...(bg ? { bg } : {}),
				...(elements ? { elements } : {}),
			}) as unknown as AgentOp,
	);
}
