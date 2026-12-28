import type { RevertKept } from "@pika/documents";

export const keptNothing = ({ rows, cells, pages, other }: RevertKept): boolean => rows + cells + pages + other === 0;

/** On how many slides, pages, rows or files undone changes were, where that is more than the number of changes. */
export const placesText = (places = 0, changes: number): string => (places > changes ? ` ${places} places changed.` : "");

const WORDS = [
	["rows", "row"],
	["cells", "cell"],
	["pages", "page"],
] as const;
const amount = (n: number, one: string, many: string): string => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
const list = new Intl.ListFormat("en-US", { type: "conjunction" });

/** Where nobody knows how much stayed, and for several changes: a cell that two of them left would count twice. */
export const CHANGED_STAYS = "What was changed since stays.";

/** What stayed when a change in a table was taken back; empty when nothing did. `kept` is absent as in `revertedText`. */
export function stayedText(kept: RevertKept | undefined): string {
	if (!kept) return CHANGED_STAYS;
	// Nobody changed these cells, so they are told by themselves. They are among `cells`.
	const { cellsWithoutOption: optionless = 0 } = kept;
	const changed = { ...kept, cells: kept.cells - optionless };
	const parts = WORDS.flatMap(([many, one]) => (changed[many] > 0 ? [amount(changed[many], one, many)] : []));
	const said: string[] = [];
	if (parts.length > 0) {
		const why = changed.rows + changed.cells + changed.pages === 1 ? "it was" : "they were";
		said.push(`${list.format(parts)} kept, because ${why} changed since.`);
	}
	if (optionless > 0) {
		const why = optionless === 1 ? "the option it had was" : "the options they had were";
		said.push(`${amount(optionless, "cell", "cells")} kept, because ${why} deleted since.`);
	}
	// Not why: a column can stay only because a row that was kept has a value in it.
	if (kept.other > 0) said.push(`Some ${said.length > 0 ? "other " : ""}parts of the change were not reverted.`);
	return said.join(" ");
}

/** What the revert of a change in a table says. `kept` is absent when the server did not say, or was asked before: then nobody knows whether anything stayed. */
export function revertedText(kept: RevertKept | undefined): string {
	if (!kept) return `Reverted, except where somebody changed a cell or row since. ${CHANGED_STAYS}`;
	if (kept.other > 0 && kept.rows + kept.cells + kept.pages === 0) return "Reverted, except for some parts of the change.";
	return `Reverted. ${stayedText(kept)}`.trimEnd();
}
