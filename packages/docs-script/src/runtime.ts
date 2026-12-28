import { byteLength, DocumentError, type JsonValue } from "@pika/documents";
import { Intrinsics, QuickJS } from "quickjs-wasi";
import type { ScriptRequest } from "./contract.ts";
import { guest } from "./guest.ts";

export type { ScriptRequest } from "./contract.ts";

export type Dispatch = (id: string, method: string, args: unknown[], line: number) => unknown;

export function refuse(message: string): never {
	throw new DocumentError("invalid_operation", message);
}

export function limit(message: string): never {
	throw new DocumentError("too_large", message);
}

export function checkJson(value: unknown, depth = 0): void {
	if (depth > 32) limit("Use JSON with at most 32 nested levels.");
	if (typeof value === "number" && !Number.isFinite(value)) refuse("Use finite numbers.");
	if (value && typeof value === "object") {
		for (const [key, item] of Object.entries(value)) {
			if (key === "__proto__" || key === "prototype" || key === "constructor" || key === "$handle" || key === "$area")
				refuse(`Reserved property "${key}".`);
			checkJson(item, depth + 1);
		}
	}
}

function localClock(now: number, zone: string): number {
	try {
		const parts = new Intl.DateTimeFormat("en-CA", {
			timeZone: zone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hourCycle: "h23",
		}).formatToParts(now);
		const wall = Object.fromEntries(parts.map((p) => [p.type, Number(p.value)]));
		return Date.UTC(wall.year!, wall.month! - 1, wall.day!, wall.hour!, wall.minute!, wall.second!, now % 1000);
	} catch {
		return refuse("Use a valid timeZone such as Asia/Shanghai.");
	}
}

export interface ScriptVM {
	readonly timeZone: string;
	readonly today: string;
	run(dispatch: Dispatch): JsonValue;
	dispose(): void;
}

