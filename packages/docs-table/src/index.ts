import { inspectCells } from "./review-cells.ts";

export * from "./column-type.ts";
export * from "./convert.ts";
export { fits, shownValue } from "./fits.ts";
export { CSV_PREVIEW_BYTES, CSV_ROW_CHARS, CsvDecoder, type CsvLimits, CsvParser, findCsvDelimiter, previewCsv, readCsv } from "./csv.ts";
export * from "./registry.ts";
export { compareCodePoints, foldText, SORT_KEY_CHARS } from "./strings.ts";
export { joinNames, splitNames } from "./types/multi-select.ts";
export { optionKey } from "./types/select.ts";
export { wallClock } from "./zone.ts";

/** What names the type where the others have a `DocumentTypeModule`: the content of a table is no Yjs document, so there is no module. */
export const tableType = { type: "table", inspectCells } as const;
