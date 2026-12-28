import * as Y from "yjs";
import { nearestPage } from "./nearestPage";

/** Where the owner was when a step was made: the slide or page, and what was selected there. */
export interface Place {
	sheet: string | null;
	selected: string[];
}
type Sheet = { readonly id: string; readonly elements: readonly { readonly id: string; readonly parent: string | null }[] };
type ChangedTypes = Map<Y.AbstractType<any>, Y.YEvent<any>[]>;
/** What the undo manager says about a step. */
export interface Step {
	stackItem: { meta: Map<unknown, unknown> };
	type: "undo" | "redo";
	changedParentTypes: ChangedTypes;
}

/** What an update of the server changed, and the slides or pages before it. */
export interface Changed {
	paths: string[][];
	was: readonly Sheet[];
}
/** The place of a step that was not made in this view. */
export const NOWHERE: Place = { sheet: null, selected: [] };

const isInSheet = (path: readonly string[]): boolean => path.length > 1 && (path[0] === "slides" || path[0] === "pages");
/** How many slides or pages changed, also those that are gone. */
export const countPlaces = (changes: readonly Changed[]): number =>
	new Set(changes.flatMap(({ paths }) => paths.filter(isInSheet).map((path) => path[1]))).size;

/** The keys that lead from the content to each thing that a transaction changed. Empty for what is not in the content, such as a comment. */
export function changedPaths(changed: ChangedTypes, content: Y.AbstractType<any>): string[][] {
	const out: string[][] = [];
	for (const [type, events] of changed) {
		const own = events.find((event) => event.target === type);
		// The parents of what changed are listed too.
		if (!own) continue;
		const path: string[] = [];
		let root = type;
		while (root._item) {
			path.unshift(root._item.parentSub ?? "");
			root = root._item.parent as Y.AbstractType<any>;
		}
		if (root !== content) out.push([]);
		else if (type instanceof Y.Map) for (const key of (own as Y.YMapEvent<unknown>).keysChanged) out.push([...path, key]);
		else out.push(path);
	}
	return out;
}

/**
 * The slide or page to show after a step of undo or redo, of those that the step changed: the open one, or else the one
 * where the owner made the step, or else the first. Of one that is gone, it is the one where the owner had been, or its
 * neighbour. Null when all of them changed alike, as with a theme, or none.
 *
 * `paths` say what changed on it, `elements` are the changed elements, also those that are gone, and `selected` is what to
 * select for them. No elements when it is the slide or page itself that changed.
 */
export function changedPlace(
	paths: readonly string[][],
	place: Place,
	was: readonly Sheet[],
	now: readonly Sheet[],
	open: string | null,
): { sheet: string; paths: string[][]; elements: string[]; selected: string[] } | null {
	const inSheets = paths.filter(isInSheet);
	const touched = new Set(inSheets.map((path) => path[1]!));
	const there = now.filter(({ id }) => touched.has(id));
	const gone = was.find(({ id }) => touched.has(id))?.id;
	const id =
		[open, place.sheet].find((entry) => there.some((sheet) => sheet.id === entry)) ??
		there[0]?.id ??
		(gone && (now.some((sheet) => sheet.id === place.sheet) ? place.sheet : nearestPage(was, gone, now)));
	const sheet = now.find((entry) => entry.id === id);
	if (!sheet) return null;

	const own = inSheets.filter((path) => path[1] === sheet.id).map((path) => path.slice(2));
	const inside = own.every(([field]) => field === "els" || field === "notes");
	const elements = inside ? [...new Set(own.flatMap(([field, el]) => (field === "els" && el ? [el] : [])))] : [];
	const parents = new Map(sheet.elements.map((el) => [el.id, el.parent]));
	const left = elements.filter((el) => parents.has(el));
	const had = place.sheet === sheet.id ? place.selected.filter((el) => parents.has(el)) : [];
	// A moved group is not changed itself, but what is in it.
	const changedIn = (root: string): boolean =>
		left.some((el) => {
			for (let at: string | null | undefined = el; at; at = parents.get(at)) if (at === root) return true;
			return false;
		});
	const outermost = (el: string): string => {
		const parent = parents.get(el);
		return parent && left.includes(parent) ? outermost(parent) : el;
	};
	// What the owner had in hand, and not the lines that followed it.
	const selected = left.length === 0 || had.some(changedIn) ? had : left;
	return { sheet: sheet.id, paths: own, elements, selected: [...new Set(selected.map(outermost))] };
}
