/**
 * Confined web folder bundler (pure TS, no DOM, no Node APIs):
 * resolves relative CSS, classic JS, and binary asset references strictly inside a web page's folder
 * and inlines them for the sandboxed `doc-frame.html` preview without network access.
 */
import { toBase64 } from "@pika/documents";
import { type DefaultTreeAdapterTypes, parse } from "parse5";

const MiB = 1024 * 1024;
const DEFAULT_MAX_ASSET_BYTES = 20 * MiB;
const DEFAULT_MAX_TOTAL_BYTES = 32 * MiB;
const MAX_CSS_IMPORT_DEPTH = 8;
const MAX_CSS_IMPORTS = 64;

/** Strict web-page resource allowlist (CSS, JS, data: JSON/CSV/TXT/SVG, pictures, fonts, media), matching `pika-node`. */
export const WEB_PAGE_ALLOWED_EXT =
	/\.(?:css|m?js|cjs|json|csv|txt|png|jpe?g|gif|webp|avif|ico|svg|bmp|woff2?|ttf|otf|eot|mp3|mp4|webm|ogg|oga|ogv|wav|m4a|m4v|flac|aac|vtt)$/i;
const WEB_PAGE_DATA_EXT = /\.(?:json|csv|txt|svg)$/i;
const MAX_DATA_FILE_BYTES = 512 * 1024;
const MAX_DATA_TOTAL_BYTES = 4 * MiB;
const MAX_DATA_FILES = 100;
const WEB_STYLE_EXT = /\.css$/i;
const WEB_SCRIPT_EXT = /\.(?:m?js|cjs)$/i;

function dataMimeOf(path: string): string {
	const ext = /\.([^./]+)$/.exec(path)?.[1]?.toLowerCase();
	if (ext === "json") return "application/json; charset=utf-8";
	if (ext === "csv") return "text/csv; charset=utf-8";
	if (ext === "svg") return "image/svg+xml; charset=utf-8";
	return "text/plain; charset=utf-8";
}

function safeInlineJson(value: unknown): string {
	return JSON.stringify(value)
		.replaceAll("<", "\\u003c")
		.replaceAll(">", "\\u003e")
		.replaceAll("\u2028", "\\u2028")
		.replaceAll("\u2029", "\\u2029");
}

/**
 * Single-line head script injected immediately after `frameHead` (0 newlines so error line numbers stay exact):
 * answers `fetch` and `XMLHttpRequest` for bundled folder data files (JSON/CSV/TXT/SVG) strictly inside the folder,
 * relays clicks on allowed sibling HTML links (`pages`) so the preview can open them in "Use the page" mode,
 * reports blocked/disallowed relative requests to the parent frame, and leaves every other request failing natively.
 */
