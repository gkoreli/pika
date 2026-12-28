/** The field for a remark on a file: its words are on this device from the first letter until an agent has them. */
import { type ReactNode, type Ref, useEffect, useState } from "react";
import { Discard } from "./DraftNote";
import type { Draft, DraftBook } from "./drafts";
import { useStorePart } from "./hooks";
import { CommentField } from "./parts";
import { AtPlace, type CommentDraft } from "./SelectionActions";

const TITLE = "Remark for an agent";

export function FileRemark({
	remarks,
	at,
	known,
	revision,
	blocked,
	footer,
	fieldRef,
	onWrite,
	onSend,
	onClose,
}: {
	remarks: DraftBook;
	at: CommentDraft;
	/** What was written before; read once. */
	known: Draft | undefined;
	revision: number;
	blocked: string | undefined;
	footer: ReactNode;
	fieldRef: Ref<HTMLTextAreaElement>;
	/** The remark that has the words now; undefined while there are none. */
	onWrite: (id: string | undefined) => void;
	/** Throws when the remark cannot be sent as it is. Otherwise it closes the field. */
	onSend: (draft: Draft) => void;
	/** The words stay on this device, unless they were discarded. */
	onClose: () => void;
}) {
	const [writer] = useState(() => remarks.field({ kind: "new", anchor: at.anchor }, known));
	useEffect(() => () => writer.dispose(), [writer]);
	const [first] = useState(writer.text);
	const written = useStorePart(remarks.all, () => writer.draft()?.id);
	const unkept = useStorePart(remarks.all, () => writer.unkept());
	return (
		<AtPlace draft={at} revision={revision} title={TITLE}>
			<CommentField
				label={TITLE}
				placeholder="What should change?"
				submitLabel="Add to chat"
				initial={first}
				// One that comes back by itself does not take the focus from the text.
				autoFocus={!known}
				fieldRef={fieldRef}
				{...(blocked === undefined ? {} : { blocked })}
				onDraft={(text) => {
					writer.write(text);
					onWrite(writer.draft()?.id);
				}}
				onSubmit={(text) => {
					onSend(writer.toPost(text));
					return false;
				}}
				onCancel={onClose}
			/>
			{unkept && (
				<p role="alert" className="mt-1.5 text-meta text-red">
					This text could not be kept on this device. Send it or copy it before you close the page.
				</p>
			)}
			<div className="mt-1 flex flex-wrap items-center justify-between">
				{footer}
				{written !== undefined && (
					<span className="ml-auto flex flex-wrap items-center">
						<Discard
							onDiscard={() => {
								remarks.remove(written);
								onClose();
							}}
						/>
					</span>
				)}
			</div>
		</AtPlace>
	);
}
