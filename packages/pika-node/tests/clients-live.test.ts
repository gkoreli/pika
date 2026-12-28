import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { generateIdentity } from "@pika/protocol/crypto";
import { toBase64Url } from "@pika/protocol/protocol";
import { localDaemonRequest } from "../src/socket.ts";
import { onClientsChanged, upsertClient } from "../src/store.ts";
import { until } from "./support.ts";
import { Chan, pairOf, world } from "./fresh/harness.ts";

let w: Awaited<ReturnType<typeof world>> | undefined;

afterEach(async () => {
	await w?.stop();
	w = undefined;
});

async function connectAllowed(label: string) {
	const id = await generateIdentity();
	upsertClient(w!.home, {
		fingerprint: id.fingerprint,
		publicKey: toBase64Url(id.spki),
		label,
		addedAt: Date.now(),
		role: "admin",
	});
	const ch = new Chan(w!.s, id);
	await ch.hs1(label);
	await ch.finish();
	await ch.wait((m) => m.type === "welcome");
	return { id, ch };
}

async function countChanged(ch: Chan) {
	await ch.drain();
	return ch.messages.filter((m) => m.type === "clients.changed").length;
}

describe("Item 2: live clients.changed notifications on every client-list mutation", () => {
	it("broadcasts clients.changed on CLI remove, panel remove, direct pair, QR approve, and external DB add", async () => {
		w = await world();
		const chrome = await connectAllowed("Chrome on macOS");
		const firefox = await connectAllowed("Firefox on macOS");
		const safari = await connectAllowed("Safari on macOS");

		// 1. CLI removal (`local.clients_remove` over the daemon socket) notifies Chrome immediately and evicts Firefox.
		const beforeCli = await countChanged(chrome.ch);
		const beforeFirefoxCli = await countChanged(firefox.ch);
		await localDaemonRequest(w.home.socket, "local.clients_remove", { prefix: firefox.id.fingerprint.slice(0, 20) });
		await until(async () => (await countChanged(chrome.ch)) > beforeCli, 3_000, "chrome clients.changed after CLI remove");
		await until(() => firefox.ch.errors().includes("close:client_removed"), 3_000, "firefox evicted");
		expect(await countChanged(firefox.ch)).toBe(beforeFirefoxCli);

		// 2. Panel removal (`clients.remove`) notifies remaining browser.
		const beforePanelRemove = await countChanged(chrome.ch);
		const remRes = await chrome.ch.ask("clients.remove", { fingerprint: safari.id.fingerprint });
		expect(remRes.result?.removed).toBe(true);
		await until(async () => (await countChanged(chrome.ch)) > beforePanelRemove, 3_000, "chrome clients.changed after panel remove");

		// 3. Direct link pairing (`local.pair_create` -> `hs3`) notifies existing allowed browser.
		const beforeDirect = await countChanged(chrome.ch);
		const direct = await localDaemonRequest<{ pid: string; secret: string; nodeFingerprint: string }>(w.home.socket, "local.pair_create");
		const directBrowser = new Chan(w.s, await generateIdentity());
		await directBrowser.hs1("Edge on Linux");
		await directBrowser.finish(pairOf(direct));
		await directBrowser.wait((m) => m.type === "welcome");
		await until(async () => (await countChanged(chrome.ch)) > beforeDirect, 3_000, "chrome clients.changed after direct pair");

		// 4. QR invite approval (`clients.pair_approve`) notifies allowed browser.
		const inviteRes = await chrome.ch.ask("clients.pair_create");
		const qrBrowser = new Chan(w.s, await generateIdentity());
		await qrBrowser.hs1("Firefox on Linux");
		await qrBrowser.finish({ ...pairOf(inviteRes.result), mode: "confirm_on_approver" });
		const waitMsg = await qrBrowser.wait((m) => m.type === "hs_wait");
		const beforeApprove = await countChanged(chrome.ch);
		const approveRes = await chrome.ch.ask("clients.pair_approve", { pid: inviteRes.result.pid, checkCode: waitMsg.checkCode });
		expect(approveRes.result?.client).toBeTruthy();
		await until(async () => (await countChanged(chrome.ch)) > beforeApprove, 3_000, "chrome clients.changed after pair approve");

		// 5. Direct DB mutation (`upsertClient`, like `pika-node clients add`) triggers reload + clients.changed.
		const beforeDb = await countChanged(chrome.ch);
		const externalId = await generateIdentity();
		upsertClient(w.home, {
			fingerprint: externalId.fingerprint,
			publicKey: toBase64Url(externalId.spki),
			label: "Added via CLI",
			addedAt: Date.now(),
			role: "admin",
		});
		// Trigger daemon allowlist check (same path as fs watcher / heartbeat).
		await chrome.ch.ask("clients.list");
		await until(async () => (await countChanged(chrome.ch)) > beforeDb, 3_000, "chrome clients.changed after external DB add");
	});

	it("does NOT send clients.changed when an already-allowed browser reconnects", async () => {
		w = await world();
		const chrome = await connectAllowed("Chrome on macOS");
		const second = await connectAllowed("Firefox on macOS");
		// Let any initial connect settles finish and capture baseline count on Chrome.
		await chrome.ch.ask("clients.list");
		const before = await countChanged(chrome.ch);

		// Reconnect the already-allowed second browser 3 times with no allowlist changes.
		for (let i = 0; i < 3; i++) {
			const re = new Chan(w.s, second.id);
			await re.hs1("Firefox on macOS");
			await re.finish();
			await re.wait((m) => m.type === "welcome");
		}
		await chrome.ch.ask("clients.list");
		expect(await countChanged(chrome.ch)).toBe(before);
	});
});

