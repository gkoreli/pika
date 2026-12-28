/**
 * Named model tests written in the plain-English action language.
 * TLA+ counterexamples live beside them in `tla.model.ts`.
 */
import { describe, expect, it } from "vitest";
import { type Action, formatSequence } from "./actions.ts";
import { assertSequence, shrinkSequence } from "./harness.ts";

describe("outbox model — named scenarios", () => {
	it("preserves text typed in a slide when IndexedDB is slow and the tab closes at once", async () => {
		await assertSequence([
			{ do: "open", page: 1, address: "slides" },
			{ do: "offline", page: 1 },
			{ do: "idbSlow", on: true },
			{ do: "typeText", page: 1, slide: 0, word: "W0001" },
			{ do: "close", page: 1 },
			{ do: "idbSlow", on: false },
			{ do: "open", page: 2, address: "slides" },
		]);
	});

	it("keeps a cell edit once when the answer is lost after the server applied it and the page reloads", async () => {
		await assertSequence([
			{ do: "open", page: 1, address: "table" },
			{ do: "dropAfterServer", page: 1 },
			{ do: "editCell", page: 1, row: 0, word: "W0001" },
			{ do: "tick", ms: 100 },
			{ do: "reload", page: 1, address: "table" },
		]);
	});

	it("handles open cell -> commit -> refused by agent -> Correct it -> cancel -> Correct it -> commit", async () => {
		await assertSequence([
			{ do: "open", page: 1, address: "table" },
			{ do: "offline", page: 1 },
			{ do: "typeInCell", page: 1, row: 0, word: "W0001", column: "name" },
			{ do: "commitCell", page: 1 },
			{ do: "agentEditCell", row: 0, value: "AgentVal" },
			{ do: "online", page: 1 },
			{ do: "tick", ms: 200 },
			{ do: "correctCell", page: 1 },
			{ do: "typeInCell", page: 1, row: 0, word: "W0002", column: "name" },
			{ do: "cancelCell", page: 1 },
			{ do: "correctCell", page: 1 },
			{ do: "cancelCell", page: 1 },
			{ do: "discardCell", page: 1 },
		]);
	});

	it("keeps both edits when two tabs edit one table offline, tab A closes, and tab B comes online (two pages at rest)", async () => {
		await assertSequence(
			[
				{ do: "open", page: 1, address: "table" },
				{ do: "open", page: 2, address: "table" },
				{ do: "offline", page: 1 },
				{ do: "offline", page: 2 },
				{ do: "editCell", page: 1, row: 0, word: "W0001" },
				{ do: "close", page: 1 },
				{ do: "editCell", page: 2, row: 1, word: "W0002" },
				{ do: "online", page: 2 },
				{ do: "tick", ms: 300 },
			],
			{ restMode: "two" },
		);
	});

	it("preserves fallen words on the server when an agent deletes a slide while the owner types", async () => {
		await assertSequence([
			{ do: "open", page: 1, address: "slides" },
			{ do: "offline", page: 1 },
			{ do: "agentDeleteSlide", slide: 0 },
			{ do: "typeText", page: 1, slide: 0, word: "W0001" },
			{ do: "online", page: 1 },
			{ do: "tick", ms: 500 },
		]);
	});

	it("returns a refused single-cell edit once when an agent deletes the row while offline (fresh page at rest)", async () => {
		await assertSequence(
			[
				{ do: "open", page: 1, address: "table" },
				{ do: "offline", page: 1 },
				{ do: "editCell", page: 1, row: 1, word: "W0001" },
				{ do: "agentDeleteRow", row: 1 },
				{ do: "online", page: 1 },
				{ do: "tick", ms: 300 },
				{ do: "reload", page: 1, address: "table" },
			],
			{ restMode: "fresh" },
		);
	});

	it("delivers an offline comment once after reload and handles a refused reply on a deleted thread", async () => {
		await assertSequence([
			{ do: "open", page: 1, address: "slides" },
			{ do: "addComment", page: 1, address: "slides", word: "W0001" },
			{ do: "tick", ms: 200 },
			{ do: "offline", page: 1 },
			{ do: "addComment", page: 1, address: "slides", word: "W0002", reply: true },
			{ do: "agentDeleteThread", address: "slides" },
			{ do: "online", page: 1 },
			{ do: "tick", ms: 300 },
			{ do: "discardRefused", page: 1, address: "slides" },
		]);
	});

	it("keeps two addresses isolated when one encounters an error or offline edit", async () => {
		await assertSequence([
			{ do: "open", page: 1, address: "table" },
			{ do: "open", page: 1, address: "slides" },
			{ do: "offline", page: 1 },
			{ do: "editCell", page: 1, row: 0, word: "W0001" },
			{ do: "typeText", page: 1, slide: 0, word: "W0002" },
			{ do: "reload", page: 1, address: "table" },
		]);
	});

	it("preserves row page text across offline edit, close, and reopen", async () => {
		await assertSequence([
			{ do: "open", page: 1, address: "table" },
			{ do: "offline", page: 1 },
			{ do: "editRowPage", page: 1, row: 0, word: "W0001" },
			{ do: "closeRowPage", page: 1, row: 0 },
			{ do: "close", page: 1 },
			{ do: "open", page: 2, address: "table" },
		]);
	});

	it("returns a range paste when offline or reloaded, and delivers it once when online", async () => {
		await assertSequence([
			{ do: "open", page: 1, address: "table" },
			{ do: "pasteRange", page: 1, word: "W0001" },
			{ do: "tick", ms: 200 },
			{ do: "offline", page: 1 },
			{ do: "pasteRange", page: 1, word: "W0002" },
			{ do: "online", page: 1 },
			{ do: "tick", ms: 200 },
			{ do: "discardRefused", page: 1, address: "table" },
		]);
	});

	it("reopens holder on back/forward cache return without losing edits", async () => {
		await assertSequence([
			{ do: "open", page: 1, address: "table" },
			{ do: "offline", page: 1 },
			{ do: "editCell", page: 1, row: 0, word: "W0001" },
			{ do: "freeze", page: 1 },
			{ do: "bfcacheReturn", page: 1 },
			{ do: "online", page: 1 },
		]);
	});

	it("allows loss of an open cell within 200ms of a visible crash, and preserves it after 200ms or when hidden", async () => {
		// Visible crash within 200ms -> allowed loss.
		await assertSequence([
			{ do: "open", page: 1, address: "table" },
			{ do: "typeInCell", page: 1, row: 0, word: "W0001" },
			{ do: "tick", ms: 50 },
			{ do: "crash", page: 1 },
			{ do: "open", page: 2, address: "table" },
		]);

		// Crash after 250ms (past 200ms throttle) -> preserved via claim.
		await assertSequence([
			{ do: "open", page: 1, address: "table" },
			{ do: "typeInCell", page: 1, row: 0, word: "W0002" },
			{ do: "tick", ms: 250 },
			{ do: "crash", page: 1 },
			{ do: "open", page: 2, address: "table" },
			{ do: "claim", page: 2, address: "table" },
		]);

		// Hidden crash within 50ms -> preserved via page-end mirror + claim.
		await assertSequence([
			{ do: "open", page: 1, address: "table" },
			{ do: "typeInCell", page: 1, row: 0, word: "W0003" },
			{ do: "hide", page: 1 },
			{ do: "tick", ms: 50 },
			{ do: "crash", page: 1 },
			{ do: "open", page: 2, address: "table" },
			{ do: "claim", page: 2, address: "table" },
		]);
	});

	it("shrinks a failing sequence to a minimal readable counterexample", async () => {
		const padded: Action[] = [
			{ do: "open", page: 1, address: "slides" },
			{ do: "tick", ms: 50 },
			{ do: "open", page: 1, address: "table" },
			{ do: "offline", page: 1 },
			{ do: "editCell", page: 1, row: 0, word: "W0001" },
			{ do: "tick", ms: 50 },
			{ do: "idbFull", on: true },
			{ do: "editCell", page: 1, row: 1, word: "W0002" },
			{ do: "close", page: 1 },
			{ do: "open", page: 2, address: "table" },
			{ do: "tick", ms: 50 },
		];
		const run = async (candidate: readonly Action[]) => {
			const fullIdx = candidate.findIndex((a) => a.do === "idbFull" && a.on);
			const editIdx = candidate.findIndex((a, i) => i > fullIdx && a.do === "editCell");
			if (fullIdx >= 0 && editIdx > fullIdx) {
				return {
					ok: false,
					stepsRun: editIdx + 1,
					violation: {
						step: editIdx + 1,
						rule: "synthetic:lost",
						message: "simulated loss after IndexedDB full",
					},
				};
			}
			return { ok: true, stepsRun: candidate.length };
		};
		const shrunk = await shrinkSequence(padded, { run });
		expect(shrunk).toBeDefined();
		expect(shrunk!.actions.length).toBe(2);
		expect(formatSequence(shrunk!.actions)).toContain("IndexedDB becomes full");
	});
});
