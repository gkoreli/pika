/**
 * Tables without a server, for the development page and for tests: the same engine, authority, hub, and session as in production, on a
 * database in memory and a pretended network.
 *
 * Only for development. In the app, import it with `import()` under `import.meta.env.DEV`: SQLite must not get into what is shipped.
 */
import { type AgentRef, DocumentError, type DocumentTypeModule, newId } from "@pika/documents";
import { createMemoryDocuments, type MemoryDocuments } from "@pika/documents/memory";
import type {
	AgentEditRowsRequest, AgentEditRowsResult, AgentQueryRequest, AgentQueryResult, AgentRowEdit, AgentRowRequest, AgentRowResult, AgentSchemaEdit, AgentSchemaResult, AgentTableDescription, TableSchema,
} from "@pika/documents/table";
import type { SeedOptions } from "../engine/index.ts";
import { TableAuthority } from "../host/authority.ts";
import { TableHub } from "../host/hub.ts";
import { previewCsv, tableType } from "../index.ts";
import { loadSqlite } from "./sqlite-wasm.ts";
import { createDatabaseStorage, type MemoryDatabase } from "./storage.ts";

export type { MemoryDatabase } from "./storage.ts";
export { nestedTransactions } from "./storage.ts";

export interface MemoryTableSeed {
	id?: string;
	title: string;
	/** Rows and columns of all types with values made up, the same ones for the same `seed`. */
	rows?: number;
	columns?: SeedOptions["columns"];
	seed?: number;
	/** An empty table with these columns and views instead. */
	schema?: TableSchema;
}
export interface MemoryTableAgent {
	describe(documentId: string): AgentTableDescription;
	query(documentId: string, request?: AgentQueryRequest): AgentQueryResult;
	row(documentId: string, request: AgentRowRequest): AgentRowResult;
	editRows(documentId: string, edits: AgentRowEdit[], options?: Omit<AgentEditRowsRequest, "edits"> & { turnId?: string; changeId?: string }): AgentEditRowsResult;
	editSchema(documentId: string, edits: AgentSchemaEdit[], options?: { turnId?: string; changeId?: string }): AgentSchemaResult;
	comments(documentId: string, options?: { batchId?: string; status?: "open" | "resolved" | "all" }): ReturnType<TableAuthority["agentComments"]>;
	reply(documentId: string, threadId: string, text: string): void;
}
/** As `MemoryDocuments`: `client`, `addClient`, `setOnline`, `pause`, `resume`, `setDelay`, `failNext`, and the rest work the same way. */
export interface MemoryTables extends Omit<MemoryDocuments, "agent"> {
	/** Creates a table filled with values, and returns its id. About 5 s for 100,000 x 30 in Node. */
	seed(table: MemoryTableSeed): string;
	tableAgent(agent: AgentRef): MemoryTableAgent;
	/** The next edit of a table by the owner, on any client, is refused with the error. */
	refuseNextEdit(error?: DocumentError): void;
	/** Forgets what a Durable Object forgets when it sleeps: everything in memory. The database and the connections stay. */
	hibernate(documentId: string): void;
	/** Of the other types. */
	agent: MemoryDocuments["agent"];
	table(documentId: string): TableAuthority;
}