describe("a browser that was removed never gets or keeps a channel", () => {
	/** Another connection to the file deletes the key right after it was written, before the channel opens. */
	function removeOnceWritten(fingerprint: string): () => void {
		let done = false;
		return onClientsChanged(w!.home.db, () => {
			if (done) return;
			done = true;
			const db = new DatabaseSync(w!.home.db);
			db.prepare("DELETE FROM clients WHERE fingerprint = ?").run(fingerprint);
			db.close();
		});
	}

	async function invite(creator: Chan, label: string) {
		const { result } = await creator.ask("clients.pair_create");
		const ch = new Chan(w!.s, await generateIdentity());
		await ch.hs1(label);
		await ch.finish({ ...pairOf(result), mode: "confirm_on_approver" });
		const { checkCode } = await ch.wait((m) => m.type === "hs_wait");
		return { ch, pid: result.pid as string, checkCode: checkCode as string };
	}

	it("reconciles on a forced reload although the list itself did not change", async () => {
		w = await world();
		const chrome = await connectAllowed("Chrome on macOS");
		await chrome.ch.ask("clients.list");
		const before = await countChanged(chrome.ch);
		const removed = await generateIdentity();
		const { token } = w.running.daemon.pairTokens.createConfirm(removed.fingerprint);
		const again = new Chan(w.s, chrome.id);
		await again.hs1("Chrome on macOS");
		await again.finish();
		await again.wait((m) => m.type === "welcome");
		expect(w.running.daemon.pairTokens.getStatus(token.pid)?.state).toBe("cancelled");
		await chrome.ch.ask("clients.list");
		expect(await countChanged(chrome.ch)).toBe(before);
	});

	it("refuses a direct link whose key is gone before the channel opens", async () => {
		w = await world();
		const direct = await localDaemonRequest<{ pid: string; secret: string; nodeFingerprint: string }>(w.home.socket, "local.pair_create");
		const id = await generateIdentity();
		const ch = new Chan(w.s, id);
		await ch.hs1("Edge on Linux");
		const off = removeOnceWritten(id.fingerprint);
		await ch.finish(pairOf(direct));
		await until(async () => ch.errors().length > 0 || (await ch.drain()).length > 0, 3_000, "an answer");
		off();
		expect((await ch.drain()).map((m) => m.type)).toEqual([]);
		expect(ch.errors()).toEqual(["err:client_removed", "close:client_removed"]);
	});

	it("refuses after Allow when the key is gone before the channel opens", async () => {
		w = await world();
		const chrome = await connectAllowed("Chrome on macOS");
		const { ch, pid, checkCode } = await invite(chrome.ch, "Firefox on Linux");
		const off = removeOnceWritten(ch.id.fingerprint);
		await chrome.ch.ask("clients.pair_approve", { pid, checkCode });
		await until(async () => ch.errors().length > 0 || (await ch.drain()).length > 1, 3_000, "an answer");
		off();
		expect((await ch.drain()).map((m) => m.type)).toEqual(["hs_wait"]);
		expect(ch.errors()).toEqual(["err:client_removed", "close:client_removed"]);
	});

	it("lets an honest browser in after Allow at the first try", async () => {
		w = await world();
		const chrome = await connectAllowed("Chrome on macOS");
		const { ch, pid, checkCode } = await invite(chrome.ch, "Firefox on Linux");
		await chrome.ch.ask("clients.pair_approve", { pid, checkCode });
		await ch.wait((m) => m.type === "welcome");
		const { result } = await ch.ask("clients.list");
		expect(result.clients.map((c: { fingerprint: string }) => c.fingerprint)).toContain(ch.id.fingerprint);
		expect(ch.errors()).toEqual([]);
	});
});
