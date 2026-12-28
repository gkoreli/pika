/**
 * What Monaco itself loads only when a Markdown file is shown: the colours of its text, and the worker for word
 * suggestions, links and comparisons. Loaded before, neither needs a connection. Monaco keeps a failure to load the
 * colours until the page is reloaded, so they are not asked of Monaco here, only brought into the browser.
 */
import workerUrl from "monaco-editor/editor/editor.worker?worker&url";
import { late } from "../../lib/late";

/** The browser keeps the worker by its cache header, as every file of a build. */
const worker = late(async () => {
	const response = await fetch(workerUrl);
	if (!response.ok) throw new Error(`The worker of the code editor did not load (${response.status})`);
	await response.arrayBuffer();
});
// @ts-expect-error Monaco has no types for this file.
const markdown = late(() => import("monaco-editor/languages/definitions/markdown/markdown"));

export const prepareOffline = (): Promise<unknown> => Promise.all([markdown(), worker()]);
