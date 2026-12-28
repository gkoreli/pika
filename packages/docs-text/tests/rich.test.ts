import { EditorState } from "prosemirror-state";
import { findWrapping, liftTarget } from "prosemirror-transform";
import { describe, expect, it } from "vitest";
import { RichDocument, sameContent, schema, toMarkdown, writeEdit } from "../src/rich/index.ts";
import { corpus, random, seedOf } from "./support/corpus.ts";
import { randomEdit } from "./support/edits.ts";

const files = corpus();

describe("real Markdown files", () => {
	it("are read without a block that falls back to its source", () => {
		expect(files.length).toBeGreaterThan(30);
		for (const { path, source } of files) {
			const { doc } = RichDocument.parse(source);
			doc.check();
			const unmapped: string[] = [];
			doc.descendants((node) => {
				if (node.attrs.kind === "unmapped") unmapped.push(node.attrs.source);
			});
			expect(unmapped, path).toEqual([]);
		}
	});

	it("map every character of text to the same character of the source", () => {
		for (const { path, source } of files) {
			const rich = RichDocument.parse(source);
			let checked = 0;
			rich.doc.descendants((node, pos) => {
				if (!node.isText || checked > 3_000) return;
				for (let i = 0; i < node.nodeSize; i += 7) {
					checked++;
					const from = rich.toSource(pos + i, 1);
					const char = node.text?.[i] ?? "";
					const written = source.slice(from, rich.toSource(pos + i + 1, -1));
					if (char !== " " && !written.startsWith("&")) expect(written.length > 1 ? written.replace(/^\\/, "")[0] : written, `${path} at ${from}`).toBe(char);
					expect(rich.toPos(from, 1), `${path} at ${from}`).toBe(pos + i);
				}
			});
		}
	});

	it("survive being written from nothing but the rich document", () => {
		for (const { path, source } of files.filter((file) => file.source.length < 60_000)) {
			const { doc } = RichDocument.parse(source);
			const again = RichDocument.parse(toMarkdown(doc)).doc;
			expect(again.textContent, path).toBe(doc.textContent);
			expect(again.childCount, path).toBe(doc.childCount);
		}
	});
});

describe("random edits of real files", () => {
	const small = files.filter((file) => file.source.length < 16_000);

	it("say the same in the source, and leave the other blocks byte for byte", () => {
		let edits = 0;
		for (const { path, source, run } of small.flatMap((file) => Array.from({ length: 8 }, (_, run) => ({ ...file, run })))) {
			const rng = random(seedOf(`${path} ${run}`));
			let rich = RichDocument.parse(source);
			for (let step = 0; step < 4; step++) {
				const edit = randomEdit(rich.doc, rng);
				if (!edit?.tr.docChanged) continue;
				const label = `${path} run ${run} step ${step}: ${edit.name}`;
				const written = writeEdit(rich, edit.tr.doc);
				if (!written) continue;
				edits++;
				const { next, change } = written;
				expect(next.source, label).toBe(rich.source.slice(0, change.from) + change.insert + rich.source.slice(change.to));
				expect(sameContent(RichDocument.parse(next.source).doc, next.doc), `${label}: parsed in part and as a whole`).toBe(true);
				// Lists that end up next to each other become one; everything else is said exactly.
				if (!written.exact) expect(next.doc.textContent, label).toBe(edit.tr.doc.textContent);
				if (/^(type|replace|delete|split|break)/.test(edit.name)) expect(written.exact, label).toBe(true);
				const touched = rich.blocks.filter((block) => block.from <= change.to && block.to >= change.from).length;
				if (/^(type|replace|delete|mark)/.test(edit.name)) expect(touched, label).toBeLessThanOrEqual(2);
				rich = next;
			}
		}
		expect(edits).toBeGreaterThan(530);
	}, 120_000);
});

