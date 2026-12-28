import { Mark, type Node } from "prosemirror-model";
import type { TextInfo, Wrap } from "./project.ts";
import { schema } from "./schema.ts";
import { escapeStart, indent, inlineToMarkdown, type Spelling, type Style } from "./serialize.ts";

/** A text block of the document before the edit, and its source. */
export interface Origin {
	node: Node;
	text: TextInfo;
	/** The source between two offsets of `text`, with its lines as they are where it goes to. */
	slice(from: number, to: number): string;
}

/** What a text block of the edited document is made of: units of old ones, and what is new. */
export type Part = { origin: Origin; from: number; to: number } | { nodes: readonly Node[] };

/**
 * How much of the kept text beside the edit may be written anew: nothing, characters that are written as themselves, or
 * anything. It is the spaces there, which mean nothing at the edge of a line or of emphasis, and the character behind them.
 */
type Edges = "keep" | "literal" | "any";

/** One way to write the parts. Later ones change more of the source, and are more certain to be read back. */
export interface Variant {
	style: Style;
	edges: Edges;
	/** Whether the marks next to the edit are written again too, and not only those around it. */
	beside: boolean;
	/** How many of the marks get other delimiters. */
	anew: number;
	/** Lets a link go to the outside of the marks around it. */
	nest: boolean;
}

const PLAIN: Style = { escape: false, em: "*", loose: false, force: false };
const ESCAPED: Style = { ...PLAIN, escape: true };
const FORCED: Style = { ...ESCAPED, force: true };
const EDGES: Edges[] = ["keep", "literal", "any"];

/** `marks`: the most that any block has at the edit. */
export function* variants(marks: number): Generator<Variant> {
	const each = function* (variant: Omit<Variant, "edges">): Generator<Variant> {
		for (const edges of EDGES) yield { ...variant, edges };
	};
	for (const style of [PLAIN, ESCAPED]) {
		yield* each({ style, beside: false, anew: 0, nest: false });
		for (let anew = 0; anew <= marks; anew++) yield* each({ style, beside: true, anew, nest: false });
	}
	// A mark that opens on punctuation, such as `__[x]__`, cannot stand next to a letter; inside of the link it can.
	yield* each({ style: PLAIN, beside: true, anew: 0, nest: true });
	yield* each({ style: FORCED, beside: true, anew: 0, nest: false });
	yield* each({ style: FORCED, beside: true, anew: Number.POSITIVE_INFINITY, nest: false });
}

/**
 * Writes one text block out of its parts, with the source of everything that the edit does not touch copied as it is.
 * The marks around the edit keep their delimiters as long as those can say it; then the ones next to it change, then
 * the ones around it.
 */
export class Respelling {
	/** The marks at the edit, in the order in which they should get other delimiters. */
	readonly marks: readonly Wrap[];
	private readonly parts: readonly Part[];
	private readonly origins = new Map<Wrap, Origin>();
	/** All marks of each origin, outermost first. */
	private readonly wraps = new Map<Origin, readonly Wrap[]>();
	private readonly around = new Set<Wrap>();
	private readonly beside = new Set<Wrap>();
	/** A character was only encoded for what stood next to it, which the edit changes. */
	readonly encoded: boolean = false;
	/** The same mark, or a space that belongs to it, is on both sides of a place where two parts meet: it becomes one again. */
	private readonly isParted: boolean = false;

	constructor(parts: readonly Part[]) {
		this.parts = parts.filter((part) => ("nodes" in part ? part.nodes.length > 0 : part.from < part.to));
		const hasNew = this.parts.some((part) => "nodes" in part);
		for (const part of parts) {
			if ("nodes" in part || this.wraps.has(part.origin)) continue;
			const { origin } = part;
			const wraps = [...(origin.text.wraps ?? [])].sort((a, b) => a.from - b.from || b.to - a.to);
			this.wraps.set(origin, wraps);
			const ranges = this.parts.flatMap((other, index) => ("origin" in other && other.origin === origin ? [{ ...other, index, first: this.skipOutside(origin, other.from, 1), last: this.skipOutside(origin, other.to, -1) }] : []));
			for (const wrap of wraps) {
				this.origins.set(wrap, origin);
				const range = ranges.find(({ from, to }) => from <= wrap.start && wrap.end <= to);
				if (!range) {
					// A mark whose text went as a whole says how its new text is written.
					if (hasNew || ranges.some(({ from, to }) => wrap.start < to && wrap.end > from)) this.around.add(wrap);
				} else if (
					(wrap.start === range.first && this.isLoose(range.index, -1)) ||
					(wrap.end === range.last && this.isLoose(range.index, 1))
				) {
					this.beside.add(wrap);
				}
			}
			const { starts, ends } = origin.text;
			const isEncoded = (unit: number) => {
				const source = origin.slice(starts[unit], ends[unit]);
				if (source === "&#32;") return unit === 0 || unit === starts.length - 1;
				// `**bar:**&#87;hile`: a letter that stands at the edge of a mark.
				return /^&#\d+;$/.test(source) && /[\p{L}\p{N}]/u.test(origin.node.textBetween(unit, unit + 1)) && wraps.some((wrap) => wrap.end === unit || wrap.start === unit + 1);
			};
			for (const { from, to, index } of ranges) {
				if ((this.isLoose(index, -1) && this.isOutside(origin, from)) || (this.isLoose(index, 1) && this.isOutside(origin, to - 1))) this.isParted = true;
				if ((this.isLoose(index, -1) && isEncoded(from)) || (this.isLoose(index, 1) && isEncoded(to - 1))) this.encoded = true;
			}
		}
		const at = (index: number, side: -1 | 1) => {
			const part = this.parts[index];
			if (!part || "nodes" in part) return [];
			const unit = side < 0 ? this.skipOutside(part.origin, part.from, 1) : this.skipOutside(part.origin, part.to, -1);
			return [...this.beside].filter((wrap) => this.origins.get(wrap) === part.origin && (side < 0 ? wrap.start : wrap.end) === unit);
		};
		if (this.parts.some((_part, index) => at(index, 1).some((left) => at(index + 1, -1).some((right) => left.mark.eq(right.mark))))) this.isParted = true;
		// `_` cannot stand next to a letter, so it is the most likely one in the way.
		const underscored = (wrap: Wrap) => (this.source(wrap, wrap.from, wrap.from + 1) === "_" ? 0 : 1);
		this.marks = [...[...this.beside].sort((a, b) => underscored(a) - underscored(b)), ...[...this.around].reverse()];
	}

