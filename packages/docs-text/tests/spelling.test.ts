import type { Nodes } from "mdast";
import type { Node } from "prosemirror-model";
import { EditorState, type Transaction } from "prosemirror-state";
import { canSplit } from "prosemirror-transform";
import { describe, expect, it } from "vitest";
import { outerChange } from "../src/index.ts";
import { parse, span } from "../src/parse.ts";
import { RichDocument, schema, writeEdit } from "../src/rich/index.ts";
import { corpus, fixture, random, seedOf } from "./support/corpus.ts";
import { FORCED, FORCED_SHAPES, SOURCES } from "./support/spellings.ts";

const MARKS = new Set(["strong", "emphasis", "delete", "link", "linkReference", "inlineCode"]);

function marksOf(source: string): { from: number; to: number }[] {
	const found: { from: number; to: number }[] = [];
	const visit = (node: Nodes) => {
		if (MARKS.has(node.type)) found.push(span(node));
		if ("children" in node) for (const child of node.children) visit(child);
	};
	visit(parse(source));
	return found;
}

interface Edit {
	name: string;
	/** The places in the document between which something changes. */
	from: number;
	to: number;
	tr: Transaction;
}

/** A letter typed and a letter deleted at `pos`, and Enter there: it splits the item when it is pressed in the first block of one. */
function* editsAt(doc: Node, pos: number): Generator<Edit> {
	const { tr } = EditorState.create({ doc });
	const $pos = doc.resolve(pos);
	const { parent } = $pos;
	const isEnd = $pos.parentOffset === parent.content.size;
	yield { name: `type at ${pos}`, from: pos, to: pos, tr: EditorState.create({ doc }).tr.insertText("q", pos) };
	if (!isEnd) yield { name: `delete at ${pos}`, from: pos, to: pos + 1, tr: EditorState.create({ doc }).tr.delete(pos, pos + 1) };
	if (parent.type.spec.code || parent.type.spec.tableRole) return;
	const item = $pos.node(-1).type === schema.nodes.list_item && $pos.index(-1) === 0 ? $pos.node(-1) : undefined;
	const type = isEnd && parent.type === schema.nodes.heading ? { type: schema.nodes.paragraph } : { type: parent.type, attrs: parent.attrs };
	const types = item ? [{ type: item.type, attrs: { checked: item.attrs.checked === null ? null : false } }, type] : [type];
	if (canSplit(doc, pos, types.length, types)) yield { name: `split at ${pos}`, from: pos, to: pos, tr: tr.split(pos, types.length, types) };
}

/** What a selection from the end of one block of text to the start of the next leaves when it is deleted, for every two of them. */
function* joinsOf(doc: Node): Generator<Edit> {
	const texts: { from: number; to: number }[] = [];
	doc.descendants((node, pos) => {
		if (node.isTextblock && !node.type.spec.code && !node.type.spec.tableRole) texts.push({ from: pos + 1, to: pos + 1 + node.content.size });
		return !node.isTextblock;
	});
	for (const [index, { from: to }] of texts.entries()) {
		const from = texts[index - 1]?.to;
		if (from === undefined || to - from > 8) continue;
		yield { name: `join ${from} to ${to}`, from, to, tr: EditorState.create({ doc }).tr.delete(from, to) };
	}
}

/** Whether `pos` is at the start of the first item of a list that is directly below a paragraph, without a blank line. `head` is the source up to the item's text. */
function startsListBelowParagraph(doc: Node, pos: number, head: string): boolean {
	const $pos = doc.resolve(pos);
	if ($pos.depth < 3 || $pos.parentOffset > 0 || $pos.index(-1) > 0 || $pos.index(-2) > 0 || $pos.index(-3) === 0) return false;
	const isItem = $pos.node(-1).type === schema.nodes.list_item && $pos.node(-3).child($pos.index(-3) - 1).type === schema.nodes.paragraph;
	return isItem && /[^\s>][^\n]*\n[ \t>]*(?:[-+*]|\d+[.)])[ \t]+$/.test(head);
}

