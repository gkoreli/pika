import { FONT_ROLES, type Align, type FontRole, type ParaAttrs, type Paragraph, type RichText, type Run, type RunAttrs } from "./types.ts";
import { findMaths } from "./maths.ts";
import { sameAttrs } from "./rich.ts";

/**
 * Rich text as a model reads and writes it. One line is one paragraph.
 *   - item / 1. item (two spaces of indent per level), <center> or <right> or <left> at the start of a line
 *   **bold** *italic* `mono` [text](url) <u>..</u> <s>..</s> <c accent>..</c> <size 24>..</size> <heading>..</heading>
 *   <regular>..</regular> <upright>..</upright> not bold, not italic, where the whole text is
 * A backslash makes the next character plain.
 */

const ESCAPED = /[\\*`[\]<]/g;

export interface MarkupOptions {
	/** What stands between dollar signs is maths, whose backslashes and stars mean something else. */
	maths?: boolean;
}

/** Takes maths out of a text and puts one letter for private use in its place each time. The second function undoes it. */
function hideMaths(all: string): [hide: (text: string) => string, show: (text: string) => string] {
	let first = 0xf0000;
	// Should somebody use these letters, others are free.
	while (all.includes(String.fromCodePoint(first))) first += 0x1000;
	const hidden: string[] = [];
	return [
		(text) => {
			let [out, at] = ["", 0];
			for (const { from, to } of findMaths(text)) {
				out += text.slice(at, from) + String.fromCodePoint(first + hidden.length);
				hidden.push(text.slice(from, to));
				at = to;
			}
			return out + text.slice(at);
		},
		(text) =>
			hidden.length === 0 ? text : text.replace(/[\u{f0000}-\u{ffffd}]/gu, (char) => hidden[char.codePointAt(0)! - first] ?? char),
	];
}

export function toMarkup(rich: RichText, options: MarkupOptions = {}): string {
	if (options.maths) {
		const [hide, show] = hideMaths(rich.map((para) => para.runs.map((run) => run.text).join("")).join(""));
		return show(toMarkup(rich.map((para) => ({ ...para, runs: para.runs.map((run) => ({ ...run, text: hide(run.text) })) }))));
	}
	return rich
		.map((para) => {
			const { list, indent = 0, align } = para.attrs;
			const lead = `${"  ".repeat(indent)}${list === "bullet" ? "- " : list === "number" ? "1. " : ""}${align ? `<${align}>` : ""}`;
			const line = (tags: boolean): string => {
				const body = nest(para.runs, tags);
				if (list || align) return lead + body;
				return body.replace(/^(\s*)(-|\d+\.)(?= )/, (_, space: string, mark: string) => `${space}\\${mark}`).replace(/^ /, "\\ ");
			};
			// Bold next to italic can write "****", which reads back as something else. Tags never do.
			const short = line(false);
			return sameRuns(parseLine(short).runs, para.runs) ? short : line(true);
		})
		.join("\n");
}

const sameRuns = (a: Run[], b: Run[]): boolean =>
	a.length === b.length && a.every((run, i) => run.text === b[i]!.text && sameAttrs(run.attrs, b[i]!.attrs));

function nest(runs: Run[], tags: boolean): string {
	let out = "";
	for (let i = 0; i < runs.length; ) {
		// The attribute that covers the most runs from here goes outside.
		let best: [string, unknown] | null = null;
		let end = i + 1;
		for (const [key, value] of Object.entries(runs[i]!.attrs)) {
			let j = i + 1;
			while (j < runs.length && (runs[j]!.attrs as Record<string, unknown>)[key] === value) j += 1;
			if (best === null || j > end) {
				best = [key, value];
				end = j;
			}
		}
		if (best === null) out += runs[i]!.text.replace(ESCAPED, "\\$&");
		else {
			const [key, value] = best;
			const inner = runs
				.slice(i, end)
				.map((run) => ({ text: run.text, attrs: Object.fromEntries(Object.entries(run.attrs).filter(([name]) => name !== key)) }));
			out += wrap(nest(inner, tags), key as keyof RunAttrs, value, tags);
		}
		i = end;
	}
	return out;
}

function wrap(text: string, key: keyof RunAttrs, value: unknown, tags: boolean): string {
	switch (key) {
		case "font":
			return value === "mono" && !tags ? `\`${text}\`` : `<${value}>${text}</${value}>`;
		case "bold":
			return value === false ? `<regular>${text}</regular>` : tags ? `<b>${text}</b>` : `**${text}**`;
		case "italic":
			return value === false ? `<upright>${text}</upright>` : tags ? `<i>${text}</i>` : `*${text}*`;
		case "underline":
			return `<u>${text}</u>`;
		case "strike":
			return `<s>${text}</s>`;
		case "color":
			return `<c ${value}>${text}</c>`;
		case "size":
			return `<size ${value}>${text}</size>`;
		case "link":
			return `[${text}](${value})`;
	}
}

