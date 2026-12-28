import { cpSync, readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";
import { tempWorkspace } from "./support.ts";

const packages = resolve(import.meta.dirname, "../..");
const sourceFile = /\.[cm]?[jt]s$/;

it("ships every workspace import used by the node, including transitive shared source files", async () => {
	const tmp = tempWorkspace();
	try {
		// Mimic the two deployed dependencies and the node's own sources,
		// without installing native dependencies or running the release CLI.
		const stage = join(tmp.dir, "packages");
		const node = join(stage, "pika-node");
		for (const name of ["protocol", "agent-modules"]) {
			cpSync(join(packages, name), join(tmp.dir, "node_modules", "@pika", name), {
				recursive: true,
				filter: (path) => !["tests", "node_modules", ".git"].includes(basename(path)),
			});
		}
		for (const dir of ["src", "bin", "scripts"]) cpSync(join(packages, "pika-node", dir), join(node, dir), { recursive: true });
		const release = await import(pathToFileURL(join(packages, "../scripts/stage-node-workspace.mjs")).href);
		release.stageWorkspaceImports(tmp.dir, resolve(packages, ".."));

		// Resolve from the staged tree, including the generated @pika shims.
		// The scanner includes re-exports, require and literal dynamic imports.
		const missing = new Set<string>();
		const sources = new Set([join(node, "bin", "pika-node")]);
		for (const file of readdirSync(node, { recursive: true, encoding: "utf8" })) {
			if (sourceFile.test(file)) sources.add(join(node, file));
		}
		for (const source of sources) {
			const imports = ts.preProcessFile(readFileSync(source, "utf8"), true, true).importedFiles;
			for (const { fileName } of imports) {
				if (!fileName.startsWith("@pika/") && !fileName.startsWith(".")) continue;
				try {
					const target = createRequire(source).resolve(fileName);
					if (!target.startsWith(tmp.dir + sep)) missing.add(fileName);
					else if (sourceFile.test(target)) sources.add(target);
				} catch {
					missing.add(`${relative(tmp.dir, source)} imports ${fileName}`);
				}
			}
		}
		expect([...missing]).toEqual([]);
	} finally {
		tmp.cleanup();
	}
});
