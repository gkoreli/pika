/**
 * After a workspace install, run pnpm --filter @pika/docs-script perf.
 * Includes the real shared tool, Worker, Durable Object, owner socket and
 * React slide scene. The gateway is local and the editor chrome is omitted.
 * Positive sizes count shapes. -1 and -2 exercise VM limits. Other negative
 * sizes also submit an owner keystroke while the edit is being processed.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const at = (relative) => new URL(relative, import.meta.url);
const fromDocs = createRequire(at("../../../workers/pika-docs/package.json"));
const fromWrangler = createRequire(fromDocs.resolve("wrangler"));
const { Miniflare, convertV4MiniflareOptions } = fromWrangler("miniflare");
const { build } = fromWrangler("esbuild");
const { chromium } = createRequire(at("../../../apps/desktop/package.json"))("playwright");
const bundle = async (file, options) =>
	(await build({ entryPoints: [fileURLToPath(at(file))], bundle: true, write: false, ...options })).outputFiles[0].text;
const pageSource = await bundle("scene.mjs", {
	minify: true,
	define: { "process.env.NODE_ENV": '"production"' },
	nodePaths: [fileURLToPath(at("../../../apps/web/node_modules"))],
});
const worker = await bundle("local.mjs", {
	platform: "neutral",
	mainFields: ["module", "main"],
	conditions: ["workerd", "worker"],
	format: "esm",
	external: ["cloudflare:*", "*.wasm"],
	define: { __SCENE__: JSON.stringify(pageSource) },
});
const mf = new Miniflare(
	convertV4MiniflareOptions({
		ip: "127.0.0.1",
		port: 0,
		workers: [
			{
				name: "main",
				compatibilityDate: "2026-10-01",
				modules: [
					{ type: "ESModule", path: "local.js", contents: worker.replace("../generated/quickjs.wasm", "./quickjs.wasm") },
					{ type: "CompiledWasm", path: "quickjs.wasm", contents: readFileSync(at("../generated/quickjs.wasm")) },
				],
				bindings: { PIKA_DOCS_SECRET: "local-disposable-script-test" },
				durableObjects: {
					DOCUMENT_DO: { className: "DocumentDO", useSQLite: true },
					LIBRARY_DO: { className: "LibraryDO", useSQLite: true },
				},
				r2Buckets: ["DOCUMENT_ASSETS"],
			},
		],
	}),
);
let browser;
try {
	const url = await mf.ready;
	assert.notEqual(url.port, "5300");
	browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--disable-background-networking"] });
	const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
	page.on("pageerror", (e) => console.error(e.message));
	await page.exposeFunction("typeNote", () => page.keyboard.insertText("k"));
	await page.goto(url.origin);
	const sizes = process.argv.slice(2).map(Number);
	for (const n of sizes.length ? sizes : [1, 100, 1000, 3000, -1, -2, -3000]) {
		const result = await page.evaluate((size) => window.bench(size), n);
		console.log(JSON.stringify(result));
		if (n > 0 || n < -2) {
			assert.equal(result.count, Math.abs(n));
			assert.equal(result.history, 1);
			assert.ok(result.svg >= Math.abs(n));
			if (n < -2) assert.equal(result.owner.note, "k");
		} else assert.match(result.error, /limit/);
	}
} finally {
	await browser?.close();
	await mf.dispose();
}
