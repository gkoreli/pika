import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { decision, fixture, read } from "./review-setup.ts";

it("checks Direct, another proposal and another turn while one document is stalled", async () => {
	const f = fixture();
	const other = join(f.dir, "Another.md");
	writeFileSync(other, "other");
	await f.start();
	await f.start(other);
	const p = await f.prepare();
	writeFileSync(p.copyPath, "proposal");
	let release!: () => void;
	const held = new Promise<void>(yes => { release = yes; });
	const write = f.files.write.bind(f.files);
	const blocked = vi.spyOn(f.files, "write").mockImplementation(async (...args) => { await held; return write(...args); });
	const task = f.set({ kind: "reject", ...decision(p, "partial") });
	await vi.waitFor(() => expect(blocked).toHaveBeenCalled());
	const finished: string[] = [];
	const waiting = [
		f.tool(join(f.dir, "code.ts")).then(() => finished.push("direct")),
		f.prepare("other", other).then(() => finished.push("review")),
		f.service.call("unrelated", "s", { kind: "start", turnId: "t" }).then(() => finished.push("turn")),
	];
	try { await vi.waitFor(() => expect(finished.sort()).toEqual(["direct", "review", "turn"]), { timeout: 2500 }); }
	finally { release(); await Promise.all([task, ...waiting]); }
});

it("merges registrations made on independent queues without dropping a switch or a copy", async () => {
	const f = fixture();
	const paths = [f.path, join(f.dir, "other.md")];
	writeFileSync(paths[1]!, "other");
	await Promise.all(paths.map(path => f.start(path)));
	const copies = await Promise.all(paths.map(path => f.prepare("agent", path)));
	expect(copies[0]!.tree).not.toEqual(copies[1]!.tree);
	expect((await f.service.request({ type: "review.list", id: "all" })).documents.map(d => d.mode)).toEqual(["review", "review"]);
});

it("a slow checkout does not block a real rebase in another repository document",async()=>{
	const f=fixture();
	const other=join(f.dir,"other.md");
	writeFileSync(other,"before");
	await f.start(other);
	const p=await f.prepare("second",other);
	writeFileSync(other,"after");
	await f.start();
	const git=await import("../src/checkouts.ts");
	const run=git.execGit;
	let unlock!:()=>void;
	const lock=new Promise<void>(resolve=>{unlock=resolve;});
	let waiting=false;
	vi.spyOn(git,"execGit").mockImplementation(async(args,opts)=>{
		if (args.includes("add")){waiting=true;await lock;}
		return run(args,opts);
	});
	const first=f.prepare();
	try{
		await vi.waitFor(()=>expect(waiting).toBe(true));
		const second=f.service.call("second","session",{kind:"start",turnId:"t"});
		await vi.waitFor(()=>expect(read(p.copyPath)).toBe("after"),{timeout:3000});
		await second;
	}finally{unlock();await first;}
});
