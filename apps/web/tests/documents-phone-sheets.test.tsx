import { typstModule, webModule } from "@pika/docs-source";
import type { DocumentSession } from "@pika/documents";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { StripFrame } from "../src/documents/canvas/Strip";
import { readLayout, rememberLayout } from "../src/documents/modes/source/layout";
import { TypstController } from "../src/documents/modes/typst/controller";
import type { TypesetEngine } from "../src/documents/modes/typst/engine/engine";
import { WebController } from "../src/documents/modes/web/controller";
import { ActivityRail } from "../src/nodes/chrome/ActivityRail";
import { WorkspaceTopStrip } from "../src/nodes/chrome/Chrome";
import { LAYOUT_DEFAULTS, LAYOUT_KEY, saveLayout } from "../src/nodes/layout";
import { CompanionAgentPane } from "../src/nodes/workspace/CompanionAgentPane";
import { WorkspaceShellStore } from "../src/pages/workspace/store";
import { WorkspaceFrame } from "../src/pages/workspace/WorkspaceCanvas";
import { useCompanionOpen, useSidebarColumn, WorkspaceShellProvider } from "../src/pages/workspace/WorkspaceContext";
import { installMatchMedia } from "./support/media";

const q = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const storedLayout = () => JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? "{}") as Record<string, unknown>;

function widthMatcher(getWidth: () => number) {
	return (query: string) => {
		const max = /max-width:\s*(\d+)px/.exec(query);
		if (max) return getWidth() <= Number(max[1]);
		const min = /min-width:\s*(\d+)px/.exec(query);
		if (min) return getWidth() >= Number(min[1]);
		return false;
	};
}

function PhoneShell({ withAgent = false }: { withAgent?: boolean }) {
	const [store] = useState(() => new WorkspaceShellStore({ routeView: "workspace", hasNodeTarget: true }));
	return (
		<WorkspaceShellProvider store={store}>
			<PhoneShellInner withAgent={withAgent} />
		</WorkspaceShellProvider>
	);
}

function PhoneShellInner({ withAgent }: { withAgent: boolean }) {
	const column = useSidebarColumn();
	const companion = useCompanionOpen();
	return (
		<WorkspaceFrame
			column={column}
			activityRail={<ActivityRail domain="documents" onSelectDomain={() => {}} showDocuments socket="open" online={1} nodes={1} />}
			sidebar={<div data-sidebar-marker="">Outline</div>}
			topStrip={
				<WorkspaceTopStrip
					domain="documents"
					majorMode="agent"
					title="Doc"
					{...(withAgent ? { companion: { open: companion.open, onToggle: companion.toggle } } : {})}
				/>
			}
		>
			<div data-canvas-marker="">Document body</div>
			{withAgent && (
				<CompanionAgentPane
					open={companion.open}
					atWindowTop
					onCollapse={() => companion.setOpen(false)}
					sessions={[{ id: "s1", label: "Dev agent" }]}
					activeSessionId="s1"
					onSelectSession={() => {}}
				>
					<div data-agent-body="">Agent thread</div>
				</CompanionAgentPane>
			)}
		</WorkspaceFrame>
	);
}

let width = 390;
let restoreMedia: () => void;

beforeEach(() => {
	localStorage.clear();
	width = 390;
	restoreMedia = installMatchMedia(widthMatcher(() => width));
});

afterEach(() => {
	cleanup();
	restoreMedia();
});

