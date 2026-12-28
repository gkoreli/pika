// Loaded with `electron -r` before the app: the app's own handler of app:// answers, and this notes what was asked
// for and can leave out one header, as a Chromium that does not know it would.
const { protocol } = require("electron");

const state = { requests: [], dropAllowlist: false };
globalThis.__protocolHook = state;
const handle = protocol.handle.bind(protocol);
protocol.handle = (scheme, handler) =>
	handle(scheme, async (request) => {
		state.requests.push(new URL(request.url).pathname);
		const response = await handler(request);
		if (!state.dropAllowlist || !response.headers.has("connection-allowlist")) return response;
		const headers = new Headers(response.headers);
		headers.delete("connection-allowlist");
		return new Response(response.body, { status: response.status, headers });
	});
