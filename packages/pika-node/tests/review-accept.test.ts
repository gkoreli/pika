import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { decision, fixture, hash, read } from "./review-setup.ts";

it("does not advance an edit missing from the saved bytes, even with the right hash", async () => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	const base = read(p.basePath);
	const proposed = base.replace("one", "first");
	writeFileSync(p.copyPath, proposed);
	const mine = base.replace("three", "last");
	writeFileSync(f.path, mine);
	await expect(f.set({ kind: "accept", ...decision(p, proposed), savedHash: hash(mine) })).rejects.toThrow(/saved/);
	expect(read(p.basePath)).toBe(base);
	expect(read(p.copyPath)).toBe(proposed);
	const accepted = mine.replace("one", "first");
	writeFileSync(f.path, accepted);
	expect((await f.set({ kind: "accept", ...decision(p, proposed), savedHash: hash(accepted) })).proposals).toEqual([]);
	expect(read(f.path)).toBe(accepted);
});

it("keeps a deletion open when the saved file still contains the words, including after an overlapping edit", async () => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	const base = read(p.basePath);
	const proposed = base.replace("two\n", "");
	writeFileSync(p.copyPath, proposed);
	for (const disk of [base, base.replace("two", "two more")]) {
		writeFileSync(f.path, disk);
		await expect(f.set({ kind: "accept", ...decision(p, proposed), savedHash: hash(disk) })).rejects.toThrow(/saved/);
		expect(read(p.basePath)).toBe(base);
		expect(read(f.path)).toBe(disk);
	}
});

it("does not offer a saved change twice when the next agent turn rebases after a lost reply", async () => {
	const f = fixture();
	let seed = 801;
	const random = (n: number) => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return seed % n;
	};
	await f.start();
	f.inUse.mockReturnValue(true);
	const p = await f.prepare();
	for (let i = 0; i < 18; i++) {
		const row = (text: string) => [text + "\n\n", "- " + text + "\n", "| " + text + " | 7 |\n"][i % 3]!;
		const old = Math.floor(i / 3) % 3 === 0 ? "" : row("Old");
		const next = Math.floor(i / 3) % 3 === 1 ? "" : row("Bring water");
		const head = "# Title\n\n" + row("Repeat").repeat(random(3) + 1) + row("Seats 120");
		const tail = row("Thanks") + row("Repeat") + "\nEnd\n";
		const original = head + old + tail;
		const proposal = head + next + tail;
		const owner = (s: string) => (i % 2 ? s.replace("Title", "Owner") : s.replace("End", "Done")).replaceAll("\n", "\r\n");
		// Each iteration starts with an independently prepared base and an unanswered save.
		writeFileSync(p.basePath, original);
		writeFileSync(p.copyPath, proposal);
		writeFileSync(f.path, owner(proposal));
		await f.turn("start");
		expect(read(p.copyPath)).toBe(owner(proposal));
		expect(read(p.basePath)).toBe(owner(proposal));
		expect(read(f.path)).toBe(owner(proposal));
		await f.turn("end");
	}
}, 30_000);

it("acknowledges only the saved count of matching paragraphs, list items and table rows", async () => {
	const f = fixture();
	f.inUse.mockReturnValue(true);
	await f.start();
	const p = await f.prepare();
	for (const line of ["Water\n\n", "- Water\n", "| Water | 12 |\n"]) {
		const template = (n: number) => "# Heading\n\nGiven\n\n" + line.repeat(n) + "Thanks\n";
		for (const [base, proposed] of [
			[template(2), template(1)],
			[template(1), template(2)],
			[template(1), template(1).replace("Water", "Tea")],
		] as const) {
			const owner = (s: string) => "\ufeff" + s.replace("Heading", "Owner").replaceAll("\n", "\r\n");
			writeFileSync(p.basePath, base);
			writeFileSync(p.copyPath, proposed);
			writeFileSync(f.path, owner(base));
			const command = { kind: "accept" as const, ...decision(p, proposed) };
			await expect(f.set({ ...command, savedHash: hash(owner(base)) })).rejects.toThrow(/does not contain/);
			expect(read(p.basePath)).toBe(base);
			writeFileSync(f.path, owner(proposed));
			await f.set({ ...command, savedHash: hash(owner(proposed)) });
			expect(read(p.basePath)).toBe(proposed);
			expect(read(f.path)).toBe(owner(proposed));
			await expect(f.set({ ...command, savedHash: hash(owner(proposed)) })).rejects.toThrow(/changed/);
			expect(read(f.path)).toBe(owner(proposed));
		}
	}
}, 30_000);

it("keeps the old base if the owner edited the accepted paragraph before the next turn", async () => {
	const f = fixture();
	const base = "# Plan\n\nSeats 120\n\nThanks\n";
	const proposal = base.replace("Thanks", "Bring water\n\nThanks");
	const mine = proposal.replace("Plan", "Our plan").replace("Bring water", "Bring cold water");
	writeFileSync(f.path, base);
	await f.start();
	const p = await f.prepare();
	writeFileSync(p.copyPath, proposal);
	writeFileSync(f.path, mine);
	await f.turn("start");
	expect(read(p.copyPath)).toBe(proposal);
	expect(read(p.basePath)).toBe(base);
	expect(read(f.path)).toBe(mine);
});

it("never rebases an insertion over an owner edit inside it after a lost answer", async () => {
	const f = fixture();
	await f.start();
	f.inUse.mockReturnValue(true);
	const p = await f.prepare();
	let seed = 8271;
	const draw = (n: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % n;
	for (let i = 0; i < 18; i++) {
		const row = (words: string) => [words + "\n\n", "- " + words + "\n", "| " + words + " | 42 |\n"][i % 3]!;
		const header = "# Plan\n\n" + row("Same").repeat(1 + draw(4)) + row("Seats 120");
		const tail = row("Thanks") + row("Same");
		const base = header + tail;
		const proposed = header + row("Bring water " + i) + tail;
		const mine = proposed.replace("Plan", "My plan " + i).replace("Bring water", "Bring " + ["hot", "cold", "fresh"][draw(3)] + " water");
		const encode = (s: string) => (i % 2 ? "\ufeff" + s.replaceAll("\n", "\r\n") : s);
		writeFileSync(p.basePath, encode(base));
		writeFileSync(p.copyPath, encode(proposed));
		writeFileSync(f.path, encode(mine));
		await f.turn("start");
		expect(read(p.copyPath)).toBe(encode(proposed));
		expect(read(p.basePath)).toBe(encode(base));
		expect(read(f.path)).toBe(encode(mine));
		await f.turn("end");
	}
}, 30000);

it("keeps a deletion open when the owner changed a nearby title but the paragraph is still there", async () => {
	const f = fixture();
	const before = "# T\n\nBring water\n\n\n\n| 1 | 42 |\n";
	const after = "# T\n\n\n\n| 1 | 42 |\n";
	writeFileSync(f.path, before);
	await f.start();
	const p = await f.prepare();
	writeFileSync(p.copyPath, after);
	const mine = before.replace("# T", "# Title");
	writeFileSync(f.path, mine);
	await expect(f.set({ kind: "accept", ...decision(p, after), savedHash: hash(mine) })).rejects.toThrow(/changed|does not contain/);
	expect(read(p.basePath)).toBe(before);
	expect(read(p.copyPath)).toBe(after);
	await f.turn("start");
	await f.turn("end");
	expect((await f.list()).proposals[0]?.state).toBe("open");
	expect(read(f.path)).toBe(mine);
	expect(read(p.copyPath)).not.toContain("Bring water");
});
