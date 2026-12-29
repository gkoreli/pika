/**
 * Zero-dependency macOS in-app auto-updater powered by Electron's built-in `autoUpdater`
 * (`Squirrel.Mac`) and the component-scoped `desktop-stable` release channel (`RFC-002 §5`,
 * `COMPATIBILITY.md §1.5`).
 *
 * Security invariants:
 * - Feed URL defaults to the hardcoded `desktop-stable` GitHub Release URL and NEVER reads
 *   `PIKA_URL`. Any explicit test/env override is gated through `resolveSafeUpdateOrigin`.
 * - Manifest JSON shape, HTTPS zip URL, and monotonic `(version, buildNumber)` are strictly
 *   validated before invoking Squirrel.Mac so downgrades and redundant downloads are blocked.
 * - Squirrel.Mac natively enforces Apple Developer ID Team ID + bundle ID designated
 *   requirement signature verification before swapping the bundle on disk.
 * - `restart()` refuses to interrupt active local `pika-node` agent runs when
 *   `stopLocalNodeOnQuit` is enabled.
 */
import { BUILD_NUMBER } from "@pika/node/setup";
import { app, autoUpdater, net } from "electron";
import type { DesktopUpdateRestartResult, DesktopUpdateState } from "../shared/ipc";
import type { LocalNodeController } from "./localNode";
import { resolveSafeUpdateOrigin } from "./security";

export const DEFAULT_DESKTOP_RELEASE_REPO = "minhuw/pika";
export const DEFAULT_DESKTOP_UPDATE_FEED_URL = `https://github.com/${DEFAULT_DESKTOP_RELEASE_REPO}/releases/download/desktop-stable/pika-desktop-manifest.json`;

export const STARTUP_CHECK_DELAY_MS = 20_000;
export const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const MANIFEST_FETCH_TIMEOUT_MS = 15_000;

const SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const ISO_UTC_SECOND_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

export interface DesktopUpdateManifest {
	version: string;
	buildNumber: number;
	url: string;
	sha256: string;
	size: number;
	pub_date?: string;
	notes?: string;
}

