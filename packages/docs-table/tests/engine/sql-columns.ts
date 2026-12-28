import { expect } from "vitest";
import type { openDatabase } from "./database.ts";

/** Nothing names an SQL column that does not exist any more. */
export function checkColumns(sql: ReturnType<typeof openDatabase>): void {
	const all = <T>(text: string) => [...sql.exec(text)] as T[];
	const kept = all<{ n: number }>("SELECT n FROM tbl_columns WHERE dropped IS NULL").map(({ n }) => n);
	const real = (name: string, prefix: string) => all<{ name: string }>(`SELECT name FROM pragma_table_info('${name}')`).flatMap((column) => (new RegExp(`^${prefix}\\d+$`).test(column.name) ? [Number(column.name.slice(1))] : []));
	expect(real("tbl_rows", "c").sort((a, b) => a - b)).toEqual(kept);
	expect(kept.length).toBeLessThanOrEqual(88);
	for (const [name, prefix] of [["tbl_fold", "f"], ["tbl_keys", "k"]] as const) expect(real(name, prefix).filter((n) => !kept.includes(n)), name).toEqual([]);
	for (const name of ["tbl_marks", "tbl_past", "tbl_options"]) expect(all(`SELECT col FROM ${name} WHERE col IN (SELECT n FROM tbl_columns WHERE dropped = 1)`), name).toEqual([]);
	const [past] = all<{ bytes: number | null }>("SELECT sum(24 + CASE typeof(before) WHEN 'text' THEN length(before) ELSE 8 END) AS bytes FROM tbl_past");
	expect(all<{ value: number }>("SELECT value FROM tbl_meta WHERE key = 'past_bytes'")[0]?.value ?? 0).toBe(past!.bytes ?? 0);
}
/** No two rows, deleted ones included, have one place in the manual order. */
export function checkOrder(sql: ReturnType<typeof openDatabase>): void {
	expect([...sql.exec("SELECT ord, group_concat(rid) AS rows FROM tbl_rows GROUP BY ord HAVING count(*) > 1")]).toEqual([]);
}
