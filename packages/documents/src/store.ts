import type { Store } from "./types.ts";

export interface WritableStore<T> extends Store<T> {
	set(value: T): void;
}

export function createStore<T>(initial: T): WritableStore<T> {
	let value = initial;
	const listeners = new Set<() => void>();
	return {
		get: () => value,
		set(next) {
			if (Object.is(next, value)) return;
			value = next;
			for (const listener of [...listeners]) listener();
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => void listeners.delete(listener);
		},
	};
}
