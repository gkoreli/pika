import { describe, expect, it } from "vitest";
import { supportedThinkingLevelsOf } from "../src/models.ts";

describe("supportedThinkingLevelsOf", () => {
	it("omits Medium when a Magpie model's thinkingLevelMap disables it (e.g. auto/deepseek-flash)", () => {
		expect(
			supportedThinkingLevelsOf({
				id: "auto/deepseek-flash",
				reasoning: true,
				thinkingLevelMap: { off: "none", minimal: null, low: null, medium: null, high: "high", xhigh: null, max: null },
			}),
		).toEqual(["off", "high"]);

		expect(
			supportedThinkingLevelsOf({
				id: "auto/deepseek-flash",
				reasoning: true,
				thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: "high", xhigh: null, max: null },
			}),
		).toEqual(["high"]);
	});

	it("returns standard levels when thinkingLevelMap is absent, and off only for non-reasoning models", () => {
		expect(supportedThinkingLevelsOf({ id: "claude-sonnet-4-5", reasoning: true })).toEqual([
			"off",
			"minimal",
			"low",
			"medium",
			"high",
		]);
		expect(supportedThinkingLevelsOf({ id: "gpt-4o", reasoning: false })).toEqual(["off"]);
		expect(supportedThinkingLevelsOf({ id: "unknown" })).toBeUndefined();
	});
});
