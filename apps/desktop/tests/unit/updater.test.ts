import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";

const menuMocks = vi.hoisted(() => ({
	buildFromTemplate: vi.fn((template: unknown) => ({ template })),
	setApplicationMenu: vi.fn(),
}));

vi.mock("electron", () => ({
	app: { name: "pika", isPackaged: false, getVersion: () => "0.10.0", focus: vi.fn(), dock: { setBadge: vi.fn() }, setBadgeCount: vi.fn() },
	autoUpdater: { setFeedURL: vi.fn(), checkForUpdates: vi.fn(), quitAndInstall: vi.fn(), on: vi.fn(), removeListener: vi.fn() },
	globalShortcut: { register: vi.fn(), unregisterAll: vi.fn() },
	Menu: menuMocks,
	net: { fetch: vi.fn() },
	Notification: { isSupported: () => false },
}));

import { MacOsIntegration } from "../../src/main/macos";
import {
	type AutoUpdaterAdapter,
	DEFAULT_DESKTOP_RELEASE_REPO,
	DEFAULT_DESKTOP_UPDATE_FEED_URL,
	DesktopUpdater,
	isManifestNewer,
	resolveDesktopUpdateFeedUrl,
	validateDesktopManifest,
} from "../../src/main/updater";
import { type DesktopUpdateState, IPC_CHANNELS } from "../../src/shared/ipc";

function createFakeAutoUpdater() {
	const emitter = new EventEmitter();
	const setFeedURL = vi.fn();
	const checkForUpdates = vi.fn();
	const quitAndInstall = vi.fn();
	const adapter: AutoUpdaterAdapter = {
		setFeedURL,
		checkForUpdates,
		quitAndInstall,
		on: (event, listener) => emitter.on(event, listener),
		removeListener: (event, listener) => emitter.removeListener(event, listener),
	};
	return { emitter, adapter, setFeedURL, checkForUpdates, quitAndInstall };
}

const VALID_SHA = "a".repeat(64);
function makeManifest(overrides: Record<string, unknown> = {}) {
	return {
		version: "0.11.0",
		name: "v0.11.0",
		buildNumber: 13,
		url: "https://github.com/minhuw/pika/releases/download/v0.11.0/pika-0.11.0-arm64-mac.zip",
		sha256: VALID_SHA,
		size: 102_400_000,
		pub_date: "2026-12-29T12:00:00Z",
		notes: "Pika Desktop 0.11.0",
		...overrides,
	};
}

afterEach(() => {
	vi.useRealTimers();
	vi.clearAllMocks();
});

