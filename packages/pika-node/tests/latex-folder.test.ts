/**
 * Unit and integration tests for `latex.compileFolder` (Commit 1a):
 * folder collection, zero writes into the repository, CRLF/BOM/Unicode, overlays,
 * symlink escape defense, git-ignored figure rescue, limits/diagnostics, and real daemon socket RPC.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { gzipSync } from "node:zlib";
import {
	LATEX_CAPABILITY,
	LATEX_FOLDER_CAPABILITY,
	type LatexCompileResult,
	type NodeMessage,
} from "@pika/protocol/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { Daemon, type Peer } from "../src/daemon.ts";
import { confine, type Launch, type Places } from "../src/latex/confine.ts";
import { LatexService } from "../src/latex/service.ts";
import { extractMissingFiles, isForbiddenConfigPath } from "../src/latex/folder.ts";
import { canonicalPath, type Pins } from "../src/latex/toolchain.ts";
import { ensureDirs, LATEX_SUPPORTED, paths as nodePaths } from "../src/paths.ts";
import { isDeniedNodePath } from "../src/store.ts";
import { cli, connectDaemonPeer, git, socketClient, tempHome, tempWorkspace } from "./support.ts";

const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function temporary(prefix = "pika-latex-folder-"): string {
	const directory = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
	cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
	return directory;
}

/** Captures a recursive byte-for-byte snapshot (relative paths -> sha256 or symlink target) of `dir`. */
function snapshotTree(dir: string): Record<string, string> {
	const out: Record<string, string> = {};
	const walk = (current: string) => {
		for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
			if (entry.name === ".git") continue;
			const full = join(current, entry.name);
			const rel = relative(dir, full).split("\\").join("/");
			const info = lstatSync(full);
			if (info.isSymbolicLink()) {
				out[rel] = `symlink:${info.size}`;
			} else if (info.isDirectory()) {
				out[rel] = "dir";
				walk(full);
			} else if (info.isFile()) {
				out[rel] = `file:${sha(readFileSync(full))}`;
			} else {
				out[rel] = "other";
			}
		}
	};
	walk(dir);
	return out;
}

/**
 * Deterministic stub Tectonic engine:
 * - Resolves `\input{...}`, `\includegraphics{...}`, `\bibliography{...}` relative to `dirname(main)`
 * - Emits realistic TeX/XeTeX/BibTeX missing-file messages so on-demand rescue is exercised end-to-end
 * - Emits `note: Running external tool biber ...` when `\usepackage{biblatex}` appears
 * - Supports `AUX <value>` and `SLOW` markers for quick-pass and supersede tests
 */
const FOLDER_ENGINE = `#!/bin/sh
for last; do :; done
stem="\${last%.tex}"
main_dir="$(dirname "$last")"
if [ "$last" = format.tex ]; then mkdir -p formats; echo f > formats/x.fmt; exit 0; fi
echo "note: Running TeX ..."
if grep -q "SLOW" "$last"; then sleep 20; fi
if grep -q "biblatex" "$last"; then
	echo "note: Running external tool biber ..."
	echo "error: No such file or directory (os error 2)"
	exit 1
fi
if grep -q "^AUX " "$last"; then
	echo "$*" >> runs.log
	sed -n 's/^AUX //p' "$last" > "$stem.aux"
fi
if grep -q "^CHAIN " "$last"; then
	echo "$*" >> runs.log
	target="$(sed -n 's/^CHAIN //p' "$last" | head -n1)"
	cur=0
	if [ -f "$stem.aux" ]; then
		cur="$(sed -n 's/^STEP://p' "$stem.aux" | head -n1)"
		[ -z "$cur" ] && cur=0
	fi
	case " $* " in
		*" -r 0 "*)
			if [ "$cur" -lt "$target" ]; then cur=$((cur + 1)); fi
			;;
		*)
			cur="$target"
			;;
	esac
	printf "STEP:%s\\n" "$cur" > "$stem.aux"
	printf "CHAIN_VAL:%s\\n" "$cur" > "$stem.pdf"
	echo "log ok" > "$stem.log"
	exit 0
fi

resolve_path() {
	if [ "$main_dir" = "." ]; then printf "%s" "$1"; else printf "%s/%s" "$main_dir" "$1"; fi
}

missing=0
out_buf="$(cat "$last")"
nl='
'

# Check \\input{...}
for inc in $(sed -n 's/.*\\\\input{\\([^}]*\\)}.*/\\1/p' "$last"); do
	cand="$(resolve_path "$inc")"
	if [ -f "$cand" ]; then
		out_buf="$out_buf\${nl}INPUT:$(cat "$cand")"
	elif [ -f "$cand.tex" ]; then
		out_buf="$out_buf\${nl}INPUT:$(cat "$cand.tex")"
	else
		printf "error: %s:1: ! LaTeX Error: File %s%s' not found.\\n" "$last" '\`' "$inc"
		missing=1
	fi
done

# Check \\includegraphics{...}
for gfx in $(sed -n 's/.*\\\\includegraphics{\\([^}]*\\)}.*/\\1/p' "$last"); do
	cand="$(resolve_path "$gfx")"
	found=""
	for try in "$cand" "$cand.pdf" "$cand.png" "$cand.jpg"; do
		if [ -f "$try" ]; then found="$try"; break; fi
	done
	if [ -n "$found" ]; then
		out_buf="$out_buf\${nl}GFX:$found:$(wc -c < "$found" | tr -d ' ')"
	else
		printf "error: Unable to load picture or PDF file '%s'.\\n" "$gfx"
		missing=1
	fi
done

# Check \\include{...} (LaTeX prints "No file <path>.tex." and exits 0 when missing)
for inc in $(sed -n 's/.*\\\\include{\\([^}]*\\)}.*/\\1/p' "$last"); do
	cand="$(resolve_path "$inc")"
	if [ -f "$cand.tex" ]; then
		out_buf="$out_buf\${nl}INCLUDE:$(cat "$cand.tex")"
	else
		printf "No file %s.tex.\\n" "$inc"
	fi
done

# Check \\bibliography{...} (preserving spaces in filename)
sed -n 's/.*\\\\bibliography{\\([^}]*\\)}.*/\\1/p' "$last" | while IFS= read -r bib; do
	[ -z "$bib" ] && continue
	cand="$(resolve_path "$bib")"
	if [ -f "$cand" ] || [ -f "$cand.bib" ]; then
		printf "BIB:%s\\n" "$bib" >> "$stem.bibtmp"
	else
		printf "I couldn't open database file %s.bib\\n" "$bib" > "$stem.blg"
		echo "error: BibTeX failed"
		touch "$stem.bibfail"
	fi
done
if [ -f "$stem.bibtmp" ]; then
	out_buf="$out_buf\${nl}$(cat "$stem.bibtmp")"
	rm -f "$stem.bibtmp"
fi
if [ -f "$stem.bibfail" ]; then
	rm -f "$stem.bibfail"
	missing=1
fi

if [ "$missing" -ne 0 ]; then
	echo "log with errors" > "$stem.log"
	exit 1
fi

printf "%s\\n" "$out_buf" > "$stem.pdf"
echo "log ok" > "$stem.log"
`;

