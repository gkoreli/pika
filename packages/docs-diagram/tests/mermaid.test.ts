import { plainText } from "@pika/docs-canvas";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { type EdgeElement, layoutNode, type NodeElement, readDiagram, validateDiagram } from "../src/index.ts";
import { importMermaid, parseFlowChart } from "../src/mermaid.ts";

const lines = (source: string): string[] =>
	parseFlowChart(source).edges.map((e) => `${e.from}>${e.to} ${e.text}|${e.startHead},${e.endHead},${e.dash}${e.thick ? ",thick" : ""}`);

describe("Mermaid flow charts", () => {
	it("know every kind of line", () => {
		expect(
			lines(
				"graph LR\nA-->B\nA --- B\nA-- yes -->B\nA -->|no way| B\nA-.->B\nA -. maybe .-> B\nA==>B\nA == sure ==> B\nA <--> B\nA --o B\nA ----> B\nA ---|open| B",
			),
		).toEqual([
			"A>B |none,arrow,solid",
			"A>B |none,none,solid",
			"A>B yes|none,arrow,solid",
			"A>B no way|none,arrow,solid",
			"A>B |none,arrow,dot",
			"A>B maybe|none,arrow,dot",
			"A>B |none,arrow,solid,thick",
			"A>B sure|none,arrow,solid,thick",
			"A>B |arrow,arrow,solid",
			"A>B |none,dot,solid",
			"A>B |none,arrow,solid",
			"A>B open|none,none,solid",
		]);
	});
	it("know chains and sets of nodes", () => {
		expect(parseFlowChart("flowchart TD; A & B --> C --> D & E").edges.map((e) => e.from + e.to)).toEqual(["AC", "BC", "CD", "CE"]);
	});
	it("know the shapes and their texts", () => {
		const { nodes } = parseFlowChart(
			'graph TD\nA[Box]\nB(Round)\nC([Pill])\nD[(Store)]\nE((Circle))\nF{Choice}\nG{{Hex}}\nH[/In/]\nI["a [b] (c); d"]\nJ@{ shape: doc, label: "Paper" }\nK\nmy-node[Name]',
		);
		expect(nodes.map((n) => `${n.shape}:${n.text}`)).toEqual([
			"rect:Box",
			"roundRect:Round",
			"roundRect:Pill",
			"cylinder:Store",
			"ellipse:Circle",
			"diamond:Choice",
			"hexagon:Hex",
			"parallelogram:In",
			"rect:a [b] (c); d",
			"document:Paper",
			"rect:K",
			"rect:Name",
		]);
	});
	it("skip comments, the head of the file, and settings", () => {
		expect(
			parseFlowChart(
				"---\ntitle: x\n---\n%%{init: {'theme':'dark'}}%%\n%% note\nflowchart LR\n  A --> B %% not a comment line\n".replace(
					" %% not a comment line",
					"",
				),
			).edges,
		).toHaveLength(1);
	});
	it("become a laid out page with containers, colours and lines", () => {
		const doc = new Y.Doc();
		const lost = importMermaid(
			doc,
			'flowchart LR\nsubgraph cloud [Cloud]\n  api["API<br/><b>v2</b>"]:::hot --> db[(Data)]\nend\nuser([User]) -->|HTTPS| api\nuser --> cloud\nclassDef hot fill:#f96,stroke:#333,stroke-width:4px\nstyle db fill:#bbf\nclick api "https://x.y"\nlinkStyle 0 stroke:red',
		);
		expect(validateDiagram(doc)).toEqual([]);
		expect(lost).toEqual(["links and actions on a click"]);
		const { elements } = readDiagram(doc).pages[0]!;
		const called = (text: string): NodeElement =>
			elements.find((el): el is NodeElement => el.type === "node" && plainText(el.text) === text)!;
		const [api, db, cloud, user] = [called("API\nv2"), called("Data"), called("Cloud"), called("User")];
		expect(cloud.container).toBe(true);
		expect([api.parent, db.parent, user.parent]).toEqual([cloud.id, cloud.id, null]);
		expect(api).toMatchObject({ fill: "#ff9966", stroke: "#333333", strokeWidth: 4 });
		expect(db.fill).toBe("#bbbbff");
		const long = new Y.Doc();
		importMermaid(long, "graph TD\nA[A much longer text than fits into the usual shape, so that it has to grow] --> B[b]");
		const [a, b] = readDiagram(long).pages[0]!.elements.filter((el): el is NodeElement => el.type === "node");
		expect(layoutNode(a!, readDiagram(long).theme).overflowY).toBe(0);
		expect(a!.h).toBeGreaterThan(b!.h);
		expect(user.x + user.w).toBeLessThan(cloud.x);
		expect(api.x + api.w).toBeLessThan(db.x);
		const edges = elements.filter((el): el is EdgeElement => el.type === "edge");
		expect(edges.map((el) => plainText(el.text))).toEqual(["", "HTTPS", ""]);
		expect(edges[0]!.stroke).toBe("#ff0000");
	});
	it("say what is wrong, and where", () => {
		expect(() => parseFlowChart("sequenceDiagram\nA->>B: hi")).toThrow(/"sequenceDiagram"/);
		expect(() => parseFlowChart("graph TD\nA --> B\nA[Open --> C")).toThrow(/Line 3/);
		expect(() => parseFlowChart("graph TD\nsubgraph x\nA")).toThrow(/no "end"/);
		expect(() => parseFlowChart("graph TD\nA -->")).toThrow(/Line 2.*missing/);
		expect(() => parseFlowChart("")).toThrow(/no Mermaid/);
	});
});
