import { isEmptyRich, layoutText, PT, type Point, type RichText, richFromPlain } from "@pika/docs-canvas";
import * as Y from "yjs";
import { contentOf, findPage, readDiagram } from "../model/doc.ts";
import { addPage, initDiagram, insertElement, insertNode, pinEnds } from "../model/edit.ts";
import { themeById } from "../model/themes.ts";
import type { EdgeElement, Head, ShapeKind } from "../model/types.ts";
import { NAME } from "../render/shape.ts";
import { along } from "../route/connect.ts";
import { courseOf } from "../render/edge.ts";
import { fromBase64, readPages } from "./file.ts";
import { readColor, readLabel } from "./label.ts";
import { elementsIn, type XmlNode } from "./xml.ts";

/** A black and white theme, as draw.io draws what has no colour of its own. */
const THEME = "paper-sans";

export interface ImportedElement {
	id: string;
	type: "node" | "edge" | "group";
	parent: string | null;
	fields: Record<string, unknown>;
}
export interface ImportedPage {
	name: string;
	/** Parents come before what is in them. */
	elements: ImportedElement[];
	/** Further labels of lines, which become texts of their own. */
	labels: { edge: string; at: number; off: number; text: RichText; fontSize: number }[];
}
export interface Imported {
	pages: ImportedPage[];
	/** Images by the name that the elements use for them. */
	images: Map<string, { bytes: Uint8Array; mimeType: string }>;
	/** What did not come over, each once, with the number of places. */
	lost: string[];
}

interface Cell {
	id: string;
	parent: string | null;
	value: string;
	style: Record<string, string>;
	names: string[];
	vertex: boolean;
	edge: boolean;
	source: string | null;
	target: string | null;
	hidden: boolean;
	geometry: {
		x: number;
		y: number;
		w: number;
		h: number;
		relative: boolean;
		points: Point[];
		from: Point | null;
		to: Point | null;
		offset: Point | null;
	};
}

const number = (value: string | undefined, fallback: number): number => {
	const found = value === undefined || value === "" ? Number.NaN : Number(value);
	return Number.isFinite(found) ? found : fallback;
};
const pointOf = (node: XmlNode): Point => ({ x: number(node.attrs.x, 0), y: number(node.attrs.y, 0) });

function readStyle(text: string): { style: Record<string, string>; names: string[] } {
	const style: Record<string, string> = {};
	const names: string[] = [];
	for (const part of text.split(";")) {
		const at = part.indexOf("=");
		if (at === -1) {
			if (part.trim()) names.push(part.trim());
		} else style[part.slice(0, at).trim()] = part.slice(at + 1);
	}
	return { style, names };
}

function readCells(model: XmlNode, lost: (what: string) => void): Cell[] {
	const [root] = elementsIn(model, "root");
	if (!root) throw new Error("A page of the file has no <root>");
	return elementsIn(root).flatMap((outer, i): Cell[] => {
		const wrapped = outer.name === "UserObject" || outer.name === "object";
		const cell = wrapped ? elementsIn(outer, "mxCell")[0] : outer;
		if (cell?.name !== "mxCell") return [];
		if (wrapped && outer.attrs.link) lost("links of whole shapes");
		if (wrapped && Object.keys(outer.attrs).some((key) => !["id", "label", "link"].includes(key))) lost("custom properties of shapes");
		const { style, names } = readStyle(cell.attrs.style ?? "");
		const geometry = elementsIn(cell, "mxGeometry")[0];
		const inner = geometry ? elementsIn(geometry) : [];
		const named = (as: string): Point | null => {
			const found = inner.find((node) => node.attrs.as === as);
			return found ? pointOf(found) : null;
		};
		return [
			{
				id: outer.attrs.id ?? cell.attrs.id ?? `cell-${i}`,
				parent: cell.attrs.parent ?? null,
				value: (wrapped ? outer.attrs.label : cell.attrs.value) ?? "",
				style,
				names,
				vertex: cell.attrs.vertex === "1",
				edge: cell.attrs.edge === "1",
				source: cell.attrs.source ?? null,
				target: cell.attrs.target ?? null,
				hidden: cell.attrs.visible === "0",
				geometry: {
					x: number(geometry?.attrs.x, 0),
					y: number(geometry?.attrs.y, 0),
					w: number(geometry?.attrs.width, 0),
					h: number(geometry?.attrs.height, 0),
					relative: geometry?.attrs.relative === "1",
					points: inner
						.filter((node) => node.name === "Array" && node.attrs.as === "points")
						.flatMap((list) => elementsIn(list, "mxPoint").map(pointOf)),
					from: named("sourcePoint"),
					to: named("targetPoint"),
					offset: named("offset"),
				},
			},
		];
	});
}

