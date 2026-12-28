import { createMemoryDocuments } from "@pika/documents/memory";
import type { AgentOp, DocumentSession } from "@pika/documents";
import { describe, expect, it } from "vitest";
import {
	contentOf,
	deleteElements,
	elementAnchor,
	readDeck,
	replaceText,
	setBox,
	slideAnchor,
	slidesModule,
	textAnchor,
} from "../src/index.ts";
import { deck, textOf, ytext } from "./helpers.ts";

const live = (session: DocumentSession) =>
	new Promise<void>((resolve) => {
		const check = () => session.connection.get().state === "live" && resolve();
		session.connection.subscribe(check);
		check();
	});
async function setup() {
	const documents = createMemoryDocuments({ modules: [slidesModule] });
	const { id } = await documents.client.create({ type: "slides", title: "Deck title", idempotencyKey: "k" });
	const session = documents.client.open(id);
	await live(session);
	const title = readDeck(session.doc).slides[0]!.elements[0]!.id;
	const agent = (name: string) => documents.agent({ sessionId: name, name });
	const rev = (address: string) =>
		agent("x")
			.read(id, { address })
			.content.match(/ rev=(\S+)/)![1]!;
	return { documents, id, session, title, agent, rev };
}

describe("slides as a document type", () => {
	it("starts with the title on the first slide", async () => {
		const { session, title } = await setup();
		expect(textOf(session.doc, title)).toBe("Deck title");
		expect(slidesModule.validate(session.doc)).toEqual([]);
	});
	it("lets the second of two agents see a conflict with the present content", async () => {
		const { id, title, agent, rev, session } = await setup();
		const base = rev(title);
		agent("a").edit(id, [{ op: "update", id: title, base, set: { text: "From A" } }]);
		let error: any;
		try {
			agent("b").edit(id, [{ op: "update", id: title, base, set: { text: "From B" } }]);
		} catch (caught) {
			error = caught;
		}
		expect(error).toMatchObject({
			code: "conflict",
			details: { conflicts: [{ address: title, field: "content", current: expect.stringContaining("From A") }] },
		});
		await session.flush();
		expect(textOf(session.doc, title)).toBe("From A");
	});
	it("reverts one agent change and keeps what the owner did elsewhere", async () => {
		const { id, title, agent, rev, session } = await setup();
		const { change } = agent("a").edit(id, [{ op: "update", id: title, base: rev(title), set: { text: "Changed" } }]);
		await session.flush();
		session.doc.transact(() => setBox(contentOf(session.doc), title, { x: 5 }), session.localOrigin);
		await session.flush();
		expect(await session.revertChange(change.id)).toEqual({ ok: true });
		await session.flush();
		expect(textOf(session.doc, title)).toBe("Deck title");
		expect(readDeck(session.doc).slides[0]!.elements[0]!.x).toBe(5);
	});
	it("reverts formatting, a moved shape, and a new slide", async () => {
		const { id, title, agent, rev, session } = await setup();
		const before = JSON.stringify(readDeck(session.doc));
		for (const op of [
			{ op: "update", id: title, base: rev(title), set: { text: "**Deck** title" } },
			{ op: "update", id: title, base: rev(title), set: { x: 1, y: 2, fill: "accent" } },
			{ op: "add_slide", layout: "two", content: { title: "x", left: "- a" } },
			{
				op: "theme",
				id: "ink",
				base: agent("x")
					.read(id)
					.content.match(/ rev=(\S+)/)![1]!,
			},
		] as AgentOp[]) {
			const { change } = agent("a").edit(id, [op]);
			await session.flush();
			expect(await session.revertChange(change.id), op.op).toEqual({ ok: true });
			await session.flush();
			expect(JSON.stringify(readDeck(session.doc)), op.op).toBe(before);
		}
	});
	it("restores an old version", async () => {
		const { session, title } = await setup();
		const before = JSON.stringify(readDeck(session.doc));
		const version = await session.createVersion("first");
		session.doc.transact(() => replaceText(ytext(session.doc, title), 0, 4, "New", { bold: true }), session.localOrigin);
		await session.flush();
		await session.restoreVersion(version.id);
		await session.flush();
		expect(JSON.stringify(readDeck(session.doc))).toBe(before);
	});
	it("keeps a comment on a repeated word when a version is restored", async () => {
		const { id, session, agent } = await setup();
		agent("a").edit(id, [{ op: "add_slide", as: "$s", layout: "content", content: { body: "- cost up\n- cost down" } }]);
		await session.flush();
		const body = readDeck(session.doc).slides[1]!.elements[0]!.id;
		const version = await session.createVersion("first");
		const comment = textAnchor(session.doc, body, 8, 12);
		session.doc.transact(() => replaceText(ytext(session.doc, body), 13, 17, "flat", {}), session.localOrigin);
		await session.flush();
		await session.restoreVersion(version.id);
		await session.flush();
		expect(textOf(session.doc, body)).toBe("cost up\ncost down");
		expect(slidesModule.resolveAnchor(session.doc, { ...comment, quote: "" })).toMatchObject({ state: "attached", excerpt: "cost" });
	});
	it("keeps a comment on its box when all of its words are replaced, until the box is deleted", async () => {
		const { session, title } = await setup();
		const { doc } = session;
		const word = textAnchor(doc, title, 5, 10);
		expect(word).toMatchObject({ quote: "title", label: "Slide 1 · Title" });
		replaceText(ytext(doc, title), 0, 0, "My ", {});
		expect(slidesModule.resolveAnchor(doc, word)).toMatchObject({ state: "attached", excerpt: "title", address: title });
		replaceText(ytext(doc, title), 8, 13, "", {});
		expect(slidesModule.resolveAnchor(doc, word)).toMatchObject({
			state: "attached",
			address: title,
			excerpt: textOf(doc, title),
		});
		const element = elementAnchor(doc, title);
		const slide = slideAnchor(doc, readDeck(doc).slides[0]!.id);
		deleteElements(contentOf(doc), readDeck(doc).slides[0]!.id, [title]);
		expect(slidesModule.resolveAnchor(doc, element)).toEqual({ state: "detached" });
		expect(slidesModule.resolveAnchor(doc, word)).toEqual({ state: "detached" });
		expect(slidesModule.resolveAnchor(doc, slide).state).toBe("attached");
	});
	it("pages a long read without losing a character", async () => {
		const { id, agent } = await setup();
		agent("a").edit(
			id,
			Array.from({ length: 12 }, (_, i) => ({
				op: "add_slide",
				layout: "content",
				content: { title: `标题 ${i}`, body: "长文本 ".repeat(40) },
			})),
		);
		const whole = agent("a").read(id).content;
		let text = "";
		let cursor: string | undefined;
		do {
			const part = agent("a").read(id, { maxBytes: 1500, ...(cursor ? { cursor } : {}) });
			expect(new TextEncoder().encode(part.content).length).toBeLessThanOrEqual(1500);
			text += part.content;
			cursor = part.next;
		} while (cursor);
		expect(text).toBe(whole);
	});
	it("keeps its help inside the limit and names every operation there", async () => {
		const { OP_NAMES } = await import("../src/index.ts");
		expect(new TextEncoder().encode(slidesModule.help).length).toBeLessThan(6 * 1024);
		for (const name of OP_NAMES) expect(slidesModule.help).toContain(`"op":"${name}"`);
	});
});

