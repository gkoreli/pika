/**
 * Folder collection and on-demand git-ignored figure rescue for `latex.compileFolder`.
 *
 * Security boundary: the daemon process is unconfined while reading from `root`, so every path is
 * validated against `pathPolicy` and `realpath(root)`, opened with `O_NOFOLLOW | O_NONBLOCK`, capped
 * at `LATEX_LIMITS.fileBytes`, and copied into `$PIKA_NODE_HOME/latex/<doc>/blobs` (never hardlinked
 * or symlinked into `work`, and never writing anything into `root`).
 */
import { createHash } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { lstat, open, readdir, realpath, rename, stat, writeFile, type FileHandle } from "node:fs/promises";
import { join, sep } from "node:path";
import { LATEX_LIMITS, type LatexDiagnostic, type LatexFile, type LatexOverlay, type LatexSkippedFile } from "@pika/protocol/protocol";
import { execGit } from "../checkouts.ts";
import { NodeError } from "../errors.ts";
import { assertAllowedNodePath, isDeniedNodePath, type PathPolicyOptions } from "../store.ts";

const CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/;
const BUILD_OUTPUT_RE = /\.(?:aux|log|out|blg|toc|lof|lot|fls|fdb_latexmk|synctex\.gz)$/i;
const EPS_OR_PS_RE = /\.(?:eps|ps)$/i;
const TEXT_SOURCE_RE = /\.(?:tex|bib|sty|cls|bst|ltx)$/i;
const PRIORITY_SOURCE_RE = /\.(?:tex|bib|sty|cls|bst|bbl|ltx|def|cfg|clo)$/i;
const WALK_SKIP_DIRS = new Set([".git", "node_modules"]);
const WALK_MAX_DIRS = 10_000;
const WALK_MAX_ENTRIES = 50_000;
const RESCUE_EXTENSIONS = [".pdf", ".png", ".jpg", ".jpeg", ".tex", ".bib", ".sty", ".cls", ".bst", ".eps", ".ps"] as const;
const MAX_DIAGNOSTICS = 100;
const MAX_INDIVIDUAL_SKIP_DIAGNOSTICS = 25;

const REASON_OUTSIDE = "Points outside the document folder.";
const REASON_NOT_REGULAR = "Not a regular file.";
const REASON_FILE_TOO_LARGE = "Larger than 20 MB.";
const REASON_TOO_MANY_FILES = `More than ${LATEX_LIMITS.files} files in the document folder.`;
const REASON_FOLDER_TOO_LARGE = "Document folder is larger than 200 MB.";
const REASON_EPS = "EPS figures cannot be used here. Convert it to PDF.";
const REASON_FORBIDDEN_CONFIG = "Build configuration files are not used here.";

const utf8Fatal = new TextDecoder("utf-8", { fatal: true });

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

