/** Runs one confined process to its end, or stops it when it takes too long, too much memory, or prints too much. */
import { spawn } from "node:child_process";
import { sampleProcessGroupRssBytes } from "../lsp-framing.ts";
import type { Launch } from "./confine.ts";

export type StopReason = "timeout" | "memory" | "output" | "cancelled" | "unmeasured" | "caller";

export interface RunResult {
    code: number | null;
    signal: NodeJS.Signals | null;
    /** Set when the process did not end by itself. */
    stopped?: StopReason;
    /** Standard output and error in the order they came, cut at `maxOutputBytes`. */
    output: string;
    milliseconds: number;
}

export interface RunOptions {
    timeoutMs: number;
    memoryBytes: number;
    maxOutputBytes: number;
    signal?: AbortSignal;
    /** Called for every line; returning true stops the process with `caller`. */
    onLine?: (line: string) => boolean | void;
}

const MEASURE_MS = 200;
/** This many samples in a row without a size mean that the memory limit is not in force. */
const MAX_UNMEASURED = 10;

export function runLimited(launch: Launch, options: RunOptions): Promise<RunResult> {
    const { timeoutMs, memoryBytes, maxOutputBytes, signal, onLine } = options;
    return new Promise((resolve, reject) => {
        const started = performance.now();
        // A group of its own, so that everything it might have started is stopped with it.
        const child = spawn(launch.file, launch.args, { cwd: launch.cwd, env: launch.env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
        const chunks: Buffer[] = [];
        let bytes = 0;
        let rest = "";
        let stopped: StopReason | undefined;
        let ended = false;
        let unmeasured = 0;
        const stop = (reason: StopReason) => {
            if (stopped || ended) return;
            stopped = reason;
            try {
                if (child.pid) process.kill(-child.pid, "SIGKILL");
            } catch (error) {
                // Already gone: `close` follows.
                if ((error as NodeJS.ErrnoException).code !== "ESRCH") reject(error);
            }
        };
        const timer = setTimeout(() => stop("timeout"), timeoutMs);
        let sampling = false;
        const sampler = setInterval(async () => {
            if (sampling || !child.pid) return;
            sampling = true;
            const size = (await sampleProcessGroupRssBytes(new Set([child.pid]), 2_000)).get(child.pid);
            sampling = false;
            unmeasured = size === undefined ? unmeasured + 1 : 0;
            if (size !== undefined && size > memoryBytes) stop("memory");
            else if (unmeasured >= MAX_UNMEASURED) stop("unmeasured");
        }, MEASURE_MS);
        const onAbort = () => stop("cancelled");
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) onAbort();
        const finish = () => {
            ended = true;
            clearTimeout(timer);
            clearInterval(sampler);
            signal?.removeEventListener("abort", onAbort);
        };
        const receive = (chunk: Buffer) => {
            if (stopped) return;
            const room = maxOutputBytes - bytes;
            chunks.push(chunk.subarray(0, room));
            bytes += chunk.length;
            if (bytes > maxOutputBytes) return stop("output");
            if (!onLine) return;
            const lines = (rest + chunk.toString("utf8")).split("\n");
            rest = lines.pop()!;
            for (const line of lines) if (onLine(line)) return stop("caller");
        };
        child.stdout.on("data", receive);
        child.stderr.on("data", receive);
        child.on("error", (error) => {
            finish();
            reject(error);
        });
        child.on("close", (code, killedBy) => {
            finish();
            resolve({ code, signal: killedBy, ...(stopped && { stopped }), output: Buffer.concat(chunks).toString("utf8"), milliseconds: Math.round(performance.now() - started) });
        });
    });
}
