/**
 * One fake browser for all outbox, documents, table, and web tests:
 * - Isolated pages with their own globals, timers, visibility, storage events, and BroadcastChannel
 * - Virtual clock with zero real waiting (`advance`, `settle`, `until`)
 * - Atomic IndexedDB transactions with step-by-step pauses, silent commits, quotas, closed handles, and hung/silent opens
 * - localStorage with quota and cross-page storage events
 * - Web Locks with optional release delay after page death and toggleable availability (plain HTTP)
 */

type Key = string | number | Key[];
type Range = { lower: Key; upper: Key };
export interface FakeIdbRow {
	key: Key;
	value: unknown;
}

export interface DbCommitEvent {
	readonly page: FakePage;
	readonly dbName: string;
	readonly storeName: string;
	readonly prev: readonly FakeIdbRow[];
	readonly next: readonly FakeIdbRow[];
}

interface AsyncStore<T> {
	getStore(): T | undefined;
	run<R>(store: T, fn: () => R): R;
}

const SYSTEM = Symbol("system");
type Context = FakePage | typeof SYSTEM;

function createAsyncStore<T>(): AsyncStore<T> | undefined {
	const proc = (globalThis as { process?: { getBuiltinModule?(id: string): unknown } }).process;
	const mod = proc?.getBuiltinModule?.("node:async_hooks") as { AsyncLocalStorage?: new <U>() => AsyncStore<U> } | undefined;
	return mod?.AsyncLocalStorage ? new mod.AsyncLocalStorage<T>() : undefined;
}

const contextStore = createAsyncStore<Context>();

const rank = (k: Key) => (Array.isArray(k) ? 2 : typeof k === "string" ? 1 : 0);
function cmp(a: Key, b: Key): number {
	if (rank(a) !== rank(b)) return rank(a) - rank(b);
	if (!Array.isArray(a) || !Array.isArray(b)) return a < b ? -1 : a > b ? 1 : 0;
	for (let i = 0; i < Math.min(a.length, b.length); i++) {
		const d = cmp(a[i]!, b[i]!);
		if (d !== 0) return d;
	}
	return a.length - b.length;
}
const isRange = (at: Key | Range): at is Range => typeof at === "object" && at !== null && "lower" in at;
const inRange = (k: Key, at?: Key | Range) => at === undefined || (isRange(at) ? cmp(k, at.lower) >= 0 && cmp(k, at.upper) <= 0 : cmp(k, at) === 0);

function estimateSize(value: unknown): number {
	if (value instanceof Uint8Array) return value.byteLength;
	if (typeof value === "string") return value.length;
	if (value === null || value === undefined || typeof value === "boolean" || typeof value === "number") return 8;
	if (Array.isArray(value)) {
		let sum = 2;
		for (const item of value) sum += estimateSize(item);
		return sum;
	}
	if (typeof value === "object") {
		let sum = 2;
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) sum += k.length + estimateSize(v);
		return sum;
	}
	return 8;
}

interface FakeReq {
	result?: unknown;
	error?: Error | null;
	onsuccess?: () => void;
	onerror?: () => void;
	onupgradeneeded?: () => void;
	onblocked?: () => void;
}

interface OpenHandle {
	page: FakePage;
	closed: boolean;
	onclose: (() => void) | null;
	onversionchange: (() => void) | null;
}

class FakeTx extends EventTarget {
	oncomplete?: () => void;
	onabort?: () => void;
	onerror?: () => void;
	error: Error | null = null;
	aborted = false;
	readonly work: (() => void)[] = [];
	readonly stores = new Map<string, FakeIdbRow[]>();
	readonly page: FakePage;
	readonly dbName: string;
	readonly db: Map<string, FakeIdbRow[]>;
	readonly silentCommit: boolean;
	readonly hung: boolean;
	readonly readOnly: boolean;

	constructor(page: FakePage, dbName: string, db: Map<string, FakeIdbRow[]>, opts: { silentCommit: boolean; hung: boolean; readOnly: boolean }) {
		super();
		this.page = page;
		this.dbName = dbName;
		this.db = db;
		this.silentCommit = opts.silentCommit;
		this.hung = opts.hung;
		this.readOnly = opts.readOnly;
	}

