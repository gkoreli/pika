import type { DocumentsClient } from "@pika/documents";
import { createDocumentsClient, createHttpRemote, createIndexedDbLocalStore } from "@pika/documents/browser";
import { ApiError, type PikaApi } from "../lib/api";
import { nodeSocketUrl } from "../nodes/socket";

const API_PREFIX = "/api/v1/";
const clients = new WeakMap<PikaApi, DocumentsClient>();

/** `PikaApi` adds the origin, the base path, and the prefix itself. */
function apiPath(path: string): string {
	if (!path.startsWith(API_PREFIX)) throw new Error(`Not a path of the owner API: ${path}`);
	return path.slice(API_PREFIX.length);
}

/**
 * The documents of the server behind `api`, one client per `PikaApi`.
 *
 * Requests go through `PikaApi`, which authenticates them and starts the app's sign-in when the server answers 401.
 * The socket is the browser's own in the desktop app too, not the one of `PikaDesktopBridge`: that one carries only
 * text, and document content is binary. The desktop app adds its token to both in `setupNetworkAuth`.
 */
export function documentsClientFor(api: PikaApi): DocumentsClient {
	const known = clients.get(api);
	if (known) return known;
	if (api.desktopMode && !api.origin) throw new Error("Documents need a server. Connect this app to one first.");

	// The address of the API names the server and, in its base path, the user.
	const scope = new URL(api.url(""), window.location.href).href;
	const client = createDocumentsClient({
		remote: createHttpRemote({
			url: apiPath,
			webSocketUrl: (path) => nodeSocketUrl(api.url(apiPath(path))),
			fetch: async (path, init) => {
				try {
					return await api.fetchRaw(path, {}, init);
				} catch (error) {
					// The remote reads refusals from the response, which `PikaApi` has turned into an error.
					if (!(error instanceof ApiError)) throw error;
					return new Response(error.body === undefined ? null : JSON.stringify(error.body), { status: error.status });
				}
			},
		}),
		local: createIndexedDbLocalStore(scope),
	});
	clients.set(api, client);
	return client;
}
