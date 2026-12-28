/** A small document type for tests of the contract itself: a title, a body, and a list of cards. Not for users. */
import * as Y from "yjs";
import type { AgentOp, DocumentTypeModule } from "./module.ts";
import {
	encodeTextRange,
	findUnique,
	normalizeNewlines,
	replaceText,
	resolveTextRange,
	type TextRangeData,
	textProposalPlace,
} from "./text.ts";
import { type DocAnchor, DocumentError } from "./types.ts";

const bodyOf = (doc: Y.Doc) => doc.getText("body");
const cardsOf = (doc: Y.Doc) => doc.getArray<Y.Map<unknown>>("cards");
const cardAt = (doc: Y.Doc, id: string) => cardsOf(doc).toArray().find((card) => card.get("id") === id);

export function testAnchor(doc: Y.Doc, quote: string): DocAnchor {
	const body = bodyOf(doc);
	const at = body.toString().indexOf(quote);
	if (at < 0) throw new Error(`no "${quote}" in the test document`);
	return { kind: "body", data: encodeTextRange(body, at, at + quote.length), quote, label: "Body" };
}

function guarded(op: AgentOp, current: string): void {
	if (typeof op.expected !== "string") throw new DocumentError("expected_required", `${op.op} needs expected`);
	if (op.expected !== current) {
		throw DocumentError.conflict("The content is different now", [{ address: op.address ?? "", expected: op.expected, current }]);
	}
}

export function createTestModule(type = "text"): DocumentTypeModule {
	return {
		type,
		schemaVersion: 1,
		roots: { body: "text", cards: "array", settings: "map" },
		initialize: (doc, { source }) => bodyOf(doc).insert(0, normalizeNewlines(source ?? "")),
		validate: () => [],
		proposalPlace: (live, after) => textProposalPlace(bodyOf(live), bodyOf(after).toString(), "Body", "body"),
		read(doc, { address, cursor, maxBytes }) {
			const all = address?.startsWith("card:")
				? String(cardAt(doc, address.slice(5))?.get("title") ?? "")
				: `${bodyOf(doc).toString()}\n---\n${cardsOf(doc).toArray().map((c) => `card:${c.get("id")} ${c.get("title")}`).join("\n")}`;
			const from = cursor ? Number(cursor) : 0;
			const content = all.slice(from, from + maxBytes);
			return { content, ...(from + maxBytes < all.length && { next: String(from + maxBytes) }) };
		},
		apply(doc, ops) {
			const anchors: DocAnchor[] = [];
			for (const op of ops) {
				const content = String(op.content ?? "");
				const body = bodyOf(doc);
				if (op.op === "replace") {
					const expected = op.expected;
					if (typeof expected !== "string") throw new DocumentError("expected_required", "replace needs expected");
					const at = findUnique(body.toString(), expected, { address: "body" });
					replaceText(body, at, at + expected.length, content);
					anchors.push({ kind: "body", data: encodeTextRange(body, at, at + content.length), quote: content, label: "Body" });
				} else if (op.op === "append") {
					const at = body.length;
					body.insert(at, content);
					anchors.push({ kind: "body", data: encodeTextRange(body, at, at + content.length), quote: content, label: "Body" });
				} else if (op.op === "add_card") {
					const card = new Y.Map<unknown>([["id", String(op.id)], ["title", new Y.Text(content)], ["color", "blue"]]);
					cardsOf(doc).push([card]);
				} else if (op.op === "remove_card" || op.op === "set_color") {
					const id = (op.address ?? "").slice(5);
					const card = cardAt(doc, id);
					if (!card) throw new DocumentError("address_not_found", `No ${op.address}`);
					if (op.op === "set_color") {
						guarded(op, String(card.get("color")));
						card.set("color", content);
					} else {
						guarded(op, String(card.get("title")));
						cardsOf(doc).delete(cardsOf(doc).toArray().indexOf(card));
					}
				} else throw new DocumentError("invalid_operation", `Unknown operation ${op.op}`);
			}
			return { summary: ops.map((op) => op.op).join(", "), anchors, output: "done" };
		},
		resolveAnchor(doc, anchor) {
			const range = resolveTextRange(doc, bodyOf(doc), anchor.data as TextRangeData, anchor.quote);
			if (!range) return { state: "detached" };
			return { state: "attached", order: range.from, address: "body", label: "Body", excerpt: bodyOf(doc).toString().slice(range.from, range.to) };
		},
		exportFormats: ["txt"],
		export: async (doc) => ({ bytes: new TextEncoder().encode(bodyOf(doc).toString()), mimeType: "text/plain", extension: "txt" }),
		help: 'replace {"op":"replace","expected":"old","content":"new"}',
	};
}
