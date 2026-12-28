/**
 * A daemon in a process of its own, so a test can SIGKILL it as a crash of the machine would. It speaks the inner
 * protocol over IPC: `node killable-daemon.ts <home> <mock worker>`.
 */
import type { NodeMessage } from "@pika/protocol/protocol";
import { Daemon } from "../../src/daemon.ts";
import { paths } from "../../src/paths.ts";
import { relayFrom } from "./relay-wake.ts";

const [home, workerPath] = process.argv.slice(2);
if (!home || !workerPath || !process.send) throw new Error("usage: fork killable-daemon.ts <home> <mock worker>");

const daemon = new Daemon({
	paths: paths(home),
	account: { home, user: "tester", shell: "/bin/sh" },
	agentOptions: { workerPath },
});
const peer = {
	name: "ipc",
	role: "admin" as const,
	closed: false,
	send: (message: NodeMessage) => void process.send!(message),
	buffered: () => 0,
};
daemon.addPeer(peer);
const relay = relayFrom(daemon);
process.on("message", (message: { type?: string; sessionId: string; text: string }) => {
	if (message.type === "test.relay") void relay(message.sessionId, message.text);
	else void daemon.handle(peer, message);
});
