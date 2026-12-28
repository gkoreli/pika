/**
 * The post of a bot's answer to a room. An answer that fits goes as it is, to the byte. A longer one is cut, once, when it
 * is posted, and says so with a link: at the end of a line, with no code block left open and no `@name` made shorter.
 */
import { utf8Length } from "@pika/protocol/protocol";

/** The server's limit of the text, and room for the text in a frame of 64 KiB once it is JSON. */
export const MAX_ROOM_TEXT_BYTES = 32 * 1024;
export const MAX_ROOM_JSON_BYTES = 60 * 1024;
/** How far back from the limit a space still is the place to cut a line that is too long. */
const SPACE_SEARCH_CHARS = 1_000;
/** The server reads this much of a name after an `@`. */
const MAX_NAME_CHARS = 128;

const fits = (text: string): boolean => utf8Length(text) <= MAX_ROOM_TEXT_BYTES && utf8Length(JSON.stringify(text)) <= MAX_ROOM_JSON_BYTES;

/** The largest number up to `most` for which `ok` holds; it holds for 0 and stops to hold only once. */
function largest(most: number, ok: (n: number) => boolean): number {
	let low = 0;
	let high = most;
	while (low < high) {
		const middle = Math.ceil((low + high) / 2);
		if (ok(middle)) low = middle;
		else high = middle - 1;
	}
	return low;
}

/**
 * What the node keeps of an answer until it is posted. It is more than two posts long, so that also after a restart it is
 * seen that the answer is longer than a post, and whether the line at the cut is.
 */
export function keptAnswer(answer: string): string {
	const most = 2 * MAX_ROOM_TEXT_BYTES + 1_024;
	return utf8Length(answer) <= most ? answer : answer.slice(0, wholeCharacter(answer, largest(answer.length, (n) => utf8Length(answer.slice(0, n)) <= most)));
}

/** `at`, or one less when it stands inside a surrogate pair. */
const wholeCharacter = (text: string, at: number): number => (/[\ud800-\udbff]/.test(text[at - 1] ?? "") && /[\udc00-\udfff]/.test(text[at] ?? "") ? at - 1 : at);

/** The last sentence of a cut answer. It has no `@`, so it calls nobody. */
export const cutNote = (link: string | undefined): string => `Cut here, the answer is longer.${link ? ` [Open session](${link})` : ""}`;

const withNote = (answer: string, lateNote: string | undefined): string => (lateNote ? `${lateNote}\n\n` : "") + answer;

export const isTooLongForRoom = (answer: string, lateNote: string | undefined): boolean => !fits(withNote(answer, lateNote));

/** `link` leads to the whole answer. */
export function roomPost(answer: string, lateNote: string | undefined, link: string | undefined): string {
	if (!isTooLongForRoom(answer, lateNote)) return withNote(answer, lateNote);
	const front = withNote("", lateNote);
	const compose = (cut: string): string => `${front}${cut ? `${cut}\n\n` : ""}${cutNote(link)}`;

	let limit = largest(answer.length, (n) => fits(compose(answer.slice(0, n))));
	while (limit > 0) {
		const at = cutPlace(answer, limit);
		const cut = answer.slice(0, at);
		const block = openBlock(cut);
		// Of a code block there must be more than its first line.
		if (block && !cut.slice(block.contentAt).trim()) {
			limit = block.startAt;
			if (at > limit) continue;
		}
		const whole = compose(block ? `${cut.trimEnd()}\n${block.close}` : cut.trimEnd());
		if (fits(whole)) return whole;
		// The closing line did not fit: a little less of the answer.
		limit = at - 1;
	}
	return compose("");
}

/** The best place to cut `text` at `limit` or before it. */
function cutPlace(text: string, limit: number): number {
	const lineStart = text.lastIndexOf("\n", limit - 1) + 1;
	const next = text.indexOf("\n", lineStart);
	const lineEnd = next < 0 ? text.length : next;
	if (lineEnd <= limit) return lineEnd;
	const isTooLong = !fits(text.slice(lineStart, lineEnd));
	if (!isTooLong && text.slice(0, lineStart).trim()) return lineStart - 1;

	const line = text.slice(lineStart, limit + 1);
	const space = Math.max(line.lastIndexOf(" "), line.lastIndexOf("\t"));
	if (line.slice(0, space).trim() && line.length - space <= SPACE_SEARCH_CHARS) return lineStart + space;
	// Joined emoji and accents are one character to the reader. From the start of the line, as flags are pairs, and a
	// little beyond the limit, to see what is joined there.
	let at = lineStart;
	for (const { index } of new Intl.Segmenter("en", { granularity: "grapheme" }).segment(text.slice(lineStart, limit + SPACE_SEARCH_CHARS))) {
		if (lineStart + index > limit) break;
		at = lineStart + index;
	}
	// A shorter name could be the name of another bot. Behind what the server reads of a name nothing changes.
	const name = /@[A-Za-z0-9._-]*$/.exec(text.slice(Math.max(lineStart, at - MAX_NAME_CHARS - 1), at))?.[0];
	return name && /[A-Za-z0-9._-]/.test(text[at] ?? "") ? at - name.length : at;
}

