import { Fragment, type Node } from "prosemirror-model";
import { type Info, newlines, type TextInfo } from "./project.ts";
import { type Origin, type Part, Respelling, type Variant } from "./respell.ts";
import type { Keeper } from "./serialize.ts";

/** A node before the edit. Offsets of its `info` are relative to `base`. */
export interface Old {
	node: Node;
	info: Info;
	base: number;
	/** The block or item before it in the same container, when no empty paragraph is between them. */
	previous?: Old;
}

interface OldText extends Old {
	text: TextInfo;
	/** The spaces between the marker and the text, when the block is the first of a list item. */
	gap?: string;
}

type Found = { old: OldText; from: number; to: number } | { nodes: readonly Node[] };

/** What stands in front of a new line inside the containers around `offset`, read off the line that `offset` is on. */
export function prefixAt(source: string, offset: number): string {
	let lineStart = offset;
	while (lineStart > 0 && source[lineStart - 1] !== "\n" && source[lineStart - 1] !== "\r") lineStart--;
	return source
		.slice(lineStart, offset)
		.replace(/(?<=^|\s)\[[ xX]\] $/, "")
		.replace(/[^\s>]/g, " ");
}

/** Text whose further lines stood behind `from`, for a place where they stand behind `to`. */
function reline(text: string, from: string, to: string): string {
	if (from === to) return text;
	return text.replace(/(\r\n|\n|\r)([^\n\r]*)/g, (_whole, ending: string, line: string) => {
		let common = 0;
		while (common < from.length && line[common] === from[common]) common++;
		// `>a` and `> a` are the same: the space belongs to the mark.
		if (from.endsWith(">") && common === from.length && line[common] === " " && to.endsWith(" ")) common++;
		const rest = line.slice(common);
		return ending + (rest.trim() === "" ? to.trimEnd() + rest : to + rest);
	});
}

/** Whether nothing but blank lines is between two blocks, and no empty paragraph. */
function isNext(source: string, a: Old | undefined, b: Old): boolean {
	if (!a) return false;
	const between = source.slice(a.base + a.info.to, b.base + b.info.from);
	return /^[\s>]*$/.test(between) && newlines(between, 0, between.length) < 4;
}

function gapOf(source: string, from: number): { marker: string; gap: string } {
	const [, marker = "", spaces = ""] = /^([-*+]|\d{1,9}[.)])( *)/.exec(source.slice(from, from + 60)) ?? [];
	const isText = spaces.length <= 4 && !/^[\n\r]?$/.test(source.slice(from + marker.length + spaces.length, from + marker.length + spaces.length + 1));
	return { marker, gap: spaces !== "" && isText ? spaces : " " };
}

function textblocks(nodes: readonly Node[]): Node[] {
	const found: Node[] = [];
	const visit = (node: Node) => {
		if (node.isTextblock) found.push(node);
		else node.forEach(visit);
	};
	nodes.forEach(visit);
	return found;
}

/**
 * The source of blocks that are written again: whole blocks and list items that are the same in the edited document,
 * and the units of text that were neither typed nor deleted, wherever the edit has put them.
 */
export class Kept implements Keeper {
	/** The most marks that a text block has at the edit. */
	readonly marks: number;
	variant: Variant | undefined;
	private readonly saved: string[] = [];
	private readonly blocks = new Map<Node, Old>();
	private readonly texts: OldText[] = [];
	/** The list item that begins with this block. */
	private readonly items = new Map<Info, Old>();
	private readonly parts = new Map<Node, { olds: readonly OldText[]; found: readonly Found[]; parts: (prefix: string, flat: boolean) => Part[] }>();

	private readonly source: string;

	constructor(source: string, olds: readonly Old[], news: readonly Node[]) {
		this.source = source;
		for (const [index, old] of olds.entries()) this.visit({ ...old, previous: isNext(source, olds[index - 1], old) ? olds[index - 1] : undefined });
		this.align(textblocks(news));
		this.marks = Math.max(0, ...[...this.parts.values()].map(({ parts }) => new Respelling(parts("", false)).marks.length));
	}

