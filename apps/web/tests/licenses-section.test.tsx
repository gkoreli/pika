import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { LICENSE_FILES, LicensesSection, licenseName } from "../src/components/settings/LicensesSection";

afterEach(cleanup);
const q = (selector: string) => document.querySelector<HTMLElement>(selector);
const directory = path.resolve(import.meta.dirname, "../public/licenses");

it("lists every file of the directory and shows its text", async () => {
	const files = readdirSync(directory).filter((file) => file.endsWith(".txt"));
	expect(files.length).toBeGreaterThan(0);
	expect(readdirSync(directory)).toEqual(files);
	expect(LICENSE_FILES.map((file) => file.name)).toEqual(expect.arrayContaining(files.map(licenseName)));
	expect(new Set(LICENSE_FILES.map((file) => file.name)).size).toBe(LICENSE_FILES.length);
	render(<LicensesSection />);
	fireEvent.click(q("[data-settings-licenses]")!);
	await waitFor(() => expect(document.querySelectorAll("[data-license-file]")).toHaveLength(LICENSE_FILES.length));
	fireEvent.click(q("[data-license-file='Typst fonts']")!);
	await waitFor(() => expect(q("[data-license-text]")?.textContent).toBe(readFileSync(path.join(directory, "typst-fonts.txt"), "utf8")));
	fireEvent.click(q("[data-license-back]")!);
	expect(q("[data-license-file='Google Sans Code']")).not.toBeNull();
});

it("makes names from file names", () => {
	expect(licenseName("/x/latex-engine.txt")).toBe("Latex engine");
	expect(licenseName("/x/LICENSE-SymbolsNerdFont.txt")).toBe("Symbols Nerd Font");
});
