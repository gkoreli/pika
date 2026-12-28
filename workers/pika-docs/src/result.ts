/** Errors keep their code across Durable Object calls, where a thrown class would lose it. */
import { DocumentError, fromWireError, toWireError, type WireError } from "@pika/documents";

export type Result<T> = { ok: true; value: T } | ({ ok: false } & WireError);

export async function toResult<T>(run: () => T | Promise<T>): Promise<Result<T>> {
	try {
		return { ok: true, value: await run() };
	} catch (error) {
		if (!(error instanceof DocumentError)) throw error;
		return { ok: false, ...toWireError(error) };
	}
}
export function unwrap<T>(result: Result<T>): T {
	if (!result.ok) throw fromWireError(result);
	return result.value;
}
