/**
 * What the owner wrote and has not posted: replies, new comments, edits of a comment, and questions about a proposal.
 * Backed directly by `@pika/outbox` (`kind: "draft"` entries on the document's or file's `Holder`, edited via `OpenField`).
 * Posting moves the draft atomically into the `pending` command entry in one write (Rule 1).
 */
import { type AgentRef, createStore, type DocAnchor, type DocumentSession, newId, type Store } from "@pika/documents";
import { createMemoryDevice, type Entry, type Holder, OpenField, Outbox } from "@pika/outbox";
import { sanitize } from "../nodes/contract";
import { currentHolder, type HolderRef } from "./modes/table/cells";

/** What a text is written for. `prefilled` was in the field before the owner wrote, and is no draft. */
export type DraftTarget = { anchor: DocAnchor; prefilled?: string } & (
	| { kind: "reply"; threadId: string }
	| { kind: "new" }
	| { kind: "edit"; threadId: string; messageId: string }
	| { kind: "ask"; proposalId: string; agent: AgentRef }
);

export interface DraftData {
	kind: DraftTarget["kind"];
	/** The place of the comment when this was written. */
	anchor: DocAnchor;
	/** Of the comment this becomes, made before it is posted: posted a second time, it is still one comment. */
	threadId: string;
	messageId: string;
	proposalId?: string;
	agent?: AgentRef;
}

export interface Draft extends DraftData {
	id: string;
	text: string;
	at: number;
	/** Outbox entry state: `open` while being edited in this holder, `returned` after reload/claim. */
	state: "open" | "returned";
	/** True while the device could not keep the entry (storage full/unavailable or holder ended). */
	unkept?: true;
}

function isHolderStore(ref: HolderRef): ref is Store<Holder> {
	return "get" in ref && "subscribe" in ref && !("write" in ref);
}

const sameTarget = (draft: Draft, target: DraftTarget): boolean =>
	draft.kind === target.kind &&
	(target.kind === "ask"
		? draft.proposalId === target.proposalId
		: target.kind === "edit"
			? draft.messageId === target.messageId
			: target.kind === "reply" && draft.threadId === target.threadId);

const isDraftData = (value: unknown): value is DraftData => {
	if (typeof value !== "object" || value === null) return false;
	const { kind, anchor, threadId, messageId } = value as Partial<DraftData>;
	return kind !== undefined && ["reply", "new", "edit", "ask"].includes(kind) && Boolean(anchor && threadId && messageId);
};

function beginData(target: DraftTarget): DraftData {
	const base: DraftData = {
		kind: target.kind,
		anchor: target.anchor,
		threadId: newId("thr"),
		messageId: newId("msg"),
	};
	if (target.kind === "reply") return { ...base, threadId: target.threadId };
	if (target.kind === "edit") return { ...base, threadId: target.threadId, messageId: target.messageId };
	return target.kind === "ask" ? { ...base, proposalId: target.proposalId, agent: target.agent } : base;
}

/** The kinds as the owner knows them. */
export function draftName({ kind, agent }: Pick<Draft, "kind" | "agent">): string {
	if (kind === "ask") return `Question for ${sanitize(agent?.name ?? "") || "Agent"}`;
	return kind === "reply" ? "Reply" : kind === "edit" ? "Changed comment" : "Comment";
}

/** One field that writes a draft on top of `OpenField`. */
export interface DraftField {
	readonly text: string;
	/** Every change. Nothing left, or what was prefilled, removes the draft. */
	write(text: string): void;
	/** Syncs with an updated entry (e.g. claimed/reloaded) when unfocused, and returns the text to show. */
	adopt(): string;
	/** The draft as it is now; undefined when nothing is written. */
	draft(): Draft | undefined;
	/** True when this field's latest words could not be kept on this device. */
	unkept(): boolean;
	/** Snapshot of the draft as it would be sent (used by file remarks whose send is async IPC). */
	toPost(text: string): Draft;
	/**
	 * Atomically commits this draft in one outbox write via `save(draft, { id, replaces })` (Rule 1).
	 * If `save` throws or returns `false`, the draft stays open as it was.
	 */
	commit(text: string, save: (draft: Draft, write: { id: string; replaces?: string }) => boolean | void): Draft | undefined;
	/** Stops subscriptions when the field unmounts (leaves any open entry in the holder). */
	dispose(): void;
}

/** Comment drafts / file remarks of one address, backed directly by its `@pika/outbox` `Holder`. */
export class DraftBook {
	readonly #holderRef: HolderRef;
	readonly #all = createStore<readonly Draft[]>([]);
	readonly #shape = createStore<readonly Draft[]>([]);
	/** Live anchor overrides for `returned` entries (e.g. file remarks whose Yjs ids reset on open) without violating Rule 3. */
	readonly #movedAnchors = new Map<string, DocAnchor>();
	#stopRef: (() => void) | undefined;
	#stopHolder: (() => void) | undefined;
	#holder: Holder;

