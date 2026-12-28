/**
 * The real edge Worker, the real documents Worker, and the real raster Worker in one `wrangler dev` on 127.0.0.1, with local state only.
 *
 * Needs a build of the edge first: `cd workers/pika-edge && worker-build --release` (add `--no-opt` to skip wasm-opt).
 * The configuration starts from their `wrangler.toml.example` files, so a missing binding there shows up here.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { experimental_readRawConfig } from "wrangler";

const DOCS = join(import.meta.dirname, "..");
const EDGE = join(DOCS, "../pika-edge");
const RASTER = join(DOCS, "../pika-raster");
const EDGE_MAIN = join(EDGE, "build/worker/shim.mjs");
const START_MS = 120_000;

export const TENANTS = ["alice", "bob"] as const;
const INDEX_HTML = "<!doctype html><html><head><title>index of the test</title></head><body></body></html>";
export const FRAME_HTML = "<!doctype html><title>frame of the test</title>";

export interface StackOptions {
	/** A built web app. Without it, two small pages stand in for one. */
	assets?: string;
	/** Default: a free one, another with every start. */
	port?: number;
}
export interface Variant {
	enabled: boolean;
	/** False leaves the service binding out, as an incomplete deployment does. */
	bound: boolean;
}

/** One directory with state, assets, and credentials. Workers can be started on it again and again. */
export class Stack {
	readonly dir: string;
	readonly password = randomBytes(18).toString("base64url");
	readonly #secret = randomBytes(32).toString("base64url");
	#process: ChildProcess | undefined;
	#output = "";
	readonly #options: StackOptions;
	origin = "";

	constructor(options: StackOptions = {}) {
		this.#options = options;
		if (!existsSync(EDGE_MAIN)) throw new Error(`${EDGE_MAIN} is missing: run worker-build in workers/pika-edge first`);
		// Fonts and engine, before wrangler looks for them.
		execFileSync(process.execPath, [join(RASTER, "scripts/assets.mjs")], { stdio: ["ignore", "ignore", "inherit"] });
		this.dir = mkdtempSync(join(tmpdir(), "pika-docs-e2e-"));
		if (options.assets) return;
		mkdirSync(join(this.dir, "assets"));
		writeFileSync(join(this.dir, "assets/index.html"), INDEX_HTML);
		writeFileSync(join(this.dir, "assets/doc-frame.html"), FRAME_HTML);
	}

	#config(name: string, source: string, change: (config: Record<string, unknown>) => void): string {
		const dir = join(this.dir, name);
		mkdirSync(dir, { recursive: true });
		copyFileSync(join(source, "wrangler.toml.example"), join(dir, "example.toml"));
		const config = experimental_readRawConfig({ config: join(dir, "example.toml") }).rawConfig as Record<string, unknown>;
		change(config);
		const path = join(dir, "wrangler.json");
		writeFileSync(path, JSON.stringify(config, null, "\t"), { mode: 0o600 });
		return path;
	}

	async start(variant: Variant = { enabled: true, bound: true }): Promise<void> {
		if (this.#process) throw new Error("already running");
		const edge = this.#config("edge", EDGE, (config) => {
			config.main = EDGE_MAIN;
			delete config.build;
			config.assets = { ...(config.assets as object), directory: this.#options.assets ?? join(this.dir, "assets") };
			config.vars = {
				...(config.vars as object),
				PIKA_ALLOWED_UIDS: TENANTS.join(","),
				PIKA_AUTH_PASSWORD: this.password,
				PIKA_DOCS_ENABLED: String(variant.enabled),
				PIKA_DOCS_SECRET: this.#secret,
				PIKA_PRICES: "off",
			};
			config.services = variant.bound ? [{ binding: "PIKA_DOCS", service: "pika-docs" }] : [];
		});
		const docs = this.#config("docs", DOCS, (config) => {
			config.main = join(DOCS, "src/index.ts");
			config.vars = { PIKA_DOCS_SECRET: this.#secret };
		});
		const raster = this.#config("raster", RASTER, (config) => {
			config.main = join(RASTER, "src/index.ts");
			delete config.build;
			config.assets = { ...(config.assets as object), directory: join(RASTER, "fonts") };
		});
		const port = await freePort(this.#options.port);
		this.#output = "";
		const args = ["dev", "-c", edge, "-c", docs, "-c", raster, "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", String(await freePort()), "--persist-to", join(this.dir, "state"), "--local", "--show-interactive-dev-session=false"];
		const child = spawn(join(DOCS, "node_modules/.bin/wrangler"), args, {
			cwd: this.dir,
			// An own process group, so that workerd ends together with wrangler. No account and no telemetry.
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
			env: { PATH: process.env.PATH, HOME: join(this.dir, "home"), CI: "1", WRANGLER_SEND_METRICS: "false", CLOUDFLARE_CF_FETCH_ENABLED: "false" },
		});
		this.#process = child;
		for (const stream of [child.stdout, child.stderr]) stream?.on("data", (data: Buffer) => (this.#output += data.toString()));
		this.origin = `http://127.0.0.1:${port}`;
		const deadline = Date.now() + START_MS;
		for (;;) {
			if (child.exitCode !== null) throw new Error(`wrangler ended with ${child.exitCode}\n${this.output()}`);
			const status = await fetch(`${this.origin}/api/health`, { signal: AbortSignal.timeout(20_000) }).then(async (response) => {
				await response.arrayBuffer();
				return response.status;
			}, () => 0);
			if (status === 200) return;
			if (Date.now() > deadline) {
				await this.stop();
				throw new Error(`The Workers did not start (last status ${status})\n${this.output()}`);
			}
			await new Promise((r) => setTimeout(r, 250));
		}
	}

	/** As in a deployment whose web build is older than the frame. */
	removeFramePage(): void {
		rmSync(join(this.dir, "assets/doc-frame.html"));
	}

	/** Resolves when the Workers end without `stop`. */
	crashed(): Promise<void> {
		const child = this.#process;
		return new Promise((resolve) => child?.once("exit", () => this.#process === child && resolve()));
	}

	/** The end of what the Workers logged, for the message of a failed test. */
	output(): string {
		return this.#output.slice(-8_000);
	}

	async stop(): Promise<void> {
		const child = this.#process;
		this.#process = undefined;
		if (!child?.pid || child.exitCode !== null) return;
		const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()));
		process.kill(-child.pid, "SIGTERM");
		const force = setTimeout(() => process.kill(-child.pid!, "SIGKILL"), 10_000);
		await ended;
		clearTimeout(force);
	}

	async remove(): Promise<void> {
		await this.stop();
		rmSync(this.dir, { recursive: true, force: true });
	}
}

/** Fails when `wanted` is in use: wrangler would take another one. */
function freePort(wanted = 0): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(wanted, "127.0.0.1", () => {
			const { port } = server.address() as { port: number };
			server.close(() => resolve(port));
		});
	});
}
