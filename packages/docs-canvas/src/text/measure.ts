import type { FontFamily } from "./types.ts";
import { type FaceKey, FONT_WIDTHS } from "./font-widths.ts";

/**
 * Text is measured with the fonts' own advance widths, never with the DOM. Line breaks are therefore the same in the
 * editor, a thumbnail, a Worker, and the export. Characters outside of the tables come from whatever font the system
 * has: CJK, kana, hangul, and emoji are one em wide there, and everything else is taken as 0.6 em.
 */

const tables = new Map<string, Map<number, number>>();

export function face(bold: boolean, italic: boolean): FaceKey {
	return bold ? (italic ? "boldItalic" : "bold") : italic ? "italic" : "regular";
}

function table(family: FontFamily, key: FaceKey): Map<number, number> {
	const name = `${family}/${key}`;
	let found = tables.get(name);
	if (!found) {
		found = new Map();
		for (const [first, ...widths] of FONT_WIDTHS[family]![key].ranges) widths.forEach((width, i) => found!.set(first! + i, width / 1000));
		tables.set(name, found);
	}
	return found;
}

/** Characters that take a full em and may break on either side. */
export function isWide(code: number): boolean {
	return (
		(code >= 0x1100 && code <= 0x115f) ||
		(code >= 0x2e80 && code <= 0x303e) ||
		(code >= 0x3041 && code <= 0x33ff) ||
		(code >= 0x3400 && code <= 0x4dbf) ||
		(code >= 0x4e00 && code <= 0x9fff) ||
		(code >= 0xa960 && code <= 0xa97f) ||
		(code >= 0xac00 && code <= 0xd7a3) ||
		(code >= 0xf900 && code <= 0xfaff) ||
		(code >= 0xfe30 && code <= 0xfe4f) ||
		(code >= 0xff00 && code <= 0xff60) ||
		(code >= 0xffe0 && code <= 0xffe6) ||
		(code >= 0x1f300 && code <= 0x1faff) ||
		(code >= 0x20000 && code <= 0x3fffd)
	);
}

/** Width in em of one grapheme, and whether it is in the font's own table. */
export function graphemeWidth(grapheme: string, family: FontFamily, key: FaceKey): { em: number; known: boolean } {
	const code = grapheme.codePointAt(0)!;
	if (grapheme.length === 1) {
		const width = table(family, key).get(code);
		if (width !== undefined) return { em: width, known: true };
	}
	if (code === 9) return { em: 2, known: false };
	return { em: isWide(code) || grapheme.includes("\ufe0f") ? 1 : 0.6, known: false };
}

export const ascentOf = (family: FontFamily): number => FONT_WIDTHS[family]!.regular.ascent / 1000;
export const descentOf = (family: FontFamily): number => FONT_WIDTHS[family]!.regular.descent / 1000;

const CJK = '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Noto Sans SC"';
/** After each font come free ones with the same widths, for machines without Office fonts. */
export const FONT_STACKS: Record<FontFamily, string> = {
	arial: `Arial, "Liberation Sans", Arimo, ${CJK}, sans-serif`,
	georgia: `Georgia, Gelasio, "Songti SC", SimSun, "Noto Serif CJK SC", ${CJK}, serif`,
	"courier-new": `"Courier New", "Liberation Mono", Cousine, ${CJK}, monospace`,
};
/** The names PowerPoint knows them by. */
export const FONT_NAMES: Record<FontFamily, string> = { arial: "Arial", georgia: "Georgia", "courier-new": "Courier New" };
/** Height of one line at "100 %", in em: ascent, descent and the gap the font asks for. */
export const lineOf = (family: FontFamily): number => ascentOf(family) + descentOf(family) + FONT_WIDTHS[family]!.regular.lineGap / 1000;
