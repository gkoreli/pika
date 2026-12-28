/**
 * Layered layout of one level of a figure: every line leads from one layer to a later one, layers are ordered so that few
 * lines cross, and each thing stands as close as it can to what it is connected with. The steps are those of Sugiyama,
 * Tagawa and Toda (1981); places in a layer are found by isotonic regression.
 *
 * Works in `u` (along the flow) and `v` (across it), so that one direction is written once.
 */

export interface Item {
	id: string;
	/** Size along and across the flow. */
	du: number;
	dv: number;
}
export interface Link {
	from: string;
	to: string;
	/** Length that a label needs along the flow. */
	label?: number;
}
export interface Rules {
	/** Things that stand in one layer. */
	sameLayer?: readonly (readonly string[])[];
	/** The first stands before the second along the flow. */
	before?: readonly (readonly [string, string])[];
	/** The first stands before the second across the flow. */
	beside?: readonly (readonly [string, string])[];
	/** Things that stand on one line along the flow. */
	inLine?: readonly (readonly string[])[];
	/** Layers from a spanning tree only, so that children stand under their parent whatever else is connected. */
	tree?: boolean;
	gapU?: number;
	gapV?: number;
}
/** Middle of each item. */
export type Places = Map<string, { u: number; v: number }>;

class Sets {
	readonly #up = new Map<string, string>();
	find(id: string): string {
		const up = this.#up.get(id);
		if (up === undefined || up === id) return id;
		const root = this.find(up);
		this.#up.set(id, root);
		return root;
	}
	join(a: string, b: string): void {
		const [p, q] = [this.find(a), this.find(b)];
		if (p !== q) this.#up.set(q, p);
	}
}

/** Links without the ones that close a ring, which are turned around. */
function acyclic(ids: readonly string[], links: readonly [string, string][]): [string, string][] {
	const next = new Map<string, string[]>(ids.map((id) => [id, []]));
	for (const [a, b] of links) next.get(a)!.push(b);
	const state = new Map<string, 1 | 2>();
	const back = new Set<string>();
	const visit = (id: string): void => {
		state.set(id, 1);
		for (const to of next.get(id)!) {
			if (state.get(to) === 1) back.add(`${id}\n${to}`);
			else if (!state.has(to)) visit(to);
		}
		state.set(id, 2);
	};
	// Things nothing leads to come first, then the order in which they were made.
	const entered = new Set(links.map(([, to]) => to));
	for (const id of [...ids.filter((entry) => !entered.has(entry)), ...ids]) if (!state.has(id)) visit(id);
	return links.map(([a, b]) => (back.has(`${a}\n${b}`) ? [b, a] : [a, b]));
}

function layersOf(items: readonly Item[], links: readonly Link[], rules: Rules): Map<string, number> {
	const known = new Set(items.map((item) => item.id));
	const sets = new Sets();
	for (const group of rules.sameLayer ?? []) for (const id of group) if (known.has(id) && known.has(group[0]!)) sets.join(group[0]!, id);
	const ids = [...new Set(items.map((item) => sets.find(item.id)))];
	const strict = (rules.before ?? [])
		.filter(([a, b]) => known.has(a) && known.has(b))
		.map(([a, b]): [string, string] => [sets.find(a), sets.find(b)]);
	const own = links.map(({ from, to }): [string, string] => [sets.find(from), sets.find(to)]);
	const pairs = new Map([...strict, ...own].filter(([a, b]) => a !== b).map((pair) => [pair.join("\n"), pair]));
	let edges = acyclic(ids, [...pairs.values()]);
	if (rules.tree) {
		const reached = new Set<string>();
		const entered = new Set(edges.map(([, to]) => to));
		const queue = ids.filter((id) => !entered.has(id));
		for (const id of queue) reached.add(id);
		const kept: [string, string][] = [];
		for (let id = queue.shift(); id !== undefined; id = queue.shift())
			for (const [a, b] of edges)
				if (a === id && !reached.has(b)) {
					reached.add(b);
					kept.push([a, b]);
					queue.push(b);
				}
		edges = kept;
	}
	const layer = new Map(ids.map((id) => [id, 0]));
	for (let round = 0; round < ids.length; round += 1) {
		let changed = false;
		for (const [a, b] of edges)
			if (layer.get(b)! < layer.get(a)! + 1) {
				layer.set(b, layer.get(a)! + 1);
				changed = true;
			}
		if (!changed) break;
	}
	// What only leads somewhere stands right before it, not at the far start.
	for (const id of [...ids].sort((a, b) => layer.get(b)! - layer.get(a)!)) {
		if (edges.some(([, to]) => to === id)) continue;
		const targets = edges.filter(([from]) => from === id).map(([, to]) => layer.get(to)!);
		if (targets.length > 0) layer.set(id, Math.min(...targets) - 1);
	}
	return new Map(items.map((item) => [item.id, layer.get(sets.find(item.id))!]));
}

