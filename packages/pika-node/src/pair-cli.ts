/**
 * `pika-node pair [--no-open] [--qr] [--url <origin>] [--print-link]` and join-link helper.
 *
 * Refuses by default inside agent sessions or non-interactive terminals so one-time pairing
 * secrets never leak into LLM transcripts unless `--print-link` is explicitly passed.
 * Tokens live strictly in the running daemon's memory and are requested over `$PIKA_NODE_HOME/run/daemon.sock`.
 */
import { spawn } from "node:child_process";
import { fingerprintHexToBase64Url, formatPairLink } from "@pika/protocol/protocol";
import { encodeQrMatrix, renderQrTerminal } from "@pika/protocol/qr";
import type { PairTokenStatus } from "./pair-tokens.ts";
import { ensureDirs, type Paths } from "./paths.ts";
import { connectLocalDaemon, DaemonNotRunningError, DaemonUnresponsiveError, localDaemonRequest } from "./socket.ts";
import { loadConfig } from "./store.ts";

const AGENT_SESSION_ENV_VARS = [
	"PIKA_AGENT_SESSION",
	"PI_CODING_AGENT",
	"ORCA_SESSION_ID",
	"CLAUDECODE",
	"CLAUDE_CODE",
	"CODEX_CI",
	"CODEX_SANDBOX",
	"CURSOR_AGENT",
	"AMP_CURRENT_THREAD_ID",
	"AIDER_SESSION",
	"OPENCODE",
] as const;

function isTruthyEnvValue(value: string | undefined): boolean {
	if (value === undefined) return false;
	const normalized = value.trim().toLowerCase();
	return normalized.length > 0 && normalized !== "0" && normalized !== "false";
}

/** Returns the first agent-session environment variable set in `env`, or `undefined` in a normal shell. */
export function detectAgentSessionEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
	for (const key of AGENT_SESSION_ENV_VARS) {
		if (isTruthyEnvValue(env[key])) return key;
	}
	return undefined;
}

/** Enforces the human-terminal / non-agent safety guard before creating or printing any one-time pair link. */
export function checkPairLinkGuard(options: {
	env?: NodeJS.ProcessEnv;
	stdoutIsTTY: boolean;
	stdinIsTTY: boolean;
	printLink: boolean;
}): { ok: true } | { ok: false; reason: string } {
	if (options.printLink) return { ok: true };
	const agentVar = detectAgentSessionEnv(options.env ?? process.env);
	if (agentVar) {
		return {
			ok: false,
			reason: `refused inside an agent session (${agentVar}); run \`pika-node pair\` directly in your own terminal so the one-time link never enters a transcript (pass --print-link only to override)`,
		};
	}
	if (!options.stdoutIsTTY || !options.stdinIsTTY) {
		return {
			ok: false,
			reason: "refused without an interactive human terminal (pass --print-link to print the one-time link anyway)",
		};
	}
	return { ok: true };
}

export function resolveGuiOpener(options: {
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	stdoutIsTTY: boolean;
	noOpen: boolean;
}): { cmd: string; args: (url: string) => string[] } | undefined {
	if (options.noOpen || !options.stdoutIsTTY) return undefined;
	const env = options.env ?? process.env;
	if (detectAgentSessionEnv(env)) return undefined;
	if (env.SSH_CONNECTION || env.SSH_TTY) return undefined;
	const platform = options.platform ?? process.platform;
	if (platform === "darwin") return { cmd: "open", args: (url) => [url] };
	if (platform === "linux" && (env.DISPLAY || env.WAYLAND_DISPLAY)) {
		return { cmd: "xdg-open", args: (url) => [url] };
	}
	return undefined;
}

function defaultOpenUrl(cmd: string, args: string[]): void {
	try {
		const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
		child.on("error", () => {});
		child.unref();
	} catch {
		/* ignore */
	}
}

interface LocalPairCreateResult {
	pid: string;
	secret: string;
	nodeId: string;
	nodeFingerprint: string;
	remainingMs: number;
}

export interface PairCliDeps {
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	stdout?: Pick<NodeJS.WritableStream, "write"> & { isTTY?: boolean };
	stderr?: Pick<NodeJS.WritableStream, "write">;
	stdinIsTTY?: boolean;
	openUrl?: (cmd: string, args: string[]) => void;
	pollIntervalMs?: number;
	onSigint?: (handler: () => void) => () => void;
}

/**
 * Executes `pika-node pair [--no-open] [--qr] [--url <origin>] [--print-link]`.
 * Returns the process exit code (`0` connected, `1` error/expired/refused, `130` SIGINT).
 */
