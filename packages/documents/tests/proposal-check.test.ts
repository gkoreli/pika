import { expect, it } from "vitest";
import * as Y from "yjs";
import { checkProposal, forkDocument, type ProposalPatch } from "../src/proposal-check.ts";
import { restoreContent } from "../src/restore.ts";
import { createTestModule } from "../src/testing.ts";

const model = createTestModule();
function make(text: string) {
	const d = new Y.Doc();
	d.getText("body").insert(0, text);
	return d;
}
const words = (d: Y.Doc) => d.getText("body").toString();
function write(d: Y.Doc, from: number, to: number, value: string) {
	d.transact(() => {
		const t = d.getText("body");
		if (to > from) t.delete(from, to - from);
		if (value) t.insert(from, value);
	});
}
function propose(live: Y.Doc, fn: (doc: Y.Doc) => void): ProposalPatch {
	const fork = forkDocument(live, model);
	const base = Y.encodeSnapshot(Y.snapshot(fork));
	let update!: Uint8Array;
	fork.once("update", (u: Uint8Array) => {
		update = u;
	});
	fork.transact(() => fn(fork));
	fork.destroy();
	return { base, update };
}
it("agrees with a splice model for 2,000 seeded replacements, neighbor edits and concurrent typing", () => {
	let seed = 78415;
	const random = (n: number) => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return Math.floor((seed * n) / 2 ** 32);
	};
	for (let i = 0; i < 2000; i++) {
		const n = 4 + random(40),
			initial = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUV".slice(0, n);
		const live = make(initial);
		// Use an ordinary owner id, sometimes the original author and
		// sometimes another device. Repeated characters cannot rescue an id.
		if (i % 2) live.clientID = 1 + random(123456);
		const a = random(n),
			b = a + 1 + random(n - a),
			proposed = i % 5 === 0 ? "" : "MINE";
		const c = random(n + 1),
			d = c + random(n - c + 1),
			owner = c === d || i % 3 ? "OWNER" : "";
		const p = propose(live, (f) => write(f, a, b, proposed));
		write(live, c, d, owner);
		const before = Y.encodeStateAsUpdate(live);
		const result = checkProposal(live, p, model);
		const separate = d < a || c > b;
		expect(result.ok, JSON.stringify({ i, a, b, c, d, proposed, owner, result })).toBe(separate);
		expect(Y.encodeStateAsUpdate(live)).toEqual(before);
		if (result.ok) {
			Y.applyUpdate(live, p.update);
			const events = [
				[a, b, proposed],
				[c, d, owner],
			] as [number, number, string][];
			let expected = initial;
			for (const [from, to, value] of events.sort((x, y) => y[0] - x[0])) expected = expected.slice(0, from) + value + expected.slice(to);
			expect(words(live)).toBe(expected);
		}
		live.destroy();
	}
});
it("allows the owner to keep typing before an inserted paragraph, including the original client", () => {
	const live = make("Sentence.");
	const p = propose(live, (d) => write(d, 9, 9, "\n\nNext."));
	write(live, 9, 9, " More.");
	expect(checkProposal(live, p, model)).toEqual({ ok: true });
	Y.applyUpdate(live, p.update);
	expect(words(live)).toBe("Sentence. More.\n\nNext.");
});
it("refuses changes to either end of a replacement, to both neighbors of an insertion, and edit then undo", () => {
	for (const edit of [
		(d: Y.Doc) => write(d, 3, 3, "!"),
		(d: Y.Doc) => write(d, 7, 7, "!"),
		(d: Y.Doc) => write(d, 3, 7, "slow"),
		(d: Y.Doc) => write(d, 0, 12, ""),
		(d: Y.Doc) => {
			write(d, 3, 7, "slow");
			write(d, 3, 7, "fast");
		},
	]) {
		const live = make("So fast now.");
		const p = propose(live, (d) => write(d, 3, 7, "slow"));
		edit(live);
		expect(checkProposal(live, p, model).ok).toBe(false);
	}
	const live = make("ABC");
	const add = propose(live, (d) => write(d, 1, 1, "x"));
	write(live, 0, 2, "");
	expect(checkProposal(live, add, model).ok).toBe(false);
});
it("checks the container, all its descendants, a new map field and validation on the merged result", () => {
	const live = make("abc");
	const settings = live.getMap("settings");
	settings.set("file", new Y.Text("hello"));
	const clear = propose(live, (d) => d.getMap("settings").delete("file"));
	const change = propose(live, (d) => (d.getMap("settings").get("file") as Y.Text).insert(2, "there"));
	const rename = propose(live, (d) => d.getMap("settings").set("new", "agent"));
	settings.set("new", "owner");
	expect(checkProposal(live, rename, model).ok).toBe(false);
	(settings.get("file") as Y.Text).insert(2, "owner");
	expect(checkProposal(live, clear, model).ok).toBe(false);
	settings.delete("file");
	expect(checkProposal(live, change, model).ok).toBe(false);
	const invalid = propose(live, (d) => write(d, 1, 2, "!"));
	expect(checkProposal(live, invalid, { ...model, validate: (d) => (words(d).includes("!") ? ["bad"] : []) }).ok).toBe(false);
});
it("checks only the places that restoring an older version rewrote", () => {
	const d = make("one two three");
	const a = propose(d, (f) => write(f, 0, 3, "1")),
		b = propose(d, (f) => write(f, 8, 13, "3"));
	restoreContent(d, make("ONE two three"), model.roots);
	expect(checkProposal(d, a, model).ok).toBe(false);
	expect(checkProposal(d, b, model).ok).toBe(true);
});