interface Cell {
	id: string;
	dv: number;
	layer: number;
	prior: Cell[];
	next: Cell[];
	/** Part of a long line and not a thing. */
	bend: boolean;
}

function crossings(layers: readonly Cell[][]): number {
	let sum = 0;
	for (let i = 0; i + 1 < layers.length; i += 1) {
		const place = new Map(layers[i + 1]!.map((cell, k) => [cell, k]));
		const ends = layers[i]!.flatMap((cell) => cell.next.map((to) => place.get(to)!).sort((a, b) => a - b));
		for (let a = 0; a < ends.length; a += 1) for (let b = a + 1; b < ends.length; b += 1) if (ends[a]! > ends[b]!) sum += 1;
	}
	return sum;
}

/** Puts pairs in one layer into the order the rules ask for, moving as little as possible. */
function obey(layer: Cell[], beside: readonly (readonly [string, string])[]): Cell[] {
	const out = [...layer];
	for (let round = 0; round < out.length; round += 1) {
		let changed = false;
		for (const [a, b] of beside) {
			const [i, j] = [out.findIndex((cell) => cell.id === a), out.findIndex((cell) => cell.id === b)];
			if (i === -1 || j === -1 || i < j) continue;
			out.splice(j, 0, ...out.splice(i, 1));
			changed = true;
		}
		if (!changed) break;
	}
	return out;
}

function order(layers: Cell[][], beside: readonly (readonly [string, string])[]): Cell[][] {
	let now = layers.map((layer) => obey(layer, beside));
	let best = now;
	let least = crossings(now);
	for (let round = 0; round < 24 && least > 0; round += 1) {
		const down = round % 2 === 0;
		now = now.map((layer) => [...layer]);
		for (let k = 1; k < now.length; k += 1) {
			const i = down ? k : now.length - 1 - k;
			const fixed = new Map(now[down ? i - 1 : i + 1]!.map((cell, at) => [cell, at]));
			const wish = new Map(
				now[i]!.map((cell, at) => {
					const ends = (down ? cell.prior : cell.next).map((other) => fixed.get(other)!).sort((a, b) => a - b);
					// Median and mean in turn: one gets out of the traps of the other.
					const middle =
						round % 4 < 2
							? (ends[Math.floor((ends.length - 1) / 2)]! + ends[Math.ceil((ends.length - 1) / 2)]!) / 2
							: ends.reduce((sum, value) => sum + value, 0) / ends.length;
					return [cell, ends.length === 0 ? at : middle];
				}),
			);
			now[i] = obey(
				[...now[i]!].sort((a, b) => wish.get(a)! - wish.get(b)!),
				beside,
			);
		}
		const count = crossings(now);
		if (count < least) {
			best = now;
			least = count;
		}
	}
	return best;
}

/** Places nearest to the wishes that keep the distances: pool adjacent violators. */
function fit(wishes: readonly number[], weights: readonly number[], offsets: readonly number[]): number[] {
	const blocks: { sum: number; weight: number; count: number }[] = [];
	wishes.forEach((wish, i) => {
		blocks.push({ sum: (wish - offsets[i]!) * weights[i]!, weight: weights[i]!, count: 1 });
		while (blocks.length > 1) {
			const [a, b] = [blocks.at(-2)!, blocks.at(-1)!];
			if (a.sum / a.weight <= b.sum / b.weight) break;
			blocks.splice(-2, 2, { sum: a.sum + b.sum, weight: a.weight + b.weight, count: a.count + b.count });
		}
	});
	return blocks.flatMap((block) => new Array<number>(block.count).fill(block.sum / block.weight)).map((value, i) => value + offsets[i]!);
}

