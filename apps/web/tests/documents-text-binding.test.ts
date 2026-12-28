import { sourceOf, textModule, writeSource } from "@pika/docs-text";
import type { DocumentSession } from "@pika/documents";
import { EditorState, TextSelection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { RichBinding } from "../src/documents/modes/text/binding";

const localOrigin = { kind: "local" } as const;
const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const run of cleanup.splice(0)) run();
});

function setup(source: string) {
	const doc = new Y.Doc();
	textModule.initialize(doc, { title: "", source });
	const errors: unknown[] = [];
	const binding = new RichBinding({ doc, localOrigin } as unknown as DocumentSession, (error) => errors.push(error));
	const place = document.body.appendChild(document.createElement("div"));
	const view: EditorView = new EditorView(place, {
		state: EditorState.create({ doc: binding.rich.doc }),
		dispatchTransaction: (tr) => binding.dispatch(view, tr),
	});
	const detach = binding.attach(view);
	cleanup.push(() => {
		detach();
		view.destroy();
		place.remove();
	});
	const text = () => sourceOf(doc).toString();
	const find = (needle: string) => {
		let found = -1;
		view.state.doc.descendants((node, pos) => {
			if (found < 0 && node.isText && node.text?.includes(needle)) found = pos + node.text.indexOf(needle);
		});
		if (found < 0) throw new Error(`no ${needle} in ${view.state.doc}`);
		return found;
	};
	const caret = (pos: number) => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));
	const remote = (from: string, to: string) => {
		const at = text().indexOf(from);
		if (at < 0) throw new Error(`no ${from}`);
		doc.transact(() => writeSource(doc, at, at + from.length, to), { kind: "remote" });
	};
	return { doc, view, binding, text, find, caret, remote, errors };
}
const type = (view: EditorView, text: string) => view.dispatch(view.state.tr.insertText(text));

describe("the rich view and the source", () => {
	it("writes typing to the source and shows remote edits around the caret", () => {
		const { view, text, find, caret, remote, errors } = setup("One two.\n\nThree **four**.\n");
		caret(find("Three") + 5);
		type(view, "!");
		expect(text()).toBe("One two.\n\nThree! **four**.\n");
		remote("One", "Zero and one");
		type(view, "?");
		expect(text()).toBe("Zero and one two.\n\nThree!? **four**.\n");
		expect(view.state.doc.textContent).toBe("Zero and one two.Three!? four.");
		expect(errors).toEqual([]);
	});

	for (const [where, source, needle] of [
		["a paragraph", "你好世界\n", "世界"],
		["the end of bold text", "a **你好** b\n", " b"],
		["a table cell", "| a | b |\n| - | - |\n| 你好 | x |\n", "好"],
		["a list item", "- 你好\n- b\n", "好"],
	] as const) {
		it(`holds remote edits back during a composition in ${where}`, async () => {
			const { view, text, find, caret, remote, errors } = setup(`Top.\n\n${source}\nEnd.\n`);
			caret(find(needle));
			view.dom.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
			expect(view.composing).toBe(true);
			type(view, "zhong");
			remote("Top", "A new top");
			remote("End", "The end");
			const shown = view.state.doc.textContent;
			expect(shown).not.toContain("new");
			const at = view.state.selection.head;
			view.dispatch(view.state.tr.insertText("中文", at - 5, at));
			view.dom.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "中文" }));
			await new Promise((resolve) => setTimeout(resolve, 200));
			expect(view.composing).toBe(false);
			expect(view.state.doc.textContent).toBe(shown.replace("zhong", "中文").replace("Top", "A new top").replace("End", "The end"));
			expect(text()).toContain("A new top.");
			expect(text()).toContain("The end.");
			expect(text().split("中文")).toHaveLength(2);
			expect(text()).not.toContain("zhong");
			type(view, "字");
			expect(view.state.doc.textContent).toContain("中文字");
			expect(errors).toEqual([]);
		});
	}
});
