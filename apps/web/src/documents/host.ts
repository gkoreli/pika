/** What the workspace hands to Documents. Types only, so that the workspace does not load the document engine. */
import type { AgentRef } from "@pika/documents";
import type { NodeEvent, Requests, Results } from "@pika/protocol";
import type { CompanionSessionOption } from "../nodes/workspace/CompanionAgentPane";
import type { SurfaceContextChip } from "../nodes/workspace/surfaceContext";

/** The open document's answers to the app's shortcuts; false when there is nothing to do. */
export interface DocumentKeys {
	comment?: () => boolean;
	askAgent?: () => boolean;
	/** Brings back a docked agent that gave way to a side panel. */
	showAgent?: () => boolean;
}

/** The agents of a node may not use documents. Undefined instead when they may, or when the server does not say. */
export interface MissingDocumentAccess {
	nodeName: string;
	/** Turns the node's setting on. Rejects when that failed. */
	allow: () => Promise<void>;
}

/** A connected node lacks the `documents` capability (for example pika-node 0.9.1) and must be updated before its agents can use documents. */
export interface NodeUpdateRequired {
	nodeId: string;
	nodeName: string;
	/** Opens this machine in Settings, where the owner can update it. */
	openSettings: () => void;
}

export interface DocumentAgentTarget extends CompanionSessionOption {
	ref: AgentRef;
	/** Why comments cannot be sent to it. Such a target is listed, but must not be chosen. */
	disabledReason?: string;
	/** When `disabledReason` is because the node needs a pika-node update, leads to that machine in Settings. */
	updateRequired?: NodeUpdateRequired;
	/** Its node lacks the permission. It can be chosen, but nothing is sent to it before the owner allows it. */
	missingAccess?: MissingDocumentAccess;
}

/** A connected machine that may use documents, able to start a new agent session for comments in one step. */
export interface DocumentNewAgentOption {
	nodeId: string;
	name: string;
	/** Starts a new coding agent session on this machine, docks it, and returns its `AgentRef` so comments can be sent at once. */
	start: () => Promise<AgentRef>;
}

/** The agent sessions of every connected node, the Cloud Conversations, and the docked composer. */
export interface DocumentAgents {
	targets: readonly DocumentAgentTarget[];
	/** Connected machines that may use documents, offered to start a new agent session when sending comments. */
	newAgentMachines?: readonly DocumentNewAgentOption[];
	/** Set while the Cloud Conversations could not be loaded, so that `targets` may lack some. */
	conversationsFailed?: { error: string; retry: () => Promise<void> };
	/** For an agent that is not among `targets`, such as one whose node is offline now. */
	missingAccess: (agent: AgentRef) => MissingDocumentAccess | undefined;
	/** For an agent whose connected node lacks the `documents` capability. */
	updateRequired?: (agent: AgentRef) => NodeUpdateRequired | undefined;
	/** Opens the Agents workspace when there is no composer to ask. */
	openAgents?: () => void;
	/** The docked session, including one whose machine has gone offline. */
	activeId: string | undefined;
	/** Docks the session. A Cloud Conversation cannot be docked, so for one this does nothing. */
	select: (id: string) => void;
	/** The chip that follows the owner's selection. */
	track: (chip: SurfaceContextChip | null) => void;
	/** Opens the docked agent with `chip` pinned and `prompt` in its composer. Sends nothing. */
	ask: (chip: SurfaceContextChip | null, prompt?: string) => void;
}

export type LatexRequest = "latex.status" | "latex.put" | "latex.compile" | "latex.compileFolder" | "latex.read";

/** A connected node, for what a document asks of it. It ends with its connection: requests then reject. */
export interface DocumentMachine {
	id: string;
	name: string;
	request<K extends LatexRequest>(type: K, params: Requests[K]): Promise<Results[K]>;
	/** Progress of every document on this machine; the event names the document. Returns the unsubscribe function. */
	onProgress(listener: (event: Extract<NodeEvent, { type: "latex.progress" }>) => void): () => void;
}

/** The owner's nodes that are connected now. A new object after every change, also when a node connected again. */
export interface DocumentMachines {
	list: readonly { id: string; name: string; canCompileLatex: boolean; canCompileLatexFolder?: boolean }[];
	/** The node of the docked agent. */
	preferredId?: string;
	/** Undefined when the node is not connected. The same object while the connection is the same. */
	connect(id: string): DocumentMachine | undefined;
}
