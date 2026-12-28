/**
 * Development page, `/__documents/<type>`: the real shell and the real mode on the in-memory documents, with no server
 * and no node. The bar at the bottom plays the agent and the network. `window.pikaDocuments` is the same for scripts. A script
 * that sets `window.pikaMachines` before the page loads plays the nodes. To take nodes offline or bring them back, it sets
 * a new object there and sends the window the event `pika-machines`. `?conversation` docks a thread with tool calls;
 * `?darwin` leaves room for the window buttons of the macOS app.
 */
import type { AgentOp, AgentRef, DocumentTypeModule } from "@pika/documents";
import type { MemoryTables } from "@pika/docs-table/memory";
import type { AgentRowEdit } from "@pika/documents/table";
import { createMemoryDocuments, type MemoryDocuments } from "@pika/documents/memory";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { cx } from "../../components/ui";
import { Button } from "../../components/ui-shadcn/button";
import { ActivityRail } from "../../nodes/chrome/ActivityRail";
import { WORKSPACE_ROOT } from "../../nodes/chrome/tokens";
import { currentKeymap, focusOf, resolveKey } from "../../nodes/keys";
import { CompanionAgentPane } from "../../nodes/workspace/CompanionAgentPane";
import { ComposerDock } from "../../nodes/workspace/ComposerDock";
import { fillActiveChatComposer, focusActiveChatComposer, type SurfaceContextChip } from "../../nodes/workspace/surfaceContext";
import { WorkspaceShellStore } from "../../pages/workspace/store";
import { useSidebarColumn, useWorkspaceShellSelector, WorkspaceShellProvider } from "../../pages/workspace/WorkspaceContext";
import { DockedThread } from "../../dev/DockedThreadPreview";
import { DocumentsWorkspace } from "../DocumentsWorkspace";
import { errorText } from "../hooks";
import type { DocumentAgents, DocumentAgentTarget, DocumentKeys, DocumentMachines } from "../host";
import { DOCUMENT_TYPE_INFO, loadMode, MODE_LOADERS, type ModeLoaders } from "../registry";

declare global {
	interface Window {
		pikaDocuments?: MemoryDocuments;
		pikaMachines?: DocumentMachines;
	}
}

const machinesNow = (): DocumentMachines => window.pikaMachines ?? { list: [], connect: () => undefined };

/** `sample` is the shell's own plain-text mode; every other name is the registered mode of that type. */
const loadersFor = (type: string): ModeLoaders => (type === "sample" ? { text: () => import("./sampleMode") } : MODE_LOADERS);

const AGENTS: readonly AgentRef[] = [
	{ sessionId: "sess-atlas", name: "Atlas", nodeId: "mac", agentId: "atlas" },
	{ sessionId: "sess-review", name: "Reviewer with a rather long session name", nodeId: "linux", agentId: "review" },
];
const CLOUD: DocumentAgentTarget = {
	id: "conversation:c1",
	label: "Research on release processes",
	ref: { sessionId: "sess-cloud", name: "Research on release processes", conversationId: "c1" },
	disabledReason: "Used web search or MCP, so it cannot read documents",
};
const SAMPLE_TEXT =
	"The first release opens in a browser with every machine offline.\n\nAgents edit the same document as you do, and every change of theirs can be reverted.\n\n中文段落也要能正确地选中、评论和修改。\n";

/** Tables on the production engine, whose SQLite is loaded only here. `?rows=100000&columns=30` makes a large one. */
async function tablesInMemory(modules: readonly DocumentTypeModule[]): Promise<MemoryDocuments> {
	if (!import.meta.env.DEV) throw new Error("Tables in memory are for development only.");
	const { createMemoryTables } = await import("@pika/docs-table/memory");
	const size = new URLSearchParams(location.search);
	const text = modules.find((module) => module.type === "text")!;
	return createMemoryTables({
		text,
		modules: modules.filter((module) => module !== text),
		tables: [
			{ id: "doc-empty", title: "Empty table" },
			{ id: "doc-dev", title: "Release plan", rows: Number(size.get("rows") ?? 2000), columns: Number(size.get("columns") ?? 12), seed: 7 },
		],
	});
}

