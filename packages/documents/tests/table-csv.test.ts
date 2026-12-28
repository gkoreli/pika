/** CSV of a table over HTTP: preview, import in chunks with progress and cancel, and streamed export. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHttpRemote } from "../src/http.ts";
import { DocumentError, type DocumentSession } from "../src/index.ts";
import { type CsvImport, type ImportJob, type ImportProgress, TABLE_LIMITS } from "../src/table.ts";
import type { DocumentsRemote } from "../src/remote.ts";
import { CSV_CHUNK_BYTES, TableCsv } from "../src/table-csv.ts";
import { connectTo, FakeTable } from "./fake-table-server.ts";

const NAME = "col_name";
const sessions: DocumentSession[] = [];
beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
	for (const s of sessions.splice(0)) s.close();
	vi.useRealTimers();
});
const pass = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const bytes = (text: string) => new TextEncoder().encode(text);

async function setup() {
	const server = new FakeTable(
		{ revision: 1, primaryColumnId: NAME, columns: [{ id: NAME, name: "Name", type: "text", options: {} }], views: [{ id: "viw_all", name: "All", type: "table", columns: [] }] },
		[{ id: "row_000", cells: { [NAME]: "first" } }],
	);
	const net = connectTo(server);
	const session = net.client.open("doc_table");
	sessions.push(session);
	await pass();
	return { server, net, session, table: session.table!, csv: server.csv };
}
async function* file(...parts: (string | Uint8Array)[]): AsyncGenerator<Uint8Array> {
	for (const part of parts) yield typeof part === "string" ? bytes(part) : part;
}
const input = (chunks: AsyncIterable<Uint8Array>, extra: Partial<CsvImport> = {}): CsvImport => ({
	chunks,
	format: { delimiter: ",", header: true, conventions: {} },
	columns: [{ to: "column", columnId: NAME }],
	invalid: "refuse",
	...extra,
});
/** Two and a half chunks, cut into odd parts, so that names and characters lie across the borders. */
function large(): { parts: Uint8Array[]; size: number; rows: number } {
	const line = `${"中".repeat(50)}\n`;
	const rows = Math.floor((2.5 * CSV_CHUNK_BYTES) / bytes(line).byteLength);
	const all = bytes(`Name\n${line.repeat(rows)}`);
	const parts: Uint8Array[] = [];
	for (let at = 0; at < all.byteLength; at += 700_001) parts.push(all.subarray(at, at + 700_001));
	return { parts, size: all.byteLength, rows };
}
function follow(job: ImportJob): ImportProgress[] {
	const seen = [job.progress.get()];
	job.progress.subscribe(() => seen.push(job.progress.get()));
	return seen;
}
const failure = (job: ImportJob) => job.result.then(() => undefined, (error: DocumentError) => error);

