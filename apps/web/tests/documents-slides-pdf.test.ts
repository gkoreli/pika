import { Blob as NodeBlob } from "node:buffer";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { initDeck, readDeck, runOps } from "@pika/docs-slides";
import type { DocumentSession } from "@pika/documents";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { pdfFile } from "../src/documents/modes/slides/pdf";

const loaded: string[] = [];
beforeEach(() => {
	loaded.length = 0;
	// The one of jsdom has no streams.
	vi.stubGlobal("Blob", NodeBlob);
	vi.stubGlobal("fetch", async (url: string) => {
		loaded.push(path.basename(url));
		const clean = decodeURIComponent(url.replace(/[?#].*/, "")).replace(/^\/@fs/, "");
		const root = path.resolve(import.meta.dirname, "..");
		return new Response(new Uint8Array(readFileSync(existsSync(clean) ? clean : path.join(root, clean))));
	});
});
afterEach(() => vi.unstubAllGlobals());

function sessionWith(text: string): DocumentSession {
	const doc = new Y.Doc();
	initDeck(doc, { title: "One" });
	runOps(doc, [{ op: "add_slide", layout: "title", content: { title: text } }] as unknown as Parameters<typeof runOps>[1]);
	expect(readDeck(doc).slides).toHaveLength(2);
	return { doc, summary: { get: () => ({ title: "Plan: Q3/Q4" }) } } as unknown as DocumentSession;
}

it("gives a PDF as a file, and loads the Chinese fonts only for a deck that has Chinese", async () => {
	const { filename, blob } = await pdfFile(sessionWith("Hello"));
	expect(filename).toBe("Plan  Q3 Q4.pdf");
	expect(blob.type).toBe("application/pdf");
	expect(await blob.slice(0, 8).text()).toBe("%PDF-1.7");
	expect(loaded.join(" ")).not.toContain("NotoSerif");
	await pdfFile(sessionWith("交接"));
	expect(loaded.join(" ")).toContain("NotoSerifSC-Bold");
	expect(loaded.join(" ")).not.toContain("Rare");
}, 30_000);

it("says which characters on which slide it cannot write, and what to do", async () => {
	await expect(pdfFile(sessionWith("Party 🎉"))).rejects.toThrow(/🎉 on slide 2\. Remove them, or choose “Print…”/);
}, 30_000);
