/** The drafts that no thread can show in its reply field: each gets a card of its own beside the text. */
import type { ConnectionState, DocAnchor, DocumentSession, ProposalEntry, Store, Thread } from "@pika/documents";
import { createStore } from "@pika/documents";
import { useEffect, useMemo, useState } from "react";
import type { Draft, DraftBook } from "./drafts";
import { type Placed, usePlaced, useStore } from "./hooks";
import type { DocumentMode } from "./mode";

export interface DraftCard {
	draft: Draft;
	/** Why it cannot be posted as it is, for the owner. Without it the card has a field; "" says that the document takes no comments. */
	blocked?: string;
	/** The thread can take it once it is open again. */
	canReopen?: true;
}
export type PlacedDraft = Placed<DraftCard & { id: string; anchor: DocAnchor }>;

const NO_PROPOSALS: Store<ProposalEntry[]> = createStore<ProposalEntry[]>([]);
/** The proposals follow the content, each in a message of its own. Until then none of them counts as gone. */
const PROPOSALS_MS = 1_000;

/** What is known of the document: "waiting" before its first answer, "partly" when only this device has answered. */
export type Known = "all" | "partly" | "waiting";
function useKnown(state: ConnectionState["state"]): Known {
	const [settled, setSettled] = useState(false);
	const live = state === "live";
	useEffect(() => {
		if (!live) return;
		const timer = setTimeout(() => setSettled(true), PROPOSALS_MS);
		return () => {
			clearTimeout(timer);
			setSettled(false);
		};
	}, [live]);
	if (live) return settled ? "all" : "waiting";
	return state === "connecting" ? "waiting" : "partly";
}

interface Around {
	threads: readonly Thread[];
	proposals: readonly ProposalEntry[];
	known: Known;
	/** The document takes no comments, so no field shows any draft. */
	readOnly: boolean;
}

/** Undefined when a field of the document has it, or when it is not known yet. */
export function cardOf(draft: Draft, newest: boolean, { threads, proposals, known, readOnly }: Around): DraftCard | undefined {
	if (readOnly) return { draft, blocked: "" };
	if (draft.kind === "new") return { draft };
	const missing = (gone: string, unknown: string): DraftCard | undefined =>
		known === "waiting" ? undefined : { draft, blocked: known === "all" ? gone : unknown };
	if (draft.kind === "ask") {
		const open = proposals.some(({ edit }) => edit.id === draft.proposalId && edit.status === "open");
		return open ? { draft } : missing("This proposal is no longer open.", "This proposal can be found when the connection is back.");
	}
	const thread = threads.find(({ id }) => id === draft.threadId);
	const message = draft.kind === "edit" ? thread?.messages.find(({ id }) => id === draft.messageId) : undefined;
	if (!thread || (draft.kind === "edit" && !message))
		return missing("The comment was deleted.", "The comment can be found when the connection is back.");
	if (message?.batchId !== undefined) return { draft, blocked: "The comment was sent before this change was posted." };
	if (thread.status === "resolved") return { draft, blocked: "The comment is resolved.", canReopen: true };
	return newest ? undefined : { draft, blocked: "You wrote another text here in another window." };
}

/** The replies and changed comments whose thread is not drawn, because its file is not the one that is shown. */
export function awayReplies(
	drafts: readonly Draft[],
	threads: readonly { item: Thread; place: PlacedDraft["place"] }[],
	isAway: (anchor: DocAnchor) => boolean,
): PlacedDraft[] {
	return drafts.flatMap((draft) => {
		if (draft.kind !== "reply" && draft.kind !== "edit") return [];
		const thread = threads.find(({ item }) => item.id === draft.threadId && item.status === "open");
		if (!thread || !isAway(thread.item.anchor)) return [];
		const { anchor } = thread.item;
		return [{ item: { id: draft.id, anchor, draft: { ...draft, anchor } }, place: thread.place, order: Number.MAX_VALUE }];
	});
}

/**
 * `writing`: the place whose field for a new comment is open, which shows its draft itself. Two anchors are at the same
 * place when `placeKey` says the same.
 */
export function useDraftCards(options: {
	drafts: DraftBook;
	session: DocumentSession;
	mode: DocumentMode;
	threads: readonly Thread[];
	state: ConnectionState["state"];
	writing: DocAnchor | undefined;
	placeKey: (anchor: DocAnchor) => string;
}): readonly PlacedDraft[] {
	const { drafts, session, mode, threads, state, writing, placeKey } = options;
	const list = useStore(drafts.shape);
	const proposals = useStore(session.review?.entries ?? NO_PROPOSALS);
	const known = useKnown(state);
	const cards = useMemo(() => {
		const around: Around = { threads, proposals, known, readOnly: state === "rejected" };
		return list.flatMap((draft) => {
			const newest =
				list.findLast(
					(other) =>
						other.kind === draft.kind && (draft.kind === "edit" ? other.messageId === draft.messageId : other.threadId === draft.threadId),
				) === draft;
			const card = cardOf(draft, newest, around);
			return card ? [{ ...card, id: draft.id, anchor: draft.anchor }] : [];
		});
	}, [list, threads, proposals, known, state]);
	const placed = usePlaced(session, mode, cards);
	const open = writing && placeKey(writing);
	return open === undefined ? placed : placed.filter(({ item }) => item.draft.kind !== "new" || placeKey(item.anchor) !== open);
}
