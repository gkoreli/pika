import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { addSourceFile, chooseLatexMain, latexMain, latexModule } from "../src/index.ts";

const ARTICLE = "\\documentclass[11pt]{article}\n\\begin{document}Hello\\end{document}\n";

describe("chooseLatexMain", () => {
	it("returns undefined when there are no .tex files", () => {
		expect(chooseLatexMain([])).toBeUndefined();
		expect(chooseLatexMain([{ path: "refs.bib", text: ARTICLE }, { path: "macros.sty", text: ARTICLE }])).toBeUndefined();
	});

	it("prefers a whole document over standalone, subfiles, and fragments", () => {
		expect(
			chooseLatexMain([
				{ path: "a.tex", text: "\\section{Intro}" },
				{ path: "b.tex", text: "\\documentclass[tikz]{standalone}\n\\begin{document}\\end{document}" },
				{ path: "c.tex", text: "\\documentclass[../main.tex]{subfiles}\n\\begin{document}\\end{document}" },
				{ path: "z.tex", text: ARTICLE },
			]),
		).toBe("z.tex");
		expect(
			chooseLatexMain([
				{ path: "a.tex", text: "\\section{Intro}" },
				{ path: "fig.tex", text: "\\documentclass{standalone}\n" },
			]),
		).toBe("fig.tex");
	});

	it("ignores commented-out \\documentclass and respects escaped percent signs", () => {
		expect(
			chooseLatexMain([
				{ path: "a.tex", text: "% \\documentclass{article}\n\\section{Part}" },
				{ path: "b.tex", text: "50\\% \\documentclass{book}\n" },
			]),
		).toBe("b.tex");
		expect(
			chooseLatexMain([
				{ path: "main.tex", text: "%% \\documentclass{article}\nonly a fragment" },
				{ path: "paper.tex", text: "\\documentclass{report}\n" },
			]),
		).toBe("paper.tex");
	});

	it("prefers main.tex (case-insensitively), then shallower paths, then lexicographic order", () => {
		expect(
			chooseLatexMain([
				{ path: "a.tex", text: ARTICLE },
				{ path: "sub/Main.tex", text: ARTICLE },
			]),
		).toBe("sub/Main.tex");
		expect(
			chooseLatexMain([
				{ path: "deep/nested/a.tex", text: ARTICLE },
				{ path: "z.tex", text: ARTICLE },
			]),
		).toBe("z.tex");
		expect(
			chooseLatexMain([
				{ path: "b.tex", text: ARTICLE },
				{ path: "a.tex", text: ARTICLE },
			]),
		).toBe("a.tex");
	});

	it("matches cloud document guessMain when settings.main is unset", () => {
		const doc = new Y.Doc();
		latexModule.initialize(doc, { title: "Paper", source: "% \\documentclass{article}\nfragment" });
		addSourceFile(doc, "figures/fig.tex", "\\documentclass{standalone}\n\\begin{document}\\end{document}");
		addSourceFile(doc, "sections/ch1.tex", "\\documentclass[../paper.tex]{subfiles}\n");
		addSourceFile(doc, "paper.tex", ARTICLE);
		doc.getMap("latex").delete("main");
		expect(latexMain(doc)?.path).toBe("paper.tex");

		const doc2 = new Y.Doc();
		latexModule.initialize(doc2, { title: "Paper", source: ARTICLE });
		addSourceFile(doc2, "a.tex", ARTICLE);
		doc2.getMap("latex").delete("main");
		expect(latexMain(doc2)?.path).toBe("main.tex");
	});
});
