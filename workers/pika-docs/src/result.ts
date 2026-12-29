/** Errors keep their code across Durable Object calls, where a thrown class would lose it. */
import { DocumentError, type DocumentErrorCode, fromWireError, toWireError, type WireError } from "@pika/documents";

export type Result<T> = { ok: true; value: T } | ({ ok: false } & WireError);

/** Error codes added by the private-binding/quick-send surface, kept verbatim across the DO RPC boundary. */
const EXTRA_ERROR_CODES = new Set(["batch_conflict", "revision_conflict", "mode_mismatch"]);

export async function toResult<T>(run: () => T | Promise<T>): Promise<Result<T>> {
	try {
		return { ok: true, value: await run() };
	} catch (error) {
		if (!(error instanceof DocumentError)) throw error;
		return { ok: false, ...toWireError(error) };
	}
}
export function unwrap<T>(result: Result<T>): T {
	if (!result.ok) {
		if (EXTRA_ERROR_CODES.has(result.error)) {
			throw new DocumentError(result.error as unknown as DocumentErrorCode, result.message, result.details);
		}
		throw fromWireError(result);
	}
	return result.value;
}