describe("one edit", () => {
	function edit(source: string, change: (state: EditorState) => EditorState["tr"]): string {
		const rich = RichDocument.parse(source);
		return writeEdit(rich, change(EditorState.create({ doc: rich.doc })).doc)?.next.source ?? source;
	}
	const at = (state: EditorState, needle: string) => {
		let found = -1;
		state.doc.descendants((node, pos) => {
			if (found < 0 && node.isText && node.text?.includes(needle)) found = pos + node.text.indexOf(needle);
		});
		if (found < 0) throw new Error(`no ${needle}`);
		return found;
	};

	it("keeps how a paragraph was written", () => {
		const source = "Hard *wrapped*\ntext with __odd__ &amp; marks\\*.\n";
		expect(edit(source, (s) => s.tr.insertText("l", at(s, "odd") + 1))).toBe(source.replace("odd", "oldd"));
	});
	it("changes the form of the link whose text is its target, and of no other", () => {
		const source = 'See [a link][ref] and [ref] and <http://x.y>.\n\n[ref]: http://e.com  "T"\n';
		const type = (needle: string, offset: number) => edit(source, (s) => s.tr.insertText("q", at(s, needle) + offset));
		for (const i of [1, 2]) expect(type("ref", i)).toBe(source.replace(" [ref] and", ` [${"ref".slice(0, i)}q${"ref".slice(i)}][ref] and`));
		const url = "http://x.y";
		for (let i = 1; i < url.length; i++) expect(type(url, i)).toBe(source.replace(`<${url}>`, `[${url.slice(0, i)}q${url.slice(i)}](${url})`));
	});
	it("gives emphasis another delimiter only where a letter now stands beside it", () => {
		const source = "Title\n=====\n\nSub\n---\n\n***\n\n__bold__ _em_ *em* `code`\n";
		const space = (s: EditorState) => at(s, "bold") + 4;
		expect(edit(source, (s) => s.tr.insert(space(s) + 1, schema.text("q")))).toBe(source.replace("_em_", "q*em*"));
		expect(edit(source, (s) => s.tr.insert(space(s), schema.text("q")))).toBe(source.replace("__bold__", "**bold**q"));
		expect(edit(source, (s) => s.tr.delete(space(s) + 1, space(s) + 3))).toBe(source.replace("_em_", ""));
	});
	it("keeps the delimiters of a mark whose text is written again", () => {
		const source = "x __[ref]__ _**a b**_ y\n\n[ref]: /u\n";
		expect(edit(source, (s) => s.tr.insertText("q", at(s, "ref") + 1))).toBe(source.replace("[ref]__", "[rqef][ref]__"));
		expect(edit(source, (s) => s.tr.delete(at(s, "a b") + 2, at(s, "a b") + 3))).toBe(source.replace("a b**_", "a**_ "));
	});
	it("keeps the blank lines at the start of a file, and those around a paragraph that begins between them", () => {
		for (const blanks of ["\n", "\n\n", "\n\n\n", "\n\n\n\n\n"]) {
			const source = `${blanks}Start after blanks.\n\n\n`;
			expect(edit(source, (s) => s.tr.insertText("q", at(s, "Start")))).toBe(source.replace("Start", "qStart"));
		}
		expect(edit("\n\n\nStart\n", (s) => s.tr.insertText("q", 1))).toBe("\nq\n\nStart\n");
		expect(edit("\n\nStart\n", (s) => s.tr.insertText("q", 1))).toBe("q\n\nStart\n");
		expect(edit("> a\n>\n>\n>\n> b\n", (s) => s.tr.insertText("q", at(s, "a") + 3))).toBe("> a\n>\n> q\n>\n> b\n");
	});
	it("adds the pipes that a cell needs, and leaves the other rows", () => {
		const source = "a|b\n-|-\n__c__\n";
		expect(edit(source, (s) => s.tr.insertText("q", at(s, "c") + 3))).toBe("a|b\n-|-\n__c__ | q\n");
		expect(edit(source, (s) => s.tr.delete(at(s, "a"), at(s, "a") + 1))).toBe("||b\n-|-\n__c__\n");
		expect(edit(source, (s) => s.tr.delete(at(s, "b"), at(s, "b") + 1))).toBe("a| |\n-|-\n__c__\n");
	});
	it("keeps the line endings of a paragraph when the first word of a line goes", () => {
		expect(edit("one\nb two __x__\n", (s) => s.tr.delete(at(s, "b two"), at(s, "b two") + 1))).toBe("one \ntwo __x__\n");
	});
	it("splits and joins with the source of both sides, and with the delimiters of the mark it goes through", () => {
		const source = "__a b__ _c_ d\n";
		expect(edit(source, (s) => s.tr.split(at(s, "a b") + 1))).toBe("__a__\n\n&#32;__b__ _c_ d\n");
		expect(edit(source, (s) => s.tr.split(at(s, "a b") + 2))).toBe("__a__ \n\n__b__ _c_ d\n");
		expect(edit("__a__\n\n__b__ _c_\n", (s) => s.tr.join(3))).toBe("__ab__ _c_\n");
		expect(edit("+   __a b__\n+   _c_\n", (s) => s.tr.split(at(s, "a b") + 2, 2))).toBe("+   __a__ \n+   __b__\n+   _c_\n");
		expect(edit("9) __a__ b\n10) _c_\n    d\n", (s) => s.tr.split(at(s, " b") + 1, 2))).toBe("9) __a__ \n10) b\n11) _c_\n    d\n");
		expect(edit("Ti _tle_\n===\n\nx\n", (s) => s.tr.split(at(s, "tle") + 1))).toBe("Ti _t_\n===\n\n_le_\n===\n\nx\n");
		expect(edit("## T\ntext __b__ c\n", (s) => s.tr.split(at(s, "text") + 2))).toBe("## T\nte\n\nxt __b__ c\n");
	});
	it("is as it was after Enter and Backspace", () => {
		const source = "x __a b__ _c_ [r] <http://x.y> d\\\n__e__\n\n[r]: /u\n";
		const first = RichDocument.parse(source);
		for (let i = 2; i < first.doc.child(0).content.size; i++) {
			const split = writeEdit(first, EditorState.create({ doc: first.doc }).tr.split(i).doc)?.next ?? first;
			const joined = writeEdit(split, EditorState.create({ doc: split.doc }).tr.join(i + 1).doc)?.next.source;
			// The text of `[r]` and `<http://x.y>` was their target, which the split had to write out.
			expect(joined?.replaceAll("[r][r]", "[r]").replace("[http://x.y](http://x.y)", "<http://x.y>").replace("<br>\n", "\\\n"), `${i}`).toBe(source);
		}
	});
	it("changes the type of a block and keeps its text", () => {
		const text = "__a__ _b_ [r]\nc &copy;";
		const refs = "\n\n[r]: /u\n";
		const type = (from: string, name: "heading" | "paragraph", attrs?: { level: number }) =>
			edit(from + refs, (s) => s.tr.setBlockType(1, 2, schema.nodes[name], attrs));
		expect(type(text, "heading", { level: 2 })).toBe(`## ${text.replace("\n", " ")}${refs}`);
		expect(type("## __a__ _b_ ##", "paragraph")).toBe(`__a__ _b_${refs}`);
		expect(type(`${text}\n===`, "paragraph")).toBe(text + refs);
		const wrap = (name: "blockquote" | "bullet_list") =>
			edit(text + refs, (s) => {
				const range = s.doc.resolve(1).blockRange();
				const wrapping = range && findWrapping(range, schema.nodes[name]);
				return range && wrapping ? s.tr.wrap(range, wrapping) : s.tr;
			});
		expect(wrap("blockquote")).toBe(`> ${text.replace("\n", "\n> ")}${refs}`);
		expect(wrap("bullet_list")).toBe(`- ${text.replace("\n", "\n  ")}${refs}`);
		const lift = (source: string, needle: string) =>
			edit(source, (s) => {
				const range = s.doc.resolve(at(s, needle)).blockRange();
				const target = range && liftTarget(range);
				return range && typeof target === "number" ? s.tr.lift(range, target) : s.tr;
			});
		expect(lift(`> ${text.replace("\n", "\n> ")}${refs}`, "a")).toBe(text + refs);
		expect(lift("+   __a__\n+   _b_\n    c\n", "a")).toBe("__a__\n\n+   _b_\n    c\n");
	});
	it("sets a mark on several blocks and keeps the rest of them", () => {
		const bold = (source: string, from: string, to: string) => edit(source, (s) => s.tr.addMark(at(s, from), at(s, to) + to.length, schema.marks.strong.create()));
		expect(bold("__a__ _b_ x\n\n+   c\n+   d _e_\n", "x", "d")).toBe("__a__ _b_ **x**\n\n+   **c**\n+   **d** _e_\n");
		expect(bold("a|b _c_\n-|-\n__d__|_e_\n", "a", "b")).toBe("**a**|**b** _c_\n-|-\n__d__|_e_\n");
	});
	it("writes an encoded letter as itself again when a space or a line comes before it", () => {
		const source = "**bar:**&#87;hile __x__\n";
		const mark = (s: EditorState) => at(s, "bar:") + 4;
		expect(edit(source, (s) => s.tr.insert(mark(s), schema.text(" ")))).toBe("**bar:** While __x__\n");
		expect(edit(source, (s) => s.tr.split(mark(s)))).toBe("**bar:**\n\nWhile __x__\n");
		expect(edit(source, (s) => s.tr.insert(mark(s), schema.text("q")))).toBe("**bar:**&#113;While __x__\n");
	});
	it("neither loses nor adds words where Markdown cannot say what was made", () => {
		const text = (source: string, change: (state: EditorState) => EditorState["tr"]) => {
			const rich = RichDocument.parse(source);
			const { doc } = change(EditorState.create({ doc: rich.doc }));
			const written = writeEdit(rich, doc);
			expect(written?.next.doc.textContent).toBe(doc.textContent);
			return written?.next.source;
		};
		// A task that begins with a list.
		const list = (s: EditorState) => {
			const range = s.doc.resolve(3).blockRange();
			const wrapping = range && findWrapping(range, schema.nodes.ordered_list);
			return range && wrapping ? s.tr.wrap(range, wrapping) : s.tr;
		};
		expect(text("- [ ] __a__\n", list)).toBe("- [ ] \n\n  1. __a__\n");
		expect(text("## Scope and more\n", (s) => s.tr.insertText("#", at(s, "more"), at(s, "more") + 4))).toBe("## Scope and \\#\n");
		expect(text("by [improve](u) at it\n", (s) => s.tr.addMark(at(s, "improve") + 6, at(s, " it"), schema.marks.strong.create()))).toBe("by [improv**e**](u) **at** it\n");
		// Code cannot hold a line break.
		expect(text("a<br>b\n", (s) => s.tr.addMark(1, 4, schema.marks.code.create()))).toBe("`a`<br>`b`\n");
	});
	it("escapes only what would be read as syntax", () => {
		expect(edit("a b\n", (s) => s.tr.insertText("* ", at(s, "b")))).toBe("a * b\n");
		expect(edit("a b\n", (s) => s.tr.insertText("*x* ", at(s, "b")))).toBe("a \\*x\\* b\n");
		expect(edit("a b\n", (s) => s.tr.insertText("# ", 1))).toBe("\\# a b\n");
	});
	it("writes bold that ends in Chinese punctuation", () => {
		expect(edit("注意：请看\n", (s) => s.tr.addMark(1, 4, schema.marks.strong.create()))).toBe("**注意：**请看\n");
	});
	it("bolds part of a word up to punctuation", () => {
		const source = edit('say"x"\n', (s) => s.tr.addMark(4, 7, schema.marks.strong.create()));
		expect(RichDocument.parse(source).doc.toString()).toBe('doc(paragraph("say", strong("\\"x\\"")))');
	});
	it("types at the edge of bold text on the side the marks say", () => {
		const type = (marks: boolean) =>
			edit("a **bold** b\n", (s) => s.tr.insert(at(s, "bold") + 4, schema.text("er", marks ? [schema.marks.strong.create()] : [])));
		expect(type(true)).toBe("a **bolder** b\n");
		expect(RichDocument.parse(type(false)).doc.toString()).toBe('doc(paragraph("a ", strong("bold"), "er b"))');
	});
	it("keeps a space at the end of a paragraph, of bold text, and of a table cell while more is typed", () => {
		expect(edit("word\n", (s) => s.tr.insertText(" ", 5))).toBe("word \n");
		const cell = edit("| a |\n| - |\n| b |\n", (s) => s.tr.insertText(" ", at(s, "b") + 1));
		expect(RichDocument.parse(cell).doc.textContent).toBe("ab ");
		const rich = RichDocument.parse(cell);
		const more = writeEdit(rich, EditorState.create({ doc: rich.doc }).tr.insertText("c", at(EditorState.create({ doc: rich.doc }), "b ") + 2).doc);
		expect(more?.next.source).toBe("| a |\n| - |\n| b c |\n");
	});
	it("keeps the indentation of code lines that join a paragraph", () => {
		const rich = RichDocument.parse("a\n\n```\nb\n    c\n```\n");
		const { doc } = EditorState.create({ doc: rich.doc }).tr.join(3);
		const written = writeEdit(rich, doc);
		expect(written?.exact).toBe(true);
		expect(RichDocument.parse(written?.next.source ?? "").doc.textContent).toBe("ab    c");
	});
	it("leaves one blank line before what is written behind Enter, and the line ending of the file", () => {
		for (const [content, written] of [
			[schema.nodes.paragraph.create(null, schema.text("word")), "word"],
			[schema.nodes.heading.create({ level: 2 }, schema.text("Head")), "## Head"],
			[schema.nodes.divider.create(), "---"],
		] as const) {
			for (const [source, at, expected] of [
				["Top.\n\nEnd.\n", 2, `Top.\n\nEnd.\n\n${written}\n`],
				["Top.\n\nEnd.\n", 1, `Top.\n\n${written}\n\nEnd.\n`],
			] as const) {
				const rich = RichDocument.parse(source);
				let pos = 0;
				for (let i = 0; i < at; i++) pos += rich.doc.child(i).nodeSize;
				const entered = writeEdit(rich, EditorState.create({ doc: rich.doc }).tr.insert(pos, schema.nodes.paragraph.create()).doc)!.next;
				const { doc } = EditorState.create({ doc: entered.doc }).tr.replaceWith(pos, pos + 2, content);
				expect(writeEdit(entered, doc)?.next.source).toBe(expected);
			}
		}
	});
	it("leaves one blank line between paragraphs that are added one after the other, letter by letter", () => {
		for (const [source, at, expected] of [
			["Top.\n\nEnd.\n", 2, "Top.\n\nEnd.\n\none\n\ntwo\n"],
			// The file gets the line ending that it lacked.
			["Top.\n\nEnd.", 2, "Top.\n\nEnd.\n\none\n\ntwo\n"],
			["Top.\n\nEnd.\n", 1, "Top.\n\none\n\ntwo\n\nEnd.\n"],
			["Top.\n\nEnd.", 1, "Top.\n\none\n\ntwo\n\nEnd."],
			["- a\n- b\n", 1, "- a\n- b\n\none\n\ntwo\n"],
		] as const) {
			let rich = RichDocument.parse(source);
			let pos = 0;
			for (let i = 0; i < at; i++) pos += rich.doc.child(i).nodeSize;
			for (const word of ["one", "two"]) {
				rich = writeEdit(rich, EditorState.create({ doc: rich.doc }).tr.insert(pos, schema.nodes.paragraph.create()).doc)!.next;
				for (const [i, letter] of [...word].entries()) rich = writeEdit(rich, EditorState.create({ doc: rich.doc }).tr.insertText(letter, pos + 1 + i).doc)!.next;
				pos += word.length + 2;
			}
			expect(rich.source).toBe(expected);
		}
	});
	it("holds empty paragraphs as blank lines", () => {
		const source = "a\n\n\n\nb\n";
		expect(RichDocument.parse(source).doc.childCount).toBe(3);
		expect(edit("ab\n", (s) => s.tr.split(2).split(4))).toBe(source);
	});
	it("renumbers a counted list, and only that", () => {
		const source = "1. a\n2. b\n3. c\n\nend\n";
		expect(edit(source, (s) => s.tr.split(at(s, "a") + 1, 2))).toBe("1. a\n2. \n3. b\n4. c\n\nend\n");
	});
	it("does not take prices for math", () => {
		expect(RichDocument.parse("$5 and $6, but $x$").doc.toString()).toBe('doc(paragraph("$5 and $6, but ", math_inline))');
	});
	it("shows cells beyond the header instead of dropping them", () => {
		expect(RichDocument.parse("| a |\n| - |\n| b | c |\n").doc.textContent).toBe("abc");
	});
	it("shows what it cannot edit as source, unchanged", () => {
		const source = "---\ntitle: x\n---\n\n<details>\n<b>x</b>\n</details>\n\n[^1]: note\n\ntext[^1] <kbd>K</kbd>\n";
		expect(edit(source, (s) => s.tr.insertText("!", at(s, "text")))).toBe(source.replace("text", "!text"));
	});
});