export interface AutoUpdaterAdapter {
	setFeedURL(options: { url: string }): void;
	checkForUpdates(): void;
	quitAndInstall(): void;
	on(event: string, listener: (...args: unknown[]) => void): unknown;
	removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
	off?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface DesktopUpdaterOptions {
	platform?: NodeJS.Platform;
	isPackaged?: boolean;
	disabled?: boolean;
	currentVersion?: string;
	currentBuildNumber?: number;
	feedUrl?: string;
	env?: NodeJS.ProcessEnv;
	getPikaOrigin?: () => string | null | undefined;
	localNode?: Pick<LocalNodeController, "getStopLocalNodeOnQuit" | "confirmDaemonIdle">;
	autoUpdater?: AutoUpdaterAdapter;
	fetchFn?: (input: string, init?: RequestInit) => Promise<Response>;
	onStateChange?: (state: DesktopUpdateState) => void;
	startupDelayMs?: number;
	intervalMs?: number;
	now?: () => number;
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function parseSemver(version: string): [number, number, number] | null {
	const trimmed = version.trim();
	if (!SEMVER_RE.test(trimmed)) return null;
	const parts = trimmed.split(".").map(Number);
	return parts.length === 3 && parts.every((n) => Number.isSafeInteger(n) && n >= 0) ? [parts[0]!, parts[1]!, parts[2]!] : null;
}

export function compareSemver(a: string, b: string): number {
	const pa = parseSemver(a);
	const pb = parseSemver(b);
	if (!pa || !pb) return 0;
	for (let i = 0; i < 3; i += 1) {
		if (pa[i]! !== pb[i]!) return pa[i]! < pb[i]! ? -1 : 1;
	}
	return 0;
}

export function resolveDesktopUpdateFeedUrl(options: {
	envFeedUrl?: string | null;
	pikaOrigin?: string | null;
	defaultFeedUrl?: string;
}): { ok: true; url: string } | { ok: false; error: string } {
	const rawOverride = options.envFeedUrl?.trim();
	const candidate = rawOverride || options.defaultFeedUrl || DEFAULT_DESKTOP_UPDATE_FEED_URL;
	const safeOrigin = resolveSafeUpdateOrigin(candidate, options.pikaOrigin);
	if (!safeOrigin) {
		return {
			ok: false,
			error: "Update feed URL rejected: updates must use an HTTPS origin independent of the configured Pika server.",
		};
	}
	try {
		const parsed = new URL(candidate);
		if (parsed.protocol !== "https:" || parsed.origin !== safeOrigin) {
			return { ok: false, error: "Update feed URL must use HTTPS." };
		}
		return { ok: true, url: parsed.toString() };
	} catch {
		return { ok: false, error: "Invalid update feed URL." };
	}
}

export function validateDesktopManifest(
	raw: unknown,
	pikaOrigin?: string | null,
): { ok: true; manifest: DesktopUpdateManifest } | { ok: false; error: string } {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { ok: false, error: "Invalid update manifest: expected a JSON object." };
	}
	const rec = raw as Record<string, unknown>;
	const version = typeof rec.version === "string" ? rec.version.trim() : "";
	if (!SEMVER_RE.test(version)) {
		return { ok: false, error: "Invalid update manifest: missing or malformed SemVer version." };
	}
	const buildNumber = rec.buildNumber;
	if (typeof buildNumber !== "number" || !Number.isSafeInteger(buildNumber) || buildNumber < 1) {
		return { ok: false, error: "Invalid update manifest: buildNumber must be a positive integer." };
	}
	const url = typeof rec.url === "string" ? rec.url.trim() : "";
	const safeOrigin = resolveSafeUpdateOrigin(url, pikaOrigin);
	if (!safeOrigin) {
		return {
			ok: false,
			error: "Invalid update manifest: download URL must use an HTTPS origin independent of the Pika server.",
		};
	}
	let parsedUrl: URL;
	try {
		parsedUrl = new URL(url);
	} catch {
		return { ok: false, error: "Invalid update manifest: malformed download URL." };
	}
	if (parsedUrl.protocol !== "https:" || !parsedUrl.pathname.endsWith(".zip")) {
		return { ok: false, error: "Invalid update manifest: download URL must point to an HTTPS .zip archive." };
	}
	const sha256 = typeof rec.sha256 === "string" ? rec.sha256.trim().toLowerCase() : "";
	if (!SHA256_RE.test(sha256)) {
		return { ok: false, error: "Invalid update manifest: sha256 must be 64 lowercase hex characters." };
	}
	const size = rec.size;
	if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) {
		return { ok: false, error: "Invalid update manifest: size must be a positive integer." };
	}
	if (rec.pub_date !== undefined) {
		if (typeof rec.pub_date !== "string" || !ISO_UTC_SECOND_RE.test(rec.pub_date.trim()) || !Number.isFinite(Date.parse(rec.pub_date.trim()))) {
			return { ok: false, error: "Invalid update manifest: pub_date must be a second-precision ISO 8601 UTC timestamp." };
		}
	}
	if (rec.notes !== undefined && typeof rec.notes !== "string") {
		return { ok: false, error: "Invalid update manifest: notes must be a string." };
	}

	return {
		ok: true,
		manifest: {
			version,
			buildNumber,
			url: parsedUrl.toString(),
			sha256,
			size,
			...(typeof rec.pub_date === "string" && rec.pub_date.trim() ? { pub_date: rec.pub_date.trim() } : {}),
			...(typeof rec.notes === "string" && rec.notes.trim() ? { notes: rec.notes.trim() } : {}),
		},
	};
}

/**
 * Returns true strictly when `manifest` is an upgrade over `(currentVersion, currentBuildNumber)`.
 * Rejects SemVer downgrades, buildNumber downgrades, and equal releases.
 */