	#rows(name: string): FakeIdbRow[] {
		if (!this.stores.has(name)) {
			this.stores.set(name, [...(this.db.get(name) ?? [])]);
		}
		return this.stores.get(name)!;
	}

	#ask(run: () => unknown): FakeReq {
		const req: FakeReq = {};
		this.work.push(() => {
			req.result = run();
			if (!this.error) req.onsuccess?.();
		});
		return req;
	}

	commit(): void {}
	abort(): void {
		this.aborted = true;
		this.error ??= new DOMException("Transaction aborted", "AbortError");
		this.work.length = 0;
	}

	objectStore(name: string) {
		const del = (at: Key | Range) => {
			this.stores.set(
				name,
				this.#rows(name).filter(({ key }) => !inRange(key, at)),
			);
		};
		const put = (raw: unknown, explicitKey?: Key) => {
			const value = structuredClone(raw) as { address?: string; owner?: string; id?: string; documentId?: string; at?: number; key?: string };
			const key: Key =
				explicitKey !== undefined
					? explicitKey
					: value && typeof value === "object" && value.address !== undefined && value.id !== undefined
						? [value.address, value.id]
						: value && typeof value === "object" && value.owner !== undefined && value.id !== undefined
							? [value.owner, value.id]
							: [value.documentId!, value.at!, value.key!];
			del(key);
			const rows = this.#rows(name);
			rows.push({ key, value });
			rows.sort((a, b) => cmp(a.key, b.key));
		};
		const find = (at?: Key | Range) => this.#rows(name).filter(({ key }) => inRange(key, at));
		return {
			get: (at: Key) => this.#ask(() => structuredClone(find(at)[0]?.value)),
			getKey: (at: Key) => this.#ask(() => find(at)[0]?.key),
			getAll: (at?: Key | Range) => this.#ask(() => find(at).map((r) => structuredClone(r.value))),
			delete: (at: Key | Range) => this.#ask(() => del(at)),
			put: (value: unknown, explicitKey?: Key) =>
				this.#ask(() => {
					const browser = this.page.browser;
					if (browser.isFull) {
						this.error = new DOMException("Full", "QuotaExceededError");
						return;
					}
					const valueSize = estimateSize(value);
					if (valueSize > browser.largest) {
						this.error = new DOMException("The disk is full", "QuotaExceededError");
						return;
					}
					put(value, explicitKey);
					if (browser.idbQuota !== Number.POSITIVE_INFINITY) {
						const used = browser.estimateDbUsage(this.dbName, this.stores);
						if (used > browser.idbQuota) {
							this.error = new DOMException("QuotaExceededError", "QuotaExceededError");
						}
					}
				}),
			openCursor: (at?: Key | Range) => {
				const req: FakeReq = {};
				let snapshot: FakeIdbRow[] | undefined;
				let idx = 0;
				const step = () => {
					snapshot ??= find(at);
					if (idx >= snapshot.length) {
						req.result = null;
						req.onsuccess?.();
						return;
					}
					const row = snapshot[idx++]!;
					req.result = {
						key: row.key,
						value: structuredClone(row.value),
						delete: () => {
							del(row.key);
							return this.#ask(() => undefined);
						},
						update: (value: unknown) => this.#ask(() => put(value, row.key)),
						continue: () => {
							this.work.push(step);
						},
					};
					req.onsuccess?.();
				};
				this.work.push(step);
				return req;
			},
		};
	}
}

interface LockHolder {
	name: string;
	page: FakePage;
	release: () => void;
	evict: () => void;
}

interface TimerRecord {
	id: number;
	page: FakePage | undefined;
	fn: () => void;
	dueAt: number;
	interval: number | undefined;
	cancelled: boolean;
}

interface PendingLockRelease {
	at: number;
	run: () => void;
}

interface ChannelPeer {
	page: FakePage;
	post(data: unknown): void;
}

let activeBrowser: FakeBrowser | undefined;

const REAL_DATE_NOW = Date.now.bind(Date);
const REAL_SET_TIMEOUT = globalThis.setTimeout.bind(globalThis);
const REAL_CLEAR_TIMEOUT = globalThis.clearTimeout.bind(globalThis);
const REAL_SET_INTERVAL = globalThis.setInterval.bind(globalThis);
const REAL_CLEAR_INTERVAL = globalThis.clearInterval.bind(globalThis);

const STUBBED_KEYS = [
	"document",
	"addEventListener",
	"removeEventListener",
	"localStorage",
	"IDBKeyRange",
	"navigator",
	"BroadcastChannel",
	"indexedDB",
	"setTimeout",
	"clearTimeout",
	"setInterval",
	"clearInterval",
] as const;

export interface FakeBrowserOptions {
	startTime?: number;
	hasLocks?: boolean;
	lockReleaseDelayMs?: number;
}

export class FakeBrowser {
	/** Pause IDB transaction queue (stop between any two transactions). */
	isSlow = false;
	/** Fail every IDB put with QuotaExceededError. */
	isFull = false;
	/** indexedDB.open() never answers. */
	isSilent = false;
	/** Fail the next IDB transaction() call synchronously with InvalidStateError. */
	failNextTxInvalidState = false;
	/** Commit the next IDB transaction to DB without firing tx.oncomplete on the page. */
	dropNextComplete = false;
	/** Commit ALL IDB transactions without firing tx.oncomplete. */
	silentCommits = false;
	/** Make the next IDB transaction hang forever (never completes or aborts). */
	hangNextTx = false;
	/** Web Locks availability (false simulates plain HTTP). */
	hasLocks: boolean;
	/** Delay before a closed/crashed/frozen page's Web Locks become free (virtual ms). */
	lockReleaseDelayMs: number;
	/** Maximum total estimated bytes across all IDB stores. */
	idbQuota = Number.POSITIVE_INFINITY;
	/** Maximum estimated bytes of a single IDB value. */
	largest = Number.POSITIVE_INFINITY;
	/** Maximum characters stored in localStorage. */
	room = 5_000_000;
	/** Number of indexedDB.open() calls. */
	openCount = 0;
	/** Number of localStorage.setItem() calls. */
	localWrites = 0;
	/** Optional observer invoked whenever an IDB transaction commits atomically. */
	onDbCommit?: (event: DbCommitEvent) => void;
	/** Optional observer invoked whenever a page deletes a key from localStorage. */
	onLocalRemove?: (page: FakePage, key: string) => void;
	/** Optional error collector for uncaught errors thrown inside timers/callbacks. */
	onError?: (error: unknown, page: FakePage | undefined) => void;

	readonly local = new Map<string, string>();
	readonly dbs = new Map<string, Map<string, FakeIdbRow[]>>();
	readonly #pages = new Set<FakePage>();
	readonly #openHandles = new Set<OpenHandle>();
	readonly #txQueue: FakeTx[] = [];
	readonly #channels = new Map<string, Set<ChannelPeer>>();
	readonly #locks = new Map<string, { holder?: LockHolder; queue: { page: FakePage; run: () => void }[] }>();
	readonly #timers = new Map<number, TimerRecord>();
	readonly #pendingLockReleases: PendingLockRelease[] = [];
	readonly #savedDescriptors = new Map<string, PropertyDescriptor | undefined>();
	#fallbackPage: FakePage | undefined;
	#now: number;
	#nextTimerId = 1;
	#pumpingTxs = false;
	#activeTx: Promise<void> | undefined;
	#installed = false;

