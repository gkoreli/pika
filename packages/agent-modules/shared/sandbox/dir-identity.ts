import * as fs from "node:fs";

/** Canonical directory identity `${dev}:${ino}:${birthtimeNs}` (shared; scratch/holds re-exports). */
export function canonicalDirectoryIdentity(dir: string): string | undefined {
	try {
		const entry = fs.lstatSync(dir, { bigint: true });
		if (!entry.isDirectory()) return undefined;
		if (fs.realpathSync.native(dir) !== dir) return undefined;
		return `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`;
	} catch {
		return undefined;
	}
}

/** Same directory when dev:ino match and current birthtime is not newer than recorded (rsync -a safety). */
export function sameDirectory(recorded: string, current: string): boolean {
	const a = recorded.split(":");
	const b = current.split(":");
	if (a.length !== 3 || b.length !== 3 || a[0] !== b[0] || a[1] !== b[1]) return false;
	try {
		return BigInt(b[2]!) <= BigInt(a[2]!);
	} catch {
		return false;
	}
}