/** The only await is before obtaining a live document or entering a transaction. */
export async function prepareScript(wasm: WebAssembly.Module, input: ScriptRequest, now = Date.now()): Promise<ScriptVM> {
	if (typeof input.script !== "string" || !input.script.trim()) refuse("Supply a nonempty JavaScript function body in script.");
	if (byteLength(input.script) > 65536) limit("A script is at most 64 KiB. Pass values in data.");
	if (input.summary !== undefined && (typeof input.summary !== "string" || input.summary.length > 240 || /[\r\n]/.test(input.summary)))
		refuse("Use one line of at most 240 characters for summary.");
	if (input.dryRun !== undefined && typeof input.dryRun !== "boolean") refuse("dryRun must be true or false.");
	if (input.seen !== undefined && (!Number.isSafeInteger(input.seen) || input.seen < 0)) refuse("Invalid document observation.");
	const timeZone = input.timeZone ?? input.hostZone ?? "UTC";
	if (typeof timeZone !== "string" || timeZone.length > 100) refuse("Invalid timeZone.");
	checkJson(input.data);
	const data = JSON.stringify(input.data ?? null);
	if (byteLength(data) > 1024 * 1024) limit("The JSON data argument is at most 1 MiB.");
	const clock = localClock(now, timeZone);
	const today = new Date(clock).toISOString().slice(0, 10);
	// An inexpensive interpreter backstop keeps a plain infinite loop from
	// monopolising the owner connection. Native builtins, compilation and GC
	// are independently metered by the pinned WebAssembly module.
	let interrupts = 0;
	let rejected = false;
	const interrupted = () => interrupts > 240;
	const vm = await QuickJS.create({
		interruptHandler: () => ++interrupts > 240,
		onUnhandledRejection: () => {
			rejected = true;
		},
		wasm,
		intrinsics: Intrinsics.EVAL | Intrinsics.DATE | Intrinsics.REGEXP | Intrinsics.JSON | Intrinsics.MAP_SET | Intrinsics.PROXY,
		memoryLimit: 16 * 1024 * 1024,
		maxStackSize: 128 * 1024,
		timezoneOffset: 0,
		wasi: (memory) => ({
			clock_time_get(_id: number, _precision: bigint, p: number) {
				new DataView(memory.buffer).setBigUint64(p, BigInt(clock) * 1_000_000n, true);
				return 0;
			},
			random_get(p: number, n: number) {
				new Uint8Array(memory.buffer, p, n).fill(0);
				return 0;
			},
			fd_write: () => 8,
		}),
	});
	let used = false;
	return {
		timeZone,
		today,
		dispose() {
			// The destructor is metered too. After a trap the instance may have
			// no fuel left for it. Drop this one-shot instance with its entire
			// linear memory, without masking the refusal or a committed answer.
			try {
				vm.dispose();
			} catch (error) {
				if (!(error instanceof WebAssembly.RuntimeError)) throw error;
			}
		},
		run(dispatch) {
			if (used) refuse("A script instance can only be run once.");
			used = true;
			let calls = 0,
				bytes = 0,
				failed: DocumentError | undefined;
			const bridge = vm.newFunction("document", (request) => {
				try {
					if (failed) return vm.newString("");
					if (++calls > 25000) limit("Too many document calls. Use grid, a filtered set or summarize.");
					if (!request?.isString) refuse("Expected JSON arguments.");
					const text = request.toString();
					bytes += byteLength(text);
					if (bytes > 12 * 1024 * 1024) limit("Too much document data. Read fewer fields or use a smaller selection.");
					const [id, method, args, line] = JSON.parse(text) as [string, string, unknown[], number];
					if (typeof id !== "string" || typeof method !== "string" || !Array.isArray(args)) refuse("Invalid document call.");
					checkJson(args);
					const result = JSON.stringify(dispatch(id, method, args, line) ?? null);
					bytes += byteLength(result);
					if (bytes > 12 * 1024 * 1024) limit("Too much document data. Read fewer fields or use a smaller selection.");
					return vm.newString(result);
				} catch (error) {
					failed =
						error instanceof WebAssembly.RuntimeError
							? new DocumentError("too_large", "The script exceeded its execution or memory limit. Reduce the work in one call.")
							: error instanceof DocumentError
								? error
								: new DocumentError("invalid_operation", error instanceof Error ? error.message.slice(0, 500) : "Invalid document call.");
					return vm.newString("");
				}
			});
			try {
				const run = vm.evalCode(guest, "document.js");
				const answer = vm.callFunction(run, vm.undefined, bridge, vm.newString(input.script), vm.newString(data), vm.newString(today));
				if (interrupted()) limit("The script exceeded its execution limit. Reduce the work in one call.");
				// QuickJS disables Promise and async functions with the intrinsic
				// mask. Dynamic import can still enqueue a job. There is no module
				// loader, and any such pending work invalidates the whole draft.
				if (vm.executePendingJobs() > 0 || rejected) refuse("Use synchronous JavaScript only. Imports and promises are unavailable.");
				if (!answer.isString) refuse("Return plain JSON.");
				const output = answer.toString();
				if (output.startsWith("!")) {
					const [line, message] = JSON.parse(output.slice(1)) as [number, string];
					const problem = failed as DocumentError | undefined;
					throw new DocumentError(problem?.code ?? "invalid_operation", `Line ${line}: ${(problem?.message ?? message).slice(0, 700)}`, {
						...problem?.details,
						line,
					});
				}
				if (failed) throw failed;
				const result = JSON.parse(output) as JsonValue;
				checkJson(result);
				return result;
			} catch (error) {
				if (error instanceof DocumentError) throw error;
				if (failed) throw failed;
				if (interrupted() || error instanceof WebAssembly.RuntimeError)
					limit("The script exceeded its execution or memory limit. Reduce the work in one call.");
				return refuse("The script could not complete within its memory and stack limits. Reduce its size or recursion.");
			}
		},
	};
}
