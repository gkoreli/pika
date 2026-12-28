/** Which types agents change with scripts and which with operations, and what bounds each. */
import { DOCUMENT_LIMITS, DOCUMENT_TYPES } from "@pika/documents";
import { expect, it } from "vitest";
import { DOCUMENT_TOOLS } from "../../../packages/agent-modules/shared/document-tools.ts";
import { ada, agent, edit, newTenant, ownerOf, sessions } from "./people.ts";

const SCRIPTED = ["slides", "diagram", "table"];
type Answer = Record<string, any>;

let calls = 0;
async function create(uid: string, type: string): Promise<{ id: string; help: string; seen: number }> {
	const { status, body } = await agent<Answer>(uid, ada, "/documents", { type, title: type, scripts: SCRIPTED.includes(type), idempotencyKey: `create-${++calls}` });
	expect(status, JSON.stringify(body)).toBe(201);
	return { id: body.summary.id, help: body.help, seen: body.seen };
}
const run = (uid: string, id: string, script: string, more: object = {}) =>
	agent<Answer>(uid, ada, `/documents/${id}/script`, { script, turnId: "turn-1", requestId: `script-${++calls}`, ...more });
/** The only change of the document, as its owner gets it. */
async function changeOf(uid: string, id: string) {
	const session = ownerOf(uid).open(id);
	sessions.push(session);
	await expect.poll(() => session.changes.get().length).toBe(1);
	return session.changes.get()[0]!;
}

it.each([...DOCUMENT_TYPES])("tells an agent how to change a document of the type %s, and holds to it", async (type) => {
	const uid = newTenant();
	const { id, help } = await create(uid, type);
	const scripted = SCRIPTED.includes(type);
	const read = await agent<Answer>(uid, ada, `/documents/${id}/read`, { scripts: true });
	// The small type that stands for `text` here has a help of its own.
	for (const text of [help, read.body.help]) expect(text.includes("document_script")).toBe(scripted);
	// Pictures are named only where there are some.
	expect(read.body.help.includes("document_picture")).toBe(type === "slides" || type === "diagram");

	const answer = await run(uid, id, "return 1");
	if (scripted) expect(answer.body).toMatchObject({ status: "read", result: { value: 1 } });
	else {
		expect(answer.status).toBeGreaterThanOrEqual(400);
		expect(answer.body.message).toContain("document_edit");
	}
	if (type === "table") expect((await edit(uid, ada, id, { op: "x" })).body).toMatchObject({ message: expect.stringContaining("document_script") });
});

it("names the same types in the texts of the tools", () => {
	const textOf = (name: string) => DOCUMENT_TOOLS.find((tool) => tool.name === name)!.description;
	expect(textOf("document_script")).toContain("one live slide deck, diagram or table");
	expect(textOf("document_edit")).toContain("Edit source documents (text, Typst, LaTeX and web). For slides, diagrams and tables use document_script.");
	expect(textOf("document_picture")).toContain("Other types have no pictures.");
});

it("does not count the operations of a script, but bounds what its change keeps", async () => {
	const uid = newTenant();
	const count = DOCUMENT_LIMITS.opsPerEdit + 50;

	const deck = await create(uid, "slides");
	const slides = await run(uid, deck.id, `for (let i = 0; i < ${count}; i++) doc.addSlide({ layout: "blank" }); return doc.slides.length`);
	expect(slides.body, JSON.stringify(slides.body).slice(0, 300)).toMatchObject({ status: "applied", result: { value: count + 1 } });

	const table = await create(uid, "table");
	const rows = await run(uid, table.id, `for (let i = 0; i < ${count}; i++) doc.insert({ Name: String(i) }); return doc.rows.summarize({ count: true })`);
	expect(rows.body, JSON.stringify(rows.body).slice(0, 300)).toMatchObject({ status: "applied", result: { value: { count } } });

	for (const id of [deck.id, table.id]) {
		const change = await changeOf(uid, id);
		expect(change.anchors.length).toBeGreaterThan(0);
		expect(change.anchors.length).toBeLessThanOrEqual(DOCUMENT_LIMITS.opsPerEdit);
		expect(change.edits?.length ?? 0).toBeLessThanOrEqual(DOCUMENT_LIMITS.opsPerEdit);
	}
	const ops = Array.from({ length: count }, () => ({ op: "x" }));
	const page = await create(uid, "web");
	expect(await edit(uid, ada, page.id, ...ops)).toMatchObject({ status: 413, body: { error: "too_large" } });
});

it("checks a blind write to a table by row and column, not by the revision of the table", async () => {
	const uid = newTenant();
	const { id } = await create(uid, "table");
	await run(uid, id, 'doc.addColumn({ name: "Qty", type: "number" }); doc.insert([{ Name: "tea", Qty: 1 }, { Name: "salt", Qty: 2 }])');
	const { seen } = (await agent<Answer>(uid, ada, `/documents/${id}/read`, { scripts: true })).body;
	expect(seen).toEqual(expect.any(Number));
	const write = 'doc.rows({ Name: "tea" }).set({ Qty: 5 })';
	expect((await run(uid, id, write)).body.message).toContain("Read the table before a blind update");
	expect((await run(uid, id, write, { seen })).body.status).toBe("applied");
	// Another row, and another column of the same row.
	expect((await run(uid, id, 'doc.rows({ Name: "salt" }).set({ Qty: 7 })', { seen })).body.status).toBe("applied");
	expect((await run(uid, id, 'doc.rows({ Qty: 5 }).set({ Name: "green tea" })', { seen })).body.status).toBe("applied");
	const refused = await run(uid, id, 'doc.rows({ Name: "green tea" }).set({ Qty: 9 })', { seen });
	expect(refused).toMatchObject({ status: 409, body: { error: "conflict", details: { conflicts: [{ current: 5 }] } } });
});
