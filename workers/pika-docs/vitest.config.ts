import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [
		cloudflareTest({
			main: "./tests/worker.ts",
			// The same bindings as wrangler.toml.example.
			miniflare: {
				compatibilityDate: "2026-10-01",
				modulesRules: [{ type: "CompiledWasm", include: ["**/*.wasm"] }],
				bindings: { PIKA_DOCS_SECRET: "test-secret-of-this-suite", PIKA_CLOUD_CONV_SECRET: "test-cloud-conv-secret", PIKA_BASE_PATH: "/pika" },
				durableObjects: {
					DOCUMENT_DO: { className: "DocumentDO", useSQLite: true },
					LIBRARY_DO: { className: "LibraryDO", useSQLite: true },
				},
				r2Buckets: ["DOCUMENT_ASSETS"],
				serviceBindings: { PIKA_RASTER: "raster", PIKA_EDGE: "edge" },
				// Stand in for workers/pika-raster and workers/pika-edge behind real service bindings.
				workers: [
					{ name: "raster", modules: true, compatibilityDate: "2026-10-01", scriptPath: "./tests/fake-raster.mjs" },
					{ name: "edge", modules: true, compatibilityDate: "2026-10-01", scriptPath: "./tests/fake-edge.mjs" },
				],
			},
		}),
	],
	test: { include: ["tests/**/*.test.ts"], testTimeout: 30_000 },
});