/** Makes the edit, and says what of the source changed when that is more than the edit touches. */
function beyond(rich: RichDocument, marks: readonly { from: number; to: number }[], edit: Edit): string | undefined {
	const written = writeEdit(rich, edit.tr.doc);
	if (!written) throw new Error("nothing was written");
	const { source } = rich;
	const now = written.next.source;
	// From the character before the edit to the one after it, with the marks that begin or end there and the one around.
	let from = rich.toSource(edit.from, -1);
	let to = rich.toSource(edit.to, 1);
	if ([edit.from, edit.to].some((pos) => rich.doc.resolve(pos).parent.content.size === 0)) {
		// An empty paragraph is some of the blank lines around it.
		while (/[\s>]/.test(source[from - 1] ?? "")) from--;
		while (/[\s>]/.test(source[to] ?? "")) to++;
	}
	const around = marks.filter((mark) => mark.from <= from && mark.to >= to).sort((a, b) => a.to - a.from - (b.to - b.from))[0];
	// A split goes through all marks around it.
	const isThrough = (mark: { from: number; to: number }) => mark === around || (edit.name.startsWith("split") && mark.from <= from && mark.to >= to);
	const touched = marks.filter((mark) => isThrough(mark) || (mark.from >= from && mark.from <= to) || (mark.to >= from && mark.to <= to));
	const least = Math.min(from, ...touched.map((mark) => mark.from));
	const most = Math.max(to, ...touched.map((mark) => mark.to));
	const [head, tail] = [source.slice(0, least), source.slice(most)];
	const isLocal = now.length >= least + tail.length && now.startsWith(head) && now.endsWith(tail);
	if (isLocal && written.exact) return undefined;
	// The numbers of the items behind it.
	const unnumbered = (text: string) => text.replace(/^([\s>]*)\d+(?=[.)])/gm, "$1#");
	if (written.exact && now.startsWith(head) && unnumbered(now).endsWith(unnumbered(tail))) return "renumbers";
	if (written.exact && now.startsWith(head) && tail.startsWith(" ") && unnumbered(now).endsWith(unnumbered(`&#32;${tail.slice(1)}`))) return "encodes the space";
	const line = head.lastIndexOf("\n") + 1;
	const parted = `${head.slice(0, line)}\n${head.slice(line)}`;
	if (written.exact && edit.name.startsWith("split") && now.startsWith(parted) && unnumbered(now).endsWith(unnumbered(tail)) && startsListBelowParagraph(rich.doc, edit.from, head))
		return "parts the list from the paragraph";
	// The block that the text comes from is gone, so what was in it stands in other lines. Its words, marks, and links are as they were.
	const unmarked = (text: string) => text.replace(/^[ \t>]*[-+*.)](?=[ \n])|(?<=^[ \t>]*\d+)[.)]/gm, "#");
	const words = (text: string) => text.replace(/^[ \t>]*(?:#+ |(?:[-+*]|\d+[.)])(?: +|$))*/gm, "").replace(/\s+/g, " ");
	if (written.exact && edit.name.startsWith("join") && unmarked(now).startsWith(unmarked(head)) && words(now).trimEnd().endsWith(words(tail).trim())) return "moves lines";
	const change = outerChange(source, now);
	return `${written.exact ? "" : "not exact: "}${JSON.stringify(source.slice(change.from, change.to))} -> ${JSON.stringify(change.insert)}`;
}

describe("an edit of a real file", () => {
	it("changes only what it touches", () => {
		const wide: string[] = [];
		let edits = 0;
		for (const { path, source } of corpus().filter((file) => file.source.length < 30_000)) {
			const rng = random(seedOf(path));
			const rich = RichDocument.parse(source);
			const marks = marksOf(source);
			const places: number[] = [];
			rich.doc.descendants((node, pos) => {
				if (node.isText) for (let i = 0; i < node.nodeSize; i++) places.push(pos + i);
			});
			const joins = [...joinsOf(rich.doc)];
			for (let i = 0; i < 46 && places.length > 0; i++) {
				for (const edit of [...editsAt(rich.doc, rng.pick(places)), ...(joins.length > 0 ? [rng.pick(joins)] : [])]) {
					edits++;
					const change = beyond(rich, marks, edit);
					if (change && !FORCED_SHAPES.some(({ shape }) => shape.test(`${edit.name}: ${change}`))) wide.push(`${path} ${edit.name}: ${change}`);
				}
			}
		}
		expect(edits).toBeGreaterThan(4_800);
		expect(wide).toEqual([]);
	}, 120_000);

	for (const { path, pos, change, before, after } of [
		{ path: "herder-skill.md", pos: 1828, change: "parts the list from the paragraph", before: /`\)\.\n {3}- Disjoint/, after: "`).\n\n   - \n   - Disjoint" },
		{ path: "improve-license.md", pos: 677, change: '"" -> "\\n&#32;"', before: /OR\nIMPLIED/, after: "OR\n\n&#32;IMPLIED" },
		{
			path: "compatibility.md",
			pos: 2978,
			change: "parts the list from the paragraph",
			before: /\n {2}1\. (\*\*Expand .*\n) {2}2\. (.*\n) {2}3\. /,
			after: "\n\n  1. \n  2. $1  3. $2  4. ",
		},
	]) {
		it(`splits ${path} at ${pos} with no more than Markdown needs`, () => {
			const source = fixture(path);
			const rich = RichDocument.parse(source);
			const split = [...editsAt(rich.doc, pos)].find((edit) => edit.name === `split at ${pos}`);
			if (!split) throw new Error("no split");
			expect(source.match(before)).not.toBeNull();
			expect(writeEdit(rich, split.tr.doc)?.next.source).toBe(source.replace(before, after));
			expect(beyond(rich, marksOf(source), split)).toBe(change);
			expect(FORCED_SHAPES.filter(({ shape }) => shape.test(`${split.name}: ${change}`))).toHaveLength(1);
		});
	}
});

describe("a letter typed or deleted and a split at every place, and a join of every two blocks", () => {
	for (const [name, source] of Object.entries(SOURCES)) {
		it(`change only what they touch: ${name}`, () => {
			const rich = RichDocument.parse(source);
			const marks = marksOf(source);
			const edits = [...joinsOf(rich.doc)];
			rich.doc.descendants((node, pos) => {
				if (node.isTextblock) for (let at = pos + 1; at <= pos + 1 + node.content.size; at++) edits.push(...editsAt(rich.doc, at));
			});
			const wide: Record<string, string> = {};
			for (const edit of edits) {
				const change = beyond(rich, marks, edit);
				if (change) wide[edit.name] = change;
			}
			expect(wide).toEqual(Object.fromEntries((FORCED[name] ?? []).flatMap(({ at, change }) => at.map((place) => [place, change]))));
		});
	}
});
