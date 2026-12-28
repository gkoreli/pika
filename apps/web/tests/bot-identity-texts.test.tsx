// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UpdateBotRequest } from "../src/lib/api";
import type { BotRecord } from "../src/nodes/contract";
import { BotIdentityTab } from "../src/nodes/workspace/bots/BotIdentityTab";

beforeEach(() => {
	localStorage.clear();
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

function makeBot(overrides: Partial<BotRecord> = {}): BotRecord {
	return {
		id: "b1",
		slug: "ops-bot",
		name: "Ops Bot",
		hostNodeId: "n1",
		hostGeneration: 1,
		soulMd: "Initial soul",
		memoryMd: "Initial memory",
		hasUndo: true,
		permissionMode: "propose-only",
		chatrooms: ["ops"],
		enabled: true,
		revision: 1,
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

function mountTab(initial: BotRecord = makeBot(), onUpdateImpl?: (input: UpdateBotRequest, current: BotRecord) => Promise<BotRecord> | BotRecord) {
	let setBotRef!: (next: BotRecord | ((prev: BotRecord) => BotRecord)) => void;
	const onUpdateBot = vi.fn(async (input: UpdateBotRequest) => {
		let next!: BotRecord;
		setBotRef((prev) => {
			next = {
				...prev,
				...(input.soulMd !== undefined && { soulMd: input.soulMd }),
				...(input.memoryMd !== undefined && { memoryMd: input.memoryMd }),
				...(input.enabled !== undefined && { enabled: input.enabled }),
				...(input.name !== undefined && { name: input.name }),
				...(input.description !== undefined && { description: input.description }),
				revision: prev.revision + 1,
			};
			return next;
		});
		if (onUpdateImpl) {
			const custom = await onUpdateImpl(input, next);
			setBotRef(custom);
		}
	});
	const onUndoMemory = vi.fn(async () => {
		setBotRef((prev) => ({ ...prev, memoryMd: "Memory before undo", hasUndo: false, revision: prev.revision + 1 }));
	});
	const onDeleteBot = vi.fn(async () => {});

	function Harness() {
		const [bot, setBot] = useState(initial);
		setBotRef = setBot;
		return <BotIdentityTab bot={bot} onUpdateBot={onUpdateBot} onUndoMemory={onUndoMemory} onDeleteBot={onDeleteBot} />;
	}

	const view = render(<Harness />);
	const soul = () => view.container.querySelector<HTMLTextAreaElement>("[data-bot-soul-editor]")!;
	const memory = () => view.container.querySelector<HTMLTextAreaElement>("[data-bot-memory-editor]")!;
	const updateServer = (patch: Partial<BotRecord>) =>
		act(() => {
			setBotRef((prev) => ({ ...prev, ...patch, revision: patch.revision ?? prev.revision + 1 }));
		});
	return { view, soul, memory, onUpdateBot, onUndoMemory, updateServer };
}

describe("BotIdentityTab preserves unsaved SOUL.md and MEMORY.md text", () => {
	it("keeps unsaved MEMORY.md when saving SOUL.md, and keeps unsaved SOUL.md when saving MEMORY.md", async () => {
		const { view, soul, memory } = mountTab();
		fireEvent.change(memory(), { target: { value: "Unsaved memory notes" } });
		fireEvent.change(soul(), { target: { value: "Updated soul" } });
		await act(async () => {
			fireEvent.click(view.container.querySelector("[data-save-soul]")!);
		});
		expect(soul().value).toBe("Updated soul");
		expect(memory().value).toBe("Unsaved memory notes");

		fireEvent.change(soul(), { target: { value: "Unsaved soul draft" } });
		await act(async () => {
			fireEvent.click(view.container.querySelector("[data-save-memory]")!);
		});
		expect(memory().value).toBe("Unsaved memory notes");
		expect(soul().value).toBe("Unsaved soul draft");
	});

	it("keeps unsaved SOUL.md and MEMORY.md across Enabled toggles and unrelated bot updates", async () => {
		const { view, soul, memory, updateServer } = mountTab();
		fireEvent.change(soul(), { target: { value: "My soul draft" } });
		fireEvent.change(memory(), { target: { value: "My memory draft" } });

		await act(async () => {
			fireEvent.click(view.container.querySelector("[data-bot-enabled-toggle]")!);
		});
		expect(soul().value).toBe("My soul draft");
		expect(memory().value).toBe("My memory draft");

		updateServer({ chatrooms: ["ops", "eng"], revision: 9 });
		expect(soul().value).toBe("My soul draft");
		expect(memory().value).toBe("My memory draft");
	});

	it("keeps unsaved text when the saved text changes elsewhere and lets the owner inspect, use saved, or save mine", async () => {
		const { view, soul, memory, updateServer, onUpdateBot } = mountTab();
		fireEvent.change(soul(), { target: { value: "My local soul" } });
		fireEvent.change(memory(), { target: { value: "My local memory" } });

		updateServer({ soulMd: "Remote soul update", memoryMd: "Remote memory update" });
		expect(soul().value).toBe("My local soul");
		expect(memory().value).toBe("My local memory");

		const soulConflict = view.container.querySelector<HTMLElement>("[data-bot-soul-conflict]");
		const memoryConflict = view.container.querySelector<HTMLElement>("[data-bot-memory-conflict]");
		expect(soulConflict).not.toBeNull();
		expect(memoryConflict).not.toBeNull();
		expect(soulConflict?.getAttribute("role")).toBe("alert");

		// Inspect saved text before deciding
		fireEvent.click(soulConflict!.querySelector("[data-conflict-show-saved]")!);
		expect(soulConflict!.textContent).toContain("Remote soul update");

		// Choose "Use saved" on SOUL.md
		fireEvent.click(soulConflict!.querySelector("[data-conflict-use-saved]")!);
		expect(soul().value).toBe("Remote soul update");
		expect(view.container.querySelector("[data-bot-soul-conflict]")).toBeNull();

		// Choose "Save mine" on MEMORY.md
		await act(async () => {
			fireEvent.click(memoryConflict!.querySelector("[data-conflict-save-mine]")!);
		});
		expect(onUpdateBot).toHaveBeenLastCalledWith({ memoryMd: "My local memory" });
		expect(memory().value).toBe("My local memory");
		expect(view.container.querySelector("[data-bot-memory-conflict]")).toBeNull();
	});

	it("keeps unsaved MEMORY.md text and shows a choice when Undo restores an older snapshot", async () => {
		const { view, memory } = mountTab();
		fireEvent.change(memory(), { target: { value: "Typed before undo" } });
		await act(async () => {
			fireEvent.click(view.container.querySelector("[data-undo-memory]")!);
		});
		expect(memory().value).toBe("Typed before undo");
		const conflict = view.container.querySelector<HTMLElement>("[data-bot-memory-conflict]");
		expect(conflict).not.toBeNull();
		fireEvent.click(conflict!.querySelector("[data-conflict-use-saved]")!);
		expect(memory().value).toBe("Memory before undo");
	});

	it("keeps extra typing made while a save is in flight without a false conflict", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let current = makeBot();
		let setBotRef!: (next: BotRecord) => void;
		const onUpdateBot = vi.fn(async (input: UpdateBotRequest) => {
			await gate;
			current = { ...current, ...(input.soulMd !== undefined && { soulMd: input.soulMd }), revision: current.revision + 1 };
			setBotRef(current);
		});
		function Harness() {
			const [bot, setBot] = useState(current);
			setBotRef = setBot;
			return <BotIdentityTab bot={bot} onUpdateBot={onUpdateBot} onUndoMemory={async () => {}} onDeleteBot={async () => {}} />;
		}
		const view = render(<Harness />);
		const soul = () => view.container.querySelector<HTMLTextAreaElement>("[data-bot-soul-editor]")!;
		fireEvent.change(soul(), { target: { value: "First draft" } });
		fireEvent.click(view.container.querySelector("[data-save-soul]")!);
		fireEvent.change(soul(), { target: { value: "First draft + extra" } });
		await act(async () => {
			release();
			await Promise.resolve();
		});
		await waitFor(() => expect(view.container.querySelector("[data-save-soul]")?.textContent).toContain("Save"));
		expect(soul().value).toBe("First draft + extra");
		expect(view.container.querySelector("[data-bot-soul-conflict]")).toBeNull();
	});

	it("updates untouched fields silently and resets when switching to another bot", () => {
		const { view, soul, memory, updateServer } = mountTab();
		updateServer({ soulMd: "Server updated soul" });
		expect(soul().value).toBe("Server updated soul");
		expect(view.container.querySelector("[data-bot-soul-conflict]")).toBeNull();

		fireEvent.change(soul(), { target: { value: "Dirty on b1" } });
		updateServer({ id: "b2", slug: "two", name: "Two", soulMd: "Soul of b2", memoryMd: "Memory of b2", revision: 1 });
		expect(soul().value).toBe("Soul of b2");
		expect(memory().value).toBe("Memory of b2");
		expect(view.container.querySelector("[data-bot-soul-conflict]")).toBeNull();
	});

	it("never puts the old saved text back when onUpdateBot resolves before the bot prop updates", async () => {
		let setBotRef!: (next: BotRecord | ((prev: BotRecord) => BotRecord)) => void;
		const onUpdateBot = vi.fn(async () => {
			// Resolves BEFORE the parent updates the bot prop (e.g. parent waits for refresh/WS event).
		});
		function Harness() {
			const [bot, setBot] = useState(makeBot());
			setBotRef = setBot;
			return <BotIdentityTab bot={bot} onUpdateBot={onUpdateBot} onUndoMemory={async () => {}} onDeleteBot={async () => {}} />;
		}
		const view = render(<Harness />);
		const soul = () => view.container.querySelector<HTMLTextAreaElement>("[data-bot-soul-editor]")!;
		fireEvent.change(soul(), { target: { value: "Saved text" } });
		await act(async () => {
			fireEvent.click(view.container.querySelector("[data-save-soul]")!);
			await Promise.resolve();
		});
		// Right after onUpdateBot resolves, bot.soulMd is still "Initial soul".
		expect(soul().value).toBe("Saved text");
		expect(view.container.querySelector("[data-bot-soul-conflict]")).toBeNull();

		// Later the updated bot prop arrives.
		act(() => setBotRef((prev) => ({ ...prev, soulMd: "Saved text", revision: prev.revision + 1 })));
		expect(soul().value).toBe("Saved text");
		expect(view.container.querySelector("[data-bot-soul-conflict]")).toBeNull();
		expect(view.container.querySelector<HTMLButtonElement>("[data-save-soul]")?.disabled).toBe(true);
	});

	it("keeps typing made during and after Save when onUpdateBot resolves before the bot prop updates, then detects a real remote edit", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let setBotRef!: (next: BotRecord | ((prev: BotRecord) => BotRecord)) => void;
		const onUpdateBot = vi.fn(async () => {
			await gate;
			// Resolves BEFORE parent updates bot prop.
		});
		function Harness() {
			const [bot, setBot] = useState(makeBot());
			setBotRef = setBot;
			return <BotIdentityTab bot={bot} onUpdateBot={onUpdateBot} onUndoMemory={async () => {}} onDeleteBot={async () => {}} />;
		}
		const view = render(<Harness />);
		const soul = () => view.container.querySelector<HTMLTextAreaElement>("[data-bot-soul-editor]")!;
		fireEvent.change(soul(), { target: { value: "Draft 1" } });
		fireEvent.click(view.container.querySelector("[data-save-soul]")!);
		// Type while save is in flight
		fireEvent.change(soul(), { target: { value: "Draft 1 + during" } });
		await act(async () => {
			release();
			await Promise.resolve();
		});
		// Save resolved before bot prop updated: must keep text and show NO false conflict
		expect(soul().value).toBe("Draft 1 + during");
		expect(view.container.querySelector("[data-bot-soul-conflict]")).toBeNull();
		// Type more before bot prop arrives
		fireEvent.change(soul(), { target: { value: "Draft 1 + during + after" } });
		expect(soul().value).toBe("Draft 1 + during + after");
		expect(view.container.querySelector("[data-bot-soul-conflict]")).toBeNull();
		// Now the saved bot prop arrives with "Draft 1"
		act(() => setBotRef((prev) => ({ ...prev, soulMd: "Draft 1", revision: prev.revision + 1 })));
		expect(soul().value).toBe("Draft 1 + during + after");
		expect(view.container.querySelector("[data-bot-soul-conflict]")).toBeNull();
		expect(view.container.querySelector<HTMLButtonElement>("[data-save-soul]")?.disabled).toBe(false);
		// Now a genuinely different remote edit arrives
		act(() => setBotRef((prev) => ({ ...prev, soulMd: "Edited elsewhere", revision: prev.revision + 1 })));
		expect(soul().value).toBe("Draft 1 + during + after");
		expect(view.container.querySelector("[data-bot-soul-conflict]")).not.toBeNull();
	});

	it("persists unsaved SOUL.md and MEMORY.md drafts across reload (case D14) and isolates them by account/bot", async () => {
		const ALICE = "https://pika.test/u/alice/api/v1/";
		const BOB = "https://pika.test/u/bob/api/v1/";
		const bot = makeBot();
		const noop = async () => {};
		const first = render(<BotIdentityTab bot={bot} scope={ALICE} onUpdateBot={noop} onUndoMemory={noop} onDeleteBot={noop} />);
		fireEvent.change(first.container.querySelector("[data-bot-soul-editor]")!, { target: { value: "Unsaved soul before reload" } });
		fireEvent.change(first.container.querySelector("[data-bot-memory-editor]")!, { target: { value: "Unsaved memory before reload" } });
		first.unmount();

		// Another account or another bot does not see Alice's b1 draft.
		const bobView = render(<BotIdentityTab bot={bot} scope={BOB} onUpdateBot={noop} onUndoMemory={noop} onDeleteBot={noop} />);
		await act(() => new Promise((r) => setTimeout(r, 20)));
		expect(bobView.container.querySelector<HTMLTextAreaElement>("[data-bot-soul-editor]")!.value).toBe("Initial soul");
		bobView.unmount();

		// Reloading Alice's b1 restores both drafts and detects a remote change if server text also changed.
		const reloaded = render(
			<BotIdentityTab bot={{ ...bot, soulMd: "Server changed while away" }} scope={ALICE} onUpdateBot={noop} onUndoMemory={noop} onDeleteBot={noop} />,
		);
		await waitFor(() =>
			expect(reloaded.container.querySelector<HTMLTextAreaElement>("[data-bot-soul-editor]")!.value).toBe("Unsaved soul before reload"),
		);
		expect(reloaded.container.querySelector<HTMLTextAreaElement>("[data-bot-memory-editor]")!.value).toBe("Unsaved memory before reload");
		expect(reloaded.container.querySelector("[data-bot-soul-conflict]")).not.toBeNull();
		expect(reloaded.container.querySelector("[data-bot-memory-conflict]")).toBeNull();

		// Clicking "Use saved" clears the draft so a subsequent reload stays clean.
		fireEvent.click(reloaded.container.querySelector("[data-bot-soul-conflict] [data-conflict-use-saved]")!);
		expect(reloaded.container.querySelector<HTMLTextAreaElement>("[data-bot-soul-editor]")!.value).toBe("Server changed while away");
		reloaded.unmount();

		const afterUseSaved = render(
			<BotIdentityTab bot={{ ...bot, soulMd: "Server changed while away" }} scope={ALICE} onUpdateBot={noop} onUndoMemory={noop} onDeleteBot={noop} />,
		);
		await act(() => new Promise((r) => setTimeout(r, 20)));
		expect(afterUseSaved.container.querySelector<HTMLTextAreaElement>("[data-bot-soul-editor]")!.value).toBe("Server changed while away");
		expect(afterUseSaved.container.querySelector<HTMLTextAreaElement>("[data-bot-memory-editor]")!.value).toBe("Unsaved memory before reload");
	});
});
