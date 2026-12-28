/** Where columns and cards are. Every card of a board has the same height, so a place is a division and nothing is measured. */
import type { CellValue, GroupHeader } from "@pika/documents/table";
import { EMPTY_GROUP } from "@pika/documents/table";
import type { Span } from "../geometry";

export const COLUMN_WIDTH = 272;
export const COLLAPSED_WIDTH = 44;
export const COLUMN_GAP = 12;
export const BOARD_PADDING = 16;
export const CARD_GAP = 8;
const LINE = 24;
/** Header and "New" of a column, and the space around the list. */
export const COLUMN_CHROME = 28 + 28 + 8 + 8 + 2 * BOARD_PADDING;

export const cardHeight = (properties: number): number => 2 + 2 * 8 + 20 + (properties > 0 ? 4 + properties * LINE : 0);

/** One column of the board. */
export interface List {
	key: string;
	value: CellValue;
	count: number;
	collapsed: boolean;
	/** False for the column of empty values when the query has no such group: it is drawn, but nothing can be asked about it. */
	known: boolean;
}

export function listsOf(groups: readonly GroupHeader[] | undefined, withEmpty: boolean): List[] {
	const lists = (groups ?? []).map(({ key, value, count, collapsed }): List => ({ key, value, count, collapsed, known: true }));
	if (groups && withEmpty && !groups.some((group) => group.value === null || group.key === EMPTY_GROUP))
		lists.push({ key: EMPTY_GROUP, value: null, count: 0, collapsed: false, known: false });
	return lists;
}

/** The left edge of every column, and at the end where the next one would begin. */
export function listOffsets(lists: readonly List[]): number[] {
	const offsets = [BOARD_PADDING];
	for (const list of lists) offsets.push(offsets.at(-1)! + (list.collapsed ? COLLAPSED_WIDTH : COLUMN_WIDTH) + COLUMN_GAP);
	return offsets;
}
export function listsBetween(offsets: readonly number[], left: number, width: number): Span {
	let from = 0;
	while (from < offsets.length - 2 && offsets[from + 1]! <= left) from += 1;
	let to = from;
	while (to < offsets.length - 1 && offsets[to]! < left + width) to += 1;
	return { from, to };
}
/** The column under a position, the nearest one between two and outside. */
export function listAt(offsets: readonly number[], x: number): number {
	let at = 0;
	while (at < offsets.length - 2 && offsets[at + 1]! - COLUMN_GAP / 2 <= x) at += 1;
	return at;
}
/** Between which columns something would go: 0 is before the first one. */
export function gapAt(offsets: readonly number[], x: number): number {
	let at = 0;
	while (at < offsets.length - 1 && (offsets[at]! + offsets[at + 1]! - COLUMN_GAP) / 2 < x) at += 1;
	return at;
}

export function visibleCards(top: number, height: number, pitch: number, count: number): Span {
	const from = Math.min(count, Math.max(0, Math.floor(top / pitch)));
	return { from, to: Math.min(count, Math.max(from, Math.ceil((top + height) / pitch))) };
}
/** In steps, so that a little scrolling asks for nothing. */
export function windowAround({ from, to }: Span, count: number): Span {
	const step = 20;
	return { from: Math.max(0, Math.floor(from / step) - 1) * step, to: Math.min(count, (Math.ceil(to / step) + 1) * step) };
}
/** Between which cards a position is. */
export const cardGapAt = (y: number, pitch: number, count: number): number => Math.max(0, Math.min(count, Math.round(y / pitch)));

/**
 * The next place for a card moved by the keyboard. The places right before and after a moved card are the same one, so they
 * count once.
 */
export function stepGap(gap: number, down: boolean, count: number, isMoved: (index: number) => boolean): number {
	let next = gap + (down ? 1 : -1);
	while (down && next < count && isMoved(next - 1)) next += 1;
	while (!down && next > 0 && isMoved(next)) next -= 1;
	return next < 0 || next > count ? gap : next;
}
