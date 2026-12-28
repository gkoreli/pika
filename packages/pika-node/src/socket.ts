/**
 * The daemon's unix socket `~/.pika-node/run/daemon.sock` (NODE.md §6): NDJSON, first a `hello` with
 * `role: "client"` (`pika-node attach` over ssh and local idle probes, speaking inner messages without the E2E layer).
 */
import { closeSync, openSync, rmSync, statSync, unlinkSync } from "node:fs";
import { connect, type Server, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import {
	encodeLine,
	LineDecoder,
	LineTooLong,
	type NodeMessage,
	PROTOCOL_VERSION,
	parseJson,
	parseSocketHello,
	timing,
} from "@pika/protocol/protocol";
import type { Daemon, Peer } from "./daemon.ts";

import { VERSION } from "./paths.ts";

class SocketPeer implements Peer {
	readonly name: string;
	readonly channelId: string;
	readonly clientFingerprint = "local-socket-admin";
	readonly clientLabel = "local attach";
	readonly role = "admin" as const;
	readonly isLocal = true;
	#socket: Socket;
	constructor(socket: Socket, name: string) {
		this.#socket = socket;
		this.name = name;
		this.channelId = `local-${name}`;
	}
	get closed(): boolean {
		return this.#socket.destroyed || !this.#socket.writable;
	}
	send(message: NodeMessage): void {
		if (!this.closed) this.#socket.write(encodeLine(message));
	}
	buffered(): number {
		return this.#socket.writableLength;
	}
}

let connections = 0;

/** Serves one local client socket connection until it closes. */
export function accept(daemon: Daemon, socket: Socket, log: (line: string) => void): void {
	const decoder = new LineDecoder();
	const name = `socket#${++connections}`;
	let peer: SocketPeer | undefined;
	const helloTimer = setTimeout(() => socket.destroy(), timing.helloTimeoutMs);

	socket.setEncoding("utf8");
	socket.on("data", (chunk: string) => {
		let lines: string[];
		try {
			lines = decoder.push(chunk);
		} catch (error) {
			if (error instanceof LineTooLong) log(`${name}: ${error.message}; closing`);
			socket.destroy();
			return;
		}
		for (const line of lines) {
			const value = parseJson(line);
			if (peer) {
				daemon.handle(peer, value);
				continue;
			}
			const parsed = parseSocketHello(value);
			if (!parsed.ok) {
				log(`${name}: first line is not a valid client hello; closing`);
				socket.destroy();
				return;
			}
			clearTimeout(helloTimer);
			if (parsed.message.protocolVersion !== PROTOCOL_VERSION) {
				if (!socket.destroyed) {
					socket.write(
						encodeLine({
							type: "reply",
							id: "hello",
							error: { code: "unsupported_version", message: `this daemon speaks protocol ${PROTOCOL_VERSION}` },
						}),
					);
				}
				socket.end();
				return;
			}
			peer = new SocketPeer(socket, `${name} (attach)`);
			daemon.addPeer(peer);
		}
	});
	socket.on("error", () => {});
	socket.on("close", () => {
		clearTimeout(helloTimer);
		if (peer) daemon.removePeer(peer);
	});
}

// ---------------------------------------------------------------------------------------------------------------
// Binding (after plugins/pika-relay/src/broker.ts)

function listen(server: Server, path: string): Promise<void> {
	return new Promise((resolve, reject) => {
		const onError = (error: Error) => {
			server.removeListener("listening", onListening);
			reject(error);
		};
		const onListening = () => {
			server.removeListener("error", onError);
			resolve();
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(path);
	});
}

/** Error when no daemon is listening on `daemon.sock` (`ENOENT`/`ECONNREFUSED`). */
export class DaemonNotRunningError extends Error {
	constructor(message = "daemon is not running") {
		super(message);
		this.name = "DaemonNotRunningError";
	}
}

/** Error when a daemon IS listening on `daemon.sock` but did not answer in time. */
export class DaemonUnresponsiveError extends Error {
	constructor(message = "running daemon did not respond") {
		super(message);
		this.name = "DaemonUnresponsiveError";
	}
}

/** Structured error reply returned by a running daemon on `daemon.sock`. */
export class LocalDaemonRequestError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = "LocalDaemonRequestError";
		this.code = code;
	}
}

