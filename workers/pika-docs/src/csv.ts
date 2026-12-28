/** CSV files of the owner over HTTP, beside the live connection, so that a large file does not hold up edits. */
import { CSV_PREVIEW_BYTES, previewCsv } from "@pika/docs-table";
import { type CsvCommit, DocumentError } from "@pika/documents";
import type { CsvExport, CsvFormat } from "@pika/documents/table";
import { binary, empty, json, readBody, readJson } from "./http.ts";
import { unwrap } from "./result.ts";
import type { DocumentCalls } from "./router.ts";

/** Many columns with all their options. */
const COMMIT_BYTES = 4 * 1024 * 1024;

type CsvCalls = Pick<DocumentCalls, "csvReceive" | "csvCommit" | "csvCancel" | "csvExport">;

function formatOf(url: URL): Partial<CsvFormat> {
	const given = url.searchParams.get("format");
	if (given === null) return {};
	let format: unknown;
	try {
		format = JSON.parse(given);
	} catch {
		throw new DocumentError("invalid_request", "`format` is not valid JSON");
	}
	if (typeof format !== "object" || format === null || Array.isArray(format)) throw new DocumentError("invalid_request", "`format` must be a JSON object");
	return format;
}

/** `path` is what stands behind `csv`. */
export async function csvRoute(request: Request, url: URL, path: readonly string[], document: CsvCalls): Promise<Response> {
	const [part, importId, action, index] = path;
	const route = `${request.method} ${part}/${path.length}`;
	// Pure: the document is not asked.
	if (route === "POST preview/1") return json(previewCsv(await readBody(request, CSV_PREVIEW_BYTES), formatOf(url)));
	if (route === "POST export/1") return binary(unwrap(await document.csvExport((await readJson(request)) as CsvExport)), "text/csv; charset=utf-8");
	if (part === "imports" && importId !== undefined) {
		if (route === "PUT imports/4" && action === "chunks" && /^\d{1,4}$/.test(index!)) {
			unwrap(await document.csvReceive(importId, Number(index), await readBody(request, CSV_PREVIEW_BYTES)));
			return empty();
		}
		if (route === "POST imports/3" && action === "commit") return json(unwrap(await document.csvCommit(importId, (await readJson(request, COMMIT_BYTES)) as unknown as CsvCommit)));
		if (route === "DELETE imports/2") {
			unwrap(await document.csvCancel(importId));
			return empty();
		}
	}
	throw new DocumentError("not_found", "Unknown route");
}