	readonly all: Store<readonly Draft[]> = this.#all;
	/** As `all`, but changes only when a draft comes, goes, or changes `unkept`, so texts in it can be older. */
	readonly shape: Store<readonly Draft[]> = this.#shape;

	constructor(holderRef: HolderRef) {
		this.#holderRef = holderRef;
		this.#holder = currentHolder(holderRef)!;
		this.#watchHolder(this.#holder);
		if (isHolderStore(holderRef)) {
			this.#stopRef = holderRef.subscribe(() => {
				const next = holderRef.get();
				if (next === this.#holder) return;
				this.#holder = next;
				this.#watchHolder(next);
				this.#publish();
			});
		}
		this.#publish();
	}

	get holder(): Holder {
		const next = currentHolder(this.#holderRef)!;
		if (next !== this.#holder) {
			this.#holder = next;
			this.#watchHolder(next);
		}
		return this.#holder;
	}

	#watchHolder(holder: Holder): void {
		this.#stopHolder?.();
		const publish = () => this.#publish();
		const s1 = holder.entries.subscribe(publish);
		const s2 = holder.atRisk.subscribe(publish);
		const s3 = holder.ended.subscribe(publish);
		this.#stopHolder = () => {
			s1();
			s2();
			s3();
		};
	}

	#entryToDraft(entry: Entry, unkept: boolean): Draft | undefined {
		if (entry.kind !== "draft" || (entry.state !== "open" && entry.state !== "returned")) return undefined;
		if (!isDraftData(entry.data)) return undefined;
		const moved = entry.state === "returned" ? this.#movedAnchors.get(entry.id) : undefined;
		return {
			...entry.data,
			...(moved && { anchor: moved }),
			id: entry.id,
			text: entry.words,
			at: entry.at,
			state: entry.state,
			...(unkept && { unkept: true as const }),
		};
	}

	#publish(): void {
		const holder = this.#holder;
		const atRisk = holder.atRisk.get() || holder.ended.get() !== undefined;
		const list: Draft[] = [];
		const liveReturned = new Set<string>();
		for (const entry of holder.entries.get()) {
			const draft = this.#entryToDraft(entry, atRisk);
			if (!draft) continue;
			if (entry.state === "returned") liveReturned.add(entry.id);
			list.push(draft);
		}
		for (const id of [...this.#movedAnchors.keys()]) {
			if (!liveReturned.has(id)) this.#movedAnchors.delete(id);
		}
		const prev = this.#all.get();
		const sameAll =
			prev.length === list.length &&
			prev.every(
				(item, i) =>
					item.id === list[i]!.id &&
					item.text === list[i]!.text &&
					item.state === list[i]!.state &&
					item.unkept === list[i]!.unkept &&
					JSON.stringify(item.anchor) === JSON.stringify(list[i]!.anchor),
			);
		if (!sameAll) this.#all.set(list);
		const looks = (items: readonly Draft[]) => JSON.stringify(items.map(({ id, unkept }) => [id, Boolean(unkept)]));
		if (looks(list) !== looks(this.#shape.get())) this.#shape.set(list);
	}

	/** The newest draft for `target`. */
	find(target: DraftTarget): Draft | undefined {
		return this.#all.get().findLast((draft) => sameTarget(draft, target));
	}

	/** Goes on with `known`, or with what was written for the target before. */
	field(target: DraftTarget, known: Draft | undefined = this.find(target)): DraftField {
		const { prefilled = "" } = target;
		const initial = known ? (this.#all.get().find((d) => d.id === known.id) ?? known) : undefined;
		let data: DraftData | undefined = initial ? toData(initial) : undefined;
		let localText = initial?.text ?? prefilled;
		let openField = new OpenField<DraftData>(this.#holderRef, {
			kind: "draft",
			idPrefix: "drf",
			...(initial?.id !== undefined && { id: initial.id }),
		});

		const resetOpenField = (id: string | undefined) => {
			openField.dispose();
			openField = new OpenField<DraftData>(this.#holderRef, {
				kind: "draft",
				idPrefix: "drf",
				...(id !== undefined && { id }),
			});
		};

		const currentDraft = (): Draft | undefined => {
			const id = openField.id;
			return id ? this.#all.get().find((d) => d.id === id) : undefined;
		};

		const field: DraftField = {
			get text() {
				return localText;
			},
			draft: currentDraft,
			unkept: () => openField.unkept.get() || currentDraft()?.unkept === true,
			toPost: (text) => {
				const live = currentDraft();
				const base = live ? toData(live) : (data ?? beginData(target));
				return {
					...base,
					id: openField.id ?? newId("drf"),
					text,
					at: live?.at ?? Date.now(),
					state: live?.state ?? "open",
				};
			},
			adopt: () => {
				const id = openField.id;
				const found = this.find(target) ?? (id ? this.#all.get().find((d) => d.id === id) : undefined);
				if (found) {
					if (found.id !== id) resetOpenField(found.id);
					data = toData(found);
					localText = found.text;
				} else {
					if (id !== undefined) resetOpenField(undefined);
					data = undefined;
					localText = prefilled;
				}
				return localText;
			},
			write: (text) => {
				localText = text;
				const holder = this.holder;
				const id = openField.id;
				const cur = id ? holder.get(id) : undefined;
				if (!text.trim() || text === prefilled) {
					if (cur?.state === "open") openField.discard();
					else if (cur?.state === "returned") void holder.claimReturned(cur.id, "removed").catch(() => {});
					data = undefined;
					resetOpenField(undefined);
					return;
				}
				if (cur?.state === "returned") {
					// Reopen synchronously in memory (with CAS) so subsequent edits transition `open -> open` with `prior`.
					void openField.reopen(cur).catch(() => {});
				}
				const live = currentDraft();
				const nextData: DraftData = live ? toData(live) : (data ?? beginData(target));
				data = nextData;
				openField.type(text, nextData);
			},
			commit: (text, save) => {
				const live = currentDraft();
				const nextData = live ? toData(live) : (data ?? beginData(target));
				let committed: Draft | undefined;
				const id = openField.commit((ids) => {
					const payload: Draft = {
						...nextData,
						id: ids.id,
						text,
						at: live?.at ?? Date.now(),
						state: "open",
					};
					const ok = save(payload, ids);
					if (ok !== false) committed = payload;
					return ok;
				});
				if (id === undefined) return undefined;
				data = undefined;
				localText = prefilled;
				return committed;
			},
			dispose: () => {
				openField.dispose();
			},
		};
		return field;
	}

	/** Tracks an updated anchor (for file remarks whose Yjs character identities change on reopen). */
	move(id: string, anchor: DocAnchor): void {
		const holder = this.holder;
		const entry = holder.get(id);
		if (!entry || entry.kind !== "draft" || !isDraftData(entry.data)) return;
		const currentAnchor = (entry.state === "returned" ? this.#movedAnchors.get(id) : undefined) ?? entry.data.anchor;
		if (JSON.stringify(currentAnchor) === JSON.stringify(anchor)) return;
		if (entry.state === "open" && holder.ended.get() === undefined) {
			void holder
				.put({
					id,
					kind: "draft",
					state: "open",
					words: entry.words,
					data: { ...entry.data, anchor },
					...(entry.prior && { prior: entry.prior, at: entry.prior.at }),
				})
				.catch(() => {});
			return;
		}
		if (entry.state === "returned") {
			this.#movedAnchors.set(id, anchor);
			this.#publish();
		}
	}

	/** Removes a draft according to its current outbox state (Rule 3). */
	remove(id: string): void {
		const holder = this.holder;
		const entry = holder.get(id);
		if (!entry) return;
		this.#movedAnchors.delete(id);
		if (entry.state === "returned") {
			void holder.claimReturned(id, "removed").catch(() => {});
		} else if (entry.state === "open") {
			void holder.letGo([id], { because: "cancelled" }).catch(() => {});
		} else if (entry.state === "pending") {
			void holder.letGo([id], { because: "discarded" }).catch(() => {});
		}
	}

	dispose(): void {
		this.#stopRef?.();
		this.#stopHolder?.();
	}
}

function toData({ kind, anchor, threadId, messageId, proposalId, agent }: Draft): DraftData {
	return {
		kind,
		anchor,
		threadId,
		messageId,
		...(proposalId !== undefined && { proposalId }),
		...(agent !== undefined && { agent }),
	};
}

export const createDraftBook = (holder: HolderRef): DraftBook => new DraftBook(holder);

/** In-memory `DraftBook` for isolated component tests and fallback contexts without a session holder. */
export function createMemoryDraftBook(): DraftBook {
	const outbox = new Outbox(createMemoryDevice(), { openThrottleMs: 0, beforeUnload: false });
	return new DraftBook(outbox.open("memory:drafts"));
}

const bySession = new WeakMap<DocumentSession, DraftBook>();

/** The comment drafts of an open `DocumentSession`, backed by `session.holder`. */
export function draftsOfSession(session: DocumentSession): DraftBook {
	let book = bySession.get(session);
	if (!book) {
		book = session.holder ? new DraftBook(session.holder) : createMemoryDraftBook();
		bySession.set(session, book);
	}
	return book;
}

/** Ends the id of the note of a draft while another file is shown: its height in its own file means nothing there. */
export const AWAY = "@away";

/** The drafts by the id of the note in the margin that shows them: "thread:…" for a reply, "draft:…" for a card of its own. */
export function noteDrafts(drafts: DraftBook) {
	const of = (note: string) =>
		drafts.all
			.get()
			.findLast(
				({ id, kind, threadId }) =>
					note === `draft:${id}` || note === `draft:${id}${AWAY}` || (kind !== "new" && kind !== "ask" && note === `thread:${threadId}`),
			);
	return { has: (note: string): boolean => of(note) !== undefined };
}
