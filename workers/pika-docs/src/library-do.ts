/** The list of one owner's documents. It makes sure that creating and deleting finish, also after a failure in between. */
import { DurableObject } from "cloudflare:workers";
import { DOCUMENT_LIMITS as LIMITS, DocumentError, type DocumentSummary, newId } from "@pika/documents";
import type { Env } from "./env.ts";
import { documentName } from "./names.ts";
import { type Result, toResult } from "./result.ts";

const RETRY_MS = 60_000;
const ABANDONED_MS = 60 * 60_000;

type Row = { id: string; state: "creating" | "ready" | "deleting"; summary: string };

export abstract class LibraryObject extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.storage.sql.exec(`
			CREATE TABLE IF NOT EXISTS documents (
				id TEXT PRIMARY KEY, uid TEXT NOT NULL, request TEXT NOT NULL UNIQUE, state TEXT NOT NULL,
				title TEXT NOT NULL, updated_at INTEGER NOT NULL, changed_at INTEGER NOT NULL, summary TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS live (id TEXT PRIMARY KEY, until INTEGER NOT NULL);
			CREATE INDEX IF NOT EXISTS documents_by_time ON documents (state, updated_at DESC, id);
		`);
	}
	get #sql(): SqlStorage {
		return this.ctx.storage.sql;
	}
	#row(id: string): Row | undefined {
		return this.#sql.exec<Row>("SELECT id, state, summary FROM documents WHERE id = ?", id).toArray()[0];
	}

	/** Returns the id for this request: the same one when it is repeated. */
	reserve(uid: string, request: string): Promise<Result<string>> {
		return toResult(async () => {
			const [known] = this.#sql.exec<{ id: string; state: string }>("SELECT id, state FROM documents WHERE request = ?", request).toArray();
			if (known?.state === "deleting") throw new DocumentError("deleted", "This document was deleted");
			if (known) return known.id;
			if (this.#sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM documents").one().n >= LIMITS.documentsPerOwner) {
				throw new DocumentError("too_large", `There are at most ${LIMITS.documentsPerOwner} documents; delete some first`, { limit: LIMITS.documentsPerOwner });
			}
			const id = newId("doc");
			this.#sql.exec("INSERT INTO documents VALUES (?, ?, ?, 'creating', '', 0, ?, '{}')", id, uid, request, Date.now());
			await this.#wakeAt(Date.now() + ABANDONED_MS);
			return id;
		});
	}

	/** Called when a document exists and whenever its summary changed. A document that is being deleted stays that way. */
	update(summary: DocumentSummary): void {
		this.#sql.exec(
			"UPDATE documents SET state = 'ready', title = ?, updated_at = ?, changed_at = ?, summary = ? WHERE id = ? AND state != 'deleting'",
			summary.title,
			summary.updatedAt,
			Date.now(),
			JSON.stringify(summary),
			summary.id,
		);
	}

	list(input: { query?: string; cursor?: string; limit?: number }): Promise<Result<{ items: DocumentSummary[]; next?: string }>> {
		return toResult(() => {
			const limit = Math.min(Math.max(Math.trunc(input.limit ?? 50) || 50, 1), 200);
			const [time, after] = input.cursor ? input.cursor.split("~") : [];
			if (input.cursor && (!/^\d+$/.test(time ?? "") || !after)) throw new DocumentError("invalid_request", "Malformed cursor");
			const pattern = `%${(input.query ?? "").trim().replace(/[\\%_]/g, "\\$&")}%`;
			const rows = this.#sql
				.exec<{ id: string; updated_at: number; summary: string }>(
					`SELECT id, updated_at, summary FROM documents
					 WHERE state = 'ready' AND title LIKE ? ESCAPE '\\' AND (updated_at < ? OR (updated_at = ? AND id > ?))
					 ORDER BY updated_at DESC, id LIMIT ?`,
					pattern,
					time ? Number(time) : Number.MAX_SAFE_INTEGER,
					time ? Number(time) : Number.MAX_SAFE_INTEGER,
					after ?? "",
					limit + 1,
				)
				.toArray();
			const page = rows.slice(0, limit);
			const last = page.at(-1);
			return { items: page.map((row) => JSON.parse(row.summary) as DocumentSummary), ...(last && rows.length > limit && { next: `${last.updated_at}~${last.id}` }) };
		});
	}

	/** A client connects to this document. The connection ends before `until`. */
	connected(id: string, until: number): void {
		this.#sql.exec("DELETE FROM live WHERE until <= ?", Date.now());
		this.#sql.exec("INSERT INTO live VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET until = MAX(until, excluded.until)", id, until);
	}
	/** Closes all live connections. Their clients connect again, which the edge allows only to those still signed in. */
	async disconnectAll(uid: string): Promise<void> {
		const open = this.#sql.exec<{ id: string }>("SELECT id FROM live WHERE until > ?", Date.now()).toArray();
		const closed = await Promise.allSettled(open.map(async ({ id }) => this.env.DOCUMENT_DO.getByName(await documentName(uid, id)).disconnect()));
		const failed = closed.find((result) => result.status === "rejected");
		if (failed) throw failed.reason;
	}

	/** Hides the document at once and deletes it. If that is interrupted, the alarm repeats it until it is done. */
	delete(uid: string, id: string): Promise<Result<null>> {
		return toResult(async () => {
			if (!this.#row(id)) return null;
			this.#sql.exec("UPDATE documents SET state = 'deleting', title = '', summary = '{}', changed_at = ? WHERE id = ?", Date.now(), id);
			await this.#wakeAt(Date.now() + RETRY_MS);
			await this.#purge(uid, id);
			return null;
		});
	}
	async #purge(uid: string, id: string): Promise<void> {
		await this.env.DOCUMENT_DO.getByName(await documentName(uid, id)).purge(uid, id);
		this.#sql.exec("DELETE FROM documents WHERE id = ?", id);
	}

	async #wakeAt(at: number): Promise<void> {
		const next = await this.ctx.storage.getAlarm();
		if (next === null || next > at) await this.ctx.storage.setAlarm(at);
	}
	override async alarm(): Promise<void> {
		const now = Date.now();
		const due = this.#sql
			.exec<{ id: string; uid: string }>("SELECT id, uid FROM documents WHERE state = 'deleting' OR (state = 'creating' AND changed_at <= ?)", now - ABANDONED_MS)
			.toArray();
		for (const { id, uid } of due) {
			try {
				await this.#purge(uid, id);
			} catch (error) {
				console.error(JSON.stringify({ event: "documents.purge_failed", id, error: String(error) }));
			}
		}
		const left = this.#sql.exec<{ state: string; n: number }>("SELECT state, COUNT(*) AS n FROM documents WHERE state != 'ready' GROUP BY state").toArray();
		if (left.some((row) => row.state === "deleting")) await this.#wakeAt(now + RETRY_MS);
		else if (left.length > 0) await this.#wakeAt(now + ABANDONED_MS);
	}
}
