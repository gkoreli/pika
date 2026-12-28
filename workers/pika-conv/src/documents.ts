/** Document tools for Cloud Conversations. They call `workers/pika-docs` directly, so they work with every node offline. */
import type { JsonObject } from "@earendil-works/pi-durable";
import { defineTool, LiveDoc, type ToolPark, type ToolRegistration } from "@earendil-works/pi-durable";
import {
	DOCUMENT_GUIDELINES,
	DOCUMENT_OUTCOME_UNKNOWN,
	DOCUMENT_TOOLS,
	DocumentObservations,
	type DocumentTool,
	describeDocumentError,
	documentToolResult,
} from "../../../packages/agent-modules/shared/document-tools.ts";
import { computeHmacToken, utf8ByteLength } from "./auth.ts";
import { clampTextForToolResultJson } from "./mcp.ts";
import type { CloudToolHost } from "./tools.ts";
import { type Env, MAX_ACTIVE_CONTEXT_BYTES, MAX_TOOL_OUTPUT_BYTES, MAX_USER_WIRE_BYTES } from "./types.ts";

export const DOCUMENT_TOOL_NAMES: readonly string[] = DOCUMENT_TOOLS.map((tool) => tool.name);

/**
 * A picture may fill the active context up to here: 2.25 of 4 MiB. Behind it the largest next message (1.5 MiB) and
 * the largest tool result (256 KiB) still fit, so a picture neither stops its run nor has the next message refused.
 */
export const PICTURE_CONTEXT_BYTES = MAX_ACTIVE_CONTEXT_BYTES - MAX_USER_WIRE_BYTES - MAX_TOOL_OUTPUT_BYTES;

export function documentsAvailable(env: Env): boolean {
	return Boolean(env.PIKA_DOCS && env.PIKA_DOCS_SECRET?.trim());
}

/** The same signature as `workers/pika-docs/src/auth.ts`. */
export async function signDocumentsRequest(
	secret: string,
	request: { uid: string; scope: string; method: string; target: string; timestampMs: number },
): Promise<string> {
	const sized = (text: string) => `${utf8ByteLength(text)}:${text}`;
	const { uid, scope, method, target, timestampMs } = request;
	const input = ["pika-docs/v1", String(timestampMs), sized(uid), sized(scope), method.toUpperCase(), sized(target)].join("\n");
	return `v1.${timestampMs}.${await computeHmacToken(secret, input)}`;
}

const TAINTED = "Documents are private, and this conversation already used outside tools. Ask the owner to start a new conversation for documents.";
const failed = (text: string) => ({ isError: true, output: [{ type: "text" as const, text }] });
const textPart = (text: string, maxBytes = MAX_TOOL_OUTPUT_BYTES) => ({ type: "text" as const, text: clampTextForToolResultJson(text, maxBytes) });
const jsonBytes = (value: unknown) => utf8ByteLength(JSON.stringify(value));

/** The output without the pictures that would fill the context, which holds `contextBytes` already, beyond `PICTURE_CONTEXT_BYTES`. */
function fitPictures({ text, images, labels }: ReturnType<typeof documentToolResult>, contextBytes: number) {
	const whole = textPart(text);
	let used = contextBytes + jsonBytes([whole]);
	const kept: typeof images = [];
	const leftOut: string[] = [];
	for (const [i, image] of images.entries()) {
		const size = jsonBytes(image) + 1; // The comma before it.
		if (used + size > PICTURE_CONTEXT_BYTES) {
			leftOut.push(labels[i]!);
			continue;
		}
		used += size;
		kept.push(image);
	}
	if (leftOut.length === 0) return [whole, ...kept];
	const sentence = `\nNot shown because this conversation has too little room left: ${leftOut.join(", ")}; use document_picture with a smaller width, and if that does not fit either, go on without the picture.`;
	// The text is cut at its end, where the sentence must stay.
	const { text: start } = textPart(text, MAX_TOOL_OUTPUT_BYTES - jsonBytes(sentence));
	return [{ type: "text" as const, text: start + sentence }, ...kept];
}

