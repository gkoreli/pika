import { type Box, bounds, isEmptyRich, type YMap } from "@pika/docs-canvas";
import { BoxTree } from "../agent/tree.ts";
import { round, Sheet } from "../model/sheet.ts";
import type { DiagramTheme } from "../model/themes.ts";
import type { GroupElement, NodeElement, Page } from "../model/types.ts";
import { layoutNode, textBox } from "../render/page.ts";

const GAP = 24;
type Shape = NodeElement | GroupElement;

function needsRoom(node: NodeElement, theme: DiagramTheme): boolean {
	// An actor or icon has a separate caption below it.
	if (isEmptyRich(node.text) || node.shape === "icon" || node.shape === "actor" || node.shape === "image") return false;
	const { overflowX, overflowY } = layoutNode(node, theme);
	return overflowX > 0 || overflowY > 0;
}

function heightAfterTyping(node: NodeElement, theme: DiagramTheme): number {
	let current = node;
	for (;;) {
		const layout = layoutNode(current, theme);
		if (!layout.overflowY) return current.h;
		// Insets can grow with height (e.g. a diamond). Find the first whole
		// height that fits this layout, without laying out the words again.
		const needed = layout.height + 2 * current.style.inset;
		const box = (h: number) => textBox({ ...current, h });
		let low = Math.ceil(current.h + layout.overflowY);
		let high = low;
		while (box(high).h < needed && Number.isSafeInteger(high)) high *= 2;
		if (!Number.isSafeInteger(high)) return node.h;
		while (low < high) {
			const mid = Math.floor((low + high) / 2);
			if (box(mid).h < needed) low = mid + 1;
			else high = mid;
		}
		// A sloping side can narrow the text box as it grows, wrapping
		// another line. Its inset stops growing at a fraction of the width.
		if (box(low).w >= textBox(current).w) return low;
		current = { ...node, h: low };
	}
}

/** Take only the width needed, sharing the extra equally until a side runs out.
 * For a turned shape keep the top of its enclosing box in place. */
function bigger(node: NodeElement, theme: DiagramTheme, limit: number, box: Box, neighbours: Box[]): Box {
	let left = node.w;
	let right = node.w;
	for (const other of neighbours) {
		if (other.y >= box.y + box.h || other.y + other.h <= box.y) continue;
		if (other.x + other.w <= box.x) left = Math.min(left, Math.max(0, box.x - other.x - other.w - GAP));
		else if (other.x >= box.x + box.w) right = Math.min(right, Math.max(0, other.x - box.x - box.w - GAP));
		else {
			// Do not spread an existing overlap farther in its direction.
			if (other.x < box.x) left = 0;
			if (other.x + other.w > box.x + box.w) right = 0;
		}
	}
	const scale = Math.abs(Math.cos((node.rot * Math.PI) / 180));
	const extra = Math.min(limit - node.w, scale < 1e-6 ? node.w : (left + right) / scale);
	let low = 0;
	let high = Math.max(0, Math.floor(extra));
	while (low < high) {
		const mid = Math.floor((low + high) / 2);
		if (needsRoom({ ...node, w: node.w + mid }, theme)) low = mid + 1;
		else high = mid;
	}
	const w = node.w + low;
	const h = heightAfterTyping({ ...node, w }, theme);
	const frame = bounds({ ...node, w, h });
	const added = frame.w - box.w;
	const west = Math.min(left, Math.max(added / 2, added - right));
	return { x: round(box.x - west + (frame.w - w) / 2), y: round(box.y + (frame.h - h) / 2), w, h };
}

/** A sweep down the page. A shape can push only shapes that were below its
 * old bottom. Keep the highest required clearance over each horizontal span
 * so a long chain is processed once, even when a label grows by many rows. */
