/** What the owner of a document type implements once, for the browser, the document Worker, and tests. */
import type * as Y from "yjs";
import {
	type AnchorResolution,
	type DocAnchor,
	DocumentError,
	type DocumentType,
	type EditPair,
	type JsonObject,
	type JsonValue,
	type ProposalPart,
	type ProposalPlace,
} from "./types.ts";

/** An operation of an agent. `op` names it; the other fields are defined by the type and described in `help`. */
export interface AgentOp {
	op: string;
	/** Address from `read`. */
	address?: string;
	/** The content the agent believes is there. `base` may stand in for it where a type gives out revisions. */
	expected?: string;
	base?: string;
	[field: string]: JsonValue | undefined;
}

export interface ReadRequest {
	proposal?: string;
	/** Absent reads the whole document. */
	address?: string;
	/** Continues a read that was cut: the `next` of the earlier answer. */
	cursor?: string;
	maxBytes: number;
	/** Further arguments the type defines. */
	options?: JsonObject;
}
export interface ReadResult {
	/** Compact text for a model, with the addresses it needs to edit. */
	content: string;
	next?: string;
}

export interface ApplyResult {
	/** One line for the owner: "Replaced the title of slide 3". */
	summary: string;
	/** Places that changed, for highlighting. At least one, unless everything touched was deleted. */
	anchors: DocAnchor[];
	/** Old and new text, in the order of the operations. The authority cuts long ones. Optional: without it the owner sees `summary`. */
	edits?: EditPair[];
	/** What the agent should know next, such as the addresses of what it inserted. */
	output: string;
}

export interface ExportResult {
	bytes: Uint8Array;
	mimeType: string;
	extension: string;
}

export type RootKind = "text" | "map" | "array";

export interface ModuleAssets {
	get(id: string): Promise<{ bytes: Uint8Array; mimeType: string }>;
}

/**
 * The headless half of a document type: pure TypeScript, no DOM, no Node, no network.
 *
 * All content lives in root types of the `Y.Doc` named in `roots`. Root names that start with "pika." are reserved.
 * Yjs items must stay resolvable: never rebuild content that did not change, or its anchors die.
 */
export interface DocumentTypeModule {
	readonly reviewPlaces?: PlacedReview;
	readonly type: DocumentType;
	readonly schemaVersion: number;
	/** Every root type with content, and its kind. Restoring a version copies exactly these. */
	readonly roots: Readonly<Record<string, RootKind>>;
	/** Fills an empty document. `source` is imported content in the primary format of `read`/`import`. */
	initialize(doc: Y.Doc, options: { title: string; source?: string }): void;
	/** Broken invariants, for a warning. Must not throw on content a merge can produce. */
	validate(doc: Y.Doc): string[];
	read(doc: Y.Doc, request: ReadRequest): ReadResult;
	/**
	 * Applies all operations in order. The authority runs it on a copy of the present state in one transaction and
	 * publishes the result only if it returns, so throwing a `DocumentError` in the middle leaves no trace.
	 *
	 * Replacing or deleting needs `expected` or `base`: throw `expected_required` without it, and
	 * `DocumentError.conflict` with the current content when it does not match.
	 * Change as little as possible; use `replaceText` for a `Y.Text`.
	 * A type that moves content rewrites the anchors in `anchorsOf(doc)` in the same call.
	 */
	apply(doc: Y.Doc, ops: AgentOp[]): ApplyResult;
	/** The net suggestion as the owner reads it. Its anchor points into the current document. */
	proposalPlace?(live: Y.Doc, proposed: Y.Doc): ProposalPlace | undefined;
	/**
	 * Writes the content of `old` into `live` as edits. Optional: without it, equal parts stay, a plain `Y.Text` changes word
	 * by word, and a formatted one is replaced. Implement it when that would lose anchors.
	 */
	restore?(live: Y.Doc, old: Y.Doc): void;
	/** Changes when compiling could give something else. Only types that are compiled outside have it. */
	outputRevision?(doc: Y.Doc): string;
	/** Pure. The same answer for the owner and for an agent. */
	resolveAnchor(doc: Y.Doc, anchor: DocAnchor): AnchorResolution;
	/** Formats `export` can write without a browser. Others belong to the mode. */
	readonly exportFormats: readonly string[];
	export(doc: Y.Doc, format: string, assets: ModuleAssets): Promise<ExportResult>;
	/** Shown to a model: the content format, the addresses, and every operation with one example each. At most 6 KiB. */
	readonly help: string;
}

export interface ModuleRegistry {
	get(type: DocumentType): DocumentTypeModule;
	has(type: DocumentType): boolean;
	types(): DocumentType[];
}

export function createModuleRegistry(modules: readonly DocumentTypeModule[]): ModuleRegistry {
	const byType = new Map<string, DocumentTypeModule>();
	for (const module of modules) {
		if (byType.has(module.type)) throw new Error(`document type registered twice: ${module.type}`);
		for (const root of Object.keys(module.roots)) {
			if (root.startsWith("pika.")) throw new Error(`document type ${module.type} uses the reserved root ${root}`);
		}
		byType.set(module.type, module);
	}
	return {
		get(type) {
			const module = byType.get(type);
			if (!module) throw new DocumentError("unsupported_type", `Document type "${type}" is not supported here`);
			return module;
		},
		has: (type) => byType.has(type),
		types: () => [...byType.keys()],
	};
}

// A change may have many individually decidable places. The module's
// private payload travels in the proposal blob, never in an anchor.
export interface PlaceDelta extends ProposalPart {
	key: string;
	payload: unknown;
}
export interface PlacedReview {
	/** Readable excerpts derived on demand, also for earlier stored patches. */
	describe?(live: Y.Doc, place: PlaceDelta, stale: boolean): Partial<ProposalPlace>;
	compare(before: Y.Doc, after: Y.Doc): PlaceDelta[];
	inspect(live: Y.Doc, places: readonly PlaceDelta[]): Map<string, string>;
	/** Only the owner's visual comparison keeps removed elements as ghosts. */
	write(live: Y.Doc, places: readonly PlaceDelta[], showRemoved?: boolean): void;
}
