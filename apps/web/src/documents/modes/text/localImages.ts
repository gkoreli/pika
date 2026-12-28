/** Local repository images for Markdown files opened from a node: loaded over `fs.readBytes` and refreshed on disk changes. */
import type { DocumentSession } from "@pika/documents";
import { NodeRequestError } from "../../../nodes/channel";
import { LATEX_LIMITS } from "../../../nodes/contract";
import { baseName, dirName, joinPath, type NodeFiles, normalizePosixPath, within } from "../../../nodes/files";
import { svgViewBoxSize } from "./render";

export const LOCAL_IMAGE_MAX_BYTES = LATEX_LIMITS.fileBytes;

const MIME_BY_EXT: Readonly<Record<string, string>> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".avif": "image/avif",
	".bmp": "image/bmp",
	".ico": "image/x-icon",
	".svg": "image/svg+xml",
};

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

const LIMIT_OUTSIDE = "This picture is outside the repository.";
const LIMIT_PATH = "Only repository image paths can be shown.";
const LIMIT_TYPE = "Only PNG, JPEG, GIF, WebP, AVIF, BMP, ICO, and SVG images up to 20 MB can be shown.";
const LIMIT_SIZE = "Images larger than 20 MB cannot be shown.";
const NOT_FOUND = "Image not found in this repository.";
const OFFLINE = "Reconnect to the node to show this image.";
const OLD_NODE = "Update this node to show local images.";

export type LocalImageClassification =
	| { kind: "web" }
	| { kind: "blocked"; reason: string }
	| { kind: "local"; fromRoot: boolean; path: string };

