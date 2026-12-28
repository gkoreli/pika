// @vitest-environment jsdom
import { type ConnectionState, createStore, type DocumentSession } from "@pika/documents";
import { createIndexedDbLocalStore } from "@pika/documents/browser";
import { createMemoryDocuments } from "@pika/documents/memory";
import { createTestModule } from "@pika/documents/testing";
import { createMemoryDevice, OpenField, Outbox } from "@pika/outbox";
import { FakeBrowser } from "@pika/outbox/testing";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { editsAtRisk, leaveSession, losesEdits, takeHeld } from "../src/documents/held";
import { OnlyHere } from "../src/documents/OnlyHere";
import { ConnectionStatus } from "../src/documents/status";
import { WorkspaceTooltips } from "../src/nodes/chrome/Tooltips";

function makeSession(docId = "doc_err") {
	const outbox = new Outbox(createMemoryDevice(), { openThrottleMs: 0, beforeUnload: false });
	const holder = outbox.open(`doc:${docId}`);
	const doc = new Y.Doc();
	const connection = createStore<ConnectionState>({ state: "live", unsavedUpdates: 0, persistedLocally: true });
	const session = {
		id: docId,
		doc,
		outbox,
		holder: createStore(holder),
		connection,
		waitingEdits: createStore<number | undefined>(0),
		refusedComments: createStore([]),
		lostTexts: createStore([]),
	} as unknown as DocumentSession;
	return { session, outbox, holder, connection };
}

describe("Rule 7: outbox.errors in status line and OnlyHere list", () => {
	it("shows outbox.errors in ConnectionStatus and lists the entry id, words, and reason in OnlyHere", async () => {
		const { session, holder } = makeSession();
		await holder.ready;
		// Trigger a Rule 7 disallowed transition error (confirmed -> open) so outbox.errors records it.
		await holder.put({ id: "e_bad", kind: "yjs", state: "confirmed", words: "important draft words", data: {} });
		await holder.put({ id: "e_bad", kind: "yjs", state: "open", words: "important draft words", data: {} });
		expect(session.outbox!.errors.get().length).toBe(1);

		render(
			<div>
				<ConnectionStatus session={session} onShow={vi.fn()} />
				<OnlyHere session={session} readOnly={false} onEmpty={vi.fn()} />
			</div>,
		);

		const status = screen.getByRole("status");
		expect(status.textContent).toContain("1 edit not saved");
		expect(document.body.textContent).toContain("important draft words");
		expect(document.body.textContent).toContain("e_bad");

		act(() => {
			holder.dismissError("e_bad");
		});
		expect(status.textContent).toBe("Saved");
		expect(session.outbox!.errors.get()).toEqual([]);

		await act(async () => {
			await holder.close();
		});
	});

	it("shows how many edits wait in another window from holder.otherCount", async () => {
		const { session, holder } = makeSession("doc_other");
		await holder.ready;
		holder.otherCount.set(2);

		render(<ConnectionStatus session={session} onShow={vi.fn()} />);
		expect(screen.getByRole("status").textContent).toBe("2 edits wait in another window");

		act(() => {
			holder.otherCount.set(1);
		});
		expect(screen.getByRole("status").textContent).toBe("1 edit waits in another window");

		await act(async () => {
			await holder.close();
		});
	});

	it("dismisses the hovered offline other-window tooltip immediately when status becomes Saved on reconnect", async () => {
		vi.useFakeTimers();
		try {
			const { session, holder, connection } = makeSession("doc_tooltip_reconnect");
			await holder.ready;
			connection.set({ state: "offline", unsavedUpdates: 0, persistedLocally: true });
			holder.otherCount.set(11);

			function Host() {
				const [root, setRoot] = useState<HTMLDivElement | null>(null);
				return (
					<div ref={setRoot}>
						<ConnectionStatus session={session} onShow={vi.fn()} />
						<WorkspaceTooltips root={root} />
					</div>
				);
			}

			render(<Host />);
			const status = screen.getByRole("status");
			expect(status.textContent).toBe("Offline");

			fireEvent.pointerOver(status, { pointerType: "mouse" });
			act(() => vi.advanceTimersByTime(700));
			expect(document.querySelector("[data-tooltip]")?.textContent).toContain("11 edits wait in another window");

			// Reconnect and clear otherCount without moving the pointer.
			await act(async () => {
				holder.otherCount.set(0);
				connection.set({ state: "live", unsavedUpdates: 0, persistedLocally: true });
			});

			expect(status.textContent).toBe("Saved");
			expect(document.querySelector("[data-tooltip]")).toBeNull();

			await act(async () => {
				await holder.close();
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it("aligns losesEdits and leaveSession with holder.atRisk for an unpersisted open field", async () => {
		const browser = new FakeBrowser();
		try {
			const page = browser.page();
			const local = page.run(() => createIndexedDbLocalStore("https://pika.test/u/leaving-guard/"));
			const backend = createMemoryDocuments({
				modules: [createTestModule()],
				seed: [{ id: "doc", type: "text", title: "T", source: "Some words" }],
			});
			const { client } = page.run(() => backend.addClient({ local }));
			const session = page.run(() => client.open("doc"));
			await browser.settle();

			browser.idbQuota = 0;
			const field = page.run(() => new OpenField(session.holder!, { kind: "cell", key: "r1:c1", idPrefix: "cel" }));
			page.run(() => field.type("unpersisted cell words", { text: "unpersisted cell words" }));
			await browser.advance(500);

			expect(session.holder!.get().atRisk.get()).toBe(true);
			expect(session.connection.get().unsavedUpdates).toBe(0);
			expect(losesEdits(session.connection.get())).toBe(true);

			leaveSession(client, session);
			expect(editsAtRisk(client).get()).toContain(session);

			const reclaimed = takeHeld(client, "doc");
			expect(reclaimed).toBe(session);
			browser.idbQuota = Number.POSITIVE_INFINITY;
			field.dispose();
			page.run(() => session.close());
			await browser.settle();
		} finally {
			browser.dispose();
		}
	});
});