describe("import", () => {
	it("previews the start of a file with the wishes for its format", async () => {
		const { table, csv } = await setup();
		const preview = await table.previewCsv(bytes("Name;B\nx;y\n"), { delimiter: ";" });
		expect(preview).toMatchObject({ format: { delimiter: ";", header: true }, rows: [["Name", "B"], ["x", "y"]] });
		await table.previewCsv(new Uint8Array(CSV_CHUNK_BYTES + 5));
		expect(csv.log).toEqual(["preview 11", `preview ${CSV_CHUNK_BYTES}`]);
	});

	it("sends a large file in chunks, tells the progress, and is one step to undo", async () => {
		const { table, csv, server } = await setup();
		const { parts, size, rows } = large();
		const job = table.importCsv(input(file(...parts), { bytes: size }));
		const seen = follow(job);
		await pass();
		const result = await job.result;
		expect(csv.log).toEqual(["chunk 0", "chunk 1", "chunk 2", "commit"]);
		expect(seen.map((p) => [p.state, p.bytesSent, p.rows])).toEqual([
			["sending", 0, 0],
			["sending", CSV_CHUNK_BYTES, 0],
			["sending", 2 * CSV_CHUNK_BYTES, 0],
			["sending", size, 0],
			["applying", size, 0],
			["done", size, rows],
		]);
		expect(result).toMatchObject({ rows, invalidCells: 0 });
		expect(server.rows).toHaveLength(rows + 1);
		expect(new Set(server.rows.slice(1).map((row) => row.cells[NAME]))).toEqual(new Set(["中".repeat(50)]));
		job.cancel();
		expect(job.progress.get().state).toBe("done");
		expect(table.canUndo.get()).toBe(true);
		void table.undo();
		await pass();
		expect(server.of("table.reverse").map((m) => m.target)).toEqual([result.changeId]);
		expect(server.rows).toHaveLength(1);
	}, 30_000);

	it("repeats what got no answer, and imports once", async () => {
		const { table, csv, server } = await setup();
		csv.cuts = [
			{ at: "chunk", when: "before" },
			{ at: "chunk", when: "after" },
			{ at: "commit", when: "after" },
			{ at: "commit", when: "before" },
		];
		const job = table.importCsv(input(file("Name\na\n", "b\n")));
		await pass(20_000);
		expect((await job.result).rows).toBe(2);
		expect(csv.log).toEqual(["chunk 0", "chunk 0", "commit", "commit"]);
		expect(server.rows.map((row) => row.cells[NAME])).toEqual(["first", "a", "b"]);
	});

	it("does not need the live connection, once the server said that it has tables", async () => {
		const { table, csv, session } = await setup();
		let release!: () => void;
		csv.hold = { at: "chunk", until: new Promise<void>((resolve) => { release = resolve; }) };
		const job = table.importCsv(input(file("Name\na\n")));
		await pass();
		const edit = table.edit([{ op: "cells.set", rows: [{ rowId: "row_000", cells: { [NAME]: "edited" } }] }]);
		await pass();
		expect((await edit.result).ok).toBe(true);
		expect([job.progress.get().state, session.connection.get().unsavedUpdates]).toEqual(["sending", 0]);
		release();
		await pass();
		expect((await job.result).rows).toBe(1);
	});

	it("can be cancelled while it sends, also when the file or the server does not answer", async () => {
		const { table, csv, server } = await setup();
		const never = new Promise<never>(() => {});
		const stuck = table.importCsv(input((async function* () { yield bytes("Name\n"); await never; })()));
		await pass();
		stuck.cancel();
		stuck.cancel();
		expect(await failure(stuck)).toMatchObject({ code: "unavailable", details: { reason: "cancelled" } });
		expect(stuck.progress.get()).toMatchObject({ state: "cancelled", rows: 0 });
		csv.hold = { at: "chunk", until: never };
		const slow = table.importCsv(input(file("Name\na\n")));
		await pass();
		slow.cancel();
		await pass();
		expect(slow.progress.get().state).toBe("cancelled");
		expect(csv.uploads.size).toBe(0);
		expect(server.rows).toHaveLength(1);
		expect(table.canUndo.get()).toBe(false);
	});

	it("takes the rows back when it is cancelled while they are written", async () => {
		const { table, csv, server } = await setup();
		csv.hold = { at: "commit", until: new Promise(() => {}) };
		csv.cuts = [{ at: "cancel", when: "after" }];
		const job = table.importCsv(input(file("Name\na\n")));
		await pass();
		expect([job.progress.get().state, server.rows.length]).toEqual(["applying", 2]);
		job.cancel();
		await pass(1_000);
		expect(await failure(job)).toMatchObject({ details: { reason: "cancelled" } });
		expect([job.progress.get().state, server.rows.length]).toEqual(["cancelled", 1]);
	});

	it("says so when nobody knows whether the rows were written", async () => {
		const { table, csv, net } = await setup();
		csv.hold = { at: "commit", until: new Promise(() => {}) };
		const job = table.importCsv(input(file("Name\na\n")));
		await pass();
		net.setOnline(false);
		job.cancel();
		await pass(30_000);
		expect(await failure(job)).toMatchObject({ code: "unavailable", details: { reason: "unknown" } });
		expect(job.progress.get().state).toBe("failed");
	});

	it("gives up after some tries", async () => {
		const { table, net, server } = await setup();
		net.setOnline(false);
		const job = table.importCsv(input(file("Name\na\n")));
		await pass(10_000);
		expect(job.progress.get().state).toBe("sending");
		await pass(10_000);
		expect(await failure(job)).toMatchObject({ code: "unavailable" });
		expect([job.progress.get().state, server.rows.length]).toEqual(["failed", 1]);
	});

	it("names the cells that cannot be read, or leaves them empty", async () => {
		const { table, csv, server } = await setup();
		const refused = table.importCsv(input(file("Name\na\nBAD\n")));
		await pass();
		expect(await failure(refused)).toMatchObject({ code: "invalid_operation", details: { invalid: [{ line: 3, text: "BAD" }] } });
		expect([refused.progress.get().state, server.rows.length, csv.log.at(-1)]).toEqual(["failed", 1, "cancel"]);
		const job = table.importCsv(input(file("Name\na\nBAD\n"), { invalid: "empty" }));
		await pass();
		expect(await job.result).toMatchObject({ rows: 2, invalidCells: 1 });
	});

	it("says whether missing options may be made", async () => {
		const { table, csv } = await setup();
		const results = [];
		for (const extra of [{}, { createOptions: true }]) {
			const job = table.importCsv(input(file("Name\na\n"), extra));
			await pass();
			results.push(await job.result);
		}
		expect(csv.commits.map((commit) => commit.createOptions)).toEqual([undefined, true]);
		expect(results.map((result) => result.createdOptions)).toEqual([undefined, 0]);
	});

	it("refuses a file that is empty, too large, or cannot be read", async () => {
		const { table, csv } = await setup();
		const part = new Uint8Array(16 * CSV_CHUNK_BYTES);
		const broken = (async function* (): AsyncGenerator<Uint8Array> {
			yield bytes("Name\n");
			throw new Error("disk");
		})();
		const jobs = [
			table.importCsv(input(file())),
			table.importCsv(input(file("x"), { bytes: TABLE_LIMITS.importBytes + 1 })),
			table.importCsv(input(file(part, part, part, part, new Uint8Array(1)))),
			table.importCsv(input(broken)),
		];
		await pass();
		expect((await Promise.all(jobs.map(failure))).map((error) => error?.code)).toEqual(["invalid_request", "too_large", "too_large", "unavailable"]);
		expect((await failure(jobs[3]!))?.message).toMatch(/disk/);
		expect(csv.log).not.toContain("commit");
	});

	it("ends with the document", async () => {
		const { table, session, csv, server } = await setup();
		csv.hold = { at: "commit", until: new Promise(() => {}) };
		const job = table.importCsv(input(file("Name\na\n")));
		await pass();
		session.close();
		await pass();
		expect([job.progress.get().state, server.rows.length]).toEqual(["cancelled", 1]);
		expect(() => table.importCsv(input(file("x")))).toThrow(/closed/);
	});

	it("is not offered by a server without tables, nor before the server spoke", async () => {
		const { server } = await setup();
		server.features = undefined;
		const net = connectTo(server);
		const session = net.client.open("doc_table");
		sessions.push(session);
		await pass();
		expect(() => session.table!.importCsv(input(file("x")))).toThrow(/does not serve tables/);
		expect(() => session.table!.exportCsv({})).toThrow(DocumentError);
		await expect(session.table!.previewCsv(bytes("x"))).rejects.toMatchObject({ code: "unavailable" });
		expect(server.csv.log).toEqual([]);
	});
});

