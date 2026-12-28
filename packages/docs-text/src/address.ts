import { DocumentError } from "@pika/documents";
import * as Y from "yjs";
import type { Info, RichDocument } from "./rich/index.ts";
import { sourceOf } from "./source.ts";

/**
 * A block an agent can name: a top-level block, or an item of a list at any depth. Its address holds the Yjs ids of
 * its first and last character, so it needs no storage, survives edits before, inside, and after the block, and stops
 * resolving when every character between the two is gone.
 */
export interface Place {
	from: number;
	to: number;
	kind: string;
	/** Index of the first and last top-level block. */
	first: number;
	last: number;
	/** Set for list items: the siblings of the list they are in, by offset in the document. */
	list?: { items: { from: number; to: number }[]; index: number; count: number; tight: boolean };
}

const ADDRESS = /^b([\da-z]+)\.([\da-z]+)-([\da-z]+)\.([\da-z]+)$/;

export function addressOf(doc: Y.Doc, from: number, to: number): string {
	const text = sourceOf(doc);
	const id = (index: number, assoc: number) => {
		const { item } = Y.createRelativePositionFromTypeIndex(text, index, assoc);
		if (!item) throw new Error("A block without characters has no address");
		return `${item.client.toString(36)}.${item.clock.toString(36)}`;
	};
	return `b${id(from, 0)}-${id(to, -1)}`;
}

export function placeAt(doc: Y.Doc, parsed: RichDocument, address: string): Place {
	const range = rangeOf(doc, address);
	if (!range) throw new DocumentError("address_not_found", `Nothing is left of the block ${address}. Read the document again.`, { address });
	return placeOfRange(parsed, range.from, range.to);
}

function rangeOf(doc: Y.Doc, address: string): { from: number; to: number } | undefined {
	const match = ADDRESS.exec(address);
	if (!match) throw new DocumentError("invalid_request", `"${address}" is not a block address. Addresses come from read.`, { address });
	const at = (client: string, clock: string, assoc: number) => {
		const item = { client: Number.parseInt(client, 36), clock: Number.parseInt(clock, 36) };
		if (Y.getState(doc.store, item.client) <= item.clock) return undefined;
		const position = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON({ item, assoc }), doc);
		return position?.type === sourceOf(doc) ? position.index : undefined;
	};
	const from = at(match[1], match[2], 0);
	const to = at(match[3], match[4], -1);
	return from === undefined || to === undefined || to <= from ? undefined : { from, to };
}

/** The smallest block or list item around a range, or the run of top-level blocks it covers. */
export function placeOfRange(parsed: RichDocument, from: number, to: number): Place {
	const { blocks } = parsed;
	let first = blocks.findIndex((block) => block.to >= from);
	if (first === -1) first = blocks.length - 1;
	let last = first;
	while (last + 1 < blocks.length && blocks[last + 1].from < to) last++;
	const block = blocks[first];
	if (!block) throw new DocumentError("address_not_found", "The document is empty");
	const top: Place = { from: block.from, to: blocks[last].to, kind: block.node.type.name, first, last };
	if (first !== last) return top;
	return innermost(top, block.from, block.info, block.node, from, to) ?? top;
}

type RichNode = RichDocument["doc"];

function innermost(top: Place, base: number, info: Info, node: RichNode, from: number, to: number): Place | undefined {
	const isList = node.type.name.endsWith("_list");
	for (const [index, child] of (info.children ?? []).entries()) {
		if (child.blank || from < base + child.from || to > base + child.to) continue;
		const inner = innermost(top, base, child, node.child(index), from, to);
		if (inner) return inner;
		// A top-level list with one item is the list; deeper down, only items have addresses.
		if (isList && !(info.from === 0 && from === base && to === base + info.to && top.to === to)) return itemPlace(top, base, info, node, index);
	}
	return undefined;
}

function itemPlace(top: Place, base: number, info: Info, list: RichNode, index: number): Place {
	const items = (info.children ?? []).map((item) => ({ from: base + item.from, to: base + item.to }));
	return { ...top, ...items[index], kind: "list_item", list: { items, index, count: items.length, tight: list.attrs.tight } };
}

/** The items of the outermost lists in a place, for a read of one list or item. */
export function itemsIn(parsed: RichDocument, place: Place): { from: number; to: number }[] {
	const block = parsed.blocks[place.first];
	const found: { from: number; to: number }[] = [];
	const visit = (info: Info, node: RichNode) => {
		for (const [index, child] of (info.children ?? []).entries()) {
			const range = { from: block.from + child.from, to: block.from + child.to };
			if (child.blank || range.to < place.from || range.from > place.to) continue;
			const isItem = node.type.name.endsWith("_list");
			if (isItem && range.from >= place.from && range.to <= place.to && !(range.from === place.from && place.kind === "list_item")) found.push(range);
			else visit(child, node.child(index));
		}
	};
	if (place.first === place.last) visit(block.info, block.node);
	return found;
}
