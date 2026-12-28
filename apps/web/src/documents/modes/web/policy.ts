/**
 * How the page of a web document is locked in. `apps/web/public/doc-frame.html` must be served with exactly
 * {@link FRAME_HEADERS}, and with nothing of the app's own policy; every other response keeps `frame-ancestors 'none'`.
 * The page's own srcdoc frame inherits them.
 *
 * - `sandbox` (header and iframe attribute) gives the page an opaque origin: no app storage, cookies, or DOM.
 *   `allow-forms` only lets a page handle its own `submit` event; `form-action 'none'` stops the request.
 * - Everything a page may load comes from inside the document: inline code and `data:` images and fonts.
 * - `Connection-Allowlist: ()` closes the network below that. CSP alone does not stop WebRTC, `<link rel=prerender>`,
 *   or the DNS lookup and connection of a navigation it then refuses. Browsers without this header still have the
 *   rest and {@link PAGE_POLICY}, but a page could still leak through a host name it looks up. So the frame finds out
 *   whether the header works, and where it does not, the page is shown without its scripts ({@link stillPolicy}).
 * - `frame-src 'none'` on the outer frame stops the inner one, where the page runs, from navigating away.
 */
export const FRAME_PATH = "doc-frame.html";

export const FRAME_SANDBOX = "allow-scripts allow-forms";

export const FRAME_CSP = [
	`sandbox ${FRAME_SANDBOX}`,
	"default-src 'none'",
	"script-src 'unsafe-inline' 'unsafe-eval'",
	"style-src 'unsafe-inline'",
	"img-src data: blob:",
	"font-src data:",
	"media-src data: blob:",
	"connect-src 'none'",
	"frame-src 'none'",
	"worker-src 'none'",
	"form-action 'none'",
	"base-uri 'none'",
	"frame-ancestors 'self'",
].join("; ");

/** The desktop app repeats these in `apps/desktop/src/main/protocol.ts`, and the server in `workers/pika-edge`. */
export const FRAME_HEADERS: Readonly<Record<string, string>> = {
	"content-security-policy": FRAME_CSP,
	"connection-allowlist": "()",
	"x-content-type-options": "nosniff",
	"referrer-policy": "no-referrer",
	"x-dns-prefetch-control": "off",
	"cache-control": "no-cache",
};

/** Set by a meta tag at the top of the page itself: every string that becomes HTML passes the policy in `bridge.js`. */
export const PAGE_POLICY = "require-trusted-types-for 'script'; trusted-types default";

/** For a page that is only shown: of all scripts, the bridge alone runs, because the page cannot know the nonce. */
export const stillPolicy = (nonce: string): string => `script-src 'nonce-${nonce}'; ${PAGE_POLICY}`;

/** What goes in front of the page: its policy and the bridge. */
export function pageHead(bridge: string, still: boolean): string {
	const nonce = still ? crypto.randomUUID() : "";
	const policy = still ? stillPolicy(nonce) : PAGE_POLICY;
	return `<meta http-equiv="Content-Security-Policy" content="${policy}"><script${still ? ` nonce="${nonce}"` : ""}>${bridge}</script>`;
}