describe("Phone viewport (< 640 px): one thing on screen at a time", () => {
	it("starts sidebar closed on phone even when desktop saved it open, opens full-width with left close button and Back support, without changing desktop choice", () => {
		saveLayout({ ...LAYOUT_DEFAULTS, railOpen: true, companionOpen: true });
		render(<PhoneShell />);

		// Closed on phone when page opens
		expect(q("[data-activity-rail]")).toBeNull();
		const openBtn = q<HTMLButtonElement>("[data-toggle-rail]")!;
		expect(openBtn.getAttribute("aria-label")).toBe("Show sidebar");

		// Opens full-width over document, no splitter, close button first in header (same place as open button)
		fireEvent.click(openBtn);
		const aside = q<HTMLElement>("[data-activity-rail]")!;
		expect(aside).not.toBeNull();
		expect(aside.className).toContain("fixed");
		expect(aside.className).toContain("inset-0");
		expect(q("[data-splitter='rail']")).toBeNull();
		const header = aside.firstElementChild!;
		expect(header.firstElementChild?.hasAttribute("data-toggle-rail")).toBe(true);

		// Browser Back closes the open sidebar
		act(() => {
			window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
		});
		expect(q("[data-activity-rail]")).toBeNull();

		// Desktop stored choice was never mutated by opening/closing on phone
		expect(storedLayout().railOpen).toBe(true);
		expect(storedLayout().companionOpen).toBe(true);
	});

	it("starts docked agent closed on phone, opens full-width with its own close button and Back support, and keeps only one sheet open at a time", () => {
		saveLayout({ ...LAYOUT_DEFAULTS, railOpen: true, companionOpen: true });
		render(<PhoneShell withAgent />);

		// Both closed initially
		expect(q("[data-activity-rail]")).toBeNull();
		expect(q("[data-companion-agent]")).toBeNull();

		// Open docked agent -> full-width overlay with visible close button
		fireEvent.click(q<HTMLButtonElement>("[data-toggle-companion]")!);
		const pane = q<HTMLElement>("[data-companion-agent]")!;
		expect(pane).not.toBeNull();
		expect(pane.className).toContain("fixed");
		expect(pane.className).toContain("inset-0");
		const closeBtn = pane.querySelector<HTMLButtonElement>("[data-toggle-companion]")!;
		expect(closeBtn).not.toBeNull();
		expect(closeBtn.getAttribute("aria-label")).toBe("Hide companion agent");

		// Opening sidebar while agent is open closes the agent (one thing at a time)
		fireEvent.click(q<HTMLButtonElement>("[data-toggle-rail]")!);
		expect(q("[data-activity-rail]")).not.toBeNull();
		expect(q("[data-companion-agent]")).toBeNull();

		// Open agent again and close via Back button
		fireEvent.click(q<HTMLButtonElement>("[data-toggle-companion]")!);
		expect(q("[data-companion-agent]")).not.toBeNull();
		act(() => {
			window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
		});
		expect(q("[data-companion-agent]")).toBeNull();

		// Desktop stored choices remain intact
		expect(storedLayout().railOpen).toBe(true);
		expect(storedLayout().companionOpen).toBe(true);
	});

	it("opens StripFrame closed by default on phone, full-width overlay when opened, closes on Back, and does not change desktop choice", () => {
		localStorage.setItem("pika.documents.strip.slides", "shown");
		render(
			<StripFrame type="slides" label="Slides" place={{ at: 1, of: 3 }}>
				<div data-strip-items="">Slide 1</div>
			</StripFrame>,
		);

		expect(q("[data-strip-items]")).toBeNull();
		fireEvent.click(q<HTMLButtonElement>("[data-toggle-strip]")!);
		expect(q("[data-strip-items]")).not.toBeNull();
		const strip = q<HTMLElement>("[data-strip]")!;
		expect(strip.className).toContain("fixed");
		expect(strip.className).toContain("inset-0");

		// Browser Back closes the strip overlay
		act(() => {
			window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
		});
		expect(q("[data-strip-items]")).toBeNull();

		// Desktop choice untouched
		expect(localStorage.getItem("pika.documents.strip.slides")).toBe("shown");
	});

	it("opens Typst and Web pages in Preview on phone without overwriting desktop Split/Source choice", () => {
		// Desktop saved "source" for doc-a and "split" for doc-b
		width = 1440;
		rememberLayout("doc-a", { view: "source" });
		rememberLayout("doc-b", { view: "split" });

		// Now open on phone (390 px)
		width = 390;
		const typstDoc = new Y.Doc();
		typstModule.initialize(typstDoc, { title: "", source: "= Hello" });
		const engine = { compile: async () => null, outline: async () => [], dispose() {} } as unknown as TypesetEngine;
		const typst = new TypstController({ id: "doc-a", doc: typstDoc, localOrigin: {} } as unknown as DocumentSession, () => engine);
		expect(typst.state.get().view).toBe("preview");

		const webDoc = new Y.Doc();
		webModule.initialize(webDoc, { title: "", source: "<html><body>Hi</body></html>" });
		const web = new WebController({ id: "doc-b", doc: webDoc, localOrigin: {} } as unknown as DocumentSession);
		expect(web.state.get().view).toBe("preview");

		// Switching view on phone does not change desktop stored layout
		typst.patch({ view: "source" });
		web.patch({ view: "source" });
		width = 1440;
		expect(readLayout("doc-a").view).toBe("source");
		expect(readLayout("doc-b").view).toBe("split");
	});
});
