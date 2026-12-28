/**
 * Writes src/render/icons.ts: the icons of figures as plain paths, picked from two packages.
 *
 *   node scripts/icons.mjs <folder of lucide-react> <folder of simple-icons>
 *
 * It is run by hand when the list changes. Logos that Simple Icons lists under a licence of their own are refused.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [lucide, simple] = process.argv.slice(2);
if (!lucide || !simple) throw new Error("Usage: node scripts/icons.mjs <lucide-react> <simple-icons>");

const GENERAL =
	"server database hard-drive cpu memory-stick router network wifi cloud cloud-upload cloud-download globe monitor laptop smartphone tablet printer camera user users user-check building house factory lock lock-open key shield shield-check bug eye search settings wrench cog terminal code braces file file-text file-code files folder folder-open archive package box boxes layers table chart-line chart-column chart-pie activity gauge clock calendar timer refresh-cw repeat shuffle git-branch git-merge workflow share-2 link mail message-square message-circle bell phone send inbox download upload trash plus minus check x circle-check circle-x triangle-exclamation-point info circle-question-mark star heart flag bookmark tag map map-pin compass bot brain sparkles zap lightbulb flask-conical microscope atom dna book book-open graduation-cap pen image video eighth-notes mic volume-2 play pause credit-card shopping-cart truck plane car rocket leaf sun moon thermometer battery plug radio satellite antenna power funnel funnel scale puzzle hand mouse-pointer keyboard container webhook square-function sigma binary".split(
		" ",
	);
const LOGOS =
	"cloudflare cloudflareworkers docker kubernetes postgresql sqlite mysql redis mongodb github gitlab linux apple googlechrome python typescript react nodedotjs go nginx googlecloud huggingface pytorch nvidia ollama anthropic claude terraform grafana prometheus elasticsearch rabbitmq graphql electron latex webassembly".split(
		" ",
	);

const num = (value) => String(Math.round(Number(value) * 1000) / 1000);
function toPath(tag, a) {
	const [x, y, w, h] = [a.x ?? 0, a.y ?? 0, a.width, a.height].map(Number);
	switch (tag) {
		case "path":
			return a.d;
		case "line":
			return `M${num(a.x1)} ${num(a.y1)}L${num(a.x2)} ${num(a.y2)}`;
		case "polyline":
		case "polygon":
			return `M${a.points
				.trim()
				.split(/[\s,]+/)
				.map(num)
				.join(" ")}${tag === "polygon" ? "Z" : ""}`;
		case "circle":
		case "ellipse": {
			const [cx, cy, rx, ry] = [a.cx, a.cy, a.r ?? a.rx, a.r ?? a.ry].map(Number);
			return `M${num(cx - rx)} ${num(cy)}a${num(rx)} ${num(ry)} 0 1 1 ${num(2 * rx)} 0a${num(rx)} ${num(ry)} 0 1 1 ${num(-2 * rx)} 0Z`;
		}
		case "rect": {
			const r = Math.min(Number(a.rx ?? a.ry ?? 0), w / 2, h / 2);
			const arc = (dx, dy) => (r === 0 ? "" : `a${num(r)} ${num(r)} 0 0 1 ${num(dx)} ${num(dy)}`);
			return `M${num(x + r)} ${num(y)}h${num(w - 2 * r)}${arc(r, r)}v${num(h - 2 * r)}${arc(-r, r)}h${num(2 * r - w)}${arc(-r, -r)}v${num(2 * r - h)}${arc(r, -r)}Z`;
		}
		default:
			throw new Error(`<${tag}> has no counterpart here`);
	}
}

const icons = {};
const absent = [];
for (const name of GENERAL) {
	const { __iconData } = await import(pathToFileURL(path.join(lucide, "dist/esm/icons", `${name}.mjs`)).href);
	if (!__iconData) {
		absent.push(name);
		continue;
	}
	icons[name] = { paths: __iconData.node.map(([tag, attrs]) => toPath(tag, attrs)), filled: false };
}
if (absent.length > 0) throw new Error(`Lucide has these only under another name: ${absent.join(", ")}`);
const own = new Set(
	JSON.parse(readFileSync(path.join(simple, "data/simple-icons.json"), "utf8")).flatMap((entry) => (entry.license ? [entry.title] : [])),
);
for (const slug of LOGOS) {
	const source = readFileSync(path.join(simple, "icons", `${slug}.svg`), "utf8");
	const title = /<title>([^<]*)<\/title>/.exec(source)[1];
	if (own.has(title)) throw new Error(`The logo of ${title} has a licence of its own`);
	icons[
		`logo-${slug.replace("dotjs", "").replace("cloudflareworkers", "cloudflare-workers").replace("googlecloud", "google-cloud").replace("googlechrome", "chrome")}`
	] = {
		paths: [...source.matchAll(/ d="([^"]+)"/g)].map(([, d]) => d),
		filled: true,
	};
}
const version = (folder) => JSON.parse(readFileSync(path.join(folder, "package.json"), "utf8")).version;
const notice = readFileSync(path.join(lucide, "LICENSE"), "utf8")
	.trim()
	.split("\n")
	.map((line) => ` * ${line}`.trimEnd())
	.join("\n");
const target = path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/render/icons.ts");
writeFileSync(
	target,
	`/*!
 * Icons of figures, on a field of 24 x 24. Written by scripts/icons.mjs; do not edit.
 *
 * Names that start with "logo-" are from Simple Icons ${version(simple)}, CC0-1.0. Logos remain trademarks of their owners.
 * All others are from Lucide ${version(lucide)}, under this licence:
 *
${notice}
 */
export interface Icon {
	paths: readonly string[];
	/** Drawn as a surface, and not as lines. */
	filled: boolean;
}

export const ICONS: Readonly<Record<string, Icon>> = ${JSON.stringify(icons)};

export const ICON_NAMES: readonly string[] = Object.keys(ICONS);
`,
);
console.log(`${Object.keys(icons).length} icons`);
