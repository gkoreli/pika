import { type Box, type Color, findMaths, isEmptyRich, plainText, PT, resolveColor } from "@pika/docs-canvas";
import type { Diagram, EdgeElement, Head, NodeElement, Page } from "../model/types.ts";
import { type Icon, ICONS } from "../render/icons.ts";
import { iconRoom } from "../render/page.ts";
import { NAME } from "../render/shape.ts";
import { packPage, toBase64 } from "./file.ts";
import { writeLabel } from "./label.ts";
import { escapeXml } from "./xml.ts";

export interface DrawioOptions {
	/** Bytes of an image of the figure. */
	asset(id: string): { bytes: Uint8Array; mimeType: string };
	compressed?: boolean;
}

const STYLES: Record<NodeElement["shape"], string> = {
	rect: "rounded=0",
	roundRect: "rounded=1;absoluteArcSize=1;arcSize=20",
	ellipse: "ellipse",
	diamond: "rhombus",
	parallelogram: "shape=parallelogram;perimeter=parallelogramPerimeter",
	hexagon: "shape=hexagon;perimeter=hexagonPerimeter2",
	cylinder: "shape=cylinder3;boundedLbl=1;backgroundOutline=1;size=12",
	cloud: "ellipse;shape=cloud",
	document: "shape=document;boundedLbl=1",
	note: "shape=note;backgroundOutline=1;size=16",
	actor: "shape=umlActor;verticalLabelPosition=bottom;outlineConnect=0",
	bracket: "shape=partialRectangle;right=0;pikaShape=bracket",
	text: "text",
	image: "shape=image;imageAspect=0;aspect=fixed",
	icon: "shape=image;imageAspect=1;aspect=fixed;verticalLabelPosition=bottom",
};
const HEADS: Record<Head, [name: string, fill: 0 | 1]> = {
	none: ["none", 0],
	arrow: ["block", 1],
	open: ["open", 0],
	triangle: ["block", 0],
	diamond: ["diamondThin", 1],
	diamondOpen: ["diamondThin", 0],
	dot: ["oval", 1],
};
const FONTS = { arial: "Helvetica", georgia: "Georgia", "courier-new": "Courier New" } as const;
const num = (value: number): string => String(Math.round(value * 100) / 100);