describe("the words of a change", () => {
	it("has the right article for every noun", async () => {
		const { id, title, agent, session } = await setup();
		const slide = readDeck(session.doc).slides[0]!.id;
		const revOf = (address: string): string =>
			agent("x")
				.read(id)
				.content.match(new RegExp(`${address} .* rev=(\\S+)`))![1]!;
		const say = (op: Record<string, unknown>): string => agent("x").edit(id, [op as AgentOp]).change.summary;
		expect(say({ op: "replace_text", id: title, find: "Deck", replace: "My" })).toBe("Edited an element on slide 1");
		expect(say({ op: "add", slide, element: { type: "text", x: 0, y: 0, w: 100, h: 40, text: "a" } })).toBe("Added an element on slide 1");
		expect(say({ op: "arrange", ids: [title], how: "left", base: revOf(title) })).toBe("Arranged a selection on slide 1");
		expect(say({ op: "update_slide", slide, base: revOf(slide), notes: "n" })).toBe("Changed a slide layout or note on slide 1");
		expect(say({ op: "add_slide", layout: "blank" })).toBe("Added a slide on slide 2");
	});
});

describe("the answer of apply", () => {
	it("holds what the operations did, for a caller that goes on with it", () => {
		const doc = deck();
		const { applied, output } = slidesModule.apply(doc, [{ op: "add_slide", as: "$s", layout: "two", placeholders: { title: "$t" } }]);
		expect(applied).toMatchObject({
			slides: [applied.created.$s],
			elements: [],
			findings: [{ kind: "empty", element: applied.created.$t }],
		});
		expect(output).toContain(`$t=${applied.created.$t}`);
	});
});