export interface LocalDaemonClient {
	request<T = Record<string, unknown>>(type: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
	close(): void;
	onClose(listener: () => void): void;
}

/** Opens a local NDJSON client session to `$PIKA_NODE_HOME/run/daemon.sock` (completing `hello` -> `welcome`). */
export function connectLocalDaemon(socketPath: string, timeoutMs = 2_000): Promise<LocalDaemonClient> {
	return new Promise((resolve, reject) => {
		const socket = connect(socketPath);
		const decoder = new LineDecoder();
		let connected = false;
		let ready = false;
		let settled = false;
		let closed = false;
		let seq = 0;
		const pending = new Map<
			string,
			{ resolve: (result: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
		>();
		const closeListeners = new Set<() => void>();

		const rejectInitial = (error: Error) => {
			if (settled) return;
			settled = true;
			clearTimeout(connectTimer);
			reject(error);
		};

		const failAll = (error: Error) => {
			for (const entry of pending.values()) {
				clearTimeout(entry.timer);
				entry.reject(error);
			}
			pending.clear();
		};

		const connectTimer = setTimeout(() => {
			if (!ready) {
				rejectInitial(
					connected
						? new DaemonUnresponsiveError("running daemon did not confirm on local socket")
						: new DaemonUnresponsiveError("timed out waiting for daemon socket"),
				);
				socket.destroy();
			}
		}, timeoutMs);
		connectTimer.unref?.();

		socket.setEncoding("utf8");
		socket.once("connect", () => {
			connected = true;
			socket.write(encodeLine({ type: "hello", role: "client", version: VERSION, protocolVersion: PROTOCOL_VERSION }));
		});
		socket.on("data", (chunk: string) => {
			let lines: string[];
			try {
				lines = decoder.push(chunk);
			} catch (error) {
				socket.destroy();
				if (!ready) reject(error as Error);
				return;
			}
			for (const line of lines) {
				const msg = parseJson(line) as Record<string, unknown> | undefined;
				if (!msg || typeof msg !== "object") continue;
				if (!ready && msg.type === "welcome") {
					ready = true;
					settled = true;
					clearTimeout(connectTimer);
					resolve({
						request<T = Record<string, unknown>>(
							type: string,
							params: Record<string, unknown> = {},
							reqTimeoutMs = 5_000,
						): Promise<T> {
							if (closed) return Promise.reject(new DaemonNotRunningError("daemon socket closed"));
							const id = `loc-${++seq}`;
							return new Promise<T>((res, rej) => {
								const timer = setTimeout(() => {
									pending.delete(id);
									rej(new DaemonUnresponsiveError(`running daemon did not confirm ${type}`));
								}, reqTimeoutMs);
								timer.unref?.();
								pending.set(id, { resolve: res as (v: unknown) => void, reject: rej, timer });
								socket.write(encodeLine({ type, id, ...params }));
							});
						},
						close() {
							closed = true;
							socket.destroy();
						},
						onClose(listener) {
							closeListeners.add(listener);
						},
					});
					continue;
				}
				if (msg.type === "reply" && typeof msg.id === "string") {
					const entry = pending.get(msg.id);
					if (!entry) continue;
					pending.delete(msg.id);
					clearTimeout(entry.timer);
					const err = msg.error as { code?: string; message?: string } | undefined;
					if (err) {
						entry.reject(new LocalDaemonRequestError(err.code || "error", err.message || err.code || "daemon request failed"));
					} else {
						entry.resolve(msg.result);
					}
				}
			}
		});
		socket.on("error", (error: NodeJS.ErrnoException) => {
			clearTimeout(connectTimer);
			const wrapped =
				error.code === "ENOENT" || error.code === "ECONNREFUSED"
					? new DaemonNotRunningError("daemon is not running")
					: error;
			if (!ready) rejectInitial(wrapped);
			else failAll(wrapped);
		});
		socket.on("close", () => {
			clearTimeout(connectTimer);
			closed = true;
			if (!ready) {
				rejectInitial(
					connected
						? new DaemonUnresponsiveError("running daemon closed local socket before confirming")
						: new DaemonNotRunningError("daemon socket closed before welcome"),
				);
			} else {
				failAll(new DaemonNotRunningError("daemon stopped"));
			}
			for (const listener of closeListeners) listener();
		});
	});
}

/** Convenience one-shot local RPC to the running daemon. */
export async function localDaemonRequest<T = Record<string, unknown>>(
	socketPath: string,
	type: string,
	params: Record<string, unknown> = {},
	timeoutMs = 5_000,
): Promise<T> {
	const client = await connectLocalDaemon(socketPath, timeoutMs);
	try {
		return await client.request<T>(type, params, timeoutMs);
	} finally {
		client.close();
	}
}

/** Whether a daemon answers on `path`. */
export function alive(path: string): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = connect(path);
		const done = (value: boolean) => {
			socket.destroy();
			resolve(value);
		};
		socket.once("connect", () => done(true));
		socket.once("error", () => done(false));
		setTimeout(() => done(false), 1_000).unref();
	});
}

/**
 * Binds the daemon socket; false when another daemon answers on it. A socket file nobody answers on is stale:
 * it is replaced under `daemon.sock.lock`, so two daemons starting at once cannot each replace the other's.
 */
export async function bind(server: Server, path: string): Promise<boolean> {
	const lock = `${path}.lock`;
	for (let attempt = 0; attempt < 100; attempt++) {
		try {
			await listen(server, path);
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
		}
		if (await alive(path)) return false;
		let fd: number;
		try {
			fd = openSync(lock, "wx", 0o600);
		} catch {
			try {
				if (Date.now() - statSync(lock).mtimeMs > 5_000) unlinkSync(lock);
			} catch {
				/* gone */
			}
			await sleep(50);
			continue;
		}
		try {
			if (await alive(path)) return false;
			rmSync(path, { force: true });
			try {
				await listen(server, path);
				return true;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
			}
		} finally {
			closeSync(fd);
			rmSync(lock, { force: true });
		}
	}
	throw new Error(`could not bind ${path}`);
}
