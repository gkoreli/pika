import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clampThinkingToSupported, cycleThinkingLevel, ThinkingEffortPicker } from "../src/nodes/workspace/ThinkingEffortPicker";

afterEach(() => cleanup());

describe("ThinkingEffortPicker supported thinking levels", () => {
	it("clamps unsupported Medium to High to match pi-ai, and never offers unsupported levels", () => {
		expect(clampThinkingToSupported("medium", ["off", "high"])).toBe("high");
		expect(clampThinkingToSupported("medium", ["high"])).toBe("high");
		expect(clampThinkingToSupported("medium", ["off", "low", "medium", "high"])).toBe("medium");
		expect(cycleThinkingLevel("high", ["off", "high"])).toBe("off");
		expect(cycleThinkingLevel("off", ["off", "high"])).toBe("high");

		const onChange = vi.fn();
		const { container } = render(
			<ThinkingEffortPicker value="medium" onChange={onChange} reasoningSupported supportedLevels={["off", "high"]} />,
		);
		const trigger = container.querySelector<HTMLButtonElement>("[data-thinking-picker]")!;
		expect(trigger.textContent).toContain("High");
		expect(trigger.getAttribute("data-thinking-level")).toBe("high");

		fireEvent.click(trigger);
		const options = [...document.querySelectorAll("[data-thinking-option]")].map((el) => el.getAttribute("data-thinking-option"));
		expect(options).toEqual(["off", "high"]);
		expect(document.querySelector("[data-thinking-option='medium']")).toBeNull();

		fireEvent.click(document.querySelector("[data-thinking-option='off']")!);
		expect(onChange).toHaveBeenCalledWith("off");
	});

	it("keeps Medium selected and offered when the model supports Medium", () => {
		const onChange = vi.fn();
		const { container } = render(
			<ThinkingEffortPicker value="medium" onChange={onChange} reasoningSupported supportedLevels={["off", "low", "medium", "high"]} />,
		);
		const trigger = container.querySelector<HTMLButtonElement>("[data-thinking-picker]")!;
		expect(trigger.textContent).toContain("Medium");
		expect(trigger.getAttribute("data-thinking-level")).toBe("medium");

		fireEvent.click(trigger);
		const options = [...document.querySelectorAll("[data-thinking-option]")].map((el) => el.getAttribute("data-thinking-option"));
		expect(options).toEqual(["off", "low", "medium", "high"]);
	});
});
