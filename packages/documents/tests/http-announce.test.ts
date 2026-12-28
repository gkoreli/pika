import { describe, expect, it } from "vitest";
import { createHttpRemote } from "../src/http.ts";

describe("HttpRemote.announce idempotency", () => {
	it("passes batch.id as id to POST /api/v1/relay/messages for local-agent comment announcements", async () => {
		const bodies: Array<{ url: string; body: Record<string, unknown> }> = [];
		const remote = createHttpRemote({
			url: (path) => `https://pika.test${path}`,
			webSocketUrl: (path) => `wss://pika.test${path}`,
			fetch: async (url, init) => {
				bodies.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
				return new Response(JSON.stringify({ id: "batch_42", status: "delivered" }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			},
		});

		const delivered = await remote.announce(
			{ id: "doc_1", title: "Spec", type: "text", createdAt: 1, updatedAt: 1, openThreads: 0 },
			{ id: "batch_42", to: { sessionId: "sess_local_1", name: "Atlas" }, threadIds: ["t1"], createdAt: 1, delivery: "stored" },
			{ sessionId: "sess_local_1", name: "Atlas" },
		);
		expect(delivered).toBe(true);
		expect(bodies).toHaveLength(1);
		expect(bodies[0]!.url).toBe("https://pika.test/api/v1/relay/messages");
		expect(bodies[0]!.body.id).toBe("batch_42");
		expect(bodies[0]!.body.to).toBe("sess_local_1");
	});
});
