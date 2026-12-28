/** What was written for a table that was deleted before the server had it: all of it, to be read, copied, and let go. */
import { createStore, type DocumentSession, type Store } from "@pika/documents";
import type { RefusedEdit, TableSession } from "@pika/documents/table";
import { Callout } from "../../../../components/ui";
import { sanitize } from "../../../../nodes/contract";
import { useStore } from "../../../hooks";
import { type Kept, type Left, LeftCount, LeftList, useLeft } from "../../../OnlyHere";
import { type CellDraft, dropCellDraft, useCellDrafts } from "../cells";
import { keptEdit } from "./KeptText";

const NONE: Store<readonly never[]> = createStore<readonly never[]>([]);

const UNKEPT = "This device cannot store the text. Copy it before you close the page.";
/** What did not fit its cell, or was in an open one. */
export const keptDraft = ({ column, text, unkept }: CellDraft): Kept => ({
	label: column ? `Cell in ${sanitize(column)}` : "Cell",
	place: column ? `in ${sanitize(column)}` : "in a cell",
	text: sanitize(text),
	...(unkept && { problem: UNKEPT }),
});

function useLeftOfTable(session: DocumentSession, table: TableSession): Left[] {
	const { holder } = session;
	const schema = useStore(table.schema);
	const drafts = useCellDrafts(holder, schema);
	const draftIds = new Set(drafts.map((d) => d.id));
	const edits = useStore<readonly RefusedEdit[]>(table.refusedEdits ?? NONE).filter((e) => !draftIds.has(e.changeId));
	const comments = useLeft(session);
	return [
		...edits.map((edit) => ({ id: edit.changeId, ...keptEdit(edit, schema), discard: () => table.discardRefusedEdit?.(edit.changeId) })),
		...comments,
		...drafts.map((draft) => ({ id: draft.id, ...keptDraft(draft), discard: () => dropCellDraft(holder, draft) })),
	];
}

/** Over the canvas, in place of what the shell says of other documents: a table has nothing to export here. */
export function DeletedNotice({ session, table }: { session: DocumentSession; table: TableSession }) {
	return (
		<Callout tone="red" title="This table was deleted elsewhere">
			<LeftCount left={useLeftOfTable(session, table)} nothing="Nothing you wrote is left on this device." />
		</Callout>
	);
}

/** In place of the rows. */
export function LeftWork({ session, table }: { session: DocumentSession; table: TableSession }) {
	return <LeftList left={useLeftOfTable(session, table)} isWhole />;
}
