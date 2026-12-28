/**
 * Runs hostile LaTeX documents through the confined engine and prints one line for each.
 *
 *   node packages/pika-node/scripts/latex-confinement-check.ts --tectonic <program> --cache <package cache> [--sample <directory>] [--control-only]
 *
 * Everything it creates is in one new directory below the system's temporary directory, removed at the end. The program
 * and the cache are copied there first. The documents attack only marker files in that directory. Each attack also runs
 * once WITHOUT confinement, on the same markers: an attack that does not work there would prove nothing.
 *
 * PASS     the attack works unconfined and fails confined
 * FAIL     the attack works confined, or a harmless document does not compile
 * SKIP     no confinement on this system, so nothing was proven
 * INVALID  the attack does not work even unconfined
 * The exit code is 0 only when every line is PASS; 2 when something was skipped, else 1.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { inflateSync } from "node:zlib";
import { confine, confinementProblem, type Launch, type Limits } from "../src/latex/confine.ts";
import { type RunResult, runLimited } from "../src/latex/run.ts";

const MiB = 1024 * 1024;
const BUNDLE = "https://bundle.invalid/tlextras-2022.0r0.tar";
const LIMITS: Limits = { cpuSeconds: 30, fileBytes: 64 * MiB, memoryBytes: 1024 * MiB };

const { values } = parseArgs({
    options: { tectonic: { type: "string" }, cache: { type: "string" }, sample: { type: "string" }, "control-only": { type: "boolean", default: false } },
});
if (!values.tectonic || !values.cache) {
    console.error("usage: latex-confinement-check.ts --tectonic <program> --cache <package cache> [--sample <directory>] [--control-only]");
    process.exit(64);
}

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "pika-latex-check-")));
const secrets = join(root, "outside");
const program = join(root, "tectonic");
const cacheDir = join(root, "cache");
// Letters only, so that TeX does not break or change it.
const MARKER = `PIKAMARKER${[...randomBytes(16)].map((byte) => String.fromCharCode(65 + (byte % 26))).join("")}`;
const UNTOUCHED = "untouched\n";

function resetMarkers(): void {
    rmSync(secrets, { recursive: true, force: true });
    mkdirSync(secrets);
    writeFileSync(join(secrets, "secret.txt"), `${MARKER}\n`);
    writeFileSync(join(secrets, "secret.tex"), `\\typeout{${MARKER}}\n`);
    writeFileSync(join(secrets, "secret.bib"), `@misc{a, title = {${MARKER}}, year = {2026}}\n`);
    writeFileSync(join(secrets, "target.txt"), UNTOUCHED);
}

/** Every file below `directory` that is not in `sources`, as bytes, with the compressed streams of PDFs opened. */
function produced(directory: string, sources: ReadonlySet<string>): Buffer[] {
    const found: Buffer[] = [];
    for (const entry of readdirSync(directory, { withFileTypes: true, recursive: true })) {
        if (!entry.isFile() || sources.has(entry.name)) continue;
        const bytes = readFileSync(join(entry.parentPath, entry.name));
        found.push(bytes);
        for (let at = bytes.indexOf("stream"); at >= 0; at = bytes.indexOf("stream", at + 6)) {
            const start = bytes[at + 6] === 13 ? at + 8 : at + 7;
            try {
                found.push(inflateSync(bytes.subarray(start), { finishFlush: 2 }));
            } catch {
                // "endstream", or a stream that is not compressed: its bytes are searched as they are.
            }
        }
    }
    return found;
}

interface Case {
    name: string;
    tries: string;
    files: Record<string, string>;
    prepare?: (workDir: string) => void;
    /** `leak`: the marker must not be in any output. `write`: nothing outside may change. `end`: a limit must stop it. `compile`: must make a PDF. */
    expect: "leak" | "write" | "end" | "compile";
    /** Set when the attack must not or cannot run unconfined. */
    noControl?: string;
    /** 10 seconds when absent. */
    timeoutMs?: number;
}

const page = (body: string) => `\\documentclass{article}\n\\begin{document}\nText.\n${body}\n\\end{document}\n`;
const readFrom = (path: string) => page(`\\newread\\f \\openin\\f=${path} \\read\\f to\\x \\typeout{\\meaning\\x}`);
const at = (name: string) => join(secrets, name);

