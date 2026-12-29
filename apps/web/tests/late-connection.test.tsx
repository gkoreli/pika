/** Workspace tells the loader of late parts when its connection to the server opens: the browser may never have been offline. */
import { act, cleanup } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { connectionIsBack, onConnectionBack } from "../src/lib/late";
import type { NodesClient, NodesSnapshot } from "../src/nodes/client";
import { NodesClientFactory, useWorkspaceRuntime, WorkspaceRuntimeProvider } from "../src/nodes/runtime";
import { renderWithApi } from "./support/render";

afterEach(cleanup);

it("says so once each time the connection opens", async () => {
	let status: NodesSnapshot["status"] = "open";
	const listeners = new Set<() => void>();
	const client = {
		getSnapshot: () => ({ status, nodes: [] }),
		subscribe: (listener: () => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		start: async () => {},
		dispose: () => {},
		files: () => undefined,
	} as unknown as NodesClient;
	const become = (next: NodesSnapshot["status"]) =>
		act(() => {
			status = next;
			for (const listener of [...listeners]) listener();
		});
	function Start() {
		const { ensureClient } = useWorkspaceRuntime();
		useEffect(ensureClient, [ensureClient]);
		return null;
	}
	renderWithApi(
		<NodesClientFactory.Provider value={() => client}>
			<WorkspaceRuntimeProvider>
				<Start />
			</WorkspaceRuntimeProvider>
		</NodesClientFactory.Provider>,
		vi.fn(async () => new Response("{}")),
	);
	const back = vi.fn();
	const stop = onConnectionBack(back);
	become("open");
	expect(back).not.toHaveBeenCalled();
	become("closed");
	expect(back).not.toHaveBeenCalled();
	become("open");
	become("open");
	expect(back).toHaveBeenCalledTimes(1);
	stop();
});

it("waits and stops waiting without a window, as after the page is gone", () => {
	const back = vi.fn();
	const stopWithWindow = onConnectionBack(back);
	vi.stubGlobal("window", undefined);
	try {
		expect(() => stopWithWindow()).not.toThrow();
		const stopWithoutWindow = onConnectionBack(back);
		connectionIsBack();
		expect(back).toHaveBeenCalledTimes(1);
		expect(() => stopWithoutWindow()).not.toThrow();
	} finally {
		vi.unstubAllGlobals();
	}
});
