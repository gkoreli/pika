import { createStore } from "@pika/documents";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import type { SourceController, SourceState } from "../src/documents/modes/source/controller";
import { SourceToolbar } from "../src/documents/modes/source/Toolbar";

it("says that the page is fitted by its width, and goes back to that from a zoom", () => {
	const state = createStore({ view: "split", zoom: "fit", phase: "ready", problems: [], current: true, pages: [{}] } as unknown as SourceState);
	const patch = (change: Partial<SourceState>) => state.set({ ...state.get(), ...change });
	render(<SourceToolbar controller={{ state, patch, mode: { words: { loading: "" } } } as unknown as SourceController} />);
	const fit = screen.getByRole("button", { name: "Fit width" });
	expect(fit.getAttribute("data-tip")).toBe("Fit width");
	fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
	expect(fit.textContent).toBe("125%");
	fireEvent.click(fit);
	expect(state.get().zoom).toBe("fit");
	expect(fit.textContent).toBe("Fit width");
});