export async function createMemoryTables(
	options: {
		/** The type of the pages of rows: `textModule` of `@pika/docs-text`. */
		text: DocumentTypeModule;
		tables?: readonly MemoryTableSeed[];
		/** Types besides tables and `text` on the same client. */
		modules?: readonly DocumentTypeModule[];
		/** Opens an empty database. SQLite compiled to WASM when absent. */
		openDatabase?: () => MemoryDatabase;
		now?: () => number;
	},
): Promise<MemoryTables> {
	const now = options.now ?? Date.now;
	const openDatabase = options.openDatabase ?? (await loadSqlite());
	const tables = new Map<string, TableAuthority>();
	const hubs = new Map<string, TableHub>();
	const sleep = new Map<string, () => void>();
	let next: MemoryTableSeed | undefined;
	const refusals: DocumentError[] = [];

	const documents = createMemoryDocuments({
		modules: [options.text, ...(options.modules ?? [])],
		now,
		types: [
			{
				type: tableType.type,
				create({ id, title, source, connections }) {
					if (source !== undefined) throw new DocumentError("invalid_operation", "A table cannot be created from a source");
					const { rows = 0, columns = 10, seed, schema } = next ?? {};
					const db = openDatabase();
					const settings = { storage: createDatabaseStorage(db), sql: db, pages: options.text, now, emit: (event: Parameters<TableHub["publish"]>[0]) => hubs.get(id)?.publish(event) };
					const start = (authority: TableAuthority) => {
						const edit = authority.edit.bind(authority);
						authority.edit = (input) => {
							const refusal = refusals.shift();
							if (refusal) throw refusal;
							return edit(input);
						};
						tables.set(id, authority);
						hubs.set(id, new TableHub({ authority: () => authority, connections, now }));
					};
					start(TableAuthority.create(settings, { id, title, ...(schema && { schema }), ...(rows > 0 && { seed: { rows, columns, ...(seed !== undefined && { seed }) } }) }));
					sleep.set(id, () => {
						hubs.get(id)!.close();
						tables.get(id)!.imports.stop();
						start(new TableAuthority(settings));
					});
					return {
						get authority() {
							return tables.get(id)!;
						},
						get hub() {
							return hubs.get(id)!;
						},
						csv: {
							preview: previewCsv,
							receive: (importId, index, bytes) => tables.get(id)!.imports.receive(importId, index, bytes),
							commit: (importId, input) => tables.get(id)!.imports.commit(importId, input),
							cancel: (importId) => tables.get(id)!.imports.cancel(importId),
							export: (input) => tables.get(id)!.reads.openExport(input),
						},
					};
				},
			},
		],
	});
	const table = (id: string): TableAuthority => {
		const found = tables.get(id);
		if (!found) throw new DocumentError("not_found", "The table does not exist");
		return found;
	};
	const seed = (wanted: MemoryTableSeed): string => {
		next = wanted;
		try {
			return documents.add({ type: tableType.type, title: wanted.title, ...(wanted.id !== undefined && { id: wanted.id }) }).id;
		} finally {
			next = undefined;
		}
	};
	for (const wanted of options.tables ?? []) seed(wanted);

	return Object.assign(documents, {
		seed,
		table,
		hibernate: (id: string) => sleep.get(id)!(),
		refuseNextEdit(error = new DocumentError("invalid_operation", "Refused on purpose")) {
			refusals.push(error);
		},
		tableAgent: (agent: AgentRef): MemoryTableAgent => {
			const call = ({ turnId = "turn", changeId = newId("chg") }: { turnId?: string; changeId?: string } = {}) => ({ agent, turnId, changeId });
			const show = (id: string, changeId: string) => hubs.get(id)!.showAgent(agent, table(id).changes().find((change) => change.id === changeId)?.anchors[0]);
			return {
				describe: (id) => table(id).reads.describe(),
				query: (id, request = {}) => table(id).reads.query(request),
				row: (id, request) => table(id).reads.row(request),
				editRows(id, edits, { createOptions, ...by } = {}) {
					const calling = call(by);
					const result = table(id).editRows({ ...calling, request: { edits, ...(createOptions !== undefined && { createOptions }) } });
					if (result.ok) show(id, calling.changeId);
					return result;
				},
				editSchema(id, edits, by) {
					const calling = call(by);
					const result = table(id).editSchema({ ...calling, edits });
					if (result.ok) show(id, calling.changeId);
					return result;
				},
				comments: (id, request = {}) => table(id).agentComments({ agent, ...request }),
				reply: (id, threadId, text) => table(id).agentReply({ agent, threadId, messageId: newId("msg"), text }),
			};
		},
	});
}