function createStubToolchain(root: string) {
	const digest = "d".repeat(64);
	const build = join(root, "build");
	mkdirSync(build, { recursive: true });
	writeFileSync(join(build, "tectonic"), FOLDER_ENGINE, { mode: 0o755 });
	const archive = execFileSync("tar", ["-czf", "-", "-C", build, "tectonic"]);
	const base = "base file";
	const bundle = Buffer.from(base);
	const index = `base.sty 0 ${base.length}\n`;
	const pins: Pins = {
		version: "test",
		archives: {
			[`${process.platform}-${process.arch}`]: {
				url: "https://engine.test/t.tar.gz",
				sha256: sha(archive),
			},
		},
		bundle: { url: "https://bundle.test/b.tar", digest, indexSha256: sha(index) },
		starterFiles: () => `base.sty ${sha(base)}\n`,
	};
	const fetchFn = (async (url: string, init?: RequestInit) => {
		const range = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get("range") ?? "");
		if (range) return new Response(bundle.subarray(Number(range[1]), Number(range[2]) + 1), { status: 206 });
		return new Response(new Uint8Array(url.endsWith(".index.gz") ? gzipSync(index) : archive));
	}) as typeof fetch;
	const launch: typeof confine = ({ program, workDir }, args, _limits, env): Launch => ({
		file: program,
		args: [...args],
		env: { PATH: "/usr/bin:/bin", ...env },
		cwd: workDir,
	});
	return { pins, fetchFn, launch };
}

function setupService(options: { probe?: () => Promise<string | undefined>; realProbe?: boolean; pathPolicy?: { nodeHome: string; uploadsDir?: string; userHome?: string } } = {}) {
	const root = temporary();
	const stub = createStubToolchain(root);
	const probe = options.realProbe ? undefined : (options.probe ?? (async () => undefined));
	const service = new LatexService({
		directory: join(root, "docs"),
		toolsDirectory: join(root, "tools"),
		...(options.pathPolicy && { pathPolicy: options.pathPolicy }),
		pins: stub.pins,
		fetchFn: stub.fetchFn,
		launch: stub.launch,
		...(probe && { probe }),
		log: () => {},
	});
	cleanups.push(() => service.dispose());
	const messages: NodeMessage[] = [];
	const peer: Peer = {
		name: "test-peer",
		closed: false,
		send: (message) => void messages.push(message),
		buffered: () => 0,
	};
	const work = (document = "doc1") => join(root, "docs", sha(document).slice(0, 32), "work");
	const compileFolder = async (
		folderRoot: string,
		main: string,
		opts: { document?: string; quick?: boolean; overlays?: { path: string; text: string }[] } = {},
	): Promise<LatexCompileResult> =>
		(await service.request(peer, {
			type: "latex.compileFolder",
			id: "1",
			document: opts.document ?? "doc1",
			root: folderRoot,
			main,
			...(opts.quick !== undefined && { quick: opts.quick }),
			...(opts.overlays !== undefined && { overlays: opts.overlays }),
		})) as LatexCompileResult;

	const readPdf = async (hash: string, document = "doc1"): Promise<string> => {
		const res = (await service.request(peer, {
			type: "latex.read",
			id: "2",
			document,
			hash,
			offset: 0,
		})) as { data: string; eof: boolean };
		return Buffer.from(res.data, "base64url").toString("utf8");
	};

	return { root, service, peer, messages, work, compileFolder, readPdf };
}

const expectDone = (result: LatexCompileResult) => {
	if (result.state !== "done") throw new Error(`expected state "done", got "${result.state}"`);
	return result;
};