export async function runPairCommand(p: Paths, args: string[], deps: PairCliDeps = {}): Promise<number> {
	const env = deps.env ?? process.env;
	const stdout = deps.stdout ?? process.stdout;
	const stderr = deps.stderr ?? process.stderr;
	const stdoutIsTTY = Boolean(stdout.isTTY);
	const stdinIsTTY = deps.stdinIsTTY ?? Boolean(process.stdin.isTTY);
	const openUrl = deps.openUrl ?? defaultOpenUrl;
	const pollIntervalMs = Math.max(10, deps.pollIntervalMs ?? 250);

	let noOpen = false;
	let showQr = false;
	let printLink = false;
	let urlOverride: string | undefined;

	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--no-open") {
			noOpen = true;
		} else if (arg === "--qr") {
			showQr = true;
		} else if (arg === "--print-link") {
			printLink = true;
		} else if (arg === "--url") {
			const next = args[++i];
			if (!next) {
				stderr.write("pika-node pair: --url requires an http(s) origin\n");
				return 1;
			}
			urlOverride = next;
		} else if (arg.startsWith("--url=")) {
			urlOverride = arg.slice("--url=".length);
		} else {
			stderr.write(
				`pika-node pair: unknown option ${arg}\nusage: pika-node pair [--no-open] [--qr] [--url <origin>] [--print-link]\n`,
			);
			return 1;
		}
	}

	const guard = checkPairLinkGuard({ env, stdoutIsTTY, stdinIsTTY, printLink });
	if (!guard.ok) {
		stderr.write(`pika-node pair: ${guard.reason}\n`);
		return 1;
	}

	ensureDirs(p);

	let configServerUrl: string | undefined;
	try {
		configServerUrl = loadConfig(p).server?.url;
	} catch (error) {
		stderr.write(`pika-node pair: ${(error as Error).message}\n`);
		return 1;
	}

	// Never trust server-advertised URLs: use explicit --url or the server address configured at setup.
	const rawOrigin = (urlOverride ?? configServerUrl ?? "").trim();
	if (!rawOrigin || !/^https?:\/\/[^/\s]+/.test(rawOrigin)) {
		stderr.write("pika-node pair: no valid server origin configured (pass --url https://<origin>)\n");
		return 1;
	}
	const origin = rawOrigin.replace(/\/+$/, "");

	let daemon: Awaited<ReturnType<typeof connectLocalDaemon>>;
	try {
		daemon = await connectLocalDaemon(p.socket);
	} catch (error) {
		if (error instanceof DaemonNotRunningError) {
			stderr.write("pika-node pair: daemon is not running (start it with `pika-node start` first)\n");
			return 1;
		}
		stderr.write(`pika-node pair: ${(error as Error).message}\n`);
		return 1;
	}

	let created: LocalPairCreateResult;
	try {
		created = await daemon.request<LocalPairCreateResult>("local.pair_create");
	} catch (error) {
		daemon.close();
		stderr.write(`pika-node pair: ${(error as Error).message}\n`);
		return 1;
	}

	const nodeFingerprintB64 = fingerprintHexToBase64Url(created.nodeFingerprint);
	if (!nodeFingerprintB64) {
		daemon.close();
		stderr.write("pika-node pair: failed to encode node fingerprint\n");
		return 1;
	}

	const link = formatPairLink({
		origin,
		nodeId: created.nodeId,
		pid: created.pid,
		secret: created.secret,
		nodeFingerprintB64,
		mode: "direct",
	});

	stdout.write(`One-time pair link (expires in 5 minutes):\n${link}\n`);
	if (showQr) {
		stdout.write(`\n${renderQrTerminal(encodeQrMatrix(link))}\n`);
	}

	const opener = resolveGuiOpener({
		platform: deps.platform,
		env,
		stdoutIsTTY,
		noOpen,
	});
	if (opener) {
		openUrl(opener.cmd, opener.args(link));
	}

	return await new Promise<number>((resolve) => {
		let settled = false;
		let cancelling = false;
		let timer: ReturnType<typeof setInterval> | undefined;
		let polling = false;
		let removeSigint: (() => void) | undefined;

		const onTermSignal = () => {
			cancelling = true;
			void daemon.request("local.pair_cancel", { pid: created.pid }).catch(() => {});
			finish(143);
		};
		const onHupSignal = () => {
			cancelling = true;
			void daemon.request("local.pair_cancel", { pid: created.pid }).catch(() => {});
			finish(129);
		};
		const onQuitSignal = () => {
			cancelling = true;
			void daemon.request("local.pair_cancel", { pid: created.pid }).catch(() => {});
			finish(131);
		};

		const detachProcessHooks = () => {
			process.off("SIGTERM", onTermSignal);
			process.off("SIGHUP", onHupSignal);
			process.off("SIGQUIT", onQuitSignal);
		};

		const finish = (code: number) => {
			if (settled) return;
			settled = true;
			if (timer) clearInterval(timer);
			removeSigint?.();
			detachProcessHooks();
			daemon.close();
			resolve(code);
		};

		process.once("SIGTERM", onTermSignal);
		process.once("SIGHUP", onHupSignal);
		process.once("SIGQUIT", onQuitSignal);

		daemon.onClose(() => {
			if (settled || cancelling) return;
			stdout.write("Link is no longer valid (daemon stopped); nothing was connected.\n");
			finish(1);
		});

		const onSigint = () => {
			if (cancelling || settled) return;
			cancelling = true;
			if (timer) clearInterval(timer);
			stderr.write("\nPair link cancelled; nothing was connected.\n");
			void daemon
				.request("local.pair_cancel", { pid: created.pid })
				.catch(() => {})
				.finally(() => finish(130));
		};

		if (deps.onSigint) {
			removeSigint = deps.onSigint(onSigint);
		} else {
			process.once("SIGINT", onSigint);
			removeSigint = () => process.off("SIGINT", onSigint);
		}

		const poll = () => {
			if (settled || cancelling || polling) return;
			polling = true;
			void daemon
				.request<{ status: PairTokenStatus | null }>("local.pair_status", { pid: created.pid })
				.then(({ status }) => {
					polling = false;
					if (settled || cancelling) return;
					if (!status) {
						stdout.write("Link is no longer valid; nothing was connected.\n");
						finish(1);
						return;
					}
					if (status.state === "used") {
						const label = status.requesterLabel || "Browser";
						const prefix = (status.requesterFp ?? "").slice(0, 20);
						stdout.write(`Connected: ${label} (remove anytime with: pika-node clients remove ${prefix})\n`);
						finish(0);
						return;
					}
					if (status.state === "expired") {
						stdout.write("Link expired; nothing was connected.\n");
						finish(1);
						return;
					}
					if (status.state === "cancelled") {
						stdout.write("Link cancelled; nothing was connected.\n");
						finish(1);
					}
				})
				.catch((error: unknown) => {
					polling = false;
					if (settled || cancelling) return;
					if (error instanceof DaemonUnresponsiveError) return;
					stdout.write("Link is no longer valid (daemon stopped); nothing was connected.\n");
					finish(1);
				});
		};

		poll();
		if (!settled) {
			timer = setInterval(poll, pollIntervalMs);
		}
	});
}