export function classifyLocalImageSrc(rawSrc: string): LocalImageClassification {
	const trimmed = rawSrc.trim();
	if (!trimmed) return { kind: "web" };
	// Keep web URLs, data URLs, and cloud document asset schemes on the existing path.
	if (trimmed.startsWith("//") || SCHEME_RE.test(trimmed)) return { kind: "web" };
	if (CONTROL_CHAR_RE.test(trimmed) || trimmed.includes("\\")) return { kind: "blocked", reason: LIMIT_PATH };
	const pathOnly = trimmed.split(/[?#]/, 1)[0] ?? "";
	let decoded: string;
	try {
		decoded = decodeURIComponent(pathOnly);
	} catch {
		return { kind: "blocked", reason: LIMIT_PATH };
	}
	if (!decoded || CONTROL_CHAR_RE.test(decoded) || decoded.includes("\\")) {
		return { kind: "blocked", reason: LIMIT_PATH };
	}
	const fromRoot = decoded.startsWith("/");
	const path = fromRoot ? decoded.replace(/^\/+/, "") : decoded;
	if (!path) return { kind: "blocked", reason: LIMIT_PATH };
	return { kind: "local", fromRoot, path };
}

export interface LocalImageLocation {
	/** Directory of the Markdown file (or its Review copy). */
	dir: string;
	/** Confining repository or copy worktree root. */
	root: string;
}

export function resolveLocalImagePath(
	location: LocalImageLocation,
	target: { fromRoot: boolean; path: string },
): { fullPath: string; root: string; inside: boolean; mime?: string } {
	const root = normalizePosixPath(location.root);
	const base = target.fromRoot ? root : normalizePosixPath(location.dir);
	const fullPath = normalizePosixPath(joinPath(base, target.path));
	const inside = fullPath !== root && within(fullPath, root);
	if (!inside) return { fullPath, root, inside: false };
	if (target.path.endsWith("/")) return { fullPath, root, inside: true };
	const file = baseName(fullPath);
	const dot = file.lastIndexOf(".");
	const mime = dot > 0 ? MIME_BY_EXT[file.slice(dot).toLowerCase()] : undefined;
	return { fullPath, root, inside: true, ...(mime ? { mime } : {}) };
}

export interface LocalImageResolver {
	/**
	 * Handles a repository image for `image`, returning a cleanup function.
	 * Returns `undefined` for web/data URLs so the caller uses its standard URL path.
	 */
	bind(
		image: HTMLImageElement,
		src: string,
		callbacks: { onError: (reason: string) => void; onShow: () => void },
	): (() => void) | undefined;
	/** Re-resolves and reloads bound images (e.g. when the repository root arrives). */
	refresh?: () => void;
}

const resolvers = new WeakMap<DocumentSession, LocalImageResolver>();

export function bindLocalImages(session: DocumentSession, resolver: LocalImageResolver): void {
	resolvers.set(session, resolver);
}

export function localImagesOf(session: DocumentSession): LocalImageResolver | undefined {
	return resolvers.get(session);
}

function bytesEqual(a: Uint8Array | undefined, b: Uint8Array): boolean {
	if (!a || a.byteLength !== b.byteLength) return false;
	for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
	return true;
}

export function repoConfineRoot(filePath: string, root?: string): string {
	const file = normalizePosixPath(filePath);
	const candidate = root ? normalizePosixPath(root) : undefined;
	return candidate && within(file, candidate) ? candidate : dirName(file);
}

export function createFileImageResolver({
	getFiles,
	subscribe,
	locations,
}: {
	getFiles: () => NodeFiles | undefined;
	subscribe: (listener: () => void) => () => void;
	locations: () => readonly LocalImageLocation[];
}): LocalImageResolver {
	const refreshers = new Set<() => void>();
	return {
		refresh() {
			for (const run of refreshers) run();
		},
		bind(image, src, { onError, onShow }) {
			const classified = classifyLocalImageSrc(src);
			if (classified.kind === "web") return undefined;
			if (classified.kind === "blocked") {
				onError(classified.reason);
				return () => {};
			}
			let cancelled = false;
			let loadSeq = 0;
			let currentUrl: string | undefined;
			let currentBytes: Uint8Array | undefined;
			let timer: ReturnType<typeof setTimeout> | undefined;
			let watchedFiles: NodeFiles | undefined;
			let watchedKey = "";
			let watchStops: (() => void)[] = [];

			const revokeCurrent = () => {
				if (currentUrl) {
					URL.revokeObjectURL(currentUrl);
					currentUrl = undefined;
				}
				currentBytes = undefined;
			};

			const stopWatches = () => {
				for (const stop of watchStops) stop();
				watchStops = [];
				watchedFiles = undefined;
				watchedKey = "";
			};

			const load = async () => {
				const seq = ++loadSeq;
				const candidates: { fullPath: string; root: string; mime: string }[] = [];
				for (const location of locations()) {
					const resolved = resolveLocalImagePath(location, classified);
					if (!resolved.inside) {
						revokeCurrent();
						onError(LIMIT_OUTSIDE);
						return;
					}
					if (!resolved.mime) {
						revokeCurrent();
						onError(LIMIT_TYPE);
						return;
					}
					candidates.push({ fullPath: resolved.fullPath, root: resolved.root, mime: resolved.mime });
				}
				const files = getFiles();
				if (!files) {
					if (!currentUrl) onError(OFFLINE);
					return;
				}
				if (!files.canReadBytes) {
					revokeCurrent();
					onError(OLD_NODE);
					return;
				}
				let lastNotFound = false;
				for (const { fullPath, root, mime } of candidates) {
					try {
						const { bytes } = await files.readBytes(fullPath, { root, maxBytes: LOCAL_IMAGE_MAX_BYTES });
						if (cancelled || seq !== loadSeq) return;
						if (currentUrl && bytesEqual(currentBytes, bytes)) {
							onShow();
							return;
						}
						const nextUrl = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mime }));
						image.style.removeProperty("width");
						image.style.removeProperty("aspect-ratio");
						if (mime === "image/svg+xml") {
							const size = svgViewBoxSize(new TextDecoder().decode(bytes));
							if (size) {
								if (size.width !== undefined) image.style.width = `${size.width}px`;
								image.style.aspectRatio = size.aspect;
							}
						}
						const previousUrl = currentUrl;
						currentUrl = nextUrl;
						currentBytes = bytes;
						image.src = nextUrl;
						onShow();
						if (previousUrl) URL.revokeObjectURL(previousUrl);
						return;
					} catch (error) {
						if (cancelled || seq !== loadSeq) return;
						if (error instanceof NodeRequestError) {
							if (error.code === "not_found") {
								lastNotFound = true;
								continue;
							}
							revokeCurrent();
							if (error.code === "outside_roots" || error.code === "permission_denied") {
								onError(LIMIT_OUTSIDE);
								return;
							}
							if (error.code === "too_large") {
								onError(LIMIT_SIZE);
								return;
							}
							onError(error.message || "The image could not be loaded.");
							return;
						}
						revokeCurrent();
						onError(error instanceof Error ? error.message : String(error));
						return;
					}
				}
				if (cancelled || seq !== loadSeq) return;
				revokeCurrent();
				onError(lastNotFound ? NOT_FOUND : "The image could not be loaded.");
			};

			const scheduleLoad = () => {
				if (cancelled) return;
				clearTimeout(timer);
				timer = setTimeout(() => {
					timer = undefined;
					void load();
				}, 40);
			};

			const syncWatches = () => {
				const files = getFiles();
				const dirs = new Set<string>();
				for (const location of locations()) {
					const resolved = resolveLocalImagePath(location, classified);
					if (!resolved.inside || !resolved.mime) continue;
					dirs.add(dirName(resolved.fullPath));
					dirs.add(normalizePosixPath(location.dir));
				}
				const nextKey = [...dirs].sort().join("\0");
				if (files === watchedFiles && nextKey === watchedKey) return;
				stopWatches();
				if (!files || dirs.size === 0) return;
				watchedFiles = files;
				watchedKey = nextKey;
				for (const dir of dirs) {
					watchStops.push(files.watch(dir, () => scheduleLoad()).stop);
				}
				watchStops.push(
					files.channel.onEvent((event) => {
						if (event.type === "review.changed") scheduleLoad();
					}),
				);
			};

			const onRefresh = () => {
				syncWatches();
				scheduleLoad();
			};
			refreshers.add(onRefresh);

			const stopStore = subscribe(() => {
				const prev = watchedFiles;
				syncWatches();
				if (watchedFiles && watchedFiles !== prev) scheduleLoad();
			});

			syncWatches();
			void load();

			return () => {
				cancelled = true;
				clearTimeout(timer);
				refreshers.delete(onRefresh);
				stopStore();
				stopWatches();
				revokeCurrent();
			};
		},
	};
}
