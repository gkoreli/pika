import { alongPoints, type Box, bounds, canvasReview, freeSpot, overlaps } from "@pika/docs-canvas";
import { courseOf } from "../render/edge.ts";
import { layoutLabel } from "../render/page.ts";
import { contentOf, elsOf, pagesOf, readDiagram } from "./doc.ts";
import { moveElements, withInside } from "./edit.ts";

const review = canvasReview("diagram");

/** Run the same placement in the preview, export and the single undoable
 * write. An inserted frame owns its contents, never its neighbours. */
export const diagramReview: typeof review = {
	...review,
	write(doc, parts, showRemoved) {
		doc.transact(() => {
			review.write(doc, parts, showRemoved);
			const content = contentOf(doc);
			const pages = pagesOf(content);
			const frames = new Set<string>();
			for (const part of parts) {
				if (part.kind !== "inserted" || part.anchor?.kind !== "element") continue;
				const { page, el } = part.anchor.data;
				const current = page && pages.get(page);
				if (current && el && elsOf(current).get(el)?.get("container")) frames.add(el);
			}
			if (!frames.size) return;
			const diagram = readDiagram(doc);
			for (const page of diagram.pages) {
				const added = page.elements.filter((el) => !el.parent && frames.has(el.id));
				if (!added.length) continue;
				const boxes = new Map<string, Box[]>();
				for (const el of page.elements) {
					if (el.type === "node") boxes.set(el.id, [bounds(el)]);
					if (el.type === "edge") {
						const blocked = alongPoints(courseOf(el));
						const label = layoutLabel(el, diagram.theme);
						if (label) blocked.push(label.box);
						boxes.set(el.id, blocked);
					}
				}
				for (const frame of added) {
					const inside = withInside(page, [frame.id]);
					const taken = [...boxes].flatMap(([id, boxes]) => inside.has(id) ? [] : boxes);
					const box = boxes.get(frame.id)?.[0];
					if (!box || !taken.some((other) => overlaps(box, other))) continue;
					const { x, y, w, h } = box;
					const spot = freeSpot({ w, h }, { x: x - 600, y: y - 600, w: w + 1200, h: h + 1200 }, taken)
						?? { x: taken.reduce((end, b) => Math.max(end, b.x + b.w), x) + 12, y };
					const by = { x: spot.x - x, y: spot.y - y };
					moveElements(content, page.id, [frame.id], by);
					for (const id of inside) for (const b of boxes.get(id) ?? []) {
						b.x += by.x;
						b.y += by.y;
					}
				}
			}
		});
	},
};
