/** Rows for tests and the development page: the same ones for the same seed. */
import { type CellValue, SELECT_COLORS, type TableColumn } from "@pika/documents/table";
import { newId } from "@pika/documents";
import type { Change, NewRow } from "./change.ts";
import { keysBetween } from "./ord.ts";
import type { SqlParam } from "./sql.ts";
import type { Store } from "./store.ts";
import { AUTOMATIC, encode } from "./values.ts";

export interface SeedOptions {
	rows: number;
	/** How many, of all types in turn, or which ones. */
	columns: number | TableColumn[];
	seed?: number;
	/** Part of the cells that stay empty, 0.2 when absent. */
	empty?: number;
}

/** mulberry32: numbers from 0 to 1. */
export function randomFrom(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const WORDS = "project Review customer Budget meeting launch Server design invoice Contract draft team quarter report Berlin Zürich update École priority blocked release partner".split(" ");
const HAN = [..."项目预算客户会议发布服务器设计发票合同草稿团队季度报告北京上海更新优先级阻塞版本合作伙伴"];
const TYPES = ["text", "number", "select", "date", "checkbox", "multi_select", "text", "link", "number", "text"] as const;
const NAMES: Record<string, string> = { text: "Text", number: "Number", select: "Status", date: "Date", checkbox: "Done", multi_select: "Tags", link: "Link" };

function seedColumns(count: number): TableColumn[] {
	return Array.from({ length: count }, (_, i) => {
		const type = TYPES[i % TYPES.length]!;
		const options = type === "select" || type === "multi_select" ? { options: Array.from({ length: 5 + (i % 7) }, (_o, k) => ({ id: newId("opt"), name: `Option ${k + 1}`, color: SELECT_COLORS[k % SELECT_COLORS.length]! })) } : {};
		return { id: newId("col"), name: i === 0 ? "Name" : `${NAMES[type]} ${i + 1}`, type, options } as TableColumn;
	});
}
function valueFor({ type, options }: TableColumn, random: () => number): CellValue {
	const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
	const words = (n: number) => Array.from({ length: n }, () => pick(WORDS)).join(" ");
	const ids = () => (options as { options: { id: string }[] }).options.map((option) => option.id);
	const day = () => new Date(1.6e12 + Math.floor(random() * 2_000) * 86_400_000).toISOString().slice(0, 10);
	switch (type) {
		case "text":
			return random() < 0.3 ? Array.from({ length: 2 + Math.floor(random() * 12) }, () => pick(HAN)).join("") : words(1 + Math.floor(random() * 8));
		case "number":
			return random() < 0.5 ? Math.floor(random() * 10_000) : Math.round(random() * 1e6) / 100;
		case "select":
			return ids().length > 0 ? pick(ids()) : null;
		case "multi_select":
			return ids().length > 0 ? [...new Set([pick(ids()), pick(ids())])] : null;
		case "date":
			return random() < 0.7 ? { start: day() } : { start: `${day()}T${String(8 + Math.floor(random() * 10)).padStart(2, "0")}:30` };
		case "checkbox":
			return random() < 0.5 ? true : null;
		case "link":
			return { url: `https://example.com/${Math.floor(random() * 1e6)}`, ...(random() < 0.5 && { title: words(2) }) };
		default:
			return null;
	}
}

export function seedTable(store: Store, change: Change, { rows, columns: wanted, seed = 1, empty = 0.2 }: SeedOptions): void {
	const random = randomFrom(seed);
	const columns = typeof wanted === "number" ? seedColumns(wanted) : wanted;
	const views = [{ id: newId("viw"), name: "Table", type: "table", columns: columns.map(({ id }) => ({ columnId: id })) }];
	const numbers = Object.fromEntries(columns.map(({ id }, i) => [id, i + 1]));
	store.putState({ schema: { revision: 1, columns, primaryColumnId: columns[0]!.id, views }, numbers }, change.seq);
	const filled = columns.flatMap((column, i) => (AUTOMATIC[column.type] ? [] : [{ column, n: i + 1 }]));
	const keys = keysBetween(null, null, rows);
	for (let from = 0; from < rows; from += 5_000) {
		const part = keys.slice(from, from + 5_000).map((ord, i): NewRow => {
			const cells = new Map<number, SqlParam>();
			for (const { column, n } of filled) if (random() >= empty) cells.set(n, encode(column.type, valueFor(column, random)));
			return { rowId: `row_${String(from + i + 1).padStart(7, "0")}`, ord, cells };
		});
		change.insertRows(part);
	}
}
