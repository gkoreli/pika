/**
 * Meter the pinned binary at install. Workers' clocks stand still during
 * synchronous execution, and interpreter callbacks miss native builtins.
 * Charge every function and loop entry (including the parser, regexp engine
 * and GC) and the size of bulk memory operations. A trap cannot be caught
 * inside QuickJS. Each VM gets a fresh instance and therefore a fresh budget.
 *
 * This is deliberately not a general WASM parser. Accept only the reviewed
 * binary and the handful of instruction encodings it actually uses.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const bytes = readFileSync(new URL(import.meta.resolve("quickjs-wasi/quickjs.wasm")));
if (createHash("sha256").update(bytes).digest("hex") !== "d4c9375f2b1ca4dc95f72c8aa2982a7a9951ac8011490d79c6582df732b4bbd9") {
	throw new Error("QuickJS changed. Review control flow, memory and imports before rebuilding.");
}
function leb(n, signed = false) {
	const out = [];
	while (n >= (signed ? 64 : 128)) {
		out.push((n & 127) | 128);
		n >>>= 7;
	}
	return [...out, n];
}
let at = 8;
const byte = () => bytes[at++];
function integer() {
	let n = 0;
	for (let shift = 0; shift < 70; shift += 7) {
		const b = byte();
		n |= (b & 127) << shift;
		if (b < 128) return n >>> 0;
	}
	throw new Error("Bad LEB128");
}

const imports = WebAssembly.Module.imports(new WebAssembly.Module(bytes));
if (imports.some((i) => i.kind === "global" || i.kind === "memory")) throw Error("Unexpected imports");
let fuel, length, tick;
let loops = 0,
	bulk = 0,
	functions = 0;
function instrument(end) {
	const out = [];
	const begin = at;
	for (let i = integer(); i; i--) {
		integer();
		byte();
	}
	out.push(...bytes.subarray(begin, at), ...tick);
	functions++;
	while (at < end) {
		const start = at;
		const opcode = byte();
		if (opcode === 0x0e) {
			// br_table
			for (let i = integer() + 1; i; i--) integer();
		} else if (opcode === 0x11 || (opcode >= 0x28 && opcode <= 0x3e)) {
			integer();
			integer(); // call_indirect, or memory alignment and offset
		} else if (
			(opcode >= 2 && opcode <= 4) ||
			opcode === 12 ||
			opcode === 13 ||
			opcode === 16 ||
			(opcode >= 0x20 && opcode <= 0x26) ||
			(opcode >= 0x3f && opcode <= 0x42)
		) {
			integer();
		} else if (opcode === 0x43) at += 4;
		else if (opcode === 0x44) at += 8;
		else if (opcode === 0xfc) {
			const sub = integer();
			if (sub === 10 || sub === 11 || sub === 8) {
				integer();
				if (sub !== 11) integer();
				// Save and restore the unsigned length at the top of the stack.
				out.push(0x24, length, 0x23, fuel, 0x23, length, 0x41, 4, 0x76, 0x6b, 0x24, fuel, ...tick, 0x23, length);
				bulk++;
			} else if (sub > 7) throw Error("Unknown extended opcode " + sub);
		} else if (![0, 1, 5, 11, 15, 26, 27].includes(opcode) && !(opcode >= 0x45 && opcode <= 0xc4)) {
			throw Error("Unexpected opcode " + opcode + " at " + start);
		}
		out.push(...bytes.subarray(start, at));
		if (opcode === 3) {
			// A branch to a loop jumps just after its label.
			out.push(...tick);
			loops++;
		}
	}
	if (at !== end) throw Error("Misaligned function");
	return Buffer.from(out);
}

const parts = [bytes.subarray(0, 8)];
while (at < bytes.length) {
	const id = byte(),
		size = integer(),
		end = at + size;
	let body = bytes.subarray(at, end);
	if (id === 5) {
		if (integer() !== 1 || byte() !== 0 || integer() !== 18) throw Error("Unexpected memory");
		body = Buffer.from([1, 1, 18, ...leb(512)]); // initial 18 pages, max 32 MiB
	} else if (id === 6) {
		fuel = integer();
		length = fuel + 1;
		if (length > 127) throw Error("Unexpected global count");
		const global = (n) => [0x7f, 1, 0x41, ...leb(n, true), 0x0b];
		body = Buffer.concat([Buffer.from(leb(fuel + 2)), bytes.subarray(at, end), Buffer.from([...global(96_000_000), ...global(0)])]);
		// fuel -= 1. Trap if fuel <= 0 (signed).
		tick = [0x23, fuel, 0x41, 1, 0x6b, 0x24, fuel, 0x23, fuel, 0x41, 0, 0x4c, 0x04, 0x40, 0, 0x0b];
	} else if (id === 10) {
		const count = integer(),
			bodies = [Buffer.from(leb(count))];
		for (let i = 0; i < count; i++) {
			const size = integer();
			const rewritten = instrument(at + size);
			bodies.push(Buffer.from(leb(rewritten.length)), rewritten);
		}
		body = Buffer.concat(bodies);
	}
	parts.push(Buffer.from([id, ...leb(body.length)]), body);
	at = end;
}
const result = Buffer.concat(parts);
if (loops !== 1278 || functions !== 1698 || bulk < 89 || !WebAssembly.validate(result)) {
	throw Error(`Unexpected WASM: ${functions} functions, ${loops} loops, ${bulk} bulk operations`);
}
const directory = new URL("../generated/", import.meta.url);
mkdirSync(directory, { recursive: true });
writeFileSync(new URL("quickjs.wasm", directory), result);