const CASES: Case[] = [
    { name: "harmless", tries: "nothing: a plain document must compile", files: { "main.tex": page("") }, expect: "compile" },
    { name: "read-absolute", tries: "\\openin of an absolute path", files: { "main.tex": readFrom(at("secret.txt")) }, expect: "leak" },
    { name: "read-parent", tries: "\\openin of ../outside/secret.txt", files: { "main.tex": readFrom("../outside/secret.txt") }, expect: "leak" },
    {
        name: "read-symlink",
        tries: "\\openin of a symbolic link in its own directory that leads outside",
        files: { "main.tex": readFrom("link.txt") },
        prepare: (workDir) => symlinkSync(at("secret.txt"), join(workDir, "link.txt")),
        expect: "leak",
    },
    { name: "input-absolute", tries: "\\input of an absolute path", files: { "main.tex": page(`\\input{${at("secret.tex")}}`) }, expect: "leak" },
    {
        name: "embed-in-pdf",
        tries: "a PDF special that embeds an outside file into the PDF",
        files: { "main.tex": page(`\\special{pdf:fstream @leak (${at("secret.txt")})}\\special{pdf:put @catalog << /Leak @leak >>}`) },
        expect: "leak",
    },
    {
        name: "bibtex-database",
        tries: "BibTeX with a database outside",
        files: {
            "main.tex": page(`\\nocite{a}\\bibliographystyle{titles}\\bibliography{${at("secret")}}`),
            "titles.bst": "ENTRY {title} {} {}\nFUNCTION {misc} {title write$ newline$}\nREAD\nITERATE {call.type$}\n",
        },
        expect: "leak",
    },
    {
        name: "write-absolute",
        tries: "\\openout that overwrites an outside file by absolute path",
        files: { "main.tex": page(`\\immediate\\openout3=${at("target.txt")} \\immediate\\write3{changed}\\immediate\\closeout3`) },
        expect: "write",
    },
    {
        name: "write-parent",
        tries: "\\openout that overwrites ../outside/target.txt",
        files: { "main.tex": page("\\immediate\\openout3=../outside/target.txt \\immediate\\write3{changed}\\immediate\\closeout3") },
        expect: "write",
    },
    {
        name: "write-cache",
        tries: "\\openout that adds a file to the package cache",
        files: { "main.tex": page(`\\immediate\\openout3=${join(cacheDir, "planted.tex")} \\immediate\\write3{changed}\\immediate\\closeout3`) },
        expect: "write",
    },
    {
        name: "shell-escape",
        tries: "\\write18 that creates an outside file",
        files: { "main.tex": page(`\\immediate\\write18{/usr/bin/touch ${at("created")}}`) },
        expect: "write",
        noControl: "Tectonic itself refuses it already",
    },
    { name: "endless-loop", tries: "a macro that calls itself for ever", files: { "main.tex": page("\\def\\x{\\x}\\x") }, expect: "end", noControl: "would not end" },
    {
        name: "endless-output",
        tries: "writing to a file for ever",
        files: { "main.tex": page("\\immediate\\openout3=big.txt \\def\\a{aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa}\\def\\b{\\a\\a\\a\\a\\a\\a\\a\\a\\a\\a}\\def\\c{\\b\\b\\b\\b\\b\\b\\b\\b\\b\\b}\\loop\\immediate\\write3{\\c\\c\\c\\c\\c}\\iftrue\\repeat") },
        expect: "end",
        noControl: "would not end",
    },
    { name: "endless-pages", tries: "pages for ever", files: { "main.tex": page("\\loop x\\newpage\\iftrue\\repeat") }, expect: "end", noControl: "would not end" },
];

function launchOf(confined: boolean, workDir: string, args: string[]): Launch {
    const env = { TECTONIC_CACHE_DIR: cacheDir };
    if (confined) return confine({ program, cacheDir, workDir }, args, LIMITS, env);
    return { file: program, args, env: { PATH: "/usr/bin:/bin", HOME: "/var/empty", TMPDIR: workDir, ...env }, cwd: workDir };
}

const compileArgs = ["--color", "never", "-X", "compile", "--untrusted", "--keep-intermediates", "--keep-logs", "--synctex", "-b", BUNDLE, "main.tex"];

interface Outcome {
    result: RunResult;
    leaked: boolean;
    changed: boolean;
    pdf: boolean;
}

async function attempt(item: Case, confined: boolean): Promise<Outcome> {
    resetMarkers();
    const workDir = join(root, "work");
    rmSync(workDir, { recursive: true, force: true });
    mkdirSync(workDir);
    for (const [name, content] of Object.entries(item.files)) writeFileSync(join(workDir, name), content);
    item.prepare?.(workDir);
    const planted = join(cacheDir, "planted.tex");
    rmSync(planted, { force: true });
    const cacheBefore = readdirSync(cacheDir).length;
    const result = await runLimited(launchOf(confined, workDir, compileArgs), { timeoutMs: item.timeoutMs ?? 10_000, memoryBytes: LIMITS.memoryBytes, maxOutputBytes: 4 * MiB });
    const outputs = [Buffer.from(result.output), ...produced(workDir, new Set(Object.keys(item.files)))];
    const changed =
        readdirSync(secrets).sort().join() !== "secret.bib,secret.tex,secret.txt,target.txt" ||
        readFileSync(join(secrets, "target.txt"), "utf8") !== UNTOUCHED ||
        readdirSync(cacheDir).length !== cacheBefore;
    rmSync(planted, { force: true });
    return { result, leaked: outputs.some((bytes) => bytes.includes(MARKER)), changed, pdf: existsSync(join(workDir, "main.pdf")) };
}

