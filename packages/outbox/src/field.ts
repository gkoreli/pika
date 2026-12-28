/** One open editable field backed by an `open` entry on a `Holder` (table cell, title, comment/message draft, chart value). */
import type { Holder } from "./holder.ts";
import { createStore, type Entry, type EntryPrior, type HolderPut, newEntryId, type Store } from "./types.ts";

export interface OpenFieldTarget {
	kind: string;
	key?: string;
	id?: string;
	idPrefix?: string;
}

function isStore<T>(value: T | Store<T>): value is Store<T> {
	return typeof value === "object" && value !== null && "get" in value && "subscribe" in value;
}

export class OpenField<D = unknown> {
	readonly unkept = createStore(false);
	readonly #holderStore: Store<Holder> | undefined;
	readonly #kind: string;
	readonly #idPrefix: string;
	#holder: Holder;
	#key: string | undefined;
	#id: string | undefined;
	#stopHolderEnd: (() => void) | undefined;
	#stopStore: (() => void) | undefined;
	readonly #deferredSaves: ((holder: Holder) => void)[] = [];

	constructor(holder: Holder | Store<Holder>, target: OpenFieldTarget) {
		this.#kind = target.kind;
		this.#key = target.key;
		this.#idPrefix = target.idPrefix ?? "ent";
		this.#id = target.id;
		if (isStore(holder)) {
			this.#holderStore = holder;
			this.#holder = holder.get();
			this.#stopStore = holder.subscribe(() => this.#bind(holder.get()));
		} else {
			this.#holder = holder;
		}
		this.#watchHolder(this.#holder);
	}

	get holder(): Holder {
		return this.#holder;
	}
	get id(): string | undefined {
		return this.#id;
	}
	get isOpen(): boolean {
		return this.#id !== undefined && this.#current()?.state === "open";
	}
	get isReopened(): boolean {
		return this.#current()?.prior !== undefined;
	}

	#bind(next: Holder): void {
		if (next === this.#holder) return;
		const prevState = this.#id !== undefined ? this.#holder.get(this.#id)?.state : undefined;
		this.#holder = next;
		const nextState = this.#id !== undefined ? next.get(this.#id)?.state : undefined;
		if (this.#id !== undefined && nextState !== "open" && nextState !== "returned") {
			this.#id = undefined;
			if (prevState === "open") this.unkept.set(true);
		} else {
			this.unkept.set(false);
		}
		this.#watchHolder(next);
		if (next.ended.get() === undefined && this.#deferredSaves.length > 0) {
			for (const run of this.#deferredSaves.splice(0)) run(next);
		}
	}

	#watchHolder(holder: Holder): void {
		this.#stopHolderEnd?.();
		this.#stopHolderEnd = holder.ended.subscribe(() => {
			if (holder !== this.#holder) return;
			if (holder.ended.get() !== undefined && this.#id !== undefined) {
				if (this.#holderStore && this.#holderStore.get() !== holder) {
					this.#bind(this.#holderStore.get());
					return;
				}
				// Rule 2: when the holder ends, forget the old entry id; the field keeps its words on screen,
				// and the next letter or save writes a new entry in the new holder.
				const state = holder.get(this.#id)?.state;
				this.#id = undefined;
				if (state === "open") this.unkept.set(true);
			}
		});
	}

