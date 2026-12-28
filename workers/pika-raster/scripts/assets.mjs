/**
 * Prepares what the Worker is built from. Wrangler runs it before every build.
 *
 * Fonts: copies the fonts out of their npm packages into `fonts/`, which wrangler uploads as static assets, and writes
 * `src/fonts.json`, which says what characters each file has. The Worker imports the index, so that a build without the
 * fonts fails instead of drawing gaps.
 *
 * Engine: writes `src/engine.wasm`, CanvasKit with 16 MiB of memory at the start. The original asks for 128 MiB, which is
 * all that a Worker may use. It needs 2 MiB for its own data and grows when a picture needs more.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, "..", "fonts");
const require = createRequire(import.meta.url);

/** Fonts with the widths of the ones a document names, and one for Chinese. All are under the SIL Open Font License 1.1. */
const FAMILIES = [
	{ family: "arial", name: "arimo", italic: true },
	{ family: "georgia", name: "gelasio", italic: true },
	{ family: "courier-new", name: "cousine", italic: true },
	{ family: "fallback", name: "noto-sans-sc", italic: false },
	// Its style sheet names only the Latin letters, though the file has all signs of maths.
	{
		family: "fallback",
		name: "noto-sans-math",
		italic: false,
		weights: [400],
		ranges: "U+2032-2037, U+2100-22FF, U+2308-230B, U+27C0-27EF, U+2900-2AFF",
	},
];

/** Writes only what is new, because `wrangler dev` builds again whenever something in `src` is written. */
function write(name, content) {
	const target = path.join(here, "..", "src", name);
	if (!existsSync(target) || !readFileSync(target).equals(Buffer.from(content))) writeFileSync(target, content);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const index = [];
for (const { family, name, italic, weights = [400, 700], ranges: own } of FAMILIES) {
	const root = path.dirname(require.resolve(`@fontsource/${name}/package.json`));
	copyFileSync(path.join(root, "LICENSE"), path.join(out, `LICENSE-${name}.txt`));
	for (const weight of weights)
		for (const slanted of italic ? [false, true] : [false]) {
			const css = readFileSync(path.join(root, `${weight}${slanted ? "-italic" : ""}.css`), "utf8");
			const faces = [...css.matchAll(/@font-face\s*\{([^}]*)\}/g)].map(([, body]) => body);
			if (faces.length === 0) throw new Error(`No faces in ${name} ${weight}`);
			for (const body of faces) {
				const file = body.match(/url\(\.\/files\/([^)]+\.woff2)\)/)?.[1];
				const ranges = own ?? body.match(/unicode-range:\s*([^;]+)/)?.[1];
				if (!file || !ranges) throw new Error(`A face of ${name} has no WOFF2 file or no range`);
				const source = path.join(root, "files", file);
				if (!existsSync(source)) throw new Error(`Missing ${source}`);
				copyFileSync(source, path.join(out, file));
				index.push({
					family,
					weight,
					italic: slanted,
					file,
					ranges: ranges.split(",").map((range) => {
						const [low, high] = range
							.trim()
							.replace(/^U\+/i, "")
							.split("-")
							.map((value) => Number.parseInt(value, 16));
						return [low, high ?? low];
					}),
				});
			}
		}
}
write("fonts.json", JSON.stringify(index));

/** Changes the first number of the memory section, and nothing else. */
function withMemory(source, pages) {
	const wasm = Buffer.from(source);
	let at = 8;
	const number = () => {
		let value = 0;
		for (let shift = 0; ; shift += 7) {
			const byte = wasm[at++];
			value |= (byte & 127) << shift;
			if (byte < 128) return value >>> 0;
		}
	};
	while (at < wasm.length) {
		const id = wasm[at++];
		const end = number() + at;
		if (id !== 5) {
			at = end;
			continue;
		}
		const [count, flags] = [number(), wasm[at++]];
		const place = at;
		const before = number();
		// Two bytes before and after, so that no length in the file changes.
		if (count !== 1 || (flags & 1) !== 1 || before !== 2048 || at - place !== 2 || pages < 128 || pages > 16383)
			throw new Error("The memory of canvaskit.wasm is not declared as expected. Look at the new version before changing this");
		wasm[place] = (pages & 127) | 128;
		wasm[place + 1] = pages >> 7;
		if (!WebAssembly.validate(wasm)) throw new Error("The changed canvaskit.wasm is not valid");
		return wasm;
	}
	throw new Error("canvaskit.wasm has no memory section");
}
const engine = require.resolve("canvaskit-wasm/bin/canvaskit.wasm");
write("engine.wasm", withMemory(readFileSync(engine), 256));
console.log(`${index.length} font files, engine ready`);
