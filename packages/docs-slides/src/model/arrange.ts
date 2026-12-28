import { bounds, unionBounds } from "@pika/docs-canvas";
import { elsOf, findSlide, type YMap } from "./doc.ts";
import { Sheet } from "./sheet.ts";

export const ARRANGEMENTS = ["left", "center", "right", "top", "middle", "bottom", "row", "column", "same-width", "same-height"] as const;
export type Arrangement = (typeof ARRANGEMENTS)[number];

/**
 * Aligns elements to each other (a single one to the slide), or spreads them out in a row or column. Without `gap` a row
 * keeps its outer edges and makes the spaces equal.
 */
export function arrange(
	content: YMap,
	slideId: string,
	ids: readonly string[],
	how: Arrangement,
	gap?: number,
	sheet = new Sheet(content, slideId),
): void {
	if (!ARRANGEMENTS.includes(how)) throw new Error(`"how" must be one of: ${ARRANGEMENTS.join(", ")}`);
	const els = elsOf(findSlide(content, slideId));
	const items = [...new Set(ids)].map((id) => {
		if (!els.has(id)) throw new Error(`No element "${id}" on slide "${slideId}"`);
		const el = { id, ...sheet.place(id) };
		return { el, box: bounds(el) };
	});
	const [w, h] = content.get("size") as [number, number];
	const frame = items.length === 1 ? { x: 0, y: 0, w, h } : unionBounds(items.map((item) => item.box));
	const move = (item: (typeof items)[number], x: number | null, y: number | null) =>
		sheet.setBox(item.el.id, {
			...(x === null ? {} : { x: item.el.x + x - item.box.x }),
			...(y === null ? {} : { y: item.el.y + y - item.box.y }),
		});
	if (how === "row" || how === "column") {
		const row = how === "row";
		const start = (item: (typeof items)[number]) => (row ? item.box.x : item.box.y);
		const length = (item: (typeof items)[number]) => (row ? item.box.w : item.box.h);
		const list = [...items].sort((a, b) => start(a) - start(b));
		const used = list.reduce((sum, item) => sum + length(item), 0);
		const space = gap ?? (list.length < 2 ? 0 : ((row ? frame.w : frame.h) - used) / (list.length - 1));
		let at = start(list[0]!);
		for (const item of list) {
			move(item, row ? at : null, row ? null : at);
			at += length(item) + space;
		}
		return;
	}
	const [widest, highest] = [Math.max(...items.map(({ el }) => el.w)), Math.max(...items.map(({ el }) => el.h))];
	for (const item of items) {
		const { box } = item;
		if (how === "left") move(item, frame.x, null);
		else if (how === "center") move(item, frame.x + (frame.w - box.w) / 2, null);
		else if (how === "right") move(item, frame.x + frame.w - box.w, null);
		else if (how === "top") move(item, null, frame.y);
		else if (how === "middle") move(item, null, frame.y + (frame.h - box.h) / 2);
		else if (how === "bottom") move(item, null, frame.y + frame.h - box.h);
		else if (how === "same-width") sheet.setBox(item.el.id, { w: widest });
		else sheet.setBox(item.el.id, { h: highest });
	}
}
