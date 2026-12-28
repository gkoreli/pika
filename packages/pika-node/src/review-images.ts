/** Pictures brought along by an accepted Markdown edit. Every name is relative to the checkout. */
import { createHash, randomUUID } from "node:crypto";
import { constants, link, lstat, mkdir, open, unlink } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import type { FileProposal } from "@pika/protocol/protocol";
import { localImageLinks } from "../../docs-text/src/local-images.ts";
import { inside } from "./checkouts.ts";
import type { Copy } from "./review-worktree.ts";
import { assertAllowedNodePath, resolveRealPathForPolicy, type PathPolicyOptions } from "./store.ts";

export const imageLimit = 20 * 1024 * 1024;
export const totalLimit = 5 * imageLimit;

export function imageNames(root: string, path: string, text: string) {
	const names = new Set<string>();
	for (const url of localImageLinks(text)) {
		const target = resolve(dirname(path), url);
		const name = relative(root, target);
		if (inside(target, root) && !/^(?:.*\/)?\.git(?:\/|$)/i.test(name)) names.add(name);
	}
	return names;
}

export async function readImage(path: string, remaining: number, policy: PathPolicyOptions) {
	assertAllowedNodePath(path, policy);
	if (resolveRealPathForPolicy(path) !== path || !(await lstat(path)).isFile()) throw new Error("Not a local picture.");
	const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const size = (await file.stat()).size;
		if (size > imageLimit || size > remaining) throw new Error("Picture limit exceeded.");
		const bytes = Buffer.alloc(size);
		let offset = 0;
		while (offset < size) {
			const { bytesRead } = await file.read(bytes, offset, size - offset, offset);
			if (!bytesRead) throw new Error("The picture changed.");
			offset += bytesRead;
		}
		return bytes;
	} finally {
		await file.close();
	}
}

async function publish(path: string, bytes: Buffer, folder: string) {
	await mkdir(dirname(path), { recursive: true });
	if (resolveRealPathForPolicy(dirname(path)) !== dirname(path)) throw new Error("The destination changed.");
	// A hard link from a private scratch file publishes complete bytes without replacing a racing save.
	// A crash must leave no scratch file in the owner's directory. This private receipt folder
	// is on the same volume as the checkout in ordinary repositories.
	const tmp = join(folder, `.picture-${randomUUID()}`);
	const file = await open(tmp, "wx", 0o666);
	try {
		try {
			await file.writeFile(bytes);
		} finally {
			await file.close();
		}
		await link(tmp, path);
	} finally {
		await unlink(tmp);
	}
}

export async function proposalPictures(
	c: Copy,
	base: Buffer,
	proposed: Buffer,
	policy: PathPolicyOptions,
	otherFiles: readonly string[],
	accepted?: Buffer,
	fingerprints?: Record<string, string>,
	expected?: Record<string, string>,
) {
	const changed = new Set(otherFiles);
	const save = accepted && imageNames(c.root, c.path, accepted.toString());
	const previous = imageNames(c.root, c.path, base.toString());
	const pictures: NonNullable<FileProposal["pictures"]> = [];
	let remaining = totalLimit;
	for (const path of imageNames(c.root, c.path, proposed.toString())) {
		if (!changed.has(path) || previous.has(path) || (save && !save.has(path)) || (expected && !Object.hasOwn(expected, path))) continue;
		const dest = join(c.root, path);
		try {
			assertAllowedNodePath(dest, policy);
			const source = join(c.tree, path);
			const mode = (await lstat(source)).mode;
			const bytes = await readImage(source, remaining, policy);
			remaining -= bytes.length;
			const fingerprint = fingerprints || expected ? `${mode}:${createHash("sha256").update(bytes).digest("hex")}` : "";
			if (expected && expected[path] !== fingerprint) throw new Error("The selected picture changed.");
			if (resolveRealPathForPolicy(dirname(dest)) !== dirname(dest)) throw new Error("The destination changed.");
			const exists = await lstat(dest).catch((e: NodeJS.ErrnoException) => {
				if (e.code !== "ENOENT") throw e;
			});
			if (exists) {
				if (!exists.isFile() || !bytes.equals(await readImage(dest, imageLimit, policy))) throw Object.assign(new Error(), { code: "EEXIST" });
			} else if (save) await publish(dest, bytes, dirname(c.tree));
			if (fingerprints) fingerprints[path] = fingerprint;
			pictures.push({ path });
		} catch (error) {
			const issue =
				(error as NodeJS.ErrnoException).code === "EEXIST" ? "A file already exists there. It will not be replaced." : "This picture could not be copied.";
			pictures.push({ path, issue });
		}
	}
	return pictures;
}