export function DocumentsDev({ type }: { type: string }) {
	const [backend, setBackend] = useState<MemoryDocuments>();
	const [error, setError] = useState<string>();
	const loaders = useMemo(() => loadersFor(type), [type]);
	useEffect(() => {
		const types = DOCUMENT_TYPE_INFO.filter((info) => loaders[info.type]);
		const first = types.find((info) => info.type === type) ?? types[0];
		if (!first) return setError(`No mode is registered for "${type}". Try /__documents/sample.`);
		Promise.all(types.map((info) => loadMode(loaders, info.type))).then(
			async (modes) => {
				const modules = modes.flatMap(({ module }) => (module.type === "table" ? [] : [module]));
				if (type === "table") return setBackend((window.pikaDocuments = await tablesInMemory(modules)));
				const memory = createMemoryDocuments({
					modules,
					seed: [
						{ id: "doc-empty", type: first.type, title: "Empty document" },
						{ id: "doc-dev", type: first.type, title: "Release notes", ...(type === "sample" ? { source: SAMPLE_TEXT } : {}) },
					],
				});
				window.pikaDocuments = memory;
				setBackend(memory);
			},
		).catch((reason: unknown) => setError(errorText(reason)));
	}, [loaders, type]);
	const [store] = useState(() => new WorkspaceShellStore({ routeView: "documents", hasNodeTarget: false }));
	if (error) return <p className="p-8 text-[13px] text-red">{error}</p>;
	if (!backend) return <p className="p-8 text-[13px] text-muted">Loading…</p>;
	return (
		<WorkspaceShellProvider store={store}>
			<div className="flex h-dvh flex-col">
				<div className="min-h-0 flex-1">
					<Page backend={backend} loaders={loaders} store={store} />
				</div>
			</div>
		</WorkspaceShellProvider>
	);
}

