/**
 * RFC-013 §9 command-sandbox UI: composer pill states + popover actions,
 * the five-level precedence ladder in Settings, node config writes,
 * capability gating, and degraded diagnostics. Pure props + stub clients;
 * no timers or network.
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { NodeSandboxSettingsPanel } from "../src/components/settings/NodeSandboxSettingsPanel";
import type { NodesClient } from "../src/nodes/client";
import type { AgentSandboxState, NodeSandboxDiagnostic, NodeSandboxStatusResult } from "../src/nodes/contract";
import { SandboxStatusPill } from "../src/nodes/workspace/SandboxStatusPill";

const NODE_ID = "node-sandbox-1";
const ON_OK: AgentSandboxState = { enabled: true, source: "user", backend: "seatbelt" };
const OFF: AgentSandboxState = { enabled: false, source: "user", backend: "seatbelt" };
const BLOCKED: AgentSandboxState = {
	enabled: true,
	source: "default",
	backend: "unsupported",
	blocked: true,
	reason: "No supported sandbox backend on this node.",
};
const LOCKED: AgentSandboxState = { enabled: true, source: "exec_floor", backend: "bubblewrap", locked: true };
const INSTALL_HINT = "Install bubblewrap: sudo apt install bubblewrap";

function diagnostic(overrides: Partial<NodeSandboxDiagnostic> = {}): NodeSandboxDiagnostic {
	return {
		platformSupported: true,
		backend: "seatbelt",
		defaultEnabled: true,
		defaultSource: "platform",
		probeStatus: "ok",
		binaryPath: "/usr/bin/sandbox-exec",
		binaryVersion: "seatbelt-1",
		...overrides,
	};
}

function statusResult(overrides: Partial<NodeSandboxStatusResult> = {}): NodeSandboxStatusResult {
	return {
		diagnostic: diagnostic(),
		overrideFilePath: "/home/user/.pika/sandbox.json",
		overrideFilePresent: false,
		...overrides,
	};
}

function stubClient(overrides: { status?: NodeSandboxStatusResult | Error; configResult?: NodeSandboxStatusResult } = {}) {
	const status = vi.fn(async () => {
		const value = overrides.status ?? statusResult();
		if (value instanceof Error) throw value;
		return value;
	});
	const config = vi.fn(async () => overrides.configResult ?? statusResult());
	const client = { nodeSandboxStatus: status, nodeSandboxConfig: config } as unknown as NodesClient;
	return { client, status, config };
}

async function renderPanel(
	overrides: {
		status?: NodeSandboxStatusResult | Error;
		configResult?: NodeSandboxStatusResult;
		clientRole?: "admin" | "member";
		sandboxSupported?: boolean;
	} = {},
) {
	const stub = stubClient(overrides);
	const onFeedback = vi.fn();
	render(
		<NodeSandboxSettingsPanel
			nodeId={NODE_ID}
			nodeName="dev-box"
			client={stub.client}
			{...(overrides.clientRole ? { clientRole: overrides.clientRole } : {})}
			{...(overrides.sandboxSupported !== undefined ? { sandboxSupported: overrides.sandboxSupported } : {})}
			onFeedback={onFeedback}
		/>,
	);
	return { ...stub, onFeedback };
}

describe("SandboxStatusPill resting states", () => {
	it("renders the quiet ON state with Shield icon and Sandbox text", () => {
		render(<SandboxStatusPill sandbox={ON_OK} supported />);
		const pill = screen.getByRole("button", { name: /Command sandbox: Sandbox$/i });
		expect(pill.textContent).toContain("Sandbox");
		expect(pill.getAttribute("data-sandbox-state")).toBe("neutral");
		expect(pill.querySelector("svg")).not.toBeNull();
	});

	it("renders the OFF amber state", () => {
		render(<SandboxStatusPill sandbox={OFF} supported />);
		const pill = screen.getByRole("button", { name: /Sandbox off/i });
		expect(pill.getAttribute("data-sandbox-state")).toBe("off");
		expect(pill.className).toContain("bg-yellow-soft");
		expect(pill.className).toContain("text-yellow");
	});

	it("renders the BLOCKED red state with reason", () => {
		render(<SandboxStatusPill sandbox={BLOCKED} supported />);
		const pill = screen.getByRole("button", { name: /Sandbox blocked/i });
		expect(pill.getAttribute("data-sandbox-state")).toBe("blocked");
		expect(pill.className).toContain("bg-red-soft");
		expect(pill.className).toContain("text-red");
		expect(pill.getAttribute("title")).toContain("No supported sandbox backend");
	});

	it("renders the exec-floor LOCKED state", () => {
		render(<SandboxStatusPill sandbox={LOCKED} supported />);
		const pill = screen.getByRole("button", { name: /Sandbox locked/i });
		expect(pill.getAttribute("data-sandbox-state")).toBe("locked");
		expect(pill.getAttribute("data-sandbox-source")).toBe("exec_floor");
		expect(pill.getAttribute("title")).toContain("exec floor");
	});

	it("renders nothing without sandbox support or state", () => {
		const { rerender } = render(<SandboxStatusPill sandbox={ON_OK} supported={false} />);
		expect(screen.queryByRole("button", { name: /Sandbox/i })).toBeNull();
		rerender(<SandboxStatusPill supported />);
		expect(screen.queryByRole("button", { name: /Sandbox/i })).toBeNull();
	});
});

describe("SandboxStatusPill popover", () => {
	it("shows backend, winning source, and calls onSetEnabled(false) from the toggle", async () => {
		const onSetEnabled = vi.fn(async () => {});
		render(<SandboxStatusPill sandbox={ON_OK} supported onSetEnabled={onSetEnabled} />);
		fireEvent.click(screen.getByRole("button", { name: /Sandbox$/i }));
		expect(await screen.findByText("This session")).not.toBeNull();
		expect(screen.getByText(/seatbelt/)).not.toBeNull();
		const toggle = screen.getByRole("switch", { name: /Command sandbox for this session/i });
		fireEvent.click(toggle);
		await waitFor(() => expect(onSetEnabled).toHaveBeenCalledWith(false));
	});

	it("disables the toggle when locked by the exec floor and never calls onSetEnabled", async () => {
		const onSetEnabled = vi.fn(async () => {});
		render(<SandboxStatusPill sandbox={LOCKED} supported onSetEnabled={onSetEnabled} />);
		fireEvent.click(screen.getByRole("button", { name: /Sandbox locked/i }));
		expect(await screen.findByText(/Locked on by the exec floor/)).not.toBeNull();
		expect(screen.getByText("Exec floor (locked)")).not.toBeNull();
		const toggle = screen.getByRole("switch", { name: /Command sandbox for this session/i });
		expect(toggle.getAttribute("data-disabled")).toBe("");
		expect(toggle.getAttribute("aria-disabled")).not.toBe("false");
		fireEvent.click(toggle);
		expect(onSetEnabled).not.toHaveBeenCalled();
	});

	it("shows the blocked reason, install guidance, and a probe re-check", async () => {
		const onRefreshProbe = vi.fn(async () => {});
		render(<SandboxStatusPill sandbox={BLOCKED} supported onSetEnabled={vi.fn()} onRefreshProbe={onRefreshProbe} />);
		fireEvent.click(screen.getByRole("button", { name: /Sandbox blocked/i }));
		expect(await screen.findByText("No supported sandbox backend on this node.")).not.toBeNull();
		expect(screen.getAllByText(/no supported sandbox backend/i).length).toBeGreaterThan(0);
		fireEvent.click(screen.getByRole("button", { name: /Re-check probe/i }));
		await waitFor(() => expect(onRefreshProbe).toHaveBeenCalledTimes(1));
	});

	it("approves and revokes external paths via callbacks", async () => {
		const onAllow = vi.fn(async () => {});
		const onDeny = vi.fn(async () => {});
		const onLoadStatus = vi.fn(async () => ({
			status: ON_OK,
			projectGrants: [{ path: "/tmp/shared", kind: "directory" }],
			sessionGrants: [],
			legacyPaths: ["/legacy/old"],
		}));
		render(<SandboxStatusPill sandbox={ON_OK} supported onAllow={onAllow} onDeny={onDeny} onLoadStatus={onLoadStatus} />);
		fireEvent.click(screen.getByRole("button", { name: /Sandbox$/i }));
		expect(await screen.findByText("/tmp/shared")).not.toBeNull();
		expect(screen.getByText("/legacy/old")).not.toBeNull();

		const input = screen.getByLabelText(/Path to approve/i);
		fireEvent.change(input, { target: { value: "/srv/data" } });
		fireEvent.click(screen.getByRole("button", { name: /^Approve$/i }));
		await waitFor(() => expect(onAllow).toHaveBeenCalledWith("/srv/data", "project"));

		fireEvent.click(screen.getByRole("button", { name: /Revoke \/tmp\/shared/i }));
		await waitFor(() => expect(onDeny).toHaveBeenCalledWith("/tmp/shared"));
	});

	it("surfaces mutation errors inline", async () => {
		const onSetEnabled = vi.fn(async () => {
			throw new Error("forbidden by exec floor");
		});
		render(<SandboxStatusPill sandbox={ON_OK} supported onSetEnabled={onSetEnabled} />);
		fireEvent.click(screen.getByRole("button", { name: /Sandbox$/i }));
		await screen.findByText("This session");
		fireEvent.click(screen.getByRole("switch", { name: /Command sandbox for this session/i }));
		expect(await screen.findByRole("alert")).not.toBeNull();
		expect(screen.getByRole("alert").textContent).toContain("forbidden by exec floor");
	});
});

describe("NodeSandboxSettingsPanel ladder", () => {
	const cases: Array<{
		name: string;
		result: NodeSandboxStatusResult;
		winning: RegExp;
	}> = [
		{
			name: "platform default wins",
			result: statusResult(),
			winning: /Platform default/,
		},
		{
			name: "config.json wins",
			result: statusResult({ diagnostic: diagnostic({ defaultSource: "config.json", defaultEnabled: false }) }),
			winning: /Node config/,
		},
		{
			name: "sandbox.json wins",
			result: statusResult({
				diagnostic: diagnostic({ defaultSource: "sandbox.json", defaultEnabled: false }),
				overrideFilePresent: true,
			}),
			winning: /sandbox\.json override/,
		},
		{
			name: "invalid config falls back to platform",
			result: statusResult({ diagnostic: diagnostic({ defaultSource: "invalid" }) }),
			winning: /Platform default/,
		},
	];

	for (const { name, result, winning } of cases) {
		it(`highlights the winning level: ${name}`, async () => {
			await renderPanel({ status: result, clientRole: "admin" });
			expect(await screen.findByText(/Precedence \(highest wins\)/)).not.toBeNull();
			expect(screen.getByText("Winning")).not.toBeNull();
			expect(screen.getByText(/Effective for new sessions/)).not.toBeNull();
			const ladder = document.querySelector("[data-sandbox-ladder]");
			expect(ladder?.querySelector("[data-sandbox-winning-label]")?.textContent).toMatch(winning);
			const winningRow = ladder?.querySelector("[data-sandbox-winning='true']");
			expect(winningRow?.textContent).toMatch(winning);
		});
	}

	it("renders all five ladder levels including exec floor and session", async () => {
		await renderPanel({ status: statusResult(), clientRole: "admin" });
		await screen.findByText(/Precedence \(highest wins\)/);
		for (const level of ["exec_floor", "session", "sandbox_json", "config", "platform"]) {
			expect(document.querySelector(`[data-sandbox-level="${level}"]`)).not.toBeNull();
		}
		expect(screen.getByText(/Read-only and propose-only sessions always run sandboxed/)).not.toBeNull();
		expect(screen.getByText(/per-session switch in the composer/)).not.toBeNull();
	});
});

describe("NodeSandboxSettingsPanel mutations", () => {
	it("calls node.sandbox_config {enabled:null} for Platform default and {enabled:false} for Off", async () => {
		const { config } = await renderPanel({
			status: statusResult({ diagnostic: diagnostic({ defaultSource: "config.json", defaultEnabled: true }) }),
			configResult: statusResult(),
			clientRole: "admin",
		});
		await screen.findByText(/Precedence \(highest wins\)/);
		fireEvent.click(screen.getByRole("button", { name: "Platform default" }));
		await waitFor(() => expect(config).toHaveBeenCalledWith(NODE_ID, { enabled: null }));

		fireEvent.click(screen.getByRole("button", { name: "Off" }));
		await waitFor(() => expect(config).toHaveBeenCalledWith(NODE_ID, { enabled: false }));
	});

	it("calls node.sandbox_config {clearOverrideFile:true} and disables it when absent", async () => {
		const { config } = await renderPanel({
			status: statusResult({ overrideFilePresent: true }),
			configResult: statusResult({ overrideFilePresent: false }),
			clientRole: "admin",
		});
		await screen.findByText(/Precedence \(highest wins\)/);
		expect(screen.getByText("Present")).not.toBeNull();
		fireEvent.click(screen.getByRole("button", { name: /Clear override file/i }));
		await waitFor(() => expect(config).toHaveBeenCalledWith(NODE_ID, { clearOverrideFile: true }));

		const absent = stubClient({ status: statusResult({ overrideFilePresent: false }) });
		render(<NodeSandboxSettingsPanel nodeId={NODE_ID} nodeName="dev-box" client={absent.client} clientRole="admin" />);
		const button = await screen.findByRole("button", { name: /Clear override file/i });
		expect((button as HTMLButtonElement).disabled).toBe(true);
	});

	it("re-checks the probe via node.sandbox_status {refreshProbe:true}", async () => {
		const { status } = await renderPanel({ status: statusResult(), clientRole: "admin" });
		await screen.findByText(/Precedence \(highest wins\)/);
		fireEvent.click(screen.getByRole("button", { name: /Re-check probe/i }));
		await waitFor(() => expect(status).toHaveBeenCalledWith(NODE_ID, true));
	});

	it("blocks mutations for non-admins with a reason", async () => {
		const { config } = await renderPanel({
			status: statusResult({ overrideFilePresent: true }),
			clientRole: "member",
		});
		await screen.findByText(/Admin access is required/);
		const clear = screen.getByRole("button", { name: /Clear override file/i });
		expect((clear as HTMLButtonElement).disabled).toBe(true);
		fireEvent.click(screen.getByRole("button", { name: "Off" }));
		expect(config).not.toHaveBeenCalled();
	});
});

describe("NodeSandboxSettingsPanel degradation", () => {
	it("shows the unavailable notice when the capability is missing", async () => {
		await renderPanel({ sandboxSupported: false, clientRole: "admin" });
		expect(await screen.findByText(/Command sandbox status unavailable on this node/)).not.toBeNull();
	});

	it("shows the unavailable notice when the RPC is unsupported", async () => {
		await renderPanel({ status: new Error("unsupported method node.sandbox_status"), clientRole: "admin" });
		expect(await screen.findByText(/Command sandbox status unavailable on this node/)).not.toBeNull();
		expect(screen.getByText(/Upgrade pika-node/)).not.toBeNull();
	});

	it("shows the probe failure callout with install hint", async () => {
		await renderPanel({
			status: statusResult({
				diagnostic: diagnostic({
					probeStatus: "failed",
					backend: "bubblewrap",
					error: "bubblewrap probe failed",
					installHint: INSTALL_HINT,
				}),
			}),
			clientRole: "admin",
		});
		await screen.findByText(/Precedence \(highest wins\)/);
		expect(screen.getAllByText("Probe failed").length).toBeGreaterThan(0);
		expect(screen.getByText("bubblewrap probe failed")).not.toBeNull();
		expect(screen.getByText(INSTALL_HINT)).not.toBeNull();
	});
});

// --- P1 regressions (Astra review) -------------------------------------------------------------

function pillButton() {
	return document.querySelector<HTMLButtonElement>(`[data-sandbox-status-pill]`)!;
}

describe("P1-1 sandbox_status does not loop when replies churn agent identity", () => {
	it("fetches exactly once per open even if onLoadStatus identity churns on every reply", async () => {
		const loadStatus = vi.fn(async () => ({ status: ON_OK, projectGrants: [], sessionGrants: [], legacyPaths: [] }));
		const { rerender } = render(<SandboxStatusPill sandbox={ON_OK} supported onLoadStatus={loadStatus} />);
		fireEvent.click(screen.getByRole("button", { name: /Sandbox$/i }));
		expect(await screen.findByText("This session")).not.toBeNull();
		await waitFor(() => expect(loadStatus).toHaveBeenCalledTimes(1));
		// Simulate the production loop driver: each agent.command reply replaces
		// the projected agent, so ThreadTabShell/AgentThreadView rebuild the
		// onLoadStatus closure with a fresh identity. Re-render with new
		// closures (and a churned sandbox object) repeatedly — no refetch.
		for (let i = 0; i < 5; i++) {
			rerender(<SandboxStatusPill sandbox={{ ...ON_OK, reason: `churn ${i}` }} supported onLoadStatus={loadStatus} />);
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(loadStatus).toHaveBeenCalledTimes(1);
	});
});

describe("P1-3 pill consumes refreshed sandbox_status", () => {
	it("renders refreshed status (blocked + reason) from onLoadStatus, not the stale prop", async () => {
		const fresh = { ...BLOCKED, reason: "Probe failed on this node." };
		const onLoadStatus = vi.fn(async () => ({ status: fresh, projectGrants: [], sessionGrants: [], legacyPaths: [] }));
		render(<SandboxStatusPill sandbox={{ ...ON_OK }} supported onLoadStatus={onLoadStatus} />);
		fireEvent.click(pillButton());
		expect(await screen.findByText(/Probe failed on this node/)).not.toBeNull();
		expect(pillButton().getAttribute("data-sandbox-state")).toBe("blocked");
		expect(pillButton().getAttribute("data-sandbox-source")).toBe("default");
	});

	it("preserves grants and source from the refreshed reply in the popover", async () => {
		const onLoadStatus = vi.fn(async () => ({
			status: { ...ON_OK, source: "config" as const },
			projectGrants: [{ path: "/data/shared", kind: "directory" }],
			sessionGrants: [],
			legacyPaths: [],
		}));
		render(<SandboxStatusPill sandbox={OFF} supported onLoadStatus={onLoadStatus} />);
		fireEvent.click(pillButton());
		expect(await screen.findByText("/data/shared")).not.toBeNull();
		expect(screen.getByText("Node config")).not.toBeNull();
	});
});

describe("P1-2 spawn dialog reflects the real node default", () => {
	it("default-Off node never looks On (switch off + Off-by-default copy)", async () => {
		const { AgentSpawnDialog } = await import("../src/nodes/workspace/AgentSpawnDialog");
		const onSpawn = vi.fn(async () => {});
		render(
			<AgentSpawnDialog
				nodeName="dev-box"
				defaultCwd="/home/user/repo"
				home="/home/user"
				sandboxSupported
				sandboxDefault={false}
				onSpawn={onSpawn}
				onCancel={() => {}}
			/>,
		);
		const sw = screen.getByRole("switch", { name: /Command sandbox/i });
		expect(sw.getAttribute("aria-checked")).toBe("false");
		expect(screen.getByText(/Off by node default/)).not.toBeNull();
	});

	it("unknown default never looks On (switch off + inherit copy)", async () => {
		const { AgentSpawnDialog } = await import("../src/nodes/workspace/AgentSpawnDialog");
		const onSpawn = vi.fn(async () => {});
		render(
			<AgentSpawnDialog
				nodeName="dev-box"
				defaultCwd="/home/user/repo"
				home="/home/user"
				sandboxSupported
				onSpawn={onSpawn}
				onCancel={() => {}}
			/>,
		);
		const sw = screen.getByRole("switch", { name: /Command sandbox/i });
		expect(sw.getAttribute("aria-checked")).toBe("false");
		expect(screen.getByText(/Uses the node default/)).not.toBeNull();
	});
});