export function fromMarkup(source: string, options: MarkupOptions = {}): RichText {
	if (options.maths) {
		const [hide, show] = hideMaths(source);
		return fromMarkup(hide(source)).map((para) => ({ ...para, runs: para.runs.map((run) => ({ ...run, text: show(run.text) })) }));
	}
	return source.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n").map(parseLine);
}

function parseLine(line: string): Paragraph {
	const attrs: ParaAttrs = {};
	let rest = line;
	const item = rest.match(/^( *)(-|\*|\d+\.) +/);
	if (item) {
		attrs.list = /\d/.test(item[2]!) ? "number" : "bullet";
		const indent = Math.min(4, Math.floor(item[1]!.length / 2));
		if (indent > 0) attrs.indent = indent;
		rest = rest.slice(item[0].length);
	}
	const align = rest.match(/^<(left|center|right)>/);
	if (align) {
		attrs.align = align[1] as Align;
		rest = rest.slice(align[0].length);
	}
	const runs: Run[] = [];
	parseInline(rest, {}, runs);
	return { runs, attrs };
}

function push(runs: Run[], text: string, attrs: RunAttrs): void {
	if (text === "") return;
	const last = runs.at(-1);
	if (last && sameAttrs(last.attrs, attrs)) last.text += text;
	else runs.push({ text, attrs });
}

/** Position of an unescaped `mark` at or after `from`, or -1. */
function find(source: string, mark: string, from: number): number {
	for (let i = from; i <= source.length - mark.length; i += 1) {
		if (source[i] === "\\") i += 1;
		else if (source.startsWith(mark, i)) {
			// "***" closes the inner mark first.
			if (mark === "*" && source[i + 1] === "*") i += 1;
			else return i;
		}
	}
	return -1;
}

const TAG = /^<(b|i|u|s|regular|upright|heading|body|mono|c (?:#[0-9a-fA-F]{6}|[A-Za-z0-9]+)|size \d+(?:\.\d+)?)>/;

function parseInline(source: string, attrs: RunAttrs, runs: Run[]): void {
	let plain = "";
	const flush = () => {
		push(runs, plain, attrs);
		plain = "";
	};
	for (let i = 0; i < source.length; ) {
		const inside = (open: number, close: string, extra: RunAttrs): boolean => {
			const end = find(source, close, i + open);
			if (end <= i + open - 1 || end === i + open) return false;
			flush();
			parseInline(source.slice(i + open, end), { ...attrs, ...extra }, runs);
			i = end + close.length;
			return true;
		};
		const char = source[i]!;
		if (char === "\\" && i + 1 < source.length) {
			plain += source[i + 1];
			i += 2;
			continue;
		}
		if (source.startsWith("**", i) && inside(2, "**", { bold: true })) continue;
		if (char === "*" && source[i + 1] !== "*" && inside(1, "*", { italic: true })) continue;
		if (char === "`" && inside(1, "`", { font: "mono" })) continue;
		if (char === "<") {
			const tag = source.slice(i).match(TAG);
			if (tag) {
				const [name, value] = tag[1]!.split(" ") as [string, string | undefined];
				const extra: RunAttrs =
					name === "b"
						? { bold: true }
						: name === "i"
							? { italic: true }
							: name === "regular"
								? { bold: false }
								: name === "upright"
									? { italic: false }
									: name === "u"
										? { underline: true }
										: name === "s"
											? { strike: true }
											: name === "c"
												? { color: value }
												: name === "size"
													? { size: Number(value) }
													: FONT_ROLES.includes(name as FontRole)
														? { font: name as FontRole }
														: {};
				if (inside(tag[0].length, `</${name}>`, extra)) continue;
			}
		}
		if (char === "[") {
			const middle = find(source, "](", i + 1);
			const end = middle === -1 ? -1 : source.indexOf(")", middle);
			if (end !== -1) {
				flush();
				parseInline(source.slice(i + 1, middle), { ...attrs, link: source.slice(middle + 2, end) }, runs);
				i = end + 1;
				continue;
			}
		}
		plain += char;
		i += 1;
	}
	flush();
}
