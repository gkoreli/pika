import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync, rmSync, existsSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { Peer } from "../src/daemon.ts";
import { Files, parseGitStatus } from "../src/files.ts";
import { toBase64Url, type NodeMessage } from "@pika/protocol/protocol";
import { errorCode, git, tempHome, until } from "./support.ts";

const home = tempHome();
const root = join(home.home, "root");
mkdirSync(join(root, "repo", ".git"), { recursive: true });
mkdirSync(join(root, "plain"), { recursive: true });
const messages: NodeMessage[] = [];
const peer: Peer = { name: "test", closed: false, send: message => { messages.push(message); }, buffered: () => 0 };
const files = new Files({ uploads: join(home.home, "uploads"), log: () => {} });
afterAll(() => { files.shutdown(); home.cleanup(); });

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const code = async (promise: Promise<unknown>) => {
    try { await promise; return "ok"; }
    catch (error) { return errorCode(error); }
};

describe("files", () => {
    it("lists directories", async () => {
        const listing = await files.readDir(root);
        expect(listing).toEqual({ truncated: false, entries: [expect.objectContaining({ name: "plain", kind: "dir" }), expect.objectContaining({ name: "repo", kind: "dir" })] });
        expect(await code(files.readDir(join(root, "missing")))).toBe("not_found");
    });

    it("reads text and binary, and refuses large files", async () => {
        const text = join(root, "a.txt");
        writeFileSync(text, "héllo\n");
        expect(await files.read(text)).toEqual({ encoding: "utf8", data: "héllo\n", stat: expect.objectContaining({ size: 7, hash: sha("héllo\n") }), ...(realpathSync(text) === text ? {} : { realPath: realpathSync(text) }) });
        const binary = join(root, "b.bin");
        writeFileSync(binary, Buffer.from([0, 1, 255]));
        expect(await files.read(binary)).toMatchObject({ encoding: "base64", data: toBase64Url(new Uint8Array([0, 1, 255])) });
        writeFileSync(join(root, "big"), Buffer.alloc(512 * 1024 + 1));
        expect(await code(files.read(join(root, "big")))).toBe("too_large");
        expect(await code(files.read(root))).toBe("is_a_directory");
    });

    it("writes only when unchanged and keeps the mode", async () => {
        const path = join(root, "w.sh");
        expect(await code(files.write(path, Buffer.from("one"), { hash: sha("x") }))).toBe("conflict");
        const created = await files.write(path, Buffer.from("one"), { absent: true }, 0o755);
        expect(statSync(path).mode & 0o777).toBe(0o755);
        expect(await code(files.write(path, Buffer.from("two"), { absent: true }))).toBe("conflict");
        await expect(files.write(path, Buffer.from("two"), { hash: sha("stale") })).rejects.toMatchObject({
            code: "conflict",
            current: { size: 3, hash: sha("one") },
        });
        await files.write(path, Buffer.from("two"), { mtimeMs: created.mtimeMs, size: created.size });
        expect(readFileSync(path, "utf8")).toBe("two");
        expect(statSync(path).mode & 0o777).toBe(0o755);
    });

    it("accepts one of two writes made at once from the same content", async () => {
        const path = join(root, "race.txt");
        for (let round = 0; round < 50; round++) {
            writeFileSync(path, "base");
            const texts = ["one", "two", "three"];
            const results = await Promise.all(texts.map(text => code(files.write(path, Buffer.from(text), { hash: sha("base") }))));
            expect([...results].sort()).toEqual(["conflict", "conflict", "ok"]);
            expect(readFileSync(path, "utf8")).toBe(texts[results.indexOf("ok")]);
        }
        // A refused write does not hold up the next one.
        expect(await code(files.write(path, Buffer.from("next"), { hash: sha(readFileSync(path)) }))).toBe("ok");
        rmSync(path);
        expect((await Promise.all(["one", "two"].map(text => code(files.write(path, Buffer.from(text), { absent: true }))))).sort()).toEqual(["conflict", "ok"]);
    });

    it("does not write over what a program wrote while the new content was prepared", async () => {
        // Node runs one step after another: whatever `write` awaits, the outside write below can come between.
        let kept = 0;
        for (let turn = 0; turn < 60; turn++) {
            const path = join(root, "outside.txt");
            writeFileSync(path, "base");
            const saving = code(files.write(path, Buffer.from("mine"), { hash: sha("base") }));
            for (let wait = 0; wait < turn; wait++) await new Promise(resolve => setImmediate(resolve));
            const early = readFileSync(path, "utf8") === "base";
            if (early) writeFileSync(path, "outside");
            const result = await saving;
            expect(readFileSync(path, "utf8")).toBe(early ? "outside" : "mine");
            expect(result).toBe(early ? "conflict" : "ok");
            if (early) kept++;
        }
        expect(kept).toBeGreaterThan(1);
        expect(readdirSync(root).filter(name => name.endsWith(".tmp"))).toEqual([]);
    });

    it("tells in both times whether a file was replaced, also by the same text with its old time", async () => {
        const path = join(root, "times.md");
        writeFileSync(path, "text");
        // Use an exact whole-second timestamp so float64 seconds in `utimesSync` never truncate 1 ms on ext4.
        const savedMtime = new Date(Math.floor(Date.now() / 1000) * 1000);
        utimesSync(path, savedMtime, savedMtime);
        const { stat: first } = await files.read(path);
        expect(first).toMatchObject({ mtimeMs: Math.floor(statSync(path).mtimeMs), ctimeMs: Math.floor(statSync(path).ctimeMs) });
        await new Promise(resolve => setTimeout(resolve, 20));
        const written = await files.write(path, Buffer.from("other"), { hash: sha("text") });
        expect((await files.read(path)).stat).toEqual(written);
        writeFileSync(path, "text");
        utimesSync(path, savedMtime, savedMtime);
        const { stat: back } = await files.read(path);
        expect(back).toMatchObject({ mtimeMs: first.mtimeMs, hash: first.hash });
        expect(back.ctimeMs).toBeGreaterThan(first.ctimeMs!);
    });

    it("names the commit of a checkout without a branch", async () => {
        const repo = join(root, "detached");
        mkdirSync(repo);
        git(repo, "init", "-q");
        writeFileSync(join(repo, "a.md"), "a");
        git(repo, "add", "a.md");
        git(repo, "commit", "-qm", "a");
        expect(await files.gitStatus(repo)).toMatchObject({ branch: "main" });
        expect(await files.gitStatus(repo)).not.toHaveProperty("head");
        git(repo, "checkout", "-q", "--detach");
        const status = await files.gitStatus(repo);
        expect(status).not.toHaveProperty("branch");
        expect(status.head).toMatch(/^[0-9a-f]{40}$/);
    });

    it("names the real file behind a link, so that two paths of one file are known as one", async () => {
        writeFileSync(join(root, "real.md"), "text");
        symlinkSync("real.md", join(root, "named.md"));
        const { realPath } = await files.read(join(root, "named.md"));
        expect(realPath).toBe(realpathSync(join(root, "real.md")));
        expect(await files.read(realPath!)).not.toHaveProperty("realPath");
    });

    it("writes through a symbolic link and keeps the link", async () => {
        const dir = join(root, "links");
        mkdirSync(join(dir, "sub"), { recursive: true });
        writeFileSync(join(dir, "sub", "AGENTS.md"), "one", { mode: 0o640 });
        symlinkSync("sub/AGENTS.md", join(dir, "CLAUDE.md"));
        symlinkSync("CLAUDE.md", join(dir, "twice.md"));
        for (const [name, before, after] of [["CLAUDE.md", "one", "two"], ["twice.md", "two", "three"]] as const) {
            await files.write(join(dir, name), Buffer.from(after), { hash: sha(before) });
            expect(readFileSync(join(dir, "sub", "AGENTS.md"), "utf8")).toBe(after);
        }
        expect(readlinkSync(join(dir, "CLAUDE.md"))).toBe("sub/AGENTS.md");
        expect(readlinkSync(join(dir, "twice.md"))).toBe("CLAUDE.md");
        expect(statSync(join(dir, "sub", "AGENTS.md")).mode & 0o777).toBe(0o640);

        // The link and the file it names are one file: only one of two writes at once is accepted.
        const both = ["CLAUDE.md", "sub/AGENTS.md"].map(name => code(files.write(join(dir, name), Buffer.from(name), { hash: sha("three") })));
        expect((await Promise.all(both)).sort()).toEqual(["conflict", "ok"]);

        // A link to a file that does not exist yet creates that file.
        symlinkSync("sub/new.md", join(dir, "dangling.md"));
        await files.write(join(dir, "dangling.md"), Buffer.from("new"), { absent: true });
        expect(lstatSync(join(dir, "dangling.md")).isSymbolicLink()).toBe(true);
        expect(readFileSync(join(dir, "sub", "new.md"), "utf8")).toBe("new");

        symlinkSync("loop-b", join(dir, "loop-a"));
        symlinkSync("loop-a", join(dir, "loop-b"));
        expect(await code(files.write(join(dir, "loop-a"), Buffer.from("x"), { absent: true }))).not.toBe("ok");
        expect(await code(files.write(join(dir, "missing", "x.md"), Buffer.from("x"), { absent: true }))).toBe("not_found");
    });

    it("does not write through a link into the node's own directory, also when the target is missing", async () => {
        const nodeHome = join(home.home, "protected");
        const dir = join(root, "outside");
        mkdirSync(nodeHome);
        mkdirSync(dir);
        writeFileSync(join(nodeHome, "config.json"), "{}");
        const guarded = new Files({ uploads: join(nodeHome, "uploads"), nodeHome, userHome: home.home, log: () => {} });
        symlinkSync(join(nodeHome, "config.json"), join(dir, "present"));
        symlinkSync(join(nodeHome, "identity.json"), join(dir, "absent"));
        symlinkSync("absent", join(dir, "chain"));
        expect(await code(guarded.write(join(dir, "present"), Buffer.from("x"), { hash: sha("{}") }))).toBe("permission_denied");
        expect(await code(guarded.write(join(dir, "absent"), Buffer.from("x"), { absent: true }))).toBe("permission_denied");
        expect(await code(guarded.write(join(dir, "chain"), Buffer.from("x"), { absent: true }))).toBe("permission_denied");
        expect(readFileSync(join(nodeHome, "config.json"), "utf8")).toBe("{}");
        expect(existsSync(join(nodeHome, "identity.json"))).toBe(false);
        guarded.shutdown();
    });

    it("uploads in order, numbers name clashes, and verifies the hash", async () => {
        const body = Buffer.from("upload body");
        const first = await files.uploadStart(peer, "report.pdf", body.length);
        expect(first.path).toMatch(/uploads\/\d{4}-\d{2}-\d{2}\/report\.pdf$/);
        const second = await files.uploadStart(peer, "report.pdf", body.length);
        expect(second.path).toMatch(/report \(2\)\.pdf$/);
        const upload = await files.request(peer, { type: "fs.uploadChunk", id: "1", upload: first.upload, offset: 0, data: toBase64Url(body.subarray(0, 6)) });
        expect(upload).toEqual({ received: 6 });
        expect(await code(files.request(peer, { type: "fs.uploadChunk", id: "2", upload: first.upload, offset: 0, data: toBase64Url(body) }))).toBe("invalid");
        await files.request(peer, { type: "fs.uploadChunk", id: "3", upload: first.upload, offset: 6, data: toBase64Url(body.subarray(6)) });
        expect(await files.request(peer, { type: "fs.uploadFinish", id: "4", upload: first.upload, hash: sha(body) })).toMatchObject({ path: first.path, stat: { size: body.length } });
        expect(readFileSync(first.path, "utf8")).toBe("upload body");
        await files.request(peer, { type: "fs.uploadChunk", id: "5", upload: second.upload, offset: 0, data: toBase64Url(body) });
        expect(await code(files.request(peer, { type: "fs.uploadFinish", id: "6", upload: second.upload, hash: sha("other") }))).toBe("conflict");
        expect(existsSync(second.path)).toBe(false);
    });

    it("watches a file until it is gone", async () => {
        const path = join(root, "watched.txt");
        writeFileSync(path, "1");
        const watch = await files.watch(peer, path);
        // macOS (kqueue) misses a write in the same tick as the watch starts.
        await new Promise(resolve => setTimeout(resolve, 100));
        writeFileSync(path, "2");
        await until(() => messages.some(m => m.type === "fs.changed" && m.watch === watch && m.kind !== "gone"), 5_000, "change event");
        rmSync(path);
        await until(() => messages.some(m => m.type === "fs.changed" && m.watch === watch && m.kind === "gone"), 5_000, "gone event");
        expect(await code(files.request(peer, { type: "fs.unwatch", id: "u", watch }))).toBe("not_found");
    });

    it("keeps watching a file that a rename replaced, as fs.write saves it", async () => {
        const path = join(root, "saved.txt");
        writeFileSync(path, "1");
        const watch = await files.watch(peer, path);
        await new Promise(resolve => setTimeout(resolve, 100));
        const events = () => messages.filter(m => m.type === "fs.changed" && m.watch === watch).length;
        const stat1 = await files.write(path, Buffer.from("2"), { hash: sha("1") });
        await until(() => events() >= 1, 5_000, "first save");
        await new Promise(resolve => setTimeout(resolve, 250));
        const seen = events();
        await files.write(path, Buffer.from("33"), { mtimeMs: stat1.mtimeMs, size: stat1.size });
        await until(() => events() > seen, 5_000, "second save");
        writeFileSync(join(root, ".swap"), "444");
        renameSync(join(root, ".swap"), path);
        const after = events();
        await new Promise(resolve => setTimeout(resolve, 250));
        writeFileSync(path, "5555");
        await until(() => events() > after, 5_000, "write after an external rename");
        expect(messages.some(m => m.type === "fs.changed" && m.watch === watch && m.kind === "gone")).toBe(false);
        await files.request(peer, { type: "fs.unwatch", id: "u2", watch });
    });

    it("shows a file at HEAD and in the index, inside its repository only", async () => {
        const repo = join(home.home, "git");
        mkdirSync(join(repo, "src"), { recursive: true });
        git(repo, "init", "-q");
        writeFileSync(join(repo, "src", "a.ts"), "one\n");
        writeFileSync(join(repo, "gone.txt"), "old\n");
        git(repo, "add", ".");
        git(repo, "commit", "-qm", "first");
        writeFileSync(join(repo, "src", "a.ts"), "two\n");
        git(repo, "add", "src/a.ts");
        writeFileSync(join(repo, "src", "a.ts"), "three\n");
        rmSync(join(repo, "gone.txt"));
        const show = (path: string, ref: "HEAD" | "index") => files.request(peer, { type: "fs.gitShow", id: "g", path, ref });

        expect(await show(join(repo, "src", "a.ts"), "HEAD")).toEqual({ encoding: "utf8", data: "one\n" });
        expect(await show(join(repo, "src", "a.ts"), "index")).toEqual({ encoding: "utf8", data: "two\n" });
        // A deleted file resolves through its parent.
        expect(await show(join(repo, "gone.txt"), "HEAD")).toEqual({ encoding: "utf8", data: "old\n" });
        // Untracked, outside a work tree, and a symlink into another repository.
        writeFileSync(join(repo, "new.txt"), "new");
        expect(await code(show(join(repo, "new.txt"), "HEAD"))).toBe("not_found");
        expect(await code(show(join(root, "a.txt"), "HEAD"))).toBe("not_found");
        const other = join(home.home, "other");
        mkdirSync(other);
        git(other, "init", "-q");
        writeFileSync(join(other, "secret.txt"), "x");
        symlinkSync(join(other, "secret.txt"), join(repo, "link.txt"));
        git(repo, "add", "link.txt");
        // The link's target is in `other`, whose index lacks it: resolved there, never as `link.txt` of this repository.
        expect(await code(show(join(repo, "link.txt"), "index"))).toBe("not_found");
        writeFileSync(join(repo, "big.txt"), "x".repeat(512 * 1024 + 1));
        git(repo, "add", "big.txt");
        expect(await code(show(join(repo, "big.txt"), "index"))).toBe("too_large");
    });

    it("lists a work tree's files with git, and walks anything else, capped", async () => {
        const repo = join(home.home, "listed");
        mkdirSync(join(repo, "src", "deep"), { recursive: true });
        mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
        git(repo, "init", "-q");
        writeFileSync(join(repo, ".gitignore"), "node_modules\n*.log\n");
        writeFileSync(join(repo, "src", "a.ts"), "a");
        writeFileSync(join(repo, "src", "deep", "b ç.ts"), "b");
        writeFileSync(join(repo, "node_modules", "dep", "index.js"), "x");
        writeFileSync(join(repo, "debug.log"), "x");
        git(repo, "add", ".gitignore", "src/a.ts");
        git(repo, "commit", "-qm", "first");
        const list = (root: string, limit?: number) => files.request(peer, { type: "fs.list", id: "l", root, ...(limit ? { limit } : {}) });

        // Tracked and untracked, never ignored; relative to the root asked for, also below the top level.
        expect(await list(repo)).toEqual({ source: "git", truncated: false, paths: [".gitignore", "src/a.ts", "src/deep/b ç.ts"], realRoot: realpathSync(repo) });
        expect(await list(join(repo, "src"))).toEqual({ source: "git", truncated: false, paths: ["a.ts", "deep/b ç.ts"], realRoot: realpathSync(join(repo, "src")) });
        expect(await list(repo, 2)).toEqual({ source: "git", truncated: true, paths: [".gitignore", "src/a.ts"], realRoot: realpathSync(repo) });

        // Outside a work tree: a walk, breadth first, without .git and node_modules.
        const plain = join(home.home, "walked");
        mkdirSync(join(plain, "sub", "node_modules"), { recursive: true });
        mkdirSync(join(plain, ".git"));
        writeFileSync(join(plain, "z.txt"), "z");
        writeFileSync(join(plain, "sub", "y.txt"), "y");
        writeFileSync(join(plain, "sub", "node_modules", "skip.js"), "s");
        writeFileSync(join(plain, ".git", "HEAD"), "h");
        symlinkSync(join(plain, "sub"), join(plain, "loop"));
        expect(await list(plain)).toEqual({ source: "walk", truncated: false, paths: ["loop", "z.txt", "sub/y.txt"], realRoot: realpathSync(plain) });
        expect(await list(plain, 1)).toEqual({ source: "walk", truncated: true, paths: ["loop"], realRoot: realpathSync(plain) });

        expect(await code(list(join(plain, "z.txt")))).toBe("not_a_directory");
        expect(await code(list(join(plain, "missing")))).toBe("not_found");
    });

    it("answers a work tree's git status: staged, unstaged, untracked, renamed, and conflicted", async () => {
        const repo = join(home.home, "status");
        mkdirSync(join(repo, "src"), { recursive: true });
        git(repo, "init", "-q", "-b", "main");
        writeFileSync(join(repo, ".gitignore"), "*.log\n");
        writeFileSync(join(repo, "both.txt"), "one\n");
        writeFileSync(join(repo, "old name.txt"), "moved\n");
        writeFileSync(join(repo, "gone.txt"), "x\n");
        writeFileSync(join(repo, "conflict.txt"), "base\n");
        git(repo, "add", ".");
        git(repo, "commit", "-qm", "first");
        git(repo, "checkout", "-qb", "other");
        writeFileSync(join(repo, "conflict.txt"), "theirs\n");
        git(repo, "commit", "-qam", "theirs");
        git(repo, "checkout", "-q", "main");
        writeFileSync(join(repo, "conflict.txt"), "ours\n");
        git(repo, "commit", "-qam", "ours");
        try { git(repo, "merge", "-q", "other"); } catch { /* the conflict is the point */ }
        writeFileSync(join(repo, "both.txt"), "two\n");
        git(repo, "add", "both.txt");
        writeFileSync(join(repo, "both.txt"), "three\n");
        git(repo, "mv", "old name.txt", "src/new name.txt");
        rmSync(join(repo, "gone.txt"));
        writeFileSync(join(repo, "src", "fresh ç.ts"), "new");
        writeFileSync(join(repo, "debug.log"), "ignored");

        // Asked from a directory inside the work tree: the whole tree's status, paths from its top level.
        const status = await files.request(peer, { type: "git.status", id: "s", root: join(repo, "src") }) as Awaited<ReturnType<Files["gitStatus"]>>;
        expect(status.top).toBe(realpathSync(repo));
        expect(status.branch).toBe("main");
        expect(status.truncated).toBe(false);
        const byPath = new Map(status.entries.map(entry => [entry.path, entry]));
        expect(byPath.get("both.txt")).toMatchObject({ x: "M", y: "M", indexHash: expect.stringMatching(/^[0-9a-f]{40,64}$/) });
        expect(byPath.get("src/new name.txt")).toMatchObject({ x: "R", y: ".", from: "old name.txt" });
        expect(byPath.get("gone.txt")).toMatchObject({ x: ".", y: "D" });
        expect(byPath.get("conflict.txt")).toMatchObject({ x: "U", y: "U", conflict: true });
        expect(byPath.get("src/fresh ç.ts")).toEqual({ path: "src/fresh ç.ts", x: "?", y: "?" });
        expect(byPath.has("debug.log")).toBe(false);
        // Tracked changes come before untracked files, so a cut keeps them.
        expect(status.entries.at(-1)!.x).toBe("?");

        // Staging the same file again changes its index object.
        writeFileSync(join(repo, "both.txt"), "four\n");
        git(repo, "add", "both.txt");
        const again = await files.gitStatus(repo);
        expect(again.entries.find(entry => entry.path === "both.txt")!.indexHash).not.toBe(byPath.get("both.txt")!.indexHash);

        expect(await code(files.gitStatus(join(home.home, "walked")))).toBe("not_found");
        expect(await code(files.gitStatus(join(repo, "both.txt")))).toBe("not_a_directory");
        expect(await code(files.gitStatus(join(repo, "missing")))).toBe("not_found");
    });

    it("parses porcelain v2 records, caps them, and refuses output it does not know", () => {
        const hash = "a".repeat(40);
        const text = [
            "# branch.oid (initial)", "# branch.head (detached)",
            `1 .M N... 100644 100644 100644 ${hash} ${hash} a b.txt`,
            `2 R. N... 100644 100644 100644 ${hash} ${hash} R100 new`, "old",
            `1 M. SC.. 160000 160000 160000 ${hash} ${hash} vendor/lib`,
            "? x", "? y", "",
        ].join("\0");
        expect(parseGitStatus(text)).toEqual({
            truncated: false,
            entries: [
                { path: "a b.txt", x: ".", y: "M", indexHash: hash },
                { path: "new", x: "R", y: ".", from: "old", indexHash: hash },
                { path: "vendor/lib", x: "M", y: ".", indexHash: hash, submodule: true },
                { path: "x", x: "?", y: "?" },
                { path: "y", x: "?", y: "?" },
            ],
        });
        expect(parseGitStatus(text, 2)).toEqual({ truncated: true, entries: [expect.objectContaining({ path: "a b.txt" }), expect.objectContaining({ path: "new" })] });
        expect(() => parseGitStatus("1 ?? N... broken")).toThrow(/unexpected git status record/);
        expect(() => parseGitStatus(`2 R. N... 100644 100644 100644 ${hash} ${hash} R100 new`)).toThrow(/unexpected/);
    });

    it("ignores an inherited GIT_DIR pointing elsewhere", async () => {
        const repo = join(home.home, "git-env-repo");
        const decoy = join(home.home, "git-env-decoy");
        const nonRepo = join(home.home, "git-env-plain");
        mkdirSync(repo, { recursive: true });
        mkdirSync(decoy, { recursive: true });
        mkdirSync(nonRepo, { recursive: true });
        const initRepo = (dir: string, branch: string, file: string, body: string) => {
            git(dir, "init", "-q", "-b", branch);
            writeFileSync(join(dir, file), body);
            git(dir, "add", file);
            git(dir, "commit", "-qm", "first");
        };
        initRepo(repo, "main", "target.txt", "from-repo\n");
        initRepo(decoy, "decoy-branch", "decoy.txt", "from-decoy\n");
        writeFileSync(join(repo, "target.txt"), "edited\n");
        writeFileSync(join(repo, "untracked.txt"), "new\n");

        const previousGitDir = process.env.GIT_DIR;
        process.env.GIT_DIR = join(decoy, ".git");
        try {
            expect(await files.gitShow(join(repo, "target.txt"), "HEAD")).toEqual({ encoding: "utf8", data: "from-repo\n" });
            const status = await files.gitStatus(repo);
            expect(status.top).toBe(realpathSync(repo));
            expect(status.branch).toBe("main");
            expect(status.entries.map(entry => entry.path)).toEqual(["target.txt", "untracked.txt"]);
            expect(await files.list(repo, 100)).toEqual({ source: "git", truncated: false, paths: ["target.txt", "untracked.txt"], realRoot: realpathSync(repo) });
            expect(await code(files.gitStatus(nonRepo))).toBe("not_found");
        } finally {
            if (previousGitDir === undefined) delete process.env.GIT_DIR;
            else process.env.GIT_DIR = previousGitDir;
        }
    });
});
