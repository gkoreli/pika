import { DocumentError } from "@pika/documents";
import * as Y from "yjs";
import { type Applied, type DiagramElement, initDiagram, type Op, readDiagram, runOps } from "../src/index.ts";

export const make = (): Y.Doc => {
	const doc = new Y.Doc();
	initDiagram(doc);
	return doc;
};
export const get = <T extends DiagramElement>(doc: Y.Doc, id: string): T =>
	readDiagram(doc).pages[0]!.elements.find((el) => el.id === id) as T;

/** Like the document authority: runs on a copy, and publishes only if nothing was thrown. */
export function apply(doc: Y.Doc, ops: Op[]): Applied {
	const copy = new Y.Doc();
	Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
	const result = copy.transact(() => runOps(copy, ops));
	Y.applyUpdate(doc, Y.encodeStateAsUpdate(copy, Y.encodeStateVector(doc)));
	return result;
}
export function refused(doc: Y.Doc, ops: Op[]): DocumentError {
	const before = JSON.stringify(readDiagram(doc));
	try {
		apply(doc, ops);
	} catch (error) {
		if (!(error instanceof DocumentError)) throw error;
		if (JSON.stringify(readDiagram(doc)) !== before) throw new Error("A refused operation left something behind");
		return error;
	}
	throw new Error("The operation was not refused");
}
export function seeded(seed: number): () => number {
	let s = seed;
	return () => {
		s = (s * 48271) % 2147483647;
		return s / 2147483647;
	};
}
