/** Delivers a message of another agent as `run.ts` and the hub do: wake the session, then a frame to its worker. */
import type { Daemon } from "../../src/daemon.ts";

export function relayFrom(daemon: Daemon): (sessionId: string, text: string) => Promise<void> {
	process.env.PIKA_TEST_MOCK_RELAY = "1";
	const handles = new Map<string, (frame: Record<string, unknown>) => void>();
	daemon.agents.setRelayBridge({
		onConnect: (_agentId, sessionId, _handleId, _hello, sendFrame) => void handles.set(sessionId, sendFrame),
		onSend: () => {},
		onDisconnect: () => {},
	});
	return async (sessionId, text) => {
		if (!(await daemon.agents.wakeSession(sessionId))) throw new Error(`no session ${sessionId}`);
		for (let tries = 0; !handles.has(sessionId); tries++) {
			if (tries > 200) throw new Error("the worker did not connect to the relay");
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		handles.get(sessionId)!({ text });
	};
}