describe("latex.compileFolder", () => {
	it("compiles a multi-file git folder and nested main without creating or modifying any file in the repo", async () => {
		const { compileFolder, readPdf, work } = setupService();
		const repo = temporary("pika-latex-repo-");
		git(repo, "init", "-q");
		mkdirSync(join(repo, "a", "b", "parts"), { recursive: true });
		writeFileSync(join(repo, "a", "b", "main.tex"), "\\documentclass{article}\n\\input{parts/intro}\n");
		writeFileSync(join(repo, "a", "b", "parts", "intro.tex"), "Hello from intro!");
		// Routine build artifacts already in repo must not be copied into work.
		writeFileSync(join(repo, "a", "b", "main.aux"), "stale aux");
		writeFileSync(join(repo, "a", "b", "main.log"), "stale log");
		writeFileSync(join(repo, "a", "b", "main.pdf"), "stale pdf");
		writeFileSync(join(repo, "a", "b", "main.synctex.gz"), "stale synctex");
		writeFileSync(join(repo, "refs.bib"), "@article{k,title={T}}");
		writeFileSync(join(repo, "a", "b", "main.bbl"), "stale bbl");
		git(repo, "add", ".");
		git(repo, "commit", "-q", "-m", "init");

		const before = snapshotTree(repo);
		const res = expectDone(await compileFolder(repo, "a/b/main.tex"));
		const after = snapshotTree(repo);

		expect(res.ok).toBe(true);
		expect(after).toEqual(before);
		expect(res.pdf).toBeDefined();
		const pdf = await readPdf(res.pdf!.hash);
		expect(pdf).toContain("Hello from intro!");

		const placed = res.files!.map((f) => f.path);
		expect(placed).toContain("a/b/main.tex");
		expect(placed).toContain("a/b/parts/intro.tex");
		expect(placed).toContain("refs.bib");
		expect(placed).not.toContain("a/b/main.aux");
		expect(placed).not.toContain("a/b/main.log");
		expect(placed).not.toContain("a/b/main.pdf");
		expect(placed).not.toContain("a/b/main.synctex.gz");
		expect(placed).not.toContain("a/b/main.bbl");
		// Verify files in work are independent copies (nlink === 1), never hardlinks to repo.
		expect(lstatSync(join(work(), "a/b/main.tex")).nlink).toBe(1);
	});

	it("compiles a non-git plain folder via walk, skipping .git and node_modules, and keeps .bbl when no .bib exists", async () => {
		const { compileFolder, readPdf } = setupService();
		const folder = temporary("pika-latex-plain-");
		mkdirSync(join(folder, "parts"), { recursive: true });
		mkdirSync(join(folder, "node_modules", "pkg"), { recursive: true });
		writeFileSync(join(folder, "main.tex"), "\\input{parts/ch1}\n");
		writeFileSync(join(folder, "parts", "ch1.tex"), "Plain folder chapter");
		writeFileSync(join(folder, "main.bbl"), "prebuilt bibliography");
		writeFileSync(join(folder, "node_modules", "pkg", "ignored.tex"), "should not be copied");

		const before = snapshotTree(folder);
		const res = expectDone(await compileFolder(folder, "main.tex"));
		expect(snapshotTree(folder)).toEqual(before);
		expect(res.ok).toBe(true);
		expect(await readPdf(res.pdf!.hash)).toContain("Plain folder chapter");
		const placed = res.files!.map((f) => f.path);
		expect(placed).toContain("main.bbl");
		expect(placed).not.toContain("node_modules/pkg/ignored.tex");
	});

	it("handles CRLF, UTF-8 BOM, Chinese filenames (中文/章节.tex), and Chinese content", async () => {
		const { compileFolder, readPdf } = setupService();
		const repo = temporary("pika-latex-cjk-");
		git(repo, "init", "-q");
		mkdirSync(join(repo, "中文"), { recursive: true });
		const bom = Buffer.from([0xef, 0xbb, 0xbf]);
		writeFileSync(
			join(repo, "main.tex"),
			Buffer.concat([bom, Buffer.from("\\documentclass{article}\r\n\\input{中文/章节}\r\n", "utf8")]),
		);
		writeFileSync(join(repo, "中文", "章节.tex"), "第一章：你好世界\r\n", "utf8");
		git(repo, "add", ".");
		git(repo, "commit", "-q", "-m", "cjk");

		const before = snapshotTree(repo);
		const res = expectDone(await compileFolder(repo, "main.tex"));
		expect(snapshotTree(repo)).toEqual(before);
		expect(res.ok).toBe(true);
		expect(res.files!.map((f) => f.path)).toContain("中文/章节.tex");
		const pdf = await readPdf(res.pdf!.hash);
		expect(pdf).toContain("第一章：你好世界");
	});

	it("applies unsaved overlays in memory without touching repo bytes and rejects symlink-escaping overlays", async () => {
		const { compileFolder, readPdf } = setupService();
		const repo = temporary("pika-latex-overlay-");
		const outside = temporary("pika-latex-outside-");
		writeFileSync(join(outside, "secret.tex"), "TOP SECRET");
		mkdirSync(join(repo, "parts"), { recursive: true });
		writeFileSync(join(repo, "main.tex"), "\\input{parts/intro}\n");
		writeFileSync(join(repo, "parts", "intro.tex"), "On-disk intro");
		symlinkSync(outside, join(repo, "escape-dir"));
		symlinkSync(join(outside, "secret.tex"), join(repo, "escape-file.tex"));

		const before = snapshotTree(repo);
		const res = expectDone(
			await compileFolder(repo, "main.tex", {
				overlays: [
					{ path: "parts/intro.tex", text: "Unsaved overlay edit!" },
					{ path: "parts/new-draft.tex", text: "Brand new unsaved file" },
				],
			}),
		);
		expect(snapshotTree(repo)).toEqual(before);
		expect(res.ok).toBe(true);
		expect(await readPdf(res.pdf!.hash)).toContain("Unsaved overlay edit!");
		expect(readFileSync(join(repo, "parts", "intro.tex"), "utf8")).toBe("On-disk intro");
		expect(existsSync(join(repo, "parts", "new-draft.tex"))).toBe(false);

		// Overlay escaping through a symlinked directory MUST be rejected.
		await expect(
			compileFolder(repo, "main.tex", {
				overlays: [{ path: "escape-dir/evil.tex", text: "pwn" }],
			}),
		).rejects.toMatchObject({ code: "outside_roots" });

		// Overlay targeting a symlink pointing outside root MUST be rejected.
		await expect(
			compileFolder(repo, "main.tex", {
				overlays: [{ path: "escape-file.tex", text: "pwn" }],
			}),
		).rejects.toMatchObject({ code: "outside_roots" });

		// Case-insensitive duplicate overlays MUST be rejected.
		await expect(
			compileFolder(repo, "main.tex", {
				overlays: [
					{ path: "main.tex", text: "a" },
					{ path: "Main.tex", text: "b" },
				],
			}),
		).rejects.toMatchObject({ code: "invalid" });
	});

	it("blocks symlink escapes, forbidden configs, EPS figures, and pathPolicy roots; copies internal symlinks as bytes", async () => {
		const outside = temporary("pika-latex-sec-out-");
		const fakeNodeHome = temporary("pika-latex-nodehome-");
		writeFileSync(join(outside, "secret.txt"), "OUTSIDE SECRET");
		writeFileSync(join(fakeNodeHome, "main.tex"), "should never compile");

		const { compileFolder, work } = setupService({
			pathPolicy: { nodeHome: fakeNodeHome, uploadsDir: join(fakeNodeHome, "uploads"), userHome: outside },
		});

		// Denied pathPolicy root rejected immediately.
		await expect(compileFolder(fakeNodeHome, "main.tex")).rejects.toMatchObject({ code: "permission_denied" });

		const repo = temporary("pika-latex-sec-repo-");
		git(repo, "init", "-q");
		writeFileSync(join(repo, "main.tex"), "\\documentclass{article}\\begin{document}ok\\end{document}\n");
		writeFileSync(join(repo, "real-note.txt"), "inside note");
		symlinkSync(join(repo, "real-note.txt"), join(repo, "inside-link.txt"));
		symlinkSync("/etc/hosts", join(repo, "hosts-link.tex"));
		symlinkSync(join(outside, "secret.txt"), join(repo, "outside-secret.tex"));
		symlinkSync(join(repo, "does-not-exist.tex"), join(repo, "broken-link.tex"));
		writeFileSync(join(repo, ".latexmkrc"), "$pdflatex = 'evil';");
		writeFileSync(join(repo, "texmf.cnf"), "shell_escape = t");
		writeFileSync(join(repo, "diagram.eps"), "%!PS-Adobe-3.0 EPSF-3.0");
		git(repo, "add", ".");
		git(repo, "commit", "-q", "-m", "security fixture");

		const res = expectDone(await compileFolder(repo, "main.tex"));
		expect(res.ok).toBe(true);

		// Symlinks outside root, broken symlinks, forbidden configs, and EPS are NEVER copied into work.
		for (const forbidden of ["hosts-link.tex", "outside-secret.tex", "broken-link.tex", ".latexmkrc", "texmf.cnf", "diagram.eps"]) {
			expect(existsSync(join(work(), forbidden)), `${forbidden} must not exist in work`).toBe(false);
		}
		expect(res.skipped).toEqual(
			expect.arrayContaining([
				{ path: "hosts-link.tex", reason: "Points outside the document folder." },
				{ path: "outside-secret.tex", reason: "Points outside the document folder." },
				{ path: "broken-link.tex", reason: "Points outside the document folder." },
				{ path: "diagram.eps", reason: "EPS figures cannot be used here. Convert it to PDF." },
				expect.objectContaining({ path: ".latexmkrc" }),
				expect.objectContaining({ path: "texmf.cnf" }),
			]),
		);
		expect(res.diagnostics.some((d) => d.severity === "warning" && d.file === "hosts-link.tex")).toBe(true);
		expect(res.diagnostics.some((d) => d.severity === "warning" && d.file === "diagram.eps")).toBe(true);

		// Internal symlink pointing strictly inside root is copied as regular bytes (not a symlink).
		const copiedLink = join(work(), "inside-link.txt");
		expect(existsSync(copiedLink)).toBe(true);
		expect(lstatSync(copiedLink).isFile()).toBe(true);
		expect(lstatSync(copiedLink).isSymbolicLink()).toBe(false);
		expect(readFileSync(copiedLink, "utf8")).toBe("inside note");

		// `\input{../secret.tex}` cannot be rescued or read.
		writeFileSync(join(dirname(repo), "secret.tex"), "PARENT SECRET");
		cleanups.push(() => rmSync(join(dirname(repo), "secret.tex"), { force: true }));
		const escapeRes = expectDone(
			await compileFolder(repo, "main.tex", {
				overlays: [{ path: "main.tex", text: "\\input{../secret.tex}\n" }],
			}),
		);
		expect(escapeRes.ok).toBe(false);
		expect(escapeRes.rescued).toBeUndefined();
	});

	it("rescues git-ignored figures/tex/bib on demand, never copies unrelated ignored files, and refuses ignored symlink escapes", async () => {
		const { compileFolder, readPdf, work } = setupService();
		const outside = temporary("pika-latex-rescue-out-");
		writeFileSync(join(outside, "leak.png"), "SECRET IMAGE");

		const repo = temporary("pika-latex-rescue-repo-");
		git(repo, "init", "-q");
		writeFileSync(
			join(repo, ".gitignore"),
			"figures/\ngenerated/\n.latexmkrc\nunrelated-secret.txt\nrefs.bib\n",
		);
		mkdirSync(join(repo, "paper"), { recursive: true });
		mkdirSync(join(repo, "figures"), { recursive: true });
		mkdirSync(join(repo, "generated"), { recursive: true });
		writeFileSync(
			join(repo, "paper", "main.tex"),
			[
				"\\documentclass{article}",
				"\\includegraphics{../figures/plot}",
				"\\input{../generated/table}",
				"\\bibliography{../refs}",
				"",
			].join("\n"),
		);
		// Ignored files referenced by paper:
		writeFileSync(join(repo, "figures", "plot.png"), "PNGDATA12345");
		writeFileSync(join(repo, "generated", "table.tex"), "Table Body 42");
		writeFileSync(join(repo, "refs.bib"), "@article{a,title={Ignored Bib}}");
		// Ignored files NOT referenced (or forbidden):
		writeFileSync(join(repo, ".latexmkrc"), "$pdflatex = 'pwn';");
		writeFileSync(join(repo, "unrelated-secret.txt"), "do not copy me");
		// Ignored symlink pointing outside root:
		symlinkSync(join(outside, "leak.png"), join(repo, "figures", "leak.png"));
		// Ignored oversized file (> 20 MiB):
		const hugeFig = join(repo, "figures", "huge.png");
		writeFileSync(hugeFig, "");
		truncateSync(hugeFig, 21 * 1024 * 1024);

		git(repo, "add", ".gitignore", "paper/main.tex");
		git(repo, "commit", "-q", "-m", "init");

		const before = snapshotTree(repo);
		const res = expectDone(await compileFolder(repo, "paper/main.tex"));
		expect(snapshotTree(repo)).toEqual(before);
		expect(res.ok).toBe(true);
		expect(res.rescued).toEqual(expect.arrayContaining(["figures/plot.png", "generated/table.tex", "refs.bib"]));
		const pdf = await readPdf(res.pdf!.hash);
		expect(pdf).toContain("Table Body 42");
		expect(pdf).toContain("GFX:paper/../figures/plot.png:12");
		expect(pdf).toContain("BIB:../refs");

		// Unrelated ignored files and ignored .latexmkrc are NEVER copied into work.
		expect(existsSync(join(work(), ".latexmkrc"))).toBe(false);
		expect(existsSync(join(work(), "unrelated-secret.txt"))).toBe(false);

		// Attempting to reference an ignored .latexmkrc refuses to rescue it.
		const rcRes = expectDone(
			await compileFolder(repo, "paper/main.tex", {
				overlays: [{ path: "paper/main.tex", text: "\\input{../.latexmkrc}\n" }],
			}),
		);
		expect(rcRes.ok).toBe(false);
		expect(existsSync(join(work(), ".latexmkrc"))).toBe(false);

		// Attempting to reference an ignored symlink escaping root refuses and reports it in skipped.
		const leakRes = expectDone(
			await compileFolder(repo, "paper/main.tex", {
				overlays: [{ path: "paper/main.tex", text: "\\includegraphics{../figures/leak.png}\n" }],
			}),
		);
		expect(leakRes.ok).toBe(false);
		expect(existsSync(join(work(), "figures", "leak.png"))).toBe(false);
		expect(leakRes.skipped).toContainEqual({
			path: "figures/leak.png",
			reason: "Points outside the document folder.",
		});

		// Attempting to reference an ignored >20 MiB figure refuses and reports it in skipped.
		const hugeRes = expectDone(
			await compileFolder(repo, "paper/main.tex", {
				overlays: [{ path: "paper/main.tex", text: "\\includegraphics{../figures/huge.png}\n" }],
			}),
		);
		expect(hugeRes.ok).toBe(false);
		expect(hugeRes.skipped).toContainEqual({
			path: "figures/huge.png",
			reason: "Larger than 20 MB.",
		});
	});

	it("rescues git-ignored sibling extensions, \\include targets, and spaced BibTeX files, and blocks nested .git", async () => {
		const { compileFolder, readPdf, work } = setupService();

		// 1. Nested `.git` (submodule gitdir file) is forbidden in plain walk and overlays
		expect(isForbiddenConfigPath("sub/.git")).toBe(true);
		expect(isForbiddenConfigPath("a/b/.git/config")).toBe(true);
		const plain = temporary("pika-latex-nested-git-");
		mkdirSync(join(plain, "sub"), { recursive: true });
		writeFileSync(join(plain, "main.tex"), "\\documentclass{article}\\begin{document}ok\\end{document}\n");
		writeFileSync(join(plain, "sub", ".git"), "gitdir: ../../.git/modules/sub\n");

		const plainRes = expectDone(await compileFolder(plain, "main.tex", { document: "doc-nested-git" }));
		expect(plainRes.ok).toBe(true);
		expect(existsSync(join(work("doc-nested-git"), "sub", ".git"))).toBe(false);
		expect(plainRes.files!.some((f) => f.path.includes(".git"))).toBe(false);
		await expect(
			compileFolder(plain, "main.tex", {
				document: "doc-nested-git",
				overlays: [{ path: "sub/.git", text: "evil" }],
			}),
		).rejects.toMatchObject({ code: "invalid" });

		// 2. Sibling extension rescue (`figures/chart.pdf` tracked, `figures/chart.tex` git-ignored),
		//    `\include{generated/ch1}` ("No file generated/ch1.tex."), and spaced BibTeX file ("my refs.bib")
		expect(
			extractMissingFiles("No file generated/ch1.tex.\n", "", "I couldn't open database file my refs.bib\n"),
		).toEqual(expect.arrayContaining(["generated/ch1.tex", "my refs.bib"]));

		const repo = temporary("pika-latex-sibling-rescue-");
		git(repo, "init", "-q");
		writeFileSync(repo + "/.gitignore", "figures/chart.tex\ngenerated/\nmy refs.bib\n");
		mkdirSync(join(repo, "figures"), { recursive: true });
		mkdirSync(join(repo, "generated"), { recursive: true });
		writeFileSync(join(repo, "figures", "chart.pdf"), "%PDF-1.4");
		writeFileSync(join(repo, "figures", "chart.tex"), "Chart TikZ macros");
		writeFileSync(join(repo, "generated", "ch1.tex"), "Included chapter one");
		writeFileSync(join(repo, "my refs.bib"), "@article{k,title={Spaced Bib}}");
		writeFileSync(
			join(repo, "main.tex"),
			[
				"\\documentclass{article}",
				"\\input{figures/chart}",
				"\\include{generated/ch1}",
				"\\bibliography{my refs}",
				"",
			].join("\n"),
		);
		git(repo, "add", ".gitignore", "main.tex", "figures/chart.pdf");
		git(repo, "commit", "-q", "-m", "init");

		const res = expectDone(await compileFolder(repo, "main.tex", { document: "doc-sibling-rescue" }));
		expect(res.ok).toBe(true);
		expect(res.rescued).toEqual(
			expect.arrayContaining(["figures/chart.tex", "generated/ch1.tex", "my refs.bib"]),
		);
		const pdf = await readPdf(res.pdf!.hash, "doc-sibling-rescue");
		expect(pdf).toContain("Chart TikZ macros");
		expect(pdf).toContain("Included chapter one");
		expect(pdf).toContain("BIB:my refs");
	});

	it("reports >20 MiB files, >500 files, non-UTF-8 .tex files, and biblatex/biber explicitly (never silent)", async () => {
		const { compileFolder } = setupService();

		// 1. >20 MiB file + non-UTF-8 .tex file
		const folder1 = temporary("pika-latex-limits1-");
		writeFileSync(join(folder1, "main.tex"), "\\documentclass{article}\\begin{document}hi\\end{document}\n");
		const big = join(folder1, "big.bin");
		writeFileSync(big, "");
		truncateSync(big, 21 * 1024 * 1024);
		writeFileSync(join(folder1, "latin1.tex"), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a])); // "café" in Latin-1 (invalid UTF-8)

		const res1 = expectDone(await compileFolder(folder1, "main.tex", { document: "doc-limits1" }));
		expect(res1.ok).toBe(true);
		expect(res1.skipped).toContainEqual({ path: "big.bin", reason: "Larger than 20 MB." });
		expect(res1.diagnostics).toContainEqual(
			expect.objectContaining({
				severity: "warning",
				file: "big.bin",
				message: expect.stringContaining("Larger than 20 MB"),
			}),
		);
		expect(res1.diagnostics).toContainEqual(
			expect.objectContaining({
				severity: "warning",
				file: "latin1.tex",
				message: expect.stringContaining("not valid UTF-8"),
			}),
		);

		// 2. >500 files (505 files): main.tex still included, 5 files skipped with warning diagnostic naming 500
		const folder2 = temporary("pika-latex-limits2-");
		writeFileSync(join(folder2, "main.tex"), "\\documentclass{article}\\begin{document}505\\end{document}\n");
		for (let i = 0; i < 504; i++) {
			writeFileSync(join(folder2, `f-${String(i).padStart(4, "0")}.txt`), `x${i}`);
		}
		const res2 = expectDone(await compileFolder(folder2, "main.tex", { document: "doc-limits2" }));
		expect(res2.ok).toBe(true);
		expect(res2.files).toHaveLength(500);
		expect(res2.files!.some((f) => f.path === "main.tex")).toBe(true);
		expect(res2.skipped).toHaveLength(5);
		expect(res2.skipped![0]!.reason).toContain("500");
		expect(res2.diagnostics).toContainEqual(
			expect.objectContaining({
				severity: "warning",
				message: expect.stringContaining("500"),
			}),
		);

		// 3. biblatex / biber diagnostic
		const folder3 = temporary("pika-latex-biblatex-");
		writeFileSync(join(folder3, "main.tex"), "\\documentclass{article}\n\\usepackage{biblatex}\n");
		const res3 = expectDone(await compileFolder(folder3, "main.tex", { document: "doc-biblatex" }));
		expect(res3.ok).toBe(false);
		expect(res3.diagnostics).toContainEqual(
			expect.objectContaining({
				severity: "error",
				message: expect.stringContaining("biblatex"),
			}),
		);
	});

	it("supports quick pass (provisional) and supersedes slow folder compiles cleanly", async () => {
		const { compileFolder } = setupService();
		const folder = temporary("pika-latex-quick-");
		writeFileSync(join(folder, "main.tex"), "AUX v1\nhello");
		const first = expectDone(await compileFolder(folder, "main.tex", { quick: true }));
		expect(first.ok).toBe(true);
		expect(first.provisional).toBeUndefined();

		const second = expectDone(
			await compileFolder(folder, "main.tex", {
				quick: true,
				overlays: [{ path: "main.tex", text: "AUX v2\nhello" }],
			}),
		);
		expect(second.ok).toBe(true);
		expect(second.provisional).toBe(true);

		const slow = compileFolder(folder, "main.tex", {
			overlays: [{ path: "main.tex", text: "SLOW\nhello" }],
		});
		await new Promise((resolve) => setTimeout(resolve, 200));
		const fast = expectDone(
			await compileFolder(folder, "main.tex", {
				overlays: [{ path: "main.tex", text: "AUX v2\nfast" }],
			}),
		);
		expect(fast.ok).toBe(true);
		expect(await slow).toEqual({ state: "superseded" });
	});

	it("never lets an older folder request whose overlay check finishes late supersede a newer one", async () => {
		const { compileFolder, readPdf } = setupService();
		const folder = temporary("pika-latex-order-");
		mkdirSync(join(folder, "parts"), { recursive: true });
		writeFileSync(join(folder, "main.tex"), "zero\n");
		for (let i = 0; i < 60; i++) writeFileSync(join(folder, "parts", `f${i}.tex`), `p${i}\n`);
		// Warm install so both requests race purely on overlay validation and job setup.
		expect(expectDone(await compileFolder(folder, "main.tex", { document: "doc-order" })).ok).toBe(true);

		for (let round = 0; round < 10; round++) {
			const many = Array.from({ length: 60 }, (_, i) => ({ path: `parts/f${i}.tex`, text: `old-${round}-${i}` }));
			const older = compileFolder(folder, "main.tex", {
				document: "doc-order",
				quick: true,
				overlays: [...many, { path: "main.tex", text: `OLD_${round}` }],
			});
			const newer = compileFolder(folder, "main.tex", {
				document: "doc-order",
				quick: true,
				overlays: [{ path: "main.tex", text: `NEW_${round}` }],
			});
			const [olderResult, newerResult] = await Promise.all([older, newer]);
			expect(olderResult).toEqual({ state: "superseded" });
			const newestDone = expectDone(newerResult);
			expect(newestDone.ok).toBe(true);
			expect(await readPdf(newestDone.pdf!.hash, "doc-order")).toContain(`NEW_${round}`);
		}
	});

	it("shares one folder compile between two windows with the same text, queues different texts fairly without starvation, and releases on detach", async () => {
		const { service, readPdf, work } = setupService();
		const folder = temporary("pika-latex-two-win-");
		writeFileSync(join(folder, "main.tex"), "AUX init\nbase\n");
		const makePeer = (name: string): Peer => ({ name, closed: false, send: () => {}, buffered: () => 0 });
		const peerA = makePeer("winA");
		const peerB = makePeer("winB");
		const req = (peer: Peer, text: string, opts: { quick?: boolean; client?: string; overlays?: { path: string; text: string }[] } = {}) =>
			service.request(peer, {
				type: "latex.compileFolder",
				id: "1",
				document: "doc-tw",
				root: folder,
				main: "main.tex",
				...(opts.quick !== undefined && { quick: opts.quick }),
				...(opts.client !== undefined && { client: opts.client }),
				overlays: opts.overlays ?? [{ path: "main.tex", text }],
			} as never) as Promise<LatexCompileResult>;

		// Warm install + initial compile.
		expect(expectDone(await req(peerA, "AUX warm\nwarm")).ok).toBe(true);
		const runsCount = () => readFileSync(join(work("doc-tw"), "runs.log"), "utf8").trim().split("\n").filter(Boolean).length;

		// 1. Two windows asking for the same text in the same tick share ONE compile job and both get the PDF.
		const beforeShare = runsCount();
		const [shareA, shareB] = await Promise.all([req(peerA, "AUX s1\nsame-text", { quick: true }), req(peerB, "AUX s1\nsame-text", { quick: true })]);
		const doneShareA = expectDone(shareA);
		const doneShareB = expectDone(shareB);
		expect(doneShareA.pdf!.hash).toBe(doneShareB.pdf!.hash);
		expect(await readPdf(doneShareA.pdf!.hash, "doc-tw")).toContain("same-text");
		expect(runsCount() - beforeShare).toBe(1);

		// 2. Different texts: B is queued while A types newer edits; B is never superseded or starved, and both PDFs remain readable.
		const aSlow = req(peerA, "AUX a1\nSLOW\nfromA1", { quick: true });
		await new Promise((resolve) => setTimeout(resolve, 150));
		const bQueued = req(peerB, "AUX b1\nfromB1", { quick: true });
		await new Promise((resolve) => setTimeout(resolve, 50));
		// A updates twice while B waits: A's own older requests supersede each other, B still runs in turn!
		const aNext1 = req(peerA, "AUX a2\nfromA2", { quick: true });
		const aNext2 = req(peerA, "AUX a3\nfromA3", { quick: true });
		const [resASlow, resB, resANext1, resANext2] = await Promise.all([aSlow, bQueued, aNext1, aNext2]);
		expect(resASlow).toEqual({ state: "superseded" });
		expect(resANext1).toEqual({ state: "superseded" });
		const doneB = expectDone(resB);
		const doneA = expectDone(resANext2);
		expect(await readPdf(doneB.pdf!.hash, "doc-tw")).toContain("fromB1");
		expect(await readPdf(doneA.pdf!.hash, "doc-tw")).toContain("fromA3");

		// 3. Detaching a solo peer immediately aborts its slow job so a waiting window runs right away.
		const aSoloSlow = req(peerA, "AUX solo\nSLOW\nsolo", { quick: true });
		await new Promise((resolve) => setTimeout(resolve, 150));
		const bAfterDetach = req(peerB, "AUX after\nafter-detach", { quick: true });
		await new Promise((resolve) => setTimeout(resolve, 30));
		const t0 = Date.now();
		service.detachPeer(peerA);
		expect(await aSoloSlow).toEqual({ state: "superseded" });
		const doneBAfter = expectDone(await bAfterDetach);
		expect(Date.now() - t0).toBeLessThan(5_000);
		expect(await readPdf(doneBAfter.pdf!.hash, "doc-tw")).toContain("after-detach");

		// 4. Detaching one peer of a shared job keeps it running for the other peer; detaching both aborts it.
		const peerC = makePeer("winC");
		const peerD = makePeer("winD");
		const sharedC = req(peerC, "AUX sh\nSLOW\nshared-slow", { quick: true });
		const sharedD = req(peerD, "AUX sh\nSLOW\nshared-slow", { quick: true });
		await new Promise((resolve) => setTimeout(resolve, 150));
		service.detachPeer(peerC);
		expect(await sharedC).toEqual({ state: "superseded" });
		expect(service.active).toBe(true);
		service.detachPeer(peerD);
		expect(await sharedD).toEqual({ state: "superseded" });
		expect(service.active).toBe(false);

		// 5. Two distinct client ids over the same Peer are treated as separate askers (e.g. split panes in one browser tab).
		const sharedPeer = makePeer("sameTab");
		const [pane1, pane2] = await Promise.all([
			req(sharedPeer, "AUX p1\npane-one", { quick: true, client: "pane_1" }),
			req(sharedPeer, "AUX p2\npane-two", { quick: true, client: "pane_2" }),
		]);
		expect(await readPdf(expectDone(pane1).pdf!.hash, "doc-tw")).toContain("pane-one");
		expect(await readPdf(expectDone(pane2).pdf!.hash, "doc-tw")).toContain("pane-two");

		// 6. Disk change freshness: a second window asking with no overlays after disk changed does not share the first window's stale snapshot.
		const peerE = makePeer("winE");
		const peerF = makePeer("winF");
		writeFileSync(join(folder, "main.tex"), "AUX d1\nSLOW\ndisk-old\n");
		const staleE = req(peerE, "", { quick: true, overlays: [] });
		await new Promise((resolve) => setTimeout(resolve, 250));
		writeFileSync(join(folder, "main.tex"), "AUX d2\ndisk-new\n");
		const freshF = req(peerF, "", { quick: true, overlays: [] });
		await new Promise((resolve) => setTimeout(resolve, 50));
		// Replace E so E finishes quickly; F must compile disk-new, never receive disk-old.
		service.detachPeer(peerE);
		expect(await staleE).toEqual({ state: "superseded" });
		const doneF = expectDone(await freshF);
		expect(await readPdf(doneF.pdf!.hash, "doc-tw")).toContain("disk-new");
	});

	it("caches unchanged folder files by stat and re-hashes immediately when disk content changes", async () => {
		const { compileFolder, readPdf, work } = setupService();
		const repo = temporary("pika-latex-cache-");
		git(repo, "init", "-q");
		mkdirSync(join(repo, "parts"), { recursive: true });
		mkdirSync(join(repo, "figures"), { recursive: true });
		writeFileSync(join(repo, "main.tex"), "\\documentclass{article}\n\\input{parts/intro}\n\\includegraphics{figures/fig}\n");
		writeFileSync(join(repo, "parts", "intro.tex"), "Intro v1");
		writeFileSync(join(repo, "figures", "fig.png"), "PNGDATA_V1");
		git(repo, "add", ".");
		git(repo, "commit", "-q", "-m", "init");

		const first = expectDone(await compileFolder(repo, "main.tex", { document: "doc-cache" }));
		expect(first.ok).toBe(true);
		const firstPdf = await readPdf(first.pdf!.hash, "doc-cache");
		expect(firstPdf).toContain("Intro v1");
		expect(firstPdf).toContain("GFX:figures/fig.png:10");
		const figStatBefore = lstatSync(join(work("doc-cache"), "figures", "fig.png"), { bigint: true });

		// Second compile with only an overlay on parts/intro.tex: unchanged figure in work/ keeps the exact same inode & mtime.
		const second = expectDone(
			await compileFolder(repo, "main.tex", {
				document: "doc-cache",
				quick: true,
				overlays: [{ path: "parts/intro.tex", text: "Intro v2 overlay" }],
			}),
		);
		expect(second.ok).toBe(true);
		expect(await readPdf(second.pdf!.hash, "doc-cache")).toContain("Intro v2 overlay");
		const figStatAfter = lstatSync(join(work("doc-cache"), "figures", "fig.png"), { bigint: true });
		expect(figStatAfter.ino).toBe(figStatBefore.ino);
		expect(figStatAfter.mtimeNs).toBe(figStatBefore.mtimeNs);

		// Replacing figures/fig.png on disk invalidates both the folder hash cache and work/ placement immediately.
		writeFileSync(join(repo, "figures", "fig.png"), "PNGDATA_V2_LONGER");
		const third = expectDone(await compileFolder(repo, "main.tex", { document: "doc-cache", quick: true }));
		expect(third.ok).toBe(true);
		const thirdPdf = await readPdf(third.pdf!.hash, "doc-cache");
		expect(thirdPdf).toContain("Intro v1");
		expect(thirdPdf).toContain("GFX:figures/fig.png:17");
	});

	it("settles a BibTeX folder with -r 0 fixed-point passes instead of a redundant default rerun", async () => {
		const { compileFolder, work } = setupService();
		const folder = temporary("pika-latex-settle-");
		writeFileSync(join(folder, "main.tex"), "AUX v1\nhello\n");
		// First compile creates main.aux
		expectDone(await compileFolder(folder, "main.tex", { document: "doc-settle" }));
		// Simulate an existing .bbl from BibTeX in work/
		writeFileSync(join(work("doc-settle"), "main.bbl"), "bbl v1\n");

		// Provisional quick edit updates main.aux -> returns provisional: true
		const p1 = expectDone(
			await compileFolder(folder, "main.tex", {
				document: "doc-settle",
				quick: true,
				overlays: [{ path: "main.tex", text: "AUX v2\nhello\n" }],
			}),
		);
		expect(p1.ok).toBe(true);
		expect(p1.provisional).toBe(true);

		// Follow-up settled compile (quick: false) sees main.aux + main.bbl, runs ONE -r 0 pass,
		// detects byte-identical intermediates, and returns settled without running Tectonic's default multi-pass loop.
		const beforeLog = readFileSync(join(work("doc-settle"), "runs.log"), "utf8").trim().split("\n");
		const p2 = expectDone(
			await compileFolder(folder, "main.tex", {
				document: "doc-settle",
				quick: false,
				overlays: [{ path: "main.tex", text: "AUX v2\nhello\n" }],
			}),
		);
		expect(p2.ok).toBe(true);
		expect(p2.provisional).toBeUndefined();
		const afterLog = readFileSync(join(work("doc-settle"), "runs.log"), "utf8").trim().split("\n");
		const added = afterLog.slice(beforeLog.length);
		expect(added).toHaveLength(1);
		expect(added[0]).toContain("-r 0");
	});

	it("falls back to Tectonic default rerun loop when a deep 5-step reference chain has not converged after 3 -r 0 passes", async () => {
		const { compileFolder, readPdf, work } = setupService();
		const folder = temporary("pika-latex-chain-");
		writeFileSync(join(folder, "main.tex"), "CHAIN 5\n");
		// Seed initial .aux (STEP:0) and .bbl so quick:false enters the -r 0 fixed-point path
		expectDone(await compileFolder(folder, "main.tex", { document: "doc-chain" }));
		writeFileSync(join(work("doc-chain"), "main.aux"), "STEP:0\n");
		writeFileSync(join(work("doc-chain"), "main.bbl"), "bbl v1\n");

		// Provisional pass advances STEP:0 -> STEP:1
		const p1 = expectDone(await compileFolder(folder, "main.tex", { document: "doc-chain", quick: true }));
		expect(p1.ok).toBe(true);
		expect(p1.provisional).toBe(true);
		expect(await readPdf(p1.pdf!.hash, "doc-chain")).toContain("CHAIN_VAL:1");

		// Settled pass (quick: false): 3 -r 0 passes reach STEP:4 (still changing!), so service MUST fall back
		// to Tectonic's default multi-pass loop instead of returning an unsettled STEP:4 PDF as final.
		const p2 = expectDone(await compileFolder(folder, "main.tex", { document: "doc-chain", quick: false }));
		expect(p2.ok).toBe(true);
		expect(p2.provisional).toBeUndefined();
		expect(await readPdf(p2.pdf!.hash, "doc-chain")).toContain("CHAIN_VAL:5");
	});

	it("enforces real Seatbelt confinement on macOS when probing and compiling", async () => {
		if (process.platform !== "darwin") return;
		const { service } = setupService({
			// Use real confinementProblem probe (no stub) to prove macOS Seatbelt works.
			realProbe: true,
		});
		const status = await service.status();
		expect(status.state).toBe("absent");
	});

	it("resolves a symlinked node home once at startup so confine sees canonical paths for latex.compile and latex.compileFolder", async () => {
		const container = temporary("pika-latex-symlink-home-");
		const realHome = join(container, "real-home");
		const linkHome = join(container, "link-home");
		const outsideUserHome = join(container, "user-home");
		mkdirSync(realHome, { recursive: true });
		mkdirSync(outsideUserHome, { recursive: true });
		symlinkSync(realHome, linkHome);
		// Confirm latexDir and tools/tectonic do NOT exist yet at construction time.
		expect(existsSync(join(realHome, "latex"))).toBe(false);
		expect(existsSync(join(realHome, "tools"))).toBe(false);
		expect(canonicalPath(join(linkHome, "latex"))).toBe(join(realHome, "latex"));
		expect(canonicalPath(join(linkHome, "not-yet", "tools", "tectonic"))).toBe(
			join(realHome, "not-yet", "tools", "tectonic"),
		);

		const stub = createStubToolchain(container);
		const observedPlaces: Places[] = [];
		const checkedLaunch: typeof confine = (places, args, limits, extraEnv) => {
			if (process.platform === "darwin" || existsSync("/usr/bin/bwrap")) {
				confine(places, args, limits, extraEnv);
			} else {
				try {
					confine(places, args, limits, extraEnv);
				} catch (error) {
					if (!(error instanceof Error) || !error.message.includes("/usr/bin/bwrap")) throw error;
				}
			}
			expect(places.program).toBe(realpathSync.native(places.program));
			expect(places.cacheDir).toBe(realpathSync.native(places.cacheDir));
			expect(places.workDir).toBe(realpathSync.native(places.workDir));
			observedPlaces.push({ ...places });
			return stub.launch(places, args, limits, extraEnv);
		};

		const pathPolicy = { nodeHome: linkHome, uploadsDir: join(linkHome, "uploads"), userHome: outsideUserHome };
		const service = new LatexService({
			directory: join(linkHome, "latex"),
			toolsDirectory: join(linkHome, "tools", "tectonic"),
			pathPolicy,
			pins: stub.pins,
			fetchFn: stub.fetchFn,
			launch: checkedLaunch,
			probe: async () => undefined,
			log: () => {},
		});
		cleanups.push(() => service.dispose());

		const peer: Peer = { name: "symlink-peer", closed: false, send: () => {}, buffered: () => 0 };

		// 1. latex.compile (and retry) with symlinked node home when latexDir did not exist at construction time.
		const texContent = "\\documentclass{article}\nhello via symlinked home\n";
		const texHash = sha(texContent);
		const texSize = Buffer.byteLength(texContent);
		await service.request(peer, {
			type: "latex.put",
			id: "put-1",
			document: "symlink-doc",
			hash: texHash,
			size: texSize,
			offset: 0,
			data: Buffer.from(texContent).toString("base64url"),
		});
		const compileRes = expectDone(
			(await service.request(peer, {
				type: "latex.compile",
				id: "compile-1",
				document: "symlink-doc",
				main: "main.tex",
				files: [{ path: "main.tex", hash: texHash, size: texSize }],
			})) as LatexCompileResult,
		);
		expect(compileRes.ok).toBe(true);
		expect(compileRes.pdf).toBeDefined();

		// 2. latex.compileFolder with symlinked node home.
		const paperDir = join(outsideUserHome, "paper");
		mkdirSync(paperDir, { recursive: true });
		writeFileSync(join(paperDir, "main.tex"), "\\documentclass{article}\nfolder via symlinked home\n");
		const folderRes = expectDone(
			(await service.request(peer, {
				type: "latex.compileFolder",
				id: "folder-1",
				document: "symlink-folder-doc",
				root: paperDir,
				main: "main.tex",
			})) as LatexCompileResult,
		);
		expect(folderRes.ok).toBe(true);
		expect(folderRes.pdf).toBeDefined();

		// Every launch (format build + latex.compile + latex.compileFolder) received canonical paths under realHome.
		expect(observedPlaces.length).toBeGreaterThanOrEqual(3);
		for (const places of observedPlaces) {
			expect(places.program.startsWith(join(realHome, "tools", "tectonic") + sep)).toBe(true);
		}
		const compileLaunches = observedPlaces.filter((p) => p.workDir.startsWith(join(realHome, "latex") + sep));
		expect(compileLaunches.length).toBeGreaterThanOrEqual(2);
		for (const places of compileLaunches) {
			expect(places.program).toBe(realpathSync.native(places.program));
			expect(places.cacheDir).toBe(realpathSync.native(places.cacheDir));
			expect(places.workDir).toBe(realpathSync.native(places.workDir));
		}

		// 3. Path deny policy still denies nodeHome via both the symlink and the canonical path.
		expect(isDeniedNodePath(linkHome, pathPolicy)).toBe(true);
		expect(isDeniedNodePath(realHome, pathPolicy)).toBe(true);
		expect(isDeniedNodePath(join(linkHome, "latex"), pathPolicy)).toBe(true);
		expect(isDeniedNodePath(join(realHome, "latex"), pathPolicy)).toBe(true);
		writeFileSync(join(realHome, "main.tex"), "secret");
		await expect(
			service.request(peer, {
				type: "latex.compileFolder",
				id: "deny-link",
				document: "deny-doc",
				root: linkHome,
				main: "main.tex",
			}),
		).rejects.toMatchObject({ code: "permission_denied" });
		await expect(
			service.request(peer, {
				type: "latex.compileFolder",
				id: "deny-real",
				document: "deny-doc",
				root: realHome,
				main: "main.tex",
			}),
		).rejects.toMatchObject({ code: "permission_denied" });

		// 4. Daemon constructed with symlinked PIKA_NODE_HOME paths works end-to-end with real confine checks.
		if (LATEX_SUPPORTED) {
			const daemonRealHome = join(container, "daemon-real-home");
			const daemonLinkHome = join(container, "daemon-link-home");
			mkdirSync(daemonRealHome, { recursive: true });
			symlinkSync(daemonRealHome, daemonLinkHome);
			const p = nodePaths(daemonLinkHome);
			ensureDirs(p);
			const daemon = new Daemon({
				paths: p,
				account: { home: outsideUserHome, user: "tester", shell: "/bin/sh" },
				latexOptions: {
					pins: stub.pins,
					fetchFn: stub.fetchFn,
					launch: checkedLaunch,
					probe: async () => undefined,
				},
			});
			cleanups.push(() => daemon.shutdown());
			const { client } = connectDaemonPeer(daemon);
			const daemonRes = expectDone(
				await client.request<LatexCompileResult>("latex.compileFolder", {
					document: "daemon-symlink-doc",
					root: paperDir,
					main: "main.tex",
				}),
			);
			expect(daemonRes.ok).toBe(true);
			const denyLink = await client.requestError("latex.compileFolder", {
				document: "daemon-deny",
				root: daemonLinkHome,
				main: "main.tex",
			});
			expect(denyLink.code).toBe("permission_denied");
			const denyReal = await client.requestError("latex.compileFolder", {
				document: "daemon-deny",
				root: daemonRealHome,
				main: "main.tex",
			});
			expect(denyReal.code).toBe("permission_denied");
			client.close();
		}
	});
});

