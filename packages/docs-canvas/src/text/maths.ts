import { ascentOf, face, graphemeWidth } from "./measure.ts";
import type { FontFamily } from "./types.ts";

/**
 * Simple maths between dollar signs, in the notation of TeX: letters, numbers, signs, sub- and superscripts, fractions, and
 * roots, on one line. It becomes ordinary letters and strokes, so that everything that draws text draws it too.
 */

export type MathPiece =
	/** `x` is the middle of the letters when `middle` is set: fonts differ in how wide their signs are. */
	| { kind: "text"; text: string; x: number; y: number; size: number; italic: boolean; bold: boolean; middle: boolean }
	| { kind: "rule"; x: number; y: number; w: number; h: number }
	| { kind: "stroke"; d: string; width: number };
export interface MathBox {
	pieces: MathPiece[];
	w: number;
	/** Above and below the baseline. */
	up: number;
	down: number;
}

/** Widths in thousandths of the size, from Arimo for Greek and from Noto Sans Math for signs. */
const WIDTHS: Record<string, number> = {};
const widths = (list: string): void => {
	for (const entry of list.split(" ")) WIDTHS[[...entry][0]!] = Number([...entry].slice(1).join(""));
};
widths(
	"α578 β575 γ500 δ557 ε446 ζ441 η556 θ556 ι222 κ500 λ500 μ576 ν500 ξ448 π690 ρ569 ς482 σ617 τ395 υ547 φ648 χ525 ψ713 ω781 Γ551 Δ668 Θ778 Λ668 Ξ650 Π722 Σ618 Φ798 Ψ835 Ω748 ϕ560 ϵ442 ϑ547",
);
widths(
	"∑852 ∏917 ∫836 ∂533 ∇581 ∞930 ≤573 ≥573 ≠572 ≈573 →1012 ←1012 ↔1130 ⇒1012 ⇐1012 ⇔1262 ↦1012 ∈699 ∉699 ∋699 ⊂699 ⊆699 ⊃699 ⊇699 ∪684 ∩684 ∀750 ∃574 ∧714 ∨714 ∅838 ∼572 ≃572 ≅572 ≡572 ∝540 ⋯830 ∓572 ′232 ∘382 ∗456 ⊕836 ⊗836 ⊥756 ∥360 ⟨410 ⟩410 ⌊429 ⌋429 ⌈429 ⌉429 ℝ714 ℕ778 ℤ630 ℂ632 ℓ515 ℏ579 ≪833 ≫833",
);

type Kind = "letter" | "upright" | "relation" | "binary" | "punct" | "big";
const SIGNS: Record<string, [text: string, kind: Kind]> = {};
const signs = (kind: Kind, list: string): void => {
	for (const entry of list.split(" ")) {
		const [name, text] = entry.split(":") as [string, string];
		SIGNS[name] = [text, kind];
	}
};
signs(
	"letter",
	"alpha:α beta:β gamma:γ delta:δ epsilon:ϵ varepsilon:ε zeta:ζ eta:η theta:θ vartheta:ϑ iota:ι kappa:κ lambda:λ mu:μ nu:ν xi:ξ pi:π rho:ρ sigma:σ varsigma:ς tau:τ upsilon:υ phi:ϕ varphi:φ chi:χ psi:ψ omega:ω",
);
signs(
	"upright",
	"Gamma:Γ Delta:Δ Theta:Θ Lambda:Λ Xi:Ξ Pi:Π Sigma:Σ Phi:Φ Psi:Ψ Omega:Ω infty:∞ partial:∂ nabla:∇ forall:∀ exists:∃ emptyset:∅ varnothing:∅ neg:¬ lnot:¬ ldots:… dots:… cdots:⋯ prime:′ langle:⟨ rangle:⟩ lfloor:⌊ rfloor:⌋ lceil:⌈ rceil:⌉ ell:ℓ hbar:ℏ {:{ }:} %:% $:$ #:# &:& _:_ lbrace:{ rbrace:} vert:| mid:|",
);
signs(
	"relation",
	"le:≤ leq:≤ ge:≥ geq:≥ ne:≠ neq:≠ approx:≈ to:→ rightarrow:→ leftarrow:← gets:← leftrightarrow:↔ Rightarrow:⇒ implies:⇒ Leftarrow:⇐ Leftrightarrow:⇔ iff:⇔ mapsto:↦ in:∈ notin:∉ ni:∋ subset:⊂ subseteq:⊆ supset:⊃ supseteq:⊇ sim:∼ simeq:≃ cong:≅ equiv:≡ propto:∝ ll:≪ gg:≫ perp:⊥ parallel:∥",
);
signs("binary", "times:× cdot:· pm:± mp:∓ cup:∪ cap:∩ land:∧ wedge:∧ lor:∨ vee:∨ circ:∘ ast:∗ oplus:⊕ otimes:⊗ div:÷");
signs("big", "sum:∑ prod:∏ int:∫");
const FUNCTIONS = new Set("log ln lg exp sin cos tan min max arg det dim gcd lim sup inf Pr".split(" "));
const BOARD: Record<string, string> = { R: "ℝ", N: "ℕ", Z: "ℤ", C: "ℂ" };
const SPACES: Record<string, number> = { ",": 0.17, ":": 0.22, ";": 0.28, " ": 0.25, "!": -0.17, quad: 1, qquad: 2 };

