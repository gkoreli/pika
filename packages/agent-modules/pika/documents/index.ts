import { readFile, stat } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type AgentHostContext, createAgentHostContext, type DaemonAgentHttpResponse } from "../../host-context.ts";
import {
	DOCUMENT_GUIDELINES,
	DOCUMENT_OUTCOME_UNKNOWN,
	DOCUMENT_TOOLS,
	DOCUMENT_UPLOAD_TOOL,
	DocumentObservations,
	type DocumentTool,
	type DocumentToolRequest,
	describeDocumentError,
	documentToolResult,
} from "../../shared/document-tools.ts";
import { checkDaemonAccess, requireDaemonAccess } from "../config.ts";
import { cwdOf, withoutCredentials } from "../util.ts";

export const timing = { probeTimeoutMs: 3_000, callTimeoutMs: 30_000, uploadTimeoutMs: 60_000 };
const STATE_KEY = "pika.documents";

interface ProbeState {
	available?: Promise<boolean>;
	/** The server has documents, but the owner has not allowed this node to use them. */
	denied?: boolean;
}

/** Gives the agent the document tools, but only when its server has documents and the owner allows this node to use them. */
export default function documentsExtension(pi: ExtensionAPI, host: AgentHostContext = createAgentHostContext()): void {
	let turn = 0;
	let registered = false;
	const observations = new DocumentObservations();
	const agentOf = (ctx: ExtensionContext) => {
		const sessionId = ctx.sessionManager.getSessionId();
		return { sessionId, name: pi.getSessionName()?.trim() || `Agent ${sessionId.slice(0, 8)}` };
	};

	async function call(ctx: ExtensionContext, request: DocumentToolRequest, signal: AbortSignal | undefined, timeoutMs = timing.callTimeoutMs, tool?: DocumentTool): Promise<unknown> {
		const cwd = cwdOf(ctx);
		const { daemon } = requireDaemonAccess(host, cwd, "documents");
		const response = await daemon.agentHttp({
			method: request.method,
			path: request.path,
			cwd,
			timeoutMs,
			...(signal && { signal }),
			...(request.query && { query: request.query }),
			...(request.body && { body: { ...request.body, agent: agentOf(ctx) } }),
		});
		if (response.ok) return response.data;
		throw new Error(failure(response, tool));
	}

	function register(tool: DocumentTool): void {
		pi.registerTool(
			defineTool({
				name: tool.name,
				label: tool.label,
				description: tool.description,
				...(tool.name === "document_read" && { promptGuidelines: [...DOCUMENT_GUIDELINES] }),
				promptSnippet: tool.description.split(/(?<=\.) /)[0]!,
				parameters: Type.Unsafe<Record<string, unknown>>(tool.parameters),
				async execute(callId, args, signal, _onUpdate, ctx) {
					const session = agentOf(ctx).sessionId;
					const answer = await call(
						ctx,
						observations.request(tool, args, { requestId: callId, turnId: `turn-${turn}` }, session),
						signal,
						timing.callTimeoutMs,
						tool,
					);
					observations.observe(answer, args, session);
					const { text, images } = documentToolResult(tool, answer, args);
					return { content: [{ type: "text", text }, ...images], details: {} };
				},
			}),
		);
	}

	function registerUpload(): void {
		const { name, label, description, parameters, maxBytes, mimeTypes } = DOCUMENT_UPLOAD_TOOL;
		pi.registerTool(
			defineTool({
				name,
				label,
				description,
				promptSnippet: "Copy a local image or other file into a Pika document",
				parameters: Type.Unsafe<{ documentId: string; path: string }>(parameters),
				async execute(_callId, { documentId, path }, signal, _onUpdate, ctx) {
					const file = resolve(cwdOf(ctx), path);
					const mimeType = mimeTypes[extname(file).slice(1).toLowerCase()];
					if (!mimeType) throw new Error(`Files like ${path} cannot be part of a document. Supported: ${Object.keys(mimeTypes).join(", ")}.`);
					const { size } = await stat(file);
					if (size > maxBytes) throw new Error(`${path} has ${size} bytes; at most ${maxBytes} are possible. Make it smaller first.`);
					const base64 = (await readFile(file)).toString("base64");
					const request: DocumentToolRequest = { method: "POST", path: `/documents/${encodeURIComponent(documentId)}/assets`, body: { mimeType, base64 } };
					const asset = (await call(ctx, request, signal, timing.uploadTimeoutMs)) as { id: string; mimeType: string; size: number };
					return { content: [{ type: "text", text: `Added. Asset id: ${asset.id} (${asset.mimeType}, ${asset.size} bytes)` }], details: asset };
				},
			}),
		);
	}

	/** Asked once per worker process. No documents on the server, no permission for this node, or no answer: no tools. */
	async function mayUseDocuments(ctx: ExtensionContext): Promise<boolean> {
		const cwd = cwdOf(ctx);
		const access = checkDaemonAccess(host, cwd);
		if (!access.ok) return false;
		const state = host.getOrCreateState<ProbeState>(STATE_KEY, () => ({}));
		state.available ??= access.daemon
			.agentHttp({ method: "GET", path: "/documents", query: { limit: 1 }, cwd, timeoutMs: timing.probeTimeoutMs })
			.then((response) => {
				state.denied = response.status === 403;
				// Only "yes" and "this server has none" are remembered. After any other failure the next session asks again.
				if (!response.ok && response.status !== 404) delete state.available;
				return response.ok;
			});
		return state.available;
	}

	async function registerIfAllowed(ctx: ExtensionContext): Promise<void> {
		if (registered || !(await mayUseDocuments(ctx)) || registered) return;
		registered = true;
		for (const tool of DOCUMENT_TOOLS) register(tool);
		registerUpload();
	}
	pi.on("session_start", (_event, ctx) => registerIfAllowed(ctx));
	// The owner may allow it while the session is open, typically right before sending comments to it.
	pi.on("before_agent_start", async (_event, ctx) => {
		if (host.getState<ProbeState>(STATE_KEY)?.denied) await registerIfAllowed(ctx);
	});
	pi.on("agent_start", () => {
		// Also unique after the worker restarts in the same session.
		turn = Math.max(turn + 1, Date.now());
	});
}

function failure(response: DaemonAgentHttpResponse, tool?: DocumentTool): string {
	if (response.status === 0) return `${withoutCredentials(response.error ?? "the Pika server cannot be reached").replace(/\.$/, "")}. ${DOCUMENT_OUTCOME_UNKNOWN}`;
	if (response.status === 401) return "the Pika server rejected this device's token. Ask the user to reconnect this node.";
	if (response.status === 403 && response.code === "document_access_denied") {
		return 'this device may not use the documents of the Pika server (HTTP 403 document_access_denied). Ask the user to turn on "Agents can use documents" for this node in the settings, or to run `pika node document-access <node> on` on the server.';
	}
	return describeDocumentError(response.status, { error: response.code, ...response.body }, tool);
}
