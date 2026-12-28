// @vitest-environment jsdom
/** Case B6: `SourceController.#readFiles()` defers while an IME composition is active and flushes once it settles. */
import { addTypstFile, deleteTypstFile, typstModule } from "@pika/docs-source";
import { createMemoryDocuments } from "@pika/documents/memory";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TypstController } from "../src/documents/modes/typst/controller";
import type { TypesetEngine } from "../src/documents/modes/typst/engine/engine";

const engine = (): TypesetEngine => ({ compile: async () => null, outline: async () => [], dispose() {} }) as unknown as TypesetEngine;

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	document.body.innerHTML = "";
	vi.useRealTimers();
});

describe("SourceController composition safety (Case B6)", () => {
	it("defers #readFiles() while an IME composition is active and applies it after compositionend settles", async () => {
		const backend = createMemoryDocuments({
			modules: [typstModule],
			seed: [{ id: "doc", type: "typst", title: "Paper", source: "= Main\n" }],
		});
		const session = backend.client.open("doc");
		await vi.advanceTimersByTimeAsync(20);
		const partId = session.doc.transact(() => addTypstFile(session.doc, "part.typ", "= Part\n"), session.localOrigin);
		const controller = new TypstController(session, engine);
		const stop = controller.use();
		controller.open(partId);
		expect(controller.state.get().activeId).toBe(partId);

		// Start an active IME composition on a connected input inside the document.
		const input = document.createElement("textarea");
		document.body.appendChild(input);
		input.focus();
		input.dispatchEvent(new Event("compositionstart", { bubbles: true }));

		// Remote edit deletes the active file while the user is mid-composition.
		session.doc.transact(() => deleteTypstFile(session.doc, partId), "remote");

		// Active file must NOT swap out from under the active composition.
		expect(controller.state.get().activeId).toBe(partId);
		expect(controller.state.get().files.some((f) => f.id === partId)).toBe(true);

		// End composition and allow the 100ms settle window (WRITTEN_MS) to finish.
		input.dispatchEvent(new Event("compositionend", { bubbles: true }));
		// Still held during the 100ms post-composition commit window.
		vi.advanceTimersByTime(50);
		expect(controller.state.get().activeId).toBe(partId);

		// Once settled, deferred #readFiles() runs and updates files / activeId cleanly.
		vi.advanceTimersByTime(60);
		expect(controller.state.get().files.some((f) => f.id === partId)).toBe(false);
		expect(controller.state.get().activeId).not.toBe(partId);

		stop();
		vi.advanceTimersByTime(250);
		session.close();
	});
});