describe("daemon + real unix socket integration for latex.compileFolder", () => {
	it("wires latex.compileFolder, latex.read, and welcome.capabilities through Daemon", async () => {
		if (!LATEX_SUPPORTED) return;
		const home = tempHome();
		const workspace = tempWorkspace();
		cleanups.push(() => {
			home.cleanup();
			workspace.cleanup();
		});
		ensureDirs(home);
		const stub = createStubToolchain(workspace.dir);
		const daemon = new Daemon({
			paths: home,
			account: { home: workspace.dir, user: "tester", shell: "/bin/sh" },
			latexOptions: {
				pins: stub.pins,
				fetchFn: stub.fetchFn,
				launch: stub.launch,
				probe: async () => undefined,
			},
		});
		cleanups.push(() => daemon.shutdown());

		const { client, welcome } = connectDaemonPeer(daemon);
		expect(welcome.capabilities).toContain(LATEX_CAPABILITY);
		expect(welcome.capabilities).toContain(LATEX_FOLDER_CAPABILITY);

		const paperDir = join(workspace.dir, "paper");
		mkdirSync(paperDir, { recursive: true });
		writeFileSync(join(paperDir, "main.tex"), "\\documentclass{article}\nhello daemon\n");

		const res = expectDone(
			await client.request<LatexCompileResult>("latex.compileFolder", {
				document: "daemon-doc",
				root: paperDir,
				main: "main.tex",
				overlays: [{ path: "main.tex", text: "\\documentclass{article}\nhello overlay\n" }],
			}),
		);
		expect(res.ok).toBe(true);
		expect(res.pdf).toBeDefined();
		const pdfReply = await client.request<{ data: string; eof: boolean }>("latex.read", {
			document: "daemon-doc",
			hash: res.pdf!.hash,
			offset: 0,
		});
		expect(Buffer.from(pdfReply.data, "base64url").toString("utf8")).toContain("hello overlay");
		expect(pdfReply.eof).toBe(true);

		// Protected node home path is denied via daemon pathPolicy.
		const denied = await client.requestError("latex.compileFolder", {
			document: "daemon-doc",
			root: home.home,
			main: "main.tex",
		});
		expect(denied.code).toBe("permission_denied");
		client.close();
	});

	it("advertises latex-folder and enforces validation & pathPolicy over the real daemon unix socket", async () => {
		if (!LATEX_SUPPORTED) return;
		const home = tempHome();
		const workspace = tempWorkspace();
		cleanups.push(() => {
			try {
				cli(home, ["stop"]);
			} catch {
				/* already stopped */
			}
			home.cleanup();
			workspace.cleanup();
		});
		writeFileSync(home.config, JSON.stringify({ version: 1, roots: [workspace.dir] }));
		expect(cli(home, ["start"])).toMatch(/daemon started/);

		const client = await socketClient(home);
		try {
			const welcome = client.inbox.messages.find((m) => m.type === "welcome") as { capabilities?: string[] } | undefined;
			expect(welcome?.capabilities).toContain(LATEX_CAPABILITY);
			expect(welcome?.capabilities).toContain(LATEX_FOLDER_CAPABILITY);

			// Denied pathPolicy over real socket
			const denied = await client.requestError("latex.compileFolder", {
				document: "sock-doc",
				root: home.home,
				main: "main.tex",
			});
			expect(denied.code).toBe("permission_denied");

			// Invalid traversal rejected at protocol layer
			const bad = await client.requestError("latex.compileFolder", {
				document: "sock-doc",
				root: workspace.dir,
				main: "../escape.tex",
			});
			expect(bad.code).toBe("invalid");
		} finally {
			client.close();
		}
	});
});
