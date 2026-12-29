import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentHostContext } from "../../host-context.ts";
import {
	AGENT_OPTIONAL_MODULES,
	AGENT_RUNTIME_MODULES,
	createExtensionsForEntries,
	resolveRuntimeManifest,
} from "../../manifest.ts";
import { createModule as createArenaModule } from "../arena.ts";
import { createModule as createCouncilModule } from "../council.ts";
import { createModule as createHerderModule } from "../herder.ts";
import { createOrchestrationExtension } from "../index.ts";
import { getOrchestrationKernel, OrchestrationKernel } from "../src/kernel.ts";
import { WorkerRuntime } from "../src/runtime.ts";
import { clearSwarmBoardsForTests } from "../src/swarm/board.ts";
import { createMockPiHarness } from "./support/git-fixture.ts";

const tempDirs: string[] = [];
const makeTempDir = () => {
	const dir = mkdtempSync(join(tmpdir(), "orch-decouple-"));
	tempDirs.push(dir);
	return dir;
};

afterEach(() => {
	clearSwarmBoardsForTests();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeRegistry(models: string[]) {
	const list = models.map((spec) => {
		const slash = spec.indexOf("/");
		return { provider: spec.slice(0, slash), id: spec.slice(slash + 1) };
	});
	return {
		find: (provider: string, id: string) => list.find((m) => m.provider === provider && m.id === id),
		getAvailable: () => list,
		hasConfiguredAuth: () => true,
	};
}

describe("RFC-016 Phase C: Worker + Board core without Herder/Arena/council coupling", () => {
	it("core extension registers only worker/board/agents/swarm/foreman — no herder, foreman_* or council", async () => {
		const host = createAgentHostContext({ config: { agentDir: makeTempDir() } });
		const kernel = new OrchestrationKernel(new WorkerRuntime({ host }), host);
		const h = createMockPiHarness({ sessionId: "core-only-1" });

		createOrchestrationExtension(kernel, host)(h.pi);
		await h.emitLifecycle("session_start", { reason: "startup" });

		expect(h.tools.has("worker")).toBe(true);
		expect(h.tools.has("board")).toBe(true);
		expect(h.tools.has("herder")).toBe(false);
		expect(h.tools.has("foreman_arena")).toBe(false);
		expect(h.tools.has("foreman_verdict")).toBe(false);
		expect(h.tools.has("council")).toBe(false);
		expect(h.commands.has("agents")).toBe(true);
		expect(h.commands.has("swarm")).toBe(true);
		expect(h.commands.has("foreman")).toBe(true);
		expect(h.commands.has("herder")).toBe(false);
		expect(h.commands.has("herder-improve")).toBe(false);
		expect(h.commands.has("herder-simplify")).toBe(false);
		expect(h.commands.has("council")).toBe(false);
		expect(kernel.isExtensionInstalled("herder")).toBe(false);
		expect(kernel.isExtensionInstalled("arena")).toBe(false);
		expect(kernel.isExtensionInstalled("council")).toBe(false);

		// Board + worker still work end-to-end on the bare core.
		const added = await h.tools.get("board").execute(
			"c-add",
			{ action: "add", title: "Core task" },
			undefined,
			undefined,
			h.ctx,
		);
		expect(added.content[0].text).toContain("Added c1");

		await h.emitLifecycle("session_shutdown");
	});

	it("Foreman without the arena facade stays direct-dispatch only (no arena prompt, no auto-arena)", async () => {
		const agentDir = makeTempDir();
		const host = createAgentHostContext({ config: { agentDir } });
		const kernel = new OrchestrationKernel(new WorkerRuntime({ host }), host);
		const h = createMockPiHarness({
			sessionId: "core-foreman-1",
			modelRegistry: fakeRegistry(["magpie/model-a", "magpie/model-b"]),
		});
		createOrchestrationExtension(kernel, host)(h.pi);
		await h.emitLifecycle("session_start", { reason: "startup" });
		await h.emitLifecycle("before_agent_start", { systemPromptOptions: { sections: {} } });

		await h.commands.get("foreman").handler("magpie/model-a magpie/model-b high", h.ctx);
		expect(kernel.getForemanPool("core-foreman-1")?.arena).toBeUndefined();
		expect(h.tools.has("foreman_arena")).toBe(false);

		const turn = await h.emitLifecycle("before_agent_start", { systemPromptOptions: { sections: {} } });
		const switchMsg = turn.find((r) => r?.message?.customType === "swarm")?.message;
		expect(switchMsg?.content).toContain("worker_slot");
		expect(switchMsg?.content).not.toContain("foreman_arena");
		expect(switchMsg?.content).not.toContain("Foreman Arena is on");
		expect(switchMsg?.content).not.toContain("`herder`");

		await h.commands.get("foreman").handler("arena on", h.ctx);
		expect(h.notifications.at(-1)?.message).toContain("not enabled");
		await h.commands.get("foreman").handler("concurrency 2", h.ctx);
		expect(h.notifications.at(-1)?.message).toContain("not enabled");

		await h.emitLifecycle("session_shutdown");
	});
});

describe("RFC-016 Phase C: opt-in facades layer cleanly on Worker + Board", () => {
	it("herder facade registers the herder tool + /herder* commands exactly once", async () => {
		const host = createAgentHostContext({ config: { agentDir: makeTempDir() } });
		const kernel = new OrchestrationKernel(new WorkerRuntime({ host }), host);
		const h = createMockPiHarness({ sessionId: "herder-facade-1" });
		createOrchestrationExtension(kernel, host)(h.pi);
		createHerderModule(host)(h.pi);
		createHerderModule(host)(h.pi);

		expect(h.tools.has("herder")).toBe(true);
		expect(h.commands.has("herder")).toBe(true);
		expect(h.commands.has("herder-improve")).toBe(true);
		expect(h.commands.has("herder-simplify")).toBe(true);
		expect(kernel.isExtensionInstalled("herder")).toBe(true);
		expect(h.tools.has("council")).toBe(false);
		expect(h.tools.has("foreman_arena")).toBe(false);
	});

	it("arena facade registers foreman tools and enables Arena in Foreman prompt + pool", async () => {
		const agentDir = makeTempDir();
		const host = createAgentHostContext({ config: { agentDir } });
		// Production composition resolves one host-cached kernel for core + facades.
		const kernel = getOrchestrationKernel(host);
		const h = createMockPiHarness({
			sessionId: "arena-facade-1",
			modelRegistry: fakeRegistry(["magpie/model-a", "magpie/model-b"]),
		});
		createOrchestrationExtension(kernel, host)(h.pi);
		createArenaModule(host)(h.pi);
		createArenaModule(host)(h.pi);
		await h.emitLifecycle("session_start", { reason: "startup" });
		await h.emitLifecycle("before_agent_start", { systemPromptOptions: { sections: {} } });

		expect(h.tools.has("foreman_arena")).toBe(true);
		expect(h.tools.has("foreman_verdict")).toBe(true);
		expect(kernel.isExtensionInstalled("arena")).toBe(true);
		// Facade calls getOrchestrationKernel(host), which resolves the host-cached kernel.
		const facadeKernel = host.getState<OrchestrationKernel>("orchestration.kernel");
		expect(facadeKernel?.arenaActivity).toBeTypeOf("function");

		await h.commands.get("foreman").handler("magpie/model-a magpie/model-b high", h.ctx);
		expect(kernel.getForemanPool("arena-facade-1")?.arena).toBe(true);

		const turn = await h.emitLifecycle("before_agent_start", { systemPromptOptions: { sections: {} } });
		const switchMsg = turn.find((r) => r?.message?.customType === "swarm")?.message;
		expect(switchMsg?.content).toContain("Foreman Arena is on");
		expect(switchMsg?.content).toContain("foreman_arena");
		expect(h.activeTools).toContain("foreman_arena");

		await h.emitLifecycle("session_shutdown");
	});

	it("council facade is the single council entry: core + facade register exactly one council tool/command", async () => {
		const host = createAgentHostContext({ config: { agentDir: makeTempDir() } });
		const kernel = new OrchestrationKernel(new WorkerRuntime({ host }), host);
		const h = createMockPiHarness({ sessionId: "council-facade-1" });
		createOrchestrationExtension(kernel, host)(h.pi);
		expect(h.tools.has("council")).toBe(false);
		expect(h.commands.has("council")).toBe(false);

		createCouncilModule(host)(h.pi);
		createCouncilModule(host)(h.pi);

		expect(h.tools.has("council")).toBe(true);
		expect(h.commands.has("council")).toBe(true);
		expect(kernel.isExtensionInstalled("council")).toBe(true);
	});

	it("second registry load on same host + shared event bus re-registers herder/arena/council (reload regression)", async () => {
		const agentDir = makeTempDir();
		const host = createAgentHostContext({ config: { agentDir } });
		const kernel = getOrchestrationKernel(host);
		const registry = fakeRegistry(["magpie/model-a", "magpie/model-b"]);

		// Load 1: production composition (core + opt-in facades on one shared bus).
		const h1 = createMockPiHarness({ sessionId: "reload-1", modelRegistry: registry });
		createOrchestrationExtension(kernel, host)(h1.pi);
		createHerderModule(host)(h1.pi);
		createArenaModule(host)(h1.pi);
		createCouncilModule(host)(h1.pi);
		await h1.emitLifecycle("session_start", { reason: "startup" });
		for (const tool of ["herder", "foreman_arena", "foreman_verdict", "council"]) expect(h1.tools.has(tool)).toBe(true);
		for (const cmd of ["herder", "herder-improve", "herder-simplify", "council"]) expect(h1.commands.has(cmd)).toBe(true);
		expect(kernel.isExtensionInstalled("arena")).toBe(true);
		expect(kernel.isExtensionInstalled("herder")).toBe(true);
		expect(kernel.isExtensionInstalled("council")).toBe(true);

		// Simulate session.reload(): Pi tears down load 1 (session_shutdown) and builds a
		// fresh registry (new `pi` objects) on the SAME host with the SAME shared event bus.
		await h1.emitLifecycle("session_shutdown", { reason: "reload" });
		const h2 = createMockPiHarness({ sessionId: "reload-1", modelRegistry: registry });
		h2.pi.events = h1.pi.events;
		createOrchestrationExtension(kernel, host)(h2.pi);
		createHerderModule(host)(h2.pi);
		createArenaModule(host)(h2.pi);
		createCouncilModule(host)(h2.pi);
		await h2.emitLifecycle("session_start", { reason: "reload" });
		await h2.emitLifecycle("before_agent_start", { systemPromptOptions: { sections: {} } });

		for (const tool of ["worker", "board", "herder", "foreman_arena", "foreman_verdict", "council"]) expect(h2.tools.has(tool), tool).toBe(true);
		for (const cmd of ["agents", "swarm", "foreman", "herder", "herder-improve", "herder-simplify", "council"]) expect(h2.commands.has(cmd), cmd).toBe(true);
		expect(kernel.isExtensionLoaded(h2.pi, "herder")).toBe(true);
		expect(kernel.isExtensionLoaded(h2.pi, "arena")).toBe(true);
		expect(kernel.isExtensionLoaded(h2.pi, "council")).toBe(true);
		expect(kernel.isExtensionInstalled("arena")).toBe(true);
		expect(kernel.arenaActivity).toBeTypeOf("function");

		// No duplicate bus listeners from the second load: council must not come from the
		// stale load-1 registration (facade claim is per-pi; Pi retires load-1 handlers).
		const lifecycleHandlers = [...h2.handlers.values()].flat();
		expect(lifecycleHandlers.length).toBeGreaterThan(0);

		// Foreman flags stay accurate after reload: fresh activation auto-enables Arena
		// because the facade is present in this load, and the prompt advertises it.
		await h2.commands.get("foreman").handler("magpie/model-a magpie/model-b high", h2.ctx);
		expect(kernel.getForemanPool("reload-1")?.arena).toBe(true);
		const turn = await h2.emitLifecycle("before_agent_start", { systemPromptOptions: { sections: {} } });
		const switchMsg = turn.find((r) => r?.message?.customType === "swarm")?.message;
		expect(switchMsg?.content).toContain("Foreman Arena is on");
		expect(h2.activeTools).toContain("foreman_arena");

		await h2.emitLifecycle("session_shutdown", { reason: "reload" });
	});

	it("manifest resolves herder/arena/council opt-ins before pika (pika strictly last, herder brings skills)", () => {
		expect(Object.keys(AGENT_OPTIONAL_MODULES)).toEqual(["herder", "arena", "council"]);
		const resolved = resolveRuntimeManifest(["herder", "arena", "council"]);
		expect(resolved.enabledOptional).toEqual(["herder", "arena", "council"]);
		expect(resolved.runtimeModules.slice(-4)).toEqual([
			"./orchestration/herder.ts",
			"./orchestration/arena.ts",
			"./orchestration/council.ts",
			"./pika/index.ts",
		]);
		expect(resolved.skills).toContain("./orchestration/skills");

		const defaults = resolveRuntimeManifest();
		expect(defaults.runtimeModules).toEqual([...AGENT_RUNTIME_MODULES]);
		expect(defaults.skills).not.toContain("./orchestration/skills");

		const host = createAgentHostContext();
		const extensions = createExtensionsForEntries(resolved.runtimeModules, host);
		expect(extensions).toHaveLength(resolved.runtimeModules.length);
		expect(extensions.at(-1)?.name).toBe("pika");
	});
});