export function isManifestNewer(
	manifest: Pick<DesktopUpdateManifest, "version" | "buildNumber">,
	currentVersion: string,
	currentBuildNumber?: number,
): boolean {
	const currentSemver = parseSemver(currentVersion);
	const candidateSemver = parseSemver(manifest.version);
	if (!candidateSemver) return false;
	if (currentSemver) {
		const cmp = compareSemver(manifest.version, currentVersion);
		if (cmp < 0) return false;
		if (currentBuildNumber !== undefined && Number.isSafeInteger(currentBuildNumber) && currentBuildNumber >= 1) {
			if (manifest.buildNumber < currentBuildNumber) return false;
			return manifest.buildNumber > currentBuildNumber || cmp > 0;
		}
		return cmp > 0;
	}
	if (currentBuildNumber !== undefined && Number.isSafeInteger(currentBuildNumber) && currentBuildNumber >= 1) {
		return manifest.buildNumber > currentBuildNumber;
	}
	return false;
}

export class DesktopUpdater {
	private readonly supported: boolean;
	private readonly currentVersion: string;
	private readonly currentBuildNumber: number | undefined;
	private readonly feedUrlOverride: string | undefined;
	private readonly getPikaOrigin: () => string | null | undefined;
	private readonly localNode?: Pick<LocalNodeController, "getStopLocalNodeOnQuit" | "confirmDaemonIdle">;
	private readonly updaterAdapter: AutoUpdaterAdapter;
	private readonly fetchFn: (input: string, init?: RequestInit) => Promise<Response>;
	private readonly onStateChange?: (state: DesktopUpdateState) => void;
	private readonly startupDelayMs: number;
	private readonly intervalMs: number;
	private readonly now: () => number;

	private state: DesktopUpdateState;
	private checkInFlight: Promise<DesktopUpdateState> | null = null;
	private startupTimer: ReturnType<typeof setTimeout> | null = null;
	private intervalTimer: ReturnType<typeof setInterval> | null = null;
	private disposed = false;
	private readonly boundListeners: Array<[string, (...args: unknown[]) => void]> = [];

	constructor(options: DesktopUpdaterOptions = {}) {
		const platform = options.platform ?? process.platform;
		const isPackaged = options.isPackaged ?? app.isPackaged;
		this.supported = platform === "darwin" && isPackaged && options.disabled !== true;
		this.currentVersion = options.currentVersion ?? (typeof app?.getVersion === "function" ? app.getVersion() : "0.0.0");
		this.currentBuildNumber = options.currentBuildNumber ?? BUILD_NUMBER;
		const env = options.env ?? process.env;
		this.feedUrlOverride = options.feedUrl?.trim() || env.PIKA_DESKTOP_UPDATE_URL?.trim() || undefined;
		this.getPikaOrigin = options.getPikaOrigin ?? (() => null);
		this.localNode = options.localNode;
		this.updaterAdapter = options.autoUpdater ?? autoUpdater;
		this.fetchFn = options.fetchFn ?? ((input, init) => net.fetch(input, init));
		this.onStateChange = options.onStateChange;
		this.startupDelayMs = options.startupDelayMs ?? STARTUP_CHECK_DELAY_MS;
		this.intervalMs = options.intervalMs ?? CHECK_INTERVAL_MS;
		this.now = options.now ?? (() => Date.now());

		this.state = {
			status: this.supported ? "idle" : "unsupported",
			currentVersion: this.currentVersion,
			...(this.currentBuildNumber !== undefined ? { currentBuildNumber: this.currentBuildNumber } : {}),
		};

		if (this.supported) {
			this.attachUpdaterListeners();
		}
	}

	private attachUpdaterListeners(): void {
		const bind = (event: string, listener: (...args: unknown[]) => void) => {
			this.boundListeners.push([event, listener]);
			this.updaterAdapter.on(event, listener);
		};
		bind("checking-for-update", () => {
			if (this.disposed || this.state.status === "downloading" || this.state.status === "downloaded") return;
			this.setState({ ...this.state, status: "checking", error: undefined });
		});
		bind("update-available", () => {
			if (this.disposed || this.state.status === "downloaded") return;
			this.setState({ ...this.state, status: "downloading", error: undefined });
		});
		bind("update-not-available", () => {
			if (this.disposed || this.state.status === "downloaded") return;
			this.setState({
				status: "up-to-date",
				currentVersion: this.currentVersion,
				...(this.currentBuildNumber !== undefined ? { currentBuildNumber: this.currentBuildNumber } : {}),
				checkedAt: this.now(),
			});
		});
		bind("update-downloaded", (_event, releaseNotes, releaseName) => {
			if (this.disposed) return;
			const versionFromEvent = typeof releaseName === "string" && releaseName.trim() ? releaseName.trim().replace(/^v/, "") : undefined;
			const notesFromEvent = typeof releaseNotes === "string" && releaseNotes.trim() ? releaseNotes.trim() : undefined;
			this.setState({
				...this.state,
				status: "downloaded",
				...(this.state.availableVersion ? {} : versionFromEvent ? { availableVersion: versionFromEvent } : {}),
				...(this.state.releaseNotes ? {} : notesFromEvent ? { releaseNotes: notesFromEvent } : {}),
				checkedAt: this.now(),
				error: undefined,
			});
		});
		bind("error", (err) => {
			if (this.disposed) return;
			this.setState({
				...this.state,
				status: "error",
				checkedAt: this.now(),
				error: errorMessage(err),
			});
		});
	}

