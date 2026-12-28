/** The `typst` document type: a main file, further source files, and images. */
import { addSourceFile, filesDocument, renameSourceFile, resolveFileAnchor, type FileAnchorData, type SourceFile, fileAnchor, sourceFiles } from "./files.ts";

const typst = filesDocument({
	type: "typst",
	label: "Typst",
	settingsRoot: "typst",
	mainName: "main.typ",
	extension: "typ",
	firstContent: (title) => `= ${title.replace(/[\\#*_$`<>@[\]]/g, "\\$&")}\n\n`,
	help: `A Typst document: source files and images. The owner sees the typeset pages of the main file.
An address is a file name ("main.typ") or lines of a file ("main.typ:10-20"). Without an address, operations edit the main file.
Text in "expected", "before" and "after" must occur exactly once in the addressed place.
{"op":"replace","address":"main.typ","expected":"old text","content":"new text"}
{"op":"insert","address":"main.typ","after":"= Introduction\\n","content":"\\nA first sentence.\\n"}   ("before" works too)
{"op":"rewrite","address":"main.typ","base":"<base from read>","content":"the whole new file"}   Prefer replace: it keeps the owner's comments in place.
{"op":"create_file","address":"parts/method.typ","content":"== Method\\n"}   Use it with #include "parts/method.typ".
{"op":"add_image","address":"plot.png","asset":"<asset id>","mimeType":"image/png","size":1234}   After document_upload; then use image("plot.png").
{"op":"rename_file","address":"parts/method.typ","path":"method.typ"}   References in other files are not changed.
{"op":"delete_file","address":"method.typ","base":"<base from read>"}
{"op":"set_main","address":"main.typ"}
Typst runs only in the owner's browser. You get no compile errors here; the owner can send them to you.
Packages (#import "@preview/...") are not available. Fonts: Libertinus Serif, New Computer Modern Math, DejaVu Sans Mono, Noto Serif SC for Chinese.`,
});

export type TypstFile = SourceFile;
export type TypstAnchorData = FileAnchorData;
export const typstModule = typst.module;
export const typstMain = typst.mainOf;
export const deleteTypstFile = typst.remove;
export const setTypstMain = typst.setMain;
export { addSourceFile as addTypstFile, renameSourceFile as renameTypstFile, resolveFileAnchor as resolveTypstAnchor, fileAnchor as typstAnchor, sourceFiles as typstFiles };
