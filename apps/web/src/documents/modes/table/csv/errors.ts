import { DocumentError } from "@pika/documents";
import type { InvalidCsvCell } from "@pika/documents/table";
import { errorText } from "../../../hooks";

const sentence = (text: string): string => (/[.!?。！？]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);

export interface CsvProblem {
	message: string;
	/** The first cells that could not be read, when they were the reason. */
	cells: InvalidCsvCell[];
	/** How many there are, when `cells` has not all. */
	count?: number;
}

export const wasCancelled = (error: unknown): boolean => error instanceof DocumentError && error.details.reason === "cancelled";

export function problemOf(error: unknown): CsvProblem {
	const message = sentence(errorText(error));
	if (!(error instanceof DocumentError)) return { message, cells: [] };
	const { invalid, invalidCells, reason } = error.details;
	if (Array.isArray(invalid)) {
		const count = typeof invalidCells === "number" ? invalidCells : invalid.length;
		return {
			message: `${count === 1 ? "1 cell" : `${count.toLocaleString("en-US")} cells`} cannot be read, so nothing was imported.`,
			cells: invalid as unknown as InvalidCsvCell[],
			count,
		};
	}
	// With a reason, the message says all that is known, such as that rows may have been stored.
	if (error.code !== "unavailable" || reason !== undefined) return { message, cells: [] };
	return { message: `CSV is not available now. ${message} Check the connection and try again.`, cells: [] };
}
