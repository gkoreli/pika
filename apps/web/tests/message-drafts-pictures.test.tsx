/** Pictures of messages live directly inside their `@pika/outbox` entry: large images survive reload and go with their entry. */
import { createMemoryDevice, type Device, isValidEntry, Outbox } from "@pika/outbox";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentImage } from "../src/nodes/contract";
import { type DraftPlace, MessageDrafts, MessageDraftsContext } from "../src/nodes/message-drafts";
import { ComposerDock } from "../src/nodes/workspace/ComposerDock";

const SERVER = "https://pika.test/u/ada/api/v1/";
const ATLAS: DraftPlace = { node: "n1", conversation: "ag-a" };
const PNG = "iVBORw0KGgo";
const picture = (data = PNG): AgentImage => ({ type: "image", data, mimeType: "image/png" });
const settled = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));

let device: ReturnType<typeof createMemoryDevice>;
const opened: (() => void)[] = [];

function openWindow(override?: (base: Device) => Device) {
	const dev = override ? override(device) : device;
	const drafts = new MessageDrafts(new Outbox(dev, { openThrottleMs: 0, beforeUnload: false }));
	const stop = drafts.connect();
	opened.push(stop);
	return {
		drafts,
		close: async () => {
			stop();
			await settled();
		},
	};
}

const PROVIDERS: ComponentProps<typeof ComposerDock>["providers"] = [];
const composer = (drafts: MessageDrafts, props: Partial<ComponentProps<typeof ComposerDock>> = {}) => (
	<MessageDraftsContext.Provider value={drafts}>
		<ComposerDock draftPlace={ATLAS} providers={PROVIDERS} onSubmit={() => {}} {...props} />
		<button type="button" data-elsewhere="" />
	</MessageDraftsContext.Provider>
);
const area = () => document.querySelector<HTMLTextAreaElement>("[data-composer-textarea]")!;
const shownPictures = () => [...document.querySelectorAll("[data-composer-image-chip]")].map((item) => item.textContent);
const type = (text: string) => act(async () => void fireEvent.change(area(), { target: { value: text } }));
const UNKEPT = "PNGWill not be kept if you leave";

beforeEach(() => {
	device = createMemoryDevice(SERVER);
	vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
	cleanup();
	for (const stop of opened.splice(0)) stop();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("Pictures of a message on @pika/outbox", () => {
	it("survive a reload also when they are large (5 MB)", async () => {
		const large = "A".repeat(7_000_000);
		const first = openWindow();
		first.drafts.field(ATLAS).write("Look", [picture(large)]);
		await first.close();

		const second = openWindow();
		render(composer(second.drafts));
		await waitFor(() => expect([area().value, shownPictures()]).toEqual(["Look", ["PNG"]]));
	});

	it("go with their entry when the message is sent or emptied (no separate picture store)", async () => {
		const first = openWindow();
		const sending = first.drafts.field(ATLAS).send("Look", [picture()], new Set());
		await settled();
		expect((await device.listAll()).rows.filter((r) => isValidEntry(r) && r.kind === "message")).toHaveLength(1);
		sending.taken();
		await settled();
		expect((await device.listAll()).rows.filter((r) => isValidEntry(r) && r.kind === "message")).toEqual([]);
	});

	it("follow the words when the database opens slowly after reload, and what is typed meanwhile stays", async () => {
		const first = openWindow();
		first.drafts.field(ATLAS).write("Look", [picture()]);
		await first.close();

		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const second = openWindow((base) => ({
			...base,
			openHolder: async (...args) => {
				await gate;
				return base.openHolder(...args);
			},
		}));
		render(composer(second.drafts));
		expect([area().value, shownPictures()]).toEqual(["", []]);
		act(() => area().focus());
		await type("Look here");
		await act(async () => release());
		await waitFor(() => expect([area().value, shownPictures()]).toEqual(["Look here", ["PNG"]]));
	});

	it("say when storage is full and recover once space returns", async () => {
		let full = true;
		const win = openWindow((base) => ({
			...base,
			casWrite: async (...args) => {
				if (full) throw new DOMException("QuotaExceededError", "QuotaExceededError");
				return base.casWrite(...args);
			},
		}));
		render(composer(win.drafts));
		await settled();
		win.drafts.field(ATLAS).write("Look", [picture()]);
		await waitFor(() => expect(shownPictures()).toEqual([UNKEPT]));
		full = false;
		win.drafts.field(ATLAS).write("Look again", [picture()]);
		await waitFor(() => expect(shownPictures()).toEqual(["PNG"]));
	});

	it("are claimed by the second window once the first window closes", async () => {
		const one = openWindow();
		const two = openWindow();
		render(composer(two.drafts));
		await settled();
		one.drafts.field(ATLAS).write("Look", [picture()]);
		await settled();
		expect(shownPictures()).toEqual([]);
		await one.close();
		await waitFor(() => expect([area().value, shownPictures()]).toEqual(["Look", ["PNG"]]));
	});

	it("restores both text and picture into a focused empty composer when a send fails", async () => {
		const win = openWindow();
		render(composer(win.drafts));
		await settled();
		const sending = win.drafts.field(ATLAS).send("Deploy emergency fix", [picture()], new Set());
		act(() => area().focus());
		expect([area().value, shownPictures()]).toEqual(["", []]);
		act(() => sending.failed());
		await waitFor(() => expect([area().value, shownPictures()]).toEqual(["Deploy emergency fix", ["PNG"]]));
	});
});