const SHAPES: Record<string, ShapeKind> = {
	rectangle: "rect",
	label: "rect",
	ellipse: "ellipse",
	doubleEllipse: "ellipse",
	rhombus: "diamond",
	parallelogram: "parallelogram",
	hexagon: "hexagon",
	cylinder: "cylinder",
	cylinder2: "cylinder",
	cylinder3: "cylinder",
	datastore: "cylinder",
	cloud: "cloud",
	document: "document",
	note: "note",
	note2: "note",
	umlActor: "actor",
	actor: "actor",
	image: "image",
	text: "text",
	partialRectangle: "rect",
	swimlane: "rect",
	table: "rect",
	tableRow: "rect",
	"mxgraph.flowchart.decision": "diamond",
	"mxgraph.flowchart.process": "rect",
	"mxgraph.flowchart.terminator": "roundRect",
	"mxgraph.flowchart.document": "document",
	"mxgraph.flowchart.database": "cylinder",
	"mxgraph.flowchart.data": "parallelogram",
	"mxgraph.flowchart.preparation": "hexagon",
};
/** Differ from ours only in detail. */
const CLOSE = new Set(["doubleEllipse", "actor", "partialRectangle"]);

function shapeOf(cell: Cell, lost: (what: string) => void): ShapeKind {
	const own = cell.style.pikaShape;
	if (own === "bracket") return own;
	const name = cell.style.shape ?? cell.names.find((entry) => entry in SHAPES) ?? "rectangle";
	const found = SHAPES[name];
	if (!found) lost(`the shape "${name}", drawn as a rectangle`);
	else if (CLOSE.has(name)) lost(`details of the shape "${name}"`);
	const kind = found ?? "rect";
	return kind === "rect" && cell.style.rounded === "1" ? "roundRect" : kind;
}

function headOf(name: string | undefined, fill: string | undefined, fallback: Head, lost: (what: string) => void): Head {
	if (name === undefined) return fallback;
	const open = fill === "0";
	switch (name) {
		case "none":
		case "":
			return "none";
		case "classic":
		case "classicThin":
		case "block":
		case "blockThin":
			return open ? "triangle" : "arrow";
		case "open":
		case "openThin":
		case "openAsync":
			return "open";
		case "oval":
			if (open) lost("open round line ends, drawn filled");
			return "dot";
		case "diamond":
		case "diamondThin":
			return open ? "diamondOpen" : "diamond";
		default:
			lost(`the line end "${name}", left out`);
			return "none";
	}
}

/** Keys that change how something looks and have no counterpart here. */
const UNKNOWN: Record<string, string> = {
	gradientColor: "colour gradients",
	shadow: "shadows",
	sketch: "hand-drawn look",
	comic: "hand-drawn look",
	glass: "glass effect",
	flipH: "mirrored shapes",
	flipV: "mirrored shapes",
};

function readImage(value: string): { bytes: Uint8Array; mimeType: string } | null {
	// draw.io leaves ";base64" out, because ";" ends a value in its styles.
	const found = /^data:(image\/[\w.+-]+)(?:;base64)?,([\s\S]+)$/.exec(value);
	if (!found) return null;
	const [, mimeType, data] = found;
	if (/^[A-Za-z0-9+/=\s]+$/.test(data!)) return { bytes: fromBase64(data!), mimeType: mimeType! };
	return { bytes: new TextEncoder().encode(decodeURIComponent(data!)), mimeType: mimeType! };
}

