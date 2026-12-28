/**
 * Remarks on repository files that no agent has yet, kept in `@pika/outbox` under `file:...` addresses:
 * a file is no document, so the list of documents (`doc:...`) never finds them.
 */
import { resolveAnchorRange, sourceOf } from "@pika/docs-text";
import { type DocumentSession, encodeTextRange } from "@pika/documents";
import { createMemoryDevice, type Holder, newEntryId, Outbox } from "@pika/outbox";
import { outboxForScope } from "../lib/outbox";
import type { FieldEntryData } from "../lib/useField";
import type { EditorStore } from "../nodes/editor";
import { baseName } from "../nodes/files";
import { createDraftBook, type DraftBook } from "./drafts";

/** As much as an anchor of a text quotes. */
const QUOTE_CHARS = 2_000;

interface FileOutboxState {
	outbox: Outbox;
	ownsOutbox: boolean;
	holders: Map<string, { holder: Holder; book: DraftBook }>;
}

const byStore = new WeakMap<EditorStore, FileOutboxState>();

export const fileAddress = (node: string, path: string): string => `file:${JSON.stringify([node, path])}`;

function stateOf(store: EditorStore): FileOutboxState {
	let state = byStore.get(store);
	if (!state) {
		const scope = store.place?.account.scope;
		const outbox = scope ? outboxForScope(scope) : new Outbox(createMemoryDevice(), { openThrottleMs: 0, beforeUnload: false });
		state = { outbox, ownsOutbox: !scope || typeof indexedDB === "undefined", holders: new Map() };
		byStore.set(store, state);
		store.onDispose(() => closeFileOutbox(store));
	}
	return state;
}

/** The `@pika/outbox` `Holder` for one file of one node (opened lazily, closed when `EditorStore` disposes). */
export function fileHolderOf(store: EditorStore, path: string): Holder {
	const state = stateOf(store);
	const address = fileAddress(store.place?.node ?? "", path);
	let slot = state.holders.get(address);
	if (!slot) {
		const holder = state.outbox.open(address);
		slot = { holder, book: createDraftBook(holder) };
		state.holders.set(address, slot);
	}
	return slot.holder;
}

/** Case E14 (`decisions.md` #12): records owner words taken out by "Use the file's" as a `returned` entry on the file's holder. */
export function recordTheirsChosen(store: EditorStore, path: string, words: string): void {
	if (!words.trim()) return;
	const holder = fileHolderOf(store, path);
	const data: FieldEntryData = { label: baseName(path), began: "" };
	void holder
		.write({
			put: [
				{
					id: newEntryId("fld"),
					kind: "field",
					state: "returned",
					words,
					reason: "You chose the file's version",
					data,
				},
			],
		})
		.catch(() => {});
}

/** The remarks on one file of one node. */
export function remarksOn(store: EditorStore, path: string): DraftBook {
	const state = stateOf(store);
	const address = fileAddress(store.place?.node ?? "", path);
	fileHolderOf(store, path);
	return state.holders.get(address)!.book;
}

/** Closes every file holder owned by `store`, flushing dirty remarks and fields and releasing locks. */
export function closeFileOutbox(store: EditorStore): void {
	const state = byStore.get(store);
	if (!state) return;
	byStore.delete(store);
	const closing: Promise<void>[] = [];
	for (const { holder, book } of state.holders.values()) {
		book.dispose();
		closing.push(holder.close().catch(() => {}));
	}
	state.holders.clear();
	if (state.ownsOutbox) {
		void Promise.allSettled(closing).then(() => state.outbox.dispose());
	}
}

/**
 * Keeps the places of the remarks at their words. The characters of a file have new identities each time it is opened,
 * so only the stored quote leads back to them, and it has to follow every edit. A place that is gone stays as it was: an
 * undo can bring its words back. Returns the function that stops it.
 */
export function followPlaces(remarks: DraftBook, { doc }: DocumentSession): () => void {
	const text = sourceOf(doc);
	const follow = () => {
		for (const { id, anchor } of remarks.all.get()) {
			const range = resolveAnchorRange(doc, anchor);
			if (!range) continue;
			const quote = text.toString().slice(range.from, Math.min(range.to, range.from + QUOTE_CHARS));
			remarks.move(id, { ...anchor, quote, data: encodeTextRange(text, range.from, range.to) });
		}
	};
	follow();
	text.observe(follow);
	return () => text.unobserve(follow);
}
