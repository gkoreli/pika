import { cleanup, fireEvent, render } from "@testing-library/react";
import { readFileSync } from "node:fs";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markdownComponents, streamingMarkdownComponents } from "../src/components/Markdown";
import { dockedThread } from "../src/dev/DockedThreadPreview";
import { AgentThreadView } from "../src/nodes/workspace/AgentThreadView";
import { type DocumentLinks, DocumentLinksContext } from "../src/nodes/workspace/documentLinks";

const q = <T extends Element = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const nothing = async () => {};
const links = (over: Partial<DocumentLinks> = {}): DocumentLinks => ({
	id: "doc",
	title: "设计说明",
	subscribe: () => () => {},
	placeOf: () => "3. 合并与冲突",
	open: () => {},
	...over,
});

function show({
	messy = false,
	compact = true,
	beside,
	onCommand = nothing,
}: {
	messy?: boolean;
	compact?: boolean;
	beside?: DocumentLinks;
	onCommand?: () => Promise<void>;
} = {}) {
	const { agent, thread } = dockedThread({ documentId: "doc", now: Date.now(), messy });
	return render(
		<DocumentLinksContext.Provider value={beside}>
			<AgentThreadView
				node="n"
				nodeName="n"
				home="/h"
				agent={agent}
				thread={thread}
				connected
				filePaths={[]}
				onAttach={() => {}}
				onDetach={() => {}}
				onCommand={onCommand}
				onRespond={nothing}
				onStop={nothing}
				compact={compact}
				hideHeader
			/>
		</DocumentLinksContext.Provider>,
	);
}

