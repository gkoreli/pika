import { defineConfig } from "vitest/config";

/** Runs in Node against real Workers. See `stack.ts` for what it needs. */
export default defineConfig({
	test: { root: import.meta.dirname, include: ["*.test.ts"], testTimeout: 60_000, hookTimeout: 180_000, maxWorkers: 1, fileParallelism: false },
});
