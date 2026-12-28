import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { ReviewCall } from "./local-review.ts";

// Match Pi's resolveToCwd, including pasted Finder paths and @ references.
function toolPath(input: string, cwd: string): string {
	const path = input.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ").replace(/^@/, "");
	if (path.startsWith("file://")) return fileURLToPath(path);
	if (path === "~" || path.startsWith("~/")) return join(homedir(), path.slice(1));
	return resolve(cwd, path);
}

/** A child shares its parent's conversation and turn, but resolves paths from its own working directory. */
export function reviewGuard(call: (request: ReviewCall) => Promise<string | undefined>) {
	let turnId = randomUUID();
	const guard: ExtensionFactory = (pi) => {
		const writes = new Map<string, string>();
		const finish = async (toolCallId: string) => {
			const writeId = writes.get(toolCallId);
			if (!writeId) return;
			writes.delete(toolCallId);
			await call({ kind: "written", writeId });
		};
		pi.on("tool_result", (event) => finish(event.toolCallId));
		// A later extension may have blocked this call before it produced a result.
		pi.on("agent_end", async () => {
			await Promise.all([...writes.keys()].map(finish));
		});
		pi.on("tool_call", async (event, ctx) => {
			if (event.toolName !== "edit" && event.toolName !== "write") return;
			const args = event.input as Record<string, unknown>;
			const raw = args.path ?? args.file_path;
			if (typeof raw !== "string") return { block: true, reason: "The file path is missing." };
			try {
				const writeId = randomUUID();
				// A host timeout only refuses the tool locally. Its grant can still be in flight.
				writes.set(event.toolCallId, writeId);
				const reason = await call({ kind: "tool", turnId, path: toolPath(raw, ctx.cwd), writeId });
				if (reason) return { block: true, reason };
			} catch (error) {
				// A thrown extension error alone does not reliably cancel a Pi tool.
				return { block: true, reason: `Could not check Review: ${error instanceof Error ? error.message : String(error)}` };
			}
		});
	};
	const root: ExtensionFactory = (pi) => {
		guard(pi);
		pi.on("before_agent_start", async () => {
			turnId = randomUUID();
			await call({ kind: "start", turnId });
		});
		pi.on("agent_end", async () => {
			await call({ kind: "end", turnId });
		});
	};
	return { root, child: guard };
}
