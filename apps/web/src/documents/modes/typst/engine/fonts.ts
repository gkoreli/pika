/**
 * Which bundled fonts a document needs, and which characters none of them has. Latin, math, and code always load.
 *
 * The Chinese fonts load for a character of theirs in the source, and for a text language of Chinese or Japanese
 * written as `lang: "zh"` or `lang: "ja"`, because Typst then writes words such as 目录 or 図 itself. A language that
 * the source computes in another way is not seen.
 *
 * Japanese has kana and every kanji of JIS X 0208, in their Chinese shapes. Missing are 355 of the
 * further kanji of JIS X 0213, such as 𠮟. Rare characters, which nearly half of the kanji are, have no bold.
 */
import { COVERED, RARE } from "./coverage";
import mono from "./fonts/DejaVuSansMono.ttf?url";
import monoBold from "./fonts/DejaVuSansMono-Bold.ttf?url";
import serifBold from "./fonts/LibertinusSerif-Bold.otf?url";
import serifBoldItalic from "./fonts/LibertinusSerif-BoldItalic.otf?url";
import serifItalic from "./fonts/LibertinusSerif-Italic.otf?url";
import serif from "./fonts/LibertinusSerif-Regular.otf?url";
import mathBold from "./fonts/NewCMMath-Bold.otf?url";
import math from "./fonts/NewCMMath-Regular.otf?url";
import hanBold from "./fonts/NotoSerifSC-Bold.ttf.gz?url";
import han from "./fonts/NotoSerifSC-Regular.ttf.gz?url";
import hanRare from "./fonts/NotoSerifSCRare-Regular.ttf.gz?url";

const BASE = [serif, serifBold, serifItalic, serifBoldItalic, math, mathBold, mono, monoBold];
/** Every bundled font, whether a document needs it or not. */
export const FONTS: readonly string[] = [...BASE, han, hanBold, hanRare];
const EAST_ASIAN = /[\u2e80-\u9fff\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef\u{20000}-\u{3ffff}]/u;

/** The words Typst writes itself: `translations/` of the crate typst-library. */
const GENERATED = {
	zh: "图表式参考文献小节目录代码页脚注电子邮件电话",
	"zh-TW": "圖表式書目小節目錄程式頁註腳電子郵件電話",
	ja: "図表式参考文献節目次リストページ",
};
function generated(text: string): string {
	const has = (lang: string) => new RegExp(`\\blang\\s*:\\s*"${lang}"`, "i").test(text);
	const chinese = /\bregion\s*:\s*"tw"/i.test(text) ? GENERATED["zh-TW"] : GENERATED.zh;
	return (has("zh") ? chinese : "") + (has("ja") ? GENERATED.ja : "");
}

/** `write-coverage.mjs` describes the encoding. */
function decode(ranges: string): Set<number> {
	const numbers = ranges.split(" ").map((word) => Number.parseInt(word, 36));
	const codes = new Set<number>();
	let end = 0;
	for (let index = 0; index < numbers.length; index += 2) {
		const first = end + numbers[index]!;
		end = first + numbers[index + 1]!;
		for (let code = first; code <= end; code++) codes.add(code);
	}
	return codes;
}

/** The Chinese characters of GB 2312, which are the ones in the two normal font files. */
function commonHan(): Set<string> {
	const bytes = new Uint8Array(72 * 94 * 2);
	let at = 0;
	for (let lead = 0xb0; lead <= 0xf7; lead++) {
		for (let trail = 0xa1; trail <= 0xfe; trail++) {
			bytes[at++] = lead;
			bytes[at++] = trail;
		}
	}
	return new Set(new TextDecoder("gbk").decode(bytes));
}

let known: { covered: Set<number>; rare: Set<number>; common: Set<string> } | undefined;
const sets = () => (known ??= { covered: decode(COVERED), rare: decode(RARE), common: commonHan() });

function isRare(char: string): boolean {
	const { covered, rare, common } = sets();
	const code = char.codePointAt(0)!;
	return /\p{Unified_Ideograph}/u.test(char) ? covered.has(code) && !common.has(char) : rare.has(code);
}

export function fontsFor(texts: Iterable<string>): string[] {
	const chars = new Set<string>();
	for (const text of texts) for (const char of (text + generated(text)).match(/[^\0-\x7f]/gu) ?? []) chars.add(char);
	const all = [...chars];
	const eastAsian = all.some((char) => EAST_ASIAN.test(char));
	return [...BASE, ...(eastAsian ? [han, hanBold] : []), ...(all.some(isRare) ? [hanRare] : [])];
}

/** What a reader sees as one character, if it is not ASCII: a flag, a keycap, or a character with its accents and joined parts. */
const VISIBLE = /[0-9#*]\ufe0f?\u20e3|\p{Regional_Indicator}{2}|[^\0-\x7f](?:\p{M}|\p{Emoji_Modifier}|\u200d.)*/gsu;
/** Characters that draw nothing, with or without a font. */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

function isDrawn(visible: string): boolean {
	const { covered } = sets();
	const has = (char: string) => INVISIBLE.test(char) || covered.has(char.codePointAt(0)!);
	// Typst builds an accented letter from its parts when a font has only those.
	return [...visible.normalize("NFC")].every((char) => has(char) || [...char.normalize("NFD")].every(has));
}

export interface MissingCharacter {
	text: string;
	start: number;
	end: number;
}
/** The first `limit` different characters of a source file that no bundled font has. Comments do not count. */
export function missingCharacters(source: string, limit: number): MissingCharacter[] {
	const text = source.replace(/\/\*.*?\*\/|(?<!:)\/\/[^\n]*/gs, (comment) => " ".repeat(comment.length));
	const seen = new Set<string>();
	const missing: MissingCharacter[] = [];
	for (const { 0: visible, index } of text.matchAll(VISIBLE)) {
		if (seen.has(visible)) continue;
		seen.add(visible);
		if (isDrawn(visible)) continue;
		missing.push({ text: visible, start: index, end: index + visible.length });
		if (missing.length === limit) break;
	}
	return missing;
}
