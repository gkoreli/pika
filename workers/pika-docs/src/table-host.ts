/** Tables: rows in the database of the object, and pages of rows as Yjs documents of the type `text`. */
import type { ScriptAnswer, ScriptCall } from "@pika/docs-script/contract";
import { readCsv } from "@pika/docs-table";
import { type ScriptOutcome, type ScriptTable, TableAuthority, type TableAuthorityOptions, TableHub, type TableScript } from "@pika/docs-table/authority";
import type { TableSql } from "@pika/docs-table/engine";
import { type AgentRef, DocumentError, type DocumentTypeModule, type ReadRequest } from "@pika/documents";
import type { CsvHost, DocumentHost, DocumentKind, HostContext, NewDocument } from "./host.ts";
import { createSqlStorage } from "./sql-storage.ts";
import { TableExports } from "./table-exports.ts";
import { readTable, readTableProposal, TABLE_HELP } from "./table-read.ts";

/** Instantiated before any transaction. `run` is synchronous. */
export type PrepareTableScript = (input: ScriptCall) => Promise<{
	run(table: ScriptTable & { readCsv: typeof readCsv }): ReturnType<TableScript>;
	answer(outcome: ScriptOutcome): ScriptAnswer;
	dispose(): void;
}>;

/** Between two steps of trimming a long history. */
const TRIM_AGAIN_MS = 1_000;

const unsupported = (message: string) => new DocumentError("unsupported_type", message);

const sqlOf = (storage: DurableObjectStorage): TableSql => ({
	exec: (sql, ...params) => storage.sql.exec(sql, ...params),
	transaction: (run) => storage.transactionSync(run),
});
const optionsOf = (pages: DocumentTypeModule, { storage, now }: HostContext, emit: TableAuthorityOptions["emit"]): TableAuthorityOptions => ({
	storage: createSqlStorage(storage), sql: sqlOf(storage), pages, now, emit,
});

class TableHost implements DocumentHost {
	readonly hub: TableHub;
	readonly csv: CsvHost;
	readonly #exports: TableExports;
	readonly #pages: DocumentTypeModule;
	readonly #context: HostContext;
	readonly #prepare: PrepareTableScript;
	#authority: TableAuthority | undefined;

	constructor(pages: DocumentTypeModule, context: HostContext, prepare: PrepareTableScript) {
		this.#pages = pages;
		this.#context = context;
		this.#prepare = prepare;
		this.hub = new TableHub({ authority: () => this.authority, connections: context.connections, now: context.now });
		this.#exports = new TableExports(context.now);
		this.csv = {
			receive: (importId, index, bytes) => this.authority.imports.receive(importId, index, bytes),
			commit: (importId, input) => this.authority.imports.commit(importId, input),
			cancel: (importId) => this.authority.imports.cancel(importId),
			nextExpiry: () => this.authority.imports.nextExpiry(),
			export: (input) => this.#exports.open(this.authority.reads, input),
		};
	}
	/** Loaded when it is needed: closing a connection needs no content. */
	get authority(): TableAuthority {
		this.#authority ??= new TableAuthority(
			optionsOf(this.#pages, this.#context, (event) => {
				if (event.type === "table" || event.type === "page" || event.type === "summary") this.#context.changed();
				this.hub.publish(event);
			}),
		);
		return this.#authority;
	}

	agentRead(request: ReadRequest, scripts: boolean, agent: AgentRef) {
		const authority = this.authority;
		if (request.proposal !== undefined) return readTableProposal(authority.proposalForRead(request.proposal), request);
		const review = authority.summary().agentWrites === "review";
		return authority.readForAgent(agent, (reads, skipped) => {
			const result = readTable(reads, request, scripts);
			if (review) {
				result.help =
					"Review mode. Reads and scripts include your open proposals. Only the owner can apply them. " +
					(skipped ? skipped + " outdated places show current values. " : "") + result.help;
			}
			return result;
		});
	}
	async runScript(input: ScriptCall, open: () => this, assertAllowed?: () => void): Promise<ScriptAnswer> {
		const prepared = await this.#prepare(input);
		try {
			// Final transactional effect check after async script preparation (RFC-016 §5).
			assertAllowed?.();
			const { agent, turnId, changeId, dryRun, timeZone, summary } = input;
			const call = { agent, turnId, changeId, ...(dryRun !== undefined && { dryRun }), ...(timeZone !== undefined && { timeZone }), ...(summary !== undefined && { summary }) };
			return prepared.answer(open().authority.runScript(call, (table) => prepared.run({ ...table, readCsv })));
		} finally {
			prepared.dispose();
		}
	}
	agentEdit(): never {
		throw unsupported("Tables are changed with document_script, not with operations");
	}

	versionState(): never {
		throw unsupported("An old version of a table is read over the live connection, not as a file");
	}
	async exportAs(): Promise<never> {
		throw unsupported("Tables are exported as CSV, with a request of their own");
	}
	requireOutput(): never {
		throw unsupported("Tables are not compiled, so they have no output");
	}
	setOutputReport(): never {
		return this.requireOutput();
	}
	agentOutput(): never {
		return this.requireOutput();
	}
	pictureState(): never {
		throw unsupported("There are pictures of slides and diagrams, not of tables");
	}

	async maintain(): Promise<number | undefined> {
		const { authority } = this;
		const times = [this.#exports.expire(), await authority.imports.expire(), authority.maintain() ? this.#context.now() + TRIM_AGAIN_MS : undefined].filter((time) => time !== undefined);
		return times.length > 0 ? Math.min(...times) : undefined;
	}
	close(): void {
		this.hub.close();
		this.#exports.close();
		this.#authority?.imports.stop();
		this.#authority = undefined;
	}
}

/** `pages`: the type of the pages of rows. */
export const tableKind = (pages: DocumentTypeModule, prepare: PrepareTableScript): DocumentKind => ({
	help: TABLE_HELP,
	takesSource: false,
	firstRevision: 1,
	create: (context: HostContext, { source: _refused, ...input }: NewDocument) => void TableAuthority.create(optionsOf(pages, context, () => {}), input),
	open: (context) => new TableHost(pages, context, prepare),
});
