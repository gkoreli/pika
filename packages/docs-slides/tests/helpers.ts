import { DocumentError } from "@pika/documents";
import * as Y from "yjs";
import {
	type Applied,
	contentOf,
	elsOf,
	findElement,
	findSlide,
	initDeck,
	plainText,
	type Op,
	readDeck,
	runOps,
	type Slide,
	type SlideElement,
} from "../src/index.ts";

export function deck(title = "Deck"): Y.Doc {
	const doc = new Y.Doc();
	initDeck(doc, { title });
	return doc;
}

export function fork(doc: Y.Doc): Y.Doc {
	const copy = new Y.Doc();
	Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
	return copy;
}

/** Exchanges everything both ways and checks that both sides read the same deck. */
export function sync(a: Y.Doc, b: Y.Doc): void {
	const fromA = Y.encodeStateAsUpdate(a, Y.encodeStateVector(b));
	const fromB = Y.encodeStateAsUpdate(b, Y.encodeStateVector(a));
	Y.applyUpdate(b, fromA);
	Y.applyUpdate(a, fromB);
	if (JSON.stringify(readDeck(a)) !== JSON.stringify(readDeck(b))) throw new Error("The replicas differ after the exchange");
}

export const firstSlide = (doc: Y.Doc): Slide => readDeck(doc).slides[0]!;
export const element = (doc: Y.Doc, id: string): SlideElement =>
	readDeck(doc)
		.slides.flatMap((slide) => slide.elements)
		.find((el) => el.id === id)!;
export const textOf = (doc: Y.Doc, id: string): string => {
	const el = element(doc, id);
	return "text" in el ? plainText(el.text) : "";
};
export const ytext = (doc: Y.Doc, id: string): Y.Text => findElement(contentOf(doc), id).el.get("text");
export const elementCount = (doc: Y.Doc, slide: string): number => elsOf(findSlide(contentOf(doc), slide)).size;

/** Like the document authority: runs on a copy, and publishes only if nothing was thrown. */
export function applyOps(doc: Y.Doc, ops: Op[]): ({ ok: true } & Applied) | { ok: false; code: string; error: string; details: any } {
	const copy = fork(doc);
	let result: Applied;
	try {
		result = copy.transact(() => runOps(copy, ops));
	} catch (error) {
		if (!(error instanceof DocumentError)) throw error;
		return { ok: false, code: error.code, error: error.message, details: error.details };
	}
	Y.applyUpdate(doc, Y.encodeStateAsUpdate(copy, Y.encodeStateVector(doc)), "agent");
	return { ok: true, ...result };
}
