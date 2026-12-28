import { readdirSync, readFileSync } from "node:fs";

const FIXTURES = new URL("../fixtures/markdown/", import.meta.url);

/** Copies of Markdown files that people and agents wrote for this repository. They do not follow the originals: a new or changed README must not change what is tested. */
export function corpus(): { path: string; source: string }[] {
	const paths = readdirSync(FIXTURES).filter((name) => name.endsWith(".md")).sort();
	return paths.map((path) => ({ path, source: readFileSync(new URL(path, FIXTURES), "utf8") }));
}

/** One of the files, by its name. */
export function fixture(path: string): string {
	return readFileSync(new URL(path, FIXTURES), "utf8");
}

/** A seed made from a name (FNV-1a), so that what is tested in one file does not depend on the others. */
export function seedOf(name: string): number {
	let hash = 0x811c9dc5;
	for (let i = 0; i < name.length; i++) hash = Math.imul(hash ^ name.charCodeAt(i), 0x01000193);
	return hash >>> 0;
}

/** Mulberry32: the same numbers for the same seed. */
export function random(seed: number): { int(below: number): number; pick<T>(items: readonly T[]): T } {
	let state = seed;
	const next = () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const int = (below: number) => Math.floor(next() * below);
	return { int, pick: (items) => items[int(items.length)] };
}