export function isSafeRelPath(path: string): boolean {
	if (path.length === 0 || path.length > 1_024) return false;
	if (path.startsWith("/") || path.includes("\\") || CONTROL_RE.test(path)) return false;
	return path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

export function isForbiddenConfigPath(relPath: string): boolean {
	const segments = relPath.split("/");
	if (segments.some((segment) => segment.toLowerCase() === ".git")) return true;
	const base = segments[segments.length - 1]!.toLowerCase();
	return base === "latexmkrc" || base === ".latexmkrc" || base === "texmf.cnf" || base.includes("shell_escape");
}

export function isBuildOutputPath(relPath: string, main: string, hasBib: boolean): boolean {
	if (BUILD_OUTPUT_RE.test(relPath)) return true;
	if (hasBib && /\.bbl$/i.test(relPath)) return true;
	const mainPdf = main.replace(/\.tex$/i, ".pdf").toLowerCase();
	return relPath.toLowerCase() === mainPdf;
}

export function isEpsOrPsPath(relPath: string): boolean {
	return EPS_OR_PS_RE.test(relPath);
}

function isStrictlyInside(realTarget: string, realRoot: string): boolean {
	const prefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
	return realTarget.startsWith(prefix);
}

/** Validates `root` against `pathPolicy`, resolves its canonical realpath, and verifies it is a directory. */
export async function validateFolderRoot(root: string, pathPolicy?: PathPolicyOptions): Promise<string> {
	if (pathPolicy) assertAllowedNodePath(root, pathPolicy);
	const realRoot = await realpath(root);
	if (pathPolicy) assertAllowedNodePath(realRoot, pathPolicy);
	const info = await stat(realRoot);
	if (!info.isDirectory()) throw new NodeError("not_a_directory", `${root} is not a directory`);
	return realRoot;
}

/**
 * Validates that every overlay path is safe, unique (case-insensitively), and resolves strictly inside
 * `realRoot` across all existing ancestors (rejecting symlink escapes or non-regular targets).
 */
export async function validateFolderOverlays(
	realRoot: string,
	overlays: readonly LatexOverlay[],
	pathPolicy?: PathPolicyOptions,
): Promise<Map<string, LatexOverlay>> {
	const map = new Map<string, LatexOverlay>();
	const seenLower = new Map<string, string>();
	for (const overlay of overlays) {
		if (!isSafeRelPath(overlay.path) || isForbiddenConfigPath(overlay.path)) {
			throw new NodeError("invalid", `invalid overlay path: ${overlay.path}`);
		}
		const lower = overlay.path.toLowerCase();
		if (seenLower.has(lower)) {
			throw new NodeError("invalid", `duplicate overlay path: ${overlay.path}`);
		}
		seenLower.set(lower, overlay.path);

		const segments = overlay.path.split("/");
		let cursor = realRoot;
		for (let i = 0; i < segments.length; i++) {
			const next = join(cursor, segments[i]!);
			let info;
			try {
				info = await lstat(next);
			} catch (error) {
				if (isMissing(error)) break;
				throw error;
			}
			const isLast = i === segments.length - 1;
			if (info.isSymbolicLink()) {
				let resolved: string;
				try {
					resolved = await realpath(next);
				} catch {
					throw new NodeError("outside_roots", `overlay path ${overlay.path} points through a broken symbolic link`);
				}
				if (!isStrictlyInside(resolved, realRoot)) {
					throw new NodeError("outside_roots", `overlay path ${overlay.path} escapes the document folder`);
				}
				if (pathPolicy && isDeniedNodePath(resolved, pathPolicy)) {
					throw new NodeError("permission_denied", `overlay path ${overlay.path} points to a protected path`);
				}
				const targetInfo = await stat(resolved);
				if (isLast && !targetInfo.isFile()) {
					throw new NodeError("invalid", `overlay path ${overlay.path} is not a regular file`);
				}
				if (!isLast && !targetInfo.isDirectory()) {
					throw new NodeError("not_a_directory", `overlay path ${overlay.path} has a non-directory ancestor`);
				}
				cursor = resolved;
			} else {
				if (isLast && !info.isFile()) {
					throw new NodeError("invalid", `overlay path ${overlay.path} is not a regular file`);
				}
				if (!isLast && !info.isDirectory()) {
					throw new NodeError("not_a_directory", `overlay path ${overlay.path} has a non-directory ancestor`);
				}
				if (pathPolicy && isDeniedNodePath(next, pathPolicy)) {
					throw new NodeError("permission_denied", `overlay path ${overlay.path} points to a protected path`);
				}
				cursor = next;
			}
		}
		map.set(overlay.path, overlay);
	}
	return map;
}

async function listFolderFiles(
	realRoot: string,
	pathPolicy?: PathPolicyOptions,
	signal?: AbortSignal,
): Promise<{ source: "git" | "walk"; paths: string[] }> {
	signal?.throwIfAborted();
	const gitListed = await execGit(["-C", realRoot, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
		timeout: 15_000,
		maxBuffer: 16 * 1024 * 1024,
	});
	signal?.throwIfAborted();
	if (gitListed.code === 0) {
		const raw = gitListed.stdout.toString("utf8");
		const unique = new Set<string>();
		for (const item of raw.split("\0")) {
			if (item.length > 0) unique.add(item);
		}
		return { source: "git", paths: [...unique] };
	}

	const paths: string[] = [];
	const queue = [""];
	let head = 0;
	let dirs = 0;
	while (head < queue.length && dirs < WALK_MAX_DIRS && paths.length < WALK_MAX_ENTRIES) {
		signal?.throwIfAborted();
		dirs++;
		const dir = queue[head++]!;
		const absDir = dir ? join(realRoot, dir) : realRoot;
		let entries;
		try {
			entries = await readdir(absDir, { withFileTypes: true });
		} catch {
			continue;
		}
		entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const entry of entries) {
			const rel = dir ? `${dir}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				if (WALK_SKIP_DIRS.has(entry.name)) continue;
				const nextAbs = join(realRoot, rel);
				if (pathPolicy && isDeniedNodePath(nextAbs, pathPolicy)) continue;
				queue.push(rel);
			} else {
				paths.push(rel);
				if (paths.length >= WALK_MAX_ENTRIES) break;
			}
		}
	}
	return { source: "walk", paths };
}

async function readCapped(handle: FileHandle, sizeHint: number, maxBytes: number): Promise<Buffer | "too_large"> {
	if (sizeHint > maxBytes) return "too_large";
	const chunks: Buffer[] = [];
	let total = 0;
	const chunkSize = Math.min(Math.max(sizeHint, 4_096), 256 * 1024);
	for (;;) {
		const buf = Buffer.allocUnsafe(Math.min(chunkSize, maxBytes - total + 1));
		const { bytesRead } = await handle.read(buf, 0, buf.length, null);
		if (bytesRead === 0) break;
		total += bytesRead;
		if (total > maxBytes) return "too_large";
		chunks.push(buf.subarray(0, bytesRead));
	}
	return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
}

export interface FolderCachedFile {
	dev: bigint;
	ino: bigint;
	size: number;
	mtimeNs: bigint;
	ctimeNs: bigint;
	hash: string;
	invalidUtf8: boolean;
}

const MAX_HASH_CACHE_ENTRIES = 5_000;

type DiskReadResult =
	| { ok: true; content: Buffer; realPath: string; stat: { dev: bigint; ino: bigint; size: number; mtimeNs: bigint; ctimeNs: bigint } }
	| { ok: true; cached: FolderCachedFile }
	| { ok: false; kind: "missing" | "directory" }
	| { ok: false; kind: "skipped"; reason: string };

async function readDiskFileSafe(
	realRoot: string,
	relPath: string,
	pathPolicy?: PathPolicyOptions,
	maxDocumentRemaining: number = LATEX_LIMITS.documentBytes,
	hashCache?: Map<string, FolderCachedFile>,
	blobsDir?: string,
): Promise<DiskReadResult> {
	const abs = join(realRoot, relPath);
	let linfo;
	try {
		linfo = await lstat(abs);
	} catch (error) {
		if (isMissing(error)) return { ok: false, kind: "missing" };
		return { ok: false, kind: "skipped", reason: REASON_NOT_REGULAR };
	}
	if (linfo.isDirectory()) return { ok: false, kind: "directory" };
	if (!linfo.isFile() && !linfo.isSymbolicLink()) {
		return { ok: false, kind: "skipped", reason: REASON_NOT_REGULAR };
	}
	let real: string;
	try {
		real = await realpath(abs);
	} catch {
		return { ok: false, kind: "skipped", reason: REASON_OUTSIDE };
	}
	if (!isStrictlyInside(real, realRoot)) {
		return { ok: false, kind: "skipped", reason: REASON_OUTSIDE };
	}
	if (pathPolicy && isDeniedNodePath(real, pathPolicy)) {
		return { ok: false, kind: "skipped", reason: REASON_OUTSIDE };
	}
	let handle: FileHandle;
	try {
		handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		if (isMissing(error)) return { ok: false, kind: "missing" };
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ELOOP") return { ok: false, kind: "skipped", reason: REASON_OUTSIDE };
		if (code === "EISDIR") return linfo.isSymbolicLink() ? { ok: false, kind: "skipped", reason: REASON_NOT_REGULAR } : { ok: false, kind: "directory" };
		return { ok: false, kind: "skipped", reason: REASON_NOT_REGULAR };
	}
	try {
		const info = await handle.stat({ bigint: true });
		if (info.isDirectory()) {
			return linfo.isSymbolicLink() ? { ok: false, kind: "skipped", reason: REASON_NOT_REGULAR } : { ok: false, kind: "directory" };
		}
		if (!info.isFile()) return { ok: false, kind: "skipped", reason: REASON_NOT_REGULAR };
		const size = Number(info.size);
		if (size > LATEX_LIMITS.fileBytes) return { ok: false, kind: "skipped", reason: REASON_FILE_TOO_LARGE };
		if (size > maxDocumentRemaining) return { ok: false, kind: "skipped", reason: REASON_FOLDER_TOO_LARGE };
		const cached = hashCache?.get(real);
		if (
			cached &&
			blobsDir &&
			cached.dev === info.dev &&
			cached.ino === info.ino &&
			cached.size === size &&
			cached.mtimeNs === info.mtimeNs &&
			cached.ctimeNs === info.ctimeNs &&
			existsSync(join(blobsDir, cached.hash))
		) {
			return { ok: true, cached };
		}
		const content = await readCapped(handle, size, Math.min(LATEX_LIMITS.fileBytes, maxDocumentRemaining));
		if (content === "too_large") {
			return {
				ok: false,
				kind: "skipped",
				reason: maxDocumentRemaining < LATEX_LIMITS.fileBytes ? REASON_FOLDER_TOO_LARGE : REASON_FILE_TOO_LARGE,
			};
		}
		return {
			ok: true,
			content,
			realPath: real,
			stat: { dev: info.dev, ino: info.ino, size: content.length, mtimeNs: info.mtimeNs, ctimeNs: info.ctimeNs },
		};
	} finally {
		await handle.close();
	}
}

async function storeBlob(blobsDir: string, content: Buffer): Promise<{ hash: string; size: number }> {
	const hash = sha256(content);
	const target = join(blobsDir, hash);
	if (!existsSync(target)) {
		const temporary = join(blobsDir, `.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
		await writeFile(temporary, content, { mode: 0o600 });
		await rename(temporary, target);
	}
	return { hash, size: content.length };
}

function checkUtf8Warning(relPath: string, content: Buffer, warnings: LatexDiagnostic[]): boolean {
	if (!TEXT_SOURCE_RE.test(relPath)) return false;
	try {
		utf8Fatal.decode(content);
		return false;
	} catch {
		warnings.push({
			severity: "warning",
			file: relPath,
			message: `${relPath} is not valid UTF-8.`,
			hints: ["Save the file as UTF-8 so all characters compile reliably."],
		});
		return true;
	}
}

export interface FolderCollectOptions {
	/** Canonical realpath of the document folder. */
	root: string;
	main: string;
	overlays?: readonly LatexOverlay[];
	blobsDir: string;
	pathPolicy?: PathPolicyOptions;
	/** Optional stat-keyed hash cache shared across compiles to skip re-reading unchanged files on disk. */
	hashCache?: Map<string, FolderCachedFile>;
	signal?: AbortSignal;
}

export interface FolderSnapshot {
	realRoot: string;
	source: "git" | "walk";
	files: LatexFile[];
	skipped: LatexSkippedFile[];
	rescued: string[];
	warnings: LatexDiagnostic[];
	hasBib: boolean;
	placedPaths: Set<string>;
	seenLower: Map<string, string>;
	totalBytes: number;
	skippedPaths: Set<string>;
}

function recordSkip(snapshot: FolderSnapshot, path: string, reason: string): void {
	if (snapshot.skippedPaths.has(path)) return;
	snapshot.skippedPaths.add(path);
	snapshot.skipped.push({ path, reason });
}

export async function collectFolder(options: FolderCollectOptions): Promise<FolderSnapshot> {
	const { root: realRoot, main, blobsDir, pathPolicy, hashCache, signal } = options;
	const overlays = options.overlays ?? [];
	const overlayMap = await validateFolderOverlays(realRoot, overlays, pathPolicy);
	const listed = await listFolderFiles(realRoot, pathPolicy, signal);

	const hasBib =
		listed.paths.some((path) => /\.bib$/i.test(path)) ||
		overlays.some((overlay) => /\.bib$/i.test(overlay.path));

	const snapshot: FolderSnapshot = {
		realRoot,
		source: listed.source,
		files: [],
		skipped: [],
		rescued: [],
		warnings: [],
		hasBib,
		placedPaths: new Set(),
		seenLower: new Map(),
		totalBytes: 0,
		skippedPaths: new Set(),
	};

	const rememberCache = (realPath: string, entry: FolderCachedFile): void => {
		if (!hashCache) return;
		if (hashCache.size >= MAX_HASH_CACHE_ENTRIES && !hashCache.has(realPath)) {
			const oldest = hashCache.keys().next().value;
			if (oldest !== undefined) hashCache.delete(oldest);
		}
		hashCache.set(realPath, entry);
	};

	const addHashed = (relPath: string, hash: string, size: number, invalidUtf8: boolean): boolean => {
		if (snapshot.files.length >= LATEX_LIMITS.files) {
			recordSkip(snapshot, relPath, REASON_TOO_MANY_FILES);
			return false;
		}
		if (size > LATEX_LIMITS.fileBytes) {
			recordSkip(snapshot, relPath, REASON_FILE_TOO_LARGE);
			return false;
		}
		if (snapshot.totalBytes + size > LATEX_LIMITS.documentBytes) {
			recordSkip(snapshot, relPath, REASON_FOLDER_TOO_LARGE);
			return false;
		}
		const lower = relPath.toLowerCase();
		const existing = snapshot.seenLower.get(lower);
		if (existing && existing !== relPath) {
			recordSkip(snapshot, relPath, `Its name differs from ${existing} only in upper and lower case.`);
			return false;
		}
		snapshot.files.push({ path: relPath, hash, size });
		snapshot.placedPaths.add(relPath);
		snapshot.seenLower.set(lower, relPath);
		snapshot.totalBytes += size;
		if (invalidUtf8 && TEXT_SOURCE_RE.test(relPath)) {
			snapshot.warnings.push({
				severity: "warning",
				file: relPath,
				message: `${relPath} is not valid UTF-8.`,
				hints: ["Save the file as UTF-8 so all characters compile reliably."],
			});
		}
		return true;
	};

	const addBytes = async (
		relPath: string,
		content: Buffer,
		fromDisk: boolean,
		cacheMeta?: { realPath: string; stat: { dev: bigint; ino: bigint; size: number; mtimeNs: bigint; ctimeNs: bigint } },
	): Promise<boolean> => {
		if (snapshot.files.length >= LATEX_LIMITS.files) {
			recordSkip(snapshot, relPath, REASON_TOO_MANY_FILES);
			return false;
		}
		if (content.length > LATEX_LIMITS.fileBytes) {
			recordSkip(snapshot, relPath, REASON_FILE_TOO_LARGE);
			return false;
		}
		if (snapshot.totalBytes + content.length > LATEX_LIMITS.documentBytes) {
			recordSkip(snapshot, relPath, REASON_FOLDER_TOO_LARGE);
			return false;
		}
		const lower = relPath.toLowerCase();
		const existing = snapshot.seenLower.get(lower);
		if (existing && existing !== relPath) {
			recordSkip(snapshot, relPath, `Its name differs from ${existing} only in upper and lower case.`);
			return false;
		}
		const { hash, size } = await storeBlob(blobsDir, content);
		snapshot.files.push({ path: relPath, hash, size });
		snapshot.placedPaths.add(relPath);
		snapshot.seenLower.set(lower, relPath);
		snapshot.totalBytes += size;
		const invalidUtf8 = fromDisk ? checkUtf8Warning(relPath, content, snapshot.warnings) : false;
		if (cacheMeta) {
			rememberCache(cacheMeta.realPath, { ...cacheMeta.stat, hash, invalidUtf8 });
		}
		return true;
	};

	const addDiskRead = async (relPath: string, read: Extract<DiskReadResult, { ok: true }>): Promise<boolean> => {
		if ("cached" in read) {
			return addHashed(relPath, read.cached.hash, read.cached.size, read.cached.invalidUtf8);
		}
		return addBytes(relPath, read.content, true, { realPath: read.realPath, stat: read.stat });
	};

	const addOverlay = async (overlay: LatexOverlay): Promise<void> => {
		const content = Buffer.from(overlay.text, "utf8");
		await addBytes(overlay.path, content, false);
	};

	const listedSet = new Set(listed.paths);

	// 1. Always process `main` first so file-count or size caps never drop the entry file.
	let mainError: NodeError | undefined;
	const mainOverlay = overlayMap.get(main);
	if (mainOverlay) {
		await addOverlay(mainOverlay);
	} else {
		const read = await readDiskFileSafe(realRoot, main, pathPolicy, LATEX_LIMITS.documentBytes, hashCache, blobsDir);
		if (read.ok) {
			const added = await addDiskRead(main, read);
			if (added && listed.source === "git" && !listedSet.has(main)) {
				snapshot.rescued.push(main);
			}
		} else if (read.kind === "skipped") {
			const code = read.reason === REASON_OUTSIDE ? "outside_roots" : read.reason === REASON_FILE_TOO_LARGE ? "too_large" : "invalid";
			mainError = new NodeError(code, `${main}: ${read.reason}`);
		} else {
			mainError = new NodeError("not_found", `main file ${main} was not found in the document folder`);
		}
	}
	if (mainError) throw mainError;

	// 2. Apply remaining overlays in deterministic order.
	const otherOverlays = [...overlayMap.values()]
		.filter((overlay) => overlay.path !== main)
		.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	for (const overlay of otherOverlays) {
		signal?.throwIfAborted();
		await addOverlay(overlay);
	}

	// 3. Process remaining listed disk files: LaTeX source files first, then everything else alphabetically.
	const remaining = listed.paths
		.filter((relPath) => relPath !== main && !overlayMap.has(relPath))
		.sort((a, b) => {
			const aPri = PRIORITY_SOURCE_RE.test(a) ? 0 : 1;
			const bPri = PRIORITY_SOURCE_RE.test(b) ? 0 : 1;
			if (aPri !== bPri) return aPri - bPri;
			return a < b ? -1 : a > b ? 1 : 0;
		});

	for (const relPath of remaining) {
		signal?.throwIfAborted();
		if (!isSafeRelPath(relPath)) continue;
		if (relPath.split("/").some((segment) => segment.toLowerCase() === ".git")) continue;
		if (isForbiddenConfigPath(relPath)) {
			recordSkip(snapshot, relPath, REASON_FORBIDDEN_CONFIG);
			continue;
		}
		if (isBuildOutputPath(relPath, main, hasBib)) continue;
		if (isEpsOrPsPath(relPath)) {
			recordSkip(snapshot, relPath, REASON_EPS);
			continue;
		}
		const lower = relPath.toLowerCase();
		const existing = snapshot.seenLower.get(lower);
		if (existing && existing !== relPath) {
			recordSkip(snapshot, relPath, `Its name differs from ${existing} only in upper and lower case.`);
			continue;
		}
		if (snapshot.files.length >= LATEX_LIMITS.files) {
			try {
				const linfo = await lstat(join(realRoot, relPath));
				if (linfo.isDirectory()) continue;
			} catch (error) {
				if (isMissing(error)) continue;
			}
			recordSkip(snapshot, relPath, REASON_TOO_MANY_FILES);
			continue;
		}
		const read = await readDiskFileSafe(realRoot, relPath, pathPolicy, LATEX_LIMITS.documentBytes - snapshot.totalBytes, hashCache, blobsDir);
		if (!read.ok) {
			if (read.kind === "skipped") recordSkip(snapshot, relPath, read.reason);
			continue;
		}
		await addDiskRead(relPath, read);
	}

	return snapshot;
}

// ------------------------------------------------------------------ On-demand rescue

const MISSING_FILE_PATTERNS: readonly RegExp[] = [
	/File [`']([^'`\r\n]+)' not found/g,
	/I can't find file [`']([^'`\r\n]+)'/g,
	/Unable to load picture or PDF file ['"]([^'"\r\n]+)['"]/g,
	/Cannot determine size of graphic in (?:'([^'\r\n]+)'|([^\s('"\r\n]+))/g,
	/I couldn't open (?:style|database) file ([^\r\n]+)/g,
	/^No file ([^\r\n]+?)\.$/gm,
];