function makeRoom(before: Box[], after: Box[]): number[] {
	const ends = [...new Set(after.flatMap((b) => [b.x, b.x + b.w]))].sort((a, b) => a - b);
	const index = new Map(ends.map((x, i) => [x, i]));
	const all = new Float64Array(4 * ends.length).fill(-Infinity);
	const any = all.slice();
	// The maximum over a span, optionally raising its floor. Each branch
	// remembers both a lower bound on every part and the greatest value in it.
	function floor(lo: number, hi: number, value: number, at = 1, l = 0, r = ends.length - 1): number {
		if (lo <= l && r <= hi) {
			all[at] = Math.max(all[at]!, value);
			any[at] = Math.max(any[at]!, value);
			return any[at]!;
		}
		const mid = (l + r) >> 1;
		let result = all[at]!;
		if (lo < mid) result = Math.max(result, floor(lo, hi, value, at * 2, l, mid));
		if (hi > mid) result = Math.max(result, floor(lo, hi, value, at * 2 + 1, mid, r));
		any[at] = Math.max(any[at]!, result);
		return result;
	}
	const shifts = before.map(() => 0);
	const events = before.flatMap(({ y, h }, i) => [
		{ y, i, bottom: false },
		{ y: y + h, i, bottom: true },
	]);
	events.sort((a, b) => a.y - b.y || Number(b.bottom) - Number(a.bottom));
	for (const { i, y, bottom } of events) {
		const box = after[i]!;
		const l = index.get(box.x)!,
			r = index.get(box.x + box.w)!;
		if (l === r) continue;
		if (!bottom) shifts[i] = round(Math.max(0, floor(l, r, -Infinity) - y));
		else {
			const end = box.y + box.h + shifts[i]!;
			if (end > y + 0.005) floor(l, r, end + GAP);
		}
	}
	return shifts;
}

/** Geometry only. An input method can show the very same layout as the
 * transaction will use, without changing the document or the undo stack. */
export function labelGrowth(page: Page, theme: DiagramTheme, edited: ReadonlySet<string>, widthLimit?: number) {
	const boxes = new Map<string, Box>();
	const moves = new Map<number, string[]>();
	const growing = new Set<string>();
	const levels = new Map<string | null, Shape[]>();
	for (const el of page.elements) {
		if (el.type !== "node" || !edited.has(el.id) || !needsRoom(el, theme)) continue;
		growing.add(el.id);
		levels.set(el.parent, []);
	}
	if (!growing.size) return { boxes, moves };
	for (const el of page.elements) if (el.type !== "edge") levels.get(el.parent)?.push(el);
	for (const peers of levels.values()) {
		const before = peers.map((el) => (el.type === "node" ? bounds(el) : el));
		const after = [...before];
		// Reserve possible growth in the index. The actual room is read from
		// 'after', including widths already taken earlier in the same script.
		const reach = before.map((box, i) => {
			const el = peers[i]!;
			if (el.type !== "node" || !growing.has(el.id)) return box;
			return { ...box, x: box.x - el.w - GAP, w: box.w + 2 * (el.w + GAP) };
		});
		const tree = new BoxTree(reach, { compared: 0 });
		for (const [i, el] of peers.entries()) {
			if (el.type !== "node" || !growing.has(el.id)) continue;
			const neighbours = tree
				.find(reach[i]!)
				.filter((j) => j !== i)
				.map((j) => after[j]!);
			const box = bigger(el, theme, widthLimit ?? 2 * el.w, before[i]!, neighbours);
			after[i] = bounds({ ...el, ...box });
			boxes.set(el.id, box);
		}
		const shifts = makeRoom(before, after);
		for (const [i, dy] of shifts.entries()) {
			if (!dy) continue;
			const ids = moves.get(dy) ?? [];
			ids.push(peers[i]!.id);
			moves.set(dy, ids);
		}
	}
	return { boxes, moves };
}

/** Only called by a text edit, within its transaction. Members move with a displaced group or container. */
export function growLabels(content: YMap, page: Page, theme: DiagramTheme, edited: ReadonlySet<string>, widthLimit?: number): string[] {
	const { boxes, moves } = labelGrowth(page, theme, edited, widthLimit);
	if (!boxes.size) return [];
	const sheet = new Sheet(content, page.id);
	const changed = [...boxes.keys()];
	for (const [id, box] of boxes) sheet.setBox(id, box);
	for (const [dy, ids] of moves) {
		sheet.move(ids, { x: 0, y: dy });
		changed.push(...ids);
	}
	return changed;
}