/**
 * After `pika-node join` finishes, asks the running daemon over its local socket to mint a
 * one-time direct pair link when running in an interactive human terminal (or with `--print-link`);
 * otherwise creates NO token and instructs the user to run `pika-node pair`.
 */
export async function maybePrintJoinPairLink(
	p: Paths,
	options: {
		nodeId: string;
		origin: string;
		printLink: boolean;
		env?: NodeJS.ProcessEnv;
		stdout?: Pick<NodeJS.WritableStream, "write"> & { isTTY?: boolean };
		stdinIsTTY?: boolean;
	},
): Promise<{ printed: boolean; pid?: string; link?: string }> {
	const stdout = options.stdout ?? process.stdout;
	const guard = checkPairLinkGuard({
		env: options.env ?? process.env,
		stdoutIsTTY: Boolean(stdout.isTTY),
		stdinIsTTY: options.stdinIsTTY ?? Boolean(process.stdin.isTTY),
		printLink: options.printLink,
	});
	if (!guard.ok) {
		stdout.write("Run `pika-node pair` in your own terminal to get a one-time link to connect your browser.\n");
		return { printed: false };
	}

	let created: LocalPairCreateResult;
	try {
		created = await localDaemonRequest<LocalPairCreateResult>(p.socket, "local.pair_create");
	} catch (error) {
		const msg =
			error instanceof DaemonNotRunningError
				? "Daemon is not running; start it with `pika-node start` and run `pika-node pair` to connect your browser.\n"
				: `Could not create a pair link (${(error as Error).message}); run \`pika-node pair\` once the daemon is online.\n`;
		stdout.write(msg);
		return { printed: false };
	}

	const nodeFingerprintB64 = fingerprintHexToBase64Url(created.nodeFingerprint);
	if (!nodeFingerprintB64) return { printed: false };

	const link = formatPairLink({
		origin: options.origin.replace(/\/+$/, ""),
		nodeId: created.nodeId || options.nodeId,
		pid: created.pid,
		secret: created.secret,
		nodeFingerprintB64,
		mode: "direct",
	});
	stdout.write(`One-time pair link (expires in 5 minutes):\n${link}\n`);
	return { printed: true, pid: created.pid, link };
}