const round = (value: number): number => Math.round(value * 100) / 100;
const unit = (value: number): number => Math.max(0, Math.min(1, Math.round(value * 10000) / 10000));

export async function readDrawio(source: string): Promise<Imported> {
	const counts = new Map<string, number>();
	const lost = (what: string): void => void counts.set(what, (counts.get(what) ?? 0) + 1);
	const images: Imported["images"] = new Map();
	const theme = themeById(THEME);

	const pages = (await readPages(source)).map(({ name, model }): ImportedPage => {
		if (model.attrs.backgroundImage) lost("background images");
		if (model.attrs.background && !["none", "#ffffff", "#FFFFFF"].includes(model.attrs.background)) lost("page colours");
		const cells = readCells(model, lost);
		const byId = new Map(cells.map((cell) => [cell.id, cell]));
		const children = new Map<string, Cell[]>();
		for (const cell of cells) if (cell.parent !== null) children.set(cell.parent, [...(children.get(cell.parent) ?? []), cell]);
		const layers = cells.filter((cell) => !cell.vertex && !cell.edge && cell.parent !== null);
		if (layers.length > 1) lost("layers, put together into one");
		const elements: ImportedElement[] = [];
		const labels: ImportedPage["labels"] = [];
		const nodes = new Set<string>();
		const seen = new Set<string>();

		const label = (cell: Cell): RichText => {
			if (cell.value === "") return richFromPlain("");
			return cell.style.html === "1" ? readLabel(cell.value, lost) : richFromPlain(cell.value);
		};
		const color = (value: string | undefined, fallback: string): string => {
			if (value === undefined || value === "default" || value === "inherit") return fallback;
			if (value === "none") return "none";
			const found = readColor(value);
			if (!found) lost(`the colour "${value}"`);
			return found ?? fallback;
		};
		const textFields = (cell: Cell): Record<string, unknown> => {
			const { style } = cell;
			const bits = number(style.fontStyle, 0);
			const family = style.fontFamily ?? "Helvetica";
			const mono = /courier|mono|consol|menlo/i.test(family);
			if (!mono && !/helvetica|arial/i.test(family)) lost(`the font "${family}", shown in Arial`);
			return {
				fontSize: round(number(style.fontSize, 12) / PT),
				color: color(style.fontColor, "text"),
				bold: (bits & 1) !== 0,
				italic: (bits & 2) !== 0,
				...(mono ? { font: "mono" } : {}),
			};
		};
		const words = (cell: Cell): RichText => {
			const rich = label(cell);
			if ((number(cell.style.fontStyle, 0) & 4) === 0) return rich;
			return rich.map((para) => ({ ...para, runs: para.runs.map((run) => ({ ...run, attrs: { ...run.attrs, underline: true } })) }));
		};
		const lineFields = ({ style }: Cell): Record<string, unknown> => {
			for (const [key, what] of Object.entries(UNKNOWN)) if (style[key] && style[key] !== "0" && style[key] !== "none") lost(what);
			const [on] = (style.dashPattern ?? "").trim().split(/\s+/).map(Number);
			return {
				strokeWidth: number(style.strokeWidth, 1),
				...(style.dashed === "1" ? { dash: on !== undefined && on > 0 && on <= 2 ? "dot" : "dash" } : {}),
			};
		};

		/** `origin` is the corner of the draw.io parent, `base` that of the container here, and `holder` the parent here. */
		const visit = (cell: Cell, origin: Point, base: Point, holder: string | null): void => {
			// A ring of parents never reaches the root and is not visited, but one cell must not come twice either.
			if (seen.has(cell.id)) return;
			seen.add(cell.id);
			if (cell.hidden) return lost("hidden shapes and layers");
			const inner = children.get(cell.id) ?? [];
			if (cell.edge) return edge(cell, origin, holder, inner);
			if (!cell.vertex) {
				for (const child of inner) visit(child, origin, base, holder);
				return;
			}
			const { geometry, style } = cell;
			const parent = cell.parent === null ? undefined : byId.get(cell.parent);
			const corner =
				geometry.relative && parent
					? {
							x: origin.x + geometry.x * parent.geometry.w + (geometry.offset?.x ?? 0),
							y: origin.y + geometry.y * parent.geometry.h + (geometry.offset?.y ?? 0),
						}
					: { x: origin.x + geometry.x, y: origin.y + geometry.y };
			const inside = inner.filter((child) => child.vertex || child.edge);
			if (cell.names.includes("group") && !style.fillColor && !style.strokeColor && inside.length > 0) {
				const group = inside.filter((child) => child.vertex).length > 1;
				if (group) elements.push({ id: cell.id, type: "group", parent: holder, fields: {} });
				for (const child of inside) visit(child, corner, base, group ? cell.id : holder);
				return;
			}
			const container = inside.length > 0 || style.container === "1" || cell.names.includes("swimlane") || style.shape === "swimlane";
			const shape = shapeOf(cell, lost);
			const swimlane = cell.names.includes("swimlane") || style.shape === "swimlane";
			if (swimlane && style.fillColor && style.fillColor !== "none") lost("the coloured title bar of swimlanes");
			if (swimlane && style.horizontal === "0") lost("titles at the side of swimlanes");
			const bare = shape === "text" || shape === "image";
			let { x, y } = corner;
			let [w, h] = [Math.max(1, geometry.w), Math.max(1, geometry.h)];
			const text = words(cell);
			const spacing = number(style.spacing, 2) + 2;
			const align = /^(left|right)$/.test(style.align ?? "") ? style.align : "center";
			const vAlign = swimlane
				? "top"
				: /^(top|bottom)$/.test(style.verticalAlign ?? "")
					? style.verticalAlign
					: container && !style.verticalAlign
						? "middle"
						: "middle";
			const fields: Record<string, unknown> = {
				shape,
				...lineFields(cell),
				...textFields(cell),
				fill: swimlane ? color(style.swimlaneFillColor, "none") : color(style.fillColor, bare ? "none" : "bg"),
				stroke: color(shape === "image" ? style.imageBorder : style.strokeColor, bare ? "none" : "text"),
				align,
				vAlign,
				inset: spacing,
				gap: 0,
				...(container ? { container: true } : {}),
				...(swimlane && !style.fontStyle ? { bold: true } : {}),
			};
			const opacity = number(style.opacity, 100) / 100;
			if (opacity < 1) fields.opacity = Math.max(0, opacity);
			const turn = number(style.rotation, 0);
			if (turn !== 0) fields.rot = ((turn % 360) + 360) % 360;
			if (shape === "image") {
				const image = readImage(style.image ?? "");
				if (image) {
					const key = `image-${images.size + 1}`;
					images.set(key, image);
					fields.asset = key;
				} else lost("images that the file only links to");
			}
			// The name of an actor is below the figure there, and part of the shape here.
			if (shape === "actor") {
				h += NAME;
				fields.vAlign = "top";
			}
			const outside =
				shape !== "actor" && (/^(top|bottom)$/.test(style.verticalLabelPosition ?? "") || /^(left|right)$/.test(style.labelPosition ?? ""));
			if (shape === "text" && style.whiteSpace !== "wrap" && !isEmptyRich(text)) {
				// Without wrapping the text is as wide as it is, whatever its box says.
				const size = fields.fontSize as number;
				const plain = {
					font: "body",
					size,
					color: "text",
					bold: fields.bold === true,
					italic: false,
					align: "left",
					vAlign: "top",
					lineHeight: 1.2,
					gap: 0,
					list: null,
					inset: spacing,
				} as const;
				const free = layoutText(text, { w: 1e5, h: 0 }, plain, theme);
				const need = Math.ceil(free.width + 2 * spacing + 1);
				if (need > w) {
					x -= align === "left" ? 0 : align === "right" ? need - w : (need - w) / 2;
					w = need;
				}
			}
			const place = (box: { x: number; y: number; w: number; h: number }) => ({
				pos: [round(box.x - base.x), round(box.y - base.y)],
				size: [round(box.w), round(box.h)],
				pinned: true,
			});
			elements.push({
				id: cell.id,
				type: "node",
				parent: holder,
				fields: { ...fields, text: outside ? richFromPlain("") : text, ...place({ x, y, w, h }) },
			});
			nodes.add(cell.id);
			if (outside && !isEmptyRich(text)) {
				const wide = Math.max(w, 160);
				const [down, side] = [style.verticalLabelPosition, style.labelPosition];
				const box = {
					x: side === "right" ? x + w : side === "left" ? x - wide : x + (w - wide) / 2,
					y: down === "bottom" ? y + h : down === "top" ? y - 40 : y,
					w: wide,
					h: down === "bottom" || down === "top" ? 40 : h,
				};
				const { shape: _shape, asset: _asset, container: _container, rot: _rot, ...look } = fields;
				elements.push({
					id: `${cell.id}#label`,
					type: "node",
					parent: holder,
					fields: {
						...look,
						shape: "text",
						fill: "none",
						stroke: "none",
						vAlign: down === "bottom" ? "top" : down === "top" ? "bottom" : vAlign,
						text,
						...place(box),
					},
				});
				lost("labels beside a shape, now texts of their own");
			}
			for (const child of inside) visit(child, corner, { x, y }, cell.id);
		};

		const edge = (cell: Cell, origin: Point, holder: string | null, inner: Cell[]): void => {
			const { geometry, style } = cell;
			const abs = (p: Point): Point => ({ x: round(p.x + origin.x), y: round(p.y + origin.y) });
			const named = style.edgeStyle ?? cell.names.find((entry) => /EdgeStyle$/.test(entry));
			if (style.shape && !["connector"].includes(style.shape)) lost(`the line shape "${style.shape}"`);
			const end = (id: string | null, side: "exit" | "entry"): { el: string; port: [number, number] | null } | null => {
				if (id === null) return null;
				const box = byId.get(id)?.geometry;
				const [fx, fy] = [style[`${side}X`], style[`${side}Y`]];
				if (!box || fx === undefined || fy === undefined) return { el: id, port: null };
				return {
					el: id,
					port: [
						unit(number(fx, 0.5) + number(style[`${side}Dx`], 0) / Math.max(1, box.w)),
						unit(number(fy, 0.5) + number(style[`${side}Dy`], 0) / Math.max(1, box.h)),
					],
				};
			};
			const [p1, p2] = [abs(geometry.from ?? { x: 0, y: 0 }), abs(geometry.to ?? { x: 100, y: 0 })];
			const texts = [
				...(cell.value ? [{ cell, at: (geometry.x + 1) / 2, off: geometry.y }] : []),
				...inner
					.filter((child) => child.vertex && child.value)
					.map((child) => ({ cell: child, at: (child.geometry.x + 1) / 2, off: child.geometry.y })),
			].flatMap((entry) => {
				const text = words(entry.cell);
				return isEmptyRich(text) ? [] : [{ ...entry, text, at: unit(entry.at) }];
			});
			const [first, ...more] = texts;
			elements.push({
				id: cell.id,
				type: "edge",
				parent: holder,
				fields: {
					from: end(cell.source, "exit"),
					to: end(cell.target, "entry"),
					p1: [p1.x, p1.y],
					p2: [p2.x, p2.y],
					route: style.curved === "1" ? "curve" : named && named !== "none" ? "elbow" : "straight",
					...(geometry.points.length > 0
						? { bends: Object.fromEntries(geometry.points.map((p, i) => [`b_${i}`, { order: String(i).padStart(4, "0"), ...abs(p) }])) }
						: {}),
					...lineFields(cell),
					...textFields(first?.cell ?? cell),
					stroke: color(style.strokeColor, "text"),
					startHead: headOf(style.startArrow, style.startFill, "none", lost),
					endHead: headOf(style.endArrow, style.endFill, "arrow", lost),
					...(first ? { text: first.text, labelAt: first.at, labelOff: round(first.off) } : {}),
				},
			});
			for (const entry of more) {
				labels.push({
					edge: cell.id,
					at: entry.at,
					off: entry.off,
					text: entry.text,
					fontSize: round(number(entry.cell.style.fontSize, 11) / PT),
				});
				lost("further labels of a line, now texts of their own");
			}
		};

		const zero = { x: 0, y: 0 };
		for (const cell of cells) if (cell.parent === null) for (const child of children.get(cell.id) ?? []) visit(child, zero, zero, null);
		// Lines hold on to shapes only. What a line was tied to otherwise, such as a group or another line, stays behind as a point.
		for (const el of elements) {
			if (el.type !== "edge") continue;
			for (const key of ["from", "to"]) {
				const at = el.fields[key] as { el: string } | null;
				if (!at || nodes.has(at.el)) continue;
				lost("lines tied to a group or to another line, now loose");
				el.fields[key] = null;
			}
		}
		// Shapes first, so that every line finds what it is tied to.
		return { name, elements: [...elements.filter((el) => el.type !== "edge"), ...elements.filter((el) => el.type === "edge")], labels };
	});
	return { pages, images, lost: [...counts].map(([what, count]) => (count > 1 ? `${what} (${count})` : what)) };
}

