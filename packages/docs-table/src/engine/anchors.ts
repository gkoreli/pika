/** Where the anchors of comments and changes are now. */
import type { AnchorResolution } from "@pika/documents";
import { addressOfPlace, placeOfAddress } from "@pika/documents/table";
import { formatCell } from "../registry.ts";
import { anchorExcerpt } from "../strings.ts";
import type { Store } from "./store.ts";

const TITLE = 100;
/** Above this many rows one pass over all of them is cheaper than counting for each. */
const COUNTED = 10;
const DETACHED: AnchorResolution = { state: "detached" };
const cut = (text: string, chars: number) => (text.length <= chars ? text : `${text.slice(0, chars - 1).replace(/[\uD800-\uDBFF]$/, "")}…`);

/** The number of rows before each one in the manual order. */
function positions(store: Store, ids: readonly number[]): Map<number, number> {
	const { db } = store;
	const found = new Map<number, number>();
	if (ids.length <= COUNTED) {
		for (const id of ids) found.set(id, db.first<{ n: number }>("SELECT count(*) AS n FROM tbl_rows WHERE gone IS NULL AND ord < (SELECT ord FROM tbl_rows WHERE id = ?)", id)!.n);
		return found;
	}
	const wanted = new Set(ids);
	let position = 0;
	for (const { id } of db.sql.exec("SELECT id FROM tbl_rows WHERE gone IS NULL ORDER BY ord, id")) {
		if (wanted.has(id as number)) found.set(id as number, position);
		position++;
	}
	return found;
}

/** `order` as the client counts it for loaded rows: the position of the row and a thousandth per column; columns are negative. */
export function resolveAddresses(store: Store, addresses: readonly string[]): Record<string, AnchorResolution> {
	const places = addresses.map((address) => ({ address, place: placeOfAddress(address) }));
	const rowIds = places.flatMap(({ place }) => (place && place.kind !== "column" ? [place.rowId] : []));
	const found = store.find([...new Set(rowIds)]);
	const live = [...found.values()].filter((row) => !row.gone).map((row) => row.id);
	const rows = new Map(store.read(live, store.columns).map(({ id, row }) => [row.id, { id, row }]));
	const at = positions(store, live);
	const { primaryColumnId } = store.schema;
	const answers = places.map(({ address, place }): [string, AnchorResolution] => {
		if (!place) return [address, DETACHED];
		const position = place.kind === "row" ? -1 : store.columns.findIndex(({ column }) => column.id === place.columnId);
		const column = store.columns[position]?.column;
		if (place.kind === "column") {
			return [address, column ? { state: "attached", order: position - store.columns.length, address: addressOfPlace(place), label: column.name, excerpt: column.name } : DETACHED];
		}
		const row = rows.get(place.rowId);
		if (!row || (place.kind === "cell" && !column)) return [address, DETACHED];
		const shown = (id: string) => {
			const placed = store.columnById(id)!.column;
			return formatCell(placed, row.row.cells[id] ?? null);
		};
		const title = cut(shown(primaryColumnId).replace(/\s+/g, " ").trim(), TITLE) || "Untitled";
		return [address, {
			state: "attached",
			order: at.get(row.id)! + (column ? (position + 1) / 1_000 : 0),
			address: addressOfPlace(place),
			label: column ? `${title} · ${column.name}` : title,
			excerpt: anchorExcerpt(shown(column?.id ?? primaryColumnId)),
		}];
	});
	return Object.fromEntries(answers);
}
