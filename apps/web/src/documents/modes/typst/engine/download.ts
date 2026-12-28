/** Loads the compiler and the fonts, and keeps a copy in the browser, so that they are there without a connection. */

const CACHE = "pika-typst";

/** A file could not be loaded; it may work once there is a connection. */
export class LoadError extends Error {}

export interface Download {
	/** Unpacked. */
	bytes: Uint8Array<ArrayBuffer>;
	/** Stores the file. Call it only after the bytes proved to be good: a stored file is never loaded again. */
	keep(): Promise<void>;
}

export async function unpack(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
	// Some servers announce a .gz file as an encoding, and the browser has then unpacked it already.
	if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
	return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
}

/**
 * `storage` is undefined where nothing can or should be kept. `current` are the addresses of all files of this build:
 * what is stored under another address belongs to an older build and is removed. An address must change with its content.
 */
export function createDownloads(storage: Pick<CacheStorage, "open"> | undefined, current: readonly string[]) {
	const warn = (error: unknown) => void console.warn("pika: the browser cannot keep the Typst files for offline use", error);
	const opened = (async () => {
		if (!storage) return undefined;
		const cache = await storage.open(CACHE);
		const wanted = new Set(current.map((url) => new URL(url, location.href).href));
		for (const request of await cache.keys()) if (!wanted.has(request.url)) await cache.delete(request);
		return cache;
	})().catch(warn);

	async function stored(url: string): Promise<Uint8Array<ArrayBuffer> | undefined> {
		try {
			const response = await (await opened)?.match(url);
			return response && (await unpack(new Uint8Array(await response.arrayBuffer())));
		} catch (error) {
			return warn(error) as undefined;
		}
	}

	async function download(url: string, init?: RequestInit): Promise<Download> {
		const response = await fetch(url, init);
		if (!response.ok) throw new LoadError(`Could not load ${url} (${response.status})`);
		const received = new Uint8Array(await response.arrayBuffer());
		const length = response.headers.get("content-length");
		if (length !== null && !response.headers.has("content-encoding") && Number(length) !== received.length) {
			throw new Error(`${url} ended after ${received.length} of ${length} bytes`);
		}
		return {
			bytes: await unpack(received),
			keep: async () => {
				try {
					await (await opened)?.put(url, new Response(received));
				} catch (error) {
					warn(error);
				}
			},
		};
	}

	return {
		/** `what` begins the message when there is no connection. */
		async load(url: string, what: string): Promise<Download> {
			const bytes = await stored(url);
			if (bytes) return { bytes, keep: async () => {} };
			try {
				// The browser's own cache can fail as well, such as on a full disk; the second try goes around it.
				return await download(url).catch((error: unknown) => {
					if (error instanceof LoadError) throw error;
					return download(url, { cache: "no-store" });
				});
			} catch (error) {
				if (error instanceof LoadError) throw error;
				console.error(`pika: ${url} did not load`, error);
				throw new LoadError(`${what} could not be loaded and needs a connection once.`, { cause: error });
			}
		},
	};
}
