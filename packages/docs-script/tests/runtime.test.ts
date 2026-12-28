import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type Dispatch, prepareScript } from "../src/runtime.ts";

const wasm = new WebAssembly.Module(readFileSync(new URL("../generated/quickjs.wasm", import.meta.url)));
const run = async (script: string, dispatch: Dispatch = () => "slides") => {
	const vm = await prepareScript(wasm, { script, timeZone: "Asia/Shanghai" }, Date.parse("2026-01-01T21:30:00Z"));
	try {
		return vm.run(dispatch);
	} finally {
		vm.dispose();
	}
};

describe("metered document runtime", () => {
	it("uses the same local calendar in Date and today", async () => {
		expect(await run("return [today,new Date().toISOString(),Date.now()===Date.now()]")).toEqual([
			"2026-01-02",
			"2026-01-02T05:30:00.000Z",
			true,
		]);
	});
	it("has no ambient capabilities or dynamic constructor", async () => {
		expect(
			await run(
				"return [typeof fetch,typeof process,typeof require,typeof setTimeout,typeof queueMicrotask,typeof crypto,typeof eval,typeof Function,typeof ({}).constructor.constructor,typeof Math.random,typeof Promise,typeof WebAssembly]",
			),
		).toEqual(Array(12).fill("undefined"));
	});
	// Finite computations with small live heaps. A syntax error, an allocation
	// failure or the engine's maximum string length must not satisfy this test.
	it.each([
		["loop", "for(let i=0;i<10_000_000;i++){}"],
		["regular expression", "/^(a+)+$/.test('a'.repeat(27)+'!')"],
		["sort", "const a=Array.from({length:17000},(_,i)=>i*127%17000);for(let i=0;i<20;i++){a.reverse();a.sort((a,b)=>a-b)}"],
		["repeated doubling", "for(let n=0;n<2600;n++){let s='a';while(s.length<1048576)s+=s;s.charCodeAt(511)}"],
	])("charges work inside a %s", async (_, script) => {
		await expect(run(script)).rejects.toMatchObject({ code: "too_large", message: expect.stringContaining("execution") });
		expect(await run("return 7")).toBe(7);
	});
	it.each([
		"while(true){}",
		'return import("unavailable")',
		"(async () => {await 0})()",
		"let s='x'; for(;;) s+=s",
		"new Array(1e9).join('x')",
		"function f(){f()} f()",
		"Object.prototype.poison=1",
		"Array.prototype.map=()=>42",
		"return 'x'.repeat(40e6)",
	])("refuses hostile code and can still run the next call: %s", async (script) => {
		await expect(run(script)).rejects.toThrow();
		expect(await run("return 7")).toEqual(7);
	});
	it("names the line, refuses caught document errors, and preserves omitted output counts", async () => {
		await expect(run("const x=1;\nthrow Error('stop')")).rejects.toThrow("Line 2: Error: stop");
		await expect(
			run("try{doc.get('x')}catch{};return 1", (_, method) => {
				if (method === "get") throw Error("bad id");
				return "slides";
			}),
		).rejects.toThrow("bad id");
		expect(await run("return 'x'.repeat(5000)")).toMatchObject({ omittedCharacters: 1402 });
	});
});