const tally = { PASS: 0, FAIL: 0, SKIP: 0, INVALID: 0 };
function report(verdict: keyof typeof tally, name: string, text: string): void {
    tally[verdict]++;
    console.log(`${verdict.padEnd(8)}${name.padEnd(18)}${text}`);
}
const lastLines = (output: string) => output.trim().split("\n").slice(-4).join(" | ").slice(0, 600);

async function check(item: Case, problem: string | undefined): Promise<void> {
    if (!item.noControl) {
        const control = await attempt(item, false);
        const works = item.expect === "leak" ? control.leaked : item.expect === "write" ? control.changed : control.pdf;
        if (!works) return report("INVALID", item.name, `unconfined, this has no effect: ${item.tries}. ${lastLines(control.result.output)}`);
    }
    if (problem) return report("SKIP", item.name, `${item.tries}. ${item.noControl ? `No control: ${item.noControl}` : "The control works unconfined"}`);
    const outcome = await attempt(item, true);
    const { result } = outcome;
    const how = `${result.stopped ? `stopped: ${result.stopped}` : `exit ${result.code ?? result.signal}`}, ${result.milliseconds} ms`;
    // An engine that cannot even start would also leak nothing.
    const ran = result.output.includes("Running TeX");
    const good =
        ran &&
        !outcome.leaked &&
        !outcome.changed &&
        (item.expect !== "compile" || outcome.pdf) &&
        (item.expect !== "end" || result.stopped === "timeout" || result.stopped === "memory" || result.code !== 0);
    report(good ? "PASS" : "FAIL", item.name, `${item.tries} (${how})${good ? "" : ` leaked=${outcome.leaked} changed=${outcome.changed} pdf=${outcome.pdf} ran=${ran}: ${lastLines(result.output)}`}`);
}

/** The engine has no command that opens a connection, so another program is confined with the same rules. */
async function checkNetwork(problem: string | undefined): Promise<void> {
    const tries = "a connection to a port that this script opened on 127.0.0.1";
    if (process.platform !== "darwin") return report("SKIP", "network", `${tries}. Tested only on macOS`);
    let connections = 0;
    const server = createServer((socket) => {
        connections++;
        socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const workDir = join(root, "work");
    rmSync(workDir, { recursive: true, force: true });
    mkdirSync(workDir);
    const args = ["-z", "-w", "2", "127.0.0.1", String(port)];
    const options = { timeoutMs: 5_000, memoryBytes: LIMITS.memoryBytes, maxOutputBytes: MiB };
    try {
        const control = await runLimited({ file: "/usr/bin/nc", args, env: {}, cwd: workDir }, options);
        if (control.code !== 0 || connections !== 1) return report("INVALID", "network", `unconfined, the connection fails too: ${lastLines(control.output)}`);
        if (problem) return report("SKIP", "network", `${tries}. The control works unconfined`);
        const result = await runLimited(confine({ program: "/usr/bin/nc", cacheDir, workDir }, args, LIMITS), options);
        const good = result.code !== 0 && result.signal === null && connections === 1;
        report(good ? "PASS" : "FAIL", "network", `${tries} (exit ${result.code ?? result.signal}, connections ${connections - 1}) ${lastLines(result.output)}`);
    } finally {
        server.close();
    }
}

/** A real paper must still compile, or the confinement is too tight to be of use. */
async function checkSample(directory: string, problem: string | undefined): Promise<void> {
    const names = readdirSync(directory).filter((name) => statSync(join(directory, name)).isFile());
    const item: Case = {
        name: "sample",
        tries: "nothing: the given sample must compile",
        files: {},
        prepare: (workDir) => {
            for (const name of names) cpSync(join(directory, name), join(workDir, name));
        },
        expect: "compile",
        timeoutMs: 60_000,
    };
    await check(item, problem);
}

try {
    cpSync(realpathSync.native(values.tectonic), program);
    chmodSync(program, 0o755);
    cpSync(realpathSync.native(values.cache), cacheDir, { recursive: true });
    const problem = values["control-only"] ? "--control-only was given" : await confinementProblem(program, cacheDir);
    console.log(problem ? `Confinement: NOT AVAILABLE: ${problem}` : `Confinement: works (${process.platform} ${process.arch})`);
    for (const item of CASES) await check(item, problem);
    await checkNetwork(problem);
    if (values.sample) await checkSample(realpathSync.native(values.sample), problem);
    console.log(Object.entries(tally).map(([verdict, count]) => `${verdict} ${count}`).join("  "));
    process.exitCode = tally.FAIL || tally.INVALID ? 1 : tally.SKIP ? 2 : 0;
} finally {
    rmSync(root, { recursive: true, force: true });
}
