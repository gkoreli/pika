import type { Author } from "@pika/documents";
import { authorKey } from "@pika/documents/table";
import { accept, type ColumnTypeModule, COUNTS, NOT_EDITABLE, refuse } from "../column-type.ts";
import { textSortKey } from "../strings.ts";
import { LAST_MOMENT, wallClock } from "../zone.ts";

/** A moment, shown to the minute in `conventions.timeZone` or UTC. As text ISO 8601 in UTC. Sort key: the milliseconds. */
function momentType<T extends "created_time" | "edited_time">(type: T): ColumnTypeModule<"created_time" | "edited_time"> & { type: T } {
	return {
		type,
		editable: false,
		groupable: true,
		sortKeyKind: "number",
		operators: ["is", "is_not", "before", "after", "on_or_before", "on_or_after", "is_empty", "is_not_empty"],
		summaries: [...COUNTS, "min", "max"],
		validate(value) {
			const isMoment = typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= LAST_MOMENT;
			return isMoment ? accept(value) : refuse("invalid", "A moment is a number of milliseconds since 1970");
		},
		parse: () => NOT_EDITABLE,
		format: (value, _options, { timeZone }) => wallClock(value, timeZone).slice(0, 16).replace("T", " "),
		toText: (value) => new Date(value).toISOString(),
		sortKey: (value) => value,
	};
}
export const createdTimeType = momentType("created_time");
export const editedTimeType = momentType("edited_time");

const nameOf = (author: Author) => (author.kind === "owner" ? "Owner" : author.agent.name);

/** Sort key: string. The owner first, then agents by name as for a text; `authorKey` tells apart those with one name. */
function authorType<T extends "created_by" | "edited_by">(type: T): ColumnTypeModule<"created_by" | "edited_by"> & { type: T } {
	return {
		type,
		editable: false,
		groupable: true,
		sortKeyKind: "string",
		operators: ["any_of", "none_of", "is_empty", "is_not_empty"],
		summaries: COUNTS,
		validate(value) {
			const author = value as unknown as Partial<Author & { kind: "agent" }> | null;
			const isAuthor =
				typeof author === "object" &&
				((author?.kind as string) === "owner" || (author?.kind === "agent" && typeof author.agent?.sessionId === "string" && typeof author.agent.name === "string"));
			return isAuthor ? accept(value as unknown as Author) : refuse("invalid", "Not an author");
		},
		parse: () => NOT_EDITABLE,
		format: nameOf,
		toText: nameOf,
		sortKey: (value) => value && (value.kind === "owner" ? "0" : `1${textSortKey(value.agent.name)} ${authorKey(value)}`),
	};
}
export const createdByType = authorType("created_by");
export const editedByType = authorType("edited_by");
