import { readCsv } from "@pika/docs-table";
import { SCRIPT_LIMITS, type TransactTable } from "@pika/docs-table/engine";
import { type AgentSchemaEdit, type AgentTableDescription, TABLE_LIMITS } from "@pika/documents/table";
import { type Fields, object, string } from "./draft.ts";
import { refuse } from "./runtime.ts";

/** Keep inference and parsing in the editor's reader. Explicit types take
 * precedence over inference. No conversion of an existing column is implicit.
 */
export function insertCsv(table: TransactTable, description: AgentTableDescription, text: string, options: Fields, zone: string) {
	for (const k of Object.keys(options))
		if (!["types", "delimiter", "conventions"].includes(k)) refuse("Use types, delimiter or conventions for importCsv.");
	const types = object(options.types ?? {}, "types");
	const conventions = object(options.conventions ?? {}, "conventions");
	for (const key of Object.keys(conventions))
		if (key !== "decimal" && key !== "dateOrder") refuse("CSV conventions are decimal and dateOrder.");
	const { rows, columns, format } = readCsv(
		text,
		{
			header: true,
			conventions: { ...conventions, timeZone: zone },
			...(options.delimiter !== undefined && { delimiter: string(options.delimiter, "delimiter") }),
		},
		{ maxColumns: TABLE_LIMITS.columns, maxRows: SCRIPT_LIMITS.insertedRows, maxCells: 500_000 },
	);
	if (!columns.length) refuse("A CSV header must name at least one column.");
	const names = columns.map((c) => c.name);
	if (new Set(names).size !== names.length || names.some((k) => !k.trim())) refuse("Give each CSV column a unique, nonempty header.");
	for (const key of Object.keys(types)) if (!names.includes(key)) refuse("There is no " + key + " in the CSV header.");
	const primary = description.columns.find((c) => c.primary);
	const schema: AgentSchemaEdit[] = [];
	for (const [i, { name, suggested, ambiguous }] of columns.entries()) {
		const matches = description.columns.filter((c) => c.name === name);
		if (matches.length > 1) refuse("More than one column named " + name + ". Rename one of them before import.");
		const existing = matches[0];
		const explicit = Object.hasOwn(types, name) ? string(types[name], "type of " + name) : undefined;
		const type = explicit ?? existing?.type ?? suggested.type;
		if (ambiguous && type !== "text" && !Object.hasOwn(conventions, ambiguous))
			refuse("Ambiguous " + name + ". Give conventions." + ambiguous + " or import as text.");
		if (existing) {
			if (type !== existing.type) refuse("Column " + name + " is " + existing.type + ". An import cannot convert it to " + type + ".");
		} else if (
			i === 0 &&
			type === "text" &&
			primary &&
			description.rows === 0 &&
			description.columns.length === 1 &&
			primary.name === "Name" &&
			!names.includes(primary.name)
		) {
			schema.push({ op: "update_column", column: primary.id, name });
		} else {
			const settings =
				type === suggested.type && (suggested.type === "number" || suggested.type === "date") ? { ...suggested.options } : undefined;
			schema.push({ op: "add_column", name, type, ...(settings && { settings }) });
		}
	}
	const created = schema.length ? table.editSchema(schema) : [];
	if (rows.length)
		table.insertRows({
			columns: names,
			rows: rows.map((row) => row.map((v) => (v === "" ? null : v))),
			conventions: format.conventions,
			createOptions: true,
			invalid: "refuse",
		});
	return { created, rows: rows.length, names };
}