	private visit(old: Old, gap?: string): void {
		const { node, info, base } = old;
		this.blocks.set(node, old);
		if (node.isTextblock) {
			if (info.text) this.texts.push({ ...old, text: info.text, gap });
			return;
		}
		const inner = node.type.name === "list_item" ? gapOf(this.source, base + info.from).gap : undefined;
		let previous: Old | undefined;
		node.forEach((child, _offset, index) => {
			const childInfo = info.children?.[index];
			const next = childInfo && !childInfo.blank ? { node: child, info: childInfo, base, previous } : undefined;
			if (next) this.visit(next, index === 0 ? inner : undefined);
			if (next && index === 0 && node.type.name === "list_item") this.items.set(next.info, old);
			previous = next;
		});
	}

	/** Finds the units of the old text in the new blocks: what both begin with, and what both end with. */
	private align(news: readonly Node[]): void {
		const olds = this.texts;
		if (olds.length === news.length) {
			for (const [index, node] of news.entries()) this.match([olds[index]], [node]);
		} else this.match(olds, news);
	}

	private match(olds: readonly OldText[], news: readonly Node[]): void {
		const inline = (nodes: readonly Node[]) => Fragment.from(nodes.flatMap((node) => node.content.content));
		const before = inline(olds.map((old) => old.node));
		const after = inline(news);
		const start = before.findDiffStart(after) ?? before.size;
		const end = Math.min(before.size - (before.findDiffEnd(after)?.a ?? 0), before.size - start, after.size - start);
		const shift = before.size - after.size;
		let at = 0;
		for (const node of news) {
			const from = at;
			const to = at + node.content.size;
			at = to;
			const ranges = [
				{ from, to: Math.min(to, start), shift: 0 },
				{ from: Math.max(from, start), to: Math.min(to, after.size - end), shift: undefined },
				{ from: Math.max(from, after.size - end, start), to, shift },
			].filter((range) => range.from < range.to);
			const found: Found[] = [];
			for (const range of ranges) {
				if (range.shift === undefined) {
					found.push({ nodes: node.cut(range.from - from, range.to - from).content.content });
					continue;
				}
				let origin = 0;
				for (const old of olds) {
					const low = Math.max(range.from + range.shift, origin);
					const high = Math.min(range.to + range.shift, origin + old.node.content.size);
					if (low < high) {
						if (old.node.type.spec.code) found.push({ nodes: old.node.cut(low - origin, high - origin).content.content });
						else found.push({ old, from: low - origin, to: high - origin });
					}
					origin += old.node.content.size;
				}
			}
			const used = found.flatMap((part) => ("old" in part ? [part.old] : []));
			// Text that is new as a whole is written as the old one was.
			if (used.length === 0 && olds.length === 1 && !olds[0].node.type.spec.code) {
				used.push(olds[0]);
				found.push({ old: olds[0], from: 0, to: 0 });
			}
			if (used.length === 0) continue;
			this.parts.set(node, {
				olds: used,
				found,
				parts: (prefix, flat) => {
					const origins = new Map(used.map((old) => [old, this.origin(old, prefix, flat)]));
					return found.flatMap((part): Part[] => {
						if ("nodes" in part) return [part];
						const origin = origins.get(part.old);
						return origin ? [{ origin, from: part.from, to: part.to }] : [];
					});
				},
			});
		}
	}

	/** `flat`: for a block that has one line only. */
	private origin({ node, text, base }: OldText, prefix: string, flat: boolean): Origin {
		const old = prefixAt(this.source, base + text.textFrom);
		return {
			node,
			text,
			slice: (from, to) => {
				const source = this.source.slice(base + from, base + to);
				if (!/[\n\r]/.test(source)) return source;
				return flat ? source.replace(/(?: {2,}|\\)(?:\r\n|\n|\r)[\s>]*/g, "<br>").replace(/[ \t]*(?:\r\n|\n|\r)[\s>]*/g, " ") : reline(source, old, prefix);
			},
		};
	}

