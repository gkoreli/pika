/** Shared IndexedDB opener with timeout, close/versionchange reset, and one-shot InvalidStateError retry. */

export interface OpenDatabaseOptions {
	name: string;
	version: number;
	timeoutMs?: number;
	upgrade(db: IDBDatabase): void;
	onOpen?(db: IDBDatabase): void;
}

export interface DatabaseHandle {
	open(): Promise<IDBDatabase>;
	reset(): void;
	withRetry<T>(run: (db: IDBDatabase) => Promise<T>): Promise<T>;
	close(): void;
}

export function isInvalidStateError(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "InvalidStateError";
}

export function openDatabase(options: OpenDatabaseOptions): DatabaseHandle {
	const timeoutMs = options.timeoutMs ?? 5_000;
	let opened: Promise<IDBDatabase> | undefined;
	let current: IDBDatabase | undefined;

	const reset = () => {
		opened = undefined;
		current = undefined;
	};

	const open = (): Promise<IDBDatabase> => {
		if (opened) return opened;
		if (typeof indexedDB === "undefined") {
			return Promise.reject(new Error("IndexedDB is not available"));
		}
		opened = new Promise<IDBDatabase>((resolve, reject) => {
			let settled = false;
			const finish = (run: () => void) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				run();
			};
			const fail = (error: unknown) => {
				finish(() => {
					reset();
					reject(error);
				});
			};
			const timer = setTimeout(() => fail(new Error("IndexedDB did not answer")), timeoutMs);
			const req = indexedDB.open(options.name, options.version);
			req.onupgradeneeded = () => {
				options.upgrade(req.result);
			};
			req.onerror = () => fail(req.error ?? new Error("IndexedDB failed"));
			req.onblocked = () => fail(new Error("Another window holds IndexedDB"));
			req.onsuccess = () => {
				const db = req.result;
				if (settled) {
					db.close?.();
					return;
				}
				const lost = () => {
					if (current === db) reset();
				};
				db.onversionchange = () => {
					db.close?.();
					lost();
				};
				db.onclose = lost;
				current = db;
				options.onOpen?.(db);
				finish(() => resolve(db));
			};
		});
		return opened;
	};

	const withRetry = async <T>(run: (db: IDBDatabase) => Promise<T>): Promise<T> => {
		try {
			return await run(await open());
		} catch (error) {
			if (!isInvalidStateError(error)) throw error;
			reset();
			return run(await open());
		}
	};

	const close = () => {
		const db = current;
		reset();
		db?.close?.();
	};

	return { open, reset, withRetry, close };
}
