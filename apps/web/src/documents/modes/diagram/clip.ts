import { type Point, rawFields, type YMap } from "@pika/docs-canvas";
import { type DiagramElement, elsOf, findPage, insertElement, type Page, pinEnds, withInside } from "@pika/docs-diagram";

/** Part of a page as JSON, with absolute places, so that it goes through the system clipboard into another diagram. */
export interface Clip {
	elements: { id: string; type: DiagramElement["type"]; parent: string | null; x?: number; y?: number; fields: Record<string, unknown> }[];
}

/** The elements with everything inside of them, and the lines between any two of those. */
export function copyPart(content: YMap, page: Page, ids: readonly string[]): Clip {
	const inside = withInside(page, ids);
	const els = elsOf(findPage(content, page.id));
	return {
		elements: page.elements.flatMap((el) => {
			const between = el.type === "edge" && el.from && el.to && inside.has(el.from.el) && inside.has(el.to.el);
			if (!inside.has(el.id) && !between) return [];
			const { order: _order, parent: _parent, pos: _pos, ...fields } = rawFields(els.get(el.id)!);
			if (el.type === "edge") {
				// An end whose shape is not copied stays at its place.
				const [first, last] = [el.points[0], el.points.at(-1)];
				if (el.from && !inside.has(el.from.el)) Object.assign(fields, { from: null, p1: first ? [first.x, first.y] : fields.p1 });
				if (el.to && !inside.has(el.to.el)) Object.assign(fields, { to: null, p2: last ? [last.x, last.y] : fields.p2 });
			}
			return [
				{
					id: el.id,
					type: el.type,
					parent: el.parent !== null && inside.has(el.parent) ? el.parent : null,
					...(el.type === "node" ? { x: el.x, y: el.y } : {}),
					fields,
				},
			];
		}),
	};
}

/** Puts a copy on a page, shifted, and answers the ids of the outermost elements. */
export function pastePart(content: YMap, pageId: string, clip: Clip, by: Point): string[] {
	const ids = new Map<string, string>();
	const shift = (value: unknown): unknown => (Array.isArray(value) ? [Number(value[0]) + by.x, Number(value[1]) + by.y] : value);
	const lines: string[] = [];
	// Parents come before what is in them, and shapes before the lines between them.
	for (const entry of [...clip.elements.filter((el) => el.type !== "edge"), ...clip.elements.filter((el) => el.type === "edge")]) {
		const fields: Record<string, unknown> = { ...entry.fields };
		if (entry.type === "edge") {
			for (const key of ["from", "to"]) {
				const end = fields[key] as { el: string } | null | undefined;
				fields[key] = end ? { ...end, el: ids.get(end.el) } : null;
			}
			Object.assign(fields, { p1: shift(fields.p1), p2: shift(fields.p2) });
			if (fields.bends)
				fields.bends = Object.fromEntries(
					Object.entries(fields.bends as Record<string, Point>).map(([key, bend]) => [
						key,
						{ ...bend, x: bend.x + by.x, y: bend.y + by.y },
					]),
				);
		}
		const parent = entry.parent === null ? null : ids.get(entry.parent)!;
		const id = insertElement(
			content,
			pageId,
			{ ...fields, type: entry.type, parent },
			entry.x === undefined ? null : { x: entry.x + by.x, y: entry.y! + by.y },
		);
		ids.set(entry.id, id);
		if (entry.type === "edge") lines.push(id);
	}
	pinEnds(content, pageId, lines);
	return clip.elements.filter((entry) => entry.parent === null).map((entry) => ids.get(entry.id)!);
}