function Page({ backend, loaders, store }: { backend: MemoryDocuments; loaders: ModeLoaders; store: WorkspaceShellStore }) {
	const [documentId, setDocumentId] = useState<string>();
	const [tracked, setTracked] = useState<SurfaceContextChip | null>(null);
	const [pinned, setPinned] = useState<SurfaceContextChip[]>([]);
	const [activeAgent, setActiveAgent] = useState("mac:atlas");
	const [sent, setSent] = useState<string[]>([]);
	const [width, setWidth] = useState(340);
	const companionOpen = useWorkspaceShellSelector((state) => state.layout.companionOpen);
	const keysRef = useRef<DocumentKeys>({});
	const column = useSidebarColumn();
	const [machines, setMachines] = useState(machinesNow);
	useEffect(() => {
		const changed = () => setMachines(machinesNow());
		window.addEventListener("pika-machines", changed);
		return () => window.removeEventListener("pika-machines", changed);
	}, []);

	useEffect(() => {
		// The same rule as the workspace's dispatcher: after the canvas, and never during a composition.
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
			const action = resolveKey(currentKeymap(), event, focusOf(event.target));
			const done =
				action === "doc.comment"
					? keysRef.current.comment?.()
					: action === "chat.addSelection"
						? keysRef.current.askAgent?.()
						: action === "sidebar.left"
							? (store.setLayout({ railOpen: !store.getState().layout.railOpen }), true)
						: action === "companion.toggle"
							? (store.setLayout({ companionOpen: !store.getState().layout.companionOpen }), true)
							: false;
			if (done) event.preventDefault();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [store]);

	const options = new URLSearchParams(window.location.search);
	const conversation = options.has("conversation");
	const noAgent = options.has("noAgent");
	const offline = options.has("offlineAgent");
	const targets = AGENTS.map((ref, index) => ({ id: `${ref.nodeId}:${ref.agentId}`, label: ref.name, detail: ref.nodeId!, ref, ...(conversation && index === 0 ? { mark: "working" as const } : {}) }));
	const agents: DocumentAgents = {
		targets: noAgent || offline ? [CLOUD] : [...targets, CLOUD],
		openAgents: () => setDocumentId(undefined),
		missingAccess: () => undefined,
		activeId: noAgent ? undefined : activeAgent,
		select: setActiveAgent,
		track: setTracked,
		ask: (chip, prompt) => {
			if (chip) setPinned((chips) => [...chips.filter((item) => item.id !== chip.id), chip]);
			store.setLayout({ companionOpen: true });
			if (prompt) fillActiveChatComposer(prompt);
			else focusActiveChatComposer();
		},
	};
	const chips = tracked && !pinned.some((chip) => chip.id === tracked.id) ? [tracked, ...pinned] : pinned;

	return (
		<div className="flex h-full flex-col">
			<div className="min-h-0 flex-1">
				<DocumentsWorkspace
					client={backend.client}
					loaders={loaders}
					darwinDesktop={new URLSearchParams(window.location.search).has("darwin")}
					activityRail={<ActivityRail domain="documents" onSelectDomain={() => setDocumentId(undefined)} showDocuments socket="open" online={0} nodes={0} />}
					column={column}
					{...(documentId ? { documentId } : {})}
					onOpenDocument={setDocumentId}
					keysRef={keysRef}
					agents={agents}
					machines={machines}
					{...(!noAgent && { dock: () => (
						<CompanionAgentPane
							open={companionOpen}
							width={width}
							onWidthChange={setWidth}
							sessions={targets}
							activeSessionId={activeAgent}
							onSelectSession={setActiveAgent}
							atWindowTop
						>
							{conversation && documentId && activeAgent === "mac:atlas" ? (
								<DockedThread
									documentId={documentId}
									chips={chips}
									onDismissChip={(id) => {
										if (tracked?.id === id) setTracked(null);
										setPinned((items) => items.filter((item) => item.id !== id));
									}}
								/>
							) : (
							<>
							<div className="min-h-0 flex-1 overflow-y-auto p-3 text-[12px] whitespace-pre-wrap text-muted" data-dev-sent="">
								{sent.join("\n\n")}
							</div>
							<div className="p-2">
								<ComposerDock
									compact
									disabled={offline}
									offlineDraft={offline}
									surfaceChips={chips}
									onDismissSurfaceChip={(id) => {
										if (tracked?.id === id) setTracked(null);
										setPinned((items) => items.filter((item) => item.id !== id));
									}}
									onConsumeSurfaceChips={(used) => setPinned((items) => items.filter((item) => !used.some((chip) => chip.id === item.id)))}
									onSubmit={({ message }) => setSent((items) => [...items, message])}
								/>
							</div>
							</>
							)}
						</CompanionAgentPane>
					) })}
				/>
			</div>
			<AgentBar backend={backend} {...(documentId ? { documentId } : {})} agent={targets.find((item) => item.id === activeAgent)!.ref} />
		</div>
	);
}

const SAMPLE_OPS = '[{"op":"replace","expected":"every change of theirs can be reverted","text":"you can keep or revert each change of theirs"}]';

/** A table takes rows to change, such as `[{"insert":{"Name":"New"}}]`. */
function agentEdits(backend: MemoryDocuments, agent: AgentRef, documentId: string, ops: string): unknown {
	if ("tableAgent" in backend) return (backend as MemoryTables).tableAgent(agent).editRows(documentId, JSON.parse(ops) as AgentRowEdit[]);
	return backend.agent(agent).edit(documentId, JSON.parse(ops) as AgentOp[]).output;
}

function AgentBar({ backend, documentId, agent }: { backend: MemoryDocuments; documentId?: string; agent: AgentRef }) {
	const [ops, setOps] = useState(SAMPLE_OPS);
	const [online, setOnline] = useState(true);
	const [result, setResult] = useState("");
	const run = (action: () => unknown) => {
		try {
			const value = action();
			setResult(typeof value === "string" ? value : (JSON.stringify(value) ?? "ok"));
		} catch (error) {
			setResult(errorText(error));
		}
	};
	const theme = useSyncExternalStore(
		(listener) => {
			const observer = new MutationObserver(listener);
			observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
			return () => observer.disconnect();
		},
		() => document.documentElement.dataset.theme ?? "light",
	);
	return (
		<div className="flex h-9 shrink-0 items-center gap-1.5 border-t border-line bg-sidebar pr-20 pl-2" {...WORKSPACE_ROOT} data-documents-dev-bar="">
			<input
				aria-label="Agent operations"
				value={ops}
				onChange={(event) => setOps(event.target.value)}
				className="h-6 min-w-0 flex-1 rounded-[4px] border border-line bg-page px-1.5 font-mono text-[11px] text-ink outline-none"
			/>
			<Button size="sm" variant="outline" disabled={!documentId} onClick={() => run(() => agentEdits(backend, agent, documentId!, ops))} data-dev-agent-edit="">
				Agent edits
			</Button>
			<Button
				size="sm"
				variant="outline"
				disabled={!documentId}
				onClick={() =>
					run(() => {
						const { threads } = backend.authority(documentId!).agentComments({ agent });
						const last = threads.at(-1);
						if (!last) return "No comments";
						backend.agent(agent).reply(documentId!, last.id, "Done. I rewrote the sentence.");
						return "Replied";
					})
				}
				data-dev-agent-reply=""
			>
				Agent reads and replies
			</Button>
			<Button
				size="sm"
				variant="outline"
				onClick={() => {
					backend.setOnline(!online);
					setOnline(!online);
				}}
				data-dev-online={online}
			>
				{online ? "Go offline" : "Go online"}
			</Button>
			<Button
				size="sm"
				variant="outline"
				onClick={() => {
					document.documentElement.dataset.theme = theme === "dark" ? "light" : "dark";
				}}
				data-dev-theme=""
			>
				{theme === "dark" ? "Light" : "Dark"}
			</Button>
			<output className={cx("max-w-[280px] truncate font-mono text-[11px] text-muted")}>{result}</output>
		</div>
	);
}
