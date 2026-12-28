/**
 * Seeded random sequence generator for the outbox model test (no external library).
 * Generates realistic + adversarial interleavings across two addresses, up to three pages,
 * open/committed cells (including after holder ends), row pages, range pastes, comments,
 * undo, document close while page stays, "Close and lose edits", background sender beside
 * an open window, BFCache returns, agent deletions, storage faults, transaction stepping,
 * Web Lock delays/absence, freeze/wake, and cut connections.
 */
import type { Action, AddressId, PageId } from "./actions.ts";

class Rng {
	#state: number;
	constructor(seed: number) {
		this.#state = seed >>> 0 || 1;
	}
	next(): number {
		// mulberry32
		this.#state = (this.#state + 0x6d2b79f5) | 0;
		let t = Math.imul(this.#state ^ (this.#state >>> 15), 1 | this.#state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	}
	int(min: number, maxInclusive: number): number {
		return min + Math.floor(this.next() * (maxInclusive - min + 1));
	}
	pick<T>(items: readonly T[]): T {
		return items[Math.floor(this.next() * items.length)]!;
	}
	chance(p: number): boolean {
		return this.next() < p;
	}
}

export interface GeneratorOptions {
	minSteps?: number;
	maxSteps?: number;
}

const PAGES: readonly PageId[] = [1, 2, 3];
const ADDRESSES: readonly AddressId[] = ["table", "slides"];

export function generateSequence(seed: number, options: GeneratorOptions = {}): Action[] {
	const rng = new Rng(seed);
	const length = rng.int(options.minSteps ?? 12, options.maxSteps ?? 32);
	const actions: Action[] = [];

	const openPages = new Map<PageId, Set<AddressId>>();
	const aliveClients = new Set<PageId>();
	const frozenPages = new Set<PageId>();
	const openCellOn = new Set<PageId>();
	const openRowPages = new Map<PageId, Set<number>>();
	const offlinePages = new Set<PageId>();
	const pausedNetPages = new Set<PageId>();
	let idbSlow = false;
	let idbFull = false;
	let idbSilent = false;
	let wordSeq = 1;
	const nextWord = () => `W${String(wordSeq++).padStart(4, "0")}`;

	const profileRoll = rng.next();
	const profile =
		profileRoll < 0.14 ? "txn-boundary" : profileRoll < 0.24 ? "ended-field" : profileRoll < 0.34 ? "background-and-discard" : "mixed";

	// Browser configuration profile: plain HTTP, Web Lock release lag, or slow/full DB right at opening.
	if ((profile === "mixed" || profile === "ended-field") && rng.chance(0.18)) {
		actions.push({ do: "locksEnabled", on: false });
	} else if (profile === "mixed" && rng.chance(0.15)) {
		actions.push({ do: "lockDelay", ms: rng.pick([50, 200, 500]) });
	}
	if (profile === "mixed" && rng.chance(0.08)) {
		if (rng.chance(0.5)) {
			idbFull = true;
			actions.push({ do: "idbFull", on: true });
		} else {
			idbSlow = true;
			actions.push({ do: "idbSlow", on: true });
		}
	}

	const primary: AddressId = profile === "txn-boundary" || profile === "ended-field" || rng.chance(0.65) ? "table" : "slides";
	const secondary: AddressId = primary === "table" ? "slides" : "table";
	actions.push({ do: "open", page: 1, address: primary });
	openPages.set(1, new Set([primary]));
	aliveClients.add(1);

	if (profile === "txn-boundary") {
		const targetRow = rng.int(0, 2);
		const useOffline = rng.chance(0.4);
		actions.push({ do: useOffline ? "offline" : "pauseNet", page: 1 });
		if (useOffline) offlinePages.add(1);
		else pausedNetPages.add(1);
		const editKind = rng.next();
		if (editKind < 0.5) {
			actions.push({ do: "editCell", page: 1, row: targetRow, word: nextWord(), checkExpected: true });
		} else if (editKind < 0.75) {
			actions.push({ do: "typeInCell", page: 1, row: targetRow, word: nextWord(), column: "name" });
			actions.push({ do: "commitCell", page: 1 });
		} else {
			actions.push({ do: "editRowPage", page: 1, row: targetRow, word: nextWord() });
			openRowPages.set(1, new Set([targetRow]));
		}
		if (rng.chance(0.55)) actions.push({ do: "agentDeleteRow", row: targetRow });
		else actions.push({ do: "agentEditCell", row: targetRow, value: `agent_${seed}` });
		idbSlow = true;
		actions.push({ do: "idbSlow", on: true });
		actions.push({ do: useOffline ? "online" : "resumeNet", page: 1 });
		offlinePages.delete(1);
		pausedNetPages.delete(1);
		actions.push({ do: "stepTx" });
		if (useOffline) actions.push({ do: "stepTx" });
		if (rng.chance(0.75)) {
			openPages.delete(1);
			aliveClients.delete(1);
			openRowPages.delete(1);
			actions.push({ do: rng.chance(0.8) ? "crash" : "close", page: 1 });
		}
	} else if (profile === "ended-field") {
		// Type into an open cell, end page 1's holder (plain HTTP claim, BFCache return, or silent lock loss + claim),
		// then keep typing and/or commit in that field.
		const targetRow = rng.int(0, 2);
		actions.push({ do: "typeInCell", page: 1, row: targetRow, word: nextWord(), column: "name" });
		openCellOn.add(1);
		actions.push({ do: "tick", ms: 250 });
		const endHow = rng.next();
		if (endHow < 0.35) {
			actions.push({ do: "bfcacheReturn", page: 1 });
		} else if (endHow < 0.7) {
			actions.push({ do: "hide", page: 1 });
			actions.push({ do: "loseLocks", page: 1 });
			actions.push({ do: "open", page: 2, address: "table" });
			openPages.set(2, new Set(["table"]));
			aliveClients.add(2);
			actions.push({ do: "show", page: 1 });
		} else {
			actions.push({ do: "open", page: 2, address: "table" });
			openPages.set(2, new Set(["table"]));
			aliveClients.add(2);
		}
		if (rng.chance(0.65)) {
			actions.push({ do: "typeInCell", page: 1, row: targetRow, word: nextWord(), column: "name" });
		}
		if (rng.chance(0.8)) {
			actions.push({ do: "commitCell", page: 1 });
			openCellOn.delete(1);
		}
	} else if (profile === "background-and-discard") {
		// Exercise background sender beside an open window, closeDoc while page stays, and "Close and lose edits".
		actions.push({ do: "open", page: 1, address: secondary });
		openPages.get(1)!.add(secondary);
		actions.push({ do: "offline", page: 1 });
		offlinePages.add(1);
		actions.push({ do: "editCell", page: 1, row: 0, word: nextWord() });
		actions.push({ do: "typeText", page: 1, slide: 0, word: nextWord() });
		if (rng.chance(0.5)) {
			// Close one document while page 1 stays open (triggers BackgroundSender), and open page 2's background sender.
			actions.push({ do: "closeDoc", page: 1, address: secondary });
			openPages.get(1)!.delete(secondary);
			actions.push({ do: "openBackground", page: 2 });
			aliveClients.add(2);
		} else {
			// "Close and lose edits" (sometimes while IDB is full or slow).
			if (rng.chance(0.55)) {
				idbFull = true;
				actions.push({ do: "idbFull", on: true });
			}
			actions.push({ do: "discardLocal", page: 1, address: primary });
			openPages.get(1)!.delete(primary);
			openCellOn.delete(1);
			openRowPages.delete(1);
		}
	}

	if (profile === "mixed" && rng.chance(0.45)) {
		actions.push({ do: "open", page: 2, address: primary });
		openPages.set(2, new Set([primary]));
		aliveClients.add(2);
	}
	if (profile === "mixed" && rng.chance(0.35)) {
		const hostPage: PageId = rng.pick([1, 2]);
		actions.push({ do: "open", page: hostPage, address: secondary });
		const set = openPages.get(hostPage) ?? new Set<AddressId>();
		set.add(secondary);
		openPages.set(hostPage, set);
		aliveClients.add(hostPage);
	}
	if (profile === "mixed" && rng.chance(0.2)) {
		const bgPage: PageId = aliveClients.has(2) ? 3 : 2;
		actions.push({ do: "openBackground", page: bgPage });
		aliveClients.add(bgPage);
	}

	const alivePages = (): PageId[] => [...aliveClients].filter((p) => !frozenPages.has(p));
	const aliveWithAnyDoc = (): PageId[] => alivePages().filter((p) => (openPages.get(p)?.size ?? 0) > 0);
	const aliveWith = (addr: AddressId): PageId[] => alivePages().filter((p) => openPages.get(p)?.has(addr));

	for (let step = 0; step < length; step++) {
		const alive = alivePages();
		const withDoc = aliveWithAnyDoc();
		const tablePages = aliveWith("table");
		const slidePages = aliveWith("slides");

		if (alive.length === 0) {
			if (frozenPages.size > 0 && rng.chance(0.6)) {
				const p = rng.pick([...frozenPages]);
				frozenPages.delete(p);
				actions.push({ do: rng.chance(0.35) ? "bfcacheReturn" : "wake", page: p });
			} else {
				const p = rng.pick(PAGES);
				const addr = rng.pick(ADDRESSES);
				actions.push({ do: "open", page: p, address: addr });
				const set = openPages.get(p) ?? new Set<AddressId>();
				set.add(addr);
				openPages.set(p, set);
				aliveClients.add(p);
			}
			continue;
		}

		if (idbSlow && rng.chance(0.42)) {
			actions.push({ do: "stepTx" });
			if (rng.chance(0.4)) actions.push({ do: "stepTx" });
			if (rng.chance(0.5) && alive.length > 0) {
				const p = rng.pick(alive);
				openPages.delete(p);
				aliveClients.delete(p);
				openCellOn.delete(p);
				openRowPages.delete(p);
				offlinePages.delete(p);
				pausedNetPages.delete(p);
				actions.push({ do: rng.chance(0.75) ? "crash" : "close", page: p });
			}
			continue;
		}

		const roll = rng.next();

		if (roll < 0.3 && withDoc.length > 0) {
			// Owner edits (cell, open cell, range paste, row page, slide text, comment, undo)
			const sub = rng.next();
			if (sub < 0.18 && tablePages.length > 0) {
				const p = rng.pick(tablePages);
				actions.push({ do: "editCell", page: p, row: rng.int(0, 2), word: nextWord(), checkExpected: rng.chance(0.65) });
			} else if (sub < 0.36 && tablePages.length > 0) {
				const p = rng.pick(tablePages);
				if (openCellOn.has(p) && rng.chance(0.55)) {
					if (rng.chance(0.75)) {
						actions.push({ do: "commitCell", page: p });
					} else {
						actions.push({ do: "cancelCell", page: p });
					}
					openCellOn.delete(p);
				} else {
					actions.push({
						do: "typeInCell",
						page: p,
						row: rng.int(0, 2),
						word: nextWord(),
						column: rng.chance(0.25) ? "count" : "name",
					});
					openCellOn.add(p);
				}
			} else if (sub < 0.46 && tablePages.length > 0) {
				const p = rng.pick(tablePages);
				const row = rng.int(0, 2);
				const opened = openRowPages.get(p);
				if (opened && opened.size > 0 && rng.chance(0.3)) {
					const r = rng.pick([...opened]);
					opened.delete(r);
					actions.push({ do: "closeRowPage", page: p, row: r });
				} else {
					actions.push({ do: "editRowPage", page: p, row, word: nextWord() });
					const set = opened ?? new Set<number>();
					set.add(row);
					openRowPages.set(p, set);
				}
			} else if (sub < 0.54 && tablePages.length > 0) {
				const p = rng.pick(tablePages);
				actions.push({ do: "pasteRange", page: p, word: nextWord() });
			} else if (sub < 0.65 && tablePages.length > 0) {
				const p = rng.pick(tablePages);
				if (!openCellOn.has(p) && rng.chance(0.5)) {
					actions.push({ do: "correctCell", page: p });
					openCellOn.add(p);
				} else if (rng.chance(0.5)) {
					actions.push({ do: "discardCell", page: p });
				} else {
					actions.push({ do: "undoTable", page: p });
				}
			} else if (sub < 0.83 && slidePages.length > 0) {
				const p = rng.pick(slidePages);
				if (rng.chance(0.8)) {
					actions.push({ do: "typeText", page: p, slide: rng.int(0, 1), word: nextWord() });
				} else {
					actions.push({ do: "undoText", page: p });
				}
			} else {
				const p = rng.pick(withDoc);
				const addr = rng.pick([...openPages.get(p)!]);
				if (rng.chance(0.8)) {
					actions.push({ do: "addComment", page: p, address: addr, word: nextWord(), reply: rng.chance(0.45) });
				} else {
					actions.push({ do: "discardRefused", page: p, address: addr });
				}
			}
		} else if (roll < 0.44) {
			// Agent / other writer actions (conflicts, deletions)
			const sub = rng.next();
			if (sub < 0.38) {
				actions.push({ do: "agentEditCell", row: rng.int(0, 2), value: `agent_${step}` });
			} else if (sub < 0.64) {
				actions.push({ do: "agentDeleteRow", row: rng.int(0, 2) });
			} else if (sub < 0.84) {
				actions.push({ do: "agentDeleteSlide", slide: rng.int(0, 1) });
			} else if (sub < 0.94) {
				actions.push({ do: "agentDeleteThread", address: rng.pick(ADDRESSES) });
			} else {
				actions.push({ do: "agentDeleteDoc", address: secondary });
			}
		} else if (roll < 0.68) {
			// Browser page & document lifecycle
			const sub = rng.next();
			if (sub < 0.14) {
				const p = rng.pick(PAGES);
				const addr = rng.pick(ADDRESSES);
				if (!frozenPages.has(p)) {
					actions.push({ do: "open", page: p, address: addr });
					const set = openPages.get(p) ?? new Set<AddressId>();
					set.add(addr);
					openPages.set(p, set);
					aliveClients.add(p);
				}
			} else if (sub < 0.24 && withDoc.length > 0) {
				const p = rng.pick(withDoc);
				const addr = rng.pick([...openPages.get(p)!]);
				openPages.get(p)!.delete(addr);
				if (addr === "table") {
					openCellOn.delete(p);
					openRowPages.delete(p);
				}
				actions.push({ do: "closeDoc", page: p, address: addr });
			} else if (sub < 0.31 && alive.length > 0) {
				const p = rng.pick(alive);
				const addr = rng.pick(ADDRESSES);
				openPages.get(p)?.delete(addr);
				if (addr === "table") {
					openCellOn.delete(p);
					openRowPages.delete(p);
				}
				actions.push({ do: "discardLocal", page: p, address: addr });
			} else if (sub < 0.38) {
				const p = rng.pick(PAGES);
				if (!frozenPages.has(p)) {
					actions.push({ do: "openBackground", page: p });
					aliveClients.add(p);
				}
			} else if (sub < 0.47) {
				actions.push({ do: "hide", page: rng.pick(alive) });
			} else if (sub < 0.55) {
				actions.push({ do: "show", page: rng.pick(alive) });
			} else if (sub < 0.64) {
				const p = rng.pick(alive);
				frozenPages.add(p);
				actions.push({ do: "freeze", page: p });
				if (rng.chance(0.55)) actions.push({ do: "loseLocks", page: p });
			} else if (sub < 0.74 && frozenPages.size > 0) {
				const p = rng.pick([...frozenPages]);
				frozenPages.delete(p);
				actions.push({ do: rng.chance(0.4) ? "bfcacheReturn" : "wake", page: p });
			} else if (sub < 0.8) {
				actions.push({ do: "bfcacheReturn", page: rng.pick(alive) });
			} else if (sub < 0.89) {
				const p = rng.pick(alive);
				openPages.delete(p);
				aliveClients.delete(p);
				openCellOn.delete(p);
				openRowPages.delete(p);
				actions.push({ do: rng.chance(0.55) ? "close" : "crash", page: p });
			} else if (sub < 0.95 && withDoc.length > 0) {
				const p = rng.pick(withDoc);
				const addr = rng.pick([...openPages.get(p)!]);
				openPages.set(p, new Set([addr]));
				openCellOn.delete(p);
				openRowPages.delete(p);
				actions.push({ do: "reload", page: p, address: addr });
			} else if (withDoc.length > 0) {
				const p = rng.pick(withDoc);
				const addr = rng.pick([...openPages.get(p)!]);
				actions.push({ do: "claim", page: p, address: addr });
			}
		} else if (roll < 0.83) {
			// Storage & lock faults + transaction stepping
			const sub = rng.next();
			if (sub < 0.2) {
				idbSlow = !idbSlow;
				actions.push({ do: "idbSlow", on: idbSlow });
			} else if (sub < 0.34 && idbSlow) {
				actions.push({ do: "stepTx" });
			} else if (sub < 0.5) {
				idbFull = !idbFull;
				actions.push({ do: "idbFull", on: idbFull });
			} else if (sub < 0.6) {
				actions.push({ do: "idbClose", page: rng.chance(0.5) ? rng.pick(alive) : undefined });
			} else if (sub < 0.7) {
				actions.push({ do: "idbDropComplete" });
			} else if (sub < 0.78) {
				idbSilent = !idbSilent;
				actions.push({ do: "idbSilent", on: idbSilent });
			} else if (sub < 0.85) {
				actions.push({ do: "idbHangTx" });
			} else if (sub < 0.92) {
				actions.push({ do: "localQuota", chars: rng.pick([300, 1_200, 5_000_000]) });
			} else {
				actions.push({ do: "lockDelay", ms: rng.pick([0, 50, 200]) });
			}
		} else {
			// Connection faults & virtual clock advance
			const sub = rng.next();
			const p = rng.pick(alive);
			if (sub < 0.22) {
				offlinePages.add(p);
				actions.push({ do: "offline", page: p });
			} else if (sub < 0.5) {
				const target = offlinePages.size > 0 ? rng.pick([...offlinePages]) : p;
				offlinePages.delete(target);
				if (!idbSlow && rng.chance(0.5)) {
					idbSlow = true;
					actions.push({ do: "idbSlow", on: true });
				}
				actions.push({ do: "online", page: target });
			} else if (sub < 0.62) {
				actions.push({ do: "dropBeforeServer", page: p });
			} else if (sub < 0.72) {
				actions.push({ do: "dropAfterServer", page: p });
			} else if (sub < 0.82) {
				pausedNetPages.add(p);
				actions.push({ do: "pauseNet", page: p });
			} else if (sub < 0.92) {
				const target = pausedNetPages.size > 0 ? rng.pick([...pausedNetPages]) : p;
				pausedNetPages.delete(target);
				if (!idbSlow && rng.chance(0.55)) {
					idbSlow = true;
					actions.push({ do: "idbSlow", on: true });
				}
				actions.push({ do: "resumeNet", page: target });
			} else {
				actions.push({ do: "tick", ms: rng.pick([50, 250, 1_100, 5_500]) });
			}
		}
	}

	return actions;
}