describe("DesktopUpdater & desktop-stable manifest security", () => {
	it("reports unsupported when unpackaged or non-darwin and never touches network or Squirrel", async () => {
		const fake = createFakeAutoUpdater();
		const fetchFn = vi.fn();

		for (const opts of [
			{ platform: "darwin" as const, isPackaged: false },
			{ platform: "linux" as const, isPackaged: true },
			{ platform: "darwin" as const, isPackaged: true, disabled: true },
		]) {
			const updater = new DesktopUpdater({
				...opts,
				currentVersion: "0.10.0",
				currentBuildNumber: 12,
				autoUpdater: fake.adapter,
				fetchFn,
			});
			expect(updater.getState()).toMatchObject({ status: "unsupported", currentVersion: "0.10.0", currentBuildNumber: 12 });
			expect((await updater.check()).status).toBe("unsupported");
			expect((await updater.restart()).ok).toBe(false);
			updater.schedule();
			updater.dispose();
		}
		expect(fetchFn).not.toHaveBeenCalled();
		expect(fake.setFeedURL).not.toHaveBeenCalled();
		expect(fake.checkForUpdates).not.toHaveBeenCalled();
	});

	it("enforces resolveSafeUpdateOrigin: defaults to desktop-stable and rejects HTTP, credentials, or PIKA_URL origin", () => {
		expect(resolveDesktopUpdateFeedUrl({ pikaOrigin: "https://pika.example.com" })).toEqual({
			ok: true,
			url: DEFAULT_DESKTOP_UPDATE_FEED_URL,
		});
		expect(
			resolveDesktopUpdateFeedUrl({
				envFeedUrl: "https://releases.example.org/pika-desktop-manifest.json",
				pikaOrigin: "https://pika.example.com",
			}),
		).toEqual({
			ok: true,
			url: "https://releases.example.org/pika-desktop-manifest.json",
		});

		for (const bad of [
			"http://github.com/minhuw/pika/releases/download/desktop-stable/pika-desktop-manifest.json",
			"https://pika.example.com/pika-desktop-manifest.json",
			"https://PIKA.EXAMPLE.COM:8443/pika-desktop-manifest.json",
			"https://user:pass@releases.example.org/manifest.json",
			"not-a-url",
		]) {
			expect(resolveDesktopUpdateFeedUrl({ envFeedUrl: bad, pikaOrigin: "https://pika.example.com" }).ok, bad).toBe(false);
		}
	});

	it("validates desktop manifest JSON strictly and rejects malformed or unsafe payloads", () => {
		expect(validateDesktopManifest(makeManifest(), "https://pika.example.com").ok).toBe(true);

		const badPayloads: Array<[string, unknown]> = [
			["null", null],
			["array", []],
			["bad semver", makeManifest({ version: "0.11" })],
			["zero buildNumber", makeManifest({ buildNumber: 0 })],
			["string buildNumber", makeManifest({ buildNumber: "13" })],
			["http zip url", makeManifest({ url: "http://github.com/minhuw/pika/releases/download/v0.11.0/pika-0.11.0-arm64-mac.zip" })],
			["same origin as PIKA_URL", makeManifest({ url: "https://pika.example.com/pika-0.11.0-arm64-mac.zip" })],
			["non-zip url", makeManifest({ url: "https://github.com/minhuw/pika/releases/download/v0.11.0/pika-0.11.0-arm64.dmg" })],
			["bad sha256", makeManifest({ sha256: "xyz" })],
			["zero size", makeManifest({ size: 0 })],
			["fractional ms pub_date", makeManifest({ pub_date: "2026-12-29T12:00:00.000Z" })],
			["non-utc pub_date", makeManifest({ pub_date: "2026-12-29T12:00:00+08:00" })],
		];
		for (const [label, payload] of badPayloads) {
			expect(validateDesktopManifest(payload, "https://pika.example.com").ok, label).toBe(false);
		}
		expect(DEFAULT_DESKTOP_RELEASE_REPO).toBe("minhuw/pika");
		expect(DEFAULT_DESKTOP_UPDATE_FEED_URL).toContain(`/${DEFAULT_DESKTOP_RELEASE_REPO}/releases/download/desktop-stable/`);
	});

	it("treats equal version/build and any downgrade as up-to-date without calling Squirrel", async () => {
		expect(isManifestNewer({ version: "0.10.0", buildNumber: 12 }, "0.10.0", 12)).toBe(false);
		expect(isManifestNewer({ version: "0.9.9", buildNumber: 11 }, "0.10.0", 12)).toBe(false);
		expect(isManifestNewer({ version: "0.9.9", buildNumber: 99 }, "0.10.0", 12)).toBe(false);
		expect(isManifestNewer({ version: "0.10.1", buildNumber: 11 }, "0.10.0", 12)).toBe(false);
		expect(isManifestNewer({ version: "0.10.1", buildNumber: 13 }, "0.10.0", 12)).toBe(true);
		expect(isManifestNewer({ version: "0.10.0", buildNumber: 13 }, "0.10.0", 12)).toBe(true);

		for (const manifest of [
			makeManifest({ version: "0.10.0", buildNumber: 12 }),
			makeManifest({ version: "0.9.0", buildNumber: 11 }),
			makeManifest({ version: "0.10.1", buildNumber: 11 }),
		]) {
			const fake = createFakeAutoUpdater();
			const updater = new DesktopUpdater({
				platform: "darwin",
				isPackaged: true,
				currentVersion: "0.10.0",
				currentBuildNumber: 12,
				getPikaOrigin: () => "https://pika.example.com",
				autoUpdater: fake.adapter,
				fetchFn: async () => new Response(JSON.stringify(manifest), { status: 200 }),
			});
			const res = await updater.check();
			expect(res.status).toBe("up-to-date");
			expect(fake.setFeedURL).not.toHaveBeenCalled();
			expect(fake.checkForUpdates).not.toHaveBeenCalled();
			updater.dispose();
		}
	});

	it("transitions idle -> checking -> downloading -> downloaded via Squirrel events and handles errors & retries", async () => {
		const fake = createFakeAutoUpdater();
		const states: DesktopUpdateState[] = [];
		let failFirst = true;

		const updater = new DesktopUpdater({
			platform: "darwin",
			isPackaged: true,
			currentVersion: "0.10.0",
			currentBuildNumber: 12,
			getPikaOrigin: () => "https://pika.example.com",
			autoUpdater: fake.adapter,
			onStateChange: (s) => states.push(s),
			fetchFn: async () => {
				if (failFirst) {
					failFirst = false;
					return new Response("upstream error", { status: 503 });
				}
				return new Response(JSON.stringify(makeManifest()), { status: 200 });
			},
		});

		// First check hits HTTP 503 -> error state
		const errState = await updater.check();
		expect(errState.status).toBe("error");
		expect(errState.error).toContain("503");
		expect(fake.setFeedURL).not.toHaveBeenCalled();

		// Retry succeeds -> sets Squirrel feed URL & triggers checkForUpdates
		const dlState = await updater.check();
		expect(dlState).toMatchObject({
			status: "downloading",
			availableVersion: "0.11.0",
			availableBuildNumber: 13,
		});
		expect(fake.setFeedURL).toHaveBeenCalledWith({ url: DEFAULT_DESKTOP_UPDATE_FEED_URL });
		expect(fake.checkForUpdates).toHaveBeenCalledTimes(1);

		// Squirrel finishes verifying signature & downloading
		fake.emitter.emit("update-downloaded", {}, "Release notes", "v0.11.0");
		expect(updater.getState()).toMatchObject({
			status: "downloaded",
			availableVersion: "0.11.0",
			availableBuildNumber: 13,
		});
		expect(states.map((s) => s.status)).toContain("downloaded");

		// Calling check() while downloaded preserves downloaded state without redundant fetch
		expect((await updater.check()).status).toBe("downloaded");
		expect(fake.checkForUpdates).toHaveBeenCalledTimes(1);

		updater.dispose();
	});

	it("rejects PIKA_URL or HTTP feed override in check() and reports error without fetching", async () => {
		const fake = createFakeAutoUpdater();
		const fetchFn = vi.fn();
		const updater = new DesktopUpdater({
			platform: "darwin",
			isPackaged: true,
			currentVersion: "0.10.0",
			currentBuildNumber: 12,
			feedUrl: "https://pika.example.com/manifest.json",
			getPikaOrigin: () => "https://pika.example.com",
			autoUpdater: fake.adapter,
			fetchFn,
		});
		const state = await updater.check();
		expect(state.status).toBe("error");
		expect(state.error).toContain("independent");
		expect(fetchFn).not.toHaveBeenCalled();
		expect(fake.setFeedURL).not.toHaveBeenCalled();
		updater.dispose();
	});

	it("guards restart() when stopLocalNodeOnQuit is enabled and activeRuns > 0, and proceeds when idle or keep-running", async () => {
		const fake = createFakeAutoUpdater();
		let stopOnQuit = true;
		let idleResult = {
			running: true,
			confirmedIdle: false,
			activeRuns: 3,
			reason: "active-runs" as const,
		};

		const updater = new DesktopUpdater({
			platform: "darwin",
			isPackaged: true,
			currentVersion: "0.10.0",
			currentBuildNumber: 12,
			getPikaOrigin: () => "https://pika.example.com",
			localNode: {
				getStopLocalNodeOnQuit: () => stopOnQuit,
				confirmDaemonIdle: vi.fn(async () => idleResult),
			},
			autoUpdater: fake.adapter,
			fetchFn: async () => new Response(JSON.stringify(makeManifest()), { status: 200 }),
		});

		await updater.check();
		fake.emitter.emit("update-downloaded", {}, "notes", "v0.11.0");

		// 1. stopLocalNodeOnQuit=true & activeRuns=3 -> deferred!
		const blocked = await updater.restart();
		expect(blocked).toMatchObject({ ok: false, deferred: true, activeRuns: 3 });
		expect(blocked.error).toContain("3 local agent runs");
		expect(fake.quitAndInstall).not.toHaveBeenCalled();

		// 2. stopLocalNodeOnQuit=false -> local node survives quit, so restart proceeds immediately!
		stopOnQuit = false;
		const keepAliveRes = await updater.restart();
		expect(keepAliveRes).toEqual({ ok: true });
		expect(fake.quitAndInstall).toHaveBeenCalledTimes(1);

		// 3. stopLocalNodeOnQuit=true & confirmed idle -> restart proceeds!
		stopOnQuit = true;
		idleResult = { running: true, confirmedIdle: true, activeRuns: 0, reason: "confirmed-idle" as never };
		const idleRes = await updater.restart();
		expect(idleRes).toEqual({ ok: true });
		expect(fake.quitAndInstall).toHaveBeenCalledTimes(2);

		updater.dispose();
	});

	it("schedules startup check and 4-hour periodic checks and cleans up timers on dispose()", async () => {
		vi.useFakeTimers();
		const fake = createFakeAutoUpdater();
		const fetchFn = vi.fn(async () => new Response(JSON.stringify(makeManifest({ version: "0.10.0", buildNumber: 12 })), { status: 200 }));

		const updater = new DesktopUpdater({
			platform: "darwin",
			isPackaged: true,
			currentVersion: "0.10.0",
			currentBuildNumber: 12,
			startupDelayMs: 20_000,
			intervalMs: 4 * 60 * 60 * 1000,
			autoUpdater: fake.adapter,
			fetchFn,
		});

		updater.schedule();
		expect(fetchFn).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(20_000);
		expect(fetchFn).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(4 * 60 * 60 * 1000);
		expect(fetchFn).toHaveBeenCalledTimes(2);

		updater.dispose();
		await vi.advanceTimersByTimeAsync(8 * 60 * 60 * 1000);
		expect(fetchFn).toHaveBeenCalledTimes(2);
	});

	it("adds Check for Updates… menu item on macOS after About and before Settings, navigating to /settings/about and running check", () => {
		if (process.platform !== "darwin") return;
		const sent: Array<[string, unknown]> = [];
		const fakeWin = {
			isDestroyed: () => false,
			isMinimized: () => false,
			show: vi.fn(),
			focus: vi.fn(),
			restore: vi.fn(),
			webContents: { send: (ch: string, payload: unknown) => sent.push([ch, payload]) },
		} as unknown as BrowserWindow;
		const onCheck = vi.fn();

		const macos = new MacOsIntegration(() => fakeWin, { onCheckForUpdates: onCheck });
		macos.installMenu();

		const template = menuMocks.buildFromTemplate.mock.calls[0]?.[0] as Array<{
			label?: string;
			submenu?: Array<{ role?: string; label?: string; click?: () => void }>;
		}>;
		const appMenu = template[0]?.submenu ?? [];
		const aboutIdx = appMenu.findIndex((item) => item.role === "about");
		const checkIdx = appMenu.findIndex((item) => item.label === "Check for Updates…");
		const settingsIdx = appMenu.findIndex((item) => item.label === "Settings…");

		expect(aboutIdx).toBeGreaterThanOrEqual(0);
		expect(checkIdx).toBe(aboutIdx + 1);
		expect(settingsIdx).toBeGreaterThan(checkIdx);

		appMenu[checkIdx]?.click?.();
		expect(sent).toContainEqual([IPC_CHANNELS.navigate, "/settings/about"]);
		expect(onCheck).toHaveBeenCalledTimes(1);
	});

	it("guards check() during active checking/downloading, ignores checking-for-update while downloading, and recovers after error", async () => {
		const fake = createFakeAutoUpdater();
		const fetchFn = vi.fn(async () => new Response(JSON.stringify(makeManifest()), { status: 200 }));
		const updater = new DesktopUpdater({
			platform: "darwin",
			isPackaged: true,
			currentVersion: "0.10.0",
			currentBuildNumber: 12,
			getPikaOrigin: () => "https://pika.example.com",
			autoUpdater: fake.adapter,
			fetchFn,
		});

		const dlState = await updater.check();
		expect(dlState.status).toBe("downloading");
		expect(fetchFn).toHaveBeenCalledTimes(1);
		expect(fake.setFeedURL).toHaveBeenCalledTimes(1);
		expect(fake.checkForUpdates).toHaveBeenCalledTimes(1);

		// Squirrel emitting checking-for-update after we set downloading must NOT regress state back to checking.
		fake.emitter.emit("checking-for-update");
		expect(updater.getState().status).toBe("downloading");

		// Repeated check() while Squirrel is actively downloading MUST be a no-op (never aborts/restarts Squirrel).
		expect((await updater.check()).status).toBe("downloading");
		expect(fetchFn).toHaveBeenCalledTimes(1);
		expect(fake.setFeedURL).toHaveBeenCalledTimes(1);
		expect(fake.checkForUpdates).toHaveBeenCalledTimes(1);

		// Once Squirrel emits error, a subsequent manual check() is allowed again.
		fake.emitter.emit("error", new Error("network dropped"));
		expect(updater.getState().status).toBe("error");
		expect((await updater.check()).status).toBe("downloading");
		expect(fetchFn).toHaveBeenCalledTimes(2);
		expect(fake.checkForUpdates).toHaveBeenCalledTimes(2);

		updater.dispose();
	});

	it("ignores PIKA_UPDATE_URL, honors PIKA_DESKTOP_UPDATE_URL, and rejects redirects to unsafe origins", async () => {
		const fake = createFakeAutoUpdater();
		const fetchedUrls: string[] = [];
		const okFetch = async (input: string) => {
			fetchedUrls.push(input);
			return new Response(JSON.stringify(makeManifest({ version: "0.10.0", buildNumber: 12 })), { status: 200 });
		};

		// 1. PIKA_UPDATE_URL MUST be ignored (uses hardcoded desktop-stable URL).
		const ignoredUpdater = new DesktopUpdater({
			platform: "darwin",
			isPackaged: true,
			currentVersion: "0.10.0",
			currentBuildNumber: 12,
			env: { PIKA_UPDATE_URL: "https://origin-only.example.org" },
			getPikaOrigin: () => "https://pika.example.com",
			autoUpdater: fake.adapter,
			fetchFn: okFetch,
		});
		expect((await ignoredUpdater.check()).status).toBe("up-to-date");
		expect(fetchedUrls).toEqual([DEFAULT_DESKTOP_UPDATE_FEED_URL]);
		ignoredUpdater.dispose();

		// 2. PIKA_DESKTOP_UPDATE_URL IS honored when safe HTTPS & distinct from PIKA_URL.
		fetchedUrls.length = 0;
		const customUrl = "https://releases.example.org/custom-manifest.json";
		const customUpdater = new DesktopUpdater({
			platform: "darwin",
			isPackaged: true,
			currentVersion: "0.10.0",
			currentBuildNumber: 12,
			env: { PIKA_DESKTOP_UPDATE_URL: customUrl, PIKA_UPDATE_URL: "https://ignored.example.org" },
			getPikaOrigin: () => "https://pika.example.com",
			autoUpdater: fake.adapter,
			fetchFn: okFetch,
		});
		expect((await customUpdater.check()).status).toBe("up-to-date");
		expect(fetchedUrls).toEqual([customUrl]);
		customUpdater.dispose();

		// 3. Redirect to HTTP or PIKA_URL origin (via response.url) MUST fail closed before reading body!
		for (const unsafeFinalUrl of [
			"http://mirror.example.org/pika-desktop-manifest.json",
			"https://pika.example.com/pika-desktop-manifest.json",
		]) {
			const jsonSpy = vi.fn(async () => makeManifest());
			const redirectUpdater = new DesktopUpdater({
				platform: "darwin",
				isPackaged: true,
				currentVersion: "0.10.0",
				currentBuildNumber: 12,
				getPikaOrigin: () => "https://pika.example.com",
				autoUpdater: fake.adapter,
				fetchFn: async () =>
					({
						ok: true,
						status: 200,
						url: unsafeFinalUrl,
						json: jsonSpy,
					}) as unknown as Response,
			});
			const res = await redirectUpdater.check();
			expect(res.status, unsafeFinalUrl).toBe("error");
			expect(res.error, unsafeFinalUrl).toContain("redirect rejected");
			expect(jsonSpy).not.toHaveBeenCalled();
			redirectUpdater.dispose();
		}
	});
});