export function layered(items: readonly Item[], links: readonly Link[], rules: Rules = {}): Places {
	const { gapU = 56, gapV = 32, beside = [], inLine = [] } = rules;
	const out: Places = new Map();
	if (items.length === 0) return out;
	const own = links.filter((link) => link.from !== link.to);
	const layer = layersOf(items, own, rules);
	const cells = new Map(
		items.map((item): [string, Cell] => [
			item.id,
			{ id: item.id, dv: item.dv, layer: layer.get(item.id)!, prior: [], next: [], bend: false },
		]),
	);
	const low = Math.min(...layer.values());
	const layers: Cell[][] = Array.from({ length: Math.max(...layer.values()) - low + 1 }, () => []);
	for (const cell of cells.values()) {
		cell.layer -= low;
		layers[cell.layer]!.push(cell);
	}
	const labels = new Array<number>(layers.length).fill(0);
	// Things on one line are tied like connected ones, only more tightly, or something would be ordered in between.
	const ties = inLine
		.flatMap((group) => group.slice(1).map((to, i): Link => ({ from: group[i]!, to })))
		.filter((tie) => cells.has(tie.from) && cells.has(tie.to));
	for (const link of [...own, ...ties, ...ties, ...ties]) {
		let [a, b] = [cells.get(link.from)!, cells.get(link.to)!];
		if (a.layer > b.layer) [a, b] = [b, a];
		if (a.layer === b.layer) continue;
		const middle = Math.floor((a.layer + b.layer - 1) / 2);
		labels[middle] = Math.max(labels[middle]!, link.label ?? 0);
		let last = a;
		for (let i = a.layer + 1; i < b.layer; i += 1) {
			const bend: Cell = { id: `${link.from}>${link.to}/${i}`, dv: 4, layer: i, prior: [last], next: [], bend: true };
			last.next.push(bend);
			layers[i]!.push(bend);
			last = bend;
		}
		last.next.push(b);
		b.prior.push(last);
	}
	const sorted = order(layers, beside);

	const place = new Map<Cell, number>();
	const offsets = sorted.map((list) => {
		let at = 0;
		return list.map((cell, i) => {
			if (i > 0)
				at +=
					(list[i - 1]!.dv + cell.dv) / 2 + (cell.bend && list[i - 1]!.bend ? gapV / 3 : cell.bend || list[i - 1]!.bend ? gapV / 2 : gapV);
			return at;
		});
	});
	sorted.forEach((list, i) => {
		for (const [k, cell] of list.entries()) place.set(cell, offsets[i]![k]! - offsets[i]!.at(-1)! / 2);
	});
	const lines = inLine.map((group) => group.flatMap((id) => cells.get(id) ?? []));
	for (let round = 0; round < 40; round += 1) {
		const down = round % 2 === 0;
		for (let k = 0; k < sorted.length; k += 1) {
			const i = down ? k : sorted.length - 1 - k;
			const list = sorted[i]!;
			if (list.length === 0) continue;
			const weights: number[] = [];
			const wishes = list.map((cell) => {
				// Early rounds pull towards one side, the last ones towards both.
				const near = round > 30 ? [...cell.prior, ...cell.next] : down ? cell.prior : cell.next;
				let [sum, weight] = [0, 0];
				for (const other of near) {
					// Long lines should be straight, so their bends hold together firmly.
					const pull = cell.bend && other.bend ? 8 : cell.bend || other.bend ? 2 : 1;
					sum += place.get(other)! * pull;
					weight += pull;
				}
				for (const line of lines)
					if (line.includes(cell))
						for (const other of line)
							if (other !== cell) {
								sum += place.get(other)! * 50;
								weight += 50;
							}
				let wish = weight === 0 ? place.get(cell)! : sum / weight;
				for (const [a, b] of beside) {
					const other = cells.get(a === cell.id ? b : b === cell.id ? a : "");
					if (!other || other.layer === cell.layer) continue;
					const apart = (cell.dv + other.dv) / 2 + gapV;
					if (a === cell.id && wish > place.get(other)! - apart) [wish, weight] = [place.get(other)! - apart, 50];
					if (b === cell.id && wish < place.get(other)! + apart) [wish, weight] = [place.get(other)! + apart, 50];
				}
				weights.push(Math.max(0.1, weight));
				return wish;
			});
			fit(wishes, weights, offsets[i]!).forEach((value, at) => place.set(list[at]!, value));
		}
	}

	// The pull above comes close to a common line. Here one of the two goes there, if its neighbours leave room for that.
	const reach = (cell: Cell, to: number): boolean => {
		const [list, own] = [sorted[cell.layer]!, offsets[cell.layer]!];
		const k = list.indexOf(cell);
		const [prior, next] = [list[k - 1], list[k + 1]];
		return (
			(!prior || to - place.get(prior)! >= own[k]! - own[k - 1]! - 0.01) && (!next || place.get(next)! - to >= own[k + 1]! - own[k]! - 0.01)
		);
	};
	for (const line of lines)
		line.slice(1).forEach((cell, i) => {
			const other = line[i]!;
			if (reach(cell, place.get(other)!)) place.set(cell, place.get(other)!);
			else if (i === 0 && reach(other, place.get(cell)!)) place.set(other, place.get(cell)!);
		});

	const deep = sorted.map((list) => Math.max(0, ...list.map((cell) => (cell.bend ? 0 : items.find((item) => item.id === cell.id)!.du))));
	let u = 0;
	sorted.forEach((list, i) => {
		if (i > 0) u += deep[i - 1]! / 2 + Math.max(gapU, labels[i - 1]! + 32) + deep[i]! / 2;
		for (const cell of list) if (!cell.bend) out.set(cell.id, { u, v: place.get(cell)! });
	});
	return out;
}
