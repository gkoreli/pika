import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseClientMessage } from "@pika/protocol/protocol";
import { expect, it, vi } from "vitest";
import { cleanups, decision, fixture, read } from "./review-setup.ts";
import { createDaemonTestEnv } from "./support.ts";

it("reports a missing base separately from the owner's file and forgets a damaged copy without deleting anything", async () => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	writeFileSync(p.copyPath, "still useful");
	writeFileSync(join(p.tree, "private"), "extra work");
	rmSync(p.basePath);
	const damaged = (await f.list()).proposals[0]!;
	expect(damaged.issue).toMatch(/base/i);
	expect(damaged.otherFiles).toEqual(["private"]);
	await f.set({ kind: "discard", proposalId: p.id });
	expect(read(p.copyPath)).toBe("still useful");
	expect(read(join(p.tree, "private"))).toBe("extra work");
	expect(await f.tool(p.copyPath)).toMatch(/closed/);
	expect((await f.prepare()).tree).not.toBe(p.tree);
});

it("can find records by their old path after a move", async () => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	writeFileSync(p.copyPath, "proposal");
	renameSync(f.path, join(f.dir, "Moved.md"));
	expect(parseClientMessage({ type: "review.list", id: "a" }).ok).toBe(true);
	const all = await f.service.request({ type: "review.list", id: "a" });
	expect(all.documents).toEqual([expect.objectContaining({ path: f.path, issue: expect.stringMatching(/deleted|renamed/) })]);
});

it("waits for the last pending write on shutdown", async () => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	writeFileSync(p.copyPath, "proposal");
	let release!: () => void;
	const held = new Promise<void>(yes => { release = yes; });
	const write = f.files.write.bind(f.files);
	const blocked = vi.spyOn(f.files, "write").mockImplementation(async (...args) => { await held; return write(...args); });
	const task = f.set({ kind: "reject", ...decision(p, "partial") });
	await vi.waitFor(() => expect(blocked).toHaveBeenCalled());
	let closed = false;
	const closing = Promise.resolve(f.service.close()).then(() => { closed = true; });
	await new Promise(r => setTimeout(r, 20));
	const early = closed;
	release();
	await Promise.all([task, closing]);
	expect(early).toBe(false);
});

it("ignores a remounted device number when all other evidence of ownership still matches", async () => {
	const f = fixture();
	await f.start();
	const p = await f.prepare();
	writeFileSync(p.copyPath, "proposal");
	const file = join(f.home.home, "file-review.json");
	const state = JSON.parse(readFileSync(file, "utf8"));
	const id = state.copies[0].identity.split(":");
	state.copies[0].identity = ["999999", ...id.slice(-2)].join(":");
	writeFileSync(file, JSON.stringify(state));
	await f.restart();
	expect((await f.list()).proposals[0]?.issue).toBeUndefined();
});

it("keeps the daemon and non-Markdown tools available with a corrupt registry", async () => {
	const f = fixture();
	writeFileSync(join(f.home.home, "file-review.json"), "{bad");
	const env = createDaemonTestEnv({ home: f.home, server: null });
	cleanups.push(() => env.cleanup());
	const client = env.connect();
	expect(await client.request("agent.list")).toHaveProperty("agents");
	expect((await client.requestError("review.list", { path: f.path })).message).toMatch(/registry|records/i);
	const tool = (path: string) => env.daemon.review.call("x", "s", { kind: "tool", path, turnId: "y" });
	expect(await tool(f.path)).toBeUndefined();
	expect(await tool(join(f.dir, "file.js"))).toBeUndefined();
});

it("blocks only affected folders on corrupt JSON, and resets only on explicit request with the original kept",async()=>{
	const f=fixture();
	const other=fixture();
	await f.start();
	const p=await f.prepare();
	writeFileSync(p.copyPath,"unseen");
	const registry=join(f.home.home,"file-review.json");
	writeFileSync(registry,"{bad");
	await f.restart();
	expect(await f.tool(f.path)).toMatch(/Review/);
	expect(await f.tool(other.path)).toBeUndefined();
	expect(await f.tool(p.copyPath)).toBeTruthy();
	const reset=await f.set({kind:"reset"});
	expect(reset.mode).toBe("direct");
	expect(read(reset.backup!)).toBe("{bad");
	expect(read(p.copyPath)).toBe("unseen");
	expect(await f.tool(f.path)).toBeUndefined();
});