function buildFolderHeadScript(
	entryPath: string,
	dataMap: Record<string, [string, string]>,
	pageMap: Record<string, 1>,
	initialFragment?: string,
): string {
	const baseParts = entryPath.replaceAll("\\", "/").split("/");
	baseParts.pop();
	const filteredBase = baseParts.filter((part) => part !== "" && part !== "." && part !== "..");
	const hasPages = Object.keys(pageMap).length > 0;
	const cleanFrag = initialFragment ? initialFragment.slice(0, 200) : "";
	const code =
		`(()=>{` +
		`const H=Object.prototype.hasOwnProperty;` +
		`const B=${safeInlineJson(filteredBase)};` +
		`const D=Object.assign(Object.create(null),${safeInlineJson(dataMap)});` +
		(hasPages ? `const P=Object.assign(Object.create(null),${safeInlineJson(pageMap)});` : ``) +
		`const F=window.fetch?window.fetch.bind(window):null;` +
		`const R=window.Response,PR=window.Promise,BL=window.Blob,TE=window.TextEncoder,X=window.XMLHttpRequest;` +
		`const PM=window.parent.postMessage.bind(window.parent);` +
		`const res=(raw)=>{` +
		`if(typeof raw!=="string")return null;` +
		`const s=raw.trim();` +
		`if(!s||s[0]==="#"||s[0]==="/"||s.indexOf("\\\\")>=0||/[\\x00-\\x1f\\x7f-\\x9f]/.test(s)||/^[a-z][a-z0-9+.-]*:/i.test(s))return null;` +
		`const q=s.split("#",1)[0].split("?",1)[0];` +
		`if(!q)return null;` +
		`let d=q;` +
		`try{d=decodeURIComponent(q);}catch{d=q.replace(/%(?:2e|2f|5c)/gi,(h)=>String.fromCharCode(parseInt(h.slice(1),16)));}` +
		`if(!d||d[0]==="/"||d.indexOf("\\\\")>=0||/[\\x00-\\x1f\\x7f-\\x9f]/.test(d))return null;` +
		`const st=B.slice();` +
		`for(const p of d.split("/")){` +
		`if(!p||p===".")continue;` +
		`if(p===".."){if(!st.length)return null;st.pop();}` +
		`else{if(p[0]==="."||p==="node_modules")return null;st.push(p);}` +
		`}` +
		`return st.length?st.join("/"):null;` +
		`};` +
		`const blk=(raw)=>{if(typeof raw==="string"){const t=raw.trim();if(t&&!/^(?:data:|blob:|about:)/i.test(t))PM({pika:"doc-page",type:"folder-blocked",ref:t.slice(0,200)},"*");}};` +
		`if(F){window.fetch=function(input,init){` +
		`const u=typeof input==="string"?input:input instanceof URL?input.href:input&&typeof input.url==="string"?input.url:"";` +
		`const m=String((init&&init.method)||(input&&typeof input==="object"&&input.method)||"GET").toUpperCase();` +
		`if(m==="GET"||m==="HEAD"){const k=res(u);if(k&&H.call(D,k)){const e=D[k];return PR.resolve(new R(m==="HEAD"?"":e[0],{status:200,statusText:"OK",headers:{"Content-Type":e[1]}}));}}` +
		`blk(u);return F(input,init);` +
		`};}` +
		`if(X){const XO=X.prototype.open,XS=X.prototype.send,XG=X.prototype.getResponseHeader,XA=X.prototype.getAllResponseHeaders,S=new WeakMap();` +
		`X.prototype.open=function(method,url,async){` +
		`const m=String(method||"GET").toUpperCase(),u=typeof url==="string"?url:url?String(url):"";` +
		`const k=(m==="GET"||m==="HEAD")?res(u):null;` +
		`if(k&&H.call(D,k)){S.set(this,{e:D[k],m,a:async!==false,u});return;}` +
		`S.set(this,{b:u});` +
		`try{return XO.apply(this,arguments);}catch(err){blk(u);throw err;}` +
		`};` +
		`X.prototype.send=function(){` +
		`const st=S.get(this);` +
		`if(!st||!st.e){if(st&&st.b)blk(st.b);return XS.apply(this,arguments);}` +
		`const self=this,body=st.m==="HEAD"?"":st.e[0],mime=st.e[1];` +
		`const done=()=>{let val=body;const rt=self.responseType;` +
		`if(rt==="json"){try{val=JSON.parse(body);}catch{val=null;}}` +
		`else if(rt==="arraybuffer")val=new TE().encode(body).buffer;` +
		`else if(rt==="blob")val=new BL([body],{type:mime});` +
		`Object.defineProperties(self,{readyState:{configurable:true,value:4},status:{configurable:true,value:200},statusText:{configurable:true,value:"OK"},responseText:{configurable:true,value:rt===""||rt==="text"?body:""},response:{configurable:true,value:val},responseURL:{configurable:true,value:st.u}});` +
		`self.dispatchEvent(new Event("readystatechange"));self.dispatchEvent(new ProgressEvent("load"));self.dispatchEvent(new ProgressEvent("loadend"));};` +
		`if(st.a)PR.resolve().then(done);else done();` +
		`};` +
		`X.prototype.getResponseHeader=function(n){const st=S.get(this);if(st&&st.e)return String(n||"").toLowerCase()==="content-type"?st.e[1]:null;return XG.apply(this,arguments);};` +
		`X.prototype.getAllResponseHeaders=function(){const st=S.get(this);if(st&&st.e)return "content-type: "+st.e[1]+"\\r\\n";return XA.apply(this,arguments);};` +
		`}` +
		(hasPages
			? `window.addEventListener("click",(ev)=>{` +
				`const lk=ev.composedPath().find((n)=>n&&n.nodeType===1&&(n.localName==="a"||n.localName==="area")&&(n.getAttribute("href")!==null||n.getAttributeNS("http://www.w3.org/1999/xlink","href")!==null));` +
				`if(!lk)return;` +
				`const raw=(lk.getAttribute("href")??lk.getAttributeNS("http://www.w3.org/1999/xlink","href")??"").trim();` +
				`if(!raw||raw[0]==="#"||/^javascript:/i.test(raw))return;` +
				`const k=res(raw);` +
				`if(k&&H.call(P,k)){const hi=raw.indexOf("#");PM({pika:"doc-page",type:"folder-link",path:k,hash:hi>=0?raw.slice(hi+1).slice(0,200):""},"*");}` +
				`},true);`
			: ``) +
		(cleanFrag
			? `window.addEventListener("DOMContentLoaded",()=>{let f=${safeInlineJson(cleanFrag)};try{f=decodeURIComponent(f);}catch{}const el=document.getElementById(f)||document.getElementsByName(f)[0];if(el)el.scrollIntoView();});`
			: ``) +
		`document.currentScript&&document.currentScript.remove();` +
		`})();`;
	return `<script data-pika-folder-head="">${escapeInlineScript(code)}</script>`;
}

const CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/;
const INLINE_SCHEME_RE = /^(?:data:|blob:|about:|javascript:)/i;
const EXTERNAL_SCHEME_RE = /^(?:https?:|wss?:|ws:|ftp:|mailto:|tel:|\/\/)/i;
const ES_MODULE_SYNTAX_RE =
	/(?:^|\n)[ \t]*(?:import\s+(?:(?:type\s+)?[\w*{}\s,]+\s+from\s+)?["']|export\s+(?:default\s+|(?:async\s+)?(?:function|class|const|let|var)\b|\{|\*))/;

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

export interface WebFolderWarning {
	message: string;
	hints?: string[];
	/** Relative path of the file that triggered the warning, when known. */
	path?: string;
}

export interface WebFolderBundleInput {
	/** Annotated HTML string (after `annotate(tree, "", false)` and before `withoutConnections` / `frameHead`). */
	html: string;
	/** Relative path of the HTML file inside the folder (e.g. "index.html"). */
	entryPath: string;
	/** When true (browser lacks Connection-Allowlist), scripts MUST NOT be inlined or executed; CSS and images may still be inlined safely. */
	still: boolean;
	/** Live UTF-8 text files in the folder, keyed by normalized relative path (e.g. "styles.css", "js/app.js"). */
	texts: ReadonlyMap<string, string>;
	/**
	 * Resources refused or left out before bundling, keyed by normalized relative path
	 * (e.g. `"lib.min.js" -> "is larger than 512 KiB and cannot be inlined"`).
	 */
	rejected?: ReadonlyMap<string, string>;
	/** Load a binary asset (image/font/media) strictly inside the folder. Return undefined if absent; throw for read/size errors. */
	readBinary(relPath: string): Promise<{ bytes: Uint8Array; mimeType: string } | undefined>;
	/** Allowed sibling HTML pages in this folder (relative paths) that relative `<a href>` links may open in "Use the page" mode. */
	pages?: ReadonlySet<string>;
	/** Optional `#fragment` to scroll into view when opening a navigated sibling page. */
	initialFragment?: string;
	/** Max bytes per binary asset (default 20 MiB) and max total inlined bytes (default 32 MiB). */
	maxAssetBytes?: number;
	maxTotalBytes?: number;
}

export interface WebFolderBundleResult {
	html: string;
	warnings: WebFolderWarning[];
}

export type WebFolderRefResult =
	| { ok: true; path: string }
	| { ok: false; kind: "external" | "outside" | "forbidden" | "inline" | "anchor"; ref: string };

/** Resolves a reference relative to `fromRelPath` strictly inside the web folder root. */
export function resolveInsideWebFolder(fromRelPath: string, rawRef: string): WebFolderRefResult {
	const ref = rawRef.trim();
	if (ref.length === 0 || ref.startsWith("#")) return { ok: false, kind: "anchor", ref };
	if (INLINE_SCHEME_RE.test(ref)) return { ok: false, kind: "inline", ref };
	if (EXTERNAL_SCHEME_RE.test(ref)) return { ok: false, kind: "external", ref };
	if (/^file:/i.test(ref) || ref.startsWith("/") || ref.includes("\\") || CONTROL_RE.test(ref)) {
		return { ok: false, kind: "outside", ref };
	}
	// Any other explicit URI scheme (e.g. `chrome-extension:`) is external/non-file.
	if (/^[a-z][a-z0-9+.-]*:/i.test(ref)) return { ok: false, kind: "external", ref };

	const noHash = ref.split("#", 1)[0]!;
	const noQuery = noHash.split("?", 1)[0]!;
	if (noQuery.length === 0) return { ok: false, kind: "anchor", ref };

	let decoded = noQuery;
	try {
		decoded = decodeURIComponent(noQuery);
	} catch {
		// Decode encoded path-separator/dot escapes even when another percent sequence is malformed.
		decoded = noQuery.replace(/%(?:2e|2f|5c)/gi, (hex) => String.fromCharCode(Number.parseInt(hex.slice(1), 16)));
	}
	if (decoded.startsWith("/") || decoded.includes("\\") || CONTROL_RE.test(decoded)) {
		return { ok: false, kind: "outside", ref };
	}

	const stack: string[] = [];
	const normalizedFrom = fromRelPath.replaceAll("\\", "/");
	const fromParts = normalizedFrom.split("/");
	fromParts.pop();
	for (const part of fromParts) {
		if (part !== "" && part !== "." && part !== "..") stack.push(part);
	}

	for (const part of decoded.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") {
			if (stack.length === 0) return { ok: false, kind: "outside", ref };
			stack.pop();
		} else {
			if (part.startsWith(".") || part === "node_modules") return { ok: false, kind: "forbidden", ref };
			stack.push(part);
		}
	}
	if (stack.length === 0) return { ok: false, kind: "outside", ref };
	if (stack.some((part) => part.startsWith(".") || part === "node_modules")) {
		return { ok: false, kind: "forbidden", ref };
	}
	return { ok: true, path: stack.join("/") };
}

interface CachedDataUrl {
	url: string;
	bytes: number;
}

interface BundleContext {
	readonly texts: ReadonlyMap<string, string>;
	readonly rejected: ReadonlyMap<string, string> | undefined;
	readonly readBinary: WebFolderBundleInput["readBinary"];
	readonly maxAssetBytes: number;
	readonly maxTotalBytes: number;
	totalInlinedBytes: number;
	importCount: number;
	readonly dataUrlCache: Map<string, CachedDataUrl | null>;
	readonly warnings: WebFolderWarning[];
	readonly seenWarnings: Set<string>;
}

function addWarning(ctx: BundleContext, warning: WebFolderWarning): void {
	const key = `${warning.path ?? ""}\0${warning.message}`;
	if (ctx.seenWarnings.has(key)) return;
	ctx.seenWarnings.add(key);
	ctx.warnings.push(warning);
}

function ensurePeriod(text: string): string {
	const trimmed = text.trim();
	return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function formatBytes(bytes: number): string {
	if (bytes >= MiB) return `${Math.round(bytes / MiB)} MB`;
	if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${bytes} bytes`;
}

async function loadDataUrl(relPath: string, fromPath: string, ctx: BundleContext): Promise<string | undefined> {
	if (!WEB_PAGE_ALLOWED_EXT.test(relPath)) {
		addWarning(ctx, { message: `Asset ${relPath} is not allowed in a page preview.`, path: fromPath });
		return undefined;
	}
	const rejectedReason = ctx.rejected?.get(relPath);
	if (rejectedReason !== undefined) {
		addWarning(ctx, { message: `Asset ${relPath} ${ensurePeriod(rejectedReason)}`, path: fromPath });
		return undefined;
	}
	if (ctx.dataUrlCache.has(relPath)) {
		const cached = ctx.dataUrlCache.get(relPath);
		if (!cached) return undefined;
		if (ctx.totalInlinedBytes + cached.bytes > ctx.maxTotalBytes) {
			addWarning(ctx, {
				message: `Inlined assets exceeded the ${formatBytes(ctx.maxTotalBytes)} preview limit at ${relPath}.`,
				path: fromPath,
			});
			return undefined;
		}
		ctx.totalInlinedBytes += cached.bytes;
		return cached.url;
	}
	let loaded: { bytes: Uint8Array; mimeType: string } | undefined;
	try {
		loaded = await ctx.readBinary(relPath);
	} catch (error) {
		const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
		const message = error instanceof Error ? error.message : String(error);
		if (code === "outside_roots") {
			addWarning(ctx, { message: `Asset ${relPath} leads outside this folder and cannot be loaded.`, path: fromPath });
		} else if (code === "permission_denied") {
			addWarning(ctx, { message: `Asset ${relPath} is not allowed in a page preview.`, path: fromPath });
		} else if (code === "too_large") {
			addWarning(ctx, {
				message: `Asset ${relPath} is larger than ${formatBytes(ctx.maxAssetBytes)} and cannot be inlined.`,
				path: fromPath,
			});
		} else {
			addWarning(ctx, { message: `Could not load ${relPath}: ${message}`, path: fromPath });
		}
		ctx.dataUrlCache.set(relPath, null);
		return undefined;
	}
	if (!loaded) {
		// Fall back to text map for SVG files stored only as text.
		const text = ctx.texts.get(relPath);
		if (text !== undefined && /\.svg$/i.test(relPath)) {
			loaded = { bytes: new TextEncoder().encode(text), mimeType: "image/svg+xml" };
		}
	}
	if (!loaded) {
		addWarning(ctx, { message: `Asset ${relPath} was not found in this folder.`, path: fromPath });
		ctx.dataUrlCache.set(relPath, null);
		return undefined;
	}
	if (loaded.bytes.byteLength > ctx.maxAssetBytes) {
		addWarning(ctx, {
			message: `Asset ${relPath} is larger than ${formatBytes(ctx.maxAssetBytes)} and cannot be inlined.`,
			path: fromPath,
		});
		ctx.dataUrlCache.set(relPath, null);
		return undefined;
	}
	const url = `data:${loaded.mimeType};base64,${toBase64(loaded.bytes)}`;
	const emittedBytes = url.length;
	ctx.dataUrlCache.set(relPath, { url, bytes: emittedBytes });
	if (ctx.totalInlinedBytes + emittedBytes > ctx.maxTotalBytes) {
		addWarning(ctx, {
			message: `Inlined assets exceeded the ${formatBytes(ctx.maxTotalBytes)} preview limit at ${relPath}.`,
			path: fromPath,
		});
		return undefined;
	}
	ctx.totalInlinedBytes += emittedBytes;
	return url;
}

function escapeAttr(value: string): string {
	return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function escapeStyleClose(css: string): string {
	return css.replace(/<\/style/gi, "<\\/style");
}

function escapeInlineScript(code: string): string {
	const closed = code.replace(/<\/(script)/gi, "<\\/$1");
	const commentAt = closed.indexOf("<!--");
	if (commentAt === -1) return closed;
	return closed.slice(0, commentAt) + closed.slice(commentAt).replace(/<(script)(?=[\s/>]|$)/gi, "<\\$1");
}

/** Splits CSS into alternating `[comment | code]` segments so `@import` / `url()` inside comments are ignored. */
function splitCssComments(css: string): { text: string; isComment: boolean }[] {
	const parts: { text: string; isComment: boolean }[] = [];
	let at = 0;
	while (at < css.length) {
		const start = css.indexOf("/*", at);
		if (start === -1) {
			parts.push({ text: css.slice(at), isComment: false });
			break;
		}
		if (start > at) parts.push({ text: css.slice(at, start), isComment: false });
		const end = css.indexOf("*/", start + 2);
		if (end === -1) {
			parts.push({ text: css.slice(start), isComment: true });
			break;
		}
		parts.push({ text: css.slice(start, end + 2), isComment: true });
		at = end + 2;
	}
	return parts;
}

const CSS_IMPORT_RE = /@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]+))\s*\)|"([^"]*)"|'([^']*)')([^;\n]*);/gi;
const CSS_URL_RE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]+))\s*\)/gi;

async function inlineCssUrls(css: string, fromPath: string, ctx: BundleContext): Promise<string> {
	const parts = splitCssComments(css);
	const out: string[] = [];
	for (const part of parts) {
		if (part.isComment) {
			out.push(part.text);
			continue;
		}
		let cursor = 0;
		let rebuilt = "";
		CSS_URL_RE.lastIndex = 0;
		for (const match of part.text.matchAll(CSS_URL_RE)) {
			const idx = match.index!;
			const rawRef = match[1] ?? match[2] ?? match[3] ?? "";
			const resolved = resolveInsideWebFolder(fromPath, rawRef);
			let replacement = match[0];
			if (resolved.ok) {
				const dataUrl = await loadDataUrl(resolved.path, fromPath, ctx);
				replacement = dataUrl ? `url("${dataUrl}")` : 'url("data:,")';
			} else if (resolved.kind === "external") {
				addWarning(ctx, {
					message: `External asset ${resolved.ref} cannot be loaded. Pages in a repository folder have no network access.`,
					path: fromPath,
				});
				replacement = 'url("data:,")';
			} else if (resolved.kind === "outside") {
				addWarning(ctx, {
					message: `${resolved.ref} is outside this folder and cannot be loaded.`,
					path: fromPath,
				});
				replacement = 'url("data:,")';
			} else if (resolved.kind === "forbidden") {
				addWarning(ctx, {
					message: `${resolved.ref} is not allowed in a page preview.`,
					path: fromPath,
				});
				replacement = 'url("data:,")';
			}
			rebuilt += part.text.slice(cursor, idx) + replacement;
			cursor = idx + match[0].length;
		}
		rebuilt += part.text.slice(cursor);
		out.push(rebuilt);
	}
	return out.join("");
}

async function inlineCss(
	css: string,
	cssPath: string,
	visited: ReadonlySet<string>,
	depth: number,
	ctx: BundleContext,
): Promise<string> {
	const parts = splitCssComments(css);
	const afterImports: string[] = [];
	for (const part of parts) {
		if (part.isComment) {
			afterImports.push(part.text);
			continue;
		}
		let cursor = 0;
		let rebuilt = "";
		CSS_IMPORT_RE.lastIndex = 0;
		for (const match of part.text.matchAll(CSS_IMPORT_RE)) {
			const idx = match.index!;
			const rawRef = match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? "";
			const qualifier = (match[6] ?? "").trim();
			const resolved = resolveInsideWebFolder(cssPath, rawRef);
			let replacement = "";
			if (!resolved.ok) {
				if (resolved.kind === "external") {
					addWarning(ctx, {
						message: `External stylesheet ${resolved.ref} cannot be loaded. Pages in a repository folder have no network access.`,
						path: cssPath,
					});
				} else if (resolved.kind === "outside") {
					addWarning(ctx, {
						message: `${resolved.ref} is outside this folder and cannot be loaded.`,
						path: cssPath,
					});
				} else if (resolved.kind === "forbidden") {
					addWarning(ctx, {
						message: `${resolved.ref} is not allowed in a page preview.`,
						path: cssPath,
					});
				}
				replacement = "/* blocked @import */";
			} else if (!WEB_STYLE_EXT.test(resolved.path)) {
				addWarning(ctx, {
					message: `Stylesheet ${resolved.path} is not allowed in a page preview.`,
					path: cssPath,
				});
				replacement = "/* blocked @import */";
			} else if (visited.has(resolved.path)) {
				addWarning(ctx, {
					message: `Circular stylesheet @import detected for ${resolved.path}.`,
					path: cssPath,
				});
				replacement = "/* circular @import */";
			} else if (depth >= MAX_CSS_IMPORT_DEPTH) {
				addWarning(ctx, {
					message: `Stylesheet @import nesting exceeded ${MAX_CSS_IMPORT_DEPTH} levels at ${resolved.path}.`,
					path: cssPath,
				});
				replacement = "/* max @import depth */";
			} else if (ctx.importCount >= MAX_CSS_IMPORTS) {
				addWarning(ctx, {
					message: `Stylesheet @import limit (${MAX_CSS_IMPORTS}) exceeded at ${resolved.path}.`,
					path: cssPath,
				});
				replacement = "/* max @import count */";
			} else {
				ctx.importCount++;
				const imported = ctx.texts.get(resolved.path);
				if (imported === undefined) {
					const rejectedReason = ctx.rejected?.get(resolved.path);
					addWarning(ctx, {
						message:
							rejectedReason !== undefined
								? `Stylesheet ${resolved.path} ${ensurePeriod(rejectedReason)}`
								: `Stylesheet ${resolved.path} was not found in this folder.`,
						path: cssPath,
					});
					replacement = "/* missing stylesheet */";
				} else {
					const nextVisited = new Set(visited);
					nextVisited.add(resolved.path);
					const inlined = await inlineCss(imported, resolved.path, nextVisited, depth + 1, ctx);
					replacement = qualifier ? `@media ${qualifier} {\n${inlined}\n}` : inlined;
				}
			}
			rebuilt += part.text.slice(cursor, idx) + replacement;
			cursor = idx + match[0].length;
		}
		rebuilt += part.text.slice(cursor);
		afterImports.push(rebuilt);
	}
	return inlineCssUrls(afterImports.join(""), cssPath, ctx);
}

/** Parses HTML `srcset` into candidate `{ url, descriptor }` entries while tolerating commas inside `data:` URLs. */
function parseSrcset(value: string): { url: string; descriptor: string }[] {
	const entries: { url: string; descriptor: string }[] = [];
	let i = 0;
	const n = value.length;
	while (i < n) {
		while (i < n && /[\s,]/.test(value[i]!)) i++;
		if (i >= n) break;
		const urlStart = i;
		// If URL is a `data:` URL, consume up to whitespace (since `data:` contains a comma).
		if (/^data:/i.test(value.slice(i))) {
			while (i < n && !/\s/.test(value[i]!)) i++;
		} else {
			while (i < n && !/[\s,]/.test(value[i]!)) i++;
		}
		const url = value.slice(urlStart, i);
		while (i < n && /\s/.test(value[i]!)) i++;
		const descStart = i;
		while (i < n && value[i] !== ",") i++;
		const descriptor = value.slice(descStart, i).trim();
		if (url) entries.push({ url, descriptor });
		if (i < n && value[i] === ",") i++;
	}
	return entries;
}

async function rewriteSrcset(raw: string, entryPath: string, ctx: BundleContext): Promise<string> {
	const candidates = parseSrcset(raw);
	const out: string[] = [];
	for (const { url, descriptor } of candidates) {
		const resolved = resolveInsideWebFolder(entryPath, url);
		let nextUrl = url;
		if (resolved.ok) {
			const dataUrl = await loadDataUrl(resolved.path, entryPath, ctx);
			nextUrl = dataUrl ?? "data:,";
		} else if (resolved.kind === "external") {
			addWarning(ctx, {
				message: `External asset ${resolved.ref} cannot be loaded. Pages in a repository folder have no network access.`,
				path: entryPath,
			});
			nextUrl = "data:,";
		} else if (resolved.kind === "outside") {
			addWarning(ctx, {
				message: `${resolved.ref} is outside this folder and cannot be loaded.`,
				path: entryPath,
			});
			nextUrl = "data:,";
		} else if (resolved.kind === "forbidden") {
			addWarning(ctx, {
				message: `${resolved.ref} is not allowed in a page preview.`,
				path: entryPath,
			});
			nextUrl = "data:,";
		}
		out.push(descriptor ? `${nextUrl} ${descriptor}` : nextUrl);
	}
	return out.join(", ");
}

function getAttr(el: Element, name: string): string | undefined {
	return el.attrs.find((attr) => attr.name === name)?.value;
}

/** Strips a single attribute from a raw start tag slice, preserving all other attributes (including `data-pika-id`). */
function stripAttrFromStartTag(
	html: string,
	startTag: { startOffset: number; endOffset: number },
	attrLoc: { startOffset: number; endOffset: number } | undefined,
): string {
	const raw = html.slice(startTag.startOffset, startTag.endOffset);
	if (!attrLoc) return raw;
	const relStart = attrLoc.startOffset - startTag.startOffset;
	const relEnd = attrLoc.endOffset - startTag.startOffset;
	const before = raw.slice(0, relStart).replace(/[ \t\r\n]+$/, "");
	const after = raw.slice(relEnd);
	return before + (after.startsWith(">") || after.startsWith("/") ? after : ` ${after.trimStart()}`);
}

interface Edit {
	from: number;
	to: number;
	replacement: string;
}

/**
 * Bundles a web folder HTML document for confined preview:
 * inlines relative CSS (`<link rel="stylesheet">` + `@import` + `url()`), classic `<script src>` (when `!still`),
 * and relative images/media/icons into `data:` URLs while reporting every external, outside-folder,
 * unsupported ES module, missing, or oversized reference as a non-silent warning.
 */
export async function bundleWebFolderHtml(input: WebFolderBundleInput): Promise<WebFolderBundleResult> {
	const { html, entryPath, still, texts, rejected, readBinary } = input;
	const ctx: BundleContext = {
		texts,
		rejected,
		readBinary,
		maxAssetBytes: input.maxAssetBytes ?? DEFAULT_MAX_ASSET_BYTES,
		maxTotalBytes: input.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES,
		totalInlinedBytes: 0,
		importCount: 0,
		dataUrlCache: new Map(),
		warnings: [],
		seenWarnings: new Set(),
	};

	const root = parse(html, { sourceCodeLocationInfo: true });
	const elements: Element[] = [];
	const collect = (node: Node) => {
		if ("tagName" in node && (node as Element).sourceCodeLocation?.startTag) {
			elements.push(node as Element);
		}
		if ("content" in node && node.content) collect(node.content);
		if ("childNodes" in node) {
			for (const child of node.childNodes) collect(child);
		}
	};
	collect(root);

	const edits: Edit[] = [];

	for (const el of elements) {
		const loc = el.sourceCodeLocation!;
		const tag = el.tagName.toLowerCase();

		if (tag === "link") {
			const relTokens = (getAttr(el, "rel") ?? "")
				.toLowerCase()
				.split(/\s+/)
				.filter(Boolean);
			const href = getAttr(el, "href");
			if (relTokens.includes("stylesheet") && href !== undefined) {
				const resolved = resolveInsideWebFolder(entryPath, href);
				if (!resolved.ok) {
					if (resolved.kind === "external") {
						addWarning(ctx, {
							message: `External stylesheet ${resolved.ref} cannot be loaded. Pages in a repository folder have no network access.`,
							path: entryPath,
						});
						edits.push({ from: loc.startOffset, to: loc.endOffset, replacement: "" });
					} else if (resolved.kind === "outside") {
						addWarning(ctx, {
							message: `${resolved.ref} is outside this folder and cannot be loaded.`,
							path: entryPath,
						});
						edits.push({ from: loc.startOffset, to: loc.endOffset, replacement: "" });
					} else if (resolved.kind === "forbidden") {
						addWarning(ctx, {
							message: `${resolved.ref} is not allowed in a page preview.`,
							path: entryPath,
						});
						edits.push({ from: loc.startOffset, to: loc.endOffset, replacement: "" });
					}
				} else if (!WEB_STYLE_EXT.test(resolved.path)) {
					addWarning(ctx, {
						message: `Stylesheet ${resolved.path} is not allowed in a page preview.`,
						path: entryPath,
					});
					edits.push({ from: loc.startOffset, to: loc.endOffset, replacement: "" });
				} else {
					const css = texts.get(resolved.path);
					if (css === undefined) {
						const rejectedReason = ctx.rejected?.get(resolved.path);
						addWarning(ctx, {
							message:
								rejectedReason !== undefined
									? `Stylesheet ${resolved.path} ${ensurePeriod(rejectedReason)}`
									: `Stylesheet ${resolved.path} was not found in this folder.`,
							path: entryPath,
						});
						edits.push({ from: loc.startOffset, to: loc.endOffset, replacement: "" });
					} else {
						const inlined = escapeStyleClose(await inlineCss(css, resolved.path, new Set([resolved.path]), 0, ctx));
						const media = getAttr(el, "media");
						const mediaAttr = media ? ` media="${escapeAttr(media)}"` : "";
						edits.push({
							from: loc.startOffset,
							to: loc.endOffset,
							replacement: `<style data-pika-inlined="${escapeAttr(resolved.path)}"${mediaAttr}>${inlined}</style>`,
						});
					}
				}
				continue;
			}
			if ((relTokens.includes("icon") || relTokens.includes("apple-touch-icon")) && href !== undefined) {
				const hrefLoc = loc.attrs?.href;
				if (hrefLoc) {
					const resolved = resolveInsideWebFolder(entryPath, href);
					if (resolved.ok) {
						const dataUrl = await loadDataUrl(resolved.path, entryPath, ctx);
						edits.push({
							from: hrefLoc.startOffset,
							to: hrefLoc.endOffset,
							replacement: `href="${escapeAttr(dataUrl ?? "data:,")}"`,
						});
					} else if (resolved.kind === "external") {
						addWarning(ctx, {
							message: `External asset ${resolved.ref} cannot be loaded. Pages in a repository folder have no network access.`,
							path: entryPath,
						});
						edits.push({ from: hrefLoc.startOffset, to: hrefLoc.endOffset, replacement: 'href="data:,"' });
					} else if (resolved.kind === "outside") {
						addWarning(ctx, {
							message: `${resolved.ref} is outside this folder and cannot be loaded.`,
							path: entryPath,
						});
						edits.push({ from: hrefLoc.startOffset, to: hrefLoc.endOffset, replacement: 'href="data:,"' });
					} else if (resolved.kind === "forbidden") {
						addWarning(ctx, {
							message: `${resolved.ref} is not allowed in a page preview.`,
							path: entryPath,
						});
						edits.push({ from: hrefLoc.startOffset, to: hrefLoc.endOffset, replacement: 'href="data:,"' });
					}
				}
				continue;
			}
		}

		if (tag === "style" && loc.startTag && loc.endTag) {
			const inner = html.slice(loc.startTag.endOffset, loc.endTag.startOffset);
			const rewritten = escapeStyleClose(await inlineCss(inner, entryPath, new Set([entryPath]), 0, ctx));
			if (rewritten !== inner) {
				edits.push({ from: loc.startTag.endOffset, to: loc.endTag.startOffset, replacement: rewritten });
			}
			continue;
		}

		if (tag === "script") {
			const type = (getAttr(el, "type") ?? "").trim().toLowerCase();
			const src = getAttr(el, "src");
			if (type === "module") {
				addWarning(ctx, {
					message: `ES module script (${src || "inline"}) is not supported in the confined preview. Use a classic <script> instead.`,
					path: entryPath,
				});
				edits.push({ from: loc.startOffset, to: loc.endOffset, replacement: "" });
				continue;
			}
			if (still) {
				// Never inline scripts when running in still mode (`withoutConnections` strips them).
				continue;
			}
			if (src !== undefined) {
				const resolved = resolveInsideWebFolder(entryPath, src);
				if (!resolved.ok) {
					if (resolved.kind === "external") {
						addWarning(ctx, {
							message: `External script ${resolved.ref} cannot be loaded. Pages in a repository folder have no network access.`,
							path: entryPath,
						});
						edits.push({ from: loc.startOffset, to: loc.endOffset, replacement: "" });
					} else if (resolved.kind === "outside") {
						addWarning(ctx, {
							message: `${resolved.ref} is outside this folder and cannot be loaded.`,
							path: entryPath,
						});
						edits.push({ from: loc.startOffset, to: loc.endOffset, replacement: "" });
					} else if (resolved.kind === "forbidden") {
						addWarning(ctx, {
							message: `${resolved.ref} is not allowed in a page preview.`,
							path: entryPath,
						});
						edits.push({ from: loc.startOffset, to: loc.endOffset, replacement: "" });
					}
				} else if (!WEB_SCRIPT_EXT.test(resolved.path)) {
					addWarning(ctx, {
						message: `Script ${resolved.path} is not allowed in a page preview.`,
						path: entryPath,
					});
					edits.push({ from: loc.startOffset, to: loc.endOffset, replacement: "" });
				} else {
					const code = texts.get(resolved.path);
					if (code === undefined) {
						const rejectedReason = ctx.rejected?.get(resolved.path);
						addWarning(ctx, {
							message:
								rejectedReason !== undefined
									? `Script ${resolved.path} ${ensurePeriod(rejectedReason)}`
									: `Script ${resolved.path} was not found in this folder.`,
							path: entryPath,
						});
						edits.push({ from: loc.startOffset, to: loc.endOffset, replacement: "" });
					} else {
						if (ES_MODULE_SYNTAX_RE.test(code)) {
							addWarning(ctx, {
								message: `${resolved.path} uses ES module imports/exports, which are not supported in the confined preview.`,
								path: resolved.path,
							});
						}
						const startTagWithoutSrc = stripAttrFromStartTag(html, loc.startTag!, loc.attrs?.src);
						edits.push({
							from: loc.startOffset,
							to: loc.endOffset,
							replacement: `${startTagWithoutSrc}${escapeInlineScript(code)}</script>`,
						});
					}
				}
				continue;
			}
			// Inline classic script: warn on ES module syntax.
			if (loc.startTag && loc.endTag) {
				const inlineCode = html.slice(loc.startTag.endOffset, loc.endTag.startOffset);
				if (ES_MODULE_SYNTAX_RE.test(inlineCode)) {
					addWarning(ctx, {
						message: "Inline script uses ES module imports/exports, which are not supported in the confined preview.",
						path: entryPath,
					});
				}
			}
			continue;
		}

		// Rewrite media attributes (`src`, `poster`, `srcset`) and inline `style` URLs.
		const rewriteUrlAttr = async (attrName: string) => {
			const val = getAttr(el, attrName);
			const attrLoc = loc.attrs?.[attrName];
			if (val === undefined || !attrLoc) return;
			const resolved = resolveInsideWebFolder(entryPath, val);
			if (resolved.ok) {
				const dataUrl = await loadDataUrl(resolved.path, entryPath, ctx);
				edits.push({
					from: attrLoc.startOffset,
					to: attrLoc.endOffset,
					replacement: `${attrName}="${escapeAttr(dataUrl ?? "data:,")}"`,
				});
			} else if (resolved.kind === "external") {
				addWarning(ctx, {
					message: `External asset ${resolved.ref} cannot be loaded. Pages in a repository folder have no network access.`,
					path: entryPath,
				});
				edits.push({ from: attrLoc.startOffset, to: attrLoc.endOffset, replacement: `${attrName}="data:,"` });
			} else if (resolved.kind === "outside") {
				addWarning(ctx, {
					message: `${resolved.ref} is outside this folder and cannot be loaded.`,
					path: entryPath,
				});
				edits.push({ from: attrLoc.startOffset, to: attrLoc.endOffset, replacement: `${attrName}="data:,"` });
			} else if (resolved.kind === "forbidden") {
				addWarning(ctx, {
					message: `${resolved.ref} is not allowed in a page preview.`,
					path: entryPath,
				});
				edits.push({ from: attrLoc.startOffset, to: attrLoc.endOffset, replacement: `${attrName}="data:,"` });
			}
		};

		if (tag === "img" || tag === "source" || tag === "video" || tag === "audio") {
			await rewriteUrlAttr("src");
		}
		if (tag === "video") {
			await rewriteUrlAttr("poster");
		}
		if (tag === "img" || tag === "source") {
			const srcset = getAttr(el, "srcset");
			const srcsetLoc = loc.attrs?.srcset;
			if (srcset !== undefined && srcsetLoc) {
				const rewritten = await rewriteSrcset(srcset, entryPath, ctx);
				if (rewritten !== srcset) {
					edits.push({
						from: srcsetLoc.startOffset,
						to: srcsetLoc.endOffset,
						replacement: `srcset="${escapeAttr(rewritten)}"`,
					});
				}
			}
		}

		const styleAttr = getAttr(el, "style");
		const styleLoc = loc.attrs?.style;
		if (styleAttr !== undefined && styleLoc && /url\(/i.test(styleAttr)) {
			const rewritten = await inlineCssUrls(styleAttr, entryPath, ctx);
			if (rewritten !== styleAttr) {
				edits.push({
					from: styleLoc.startOffset,
					to: styleLoc.endOffset,
					replacement: `style="${escapeAttr(rewritten)}"`,
				});
			}
		}
	}

	let out = html;
	if (edits.length > 0) {
		edits.sort((a, b) => a.from - b.from || b.to - a.to);
		out = "";
		let cursor = 0;
		for (const edit of edits) {
			if (edit.from < cursor) continue;
			out += html.slice(cursor, edit.from) + edit.replacement;
			cursor = edit.to;
		}
		out += html.slice(cursor);
	}

	if (!still) {
		const dataMap: Record<string, [string, string]> = Object.create(null);
		const dataLimit = Math.min(MAX_DATA_TOTAL_BYTES, ctx.maxTotalBytes);
		let dataBytes = 0;
		let dataCount = 0;
		const sortedPaths = [...texts.keys()].sort();
		for (const relPath of sortedPaths) {
			if (dataCount >= MAX_DATA_FILES) break;
			if (!WEB_PAGE_DATA_EXT.test(relPath)) continue;
			if (ctx.rejected?.has(relPath)) continue;
			if (relPath.split("/").some((part) => part.startsWith(".") || part === "node_modules")) continue;
			const content = texts.get(relPath);
			if (content === undefined) continue;
			const byteLen = new TextEncoder().encode(content).byteLength;
			if (byteLen > MAX_DATA_FILE_BYTES) continue;
			if (dataBytes + byteLen > dataLimit) continue;
			dataMap[relPath] = [content, dataMimeOf(relPath)];
			dataBytes += byteLen;
			dataCount++;
		}
		const pageMap: Record<string, 1> = Object.create(null);
		if (input.pages) {
			for (const relPath of [...input.pages].sort()) {
				if (!/\.html?$/i.test(relPath)) continue;
				if (ctx.rejected?.has(relPath)) continue;
				if (relPath.split("/").some((part) => part.startsWith(".") || part === "node_modules")) continue;
				pageMap[relPath] = 1;
			}
		}
		const headScript = buildFolderHeadScript(entryPath, dataMap, pageMap, input.initialFragment);
		const doctype = /^\s*(?:<!--[\s\S]*?-->\s*)*<!doctype[^>]*>/i.exec(out)?.[0] ?? "";
		out = doctype + headScript + out.slice(doctype.length);
	}

	return { html: out, warnings: ctx.warnings };
}
