/** A trail of decisions made on this device, separate from the history of the file in Git.
 * Serialize read/modify/write in IndexedDB so two windows cannot lose each other's decisions. */
import { useEffect, useRef, useState } from "react";
import type { FilePlace } from "../../nodes/editor";
import type { Decision } from "./decisions";

function recent(list: Decision[], add: Decision) {
	let remaining = 4 * 1024 * 1024;
	return [add, ...list.filter((entry) => entry.id !== add.id)].slice(0, 100).map((entry) => {
		if (entry.rejected) {
			remaining -= entry.rejected.reduce((n, pair) => n + pair.before.length + pair.after.length, 0);
			if (remaining < 0 && entry !== add) return { id: entry.id, at: entry.at, label: entry.label };
		}
		if (!entry.inverse) return entry;
		remaining -= entry.inverse.after.length + entry.inverse.changes.reduce((n, c) => n + c.insert.length, 0);
		const { id, at, label } = entry;
		return remaining >= 0 || entry === add ? entry : { id, at, label };
	});
}

function records(key: string, add?: Decision) {
	return new Promise<Decision[]>((resolve, reject) => {
		const request = indexedDB.open("pika-file-decisions", 1);
		request.onupgradeneeded = () => request.result.createObjectStore("history");
		request.onerror = () => reject(request.error);
		request.onblocked = () => reject(new Error("Another window holds the decision history."));
		request.onsuccess = () => {
			const db = request.result;
			const tx = db.transaction("history", add ? "readwrite" : "readonly");
			const store = tx.objectStore("history");
			const read = store.get(key);
			let result: Decision[] = [];
			read.onsuccess = () => {
				result = read.result ?? [];
				if (add) {
					result = recent(result, add);
					store.put(result, key);
				}
			};
			tx.oncomplete = () => resolve(result);
			tx.onabort = () => reject(tx.error);
			db.close();
		};
	});
}

export function useFileHistory(place: FilePlace | undefined, path: string) {
	const key = place && JSON.stringify([place.account.scope, place.node, path]);
	const [items, setItems] = useState<Decision[]>([]);
	const [failed, setFailed] = useState(false);
	const active = useRef<BroadcastChannel>(undefined);
	useEffect(() => {
		if (!key) return;
		const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("pika-file-decisions") : undefined;
		active.current = channel;
		let latest = 0;
		const load = () => {
			const id = ++latest;
			void records(key).then(
				(list) => {
					if (latest === id) setItems(list);
				},
				() => setFailed(true),
			);
		};
		load();
		if (channel)
			channel.onmessage = (event) => {
				if (event.data === key) load();
			};
		return () => {
			latest++;
			channel?.close();
			active.current = undefined;
		};
	}, [key]);
	const record = (entry: Decision) => {
		setItems((list) => recent(list, entry));
		if (!key) return;
		return records(key, entry)
			.then(() => {
				active.current?.postMessage(key);
			})
			.catch(() => setFailed(true));
	};
	return { items, failed, record };
}