/** A container a line stands in: a quote, or a list item whose text begins after `width` columns. */
type Container = "quote" | { width: number };

/** A tab goes to the next column that is a multiple of four. */
const withoutTabs = (line: string): string =>
	line.split("\t").reduce((before, part) => before + " ".repeat(4 - (before.length % 4)) + part);

const QUOTE = /^ {0,3}> ?/;
// More than four spaces after a list's mark are code in it, not its indentation.
const ITEM = /^ {0,3}(?:[-*+]|(\d{1,9})[.)])(?: {1,4}(?! )| (?= )|$)/;
const RULE = /^ {0,3}([-*_])(?: *\1){2,} *$/;
const HEADING = /^ {0,3}#{1,6}(?: |$)/;
const FENCE = /^( {0,3})(`{3,}(?=[^`]*$)|~{3,})/;

/** The code block that `text` leaves open, by the rules of CommonMark: where it starts and the line that closes it. */
function openBlock(text: string): { startAt: number; contentAt: number; close: string } | undefined {
	let containers: Container[] = [];
	let open: { char: string; length: number; depth: number; startAt: number; contentAt: number; close: string } | undefined;
	let paragraph = false;
	let emptyItem = false;
	let lineAt = 0;
	for (const raw of text.split("\n")) {
		const startAt = lineAt;
		lineAt += raw.length + 1;
		let line = withoutTabs(raw.replace(/\r$/, ""));
		let depth = 0;
		for (const container of containers) {
			if (container === "quote") {
				const mark = QUOTE.exec(line)?.[0];
				if (mark === undefined) break;
				line = line.slice(mark.length);
			} else if (line.trim()) {
				if (!line.startsWith(" ".repeat(container.width))) break;
				line = line.slice(container.width);
			}
			depth++;
		}
		if (open) {
			if (depth >= open.depth) {
				const mark = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line)?.[1];
				if (mark?.[0] === open.char && mark.length >= open.length) open = undefined;
				continue;
			}
			// Its quote or list has ended, and the block with it.
			open = undefined;
		}
		if (!line.trim()) {
			paragraph = false;
			// An item that begins without a text ends with a blank line.
			if (emptyItem) containers.pop();
			emptyItem = false;
			continue;
		}
		const startsBlock = [QUOTE, ITEM, RULE, HEADING, FENCE].some((pattern) => pattern.test(line));
		// A paragraph goes on in its list or quote without their marks.
		if (paragraph && depth < containers.length && !startsBlock) continue;
		// A paragraph is not ended by an item without a text, nor by one that counts on from another number than 1.
		let interrupts: boolean = paragraph && depth === containers.length;
		containers = containers.slice(0, depth);
		for (; !RULE.test(line); interrupts = false) {
			const quote = QUOTE.exec(line)?.[0];
			const found = ITEM.exec(line);
			const item = found && !(interrupts && (!line.slice(found[0].length).trim() || (found[1] && Number(found[1]) !== 1))) ? found[0] : undefined;
			if (quote === undefined && item === undefined) break;
			containers.push(quote !== undefined ? "quote" : { width: item!.endsWith(" ") ? item!.length : item!.length + 1 });
			line = line.slice((quote ?? item)!.length);
		}
		emptyItem = !line.trim() && containers.at(-1) !== "quote";
		const fence = FENCE.exec(line);
		const isCode: boolean = !interrupts && line.startsWith("    ");
		paragraph = !fence && !isCode && line.trim() !== "" && !RULE.test(line) && !HEADING.test(line) && !(paragraph && /^ {0,3}(?:-+|=+) *$/.test(line));
		if (!fence) continue;
		const mark = fence[2]!;
		const prefix = containers.map((container) => (container === "quote" ? "> " : " ".repeat(container.width))).join("");
		open = { char: mark[0]!, length: mark.length, depth: containers.length, startAt, contentAt: lineAt, close: `${prefix}${fence[1]}${mark}` };
	}
	return open;
}