/** Extracts missing file names reported by Tectonic, TeX, graphicx, or BibTeX. */
export function extractMissingFiles(output: string, log: string, bibLog: string): string[] {
	const unwrappedLog = log.replace(/^(.{79})\n/gm, "$1");
	const found = new Set<string>();
	for (const text of [output, unwrappedLog, bibLog]) {
		if (!text) continue;
		for (const pattern of MISSING_FILE_PATTERNS) {
			pattern.lastIndex = 0;
			for (const match of text.matchAll(pattern)) {
				const raw = (match[1] ?? match[2])?.trim();
				if (raw) found.add(raw);
			}
		}
	}
	return [...found];
}

/** Resolves `name` relative to `baseDir` (inside root), returning `undefined` if it escapes root or is unsafe. */
function resolveRelativeToRoot(baseDir: string, name: string): string | undefined {
	if (!name || name.startsWith("/") || name.includes("\\") || CONTROL_RE.test(name)) return undefined;
	const combined = baseDir ? `${baseDir}/${name}` : name;
	const parts: string[] = [];
	for (const part of combined.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") {
			if (parts.length === 0) return undefined;
			parts.pop();
		} else {
			parts.push(part);
		}
	}
	if (parts.length === 0) return undefined;
	const joined = parts.join("/");
	return isSafeRelPath(joined) ? joined : undefined;
}

