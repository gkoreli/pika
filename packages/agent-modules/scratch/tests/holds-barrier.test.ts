import * as fs from "node:fs";
import { mkdir } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { commitScratchLaunch, readSandboxState, sandboxStateFilePath } from "../holds.ts";
import { ensureScratchClosure } from "../policy.ts";
import { processStartSync } from "../../shared/process-start.ts";
import { createScratchSandbox, type ScratchSandbox } from "./support/session-harness.ts";

let sb: ScratchSandbox;
beforeEach(async () => {
	sb = await createScratchSandbox({ prefix: "pi-scratch-holds-barrier-", createOutsideDir: false });
});
afterEach(async () => sb.cleanup());

const setupWs = async (name: string) => {
	await ensureScratchClosure(sb.projectCwd);
	await mkdir(sb.ws(name), { recursive: true });
};
const launch = (name: string) => ({ cwd: sb.projectCwd, name, owner: "owner-barrier" });
const stateOnDisk = () => {
	expect(fs.existsSync(sandboxStateFilePath(sb.projectCwd))).toBe(true);
	return readSandboxState(sb.projectCwd);
};

describe("commitScratchLaunch pre-exec barrier", () => {
	it("records the hold entry on disk BEFORE the spawn callback runs", async () => {
		await setupWs("barrier");
		const result = await commitScratchLaunch(launch("barrier"), (hold) => {
			const state = readSandboxState(sb.projectCwd);
			const entry = state.entries.barrier;
			expect(entry, "entry persisted before spawn").toBeDefined();
			expect(entry!.owner).toBe("owner-barrier");
			expect(entry!.directoryId).toBeTruthy();
			expect(entry!.holds).toHaveLength(1);
			expect(entry!.holds![0]).toMatchObject({ hostPid: process.pid });
			expect(entry!.holds![0]!.groupPid).toBeUndefined();
			void hold;
			return "spawned";
		});
		expect(result).toBe("spawned");
	});

	it("started(pgid) persists groupPid and groupStart to disk before returning", async () => {
		await setupWs("started");
		await commitScratchLaunch(launch("started"), async (hold) => {
			await hold.started(process.pid);
			const entry = stateOnDisk().entries.started;
			expect(entry?.holds).toHaveLength(1);
			expect(entry!.holds![0]!.groupPid).toBe(process.pid);
			expect(entry!.holds![0]!.groupStart).toBe(processStartSync(process.pid));
			expect(entry!.holds![0]!.groupStart).toBeTruthy();
			await hold.finish("gone");
		});
		expect(readSandboxState(sb.projectCwd).entries.started?.holds).toEqual([]);
	});

	it("finish('gone') removes the hold under lock with no lost update across concurrent holds", async () => {
		await setupWs("race");
		type Handle = Parameters<Parameters<typeof commitScratchLaunch>[1]>[0];
		let first: Handle;
		let second: Handle;
		await Promise.all([
			commitScratchLaunch(launch("race"), async (hold) => {
				first = hold;
				await hold.started(process.pid);
			}),
			commitScratchLaunch(launch("race"), async (hold) => {
				second = hold;
				await hold.started(process.pid);
			}),
		]);
		const both = stateOnDisk().entries.race;
		expect(both?.holds).toHaveLength(2);
		expect(new Set(both!.holds!.map((h) => h.id)).size).toBe(2);
		expect(both!.holds!.every((h) => h.groupPid === process.pid)).toBe(true);

		await Promise.all([first!.finish("gone"), second!.finish("gone")]);
		expect(stateOnDisk().entries.race?.holds).toEqual([]);
	});

	it("finish('unknown') marks the persisted hold uncertain (and keeps groupPid)", async () => {
		await setupWs("uncertain");
		await commitScratchLaunch(launch("uncertain"), async (hold) => {
			await hold.started(process.pid);
			await hold.finish("unknown");
		});
		const entry = stateOnDisk().entries.uncertain;
		expect(entry?.holds).toHaveLength(1);
		expect(entry!.holds![0]).toMatchObject({ groupPid: process.pid, uncertain: true });
	});

	it("awaits finish on the spawn-failure path: throwing after started leaves a persisted uncertain hold", async () => {
		await setupWs("spawn-fails");
		await expect(
			commitScratchLaunch(launch("spawn-fails"), async (hold) => {
				await hold.started(process.pid);
				throw new Error("spawn exploded");
			}),
		).rejects.toThrow("spawn exploded");
		const entry = stateOnDisk().entries["spawn-fails"];
		expect(entry?.holds).toHaveLength(1);
		expect(entry!.holds![0]).toMatchObject({ groupPid: process.pid, uncertain: true });
	});
});
