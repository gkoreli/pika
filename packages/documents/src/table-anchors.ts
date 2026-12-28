/** Where anchors are in a table: from the schema and the loaded rows, else from the server. */
import { deepEqual } from "./equal.ts";
import {
	addressOfPlace,
	type CellValue,
	type DateValue,
	type FileValue,
	type LinkValue,
	placeOfAddress,
	placeOfAnchor,
	type RowId,
	type SelectOption,
	type SessionAnchors,
	type TableColumn,
	type TablePlace,
	type TableSchema,
} from "./table.ts";
import type { RowContent } from "./table-overlay.ts";
import type { AnchorResolution, Author, DocAnchor } from "./types.ts";

export interface AnchorHost {
	schema(): TableSchema | undefined;
	/** The row as it is shown, if anything has it loaded. */
	loaded(rowId: RowId): { row: RowContent; index: number } | undefined;
	/** False for a row that is deleted, also by an edit nobody confirmed yet; undefined when unknown. */
	exists(rowId: RowId): boolean | undefined;
	later(): void;
}

const DETACHED: AnchorResolution = { state: "detached" };

/** Plain text of a cell, as long as nobody gave a formatter. `@pika/docs-table` has it, but depends on this package. */
function plainText(column: TableColumn, value: CellValue): string {
	const option = (id: string) => (column.options as { options?: SelectOption[] }).options?.find((o) => o.id === id)?.name ?? "";
	switch (column.type) {
		case "select":
			return option(value as string);
		case "multi_select":
			return (value as string[]).map(option).join(", ");
		case "date": {
			const { start, end } = value as DateValue;
			return end ? `${start}/${end}` : start;
		}
		case "link": {
			const { url, title } = value as LinkValue;
			return title ?? url;
		}
		case "file":
			return (value as FileValue[]).map((file) => file.name).join(", ");
		case "created_time":
		case "edited_time":
			return new Date(value as number).toISOString();
		case "created_by":
		case "edited_by": {
			const author = value as unknown as Author;
			return author.kind === "owner" ? "owner" : author.agent.name;
		}
		default:
			return typeof value === "string" ? value : JSON.stringify(value);
	}
}

export class TableAnchors implements SessionAnchors {
	readonly #host: AnchorHost;
	#listeners = new Set<() => void>();
	/** The server's answers. It keeps them up to date on a connection where it was asked, and unasked for threads and changes. */
	#answers = new Map<string, AnchorResolution>();
	#asked = new Set<string>();
	#toAsk = new Set<string>();
	#format = plainText;
	/** What `resolve` last returned, by address. */
	#returned = new Map<string, AnchorResolution>();

	constructor(host: AnchorHost) {
		this.#host = host;
	}

	loadedCell(rowId: RowId, columnId: string): CellValue | undefined {
		const loaded = this.#host.loaded(rowId);
		return loaded ? loaded.row.cells[columnId] ?? null : undefined;
	}
	resolve(anchor: DocAnchor, forReview = false): AnchorResolution | undefined {
		const place = placeOfAnchor(anchor);
		// It names nothing a table can have.
		if (!place) return DETACHED;
		const address = addressOfPlace(place);
		const answer = this.#answer(place, address);
		if (answer) this.#returned.set(address, answer);
		// A large proposal must not use up all 5,000 subscriptions for
		// comments and navigation. Its loaded cells are still checked.
		else if (place.kind !== "column" && !this.#asked.has(address) && (!forReview || this.#asked.size < 3500)) {
			this.#asked.add(address);
			this.#toAsk.add(address);
			this.#host.later();
		}
		return answer;
	}
	formatWith(format: (column: TableColumn, value: CellValue) => string): void {
		this.#format = format;
		this.changed();
	}
	#text(column: TableColumn, value: CellValue | undefined): string {
		return value === undefined || value === null ? "" : this.#format(column, value);
	}
	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => void this.#listeners.delete(listener);
	}

	#answer(place: TablePlace, address: string): AnchorResolution | undefined {
		const next = this.#look(place, address);
		const last = this.#returned.get(address);
		return last && deepEqual(last, next) ? last : next;
	}
	#look(place: TablePlace, address: string): AnchorResolution | undefined {
		const schema = this.#host.schema();
		const position = place.kind === "row" ? 0 : (schema?.columns.findIndex((column) => column.id === place.columnId) ?? -1);
		const column = place.kind === "row" ? undefined : schema?.columns[position];
		if (schema && place.kind !== "row" && !column) return DETACHED;
		if (place.kind === "column") {
			// Columns come before all rows.
			return (
				column &&
				schema && { state: "attached", order: position - schema.columns.length, address, label: column.name, excerpt: column.name }
			);
		}
		if (this.#host.exists(place.rowId) === false) return DETACHED;
		const answer = this.#answers.get(address);
		const loaded = this.#host.loaded(place.rowId);
		const edited = place.kind === "cell" && loaded?.row.unconfirmed?.includes(place.columnId);
		if (answer && !edited) return answer;
		if (!loaded || !schema) return answer;
		if (loaded.row.deleted) return DETACHED;
		const primary = schema.columns.find((c) => c.id === schema.primaryColumnId);
		const name = primary ? this.#text(primary, loaded.row.cells[primary.id]) : "";
		return {
			state: "attached",
			order: answer?.state === "attached" ? answer.order : loaded.index + (column ? (position + 1) / 1_000 : 0),
			address,
			label: column ? (name ? `${name} · ${column.name}` : column.name) : name,
			excerpt: column ? this.#text(column, loaded.row.cells[column.id]) : name,
		};
	}

	receive(places: Record<string, AnchorResolution>): void {
		for (const [address, answer] of Object.entries(places)) this.#answers.set(address, answer);
		this.changed(Object.keys(places));
	}
	/** Tells the listeners if an answer they have, or one of `fresh`, is another one now. */
	changed(fresh: string[] = []): void {
		let any = fresh.some((address) => !this.#returned.has(address));
		for (const [address, last] of this.#returned) {
			const next = this.#answer(placeOfAddress(address)!, address);
			if (next === last) continue;
			any = true;
			if (next) this.#returned.set(address, next);
			else this.#returned.delete(address);
		}
		if (any) for (const listener of [...this.#listeners]) listener();
	}

	/** The addresses to ask the server for now. */
	questions(): string[] {
		const addresses = [...this.#toAsk];
		this.#toAsk.clear();
		return addresses;
	}
	disconnected(): void {
		// The server follows them per connection.
		this.#toAsk = new Set(this.#asked);
	}
}