export interface RescueOptions {
	main: string;
	blobsDir: string;
	pathPolicy?: PathPolicyOptions;
	output: string;
	log: string;
	bibLog: string;
	maxRescuedTotal: number;
}

export async function rescueMissingFiles(
	snapshot: FolderSnapshot,
	options: RescueOptions,
): Promise<{ added: LatexFile[]; rescuedPaths: string[] }> {
	const { main, blobsDir, pathPolicy, output, log, bibLog, maxRescuedTotal } = options;
	const missingNames = extractMissingFiles(output, log, bibLog);
	if (missingNames.length === 0) return { added: [], rescuedPaths: [] };

	const mainDir = main.includes("/") ? main.slice(0, main.lastIndexOf("/")) : "";
	const bases = mainDir ? [mainDir, ""] : [""];
	const added: LatexFile[] = [];
	const rescuedPaths: string[] = [];

	for (const rawName of missingNames) {
		if (snapshot.rescued.length >= maxRescuedTotal) break;

		const candidateBases: string[] = [];
		const seenBases = new Set<string>();
		for (const base of bases) {
			const resolved = resolveRelativeToRoot(base, rawName);
			if (resolved && !seenBases.has(resolved)) {
				seenBases.add(resolved);
				candidateBases.push(resolved);
			}
		}

		let handled = false;
		for (const relBase of candidateBases) {
			if (handled) break;
			const lowerBase = relBase.toLowerCase();
			const hasKnownExt = RESCUE_EXTENSIONS.some((ext) => lowerBase.endsWith(ext));
			const variants = hasKnownExt ? [relBase] : [relBase, ...RESCUE_EXTENSIONS.map((ext) => `${relBase}${ext}`)];

			for (const candidate of variants) {
				if (snapshot.placedPaths.has(candidate)) {
					// If the exact requested name is already placed, stop; if a guessed sibling extension
					// (e.g. `figures/chart.pdf` when `\input{figures/chart}` needs `figures/chart.tex`)
					// is already placed, keep scanning other extensions.
					if (candidate === relBase) {
						handled = true;
						break;
					}
					continue;
				}
				if (snapshot.skippedPaths.has(candidate)) continue;
				if (!isSafeRelPath(candidate) || isForbiddenConfigPath(candidate)) continue;
				if (isBuildOutputPath(candidate, main, snapshot.hasBib)) continue;

				const abs = join(snapshot.realRoot, candidate);
				let linfo;
				try {
					linfo = await lstat(abs);
				} catch (error) {
					if (isMissing(error)) continue;
					continue;
				}
				if (linfo.isDirectory()) continue;

				if (isEpsOrPsPath(candidate)) {
					recordSkip(snapshot, candidate, REASON_EPS);
					handled = true;
					break;
				}
				const lower = candidate.toLowerCase();
				const existing = snapshot.seenLower.get(lower);
				if (existing && existing !== candidate) {
					recordSkip(snapshot, candidate, `Its name differs from ${existing} only in upper and lower case.`);
					handled = true;
					break;
				}

				const read = await readDiskFileSafe(
					snapshot.realRoot,
					candidate,
					pathPolicy,
					LATEX_LIMITS.documentBytes - snapshot.totalBytes,
				);
				if (!read.ok) {
					if (read.kind === "skipped") {
						recordSkip(snapshot, candidate, read.reason);
						handled = true;
						break;
					}
					continue;
				}
				if ("cached" in read) continue;
				if (snapshot.files.length >= LATEX_LIMITS.files) {
					recordSkip(snapshot, candidate, REASON_TOO_MANY_FILES);
					handled = true;
					break;
				}
				if (snapshot.totalBytes + read.content.length > LATEX_LIMITS.documentBytes) {
					recordSkip(snapshot, candidate, REASON_FOLDER_TOO_LARGE);
					handled = true;
					break;
				}

				const { hash, size } = await storeBlob(blobsDir, read.content);
				const file: LatexFile = { path: candidate, hash, size };
				snapshot.files.push(file);
				snapshot.placedPaths.add(candidate);
				snapshot.seenLower.set(lower, candidate);
				snapshot.totalBytes += size;
				if (/\.bib$/i.test(candidate)) snapshot.hasBib = true;
				checkUtf8Warning(candidate, read.content, snapshot.warnings);
				snapshot.rescued.push(candidate);
				added.push(file);
				rescuedPaths.push(candidate);
				handled = true;
				break;
			}
		}
	}

	return { added, rescuedPaths };
}

