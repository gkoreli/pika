import { PINYIN_RANKS } from "./pinyin-order.ts";

/** Text rules shared by the column types. They use no locale data, so that every runtime and the database agree. */

/** Longer texts that agree in this many folded characters count as equal in a sort. */
export const SORT_KEY_CHARS = 256;

/**
 * The text without case, accents, and width: what filters, search, and the order of texts compare.
 * Only U+0300 to U+036F count as accents: other marks, as in Hindi or Japanese, change the word. Composed again at the end, because
 * 하 would else be found in 한.
 */
export function foldText(text: string): string {
	return text
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replaceAll("ς", "σ")
		.normalize("NFC");
}

const HAN_FIRST = 0x4e00;
let ranks: Uint16Array | undefined;
function pinyinRanks(): Uint16Array {
	if (!ranks) {
		const bytes = atob(PINYIN_RANKS);
		ranks = Uint16Array.from({ length: bytes.length / 2 }, (_, i) => bytes.charCodeAt(2 * i) | (bytes.charCodeAt(2 * i + 1) << 8));
	}
	return ranks;
}

/**
 * Its order by code point is the order of texts. Chinese characters change places among themselves, so that they sort by pinyin; one with
 * several readings has one place. Rare characters outside U+4E00 to U+9FFF keep the order of Unicode. Only for sorting, not for reading.
 */
export function textSortKey(text: string): string {
	const folded = foldText(text);
	const key = folded.length <= SORT_KEY_CHARS ? folded : [...folded.slice(0, 2 * SORT_KEY_CHARS)].slice(0, SORT_KEY_CHARS).join("");
	return key.replace(/[\u4e00-\u9fff]/g, (c) => String.fromCharCode(HAN_FIRST + pinyinRanks()[c.charCodeAt(0) - HAN_FIRST]!));
}

/** By code point. `<` compares UTF-16 units, which puts U+FF01 after an emoji; SQLite does not. */
export function compareCodePoints(a: string, b: string): number {
	const length = Math.min(a.length, b.length);
	for (let i = 0; i < length; i++) {
		const [x, y] = [a.charCodeAt(i), b.charCodeAt(i)];
		if (x === y) continue;
		const isSurrogate = (unit: number) => unit >= 0xd800 && unit <= 0xdfff;
		if (isSurrogate(x) !== isSurrogate(y)) return isSurrogate(x) ? 1 : -1;
		return x < y ? -1 : 1;
	}
	return Math.sign(a.length - b.length);
}

/** Full-width forms, as a Chinese or Japanese keyboard types them, and other spaces as plain ones. */
export function halfWidth(text: string): string {
	return text.replace(/[\uff01-\uff5e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/[\u00a0\u2009\u202f\u3000]/g, " ");
}

/** Half of a surrogate pair cannot be stored as UTF-8. */
export function wellFormed(text: string): string {
	return text.replace(/\p{Cs}/gu, "\ufffd");
}

/** The same bounded text for the cell in a remote anchor and in a proposal. */
export function anchorExcerpt(text: string) {
	return text.length <= 1000 ? text : text.slice(0, 999).replace(/[\uD800-\uDBFF]$/, "") + "…";
}