describe("export", () => {
	const read = async (parts: AsyncIterable<Uint8Array>) => {
		const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
		let text = "";
		for await (const part of parts) text += decoder.decode(part, { stream: true });
		return text;
	};
	it("streams the file as it comes", async () => {
		const { table, csv } = await setup();
		const parts = table.exportCsv({ byteOrderMark: true });
		expect(csv.log).toEqual([]);
		expect(await read(parts)).toBe("\uFEFFName\nfirst\n");
	});
	it("stops the server when the reader stops, and reports a cut", async () => {
		const { table, csv } = await setup();
		for await (const part of table.exportCsv({})) {
			expect(part.byteLength).toBe(4);
			break;
		}
		expect(csv.stopped).toBe(true);
		csv.cuts = [{ at: "export", when: "after" }];
		await expect(read(table.exportCsv({}))).rejects.toMatchObject({ code: "unavailable" });
	});
});

describe("an export whose reader goes away", () => {
	/** A server that answers when it is told to. */
	function slow() {
		const waiting: { resolve(value: IteratorResult<Uint8Array>): void; reject(error: unknown): void }[] = [];
		let answer!: () => void;
		const answered = new Promise<void>((resolve) => (answer = resolve));
		const seen = { signal: undefined as AbortSignal | undefined, returned: 0 };
		const parts: AsyncIterator<Uint8Array> = {
			next: () => new Promise((resolve, reject) => void waiting.push({ resolve, reject })),
			return: async () => {
				seen.returned++;
				return { done: true, value: undefined };
			},
		};
		const remote = {
			async exportCsv(_id: string, _input: unknown, signal: AbortSignal) {
				seen.signal = signal;
				await answered;
				return { [Symbol.asyncIterator]: () => parts };
			},
		} as unknown as DocumentsRemote;
		const reader = new TableCsv(remote, "doc_1").export({})[Symbol.asyncIterator]();
		return { reader, waiting, answer, seen };
	}
	const end = { done: true, value: undefined };
	const unhandled: unknown[] = [];
	const note = (error: unknown) => void unhandled.push(error);
	beforeEach(() => {
		unhandled.length = 0;
		process.on("unhandledRejection", note);
	});
	afterEach(async () => {
		vi.useRealTimers();
		await new Promise((resolve) => setTimeout(resolve, 5));
		process.off("unhandledRejection", note);
		expect(unhandled).toEqual([]);
	});

	it("stops the server at once while the answer is awaited", async () => {
		const { reader, answer, seen } = slow();
		const next = reader.next();
		await pass();
		expect(seen.signal!.aborted).toBe(false);
		const returned = reader.return!();
		expect(seen.signal!.aborted).toBe(true);
		expect(await returned).toEqual(end);
		expect(await next).toEqual(end);
		answer();
		await pass();
		expect(seen.returned).toBe(1);
		expect(await reader.next()).toEqual(end);
	});
	it("stops it while a later chunk is awaited, whatever comes of that", async () => {
		for (const late of ["value", "error"] as const) {
			const { reader, waiting, answer, seen } = slow();
			const first = reader.next();
			answer();
			await pass();
			waiting[0]!.resolve({ done: false, value: bytes("a") });
			expect(await first).toEqual({ done: false, value: bytes("a") });
			const second = reader.next();
			await pass();
			expect(await reader.return!()).toEqual(end);
			expect(await second).toEqual(end);
			expect([seen.signal!.aborted, seen.returned]).toEqual([true, 1]);
			if (late === "value") waiting[1]!.resolve({ done: false, value: bytes("b") });
			else waiting[1]!.reject(new DocumentError("unavailable", "aborted"));
			await pass();
		}
	});
	it("stops it between two chunks, and twice is once", async () => {
		const { reader, waiting, answer, seen } = slow();
		const first = reader.next();
		answer();
		await pass();
		waiting[0]!.resolve({ done: false, value: bytes("a") });
		await first;
		expect(await Promise.all([reader.return!(), reader.return!()])).toEqual([end, end]);
		expect(await reader.next()).toEqual(end);
		expect([seen.signal!.aborted, waiting.length]).toEqual([true, 1]);
	});
	it("never asks a server that nobody read from", async () => {
		const { reader, seen } = slow();
		await reader.return!();
		expect(await reader.next()).toEqual(end);
		expect(seen.signal).toBeUndefined();
	});
	it("still reports a cut, once", async () => {
		const { reader, waiting, answer } = slow();
		const first = reader.next();
		answer();
		await pass();
		waiting[0]!.reject(new DocumentError("unavailable", "cut"));
		await expect(first).rejects.toMatchObject({ code: "unavailable" });
		expect(await reader.next()).toEqual(end);
	});
	it("cancels the body over HTTP, before and after the response began", async () => {
		for (const when of ["before", "after"] as const) {
			let cancelled = 0;
			let respond!: (response: Response) => void;
			const response = new Promise<Response>((resolve) => (respond = resolve));
			const remote = createHttpRemote({ url: (path) => path, webSocketUrl: (path) => path, fetch: () => response });
			const reader = new TableCsv(remote, "doc_1").export({})[Symbol.asyncIterator]();
			// It never sends anything.
			const body = new Response(new ReadableStream<Uint8Array>({ cancel: () => void cancelled++ }));
			const next = reader.next();
			await pass();
			if (when === "after") {
				respond(body);
				await pass();
			}
			expect(await reader.return!()).toEqual(end);
			expect(await next).toEqual(end);
			respond(body);
			await pass();
			expect([when, cancelled]).toEqual([when, 1]);
		}
	});
});