it("allows independent insertions across old tombstones but refuses two writers in the same gap", () => {
	for (let at = 0; at <= 10; at++)
		for (let other = 0; other <= 10; other++) {
			const live = make("abc0123defghij");
			write(live, 3, 7, "");
			const p = propose(live, (f) => write(f, at, at, "A"));
			write(live, other, other, "B");
			const checked = checkProposal(live, p, model);
			expect(checked.ok, JSON.stringify({ at, other, checked })).toBe(at !== other);
			if (checked.ok) {
				Y.applyUpdate(live, p.update);
				const want = "abcdefghij".split("");
				want.splice(other, 0, "B");
				want.splice(at + Number(other < at), 0, "A");
				expect(words(live)).toBe(want.join(""));
			}
			live.destroy();
		}
});
it("does not duplicate a paragraph the owner has already appended", () => {
	const live = make("Hello.");
	const p = propose(live, (f) => write(f, 6, 6, "\n\nNext."));
	write(live, 6, 6, "\n\nNext.");
	expect(checkProposal(live, p, model).ok).toBe(false);
});
it("keeps independent proposals applicable and invalidates overlapping ones in either order", () => {
	for (const first of [0, 1]) {
		const live = make("one two three");
		const patches = [propose(live, (f) => write(f, 0, 3, "1")), propose(live, (f) => write(f, 8, 13, "3"))];
		const same = propose(live, (f) => write(f, 0, 3, "I"));
		for (const i of [first, 1 - first]) {
			expect(checkProposal(live, patches[i]!, model).ok).toBe(true);
			Y.applyUpdate(live, patches[i]!.update);
		}
		expect(checkProposal(live, same, model).ok).toBe(false);
		expect(words(live)).toBe("1 two 3");
	}
});

it("does not append to a paragraph that disappeared, at either edge of the document", () => {
	for (const at of [0, 3]) {
		const live = make("ABC");
		const patch = propose(live, (d) => write(d, at, at, "x"));
		write(live, 0, 3, "");
		expect(checkProposal(live, patch, model).ok).toBe(false);
	}
	const empty = make("");
	const first = propose(empty, (d) => write(d, 0, 0, "First"));
	expect(checkProposal(empty, first, model).ok).toBe(true);
});