	private setState(next: DesktopUpdateState): DesktopUpdateState {
		const cleaned: DesktopUpdateState = {
			status: next.status,
			currentVersion: next.currentVersion,
			...(next.currentBuildNumber !== undefined ? { currentBuildNumber: next.currentBuildNumber } : {}),
			...(next.availableVersion ? { availableVersion: next.availableVersion } : {}),
			...(next.availableBuildNumber !== undefined ? { availableBuildNumber: next.availableBuildNumber } : {}),
			...(next.releaseNotes ? { releaseNotes: next.releaseNotes } : {}),
			...(next.pubDate ? { pubDate: next.pubDate } : {}),
			...(next.checkedAt !== undefined ? { checkedAt: next.checkedAt } : {}),
			...(next.error ? { error: next.error } : {}),
		};
		this.state = cleaned;
		this.onStateChange?.({ ...cleaned });
		return { ...cleaned };
	}

	getState(): DesktopUpdateState {
		return { ...this.state };
	}

	schedule(): void {
		if (!this.supported || this.disposed) return;
		this.clearTimers();
		this.startupTimer = setTimeout(() => {
			this.startupTimer = null;
			if (!this.disposed) void this.check();
		}, this.startupDelayMs);
		this.startupTimer.unref?.();

		this.intervalTimer = setInterval(() => {
			if (!this.disposed && this.state.status !== "checking" && this.state.status !== "downloading" && this.state.status !== "downloaded") {
				void this.check();
			}
		}, this.intervalMs);
		this.intervalTimer.unref?.();
	}

	private clearTimers(): void {
		if (this.startupTimer !== null) {
			clearTimeout(this.startupTimer);
			this.startupTimer = null;
		}
		if (this.intervalTimer !== null) {
			clearInterval(this.intervalTimer);
			this.intervalTimer = null;
		}
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.clearTimers();
		for (const [event, listener] of this.boundListeners) {
			if (typeof this.updaterAdapter.removeListener === "function") {
				this.updaterAdapter.removeListener(event, listener);
			} else if (typeof this.updaterAdapter.off === "function") {
				this.updaterAdapter.off(event, listener);
			}
		}
		this.boundListeners.length = 0;
	}

	async check(): Promise<DesktopUpdateState> {
		if (!this.supported || this.disposed) return this.getState();
		if (this.state.status === "checking" || this.state.status === "downloading" || this.state.status === "downloaded") {
			return this.getState();
		}
		if (this.checkInFlight) return this.checkInFlight;

		const run = this.runCheck().finally(() => {
			if (this.checkInFlight === run) this.checkInFlight = null;
		});
		this.checkInFlight = run;
		return run;
	}

