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
				bindings: { PIKA_DOCS_SECRET: "test-secret-of-this-suite" },
				durableObjects: {
					DOCUMENT_DO: { className: "DocumentDO", useSQLite: true },
					LIBRARY_DO: { className: "LibraryDO", useSQLite: true },
				},
				r2Buckets: ["DOCUMENT_ASSETS"],
				serviceBindings: { PIKA_RASTER: "raster" },
				// Stands in for workers/pika-raster behind a real service binding.
				workers: [{ name: "raster", modules: true, compatibilityDate: "2026-10-01", scriptPath: "./tests/fake-raster.mjs" }],
			},
		}),
	],
	test: { include: ["tests/**/*.test.ts"], testTimeout: 30_000 },
});