beforeEach(() =>
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	),
);
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe("A docked conversation", () => {
	it("indents docked prose and bubbles by the 28px gutter under the speaker name", () => {
		show();
		const bodies = all("[data-docked-turn]");
		expect(bodies.length).toBeGreaterThan(0);
		for (const body of bodies) expect(body.className.split(" ").filter((name) => /^p[lrx]-/.test(name))).toEqual(["px-2.5"]);
		for (const head of all("[data-turn-head='agent']")) expect(head.parentElement!.className).toContain("px-2.5");
		for (const prose of all("[data-docked-turn] .prose-pika")) expect(prose.className).toContain("pl-7");
		for (const text of all("[data-user-surface] p")) expect(text.className).toContain("pl-7");
	});

	it("gives a table that streams and one that is settled the same cells, and both a bar that stays", () => {
		const text = "| a | b |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |\n";
		const { container } = render(
			<>
				<ReactMarkdown remarkPlugins={[remarkGfm]} components={streamingMarkdownComponents}>{text}</ReactMarkdown>
				<ReactMarkdown remarkPlugins={[remarkGfm]} components={markdownComponents}>{text}</ReactMarkdown>
			</>,
		);
		expect(container.querySelectorAll("[data-markdown-table] > [data-markdown-table-scroll] > table").length).toBe(2);
		expect(container.querySelector("[data-md-table-sort]")!.className).toContain("px-(--prose-cell-x,14px) py-(--prose-cell-y,10px)");
		const css = readFileSync("src/styles.css", "utf8");
		expect(css).toContain("padding: var(--prose-cell-y) var(--prose-cell-x);");
		expect(css).toContain("padding-right: calc(var(--prose-cell-x) + 20px);");
	});

	it("names every turn once, with its time, and says of the last one that it is going on", () => {
		show();
		const heads = all("[data-turn-head]");
		expect(heads.map((head) => head.dataset.turnHead)).toEqual(["owner", "agent", "owner", "agent", "owner", "agent"]);
		expect(heads.map((head) => head.textContent!.replace(/\d\d:\d\d|[A-Z][a-z]{2} \d+$/, "T"))).toEqual([
			"YouT",
			"AtlasT",
			"YouT",
			"AtlasT",
			"YouT",
			"AtlasWorking",
		]);
	});

	it("draws each call as a line that opens, with the running one apart from the finished ones", () => {
		show({ beside: links() });
		const steps = all("[data-worklog-step]");
		expect(steps.map((step) => step.dataset.stepStatus)).toEqual(["done", "done", "running"]);
		expect(steps[0]!.textContent).toMatch(/^Searchedcompact6 hits · 2\.1 spackages\/docs-worker\/src$/);
		expect(steps[2]!.textContent).toMatch(/^Runningdu -sh snapshots\/\*\d+ s$/);
		expect(steps[2]!.querySelector("[data-working-ring]")).not.toBeNull();
		const trigger = steps[0]!.querySelector<HTMLElement>("[data-worklog-step-trigger]")!;
		expect(trigger.getAttribute("aria-label")).toBe("Searched compact: details");
		fireEvent.click(trigger);
		expect(trigger.getAttribute("aria-expanded")).toBe("true");
		expect(steps[0]!.querySelector("[data-worklog-step-detail]")!.textContent).toContain("log.ts");
	});

	it("leads from an edit to its place in the document beside it, and nowhere when the place is not known", () => {
		const open = vi.fn();
		show({ beside: links({ open }) });
		expect(q("[data-document-link]")!.textContent).toBe("3. 合并与冲突");
		fireEvent.click(q("[data-document-link]")!);
		expect(open).toHaveBeenCalledWith({ summary: expect.stringContaining("Edited a paragraph"), at: expect.any(Number) });
		cleanup();
		// The kind of the block is in the tip and the label; the words on one line are the document and the section.
		show({ beside: links({ placeOf: () => "3. 合并与冲突 · Paragraph" }) });
		const link = q("[data-document-link]")!;
		expect([link.textContent, link.dataset.tip, link.getAttribute("aria-label")]).toEqual([
			"3. 合并与冲突",
			"设计说明 · 3. 合并与冲突 · Paragraph",
			"Show in document: 设计说明 · 3. 合并与冲突 · Paragraph",
		]);
		expect(link.className).toContain("h-6");
		cleanup();
		show({ beside: links({ placeOf: () => undefined }) });
		expect([q("[data-document-link]"), q("[data-document-chip]")!.textContent]).toEqual([null, "设计说明"]);
		cleanup();
		show();
		expect([q("[data-document-chip]"), q("[data-tool-name='document_edit']")!.textContent]).toEqual([null, "Editeda document"]);
	});

	it("keeps thoughts and earlier calls behind one line, and says in words what failed", () => {
		show({ messy: true, beside: links() });
		const group = q("[data-worklog-group]")!;
		const before = group.querySelectorAll("[data-worklog-step]").length;
		expect(before).toBe(4);
		expect(group.textContent).toContain("Could not edit");
		const summary = group.querySelector<HTMLElement>("[data-worklog-summary]")!;
		expect(summary.textContent).toBe("Thought 4.2 s · 3 earlier steps");
		fireEvent.click(summary);
		expect(summary.getAttribute("aria-expanded")).toBe("true");
		expect(group.querySelectorAll("[data-worklog-step]")).toHaveLength(8);
		expect(group.querySelector("[data-step-kind='thinking']")).not.toBeNull();
	});

	it("still copies, forks, and goes to a branch from a message and from a block of calls", () => {
		const onCommand = vi.fn(nothing);
		show({ onCommand });
		for (const selector of [
			"[data-agent-user-prompt] [data-entry-copy]",
			"[data-agent-assistant] [data-entry-copy]",
			"[data-agent-assistant] [data-entry-navigate]",
		])
			expect(q(selector), selector).not.toBeNull();
		fireEvent.click(q("[data-worklog-fork]")!);
		fireEvent.click(q("[data-agent-assistant] [data-entry-fork]")!);
		expect(onCommand.mock.calls.map((call) => (call as unknown[])[1])).toEqual([
			{ type: "fork", entryId: expect.any(String) },
			{ type: "fork", entryId: expect.any(String) },
		]);
	});

	it("does not change the big conversation", () => {
		show({ compact: false });
		expect(q("[data-turn-head]")).toBeNull();
		expect(q("[data-worklog-group]")!.dataset.worklogExpanded).toBe("false");
		expect(q("[data-worklog-step]")).toBeNull();
		expect(q("[data-run-directive='1']")!.textContent).toContain("#1");
	});
});
