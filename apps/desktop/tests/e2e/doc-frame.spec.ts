/** Web documents in the desktop app: hostile pages in the locked frame, served over app:// by the app's own handler. */
import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { HANDLED_LINK, type HostilePage, hostilePages, openFrame, type Outside, runHostile, runUnguarded, startOutside, UNGUARDED } from "../hostile-pages";
import { APP_ROOT, getMainGlobal, type LaunchedDesktop, launchDesktop, sleep } from "./harness";

const APP = "app://pika";
let desktop: LaunchedDesktop;
let outside: Outside;
let pages: HostilePage[];

test.beforeEach(async () => {
	outside = await startOutside();
	pages = hostilePages(APP, outside);
	desktop = await launchDesktop({ args: ["-r", resolve(APP_ROOT, "tests/e2e/protocol-hook.cjs")] });
	const versions = await desktop.app.evaluate(() => ({ electron: process.versions.electron, chromium: process.versions.chrome }));
	console.log(`Electron ${versions.electron}, Chromium ${versions.chromium}`);
});
test.afterEach(async () => {
	await desktop?.close();
	outside?.close();
	if (desktop) rmSync(desktop.userDataDir, { recursive: true, force: true });
});

/** Loads the app again, with the frame in it. */
async function freshFrame(allowlist: boolean): Promise<boolean> {
	await desktop.app.evaluate((_electron, drop) => {
		(globalThis as unknown as { __protocolHook: { dropAllowlist: boolean } }).__protocolHook.dropAllowlist = drop;
	}, !allowlist);
	await desktop.page.goto(`${APP}/`);
	// What the page before left behind may still arrive.
	await sleep(100);
	outside.reached.length = 0;
	return openFrame(desktop.page);
}

for (const allowlist of [true, false]) {
	const how = allowlist ? "with all headers" : "without Connection-Allowlist";
	test(`the browser itself, ${how}`, async () => {
		test.setTimeout(120_000);
		const enclosed = await freshFrame(allowlist);
		const results: Record<string, { out: string[]; crashed: boolean }> = {};
		for (const name of UNGUARDED) {
			await freshFrame(allowlist);
			results[name] = await runUnguarded(desktop.page, pages.find((page) => page.name === name)!, outside.reached);
		}
		console.log(`enclosed=${enclosed} unguarded: ${JSON.stringify(results)}`);
		const quiet = Object.values(results).every(({ out }) => out.length === 0);
		// What the frame finds out has to be what the browser does.
		expect({ enclosed, quiet }).toEqual({ enclosed: allowlist, quiet: allowlist });
	});
	for (const part of [0, 1]) test(`no hostile page gets out, ${how}, part ${part + 1} of 2`, async () => {
		// Without the header, each frame waits for the end of the probe.
		test.setTimeout(900_000);
		const alive = await runHostile(desktop.page, { name: "alive", code: `tell("alive")` }, await freshFrame(allowlist), outside.reached);
		expect(alive).toEqual({ problems: allowlist ? ["told alive"] : [], answers: true });
		const failed: string[] = [];
		for (const hostile of (allowlist ? [...pages, HANDLED_LINK] : pages).filter((_page, index) => index % 2 === part)) {
			const enclosed = await freshFrame(allowlist);
			const { problems } = await runHostile(desktop.page, hostile, enclosed, outside.reached);
			if (problems.length > 0) failed.push(`${hostile.name}: ${problems.join(", ")}`);
		}
		const requests = (await getMainGlobal<{ requests: string[] }>(desktop, "__protocolHook")).requests;
		expect(requests).toContain("/doc-frame.html");
		expect(requests).not.toContain("/api");
		expect(await getMainGlobal(desktop, "__lastExternalUrl")).toBeUndefined();
		expect(failed).toEqual([]);
	});
}