export class MathError extends Error {}

type Node =
	| { type: "sign"; text: string; kind: Kind; bold?: boolean }
	| { type: "word"; text: string; bold?: boolean }
	| { type: "space"; em: number }
	| { type: "row"; items: Node[] }
	| { type: "script"; base: Node; sub: Node | null; sup: Node | null }
	| { type: "frac"; over: Node; under: Node }
	| { type: "root"; inner: Node }
	| { type: "accent"; inner: Node; mark: "bar" | "hat" | "tilde" | "vec" | "dot" };

function parse(source: string): Node {
	const tokens: string[] = source.match(/\\[A-Za-z]+\*?|\\[\s\S]|[\s\S]/gu) ?? [];
	let at = 0;
	let depth = 0;
	const skip = (): void => {
		while (/^\s$/.test(tokens[at] ?? "")) at += 1;
	};
	const row = (closed: boolean): Node => {
		depth += 1;
		if (depth > 20) throw new MathError("The maths is nested too deeply");
		const items: Node[] = [];
		for (;;) {
			skip();
			const token = tokens[at];
			if (token === undefined) {
				if (closed) throw new MathError('A "{" is not closed');
				break;
			}
			if (token === "}") {
				if (!closed) throw new MathError('A "}" closes nothing');
				at += 1;
				break;
			}
			items.push(scripted());
		}
		depth -= 1;
		return { type: "row", items };
	};
	const scripted = (): Node => {
		const token = tokens[at]!;
		const base: Node = token === "^" || token === "_" || token === "'" ? { type: "row", items: [] } : atom();
		let [sub, sup]: [Node | null, Node | null] = [null, null];
		for (;;) {
			skip();
			const mark = tokens[at];
			if (mark === "'") {
				at += 1;
				const prime: Node = { type: "sign", text: "′", kind: "upright" };
				sup = sup ? { type: "row", items: [sup, prime] } : prime;
				continue;
			}
			if (mark !== "^" && mark !== "_") break;
			at += 1;
			const script = atom();
			if (mark === "^" ? sup && !isPrime(sup) : sub) throw new MathError(`Two "${mark}" follow the same letter`);
			if (mark === "^") sup = sup ? { type: "row", items: [sup, script] } : script;
			else sub = script;
		}
		return sub || sup ? { type: "script", base, sub, sup } : base;
	};
	/** The letters of a group as they are written, spaces included. */
	const words = (): string => {
		skip();
		if (tokens[at] !== "{") throw new MathError('"\\text" and its like need "{…}"');
		const end = tokens.indexOf("}", at);
		if (end === -1) throw new MathError('A "{" is not closed');
		const text = tokens.slice(at + 1, end).join("");
		at = end + 1;
		return text;
	};
	const atom = (): Node => {
		skip();
		const token = tokens[at];
		if (token === undefined || token === "}") throw new MathError("Something is missing at the end");
		at += 1;
		if (token === "{") return row(true);
		if (token === "^" || token === "_") throw new MathError(`"${token}" follows nothing`);
		if (token[0] !== "\\") {
			if (/^\d$/.test(token)) {
				let number = token;
				while (/^\d$/.test(tokens[at] ?? "") || (/^[.,]$/.test(tokens[at] ?? "") && /^\d$/.test(tokens[at + 1] ?? "")))
					number += tokens[at++];
				return { type: "word", text: number };
			}
			if (/^\p{L}$/u.test(token)) return { type: "sign", text: token, kind: /^[\u2e80-\uffff]/.test(token) ? "upright" : "letter" };
			if (token === "-") return { type: "sign", text: "−", kind: "binary" };
			if (token === "*") return { type: "sign", text: "∗", kind: "binary" };
			return {
				type: "sign",
				text: token,
				kind: "+±×÷".includes(token) ? "binary" : "=<>≤≥≠≈→←∈".includes(token) ? "relation" : ",;".includes(token) ? "punct" : "upright",
			};
		}
		const name = token.slice(1);
		if (name in SPACES) return { type: "space", em: SPACES[name]! };
		const sign = SIGNS[name];
		if (sign) return { type: "sign", text: sign[0], kind: sign[1] };
		if (FUNCTIONS.has(name)) return { type: "word", text: name };
		switch (name) {
			case "text":
			case "mathrm":
			case "textrm":
			case "operatorname":
				return { type: "word", text: words() };
			case "mathbf":
			case "textbf":
			case "boldsymbol": {
				const text = words();
				return { type: "word", text, bold: true };
			}
			case "mathbb": {
				const text = words();
				if (!BOARD[text]) throw new MathError(`"\\mathbb{${text}}" is not known; R, N, Z and C are`);
				return { type: "sign", text: BOARD[text], kind: "upright" };
			}
			case "frac":
			case "tfrac":
			case "dfrac":
				return { type: "frac", over: atom(), under: atom() };
			case "sqrt":
				return { type: "root", inner: atom() };
			case "bar":
			case "overline":
				return { type: "accent", inner: atom(), mark: "bar" };
			case "hat":
			case "tilde":
			case "vec":
			case "dot":
				return { type: "accent", inner: atom(), mark: name };
			case "left":
			case "right":
				skip();
				return tokens[at] === "." ? ((at += 1), { type: "row", items: [] }) : atom();
			default:
				throw new MathError(`"${token}" is not known in maths here`);
		}
	};
	return row(false);
}