describe("the routes", () => {
	const calls: { method: string; url: string; type: string | undefined; body: string | number | undefined }[] = [];
	const remoteWith = (answer: (init: RequestInit) => Response) => {
		calls.length = 0;
		return createHttpRemote({
			url: (path) => path,
			webSocketUrl: (path) => path,
			async fetch(url, init = {}) {
				const { body } = init;
				calls.push({
					method: init.method!,
					url,
					type: (init.headers as Record<string, string> | undefined)?.["content-type"],
					body: body instanceof Blob ? body.size : (body as string | undefined),
				});
				return answer(init);
			},
		});
	};
	const signal = new AbortController().signal;

	it("are those the Worker has to answer", async () => {
		const remote = remoteWith(() => Response.json({}));
		const commit = { chunks: 1, bytes: 5, format: { delimiter: ",", header: true, conventions: {} }, columns: [], invalid: "empty" as const };
		await remote.previewCsv!("doc_1", bytes("a,b"), { delimiter: ";" });
		await remote.sendCsvChunk!("doc_1", "imp_1", 3, bytes("12345"), signal);
		await remote.commitCsv!("doc_1", "imp_1", commit, signal);
		await remote.cancelCsv!("doc_1", "imp_1");
		await remote.exportCsv!("doc_1", { safeForSpreadsheets: true }, signal);
		const base = "/api/v1/documents/doc_1/csv";
		expect(calls).toEqual([
			{ method: "POST", url: `${base}/preview?format=%7B%22delimiter%22%3A%22%3B%22%7D`, type: "text/csv", body: 3 },
			{ method: "PUT", url: `${base}/imports/imp_1/chunks/3`, type: "application/octet-stream", body: 5 },
			{ method: "POST", url: `${base}/imports/imp_1/commit`, type: "application/json", body: JSON.stringify(commit) },
			{ method: "DELETE", url: `${base}/imports/imp_1`, type: undefined, body: undefined },
			{ method: "POST", url: `${base}/export`, type: "application/json", body: '{"safeForSpreadsheets":true}' },
		]);
	});

	it("give the streamed body on, report a cut, and let go of it when the reader stops", async () => {
		let cancelled = 0;
		const stream = (end: (c: ReadableStreamDefaultController<Uint8Array>) => void) => () => {
			let sent = 0;
			return new Response(
				new ReadableStream<Uint8Array>({
					pull(c) {
						if (sent++ < 2) c.enqueue(bytes(`part ${sent}`));
						else end(c);
					},
					cancel: () => void cancelled++,
				}),
			);
		};
		const read = async (parts: AsyncIterable<Uint8Array>, most = 9) => {
			const seen: string[] = [];
			for await (const part of parts) {
				seen.push(new TextDecoder().decode(part));
				if (seen.length === most) break;
			}
			return seen;
		};
		const whole = remoteWith(stream((c) => c.close()));
		expect(await read(await whole.exportCsv!("doc_1", {}, signal))).toEqual(["part 1", "part 2"]);
		expect(await read(await whole.exportCsv!("doc_1", {}, signal), 1)).toEqual(["part 1"]);
		expect(cancelled).toBe(1);
		const cut = remoteWith(stream((c) => c.error(new Error("reset"))));
		await expect(read(await cut.exportCsv!("doc_1", {}, signal))).rejects.toMatchObject({ code: "unavailable" });
		const refused = remoteWith(() => Response.json({ error: "not_found", message: "No view" }, { status: 404 }));
		await expect(refused.exportCsv!("doc_1", {}, signal)).rejects.toMatchObject({ code: "not_found" });
	});
});
