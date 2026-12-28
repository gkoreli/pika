import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		environment: "node",
		include: ["tests/outbox-model/tla.model.ts", "tests/outbox-model/model.runner.ts"],
		testTimeout: 20 * 60 * 1000,
	},
});
