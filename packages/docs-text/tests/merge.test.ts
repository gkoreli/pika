import { describe, expect, it } from "vitest";
import { applyChanges, conflictsIn, holds, hunks, merge, pick } from "../src/merge.ts";

const EN = "The quick brown fox jumps over the lazy dog. It was a sunny day in the park.\n";
const ZH = "日志过长时，服务端会清理。客户端重连时只需要补上缺少的部分。\n";
const clean = (base: string, mine: string, theirs: string) => {
	const parts = merge(base, mine, theirs);
	expect(conflictsIn(parts)).toBe(0);
	return pick(parts, "mine");
};

describe("hunks", () => {
	it("takes whole words", () => {
		expect(hunks("a sunny day", "a rainy day")).toEqual([{ from: 2, to: 7, insert: "rainy" }]);
		expect(hunks("été", "étés")).toEqual([{ from: 0, to: 3, insert: "étés" }]);
	});

	it("sees a change of the very first line end", () => {
		for (const [before, after] of [["\n", ""], ["\nabc\n", "x"], ["\n\na", "\na"], ["a", "\na"]] as const) expect(applyChanges(before, hunks(before, after))).toBe(after);
	});

	it("does not widen a change over the next one", () => {
		for (const [before, after] of [["a_b", "c_d"], ["é_a_é b", "e_b_è c"], ["x_y_z", "_y_"]] as const) expect(applyChanges(before, hunks(before, after))).toBe(after);
	});
});

describe("merge", () => {
	it("keeps both edits of one paragraph", () => {
		expect(clean(EN, EN.replace("sunny", "rainy"), EN.replace("quick brown", "slow red"))).toBe("The slow red fox jumps over the lazy dog. It was a rainy day in the park.\n");
		expect(clean(ZH, ZH.replace("只需要", "仅需"), ZH.replace("过长时", "超过 256 KB 时"))).toBe("日志超过 256 KB 时，服务端会清理。客户端重连时仅需补上缺少的部分。\n");
	});

	it("takes the same edit of both once", () => {
		const both = EN.replace("lazy", "tired");
		expect(clean(EN, both, both)).toBe(both);
	});

	it.each([
		["the same word", EN, EN.replace("lazy", "tired"), EN.replace("lazy", "sleepy")],
		["words next to each other", EN, EN.replace("lazy dog", "lazy cat"), EN.replace("lazy dog", "sleepy dog")],
		["two insertions at one place", ZH, ZH.replace("清理。", "清理。我写的。"), ZH.replace("清理。", "清理。别人写的。")],
		["a word in a deleted paragraph", `One.\n\n${EN}\nTwo.\n`, `One.\n\n${EN.replace("sunny", "rainy")}\nTwo.\n`, "One.\n\nTwo.\n"],
	])("finds a conflict: %s", (_name, base, mine, theirs) => {
		const parts = merge(base, mine, theirs);
		expect(conflictsIn(parts)).toBe(1);
		expect(pick(parts, "mine")).toBe(mine);
		expect(pick(parts, "theirs")).toBe(theirs);
	});

	it("decides only the places in conflict", () => {
		const base = `${EN}\n${ZH}`;
		const parts = merge(base, base.replace("lazy", "tired").replace("只需要", "仅需"), base.replace("lazy", "sleepy").replace("服务端", "服务器"));
		expect(pick(parts, "mine")).toBe(base.replace("lazy", "tired").replace("只需要", "仅需").replace("服务端", "服务器"));
		expect(pick(parts, "theirs")).toBe(base.replace("lazy", "sleepy").replace("只需要", "仅需").replace("服务端", "服务器"));
	});

	it("never drops what a side wrote, in random edits", () => {
		let seed = 7;
		const random = (below: number) => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			return (seed >> 8) % below;
		};
		const words = "日志 过长 时，服务端 会 清理。 😀 é_a naïve_é x_y_z don't The quick brown fox jumps over lazy dog sunny day park unhappily".split(" ");
		const some = (count: number, make: () => string, joiner: string) => Array.from({ length: count }, make).join(joiner);
		const text = () => (random(4) ? "" : "\n") + some(4 + random(8), () => `${some(3 + random(16), () => words[random(words.length)]!, random(3) ? " " : "")}\n`, random(2) ? "\n" : "");
		let made = 0;
		const edit = (from: string, tag: string) => {
			let to = from;
			const tags: string[] = [];
			for (let n = 1 + random(3); n > 0; n--) {
				const chars = [...to];
				const at = random(chars.length);
				const written = `${tag}${made++}Z`;
				tags.push(written);
				chars.splice(at, random(3) ? 0 : random(30), random(2) ? ` ${written} ` : written);
				to = chars.join("");
			}
			// A later edit of the same side may have taken out an earlier one.
			return { text: to, tags: tags.filter((written) => to.includes(written)) };
		};
		let conflicts = 0;
		for (let n = 0; n < 8_000; n++) {
			const base = text();
			const [mine, theirs] = [edit(base, "MINE"), edit(base, "THEIRS")];
			if (applyChanges(base, hunks(base, mine.text)) !== mine.text) throw new Error(`hunks: ${JSON.stringify([base, mine.text])}`);
			expect(pick(merge(base, mine.text, base), "theirs")).toBe(mine.text);
			expect(pick(merge(base, base, theirs.text), "mine")).toBe(theirs.text);
			const parts = merge(base, mine.text, theirs.text);
			if (conflictsIn(parts) > 0) conflicts++;
			const [withMine, withTheirs] = [pick(parts, "mine"), pick(parts, "theirs")];
			const lost = [...mine.tags.filter((tag) => !withMine.includes(tag)), ...theirs.tags.filter((tag) => !withTheirs.includes(tag))];
			if (lost.length > 0) throw new Error(`lost ${lost}: ${JSON.stringify([base, mine.text, theirs.text])}`);
			if (conflictsIn(parts) === 0) for (const tag of [...mine.tags, ...theirs.tags]) expect(withMine).toContain(tag);
		}
		expect(conflicts).toBeGreaterThan(100);
		expect(conflicts).toBeLessThan(4_000);
	}, 60_000);

	it("merges the largest file a node sends", () => {
		const big = Array.from({ length: 6_500 }, (_, i) => `Line ${i} with some more prose to fill this line up to about eighty chars.\n`).join("");
		expect(clean(big, big.replace("Line 30 ", "Line thirty "), big.replace("Line 6000 ", "Line six thousand "))).toBe(big.replace("Line 30 ", "Line thirty ").replace("Line 6000 ", "Line six thousand "));
	});
});

describe("holds", () => {
	it.each(["Bring water\n\n", "- water\n", "| water | 20 |\n"])("recognises one copy of a repeated row %j and no fewer", (row) => {
		const text = (count: number) => "# Plan\n\nSeats 120\n\n" + row.repeat(count) + "Thanks\n";
		for (let n = 1; n <= 5; n++) {
			for (const [base, sent] of [
				[text(n - 1), text(n)],
				[text(n), text(n - 1)],
			] as const) {
				const mine = (s: string) => s.replace("# Plan", "# Our plan");
				expect(holds(mine(base), base, sent)).toBe(false);
				expect(holds(mine(sent), base, sent)).toBe(true);
			}
		}
	});
});