/** A draw.io file of the whole diagram, and what it does not hold. Lines without bends set by hand are left to draw.io to route. */
export async function writeDrawio({ pages, theme }: Diagram, options: DrawioOptions): Promise<{ xml: string; lost: string[] }> {
	const lost = new Set<string>();
	const color = (value: Color | null): string => (value === null ? "none" : resolveColor(value, theme));
	const style = (parts: Record<string, string | number | undefined>): string =>
		Object.entries(parts)
			.flatMap(([key, value]) => (value === undefined ? [] : [`${key}=${value}`]))
			.join(";");
	const text = (el: NodeElement | EdgeElement) => ({
		html: 1,
		fontColor: color(el.style.color),
		fontSize: num(el.style.size * PT),
		fontFamily: FONTS[theme.fonts[el.style.font]],
		fontStyle: (el.style.bold ? 1 : 0) + (el.style.italic ? 2 : 0),
	});
	const line = (el: NodeElement | EdgeElement) => ({
		strokeColor: color(el.stroke),
		strokeWidth: num(el.strokeWidth),
		...(el.dash === "solid" ? {} : { dashed: 1, dashPattern: el.dash === "dot" ? "1 3" : "5 4" }),
	});

	const model = (page: Page): string => {
		const byId = new Map(page.elements.map((el) => [el.id, el]));
		const corner = (parent: string | null): { x: number; y: number } => {
			const el = parent === null ? undefined : byId.get(parent);
			return el && el.type !== "edge" ? el : { x: 0, y: 0 };
		};
		const cell = (id: string, parent: string | null, value: string, look: string, kind: string, geometry: string): string =>
			`<mxCell id="${id}" value="${escapeXml(value)}" style="${escapeXml(`${look};`)}" ${kind} parent="${parent ?? "1"}">${geometry}</mxCell>`;
		const place = (el: Box & { parent: string | null }, h = el.h): string => {
			const at = corner(el.parent);
			return `<mxGeometry x="${num(el.x - at.x)}" y="${num(el.y - at.y)}" width="${num(el.w)}" height="${num(h)}" as="geometry"/>`;
		};
		const node = (el: NodeElement): string => {
			const { shape } = el;
			let image: string | undefined;
			if (shape === "image" && el.asset !== null) {
				const { bytes, mimeType } = options.asset(el.asset);
				image = `data:${mimeType},${toBase64(bytes)}`;
			} else if (shape === "icon") {
				const icon = ICONS[el.icon ?? ""];
				if (icon) image = `data:image/svg+xml,${toBase64(new TextEncoder().encode(iconSvg(icon, color(el.style.color))))}`;
				else lost.add(`the icon "${el.icon ?? ""}"`);
			}
			if (shape === "image" && !isEmptyRich(el.text)) lost.add("text on images");

			if (el.alt) lost.add("descriptions of shapes");
			const look = `${STYLES[shape]};whiteSpace=wrap;${style({
				...text(el),
				...line(el),
				fillColor: color(el.fill),
				align: el.style.align,
				verticalAlign: shape === "actor" || shape === "icon" ? "top" : el.style.vAlign,
				spacing: num(Math.max(0, el.style.inset - 2)),
				...(el.rot === 0 ? {} : { rotation: num(el.rot) }),
				...(el.opacity === 1 ? {} : { opacity: num(el.opacity * 100) }),
				...(el.container ? { container: 1, collapsible: 0 } : {}),
				...(image ? { image } : {}),
			})}`;
			return cell(
				el.id,
				el.parent,
				writeLabel(el.text, el.style, theme),
				look,
				'vertex="1"',
				place(el, shape === "actor" ? Math.max(10, el.h - NAME) : shape === "icon" ? iconRoom(el) : undefined),
			);
		};
		const edge = (el: EdgeElement): string => {
			const at = corner(el.parent);
			const point = (p: { x: number; y: number }, as = ""): string =>
				`<mxPoint x="${num(p.x - at.x)}" y="${num(p.y - at.y)}"${as && ` as="${as}"`}/>`;
			const tied = (end: EdgeElement["from"]) => (end && byId.get(end.el)?.type === "node" ? end : null);
			const [from, to] = [tied(el.from), tied(el.to)];
			const [start, stop] = [HEADS[el.startHead], HEADS[el.endHead]];
			const look = style({
				edgeStyle: el.detour || el.route === "straight" ? "none" : "orthogonalEdgeStyle",
				...(el.route === "curve" ? { curved: 1 } : { rounded: el.route === "elbow" ? 1 : 0 }),
				...text(el),
				...line(el),
				startArrow: start[0],
				startFill: start[1],
				endArrow: stop[0],
				endFill: stop[1],
				...(!el.detour && from?.port ? { exitX: num4(from.port[0]), exitY: num4(from.port[1]), exitDx: 0, exitDy: 0 } : {}),
				...(!el.detour && to?.port ? { entryX: num4(to.port[0]), entryY: num4(to.port[1]), entryDx: 0, entryDy: 0 } : {}),
				labelBackgroundColor: "none",
			});
			// An independent router cannot infer the bow from coincident ports.
			const via = el.detour ? el.points.slice(1, -1) : el.bends;
			const bends = via.length > 0 ? `<Array as="points">${via.map((p) => point(p)).join("")}</Array>` : "";
			// Where the label is seen. How it wraps there is left to draw.io, as is the wrapping of every label.
			const { at: along, off } = el.label ?? { at: el.labelAt, off: el.labelOff };
			const label = isEmptyRich(el.text) ? "" : ` x="${num4(along * 2 - 1)}" y="${num(off)}"`;
			const geometry = `<mxGeometry${label} relative="1" as="geometry">${point(el.points[0] ?? el.p1, "sourcePoint")}${point(el.points.at(-1) ?? el.p2, "targetPoint")}${bends}</mxGeometry>`;
			const ends = `${from ? ` source="${from.el}"` : ""}${to ? ` target="${to.el}"` : ""}`;
			return cell(el.id, el.parent, writeLabel(el.text, el.style, theme), look, `edge="1"${ends}`, geometry);
		};
		const maths = page.elements.some((el) => el.type !== "group" && findMaths(plainText(el.text)).length > 0);
		const cells = page.elements.map((el) =>
			el.type === "node"
				? node(el)
				: el.type === "edge"
					? edge(el)
					: cell(el.id, el.parent, "", "group", 'vertex="1" connectable="0"', place(el)),
		);
		return `<mxGraphModel grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="0" pageScale="1" math="${maths ? 1 : 0}" shadow="0"><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cells.join("")}</root></mxGraphModel>`;
	};
	const parts = await Promise.all(
		pages.map(
			async (page) =>
				`<diagram id="${page.id}" name="${escapeXml(page.name || "Page")}">${options.compressed ? await packPage(model(page)) : model(page)}</diagram>`,
		),
	);
	return {
		xml: `<mxfile host="pika" compressed="${options.compressed === true}" pages="${pages.length}">${parts.join("")}</mxfile>\n`,
		lost: [...lost],
	};
}
const num4 = (value: number): string => String(Math.round(value * 10000) / 10000);
const iconSvg = ({ paths, filled }: Icon, color: string): string => {
	const look = filled
		? `fill="${color}"`
		: `fill="none" stroke="${color}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"`;
	return `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 24 24"><g ${look}>${paths.map((d) => `<path d="${d}"/>`).join("")}</g></svg>`;
};
