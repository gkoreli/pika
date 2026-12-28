import { fileAnchor, sourceFiles } from "@pika/docs-source";
import type { DocAnchor } from "@pika/documents";
import * as Y from "yjs";
import { changedRange, lineAt } from "../../changedText";

/** One place in each file that a transaction changed: its text, or the beginning of a file that came back or has another name. */
export function changedFiles(transaction: Y.Transaction): DocAnchor[] {
	const files = transaction.doc.getMap("files");
	const keys = (type: Y.AbstractType<any>): ReadonlySet<string | null> =>
		transaction.changed.get(type as unknown as Y.AbstractType<Y.YEvent<any>>) ?? new Set();
	return sourceFiles(transaction.doc).flatMap((file) => {
		if (!file.text) return [];
		const entry = files.get(file.id);
		const isOther = keys(files).has(file.id) || (entry instanceof Y.Map && keys(entry).size > 0);
		const range = isOther ? lineAt(file.text.toString(), 0) : changedRange(transaction, file.text);
		return range ? [fileAnchor(file, range.from, range.to)] : [];
	});
}
