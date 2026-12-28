// Local test gateway. Only the ephemeral Miniflare instance uses this secret.

import { HEADER_AUTH, HEADER_SCOPE, sign } from "../../../workers/pika-docs/src/auth.ts";
import worker, { DocumentDO, LibraryDO } from "../../../workers/pika-docs/src/index.ts";

// The page is bundled into this in-memory measurement Worker by run.mjs.
const client = __SCENE__;

export { DocumentDO, LibraryDO };
export default {
	async fetch(req, env, ctx) {
		const u = new URL(req.url);
		if (u.pathname === "/")
			return new Response('<!doctype html><body style="margin:0"><div id="root"></div><script src="/app"></script></body>', {
				headers: { "content-type": "text/html" },
			});
		if (u.pathname === "/app") return new Response(client, { headers: { "content-type": "application/javascript" } });
		if (u.pathname === "/favicon.ico") return new Response(null, { status: 204 });
		const agent = u.pathname.startsWith("/agent/");
		const scope = agent ? "node:local" : "owner";
		const uid = "test";
		const target = "/u/test" + u.pathname.replace(/^\/(agent|api\/v1)/, "") + u.search;
		const r = new Request(u.origin + target, req);
		r.headers.set(HEADER_SCOPE, scope);
		r.headers.set(HEADER_AUTH, await sign(env.PIKA_DOCS_SECRET, { uid, scope, method: req.method, target, timestampMs: Date.now() }));
		return worker.fetch(r, env, ctx);
	},
};
