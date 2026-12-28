/** Text documents: Markdown and rich text in one mode. */
import { createTextAnchor, normalizeSource, sourceOf, textModule, writeSource } from "@pika/docs-text";
import type { DocumentSession } from "@pika/documents";
import { Suspense } from "react";
import { late } from "../../../lib/late";
import { latePart } from "../../../lib/onDemand";
import { changedRange } from "../../changedText";
import type { DocumentMode, ModeProps } from "../../mode";
import { Outline } from "./Outline";
import { Preview } from "./Preview";
import { RichView } from "./RichView";
import { SelectionTools } from "./SelectionTools";
import { useView } from "./state";
import { MenuItems, Toolbar } from "./Toolbar";
import "./text.css";

const SourceView = latePart(() => import("./SourceView").then((module) => module.default), { name: "The source editor" });
const docx = late(() => import("./exportDocx"));

function Canvas(props: ModeProps) {
	const kind = useView(props.session, (state) => state.kind);
	return (
		<div className="flex min-h-0 min-w-0 flex-1" data-text-canvas={kind}>
			{kind === "rich" ? (
				<RichView {...props} />
			) : (
				<Suspense fallback={<p className="flex-1 p-8 text-[13px] text-muted">Opening the source…</p>}>
					<SourceView {...props} />
				</Suspense>
			)}
			{kind === "split" && <Preview {...props} />}
		</div>
	);
}

const fileName = (session: DocumentSession): string => (session.summary.get()?.title || "Untitled").replace(/[\\/:*?"<>|]/g, "-");

const textMode: DocumentMode = {
	module: textModule,
	changedPlaces(transaction) {
		const range = changedRange(transaction, sourceOf(transaction.doc));
		return range ? [createTextAnchor(transaction.doc, range.from, range.to)] : [];
	},
	Sidebar: Outline,
	Canvas,
	Toolbar,
	smallToolbar: true,
	SelectionTools,
	MenuItems,
	imports: [
		{
			id: "markdown",
			label: "Markdown (.md)",
			accept: ".md,.markdown,.mdown,.txt",
			run: async ([file], doc, session) => {
				if (!file) throw new Error("No file was chosen.");
				const source = normalizeSource(new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer()));
				doc.transact(() => writeSource(doc, 0, sourceOf(doc).length, source), session.localOrigin);
			},
		},
	],
	exports: [
		{
			id: "docx",
			label: "Word (.docx)",
			run: async ({ session, shell }) => {
				const { exportDocx } = await docx();
				return { filename: `${fileName(session)}.docx`, blob: await exportDocx(session, shell) };
			},
		},
		{
			id: "markdown",
			label: "Markdown (.md)",
			run: async ({ session }) => ({
				filename: `${fileName(session)}.md`,
				blob: new Blob([sourceOf(session.doc).toString()], { type: "text/markdown;charset=utf-8" }),
			}),
		},
	],
};
export default textMode;
