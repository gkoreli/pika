/** SVG path data as PDF operators. PDF knows lines and cubic curves only. */
const COUNT: Record<string, number> = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 };
export const f = (value: number): string => String(Math.round(value * 1000) / 1000);

export function pathOps(d: string): string {
	const out: string[] = [];
	const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/g) ?? [];
	let [x, y, sx, sy] = [0, 0, 0, 0];
	/** Control point of the curve before, which S and T mirror. */
	let [cx, cy, last] = [0, 0, ""];
	let command = "";
	let i = 0;
	const curve = (x1: number, y1: number, x2: number, y2: number, x3: number, y3: number): void => {
		out.push(`${f(x1)} ${f(y1)} ${f(x2)} ${f(y2)} ${f(x3)} ${f(y3)} c`);
		[x, y] = [x3, y3];
	};
	const quad = (qx: number, qy: number, ex: number, ey: number): void => {
		[cx, cy] = [qx, qy];
		curve(x + ((qx - x) * 2) / 3, y + ((qy - y) * 2) / 3, ex + ((qx - ex) * 2) / 3, ey + ((qy - ey) * 2) / 3, ex, ey);
	};
	while (i < tokens.length) {
		if (/[a-zA-Z]/.test(tokens[i]!)) command = tokens[i++]!;
		// Numbers after a finished move are lines, and after a closed path there may be none.
		else if (command === "M") command = "L";
		else if (command === "m") command = "l";
		else if (/z/i.test(command)) throw new Error(`Bad path "${d}"`);
		const kind = command.toUpperCase();
		const count = COUNT[kind];
		if (count === undefined) throw new Error(`Bad path command "${command}"`);
		let args: number[] = [];
		// The two flags of an arc may be written without anything between them and the next number.
		while (args.length < count) {
			const token = tokens[i];
			if (token === undefined || /[a-zA-Z]/.test(token)) throw new Error(`Bad path "${d}"`);
			if (kind === "A" && (args.length === 3 || args.length === 4) && token.length > 1) {
				args.push(Number(token[0]));
				tokens[i] = token.slice(1);
			} else {
				args.push(Number(token));
				i += 1;
			}
		}
		const relative = command !== kind;
		if (relative) {
			if (kind === "H") args = [args[0]! + x];
			else if (kind === "V") args = [args[0]! + y];
			else if (kind === "A") args = [...args.slice(0, 5), args[5]! + x, args[6]! + y];
			else args = args.map((value, at) => value + (at % 2 === 0 ? x : y));
		}
		const [a, b, c, e, g, h, j] = args as [number, number, number, number, number, number, number];
		if (kind === "M") {
			[x, y, sx, sy] = [a, b, a, b];
			out.push(`${f(x)} ${f(y)} m`);
		} else if (kind === "L" || kind === "H" || kind === "V") {
			[x, y] = kind === "L" ? [a, b] : kind === "H" ? [a, y] : [x, a];
			out.push(`${f(x)} ${f(y)} l`);
		} else if (kind === "C") {
			curve(a, b, c, e, g, h);
			[cx, cy] = [c, e];
		} else if (kind === "S") {
			const [mx, my] = /[CS]/.test(last) ? [2 * x - cx, 2 * y - cy] : [x, y];
			curve(mx, my, a, b, c, e);
			[cx, cy] = [a, b];
		} else if (kind === "Q") quad(a, b, c, e);
		else if (kind === "T") {
			const [mx, my] = /[QT]/.test(last) ? [2 * x - cx, 2 * y - cy] : [x, y];
			quad(mx, my, a, b);
		} else if (kind === "A") for (const piece of arc(x, y, a, b, c, e !== 0, g !== 0, h, j)) curve(...piece);
		else {
			out.push("h");
			[x, y] = [sx, sy];
		}
		last = kind;
	}
	return out.join("\n");
}

/** An elliptic arc as cubic curves, by the conversion in appendix B.2.4 of the SVG 1.1 specification. */
function arc(
	x1: number,
	y1: number,
	rx0: number,
	ry0: number,
	turn: number,
	large: boolean,
	sweep: boolean,
	x2: number,
	y2: number,
): [number, number, number, number, number, number][] {
	let [rx, ry] = [Math.abs(rx0), Math.abs(ry0)];
	if ((x1 === x2 && y1 === y2) || rx === 0 || ry === 0) return x1 === x2 && y1 === y2 ? [] : [[x1, y1, x2, y2, x2, y2]];
	const phi = (turn * Math.PI) / 180;
	const [cos, sin] = [Math.cos(phi), Math.sin(phi)];
	const [dx, dy] = [(x1 - x2) / 2, (y1 - y2) / 2];
	const [px, py] = [cos * dx + sin * dy, -sin * dx + cos * dy];
	const grow = (px / rx) ** 2 + (py / ry) ** 2;
	if (grow > 1) [rx, ry] = [rx * Math.sqrt(grow), ry * Math.sqrt(grow)];
	const under = rx * rx * ry * ry - rx * rx * py * py - ry * ry * px * px;
	const q = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, under / (rx * rx * py * py + ry * ry * px * px)));
	const [ux, uy] = [(q * rx * py) / ry, (-q * ry * px) / rx];
	const [mx, my] = [cos * ux - sin * uy + (x1 + x2) / 2, sin * ux + cos * uy + (y1 + y2) / 2];
	const from = Math.atan2((py - uy) / ry, (px - ux) / rx);
	let sweepBy = Math.atan2((-py - uy) / ry, (-px - ux) / rx) - from;
	if (sweep && sweepBy < 0) sweepBy += 2 * Math.PI;
	if (!sweep && sweepBy > 0) sweepBy -= 2 * Math.PI;
	const pieces = Math.max(1, Math.ceil(Math.abs(sweepBy) / (Math.PI / 2) - 1e-9));
	const step = sweepBy / pieces;
	const t = (4 / 3) * Math.tan(step / 4);
	const at = (u: number, v: number): [number, number] => [mx + cos * rx * u - sin * ry * v, my + sin * rx * u + cos * ry * v];
	return Array.from({ length: pieces }, (_, i) => {
		const [a, b] = [from + i * step, from + (i + 1) * step];
		return [
			...at(Math.cos(a) - t * Math.sin(a), Math.sin(a) + t * Math.cos(a)),
			...at(Math.cos(b) + t * Math.sin(b), Math.sin(b) - t * Math.cos(b)),
			...(i === pieces - 1 ? ([x2, y2] as const) : at(Math.cos(b), Math.sin(b))),
		];
	});
}
