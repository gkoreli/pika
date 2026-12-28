/** Case E14 (`decisions.md` #12): "Use the file's" puts the owner's taken-out words into a `returned` outbox entry. */
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { fileHolderOf } from "../src/documents/fileRemarks";
import { createFileSession } from "../src/documents/files/session";
import { OnlyHere } from "../src/documents/OnlyHere";
import { bindSessionHolder } from "../src/documents/sessionHolder";
import { EditorStore, type FileTab } from "../src/nodes/editor";
import { Disk } from "./support/disk";

const PATH = "/repo/notes.md";
const KEY = `file:${PATH}`;
const TEXT = "# Notes\n\nIt was a sunny day.\n\nLast paragraph.\n";

afterEach(() => {
	cleanup();
	localStorage.clear();
});

describe("Case E14: Use the file's records taken-out words as a returned outbox entry", () => {
	it("creates a returned entry with reason 'You chose the file's version' and displays it in OnlyHere", async () => {
		const disk = new Disk();
		disk.put(TEXT);
		const store = new EditorStore({ place: { account: { scope: "https://pika.test/u/ada/" }, node: "n1" } });
		await store.setFiles(disk.connect());
		await store.open(PATH);
		store.openDocument(KEY);

		// Owner edits line; disk changes same line -> conflict bar ("Use the file's" / "Use mine").
		store.editDocument(KEY, TEXT.replace("sunny", "rainy and warm"));
		disk.put(TEXT.replace("sunny", "foggy"));
		await store.save(KEY);
		const tab = store.tab(KEY) as FileTab;
		expect(tab.disk?.kind).toBe("changed");

		// Owner chooses "Use the file's" (`store.reload(KEY)`).
		await store.reload(KEY);

		const holder = fileHolderOf(store, PATH);
		await waitFor(() => {
			const returned = holder.entries.get().filter((e) => e.state === "returned");
			expect(returned).toHaveLength(1);
			expect(returned[0]!.reason).toBe("You chose the file's version");
			expect(returned[0]!.words).toContain("rainy and warm");
		});

		// Verify `<OnlyHere>` on the file session renders the returned entry with Copy & Discard.
		const session = createFileSession(store, store.tab(KEY) as FileTab);
		bindSessionHolder(session, holder);
		render(<OnlyHere session={session} readOnly={false} onEmpty={() => {}} />);

		await waitFor(() => {
			const banner = document.querySelector("[data-only-here]");
			expect(banner).not.toBeNull();
			expect(banner!.textContent).toContain("You chose the file's version");
			expect(banner!.textContent).toContain("rainy and warm");
			expect(document.querySelector("[data-copy-edit]")).not.toBeNull();
			expect(document.querySelector("[data-discard-edit]")).not.toBeNull();
		});

		session.close();
		store.dispose();
	});
});