	private async runCheck(): Promise<DesktopUpdateState> {
		const pikaOrigin = this.getPikaOrigin() ?? null;
		const resolvedFeed = resolveDesktopUpdateFeedUrl({
			envFeedUrl: this.feedUrlOverride,
			pikaOrigin,
			defaultFeedUrl: DEFAULT_DESKTOP_UPDATE_FEED_URL,
		});
		if (!resolvedFeed.ok) {
			return this.setState({
				status: "error",
				currentVersion: this.currentVersion,
				...(this.currentBuildNumber !== undefined ? { currentBuildNumber: this.currentBuildNumber } : {}),
				checkedAt: this.now(),
				error: resolvedFeed.error,
			});
		}

		this.setState({
			status: "checking",
			currentVersion: this.currentVersion,
			...(this.currentBuildNumber !== undefined ? { currentBuildNumber: this.currentBuildNumber } : {}),
		});

		let parsedJson: unknown;
		try {
			const response = await this.fetchFn(resolvedFeed.url, {
				headers: { accept: "application/json" },
				signal: AbortSignal.timeout(MANIFEST_FETCH_TIMEOUT_MS),
			});
			if (typeof response.url === "string" && response.url.trim().length > 0) {
				const finalCheck = resolveDesktopUpdateFeedUrl({ envFeedUrl: response.url, pikaOrigin });
				if (!finalCheck.ok) {
					throw new Error("Update manifest redirect rejected: final URL must use an HTTPS origin independent of the configured Pika server.");
				}
			}
			if (!response.ok) {
				throw new Error(`Update manifest request failed with HTTP ${response.status}.`);
			}
			parsedJson = await response.json();
		} catch (err) {
			if (this.disposed) return this.getState();
			return this.setState({
				status: "error",
				currentVersion: this.currentVersion,
				...(this.currentBuildNumber !== undefined ? { currentBuildNumber: this.currentBuildNumber } : {}),
				checkedAt: this.now(),
				error: errorMessage(err),
			});
		}

		if (this.disposed) return this.getState();
		const validated = validateDesktopManifest(parsedJson, pikaOrigin);
		if (!validated.ok) {
			return this.setState({
				status: "error",
				currentVersion: this.currentVersion,
				...(this.currentBuildNumber !== undefined ? { currentBuildNumber: this.currentBuildNumber } : {}),
				checkedAt: this.now(),
				error: validated.error,
			});
		}

		const { manifest } = validated;
		if (!isManifestNewer(manifest, this.currentVersion, this.currentBuildNumber)) {
			return this.setState({
				status: "up-to-date",
				currentVersion: this.currentVersion,
				...(this.currentBuildNumber !== undefined ? { currentBuildNumber: this.currentBuildNumber } : {}),
				checkedAt: this.now(),
			});
		}

		this.setState({
			status: "downloading",
			currentVersion: this.currentVersion,
			...(this.currentBuildNumber !== undefined ? { currentBuildNumber: this.currentBuildNumber } : {}),
			availableVersion: manifest.version,
			availableBuildNumber: manifest.buildNumber,
			...(manifest.notes ? { releaseNotes: manifest.notes } : {}),
			...(manifest.pub_date ? { pubDate: manifest.pub_date } : {}),
			checkedAt: this.now(),
		});

		try {
			this.updaterAdapter.setFeedURL({ url: resolvedFeed.url });
			this.updaterAdapter.checkForUpdates();
		} catch (err) {
			if (this.disposed) return this.getState();
			return this.setState({
				...this.state,
				status: "error",
				checkedAt: this.now(),
				error: errorMessage(err),
			});
		}
		return this.getState();
	}

	async restart(): Promise<DesktopUpdateRestartResult> {
		if (!this.supported) {
			return { ok: false, error: "Automatic updates are not supported in this build." };
		}
		if (this.state.status !== "downloaded") {
			return { ok: false, error: "No downloaded update is ready to install." };
		}
		if (this.localNode?.getStopLocalNodeOnQuit()) {
			const idle = await this.localNode.confirmDaemonIdle();
			if (idle.running && !idle.confirmedIdle) {
				const runs = idle.activeRuns;
				const error =
					typeof runs === "number" && runs > 0
						? `Cannot restart while ${runs} local agent ${runs === 1 ? "run is" : "runs are"} active (stop local node on quit is enabled). Wait for runs to finish or disable "Stop local node when quitting app".`
						: "Cannot restart right now because the local pika-node daemon could not be confirmed idle while stop-on-quit is enabled.";
				return {
					ok: false,
					deferred: true,
					...(runs !== undefined ? { activeRuns: runs } : {}),
					error,
				};
			}
		}
		try {
			this.updaterAdapter.quitAndInstall();
			return { ok: true };
		} catch (err) {
			return { ok: false, error: errorMessage(err) };
		}
	}
}
