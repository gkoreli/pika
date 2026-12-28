import type { DocumentAssets } from "./client.ts";
import type { DocumentsRemote } from "./remote.ts";
import { ANY_FILE_TYPE, DocumentError } from "./types.ts";

export type SessionAssets = DocumentAssets & { release(): void };

export function createAssets(remote: DocumentsRemote, id: string): SessionAssets {
	const urls = new Map<string, Promise<string>>();
	/** Files whose address was given out while their type was not known. */
	const untyped = new Set<string>();
	const replaced: Promise<string>[] = [];
	let released = false;
	return {
		async upload(bytes, mimeType) {
			const asset = await remote.uploadAsset(id, bytes, mimeType);
			const old = urls.get(asset.id);
			if (old && asset.mimeType !== ANY_FILE_TYPE && untyped.delete(asset.id)) {
				replaced.push(old);
				urls.delete(asset.id);
			}
			return asset;
		},
		get: (assetId) => remote.getAsset(id, assetId),
		copyFrom: (from, ids) => (ids.length > 0 ? remote.copyAssets(id, from, ids) : Promise.resolve()),
		url(assetId) {
			let url = urls.get(assetId);
			if (!url) {
				url = remote.getAsset(id, assetId).then(({ bytes, mimeType }) => {
					if (released) throw new DocumentError("unavailable", "The document was closed");
					if (mimeType === ANY_FILE_TYPE) untyped.add(assetId);
					return URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mimeType }));
				});
				urls.set(assetId, url);
				url.catch(() => urls.delete(assetId));
			}
			return url;
		},
		release() {
			released = true;
			for (const url of [...urls.values(), ...replaced]) url.then(URL.revokeObjectURL, () => {});
			urls.clear();
		},
	};
}