/** Fills a new document, which may have its empty first page already. `assets` names the stored images by their name in the import. */
export function writeImported(doc: Y.Doc, { pages }: Imported, assets: ReadonlyMap<string, string>): void {
	doc.transact(() => {
		const content = contentOf(doc);
		if (content.size === 0) initDiagram(doc, { theme: THEME });
		const [first, ...others] = readDiagram(doc).pages;
		if (others.length > 0 || first!.elements.length > 0) throw new Error("A file can only be imported into an empty diagram");
		content.set("theme", THEME);
		let after = first!.id;
		pages.forEach((page, i) => {
			const pageId = i === 0 ? after : addPage(content, { name: page.name, after });
			if (i === 0) findPage(content, pageId).set("name", page.name);
			after = pageId;
			const ids = new Map<string, string>();
			const end = (value: unknown): unknown => {
				const at = value as { el: string; port: unknown } | null;
				return at && { ...at, el: ids.get(at.el)! };
			};
			for (const { id, type, parent, fields } of page.elements) {
				const asset = fields.asset === undefined ? undefined : assets.get(fields.asset as string);
				if (fields.asset !== undefined && asset === undefined) throw new Error(`The image "${String(fields.asset)}" was not stored`);
				ids.set(
					id,
					insertElement(
						content,
						pageId,
						{
							...fields,
							type,
							asset,
							parent: parent === null ? null : ids.get(parent)!,
							...(type === "edge" ? { from: end(fields.from), to: end(fields.to) } : {}),
						},
						null,
					),
				);
			}
			pinEnds(content, pageId);
			if (page.labels.length === 0) return;
			const drawn = readDiagram(doc).pages.find((entry) => entry.id === pageId)!;
			for (const label of page.labels) {
				const line = drawn.elements.find((el): el is EdgeElement => el.id === ids.get(label.edge))!;
				const spot = along(courseOf(line), label.at, label.off);
				insertNode(content, pageId, {
					shape: "text",
					x: spot.x - 40,
					y: spot.y - 10,
					w: 80,
					h: 20,
					inset: 2,
					fontSize: label.fontSize,
					text: label.text,
					pinned: true,
				});
			}
		});
	});
}
