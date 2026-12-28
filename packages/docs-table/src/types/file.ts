import { type FileValue, TABLE_LIMITS } from "@pika/documents/table";
import { accept, type ColumnTypeModule, COUNTS, EMPTY, refuse } from "../column-type.ts";
import { textSortKey, wellFormed } from "../strings.ts";
import { joinNames } from "./multi-select.ts";

/** Assets of the document. As text only their names, which cannot be read back. Sort key: string, as for a text, of the names. */
export const fileType: ColumnTypeModule<"file"> = {
	type: "file",
	editable: true,
	groupable: false,
	sortKeyKind: "string",
	operators: ["contains", "not_contains", "is_empty", "is_not_empty"],
	summaries: COUNTS,
	validate(value) {
		if (!Array.isArray(value)) return refuse("invalid", "The value of a file column is a list of files");
		const files: FileValue[] = [];
		for (const file of value) {
			if (typeof file !== "object" || file === null || Array.isArray(file)) return refuse("invalid", "A file is an object");
			const { id, mimeType, size, name } = file;
			if (
				typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id) || typeof mimeType !== "string" || !mimeType ||
				typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || typeof name !== "string" || !name.trim()
			) {
				return refuse("invalid", "A file has the id, type, and size of an asset, and a name");
			}
			files.push({ id, mimeType, size, name: wellFormed(name).trim() });
		}
		if (files.length > TABLE_LIMITS.filesPerCell) return refuse("too_large", `A cell has at most ${TABLE_LIMITS.filesPerCell} files`);
		return files.length === 0 ? EMPTY : accept(files);
	},
	parse: () => refuse("not_text", "Files are uploaded, not typed"),
	format: (value) => value.map((file) => file.name).join(", "),
	toText: (value) => joinNames(value.map((file) => file.name)),
	sortKey: (value) => value && textSortKey(value.map((file) => file.name).join(", ")),
};