/** Converts skipped folder entries and collector warnings into plain-English warning diagnostics. */
export function skippedDiagnostics(
	skipped: readonly LatexSkippedFile[],
	warnings: readonly LatexDiagnostic[],
): LatexDiagnostic[] {
	const out: LatexDiagnostic[] = [...warnings];
	let tooManyFiles = 0;
	const tooManyFilesSample: string[] = [];
	let folderTooLarge = 0;
	const folderTooLargeSample: string[] = [];
	const individual: LatexSkippedFile[] = [];

	for (const item of skipped) {
		if (item.reason === REASON_TOO_MANY_FILES) {
			tooManyFiles++;
			if (tooManyFilesSample.length < 3) tooManyFilesSample.push(item.path);
		} else if (item.reason === REASON_FOLDER_TOO_LARGE) {
			folderTooLarge++;
			if (folderTooLargeSample.length < 3) folderTooLargeSample.push(item.path);
		} else {
			individual.push(item);
		}
	}

	if (tooManyFiles > 0) {
		out.push({
			severity: "warning",
			message: `Skipped ${tooManyFiles} file${tooManyFiles === 1 ? "" : "s"}: more than ${LATEX_LIMITS.files} files in the document folder.`,
			hints: [`Included the first ${LATEX_LIMITS.files} files. Skipped e.g. ${tooManyFilesSample.join(", ")}.`],
		});
	}
	if (folderTooLarge > 0) {
		out.push({
			severity: "warning",
			message: `Skipped ${folderTooLarge} file${folderTooLarge === 1 ? "" : "s"}: document folder is larger than 200 MB.`,
			hints: [`Skipped e.g. ${folderTooLargeSample.join(", ")}.`],
		});
	}
	for (const item of individual.slice(0, MAX_INDIVIDUAL_SKIP_DIAGNOSTICS)) {
		out.push({
			severity: "warning",
			file: item.path,
			message: `${item.path} was skipped: ${item.reason}`,
			hints: [],
		});
	}
	if (individual.length > MAX_INDIVIDUAL_SKIP_DIAGNOSTICS) {
		const extra = individual.length - MAX_INDIVIDUAL_SKIP_DIAGNOSTICS;
		out.push({
			severity: "warning",
			message: `${extra} more file${extra === 1 ? "" : "s"} in the document folder were skipped.`,
			hints: [],
		});
	}
	return out;
}

/** Merges engine diagnostics with folder warnings, deduplicated and sorted with errors first. */
export function mergeDiagnostics(
	engineDiagnostics: readonly LatexDiagnostic[],
	extraWarnings: readonly LatexDiagnostic[],
): LatexDiagnostic[] {
	const seen = new Set<string>();
	const merged: LatexDiagnostic[] = [];
	for (const item of [...engineDiagnostics, ...extraWarnings]) {
		const key = `${item.severity}:${item.file}:${item.line}:${item.message}`;
		if (seen.has(key)) continue;
		seen.add(key);
		merged.push(item);
	}
	return merged.sort((a, b) => Number(a.severity === "warning") - Number(b.severity === "warning")).slice(0, MAX_DIAGNOSTICS);
}