type Park = (host: CloudToolHost, api: { checkpoint?: unknown } | undefined) => Promise<ToolPark<{ budgetYields: number }>>;

export function createDocumentTools(host: CloudToolHost, park: Park): ToolRegistration<any, any, any>[] {
	const observations = new DocumentObservations();
	return documentsAvailable(host.env) ? DOCUMENT_TOOLS.map((tool) => createTool(host, tool, park, observations)) : [];
}

function createTool(
	host: CloudToolHost,
	tool: DocumentTool,
	park: Park,
	observations: DocumentObservations,
): ToolRegistration<any, any, any> {
	return defineTool({
		name: tool.name,
		// Cloud Conversations have no separate place for guidelines; the first tool a model needs carries them.
		description: tool.name === "document_read" ? `${tool.description}\n\n${DOCUMENT_GUIDELINES.join("\n")}` : tool.description,
		parameters: tool.parameters as JsonObject,
		// Writing calls carry the task id, by which the documents Worker recognises a repetition.
		replay: "safe",
		executionMode: "sequential",
		outputLimits: { maxBytes: MAX_TOOL_OUTPUT_BYTES, retain: "head" },
		async execute(args: JsonObject, api, context) {
			const { PIKA_DOCS: service, PIKA_DOCS_SECRET: secret } = host.env;
			if (!service || !secret) return failed("This Pika server has no documents.");
			if (host.getDataAccessMode() === "external_tools") return failed(TAINTED);
			if (!host.getServiceBindingBudget().tryConsume("general")) return park(host, api);
			// Before the request: from here on, outside tools stay off in this conversation.
			await host.setDataAccessMode("private_memory");
			// The latch does nothing when a configuration change switched to outside tools in the meantime.
			if (host.getDataAccessMode() !== "private_memory") return failed(TAINTED);

			// The first entry of a run stays the same until the run ends, also across restarts and a continue after a failure.
			const run = (await api.snapshot(LiveDoc, api.conversationId, context))?.run;
			const request = observations.request(
				tool,
				args,
				{ requestId: String(api.taskId), turnId: `run-${run?.first ?? `task-${api.taskId}`}` },
				host.conversationId,
			);
			const url = new URL(`https://pika-docs.internal/u/${encodeURIComponent(host.uid)}${request.path}`);
			for (const [name, value] of Object.entries(request.query ?? {})) url.searchParams.set(name, String(value));
			const scope = `conversation:${host.conversationId}`;
			const signature = await signDocumentsRequest(secret.trim(), {
				uid: host.uid,
				scope,
				method: request.method,
				target: url.pathname + url.search,
				timestampMs: host.now(),
			});
			let response: Response;
			try {
				response = await service.fetch(url.toString(), {
					method: request.method,
					headers: { "content-type": "application/json", "X-Pika-Docs-Scope": scope, "X-Pika-Docs-Auth": signature },
					...(request.body && { body: JSON.stringify({ ...request.body, agent: { name: "Cloud Conversation" } }) }),
					signal: context.abortSignal,
				});
			} catch (error) {
				if (context.abortSignal?.aborted) throw error;
				return failed(`The document service cannot be reached: ${error instanceof Error ? error.message : String(error)}. ${DOCUMENT_OUTCOME_UNKNOWN}`);
			}
			const answer: unknown = await response.json().catch(() => undefined);
			if (!response.ok || answer === undefined)
				return failed(describeDocumentError(response.status, answer as Record<string, unknown> | undefined, tool));
			observations.observe(answer, args, host.conversationId);
			const result = documentToolResult(tool, answer, args);
			return { output: result.images.length === 0 ? [textPart(result.text)] : fitPictures(result, await host.getProjectedContextBytes()) };
		},
	});
}
