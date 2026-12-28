/**
 * Tests for Folder Review (`kind: "folder"`, Step 3a) on real Git repositories:
 * LaTeX and Typst folders, tool guards on nested/new files, multi-file diffing (modified/added/deleted),
 * per-file CAS accept/reject + editState guard, auto-settlement, turn-start rebase & branch following,
 * discard, and compiling Proposed directly via `latex.compileFolder` against `copy.copyPath`.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
	REVIEW_ABSENT_HASH,
	REVIEW_FOLDER_CAPABILITY,
	type LatexCompileResult,
	type Requests,
} from "@pika/protocol/protocol";
import { describe, expect, it, vi } from "vitest";
import type { Peer } from "../src/daemon.ts";
import { Files } from "../src/files.ts";
import type { confine, Launch } from "../src/latex/confine.ts";
import { LatexService } from "../src/latex/service.ts";
import type { Pins } from "../src/latex/toolchain.ts";
import { LocalReview } from "../src/local-review.ts";
import { cleanups, git, hash, read, snapshot } from "./review-setup.ts";
import { tempHome, tempWorkspace } from "./support.ts";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");
const sha = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function folderFixture(kind: "latex" | "typst" | "web") {
	const home = tempHome();
	const { dir, cleanup } = tempWorkspace();
	cleanups.push(home.cleanup, cleanup);

	git(dir, "init", "-q", "-b", "main");
	const folder = join(dir, kind === "latex" ? "paper" : kind === "typst" ? "report" : "site");
	if (kind === "latex") {
		mkdirSync(join(folder, "sections"), { recursive: true });
		mkdirSync(join(folder, "figures"), { recursive: true });
		writeFileSync(join(dir, ".gitignore"), "paper/figures/generated.pdf\n");
		writeFileSync(join(folder, "main.tex"), "\\documentclass{article}\n\\input{sections/method}\n");
		writeFileSync(join(folder, "sections", "method.tex"), "alpha\nbeta\ngamma\n");
		writeFileSync(join(folder, "sections", "old.tex"), "old section\n");
		writeFileSync(join(folder, "figures", "fig.pdf"), "%PDF-1.4\n");
		writeFileSync(join(folder, "figures", "generated.pdf"), "%PDF-1.4-IGNORED\n");
	} else if (kind === "typst") {
		mkdirSync(join(folder, "parts"), { recursive: true });
		mkdirSync(join(folder, "fig"), { recursive: true });
		writeFileSync(join(dir, ".gitignore"), "report/fig/ignored.png\n");
		writeFileSync(join(folder, "main.typ"), '= Report\n#include "parts/sec.typ"\n');
		writeFileSync(join(folder, "parts", "sec.typ"), "one\ntwo\nthree\n");
		writeFileSync(join(folder, "fig", "plot.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
		writeFileSync(join(folder, "fig", "ignored.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]));
	} else {
		mkdirSync(join(folder, "img"), { recursive: true });
		writeFileSync(join(dir, ".gitignore"), "site/img/banner.webp\n");
		writeFileSync(join(folder, "index.html"), '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><h1>Hello</h1><script src="app.js"></script></body></html>\n');
		writeFileSync(join(folder, "styles.css"), "body { color: black; }\n");
		writeFileSync(join(folder, "app.js"), 'console.log("hi");\n');
		writeFileSync(join(folder, "img", "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
		writeFileSync(join(folder, "img", "banner.webp"), Buffer.from("RIFF0000WEBP"));
	}
	git(dir, "add", ".");
	git(dir, "commit", "-qm", "initial");

	const changed = vi.fn();
	const inUse = vi.fn(() => false);
	const background = vi.fn(() => false);
	const files = new Files({ nodeHome: home.home, uploads: home.uploads, log: () => {} });
	const create = () =>
		new LocalReview({
			nodeHome: home.home,
			files,
			changed,
			inUse,
			activity: () => ({ background: background() }),
			log: () => {},
		});
	let service = create();
	cleanups.push(async () => {
		await service.close();
		files.shutdown();
	});
	const set = (change: Requests["review.set"]["change"], target = folder) =>
		service.request({ id: "a", type: "review.set", path: target, change });
	const list = (target = folder) => service.request({ id: "b", type: "review.list", path: target });
	const start = (target = folder) => set({ kind: "mode", mode: "review" }, target);
	const prepare = async (agentId = "agent", target = folder) =>
		(await set({ kind: "prepare", agentId, sessionId: "session" }, target)).proposals.find((c) => c.agentId === agentId)!;
	const tool = (target: string, agentId = "agent", sessionId = "session") =>
		service.call(agentId, sessionId, { kind: "tool", path: target, turnId: "turn" });
	const turn = (kind: "start" | "end", turnId = "turn") =>
		service.call("agent", "session", { kind, turnId });

	return {
		get service() {
			return service;
		},
		home,
		dir,
		folder,
		files,
		changed,
		inUse,
		background,
		set,
		list,
		start,
		prepare,
		tool,
		turn,
		async restart() {
			await service.close();
			service = create();
			service.recover();
		},
	};
}

function makeStubLatexService(homeDir: string) {
	const engine = `#!/bin/sh
for last; do :; done
stem="\${last%.tex}"
if [ "$last" = format.tex ]; then mkdir -p formats; echo f > formats/x.fmt; exit 0; fi
out="$(cat "$last")"
for inc in $(sed -n 's/.*\\\\input{\\([^}]*\\)}.*/\\1/p' "$last"); do
	if [ -f "$inc.tex" ]; then out="$out
