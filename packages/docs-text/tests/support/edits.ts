import type { Node } from "prosemirror-model";
import { EditorState, type Transaction } from "prosemirror-state";
import { canJoin, canSplit, findWrapping, liftTarget } from "prosemirror-transform";
import { schema } from "../../src/rich/index.ts";
import type { random } from "./corpus.ts";

const WORDS = ["a", " ", "word", "中文，", "。", "*", "**", "_x_", "`", "[", "](", "#", "- ", "1. ", "|", "$", "\\", "<b>", "&amp;", "~~", "!", "https://a.b/c", "é", "🙂", ":", "> "];

function textPositions(doc: Node): { pos: number; node: Node }[] {
	const found: { pos: number; node: Node }[] = [];
	doc.descendants((node, pos) => {
		if (node.isTextblock) found.push({ pos: pos + 1, node });
	});
	return found;
}

/** One random edit of the kind an editor makes. Returns its name and the transaction, or undefined when it does not apply. */
export function randomEdit(doc: Node, rng: ReturnType<typeof random>, plain = false): { name: string; tr: Transaction } | undefined {
	const { tr } = EditorState.create({ doc });
	const blocks = textPositions(doc);
	if (blocks.length === 0) return undefined;
	const { pos, node } = rng.pick(blocks);
	const at = pos + rng.int(node.content.size + 1);
	const to = Math.min(pos + node.content.size, at + rng.int(12));
	const word = plain ? rng.pick(["a", " ", "word", "中文，", "。"]) : rng.pick(WORDS);
	const kind = rng.pick(["type", "type", "type", "delete", "mark", "split", "join", "replace", "wrap", "lift", "remove", "move", "break", "insert"]);
	const $at = doc.resolve(at);
	switch (kind) {
		case "type":
			return { name: `type ${JSON.stringify(word)} at ${at}`, tr: tr.insertText(word, at) };
		case "replace":
			return { name: `replace ${at}-${to}`, tr: tr.insertText(word, at, to) };
		case "delete":
			return at === to ? undefined : { name: `delete ${at}-${to}`, tr: tr.delete(at, to) };
		case "mark": {
			const mark = schema.marks[rng.pick(["strong", "em", "strike", "code"] as const)].create();
			if (node.type.spec.code || at === to) return undefined;
			return {
				name: `mark ${mark.type.name} ${at}-${to}`,
				tr: doc.rangeHasMark(at, to, mark.type) ? tr.removeMark(at, to, mark.type) : tr.addMark(at, to, mark),
			};
		}
		case "split": {
			if (node.type.spec.code || node.type.spec.tableRole) return undefined;
			const depth = $at.node(-1).type.name === "list_item" && $at.index(-1) === 0 ? 2 : 1;
			return canSplit(doc, at, depth) ? { name: `split ${at} ${depth}`, tr: tr.split(at, depth) } : undefined;
		}
		case "join": {
			const before = $at.before($at.depth);
			return node.type.spec.tableRole === undefined && canJoin(doc, before) ? { name: `join ${before}`, tr: tr.join(before) } : undefined;
		}
		case "wrap": {
			const range = $at.blockRange();
			const wrapping = range && findWrapping(range, schema.nodes[rng.pick(["blockquote", "bullet_list", "ordered_list"] as const)]);
			return range && wrapping ? { name: `wrap ${at} ${wrapping.map((w) => w.type.name)}`, tr: tr.wrap(range, wrapping) } : undefined;
		}
		case "lift": {
			const range = $at.blockRange();
			const target = range && liftTarget(range);
			return range && target !== null && target !== undefined ? { name: `lift ${at} to ${target}`, tr: tr.lift(range, target) } : undefined;
		}
		case "remove": {
			if (doc.childCount < 2) return undefined;
			const index = $at.index(0);
			return { name: `remove block ${index}`, tr: tr.delete($at.before(1), $at.after(1)) };
		}
		case "move": {
			const index = $at.index(0);
			if (index === 0 || doc.child(0).attrs.kind === "front-matter") return undefined;
			const block = doc.child(index);
			tr.delete($at.before(1), $at.after(1));
			return { name: `move block ${index}`, tr: tr.insert(0, block) };
		}
		case "break":
			if (node.type.spec.code) return undefined;
			return { name: `break ${at}`, tr: tr.insert(at, schema.nodes.hard_break.create()) };
		default: {
			const block = rng.pick([
				schema.nodes.divider.create(),
				schema.nodes.paragraph.create(),
				schema.nodes.code_block.create({ info: "ts" }, schema.text("let a = 1;\n\nb")),
				schema.nodes.bullet_list.create(null, [schema.nodes.list_item.create({ checked: false }, schema.nodes.paragraph.create())]),
			]);
			return { name: `insert ${block.type.name}`, tr: tr.insert($at.after(1), block) };
		}
	}
}
