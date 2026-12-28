import type { Op } from "./agent/apply.ts";

/** The architecture of Pika documents, the way an agent describes it: what there is, and not where. */
export const documentsArchitecture: Op[] = [
	{
		op: "add",
		flow: "down",
		nodes: [
			{ as: "$owner", shape: "actor", text: "Owner" },
			{ as: "$browser", container: true, text: "Browser or desktop app" },
			{ as: "$modes", in: "$browser", text: "**Modes**\ntext, typst, slides, web, diagram" },
			{ as: "$shell", in: "$browser", text: "**Shell**\ncomments, changes, history" },
			{ as: "$session", in: "$browser", text: "**Session**\nYjs, works offline", fill: "accent" },
			{ as: "$local", in: "$browser", shape: "cylinder", text: "IndexedDB" },
			{ as: "$cloud", container: true, text: "Cloudflare" },
			{ as: "$edge", in: "$cloud", text: "**pika-edge**\nsign-in, routes" },
			{ as: "$worker", in: "$cloud", text: "**pika-docs**\nagent tools" },
			{ as: "$do", in: "$cloud", shape: "hexagon", text: "**Durable Object**\none per document", fill: "accent" },
			{ as: "$sqlite", in: "$cloud", shape: "cylinder", text: "SQLite\nupdates, versions" },
			{ as: "$r2", in: "$cloud", shape: "cylinder", text: "R2\nimages" },
			{ as: "$agents", container: true, text: "Agents" },
			{ as: "$conv", in: "$agents", text: "Cloud conversation" },
			{ as: "$node", in: "$agents", text: "pika-node\non a machine" },
		],
		edges: [
			{ from: "$owner", to: "$modes" },
			{ from: "$modes", to: "$session" },
			{ from: "$shell", to: "$session" },
			{ from: "$session", to: "$local", dash: "dash" },
			{ from: "$session", to: "$edge", text: "WebSocket", startHead: "arrow" },
			{ from: "$edge", to: "$worker" },
			{ from: "$worker", to: "$do" },
			{ from: "$do", to: "$sqlite" },
			{ from: "$worker", to: "$r2" },
			{ from: "$conv", to: "$worker", text: "tools" },
			{ from: "$node", to: "$edge", text: "HTTPS" },
		],
		hints: [{ same_row: ["$modes", "$shell"] }, { left_of: ["$browser", "$agents"] }],
	},
];
