/**
 * Minimal deterministic mock `agent-host` worker for testing idempotent `messageId` handling:
 * logs every executed `initialPrompt`, `prompt`, `steer`, and `follow_up` into `<sessionDir>/calls.jsonl`,
 * supports `DELAY:<ms>` prefixes to test concurrent in-flight deduplication, and `FAIL_ONCE` to test retry release.
 */
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

let sessionFile = "";
let callsFile = "";
let leafId = null;
let counter = 0;

function send(msg) {
	if (typeof process.send === "function" && process.connected) {
		process.send(msg);
	}
}

function recordCall(kind, message, extra = {}) {
	counter += 1;
	const entry = { seq: counter, kind, message, ...extra };
	appendFileSync(callsFile, `${JSON.stringify(entry)}\n`, "utf8");
	leafId = `leaf-${counter}`;
	return entry;
}

function parseDelay(text) {
	const m = /^DELAY:(\d+)\s+/.exec(text);
	return m ? { delayMs: Number(m[1]), rest: text.slice(m[0].length) } : { delayMs: 0, rest: text };
}

process.on("message", (msg) => {
	if (!msg || typeof msg !== "object") return;
	if (msg.type === "init") {
		mkdirSync(msg.sessionDir, { recursive: true });
		callsFile = join(msg.sessionDir, "calls.jsonl");
		sessionFile = msg.sessionFile && existsSync(msg.sessionFile) ? msg.sessionFile : join(msg.sessionDir, `${msg.sessionId}.jsonl`);
		if (!existsSync(sessionFile)) {
			writeFileSync(
				sessionFile,
				`${JSON.stringify({ type: "session", version: 3, id: msg.sessionId, timestamp: new Date().toISOString(), cwd: msg.cwd })}\n`,
				"utf8",
			);
		}
		const initPromptText = typeof msg.initialPrompt?.message === "string" ? msg.initialPrompt.message : "";
		const { delayMs, rest } = parseDelay(initPromptText);
		const finishInit = () => {
			if (rest.startsWith("INIT_FAIL")) {
				send({ type: "init_error", message: "simulated init failure" });
				process.exit(1);
				return;
			}
			send({
				type: "ready",
				sessionId: msg.sessionId,
				sessionFile,
				leafId,
				provider: msg.provider || "mock",
				model: msg.model || "mock-1",
				thinking: msg.thinking || "medium",
				activeDescendants: 0,
				tools: ["read", "bash"],
				chdirDisabled: true,
			});
			if (msg.initialPrompt) {
				recordCall("initialPrompt", msg.initialPrompt.message, { messageId: msg.initialPrompt.messageId ?? null });
				send({ type: "status", runState: "idle", leafId });
				send({ type: "initial_prompt_done" });
			}
		};
		if (delayMs > 0) setTimeout(finishInit, delayMs);
		else finishInit();
		return;
	}

	if (msg.type === "command") {
		const cmd = msg.command;
		const reqId = msg.reqId;
		if (cmd.type === "prompt" || cmd.type === "steer" || cmd.type === "follow_up") {
			const text = String(cmd.message || "");
			const { delayMs, rest } = parseDelay(text);
			const run = () => {
				if (rest.startsWith("FAIL_CMD")) {
					send({ type: "command_reply", reqId, ok: false, code: "io", message: "simulated command failure" });
					return;
				}
				const rec = recordCall(cmd.type, text, { messageId: cmd.messageId ?? null });
				send({ type: "status", runState: "idle", leafId });
				send({ type: "command_reply", reqId, ok: true, data: { leafId, seq: rec.seq, kind: cmd.type } });
			};
			if (delayMs > 0) setTimeout(run, delayMs);
			else run();
			return;
		}
		send({ type: "command_reply", reqId, ok: true, data: { leafId } });
		return;
	}

	if (msg.type === "hibernate" || msg.type === "shutdown") {
		send({ type: "hibernating" });
		process.exit(0);
	}
});
