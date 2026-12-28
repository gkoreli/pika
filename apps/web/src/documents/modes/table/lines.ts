/**
 * Rows of the query and lines on screen. Without groups they are the same; with groups every group has a line of its own,
 * and the rows of a collapsed one have none. Rows are counted in the whole query, as `GroupHeader.from` does.
 */
import type { GroupHeader } from "@pika/documents/table";
import type { Span } from "./geometry";

/** Rows that stand together: one group, or the whole query. */
export interface Block {
	/** Of the group, as windows and loaded rows are asked for; undefined for the whole query. */
	key: string | undefined;
	group: GroupHeader | undefined;
	/** Index of its first row. */
	first: number;
	count: number;
	/** How many have a line: none in a collapsed group. */
	shown: number;
	/** Line of its first row; the line of the group is the one before. */
	line: number;
	/** Visible rows before it. */
	before: number;
}
export interface Lines {
	total: number;
	/** Rows that have a line. */
	visible: number;
	blocks: readonly Block[];
}
export type Line = { row: number; group?: undefined } | { group: GroupHeader; row?: undefined };

export function linesOf(total: number, groups: readonly GroupHeader[] | undefined): Lines {
	if (!groups) {
		return {
			total,
			visible: total,
			blocks: [{ key: undefined, group: undefined, first: 0, count: total, shown: total, line: 0, before: 0 }],
		};
	}
	const blocks: Block[] = [];
	let line = 0;
	let before = 0;
	for (const group of groups) {
		const shown = group.collapsed ? 0 : group.count;
		blocks.push({ key: group.key, group, first: group.from, count: group.count, shown, line: line + 1, before });
		line += 1 + shown;
		before += shown;
	}
	return { total: line, visible: before, blocks };
}

export function blockOf(lines: Lines, row: number): Block | undefined {
	return lines.blocks.find((block) => row >= block.first && row < block.first + block.count);
}
export const isShown = (lines: Lines, row: number): boolean => (blockOf(lines, row)?.shown ?? 0) > 0;

/** A row without a line is at the line of its group. */
export function lineOfRow(lines: Lines, row: number): number {
	const block = blockOf(lines, row);
	if (!block) return 0;
	return block.shown > 0 ? block.line + row - block.first : block.line - 1;
}
export function atLine(lines: Lines, line: number): Line | undefined {
	for (const block of lines.blocks) {
		if (block.group && line === block.line - 1) return { group: block.group };
		if (line >= block.line && line < block.line + block.shown) return { row: block.first + line - block.line };
	}
	return undefined;
}

/**
 * How many lines the first group on screen that was folded or unfolded moved, or undefined when there is none. The view stays on its
 * line: the rows that were below it are others now, or far away.
 */
export function foldShift(before: Lines, after: Lines, visible: Span): number | undefined {
	for (const { key, group, line } of before.blocks) {
		if (!group || line - 1 < visible.from || line - 1 >= visible.to) continue;
		const now = after.blocks.find((block) => block.key === key);
		if (now?.group && now.group.collapsed !== group.collapsed) return now.line - line;
	}
	return undefined;
}

/** Counting only rows with a line, which is how the keyboard moves. A row without one counts as the next that has one. */
export function ordinalOf(lines: Lines, row: number): number {
	const block = blockOf(lines, row);
	return block ? block.before + (block.shown > 0 ? row - block.first : 0) : 0;
}
export function rowOfOrdinal(lines: Lines, ordinal: number): number {
	const wanted = Math.max(0, Math.min(ordinal, lines.visible - 1));
	const block = lines.blocks.find((item) => wanted >= item.before && wanted < item.before + item.shown);
	return block ? block.first + wanted - block.before : 0;
}

/** The rows on these lines, per block and counted in it. */
export function spansOf(lines: Lines, { from, to }: Span): { block: Block; from: number; to: number }[] {
	return lines.blocks.flatMap((block) => {
		const start = Math.max(0, from - block.line);
		const end = Math.min(block.shown, to - block.line);
		return end > start ? [{ block, from: start, to: end }] : [];
	});
}