	/** Whether a space belongs to a mark in the view although the source has it outside of the delimiters. */
	private isOutside({ node, text }: Origin, unit: number): boolean {
		const char = unit < 0 ? null : node.nodeAt(unit);
		if (!char?.isText || !/\s/.test(node.textBetween(unit, unit + 1))) return false;
		const written = (text.wraps ?? []).filter((wrap) => wrap.start <= unit && unit < wrap.end);
		return char.marks.some((mark) => mark.type.name !== "link" && !written.some((wrap) => wrap.mark.eq(mark)));
	}

	private skipOutside(origin: Origin, from: number, step: -1 | 1): number {
		let unit = from;
		while (this.isOutside(origin, step > 0 ? unit : unit - 1)) unit += step;
		return unit;
	}

	private source(wrap: Wrap, from: number, to: number): string {
		return this.origins.get(wrap)?.slice(from, to) ?? "";
	}

	/** Whether something else is now at that end of the part than in its origin. */
	private isLoose(index: number, side: -1 | 1): boolean {
		const part = this.parts[index];
		if ("nodes" in part) return false;
		return side < 0 ? index > 0 || part.from > 0 : index < this.parts.length - 1 || part.to < part.origin.text.starts.length;
	}

	write({ style, edges: wanted, beside, anew, nest }: Variant, place: { line: boolean; cell: boolean; prefix: string }): string {
		const edges = this.encoded ? "any" : wanted;
		const kept: string[] = [];
		/** The touched marks around each kept node, outermost first. */
		const owners = new Map<Node, readonly Wrap[]>();
		const nodes: Node[] = [];
		const all = anew === Number.POSITIVE_INFINITY;
		const others = new Set(this.marks.slice(0, anew));
		const isTouched = (wrap: Wrap) => this.around.has(wrap) || ((beside || this.isParted) && this.beside.has(wrap));
		const touched = [...this.wraps.values()].flat().filter(isTouched);
		const isAnew = (wrap: Wrap) => others.has(wrap) || (nest && wrap.mark.type.name === "link");
		/** What is between angle brackets has no escapes, so it is not copied to where they work. */
		const isVerbatim = (wrap: Wrap) => this.source(wrap, wrap.from, wrap.from + 1) === "<" && (this.around.has(wrap) || isAnew(wrap));

		const run = (index: number, start: number, end: number, open: readonly Wrap[]) => {
			const part = this.parts[index];
			if ("nodes" in part || start >= end) return;
			const { node: before, text, slice } = part.origin;
			const size = text.starts.length;
			const marks = open.reduce<readonly Mark[]>((set, wrap) => wrap.mark.addToSet(set), Mark.none);
			const add = (a: number, b: number) => {
				for (let unit = a; unit < b; unit++) {
					const outside = this.isOutside(part.origin, unit);
					let stop = unit + 1;
					while (stop < b && !outside && !this.isOutside(part.origin, stop)) stop++;
					before.cut(unit, stop).forEach((node) => nodes.push(outside ? node : node.mark(marks)));
					unit = stop - 1;
				}
			};
			if (open.some(isVerbatim)) return add(start, end);
			const closed = (this.wraps.get(part.origin) ?? []).filter((wrap) => wrap.start < end && wrap.end > start && !open.includes(wrap));
			const isFree = (unit: number) =>
				(edges !== "keep" || this.isOutside(part.origin, unit)) &&
				!closed.some((wrap) => wrap.start <= unit && unit < wrap.end) &&
				(edges === "any" || this.isOutside(part.origin, unit) || slice(text.starts[unit], text.ends[unit]) === before.textBetween(unit, unit + 1));
			const isSpace = (unit: number) => {
				const node = before.nodeAt(unit);
				return node?.type.name === "hard_break" || (node?.isText === true && /\s/.test(before.textBetween(unit, unit + 1)));
			};
			const isText = (unit: number) => !isSpace(unit) && before.nodeAt(unit)?.isText === true && isFree(unit);
			/** A run of `*`, `_`, or `~` is escaped as a whole or not at all. */
			const isSame = (unit: number, char: string) => /[*_~]/.test(char) && isText(unit) && before.textBetween(unit, unit + 1) === char;
			let low = start;
			let high = end;
			if (start > part.from || this.isLoose(index, -1)) {
				while (low < high && isSpace(low) && isFree(low)) low++;
				if (low < high && isText(low)) for (const char = before.textBetween(low, ++low); low < high && isSame(low, char); ) low++;
			}
			if (end < part.to || this.isLoose(index, 1)) {
				while (high > low && isSpace(high - 1) && isFree(high - 1)) high--;
				if (high > low && isText(high - 1)) for (const char = before.textBetween(--high, high + 1); high > low && isSame(high - 1, char); ) high--;
			}
			add(start, low);
			if (low < high) {
				const a = low === 0 && open.length === 0 ? text.textFrom : Math.min(text.starts[low], ...closed.filter((wrap) => wrap.start === low).map((wrap) => wrap.from));
				const b = high === size && open.length === 0 ? text.textTo : Math.max(text.ends[high - 1], ...closed.filter((wrap) => wrap.end === high).map((wrap) => wrap.to));
				const node = schema.nodes.raw_inline.create({ source: `\ue000${kept.length}\ue001` }, null, marks);
				// A space in front of a break of two spaces would belong to the break; a backslash leaves it alone.
				const isBreak = edges === "literal" && low === start && before.nodeAt(low)?.type.name === "hard_break";
				kept.push(isBreak ? slice(a, b).replace(/^ {2,}(?=[\n\r])/, "\\") : slice(a, b));
				owners.set(node, open);
				nodes.push(node);
			}
			add(high, end);
		};
		const keep = (index: number, start: number, end: number, open: readonly Wrap[], inner: readonly Wrap[]) => {
			let at = start;
			while (at < end) {
				const next = inner.find((wrap) => wrap.end > at && wrap.start < end && !open.includes(wrap));
				if (!next || next.start > at) {
					const stop = next ? next.start : end;
					run(index, at, stop, open);
					at = stop;
				} else {
					const stop = Math.min(end, next.end);
					keep(index, at, stop, [...open, next], inner);
					at = stop;
				}
			}
		};
		for (const [index, part] of this.parts.entries()) {
			if ("nodes" in part) nodes.push(...part.nodes);
			else keep(index, part.from, part.to, [], (this.wraps.get(part.origin) ?? []).filter(isTouched));
		}

		const expand = (written: string) => written.replace(/\ue000(\d+)\ue001/g, (whole, index: string) => kept[Number(index)] ?? whole);
		const ownersOf = (content: readonly Node[], mark: Mark) => {
			for (const node of content) {
				const open = owners.get(node);
				if (open?.some((wrap) => wrap.mark.eq(mark))) return open;
			}
			return undefined;
		};
		const spelling: Spelling = {
			expand,
			outermost(marks, content) {
				if (nest) return undefined;
				for (const node of content) {
					const open = owners.get(node);
					if (open && marks.every((mark) => open.some((wrap) => wrap.mark.eq(mark)))) return open.find((wrap) => marks.some((mark) => wrap.mark.eq(mark)))?.mark;
				}
				return touched.find((wrap) => marks.some((mark) => wrap.mark.eq(mark)))?.mark;
			},
			delimiters: (mark, content) => {
				const wrap = (ownersOf(content, mark) ?? touched).find((candidate) => candidate.mark.eq(mark));
				if (!wrap) return undefined;
				const open = this.source(wrap, wrap.from, wrap.open);
				const close = this.source(wrap, wrap.close, wrap.to);
				if (mark.type.name === "link") {
					if (isVerbatim(wrap)) return undefined;
					if ((close === "]" || close === "][]") && (this.around.has(wrap) || isAnew(wrap))) {
						// The text was the label. A label of several lines may hold the prefixes of containers.
						const label = this.source(wrap, wrap.open, wrap.close);
						return /[\n\r]/.test(label) ? undefined : [open, `][${label}]`];
					}
					return [open, close];
				}
				if (!isAnew(wrap)) return [open, close];
				if (all || !/^[*_]+$/.test(open)) return undefined;
				const other = open.replace(/./g, (char) => (char === "*" ? "_" : "*"));
				return [other, other];
			},
		};
		const { line, cell, prefix } = place;
		// A block cannot begin with a space.
		const written = expand(indent(inlineToMarkdown(nodes, { style, line, cell, spelling }), prefix).replace(/^[ \t]/, "&#32;"));
		// What now begins the block was in the middle of a line, where it was no syntax.
		return style.escape && !line && !cell && this.parts.length > 0 && this.isLoose(0, -1) ? escapeStart(written) : written;
	}
}