INPUT:$(cat "$inc.tex")"; else echo "error: $last:1: File not found"; exit 1; fi
done
printf "%s\\n" "$out" > "$stem.pdf"
echo "ok" > "$stem.log"
`;
	const build = join(homeDir, "stub-build");
	mkdirSync(build, { recursive: true });
	writeFileSync(join(build, "tectonic"), engine, { mode: 0o755 });
	const archive = execFileSync("tar", ["-czf", "-", "-C", build, "tectonic"]);
	const base = "base";
	const index = `base.sty 0 ${base.length}\n`;
	const digest = "d".repeat(64);
	const pins: Pins = {
		version: "test",
		archives: { [`${process.platform}-${process.arch}`]: { url: "https://e.test/t.tar.gz", sha256: sha(archive) } },
		bundle: { url: "https://b.test/b.tar", digest, indexSha256: sha(index) },
		starterFiles: () => `base.sty ${sha(base)}\n`,
	};
	const fetchFn = (async (url: string, init?: RequestInit) => {
		const range = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get("range") ?? "");
		if (range) return new Response(Buffer.from(base).subarray(Number(range[1]), Number(range[2]) + 1), { status: 206 });
		return new Response(new Uint8Array(url.endsWith(".index.gz") ? gzipSync(index) : archive));
	}) as typeof fetch;
	const launch: typeof confine = ({ program, workDir }, args, _limits, env): Launch => ({
		file: program,
		args: [...args],
		env: { PATH: "/usr/bin:/bin", ...env },
		cwd: workDir,
	});
	const service = new LatexService({
		directory: join(homeDir, "latex"),
		toolsDirectory: join(homeDir, "tools-tectonic"),
		pins,
		fetchFn,
		launch,
		probe: async () => undefined,
		log: () => {},
	});
	cleanups.push(() => service.dispose());
	return service;
}

describe("Review of local LaTeX and Typst folders", () => {
	it("guards nested/new files in a LaTeX folder, compiles Proposed from copyPath, and handles accept/reject of modified, added, and deleted files", async () => {
		expect(REVIEW_FOLDER_CAPABILITY).toBe("review-folder");
		const f = folderFixture("latex");
		const before = snapshot(f.dir);

		// Toggle mode direct -> review -> direct -> review
		expect((await f.list()).mode).toBe("direct");
		expect(await f.tool(join(f.folder, "sections", "method.tex"))).toBeUndefined();
		await f.start();
		expect((await f.list()).mode).toBe("review");

		// Tool guard blocks edit on nested file AND brand-new file inside folder, naming exact copy path
		const methodPath = join(f.folder, "sections", "method.tex");
		const newFilePath = join(f.folder, "sections", "appendix.tex");
		const reason1 = await f.tool(methodPath);
		const reason2 = await f.tool(newFilePath);
		const { proposals } = await f.list();
		expect(proposals).toHaveLength(1);
		const p = proposals[0]!;
		expect(p.kind).toBe("folder");
		expect(p.state).toBe("settled");
		expect(p.files).toEqual([]);
		expect(reason1).toBe(
			`This folder is in Review. Work on the copy at ${join(p.copyPath, "sections/method.tex")}; the owner accepts from there.`,
		);
		expect(reason2).toBe(
			`This folder is in Review. Work on the copy at ${join(p.copyPath, "sections/appendix.tex")}; the owner accepts from there.`,
		);

		// Ignored figure and tracked figure were copied into copyPath, NOT listed as text diffs
		expect(existsSync(join(p.copyPath, "figures", "fig.pdf"))).toBe(true);
		expect(existsSync(join(p.copyPath, "figures", "generated.pdf"))).toBe(true);
		expect(existsSync(join(p.basePath, "figures", "fig.pdf"))).toBe(false);

		// Tool guard allows writes inside copy.copyPath and blocks writes to bases/ or another conversation
		expect(await f.tool(join(p.copyPath, "sections", "method.tex"))).toBeUndefined();
		expect(await f.tool(join(p.basePath, "sections", "method.tex"))).toContain("base");
		expect(await f.tool(join(p.copyPath, "sections", "method.tex"), "other-agent", "other-session")).toContain(
			"another conversation",
		);

		// Agent modifies method.tex, adds appendix.tex, deletes old.tex in the copy
		f.changed.mockClear();
		const editedMethod = "alpha-edited\nbeta\ngamma\n";
		const addedAppendix = "\\section{Appendix}\nDetails.\n";
		writeFileSync(join(p.copyPath, "sections", "method.tex"), editedMethod);
		writeFileSync(join(p.copyPath, "sections", "appendix.tex"), addedAppendix);
		unlinkSync(join(p.copyPath, "sections", "old.tex"));
		await vi.waitFor(() => expect(f.changed).toHaveBeenCalledWith(f.folder));

		// review.list reports kind: "folder" and all 3 file diffs
		const listed = (await f.list()).proposals[0]!;
		expect(listed.kind).toBe("folder");
		expect(listed.state).toBe("open");
		expect(listed.files).toEqual([
			{
				path: "sections/appendix.tex",
				copyPath: join(p.copyPath, "sections", "appendix.tex"),
				ownerPath: join(f.folder, "sections", "appendix.tex"),
				kind: "added",
			},
			{
				path: "sections/method.tex",
				basePath: join(p.basePath, "sections", "method.tex"),
				copyPath: join(p.copyPath, "sections", "method.tex"),
				ownerPath: join(f.folder, "sections", "method.tex"),
				kind: "modified",
			},
			{
				path: "sections/old.tex",
				basePath: join(p.basePath, "sections", "old.tex"),
				ownerPath: join(f.folder, "sections", "old.tex"),
				kind: "deleted",
			},
		]);

		// Proposed compiles directly via latex.compileFolder against copy.copyPath!
		const latexService = makeStubLatexService(f.home.home);
		const peer: Peer = { name: "p", closed: false, send: () => {}, buffered: () => 0 };
		const compiled = (await latexService.request(peer, {
			type: "latex.compileFolder",
			id: "c1",
			document: "review-proposed-1",
			root: p.copyPath,
			main: "main.tex",
		})) as LatexCompileResult;
		expect(compiled.state).toBe("done");
		if (compiled.state !== "done") throw new Error("expected done");
		expect(compiled.ok).toBe(true);
		const readPdf = (await latexService.request(peer, {
			type: "latex.read",
			id: "c2",
			document: "review-proposed-1",
			hash: compiled.pdf!.hash,
			offset: 0,
		})) as { data: string };
		expect(Buffer.from(readPdf.data, "base64url").toString("utf8")).toContain("alpha-edited");

		// Owner's git repo is still completely untouched!
		expect(snapshot(f.dir)).toEqual(before);

		// 1. Accept modified file: fails before owner writes, succeeds after owner safe-writes
		const methodBase = read(join(p.basePath, "sections", "method.tex"));
		await expect(
			f.set({
				kind: "accept",
				proposalId: p.id,
				file: "sections/method.tex",
				baseHash: hash(methodBase),
				copyHash: hash(editedMethod),
				savedHash: hash(editedMethod),
				data: b64(editedMethod),
			}),
		).rejects.toThrow(/saved file/);
		await f.files.write(methodPath, Buffer.from(editedMethod), { hash: hash(methodBase) });
		await f.set({
			kind: "accept",
			proposalId: p.id,
			file: "sections/method.tex",
			baseHash: hash(methodBase),
			copyHash: hash(editedMethod),
			savedHash: hash(editedMethod),
			data: b64(editedMethod),
		});
		expect(read(join(p.basePath, "sections", "method.tex"))).toBe(editedMethod);
		// Stale replay rejected via CAS
		await expect(
			f.set({
				kind: "accept",
				proposalId: p.id,
				file: "sections/method.tex",
				baseHash: hash(methodBase),
				copyHash: hash(editedMethod),
				savedHash: hash(editedMethod),
				data: b64(editedMethod),
			}),
		).rejects.toThrow(/proposal changed/);

		// 2. Accept added file (baseHash === ABSENT_HASH)
		await f.files.write(newFilePath, Buffer.from(addedAppendix), { absent: true });
		await f.set({
			kind: "accept",
			proposalId: p.id,
			file: "sections/appendix.tex",
			baseHash: REVIEW_ABSENT_HASH,
			copyHash: hash(addedAppendix),
			savedHash: hash(addedAppendix),
			data: b64(addedAppendix),
		});
		expect(read(join(p.basePath, "sections", "appendix.tex"))).toBe(addedAppendix);
		expect(existsSync(p.tree)).toBe(true); // old.tex deletion still open

		// 3. Reject deleted file (copyHash === ABSENT_HASH) restores old.tex in copy and auto-settles worktree!
		const oldBase = read(join(p.basePath, "sections", "old.tex"));
		const afterAll = await f.set({
			kind: "reject",
			proposalId: p.id,
			file: "sections/old.tex",
			baseHash: hash(oldBase),
			copyHash: REVIEW_ABSENT_HASH,
			data: b64(oldBase),
		});
		expect(afterAll.proposals).toHaveLength(0);
		expect(existsSync(p.tree)).toBe(false);
		expect(read(methodPath)).toBe(editedMethod);
		expect(read(newFilePath)).toBe(addedAppendix);
	});

	it("handles Typst folder Review: reject added file, accept deleted file, turn-start rebase, branch switch, and discard", async () => {
		const f = folderFixture("typst");
		await f.start();
		const p = await f.prepare();
		expect(p.kind).toBe("folder");

		// Binary PNGs (tracked + ignored) are in copyPath and NOT reported as text diffs
		expect(existsSync(join(p.copyPath, "fig", "plot.png"))).toBe(true);
		expect(existsSync(join(p.copyPath, "fig", "ignored.png"))).toBe(true);
		expect(p.files).toEqual([]);

		// Agent edits parts/sec.typ, adds parts/extra.typ
		const agentSec = "one\ntwo\nTHREE\n";
		writeFileSync(join(p.copyPath, "parts", "sec.typ"), agentSec);
		writeFileSync(join(p.copyPath, "parts", "extra.typ"), "extra\n");

		// Turn-start rebase: owner edits top line of parts/sec.typ and adds parts/owner-note.typ
		const ownerSec = "ONE\ntwo\nthree\n";
		writeFileSync(join(f.folder, "parts", "sec.typ"), ownerSec);
		writeFileSync(join(f.folder, "parts", "owner-note.typ"), "owner note\n");
		await f.turn("start", "t2");

		// Clean 3-way merge combined owner's top edit + agent's bottom edit, and mirrored owner-note.typ
		expect(read(join(p.copyPath, "parts", "sec.typ"))).toBe("ONE\ntwo\nTHREE\n");
		expect(read(join(p.basePath, "parts", "sec.typ"))).toBe(ownerSec);
		expect(read(join(p.copyPath, "parts", "owner-note.typ"))).toBe("owner note\n");
		expect(read(join(p.basePath, "parts", "owner-note.typ"))).toBe("owner note\n");
		await f.turn("end", "t2");

		// Reject added file (empty data unlinks it from copy)
		await f.set({
			kind: "reject",
			proposalId: p.id,
			file: "parts/extra.typ",
			baseHash: REVIEW_ABSENT_HASH,
			copyHash: hash("extra\n"),
			data: "",
		});
		expect(existsSync(join(p.copyPath, "parts", "extra.typ"))).toBe(false);

		// Agent deletes parts/owner-note.typ; accepting with stale/edited owner file fails, then node deletes ownerFile + baseFile cleanly
		unlinkSync(join(p.copyPath, "parts", "owner-note.typ"));
		// If owner edited owner-note.typ after proposal, accepting deletion refuses and preserves owner's edit!
		const editedNote = "owner edited note\n";
		writeFileSync(join(f.folder, "parts", "owner-note.typ"), editedNote);
		await expect(
			f.set({
				kind: "accept",
				proposalId: p.id,
				file: "parts/owner-note.typ",
				baseHash: hash("owner note\n"),
				copyHash: REVIEW_ABSENT_HASH,
				savedHash: hash(editedNote),
				data: "",
			}),
		).rejects.toThrow(/changed since the proposal/);
		expect(existsSync(join(f.folder, "parts", "owner-note.typ"))).toBe(true);
		// Restore original owner content; now accepting deletion with savedHash === hash(disk) unlinks BOTH ownerFile and baseFile!
		writeFileSync(join(f.folder, "parts", "owner-note.typ"), "owner note\n");
		await f.set({
			kind: "accept",
			proposalId: p.id,
			file: "parts/owner-note.typ",
			baseHash: hash("owner note\n"),
			copyHash: REVIEW_ABSENT_HASH,
			savedHash: hash("owner note\n"),
			data: "",
		});
		expect(existsSync(join(f.folder, "parts", "owner-note.typ"))).toBe(false);
		expect(existsSync(join(p.basePath, "parts", "owner-note.typ"))).toBe(false);

		// Agent adds a file inside a BRAND-NEW nested subdirectory (`appendix/nested/proofs.typ`);
		// accepting with `baseHash: ABSENT_HASH, savedHash: ABSENT_HASH` creates parent dirs + ownerFile + baseFile!
		const nestedProof = "= Proof\nQED.\n";
		mkdirSync(join(p.copyPath, "appendix", "nested"), { recursive: true });
		writeFileSync(join(p.copyPath, "appendix", "nested", "proofs.typ"), nestedProof);
		await f.set({
			kind: "accept",
			proposalId: p.id,
			file: "appendix/nested/proofs.typ",
			baseHash: REVIEW_ABSENT_HASH,
			copyHash: hash(nestedProof),
			savedHash: REVIEW_ABSENT_HASH,
			data: b64(nestedProof),
		});
		expect(read(join(f.folder, "appendix", "nested", "proofs.typ"))).toBe(nestedProof);
		expect(read(join(p.basePath, "appendix", "nested", "proofs.typ"))).toBe(nestedProof);

		// Restart daemon preserves folder Review copy cleanly
		await f.restart();
		const afterRestart = (await f.list()).proposals[0]!;
		expect(afterRestart.id).toBe(p.id);
		expect(afterRestart.kind).toBe("folder");
		expect(afterRestart.files?.map((x) => x.path)).toEqual(["parts/sec.typ"]);

		// Reject remaining change while inUse=true so copy stays settled, then test branch switch follow!
		f.inUse.mockReturnValue(true);
		await f.set({
			kind: "reject",
			proposalId: p.id,
			file: "parts/sec.typ",
			baseHash: hash(ownerSec),
			copyHash: hash("ONE\ntwo\nTHREE\n"),
			data: b64(ownerSec),
		});
		expect((await f.list()).proposals[0]?.state).toBe("settled");

		// Switch owner branch while copy is clean -> next turn follows the branch cleanly
		git(f.dir, "checkout", "-q", "-b", "feature");
		const featureSec = "feature branch content\n";
		writeFileSync(join(f.folder, "parts", "sec.typ"), featureSec);
		git(f.dir, "commit", "-qam", "feature branch");
		await f.turn("start", "t3");
		expect(read(join(p.copyPath, "parts", "sec.typ"))).toBe(featureSec);
		expect(read(join(p.basePath, "parts", "sec.typ"))).toBe(featureSec);
		await f.turn("end", "t3");

		// Discard removes worktree when not inUse
		f.inUse.mockReturnValue(false);
		const discarded = await f.set({ kind: "discard", proposalId: p.id, remove: true });
		expect(discarded.proposals).toHaveLength(0);
		expect(existsSync(p.tree)).toBe(false);
	});

	it("tells of a branch switched away and back, also after a restart, and keeps the work of the agent", async () => {
		const f = folderFixture("latex");
		await f.start();
		const p = await f.prepare();
		const file = join(p.copyPath, "sections", "method.tex");
		writeFileSync(file, "alpha\nBETA\ngamma\n");
		// Longer than the events of the edit itself take to arrive.
		const settle = () => new Promise((resolve) => setTimeout(resolve, 600));
		const told = async (...args: string[]) => {
			await settle();
			f.changed.mockClear();
			git(f.dir, ...args);
			await vi.waitFor(() => expect(f.changed).toHaveBeenCalledWith(f.folder), 3_000);
		};
		await told("switch", "-qc", "other");
		expect((await f.list()).proposals[0]!.issue).toMatch(/branch changed/);
		await f.turn("start");
		await f.turn("end");
		await f.restart();
		await told("switch", "-q", "main");
		const [back] = (await f.list()).proposals;
		expect(back!.issue).toBeUndefined();
		expect(back!.files?.map(({ path }) => path)).toEqual(["sections/method.tex"]);
		expect(read(file)).toBe("alpha\nBETA\ngamma\n");
	});

	it("rejects symlink escape inside copy and protects against traversal in change.file", async () => {
		const f = folderFixture("latex");
		const outside = tempWorkspace();
		cleanups.push(outside.cleanup);
		writeFileSync(join(outside.dir, "secret.tex"), "SECRET");

		await f.start();
		const p = await f.prepare();
		// Agent drops a symlink pointing outside copy.copyPath
		symlinkSync(join(outside.dir, "secret.tex"), join(p.copyPath, "leak.tex"));

		// scanFolderDiff ignores outside symlink completely, while inventory keeps it in otherFiles so it is never silently deleted
		const listed = (await f.list()).proposals[0]!;
		expect(listed.files).toEqual([]);
		expect(listed.otherFiles).toContain("paper/leak.tex");
		expect(listed.state).toBe("open");

		// Direct symlink in copy rejected by resolveFolderFile
		await expect(
			f.set({
				kind: "reject",
				proposalId: p.id,
				file: "leak.tex",
				baseHash: REVIEW_ABSENT_HASH,
				copyHash: hash("SECRET"),
				data: "",
			}),
		).rejects.toThrow(/escapes/);

		// Cleanup
		rmSync(join(p.copyPath, "leak.tex"), { force: true });
		await f.set({ kind: "discard", proposalId: p.id, remove: true });
	});

	it("offers referenced changed figures, installs safely on accept, and refuses to overwrite colliding owner figures (STOP #1a)", async () => {
		const f = folderFixture("latex");
		await f.start();
		const p = await f.prepare();

		// 1. Clean figure: agent edits main.tex to reference plot.pdf and writes plot.pdf in copy.copyPath
		const mainBase = read(join(p.basePath, "main.tex"));
		const editedMain = `${mainBase}\\includegraphics{plot}\n`;
		const plotBytes = Buffer.from("%PDF-1.4\nAGENT-PLOT\n");
		await f.turn("start", "t-fig");
		writeFileSync(join(p.copyPath, "main.tex"), editedMain);
		writeFileSync(join(p.copyPath, "plot.pdf"), plotBytes);
		await f.turn("end", "t-fig");

		// Copy must remain open (not deleted at turn end), offering plot.pdf in pictures
		expect(existsSync(p.tree)).toBe(true);
		const listed = (await f.list()).proposals[0]!;
		expect(listed.state).toBe("open");
		expect(listed.pictureReceipts).toBe(true);
		expect(listed.pictures).toEqual([{ path: "paper/plot.pdf" }]);
		expect(listed.otherFiles ?? []).toEqual([]);
		expect(listed.otherFileCount ?? 0).toBe(0);

		// Owner saves main.tex and accepts -> plot.pdf installed into owner folder and copy settles cleanly!
		const mainPath = join(f.folder, "main.tex");
		await f.files.write(mainPath, Buffer.from(editedMain), { hash: hash(mainBase) });
		const accepted = await f.set({
			kind: "accept",
			proposalId: p.id,
			file: "main.tex",
			baseHash: hash(mainBase),
			copyHash: hash(editedMain),
			savedHash: hash(editedMain),
			data: b64(editedMain),
		});
		expect(accepted.pictureIssues).toBeUndefined();
		expect(accepted.proposals).toHaveLength(0);
		expect(existsSync(p.tree)).toBe(false);
		expect(read(join(f.folder, "plot.pdf"))).toBe("%PDF-1.4\nAGENT-PLOT\n");

		// 2. Collision case: owner already has chart.pdf with OWNER bytes; agent creates different chart.pdf and references it
		writeFileSync(join(f.folder, "chart.pdf"), "%PDF-1.4\nOWNER-CHART\n");
		const p2 = await f.prepare();
		const mainBase2 = read(join(p2.basePath, "main.tex"));
		const editedMain2 = `${mainBase2}\\includegraphics{chart}\n`;
		await f.turn("start", "t-col");
		writeFileSync(join(p2.copyPath, "main.tex"), editedMain2);
		writeFileSync(join(p2.copyPath, "chart.pdf"), "%PDF-1.4\nAGENT-CHART\n");
		await f.turn("end", "t-col");

		// Colliding picture is flagged with issue AND kept in otherFiles so copy cannot silently delete it
		const listed2 = (await f.list()).proposals[0]!;
		expect(listed2.pictureReceipts).toBe(true);
		expect(listed2.pictures).toEqual([
			{ path: "paper/chart.pdf", issue: "Already exists in your folder; not overwritten." },
		]);
		expect(listed2.otherFiles).toContain("paper/chart.pdf");
		expect(listed2.otherFileCount).toBe(1);

		// Accepting main.tex returns pictureIssues, does NOT overwrite owner's chart.pdf, and keeps copy OPEN!
		await f.files.write(mainPath, Buffer.from(editedMain2), { hash: hash(mainBase2) });
		const accepted2 = await f.set({
			kind: "accept",
			proposalId: p2.id,
			file: "main.tex",
			baseHash: hash(mainBase2),
			copyHash: hash(editedMain2),
			savedHash: hash(editedMain2),
			data: b64(editedMain2),
		});
		expect(accepted2.pictureIssues).toEqual([
			{ path: "paper/chart.pdf", issue: "Already exists in your folder; not overwritten." },
		]);
		expect(read(join(f.folder, "chart.pdf"))).toBe("%PDF-1.4\nOWNER-CHART\n");
		expect(existsSync(p2.tree)).toBe(true);
		expect(accepted2.proposals).toHaveLength(1);
		expect(accepted2.proposals[0]!.state).toBe("open");
		expect(accepted2.proposals[0]!.otherFiles).toContain("paper/chart.pdf");

		await f.set({ kind: "discard", proposalId: p2.id, remove: true });
	});

	it("never silently deletes unreferenced binaries, >512 KiB files, .latexmkrc, or nested git repos (STOP #1b)", async () => {
		const f = folderFixture("latex");
		await f.start();
		const p = await f.prepare();
		const mainBase = read(join(p.basePath, "main.tex"));
		const editedMain = `${mainBase}% edited\n`;

		await f.turn("start", "t-other");
		writeFileSync(join(p.copyPath, "main.tex"), editedMain);
		writeFileSync(join(p.copyPath, "extra.bin"), Buffer.from([0x00, 0x01, 0x02, 0x03]));
		writeFileSync(join(p.copyPath, "huge.txt"), "x".repeat(600 * 1024));
		writeFileSync(join(p.copyPath, ".latexmkrc"), "$pdf_mode = 1;\n");
		const subrepo = join(p.copyPath, "subrepo");
		mkdirSync(subrepo, { recursive: true });
		git(subrepo, "init", "-q", "-b", "main");
		writeFileSync(join(subrepo, "note.txt"), "nested repo\n");
		git(subrepo, "add", ".");
		git(subrepo, "commit", "-qm", "nested");
		await f.turn("end", "t-other");

		// All four non-reviewable artifacts stay in otherFiles and keep copy open
		const listed = (await f.list()).proposals[0]!;
		expect(listed.state).toBe("open");
		expect(listed.files?.map((x) => x.path)).toEqual(["main.tex"]);
		expect(listed.otherFiles).toEqual(
			expect.arrayContaining(["paper/extra.bin", "paper/huge.txt", "paper/.latexmkrc", "paper/subrepo/"]),
		);
		expect(listed.otherFileCount).toBeGreaterThanOrEqual(4);

		// Accepting main.tex MUST NOT delete the copy while those otherFiles remain!
		await f.files.write(join(f.folder, "main.tex"), Buffer.from(editedMain), { hash: hash(mainBase) });
		const afterAccept = await f.set({
			kind: "accept",
			proposalId: p.id,
			file: "main.tex",
			baseHash: hash(mainBase),
			copyHash: hash(editedMain),
			savedHash: hash(editedMain),
			data: b64(editedMain),
		});
		expect(existsSync(p.tree)).toBe(true);
		expect(afterAccept.proposals).toHaveLength(1);
		expect(afterAccept.proposals[0]!.state).toBe("open");
		expect(afterAccept.proposals[0]!.files).toEqual([]);
		expect(afterAccept.proposals[0]!.otherFiles).toEqual(
			expect.arrayContaining(["paper/extra.bin", "paper/huge.txt", "paper/.latexmkrc", "paper/subrepo/"]),
		);
		expect(existsSync(join(p.copyPath, "extra.bin"))).toBe(true);
		expect(existsSync(join(p.copyPath, "huge.txt"))).toBe(true);
		expect(existsSync(join(p.copyPath, ".latexmkrc"))).toBe(true);
		expect(existsSync(join(p.copyPath, "subrepo", ".git"))).toBe(true);

		// A fresh idle turn also MUST NOT delete the copy
		await f.turn("start", "t-idle");
		await f.turn("end", "t-idle");
		expect(existsSync(p.tree)).toBe(true);

		await f.set({ kind: "discard", proposalId: p.id, remove: true });
	});

	it("refuses folders over 500 files upfront instead of generating fake New file proposals (STOP #2)", async () => {
		const f = folderFixture("latex");
		const big = join(f.dir, "big-paper");
		mkdirSync(big, { recursive: true });
		for (let i = 0; i < 520; i++) {
			writeFileSync(join(big, `f${String(i).padStart(3, "0")}.tex`), `% file ${i}\n`);
		}
		git(f.dir, "add", "big-paper");
		git(f.dir, "commit", "-qm", "add 520 files");

		// review.list surfaces the 500-file limit upfront
		const listed = await f.list(big);
		expect(listed.mode).toBe("direct");
		expect(listed.issue).toBe("Review supports folders up to 500 files.");
		expect(listed.proposals).toEqual([]);

		// Toggling mode: "review" rejects immediately with the 500-file limit and creates no copy
		await expect(f.start(big)).rejects.toThrow("Review supports folders up to 500 files.");
		expect((await f.list(big)).mode).toBe("direct");
		expect((await f.list(big)).proposals).toEqual([]);
	});

	it("does not report an owner's git-ignored .svg as a New file or block Accept all (#1)", async () => {
		const f = folderFixture("latex");
		writeFileSync(join(f.dir, ".gitignore"), "paper/figures/generated.pdf\npaper/figures/chart.svg\n");
		writeFileSync(join(f.folder, "figures", "chart.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>\n');
		git(f.dir, "add", ".gitignore");
		git(f.dir, "commit", "-qm", "ignore chart.svg");

		await f.start();
		const p = await f.prepare();
		// Git-ignored chart.svg is staged in copyPath for compilation, NOT reported as a New file
		expect(existsSync(join(p.copyPath, "figures", "chart.svg"))).toBe(true);
		const initial = (await f.list()).proposals[0]!;
		expect(initial.files).toEqual([]);
		expect(initial.otherFiles ?? []).toEqual([]);
		expect(initial.state).toBe("settled");

		// Agent edits only main.tex -> review.list reports ONLY main.tex (NOT chart.svg) and accept settles cleanly
		const mainBase = read(join(p.basePath, "main.tex"));
		const editedMain = `${mainBase}% svg ok\n`;
		writeFileSync(join(p.copyPath, "main.tex"), editedMain);
		const listed = (await f.list()).proposals[0]!;
		expect(listed.files?.map((x) => x.path)).toEqual(["main.tex"]);
		expect(listed.otherFiles ?? []).toEqual([]);

		await f.files.write(join(f.folder, "main.tex"), Buffer.from(editedMain), { hash: hash(mainBase) });
		const accepted = await f.set({
			kind: "accept",
			proposalId: p.id,
			file: "main.tex",
			baseHash: hash(mainBase),
			copyHash: hash(editedMain),
			savedHash: hash(editedMain),
			data: b64(editedMain),
		});
		expect(accepted.proposals).toHaveLength(0);
		expect(existsSync(p.tree)).toBe(false);
		expect(read(join(f.folder, "figures", "chart.svg"))).toContain("<circle");
	});

	it("settles cleanly after accepting a tracked file deletion and allows subsequent branch switch (#4)", async () => {
		const f = folderFixture("latex");
		await f.start();

		// Case A: not inUse -> accepting tracked deletion settles and removes the copy immediately
		const p = await f.prepare();
		const oldBase = read(join(p.basePath, "sections", "old.tex"));
		unlinkSync(join(p.copyPath, "sections", "old.tex"));
		const afterAccept = await f.set({
			kind: "accept",
			proposalId: p.id,
			file: "sections/old.tex",
			baseHash: hash(oldBase),
			copyHash: REVIEW_ABSENT_HASH,
			savedHash: hash(oldBase),
			data: "",
		});
		expect(existsSync(join(f.folder, "sections", "old.tex"))).toBe(false);
		expect(afterAccept.proposals).toHaveLength(0);
		expect(existsSync(p.tree)).toBe(false);

		// Case B: inUse=true (resident copy kept alive) -> accepting tracked deletion leaves copy settled (0 otherFiles)
		// and a subsequent branch switch follows cleanly without blocking the agent!
		writeFileSync(join(f.folder, "sections", "drop.tex"), "drop me\n");
		git(f.dir, "add", "paper/sections/drop.tex");
		git(f.dir, "commit", "-qm", "add drop.tex");
		f.inUse.mockReturnValue(true);
		const p2 = await f.prepare();
		const dropBase = read(join(p2.basePath, "sections", "drop.tex"));
		unlinkSync(join(p2.copyPath, "sections", "drop.tex"));
		const afterResident = await f.set({
			kind: "accept",
			proposalId: p2.id,
			file: "sections/drop.tex",
			baseHash: hash(dropBase),
			copyHash: REVIEW_ABSENT_HASH,
			savedHash: hash(dropBase),
			data: "",
		});
		expect(afterResident.proposals).toHaveLength(1);
		expect(afterResident.proposals[0]!.state).toBe("settled");
		expect(afterResident.proposals[0]!.otherFiles ?? []).toEqual([]);
		expect(afterResident.proposals[0]!.otherFileCount ?? 0).toBe(0);

		// Switch branch while copy is settled -> next turn follows the new branch cleanly!
		git(f.dir, "checkout", "-q", "-b", "next-branch");
		writeFileSync(join(f.folder, "sections", "method.tex"), "next branch method\n");
		git(f.dir, "commit", "-qam", "next branch");
		await f.turn("start", "t-branch");
		expect(read(join(p2.copyPath, "sections", "method.tex"))).toBe("next branch method\n");
		await f.turn("end", "t-branch");

		f.inUse.mockReturnValue(false);
		await f.set({ kind: "discard", proposalId: p2.id, remove: true });
	});

	it("supports web folder Review across HTML, CSS, JS, and binary web assets with auto-settlement", async () => {
		const f = folderFixture("web");
		const before = snapshot(f.dir);
		await f.start();

		// Tool guard blocks edits on index.html, styles.css, and app.js
		const htmlPath = join(f.folder, "index.html");
		const cssPath = join(f.folder, "styles.css");
		const jsPath = join(f.folder, "app.js");
		const reason = await f.tool(cssPath);
		const p = (await f.list()).proposals[0]!;
		expect(p.kind).toBe("folder");
		expect(reason).toContain(join(p.copyPath, "styles.css"));

		// Binary web assets (tracked png + ignored webp) copied into copyPath and NOT diffed as text
		expect(existsSync(join(p.copyPath, "img", "logo.png"))).toBe(true);
		expect(existsSync(join(p.copyPath, "img", "banner.webp"))).toBe(true);
		expect(existsSync(join(p.basePath, "img", "logo.png"))).toBe(false);
		expect(existsSync(join(p.basePath, "img", "banner.webp"))).toBe(false);
		expect(p.files).toEqual([]);

		// Agent edits index.html, styles.css, and app.js in the copy
		const htmlBase = read(htmlPath);
		const cssBase = read(cssPath);
		const jsBase = read(jsPath);
		const nextHtml = htmlBase.replace("Hello", "Updated");
		const nextCss = "body { color: navy; }\n";
		const nextJs = 'console.log("updated");\n';
		writeFileSync(join(p.copyPath, "index.html"), nextHtml);
		writeFileSync(join(p.copyPath, "styles.css"), nextCss);
		writeFileSync(join(p.copyPath, "app.js"), nextJs);

		const listed = (await f.list()).proposals[0]!;
		expect(listed.state).toBe("open");
		expect(listed.files?.map((x) => [x.path, x.kind])).toEqual([
			["app.js", "modified"],
			["index.html", "modified"],
			["styles.css", "modified"],
		]);
		expect(snapshot(f.dir)).toEqual(before);

		// Accept index.html and styles.css, reject app.js -> auto-settles worktree
		await f.files.write(htmlPath, Buffer.from(nextHtml), { hash: hash(htmlBase) });
		await f.set({
			kind: "accept",
			proposalId: p.id,
			file: "index.html",
			baseHash: hash(htmlBase),
			copyHash: hash(nextHtml),
			savedHash: hash(nextHtml),
			data: b64(nextHtml),
		});
		await f.files.write(cssPath, Buffer.from(nextCss), { hash: hash(cssBase) });
		await f.set({
			kind: "accept",
			proposalId: p.id,
			file: "styles.css",
			baseHash: hash(cssBase),
			copyHash: hash(nextCss),
			savedHash: hash(nextCss),
			data: b64(nextCss),
		});
		const settled = await f.set({
			kind: "reject",
			proposalId: p.id,
			file: "app.js",
			baseHash: hash(jsBase),
			copyHash: hash(nextJs),
			data: b64(jsBase),
		});
		expect(settled.proposals).toHaveLength(0);
		expect(existsSync(p.tree)).toBe(false);
		expect(read(htmlPath)).toBe(nextHtml);
		expect(read(cssPath)).toBe(nextCss);
		expect(read(jsPath)).toBe(jsBase);
	});
});