	constructor(options: FakeBrowserOptions = {}) {
		this.#now = options.startTime ?? 1_700_000_000_000;
		this.hasLocks = options.hasLocks ?? true;
		this.lockReleaseDelayMs = options.lockReleaseDelayMs ?? 0;
		this.install();
	}

	/** Backwards-compatible alias for `localWrites`. */
	get writes(): number {
		return this.localWrites;
	}

	get now(): number {
		return this.#now;
	}

	get pendingTransactions(): number {
		return this.#txQueue.length;
	}

	/** Default Storage view bound to the current page (or fallback page). */
	get storage(): Storage {
		return this.currentPage()?.storage ?? this.#storageFor(undefined);
	}

	install(): void {
		if (this.#installed) return;
		if (activeBrowser && activeBrowser !== this) activeBrowser.dispose();
		activeBrowser = this;
		this.#installed = true;

		const g = globalThis as Record<string, unknown>;
		for (const key of STUBBED_KEYS) {
			this.#savedDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		}

		const browser = this;
		const define = (key: string, descriptor: PropertyDescriptor) => {
			Object.defineProperty(globalThis, key, { configurable: true, enumerable: true, ...descriptor });
		};

		define("document", { get: () => browser.currentPage()?.document });
		define("addEventListener", {
			value: (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
				browser.currentPage()?.addWindowListener(type, listener, options);
			},
			writable: true,
		});
		define("removeEventListener", {
			value: (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
				browser.currentPage()?.removeWindowListener(type, listener, options);
			},
			writable: true,
		});
		define("localStorage", { get: () => browser.storage });
		define("IDBKeyRange", { value: { bound: (lower: Key, upper: Key): Range => ({ lower, upper }) }, writable: true });
		define("navigator", { get: () => browser.currentPage()?.navigator ?? {} });
		define("indexedDB", { get: () => browser.currentPage()?.indexedDB });
		define("BroadcastChannel", {
			value: class FakeBroadcastChannel {
				onmessage: ((ev: { data: unknown }) => void) | null = null;
				readonly #wire: { send(data: unknown): void; close(): void };
				constructor(name: string) {
					const page = browser.currentPage();
					if (!page) {
						this.#wire = { send: () => {}, close: () => {} };
						return;
					}
					this.#wire = browser.registerChannel(name, page, (data) => {
						this.onmessage?.({ data });
					});
				}
				postMessage(data: unknown): void {
					this.#wire.send(data);
				}
				close(): void {
					this.#wire.close();
				}
			},
			writable: true,
		});
		define("setTimeout", {
			value: (fn: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) =>
				browser.#scheduleTimer(browser.#timerOwner(), () => fn(...args), Number(ms) || 0, undefined),
			writable: true,
		});
		define("clearTimeout", {
			value: (id: unknown) => browser.#cancelTimer(Number(id)),
			writable: true,
		});
		define("setInterval", {
			value: (fn: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) =>
				browser.#scheduleTimer(browser.#timerOwner(), () => fn(...args), Math.max(1, Number(ms) || 1), Math.max(1, Number(ms) || 1)),
			writable: true,
		});
		define("clearInterval", {
			value: (id: unknown) => browser.#cancelTimer(Number(id)),
			writable: true,
		});
		g.Date && ((Date as { now: () => number }).now = () => browser.#now);
	}

	dispose(): void {
		if (!this.#installed) return;
		this.#installed = false;
		if (activeBrowser === this) activeBrowser = undefined;
		for (const page of [...this.#pages]) {
			page.isAlive = false;
		}
		this.#timers.clear();
		this.#txQueue.length = 0;
		this.#pendingLockReleases.length = 0;
		this.#locks.clear();
		this.#channels.clear();
		this.#openHandles.clear();
		Date.now = REAL_DATE_NOW;
		for (const key of STUBBED_KEYS) {
			const desc = this.#savedDescriptors.get(key);
			if (desc) {
				Object.defineProperty(globalThis, key, desc);
			} else {
				delete (globalThis as Record<string, unknown>)[key];
			}
		}
		this.#savedDescriptors.clear();
		// Ensure timers are truly restored even if overridden.
		if (globalThis.setTimeout !== REAL_SET_TIMEOUT) {
			Object.defineProperty(globalThis, "setTimeout", { value: REAL_SET_TIMEOUT, writable: true, configurable: true });
			Object.defineProperty(globalThis, "clearTimeout", { value: REAL_CLEAR_TIMEOUT, writable: true, configurable: true });
			Object.defineProperty(globalThis, "setInterval", { value: REAL_SET_INTERVAL, writable: true, configurable: true });
			Object.defineProperty(globalThis, "clearInterval", { value: REAL_CLEAR_INTERVAL, writable: true, configurable: true });
		}
	}

	currentPage(): FakePage | undefined {
		const ctx = contextStore?.getStore();
		if (ctx === SYSTEM) return undefined;
		return ctx ?? this.#fallbackPage;
	}

	#timerOwner(): FakePage | undefined {
		const ctx = contextStore?.getStore();
		if (ctx === SYSTEM) return undefined;
		return ctx ?? this.#fallbackPage;
	}

	/** Runs `fn` outside any page context (so timers belong to the system/network, not a page). */
	runAsSystem<R>(fn: () => R): R {
		if (!contextStore) {
			const prev = this.#fallbackPage;
			this.#fallbackPage = undefined;
			try {
				return fn();
			} finally {
				this.#fallbackPage = prev;
			}
		}
		return contextStore.run(SYSTEM, fn);
	}

	/** Schedules a system-level virtual timer (not cancelled when any page dies). */
	scheduleSystem(fn: () => void, ms: number): number {
		return this.#scheduleTimer(undefined, fn, ms, undefined);
	}

	setFallbackPage(page: FakePage): void {
		this.#fallbackPage = page;
	}

	page(): FakePage {
		const page = new FakePage(this);
		this.#pages.add(page);
		return page;
	}

	livingPages(): FakePage[] {
		return [...this.#pages].filter((p) => p.isAlive);
	}

	db(name: string): Map<string, FakeIdbRow[]> {
		let d = this.dbs.get(name);
		if (!d) {
			d = new Map([
				["entries", []],
				["snapshots", []],
				["tombstones", []],
			]);
			this.dbs.set(name, d);
		}
		return d;
	}

	estimateDbUsage(dbName: string, overrides?: Map<string, FakeIdbRow[]>): number {
		let total = 0;
		for (const [name, stores] of this.dbs) {
			for (const [storeName, rows] of stores) {
				const active = name === dbName && overrides?.has(storeName) ? overrides.get(storeName)! : rows;
				for (const row of active) total += estimateSize(row.key) + estimateSize(row.value);
			}
		}
		return total;
	}

	/** Injects a raw row (e.g. unknown future version `v: 2`) directly into an IDB store. */
	injectRaw(dbName: string, storeName: string, value: ({ address: string; id: string } | { owner: string; id: string }) & Record<string, unknown>): void {
		const store = this.db(dbName);
		const addr = typeof value.address === "string" ? value.address : String(value.owner);
		const key: Key = [addr, value.id];
		const rows = (store.get(storeName) ?? []).filter((r) => cmp(r.key, key) !== 0);
		rows.push({ key, value: structuredClone(value) });
		rows.sort((a, b) => cmp(a.key, b.key));
		store.set(storeName, rows);
	}

	rawEntries(dbName: string): unknown[] {
		return (this.dbs.get(dbName)?.get("entries") ?? []).map((r) => structuredClone(r.value));
	}

	rawSnapshots(dbName: string): [string, unknown][] {
		return (this.dbs.get(dbName)?.get("snapshots") ?? []).map((r) => [String(r.key), structuredClone(r.value)]);
	}

	trackHandle(handle: OpenHandle): void {
		this.#openHandles.add(handle);
	}

	closeAllDbs(onlyPage?: FakePage): void {
		for (const handle of [...this.#openHandles]) {
			if (onlyPage && handle.page !== onlyPage) continue;
			if (handle.closed) continue;
			handle.closed = true;
			this.#openHandles.delete(handle);
			if (handle.page.isAlive && !handle.page.isFrozen) {
				handle.page.run(() => handle.onclose?.());
			}
		}
	}

	begin(page: FakePage, name: string, mode: IDBTransactionMode = "readonly"): FakeTx {
		const silentCommit = mode === "readwrite" && (this.silentCommits || this.dropNextComplete);
		if (mode === "readwrite" && this.dropNextComplete) this.dropNextComplete = false;
		const hung = this.hangNextTx;
		if (this.hangNextTx) this.hangNextTx = false;
		const tx = new FakeTx(page, name, this.db(name), { silentCommit, hung, readOnly: mode === "readonly" });
		this.#txQueue.push(tx);
		if (!this.isSlow) this.#scheduleTxPump();
		return tx;
	}

	get hasBlockedTx(): boolean {
		return this.isSlow || this.#txQueue.length > 0;
	}

	pauseTransactions(): void {
		this.isSlow = true;
	}

	resumeTransactions(): void {
		this.quicken();
	}

	quicken(): void {
		this.isSlow = false;
		this.#scheduleTxPump();
	}

	/** Runs at most one non-hung queued transaction even while `isSlow` is true. */
	async stepTransaction(): Promise<boolean> {
		if (this.#activeTx) await this.#activeTx;
		const idx = this.#txQueue.findIndex((tx) => !tx.hung);
		if (idx === -1) return false;
		const [tx] = this.#txQueue.splice(idx, 1);
		await this.#runSingleTx(tx!);
		return true;
	}

	#scheduleTxPump(): void {
		if (this.#pumpingTxs) return;
		this.#pumpingTxs = true;
		queueMicrotask(() => {
			void this.#pumpTxs();
		});
	}

	async #pumpTxs(): Promise<void> {
		try {
			while (!this.isSlow) {
				if (this.#activeTx) {
					await this.#activeTx;
					continue;
				}
				const idx = this.#txQueue.findIndex((tx) => !tx.hung);
				if (idx === -1) break;
				const [tx] = this.#txQueue.splice(idx, 1);
				await this.#runSingleTx(tx!);
			}
		} finally {
			this.#pumpingTxs = false;
		}
	}

	async #runSingleTx(tx: FakeTx): Promise<void> {
		while (this.#activeTx) await this.#activeTx;
		const run = this.#executeTx(tx);
		this.#activeTx = run;
		try {
			await run;
		} finally {
			if (this.#activeTx === run) this.#activeTx = undefined;
		}
	}

	async #executeTx(tx: FakeTx): Promise<void> {
		while (tx.page.isAlive && !tx.error && !tx.aborted && tx.work.length > 0) {
			const step = tx.work.shift()!;
			this.#safeRun(tx.page, step);
			await Promise.resolve();
			await Promise.resolve();
		}
		if (!tx.page.isAlive) return;
		if (tx.error || tx.aborted) {
			const fireAbort = () => {
				tx.onabort?.();
				tx.onerror?.();
			};
			if (tx.page.isFrozen) tx.page.deferOnWake(fireAbort);
			else this.#safeRun(tx.page, fireAbort);
			return;
		}
		if (!tx.readOnly) {
			for (const [storeName, rows] of tx.stores) {
				const prev = tx.db.get(storeName) ?? [];
				this.onDbCommit?.({ page: tx.page, dbName: tx.dbName, storeName, prev, next: rows });
				tx.db.set(storeName, rows);
			}
		}
		if (tx.silentCommit) return;
		const fireComplete = () => {
			tx.oncomplete?.();
			tx.dispatchEvent(new Event("complete"));
		};
		if (tx.page.isFrozen) tx.page.deferOnWake(fireComplete);
		else this.#safeRun(tx.page, fireComplete);
	}

	#safeRun(page: FakePage | undefined, fn: () => void): void {
		try {
			if (page) {
				if (!page.isAlive) return;
				page.run(fn);
			} else {
				this.runAsSystem(fn);
			}
		} catch (error) {
			if (this.onError) this.onError(error, page);
			else throw error;
		}
	}

	#scheduleTimer(page: FakePage | undefined, fn: () => void, delayMs: number, interval: number | undefined): number {
		if (page && !page.isAlive) return 0;
		const id = this.#nextTimerId++;
		this.#timers.set(id, { id, page, fn, dueAt: this.#now + Math.max(0, delayMs), interval, cancelled: false });
		return id;
	}

	#cancelTimer(id: number): void {
		const record = this.#timers.get(id);
		if (record) {
			record.cancelled = true;
			this.#timers.delete(id);
		}
	}

	cancelTimersOf(page: FakePage): void {
		for (const [id, timer] of [...this.#timers]) {
			if (timer.page === page) {
				timer.cancelled = true;
				this.#timers.delete(id);
			}
		}
	}

	async flushMicrotasks(rounds = 24): Promise<void> {
		for (let i = 0; i < rounds; i++) await Promise.resolve();
	}

	/** Drains all microtasks, runnable IDB transactions, and already-due (<= now) timers/lock releases with zero real waiting. */
	async settle(): Promise<void> {
		for (let round = 0; round < 120; round++) {
			await this.flushMicrotasks(24);
			let progressed = false;
			let txSteps = 0;

			while (!this.isSlow) {
				if (++txSteps > 500) {
					throw new Error("FakeBrowser.settle() exceeded 500 transactions — possible infinite loop");
				}
				if (this.#activeTx) {
					await this.#activeTx;
					await this.flushMicrotasks(16);
					progressed = true;
					continue;
				}
				const idx = this.#txQueue.findIndex((tx) => !tx.hung);
				if (idx === -1) break;
				const [tx] = this.#txQueue.splice(idx, 1);
				await this.#runSingleTx(tx!);
				await this.flushMicrotasks(16);
				progressed = true;
			}

			const dueReleaseIdx = this.#pendingLockReleases.findIndex((r) => r.at <= this.#now);
			if (dueReleaseIdx !== -1) {
				const [rel] = this.#pendingLockReleases.splice(dueReleaseIdx, 1);
				rel!.run();
				progressed = true;
				continue;
			}

			const dueTimer = this.#nextDueTimer(this.#now);
			if (dueTimer) {
				this.#fireTimer(dueTimer);
				progressed = true;
				continue;
			}

			if (!progressed) break;
		}
	}

	/** Advances the virtual clock by `ms`, executing every due timer, lock release, and IDB transaction in order. */
	async advance(ms: number): Promise<void> {
		const target = this.#now + Math.max(0, ms);
		await this.settle();
		let safety = 0;
		while (safety++ < 5_000) {
			const nextTimer = this.#nextDueTimer(target);
			const nextLock = this.#nextDueLockRelease(target);
			const nextAt = Math.min(nextTimer?.dueAt ?? Number.POSITIVE_INFINITY, nextLock?.at ?? Number.POSITIVE_INFINITY);
			if (!Number.isFinite(nextAt)) break;
			if (nextAt > this.#now) this.#now = nextAt;
			if (nextLock && nextLock.at <= (nextTimer?.dueAt ?? Number.POSITIVE_INFINITY)) {
				const idx = this.#pendingLockReleases.indexOf(nextLock);
				if (idx !== -1) this.#pendingLockReleases.splice(idx, 1);
				nextLock.run();
			} else if (nextTimer) {
				this.#fireTimer(nextTimer);
			}
			await this.settle();
		}
		if (target > this.#now) this.#now = target;
		await this.settle();
	}

	/** Advances the virtual clock in small steps until `check` passes (either returns truthy or does not throw). */
	async until(check: () => unknown, maxMs = 10_000, stepMs = 25): Promise<void> {
		await this.settle();
		const deadline = this.#now + maxMs;
		let lastError: unknown;
		while (true) {
			try {
				const result = check();
				if (result === undefined || Boolean(result)) return;
			} catch (error) {
				lastError = error;
			}
			if (this.#now >= deadline) break;
			await this.advance(Math.min(stepMs, deadline - this.#now));
		}
		if (lastError !== undefined) throw lastError;
		throw new Error(`FakeBrowser.until timed out after ${maxMs}ms virtual time`);
	}

	#nextDueTimer(limit: number): TimerRecord | undefined {
		let best: TimerRecord | undefined;
		for (const timer of this.#timers.values()) {
			if (timer.cancelled) continue;
			if (timer.page && (!timer.page.isAlive || timer.page.isFrozen)) continue;
			if (timer.dueAt > limit) continue;
			if (!best || timer.dueAt < best.dueAt || (timer.dueAt === best.dueAt && timer.id < best.id)) {
				best = timer;
			}
		}
		return best;
	}

	#nextDueLockRelease(limit: number): PendingLockRelease | undefined {
		let best: PendingLockRelease | undefined;
		for (const rel of this.#pendingLockReleases) {
			if (rel.at > limit) continue;
			if (!best || rel.at < best.at) best = rel;
		}
		return best;
	}

	#fireTimer(timer: TimerRecord): void {
		if (timer.cancelled) return;
		if (timer.interval !== undefined) {
			timer.dueAt = this.#now + timer.interval;
		} else {
			this.#timers.delete(timer.id);
		}
		this.#safeRun(timer.page, timer.fn);
	}

	#storageFor(page: FakePage | undefined): Storage {
		const browser = this;
		const notifyOthers = (key: string | null, oldValue: string | null, newValue: string | null) => {
			for (const other of browser.#pages) {
				if (other === page || !other.isAlive) continue;
				const fire = () => {
					const ev = Object.assign(new Event("storage"), { key, oldValue, newValue });
					other.window.dispatchEvent(ev);
				};
				if (other.isFrozen) other.deferOnWake(fire);
				else queueMicrotask(() => other.isAlive && !other.isFrozen && browser.#safeRun(other, fire));
			}
		};
		return {
			get length() {
				return browser.local.size;
			},
			key: (i: number) => [...browser.local.keys()][i] ?? null,
			getItem: (k: string) => browser.local.get(k) ?? null,
			removeItem: (k: string) => {
				if (page && !page.isAlive) return;
				if (!browser.local.has(k)) return;
				const oldValue = browser.local.get(k) ?? null;
				if (page) browser.onLocalRemove?.(page, k);
				browser.local.delete(k);
				notifyOthers(k, oldValue, null);
			},
			clear: () => {
				if (page && !page.isAlive) return;
				browser.local.clear();
				notifyOthers(null, null, null);
			},
			setItem: (k: string, v: string) => {
				if (page && !page.isAlive) return;
				browser.localWrites++;
				const used = [...browser.local].reduce((s, [ek, ev]) => s + (ek === k ? 0 : ek.length + ev.length), 0);
				if (used + k.length + v.length > browser.room) {
					throw new DOMException("QuotaExceededError", "QuotaExceededError");
				}
				const oldValue = browser.local.get(k) ?? null;
				browser.local.set(k, v);
				notifyOthers(k, oldValue, v);
			},
		};
	}

	storageFor(page: FakePage): Storage {
		return this.#storageFor(page);
	}

	requestLock<T>(
		page: FakePage,
		name: string,
		optionsOrCb: { signal?: AbortSignal; ifAvailable?: boolean } | ((lock: { name: string } | null) => Promise<T> | T),
		maybeCb?: (lock: { name: string } | null) => Promise<T> | T,
	): Promise<T> {
		const opts = typeof optionsOrCb === "function" ? {} : optionsOrCb;
		const cb = typeof optionsOrCb === "function" ? optionsOrCb : maybeCb!;
		if (!page.isAlive) return new Promise<T>(() => {});
		if (opts.signal?.aborted) {
			return Promise.reject(new DOMException("The lock request was aborted.", "AbortError"));
		}
		let slot = this.#locks.get(name);
		if (!slot) this.#locks.set(name, (slot = { queue: [] }));
		if (opts.ifAvailable && slot.holder) {
			return new Promise<T>((resolve, reject) => {
				queueMicrotask(() => {
					if (!page.isAlive) return;
					try {
						Promise.resolve(page.run(() => cb(null))).then(resolve, reject);
					} catch (error) {
						reject(error);
					}
				});
			});
		}
		return new Promise<T>((resolve, reject) => {
			let settled = false;
			let queuedEntry: { page: FakePage; run: () => void } | undefined;
			const onAbort = () => {
				if (settled) return;
				if (queuedEntry && slot) {
					slot.queue = slot.queue.filter((q) => q !== queuedEntry);
					if (!slot.holder && slot.queue.length === 0) this.#locks.delete(name);
				}
				settled = true;
				reject(new DOMException("The lock request was aborted.", "AbortError"));
			};
			opts.signal?.addEventListener("abort", onAbort, { once: true });
			const grant = () => {
				opts.signal?.removeEventListener("abort", onAbort);
				if (settled || !page.isAlive) return this.#pumpLock(name);
				let released = false;
				const release = () => {
					if (released) return;
					released = true;
					if (slot!.holder?.release === release) slot!.holder = undefined;
					this.#pumpLock(name);
				};
				const evict = () => {
					if (released) return;
					released = true;
					if (slot!.holder?.release === release) slot!.holder = undefined;
					this.#pumpLock(name);
					if (!settled && page.isAlive) {
						settled = true;
						const fire = () => reject(new DOMException("Lock evicted by browser", "AbortError"));
						if (page.isFrozen) page.deferOnWake(fire);
						else page.run(fire);
					}
				};
				slot!.holder = { name, page, release, evict };
				const runCb = () => {
					if (!page.isAlive || released) {
						release();
						return;
					}
					let result: Promise<T> | T;
					try {
						result = page.run(() => cb({ name }));
					} catch (error) {
						release();
						if (!settled) {
							settled = true;
							reject(error);
						}
						return;
					}
					Promise.resolve(result).then(
						(val) => {
							release();
							if (!settled) {
								settled = true;
								resolve(val);
							}
						},
						(err) => {
							release();
							if (!settled) {
								settled = true;
								reject(err);
							}
						},
					);
				};
				if (page.isFrozen) {
					page.deferOnWake(runCb);
				} else {
					queueMicrotask(() => {
						if (!page.isAlive || released) {
							release();
							return;
						}
						if (page.isFrozen) page.deferOnWake(runCb);
						else runCb();
					});
				}
			};
			if (!slot.holder) grant();
			else {
				queuedEntry = { page, run: grant };
				slot.queue.push(queuedEntry);
			}
		});
	}

	#pumpLock(name: string): void {
		const slot = this.#locks.get(name);
		if (!slot || slot.holder) return;
		while (slot.queue.length > 0) {
			const next = slot.queue.shift()!;
			if (next.page.isAlive) return next.run();
		}
		this.#locks.delete(name);
	}

	releaseLocksOf(page: FakePage, cancelQueue = true, evict = false): void {
		const toRelease: { name: string; holder: LockHolder }[] = [];
		for (const [name, slot] of [...this.#locks]) {
			if (cancelQueue) slot.queue = slot.queue.filter((q) => q.page !== page);
			if (slot.holder?.page === page) {
				toRelease.push({ name, holder: slot.holder });
			}
		}
		if (toRelease.length === 0) return;
		const doRelease = () => {
			for (const { name, holder } of toRelease) {
				const slot = this.#locks.get(name);
				if (slot?.holder === holder) {
					slot.holder = undefined;
					if (evict) holder.evict();
					else holder.release();
					this.#pumpLock(name);
				}
			}
		};
		if (this.lockReleaseDelayMs <= 0) {
			doRelease();
		} else {
			this.#pendingLockReleases.push({ at: this.#now + this.lockReleaseDelayMs, run: doRelease });
		}
	}

	heldLocks(): { name: string }[] {
		// Includes locks of dead pages whose delayed release has not yet fired.
		return [...this.#locks.values()].flatMap((s) => (s.holder ? [{ name: s.holder.name }] : []));
	}

	/** Returns the FakePage currently holding a lock whose name ends with `suffix`, if any. */
	lockOwnerPage(suffix: string): FakePage | undefined {
		for (const slot of this.#locks.values()) {
			if (slot.holder && slot.holder.name.endsWith(suffix)) return slot.holder.page;
		}
		return undefined;
	}

	registerChannel(name: string, page: FakePage, onMessage: (data: unknown) => void) {
		let set = this.#channels.get(name);
		if (!set) this.#channels.set(name, (set = new Set()));
		const peer: ChannelPeer = { page, post: onMessage };
		set.add(peer);
		return {
			send: (data: unknown) => {
				if (!page.isAlive || page.isFrozen) return;
				for (const other of [...set!]) {
					if (other === peer || !other.page.isAlive) continue;
					const copy = structuredClone(data);
					const deliver = () => {
						if (!other.page.isAlive) return;
						other.post(copy);
					};
					if (other.page.isFrozen) {
						other.page.deferOnWake(deliver);
					} else {
						queueMicrotask(() => {
							if (other.page.isAlive && !other.page.isFrozen) this.#safeRun(other.page, deliver);
						});
					}
				}
			},
			close: () => {
				set!.delete(peer);
			},
		};
	}
}

export class FakePage {
	isAlive = true;
	isFrozen = false;
	locksLost = false;
	readonly browser: FakeBrowser;
	readonly window = new EventTarget();
	readonly document: EventTarget & { visibilityState: "visible" | "hidden" };
	readonly storage: Storage;
	readonly #windowListeners = new WeakMap<EventListenerOrEventListenerObject, EventListener>();
	readonly #docListeners = new WeakMap<EventListenerOrEventListenerObject, EventListener>();
	readonly #deferredOnWake: (() => void)[] = [];

	constructor(browser: FakeBrowser) {
		this.browser = browser;
		this.storage = browser.storageFor(this);
		const docTarget = new EventTarget();
		const page = this;
		const origAdd = docTarget.addEventListener.bind(docTarget);
		const origRemove = docTarget.removeEventListener.bind(docTarget);
		docTarget.addEventListener = (type, listener, options) => {
			if (!listener) return;
			origAdd(type, page.#wrap(page.#docListeners, listener), options);
		};
		docTarget.removeEventListener = (type, listener, options) => {
			if (!listener) return;
			const wrapped = page.#docListeners.get(listener) ?? listener;
			origRemove(type, wrapped, options);
		};
		this.document = Object.assign(docTarget, { visibilityState: "visible" as "visible" | "hidden" });
		this.enter();
	}

	get navigator(): {
		locks?: {
			request: <T>(
				name: string,
				optionsOrCb: { signal?: AbortSignal; ifAvailable?: boolean } | ((lock: { name: string } | null) => Promise<T> | T),
				maybeCb?: (lock: { name: string } | null) => Promise<T> | T,
			) => Promise<T>;
			query: () => Promise<{ held: { name: string }[] }>;
		};
	} {
		if (!this.browser.hasLocks) return {};
		const page = this;
		return {
			locks: {
				request: <T>(
					name: string,
					optionsOrCb: { signal?: AbortSignal; ifAvailable?: boolean } | ((lock: { name: string } | null) => Promise<T> | T),
					maybeCb?: (lock: { name: string } | null) => Promise<T> | T,
				) => page.browser.requestLock(page, name, optionsOrCb, maybeCb),
				query: async () => ({ held: page.browser.heldLocks() }),
			},
		};
	}

	get indexedDB() {
		const page = this;
		return {
			open: (name: string) => {
				page.browser.openCount++;
				const req: FakeReq = {};
				if (!page.isAlive) return req;
				const isNew = !page.browser.dbs.has(name);
				const handle: OpenHandle & {
					objectStoreNames: { contains: (storeName: string) => boolean };
					createObjectStore: (storeName: string) => void;
					deleteObjectStore: (storeName: string) => void;
					transaction: () => FakeTx;
					close: () => void;
				} = {
					page,
					closed: false,
					onclose: null,
					onversionchange: null,
					objectStoreNames: {
						contains: (storeName: string) => page.browser.db(name).has(storeName),
					},
					createObjectStore: (storeName: string) => {
						const db = page.browser.db(name);
						if (!db.has(storeName)) db.set(storeName, []);
					},
					deleteObjectStore: (storeName: string) => {
						page.browser.db(name).delete(storeName);
					},
					transaction: (_stores?: string | string[], mode: IDBTransactionMode = "readonly") => {
						if (!page.isAlive || handle.closed) {
							throw new DOMException("The database connection is closing.", "InvalidStateError");
						}
						if (page.browser.failNextTxInvalidState) {
							page.browser.failNextTxInvalidState = false;
							handle.closed = true;
							throw new DOMException("The database connection is closing.", "InvalidStateError");
						}
						return page.browser.begin(page, name, mode);
					},
					close: () => {
						handle.closed = true;
					},
				};
				page.browser.trackHandle(handle);
				req.result = handle;
				if (!page.browser.isSilent) {
					queueMicrotask(() => {
						if (!page.isAlive) return;
						const deliver = () => {
							if (!page.isAlive) return;
							if (isNew) req.onupgradeneeded?.();
							req.onsuccess?.();
						};
						if (page.isFrozen) page.deferOnWake(deliver);
						else page.run(deliver);
					});
				}
				return req;
			},
		};
	}

	#wrap(map: WeakMap<EventListenerOrEventListenerObject, EventListener>, listener: EventListenerOrEventListenerObject): EventListener {
		let wrapped = map.get(listener);
		if (!wrapped) {
			wrapped = (event: Event) => {
				if (!this.isAlive) return;
				this.run(() => {
					if (typeof listener === "function") listener(event);
					else listener.handleEvent(event);
				});
			};
			map.set(listener, wrapped);
		}
		return wrapped;
	}

	addWindowListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions): void {
		this.window.addEventListener(type, this.#wrap(this.#windowListeners, listener), options);
	}

	removeWindowListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions): void {
		const wrapped = this.#windowListeners.get(listener) ?? listener;
		this.window.removeEventListener(type, wrapped, options);
	}

	deferOnWake(fn: () => void): void {
		if (this.isAlive) this.#deferredOnWake.push(fn);
	}

	/** Makes this page the fallback page for legacy code not wrapped in `page.run(...)`. */
	enter(): this {
		this.browser.setFallbackPage(this);
		return this;
	}

	/** Runs `fn` with this page bound to all globals and async continuations (via AsyncLocalStorage). */
	run<R>(fn: () => R): R {
		if (!contextStore) {
			const prev = this.browser.currentPage();
			this.browser.setFallbackPage(this);
			try {
				return fn();
			} finally {
				if (prev) this.browser.setFallbackPage(prev);
			}
		}
		return contextStore.run(this, fn);
	}

	hide(): void {
		this.show("hidden");
	}

	show(visibilityState: "visible" | "hidden" = "visible"): void {
		if (!this.isAlive) return;
		this.run(() => {
			if (this.document.visibilityState === visibilityState) return;
			this.document.visibilityState = visibilityState;
			this.document.dispatchEvent(new Event("visibilitychange"));
		});
	}

	leave(): void {
		if (!this.isAlive) return;
		this.run(() => {
			this.window.dispatchEvent(new Event("pagehide"));
			this.show("hidden");
		});
	}

	comeBack(): void {
		if (!this.isAlive) return;
		this.run(() => {
			this.show("visible");
			this.window.dispatchEvent(new Event("pageshow"));
		});
	}

	/** Suspends the page (BFCache / OS sleep): hides and freezes timers & callbacks. Keeps locks unless `loseLocks()` is called. */
	freeze(options: { loseLocks?: boolean } = {}): void {
		if (!this.isAlive || this.isFrozen) return;
		this.run(() => {
			this.show("hidden");
			this.window.dispatchEvent(new Event("pagehide"));
			this.document.dispatchEvent(new Event("freeze"));
		});
		this.isFrozen = true;
		if (options.loseLocks) this.loseLocks();
	}

	/** Evicts all Web Locks held by this page (e.g. mobile OS revoking a frozen tab's lock). */
	loseLocks(): void {
		if (!this.isAlive) return;
		this.locksLost = true;
		this.browser.releaseLocksOf(this, false, true);
	}

	/** Simulates returning from the browser back/forward cache (`pageshow` with `persisted: true`). */
	bfcacheReturn(): void {
		if (!this.isAlive) return;
		this.isFrozen = false;
		this.run(() => {
			this.show("visible");
			const ev = new Event("pageshow");
			Object.defineProperty(ev, "persisted", { value: true });
			this.window.dispatchEvent(ev);
		});
		const deferred = this.#deferredOnWake.splice(0);
		for (const fn of deferred) {
			if (!this.isAlive || this.isFrozen) break;
			this.run(fn);
		}
	}

	/** Wakes a frozen page: resumes timers, delivers deferred events, and fires `resume` + `pageshow`. */
	wake(): void {
		if (!this.isAlive || !this.isFrozen) return;
		this.isFrozen = false;
		this.run(() => {
			this.document.dispatchEvent(new Event("resume"));
			this.show("visible");
			this.window.dispatchEvent(new Event("pageshow"));
		});
		const deferred = this.#deferredOnWake.splice(0);
		for (const fn of deferred) {
			if (!this.isAlive || this.isFrozen) break;
			this.run(fn);
		}
	}

	/** Closes this page's open IndexedDB handles (fires `db.onclose`). */
	closeDbs(): void {
		this.browser.closeAllDbs(this);
	}

	/** Normal tab close: fires `beforeunload` + `pagehide` + `visibilitychange:hidden`, stops timers, aborts open IDB txs, releases locks. */
	close(): void {
		this.end();
	}

	end(): void {
		if (this.isAlive) {
			this.run(() => {
				const ev = new Event("beforeunload", { cancelable: true });
				Object.defineProperty(ev, "returnValue", { value: true, writable: true, configurable: true });
				this.window.dispatchEvent(ev);
			});
			this.leave();
		}
		this.crash();
	}

	/** Hard process kill: no `beforeunload` or `pagehide`, cancels timers, drops callbacks, aborts open IDB txs, releases locks. */
	crash(): void {
		this.isAlive = false;
		this.isFrozen = false;
		this.#deferredOnWake.length = 0;
		this.browser.cancelTimersOf(this);
		this.browser.releaseLocksOf(this, true);
	}

	/** Closes this page normally and opens a fresh page on the same browser. */
	reload(): FakePage {
		this.end();
		return this.browser.page();
	}
}