/** Lays maths out on a baseline at 0. Throws a `MathError` for what it does not know. */
export function layoutMaths(source: string, style: { family: FontFamily; size: number; bold: boolean }): MathBox {
	const { family } = style;
	const rule = (size: number): number => Math.max(0.6, size * 0.055);
	const letters = (text: string, size: number, italic: boolean, bold: boolean): MathBox => {
		const pieces: MathPiece[] = [];
		let x = 0;
		let run = "";
		let start = 0;
		const flush = (): void => {
			if (run) pieces.push({ kind: "text", text: run, x: start, y: 0, size, italic, bold, middle: false });
			run = "";
		};
		for (const char of text) {
			const { em, known } = graphemeWidth(char, family, face(bold, italic));
			const own = known ? em : WIDTHS[char] === undefined ? em : WIDTHS[char] / 1000;
			if (known) {
				if (!run) start = x;
				run += char;
			} else {
				flush();
				pieces.push({ kind: "text", text: char, x: x + (own * size) / 2, y: 0, size, italic, bold, middle: true });
			}
			x += own * size;
		}
		flush();
		return { pieces, w: x, up: ascentOf(family) * size * 0.82, down: size * 0.21 };
	};
	const moved = (box: MathBox, dx: number, dy: number): MathPiece[] =>
		box.pieces.map((piece) =>
			piece.kind === "stroke"
				? { ...piece, d: piece.d.replace(/(-?[\d.]+) (-?[\d.]+)/g, (_, x, y) => `${round(Number(x) + dx)} ${round(Number(y) + dy)}`) }
				: { ...piece, x: piece.x + dx, y: piece.y + dy },
		);
	const least = style.size * 0.5;
	const smaller = (size: number): number => Math.max(least, size * 0.7);

	const lay = (node: Node, size: number): MathBox => {
		switch (node.type) {
			case "space":
				return { pieces: [], w: node.em * size, up: 0, down: 0 };
			case "word":
				return letters(node.text, size, false, node.bold ?? style.bold);
			case "sign":
				if (node.kind === "big") {
					const box = letters(node.text, size * 1.25, false, false);
					return { ...box, pieces: moved(box, 0, size * 0.1), down: box.down + size * 0.1 };
				}
				return letters(node.text, size, node.kind === "letter", node.kind === "letter" && style.bold);
			case "row": {
				const out: MathBox = { pieces: [], w: 0, up: 0, down: 0 };
				let before: Kind | null = null;
				node.items.forEach((item, i) => {
					const kind = item.type === "sign" ? item.kind : "upright";
					const box = lay(item, size);
					// Room around a sign that joins two things. One at the start, as in "-1", belongs to what follows.
					const joins =
						kind === "relation" ||
						(kind === "binary" &&
							before !== null &&
							before !== "relation" &&
							before !== "binary" &&
							before !== "punct" &&
							!opens(node.items[i - 1]) &&
							i < node.items.length - 1);
					const room = size < style.size * 0.9 ? 0 : kind === "relation" ? 0.26 : 0.2;
					const word = item.type === "word" && FUNCTIONS.has(item.text) && i > 0 && !opens(node.items[i - 1]) ? 0.14 : 0;
					const next = node.items[i + 1];
					const after =
						item.type === "word" && FUNCTIONS.has(item.text) && next && !opens(next)
							? 0.14
							: kind === "punct" && size >= style.size * 0.9
								? 0.16
								: 0;
					const lead = (joins ? room : word) * size;
					out.pieces.push(...moved(box, out.w + lead, 0));
					out.w += lead + box.w + (joins ? room : after) * size;
					out.up = Math.max(out.up, box.up);
					out.down = Math.max(out.down, box.down);
					if (item.type !== "space") before = kind;
				});
				return out;
			}
			case "script": {
				const base = lay(node.base, size);
				const small = smaller(size);
				const [sup, sub] = [node.sup && lay(node.sup, small), node.sub && lay(node.sub, small)];
				// The sign for a prime stands high by itself.
				if (sup && !sub && node.sup && isPrime(node.sup)) {
					const marks = lay(node.sup, size);
					return { ...base, pieces: [...base.pieces, ...moved(marks, base.w, 0)], w: base.w + marks.w };
				}
				const raise = Math.max(size * 0.38, base.up - small * 0.45);
				const lower = Math.max(size * 0.2, base.down - small * 0.05);
				const lean = node.base.type === "sign" && node.base.kind === "letter" ? size * 0.05 : size * 0.02;
				const w = base.w + Math.max(sup ? sup.w + lean : 0, sub ? sub.w : 0) + size * 0.04;
				return {
					pieces: [...base.pieces, ...(sup ? moved(sup, base.w + lean, -raise) : []), ...(sub ? moved(sub, base.w, lower) : [])],
					w,
					up: Math.max(base.up, sup ? raise + sup.up : 0),
					down: Math.max(base.down, sub ? lower + sub.down : 0),
				};
			}
			case "frac": {
				const small = Math.max(least, size * 0.78);
				const [over, under] = [lay(node.over, small), lay(node.under, small)];
				const line = rule(size);
				const axis = -size * 0.29;
				const w = Math.max(over.w, under.w) + size * 0.2;
				const gap = size * 0.08;
				const [up, down] = [axis - line / 2 - gap - over.down, axis + line / 2 + gap + under.up];
				return {
					pieces: [
						...moved(over, (w - over.w) / 2, up),
						{ kind: "rule", x: size * 0.04, y: axis - line / 2, w: w - size * 0.08, h: line },
						...moved(under, (w - under.w) / 2, down),
					],
					w,
					up: over.up - up,
					down: down + under.down,
				};
			}
			case "root": {
				const inner = lay(node.inner, size);
				const line = rule(size);
				const top = -(inner.up + size * 0.08);
				const [low, wide] = [inner.down * 0.8, size * 0.55];
				const d = `M${round(0)} ${round(top * 0.42)}L${round(wide * 0.25)} ${round(top * 0.5)}L${round(wide * 0.55)} ${round(low)}L${round(wide)} ${round(top)}L${round(wide + inner.w + size * 0.06)} ${round(top)}`;
				return {
					pieces: [{ kind: "stroke", d, width: line }, ...moved(inner, wide + size * 0.02, 0)],
					w: wide + inner.w + size * 0.1,
					up: -top + line,
					down: Math.max(inner.down, low),
				};
			}
			case "accent": {
				const inner = lay(node.inner, size);
				const y = -(node.inner.type === "sign" && /^[acegm-su-z]$/.test(node.inner.text) ? size * 0.62 : inner.up + size * 0.02);
				const lean = node.inner.type === "sign" && node.inner.kind === "letter" ? size * 0.06 : 0;
				const middle = inner.w / 2 + lean;
				const width = rule(size);
				const half = Math.min(inner.w * 0.4, size * 0.22);
				const p = (x: number, dy: number): string => `${round(x)} ${round(y + dy)}`;
				const mark: MathPiece =
					node.mark === "bar"
						? { kind: "rule", x: lean, y: y - width / 2, w: inner.w, h: width }
						: node.mark === "dot"
							? { kind: "rule", x: middle - width, y: y - width, w: 2 * width, h: 2 * width }
							: {
									kind: "stroke",
									width,
									d:
										node.mark === "hat"
											? `M${p(middle - half, size * 0.04)}L${p(middle, -size * 0.08)}L${p(middle + half, size * 0.04)}`
											: node.mark === "tilde"
												? `M${p(middle - half, size * 0.03)}Q${p(middle - half / 2, -size * 0.1)} ${p(middle, -size * 0.02)}Q${p(middle + half / 2, size * 0.06)} ${p(middle + half, -size * 0.07)}`
												: `M${p(middle - half, 0)}L${p(middle + half, 0)}M${p(middle + half - size * 0.08, -size * 0.07)}L${p(middle + half, 0)}L${p(middle + half - size * 0.08, size * 0.07)}`,
								};
				return { pieces: [...inner.pieces, mark], w: inner.w + lean, up: Math.max(inner.up, -y + size * 0.12), down: inner.down };
			}
		}
	};
	return lay(parse(source), style.size);
}
const opens = (node: Node | undefined): boolean => node?.type === "sign" && /^[([{⟨⌊⌈|]$/.test(node.text);
const round = (value: number): number => Math.round(value * 1000) / 1000;

/**
 * Maths in a plain text, as offsets with the dollar signs. As in Pandoc, there is no space inside next to the signs and no
 * digit after the second one, so that "$5 and $6" stays money.
 */
export function findMaths(text: string): { from: number; to: number; source: string }[] {
	return [...text.matchAll(/(?<![\\$])\$(?![\s$])((?:\\.|[^$\\\n])+?)(?<!\s)\$(?![\d$])/g)].map((match) => ({
		from: match.index,
		to: match.index + match[0].length,
		source: match[1]!,
	}));
}

const isPrime = (node: Node): boolean => (node.type === "sign" ? node.text === "′" : node.type === "row" && node.items.every(isPrime));