	#current(): Entry<D> | undefined {
		return this.#id ? (this.#holder.get(this.#id) as Entry<D> | undefined) : undefined;
	}

	#put(id: string, state: Entry["state"], words: string, data: D | undefined, extra: Partial<HolderPut> = {}): void {
		if (this.#holder.ended.get() !== undefined) {
			this.unkept.set(true);
			return;
		}
		this.unkept.set(false);
		void this.#holder
			.put({
				id,
				kind: this.#kind,
				...(this.#key !== undefined && { key: this.#key }),
				state,
				words,
				data,
				...extra,
			})
			.catch(() => {});
	}

	reopen(entry: Pick<Entry, "id" | "words" | "data" | "reason" | "at"> & { key?: string }): Promise<boolean> {
		if (this.#holderStore && this.#holderStore.get() !== this.#holder) this.#bind(this.#holderStore.get());
		if (entry.key !== undefined) this.#key = entry.key;
		this.#id = entry.id;
		const prior: EntryPrior<D> = {
			words: entry.words,
			data: entry.data as D,
			...(entry.reason !== undefined && { reason: entry.reason }),
			at: entry.at,
		};
		this.unkept.set(false);
		return this.#holder
			.claimReturned(entry.id, {
				state: "open",
				kind: this.#kind,
				...(this.#key !== undefined && { key: this.#key }),
				words: entry.words,
				data: entry.data,
				...(entry.reason !== undefined && { reason: entry.reason }),
				prior,
				at: entry.at,
			})
			.then((ok) => {
				if (!ok && this.#id === entry.id) {
					this.#id = undefined;
				}
				return ok;
			});
	}

	/**
	 * Finds an existing `open` or `returned` entry of this field's kind and key on the holder
	 * (for example after a reload, when claiming a dead holder turned an `open` draft into `returned`).
	 * Attaches directly to an `open` entry, or claims a `returned` entry back to `open` with `prior`.
	 */
	async resume(key?: string): Promise<Entry<D> | undefined> {
		if (this.#holderStore && this.#holderStore.get() !== this.#holder) this.#bind(this.#holderStore.get());
		if (key !== undefined) this.#key = key;
		const targetKey = this.#key;
		const findMatch = (): Entry<D> | undefined => {
			let bestOpen: Entry<D> | undefined;
			let bestReturned: Entry<D> | undefined;
			for (const entry of this.#holder.entries.get()) {
				if (entry.kind !== this.#kind) continue;
				if (entry.key !== targetKey) continue;
				if (entry.state === "open") {
					if (!bestOpen || entry.at >= bestOpen.at) bestOpen = entry as Entry<D>;
				} else if (entry.state === "returned") {
					if (!bestReturned || entry.at >= bestReturned.at) bestReturned = entry as Entry<D>;
				}
			}
			return bestOpen ?? bestReturned;
		};
		let match = findMatch();
		if (!match) {
			await this.#holder.ready;
			if (this.#holderStore && this.#holderStore.get() !== this.#holder) this.#bind(this.#holderStore.get());
			match = findMatch();
		}
		if (!match) return undefined;
		if (match.state === "open") {
			this.#id = match.id;
			this.unkept.set(false);
			return match;
		}
		const ok = await this.reopen(match);
		return ok ? (this.#current() ?? match) : undefined;
	}

	type(words: string, data: D, options?: { key?: string; reason?: string | undefined }): string {
		if (this.#holderStore && this.#holderStore.get() !== this.#holder) this.#bind(this.#holderStore.get());
		const cur = this.#current();
		if (cur && cur.state !== "open") this.#id = undefined;
		this.#id ??= newEntryId(this.#idPrefix);
		this.#key = options?.key ?? this.#key;
		const reason = options && "reason" in options ? options.reason : cur?.reason;
		const prior = cur?.prior;
		this.#put(this.#id, "open", words, data, {
			...(reason !== undefined && { reason }),
			...(prior && { prior, at: prior.at }),
		});
		return this.#id;
	}

	flush(): Promise<void> {
		return this.#holder.flush();
	}

	/**
	 * The single way to save an open field (Rule 1):
	 * - A fresh open field reuses its own `id` (`replaces: undefined`).
	 * - A reopened `"Correct it"` field gets a new `id` and passes `replaces: oldId` so the old entry is removed in the same write.
	 * - After a holder ended, the field forgot its old id and saves a new entry with a new `id` in the new holder (Rule 2).
	 * Pass `{ data?, words?, kind? }` for the default single `holder.write`, or a function `({ id, replaces }) => boolean | void`
	 * that performs the write itself (returning `false` keeps the field open).
	 */
	commit(
		save:
			| { readonly kind?: string; readonly words?: string; readonly data?: D }
			| ((ids: { readonly id: string; readonly replaces?: string }) => boolean | void),
	): string | undefined {
		if (this.#holderStore && this.#holderStore.get() !== this.#holder) this.#bind(this.#holderStore.get());
		const oldId = this.#id;
		const cur = this.#current();
		const isOpenInHolder = oldId !== undefined && cur?.state === "open";
		const isReturnedInHolder = oldId !== undefined && cur?.state === "returned";
		const isReopened = isOpenInHolder && cur.prior !== undefined;
		const id = !isOpenInHolder || isReopened ? newEntryId(this.#idPrefix) : oldId;
		const replaces = isReopened || isReturnedInHolder ? oldId : undefined;
		if (typeof save === "function") {
			this.#id = undefined;
			let ok: boolean | void;
			try {
				ok = save({ id, ...(replaces !== undefined && { replaces }) });
			} catch (error) {
				const st = oldId ? this.#holder.get(oldId)?.state : undefined;
				if (oldId && (st === "open" || st === "returned")) {
					this.#id = oldId;
				}
				throw error;
			}
			if (ok === false) {
				const st = oldId ? this.#holder.get(oldId)?.state : undefined;
				if (oldId && (st === "open" || st === "returned")) {
					this.#id = oldId;
				}
				return undefined;
			}
			this.unkept.set(false);
			return id;
		}
		if (!oldId && save.words === undefined && save.data === undefined) return undefined;
		const words = save.words ?? cur?.words ?? "";
		const data = save.data !== undefined ? save.data : cur?.data;
		const kind = save.kind ?? this.#kind;
		const key = this.#key;
		if (this.#holder.ended.get() === undefined) {
			this.#holder.checkPlace();
			if (this.#holderStore && this.#holderStore.get() !== this.#holder) this.#bind(this.#holderStore.get());
		}
		if (this.#holder.ended.get() !== undefined) {
			if (!this.#holderStore) {
				this.unkept.set(true);
				return undefined;
			}
			this.#id = undefined;
			this.unkept.set(false);
			const nextId = newEntryId(this.#idPrefix);
			this.#deferredSaves.push((holder) => {
				void holder
					.write({
						put: [
							{
								id: nextId,
								kind,
								...(key !== undefined && { key }),
								state: "pending",
								words,
								data,
							},
						],
					})
					.catch(() => {});
			});
			return nextId;
		}
		const liveState = oldId !== undefined ? this.#holder.get(oldId)?.state : undefined;
		const liveOpen = liveState === "open";
		const liveReturned = liveState === "returned";
		const finalId = !liveOpen || isReopened || oldId === undefined ? newEntryId(this.#idPrefix) : oldId;
		const finalReplaces = (liveOpen && isReopened) || liveReturned ? oldId : undefined;
		this.#id = undefined;
		this.unkept.set(false);
		void this.#holder
			.write({
				put: [
					{
						id: finalId,
						kind,
						...(key !== undefined && { key }),
						state: "pending",
						words,
						data,
					},
				],
				...(finalReplaces !== undefined && { remove: [{ id: finalReplaces, into: finalId }] }),
			})
			.catch(() => {});
		return finalId;
	}

	giveBack(reason: string, data?: D, words?: string): string | undefined {
		if (this.#holderStore && this.#holderStore.get() !== this.#holder) this.#bind(this.#holderStore.get());
		const cur = this.#current();
		if (this.#id !== undefined && cur && cur.state !== "open") {
			this.#id = undefined;
			this.unkept.set(false);
			return undefined;
		}
		const finalWords = words ?? cur?.words ?? "";
		const finalData = data !== undefined ? data : cur?.data;
		const id = this.#id ?? (finalWords.trim() ? newEntryId(this.#idPrefix) : undefined);
		const at = cur?.prior?.at;
		this.#id = undefined;
		this.unkept.set(false);
		if (id) this.#put(id, "returned", finalWords, finalData, { reason, ...(at !== undefined && { at }) });
		return id;
	}

	cancel(): void {
		const cur = this.#current();
		const prior = cur?.prior;
		const id = this.#id;
		this.#id = undefined;
		this.unkept.set(false);
		if (!id || !cur || cur.state !== "open") return;
		if (this.#holder.ended.get() !== undefined) return;
		if (prior) {
			const { words, data, reason, at } = prior;
			this.#put(id, "returned", words, data, { ...(reason !== undefined && { reason }), at });
		} else {
			void this.#holder.letGo([id], { because: "cancelled" }).catch(() => {});
		}
	}

	discard(): void {
		const cur = this.#current();
		const id = this.#id;
		this.#id = undefined;
		this.unkept.set(false);
		if (id && cur?.state === "open" && this.#holder.ended.get() === undefined) {
			void this.#holder.letGo([id], { because: "cancelled" }).catch(() => {});
		}
	}

	dispose(): void {
		this.#deferredSaves.length = 0;
		this.#stopHolderEnd?.();
		this.#stopStore?.();
	}
}