	/** Keeps text out of the way of what is still done to the lines around it. */
	private save(text: string): string {
		this.saved.push(text);
		return `\ue002${this.saved.length - 1}\ue003`;
	}

	expand(text: string): string {
		return text.replace(/\ue002(\d+)\ue003/g, (whole, index: string) => this.saved[Number(index)] ?? whole);
	}

	block(node: Node, prefix: string): string | undefined {
		const old = this.blocks.get(node);
		if (!old) return undefined;
		const from = old.base + old.info.from;
		return this.save(reline(this.source.slice(from, old.base + old.info.to), prefixAt(this.source, from), prefix));
	}

	between(a: Node, b: Node, prefix: string): string | undefined {
		const before = this.edge(a, 1);
		const after = this.edge(b, -1);
		if (!before || !after?.previous || after.previous.info !== before.info) return undefined;
		const from = after.base + after.info.from;
		// The last line goes on, so its prefix is needed as a whole.
		return this.save(reline(`${this.source.slice(before.base + before.info.to, from)}.`, prefixAt(this.source, from), prefix).slice(0, -1));
	}

	/** The old block whose end, or start, is that of this one. */
	private edge(node: Node, side: -1 | 1): Old | undefined {
		const same = this.blocks.get(node);
		if (same) return same;
		if (!node.isTextblock) {
			// An item is told by the block it begins with; its end may have moved.
			const first = side < 0 && node.type.name === "list_item" ? node.firstChild : undefined;
			const old = first ? this.edge(first, side) : undefined;
			return old && this.items.get(old.info);
		}
		const parts = this.parts.get(node)?.found ?? [];
		const part = side < 0 ? parts[0] : parts[parts.length - 1];
		if (!part || "nodes" in part) return undefined;
		return side < 0 ? (part.from === 0 ? part.old : undefined) : part.to === part.old.node.content.size ? part.old : undefined;
	}

	item(item: Node, marker: string, prefix: string): string | undefined {
		const old = this.blocks.get(item);
		if (!old) return undefined;
		const from = old.base + old.info.from;
		const { marker: before, gap } = gapOf(this.source, from);
		const inside = (outside: string, width: number) => outside + " ".repeat(width + gap.length);
		const rest = this.source.slice(from + before.length, old.base + old.info.to);
		return this.save(marker + reline(rest, inside(prefixAt(this.source, from), before.length), inside(prefix, marker.length)));
	}

	gap(item: Node): string {
		const first = item.firstChild;
		const old = first && (this.parts.get(first)?.olds[0] ?? this.texts.find((text) => text.node === first));
		return old?.gap ?? " ";
	}

	heading(node: Node, prefix: string): [string, string] | undefined {
		const old = this.parts.get(node)?.olds[0];
		if (!old?.node.hasMarkup(node.type, node.attrs)) return undefined;
		const { info, text, base } = old;
		const tail = this.source.slice(base + text.textTo, base + info.to);
		return [this.save(this.source.slice(base + info.from, base + text.textFrom)), this.save(reline(tail, prefixAt(this.source, base + info.from), prefix))];
	}

	inline(node: Node, place: { line: boolean; cell: boolean }, prefix: string): string | undefined {
		const found = this.parts.get(node);
		if (!found || !this.variant) return undefined;
		// A heading with a line below it may have several.
		const isUnderlined = node.type.name === "heading" && /[\n\r]/.test(this.expand(this.heading(node, prefix)?.[1] ?? ""));
		return this.save(new Respelling(found.parts(prefix, place.line && !isUnderlined)).write(this.variant, { ...place, prefix }));
	}
}
