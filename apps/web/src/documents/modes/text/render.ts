/** Rendering of formulas, diagrams, code, and images, shared by the rich view and the preview. */
import type { DocumentSession } from "@pika/documents";
import { explainLoad, late } from "../../../lib/late";
import { classifyImageSrc } from "../../../lib/safe-image";

const math = late(() => Promise.all([import("katex"), import("katex/dist/katex.min.css")]).then(([katex]) => katex));
const mermaidPart = late(() => import("mermaid"));

export async function renderMath(target: HTMLElement, tex: string, display: boolean): Promise<void> {
	const { default: katex } = await math();
	katex.render(tex, target, { displayMode: display, throwOnError: false, trust: false, maxExpand: 200 });
}

let diagrams = 0;
let queue: Promise<unknown> = Promise.resolve();

/** Mermaid keeps global state, so diagrams are drawn one after the other. Rejects with Mermaid's message. */
export function renderDiagram(source: string, dark: boolean): Promise<string> {
	const job = queue.then(async () => {
		const { default: mermaid } = await mermaidPart();
		mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: dark ? "dark" : "neutral", suppressErrorRendering: true });
		// Mermaid loads each kind of diagram by itself.
		const { svg } = await mermaid.render(`pika-diagram-${++diagrams}`, source).catch(async (error: unknown) => {
			throw await explainLoad(error);
		});
		return svg;
	});
	queue = job.catch(() => undefined);
	return job;
}

export const isDark = (): boolean => document.documentElement.dataset.theme === "dark";

export const ASSET_SCHEME = "asset:";

const DEFINITE_LENGTH = /^\s*(\d+(?:\.\d+)?|\.\d+)\s*(px|cm|mm|in|pt|pc|em|rem|ex|ch|q)?\s*$/i;
const PX_LENGTH = /^\s*(\d+(?:\.\d+)?|\.\d+)\s*(?:px)?\s*$/i;

function positivePx(raw: string | null): number | null {
	if (!raw) return null;
	const match = PX_LENGTH.exec(raw);
	if (!match) return null;
	const n = Number(match[1]);
	return Number.isFinite(n) && n > 0 ? n : null;
}

function isDefiniteLength(raw: string | null): boolean {
	if (!raw) return false;
	const match = DEFINITE_LENGTH.exec(raw);
	return match !== null && Number(match[1]) > 0;
}

/** Intrinsic fallback size for an SVG that omits definite width/height and relies on `viewBox`. */
export function svgViewBoxSize(svg: string): { width?: number; aspect: string } | null {
	const parsed = new DOMParser().parseFromString(svg, "image/svg+xml");
	const root = parsed.documentElement;
	if (!root || root.localName.toLowerCase() !== "svg" || parsed.querySelector("parsererror")) return null;
	const wAttr = root.getAttribute("width");
	const hAttr = root.getAttribute("height");
	const hasW = isDefiniteLength(wAttr);
	const hasH = isDefiniteLength(hAttr);
	if (hasW && hasH) return null;
	const rawBox = root.getAttribute("viewBox")?.trim();
	if (!rawBox) return null;
	const parts = rawBox.split(/[\s,]+/).map(Number);
	if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
	const [, , vbW, vbH] = parts as [number, number, number, number];
	if (vbW <= 0 || vbH <= 0) return null;
	const aspect = `${vbW} / ${vbH}`;
	if (hasW) {
		const w = positivePx(wAttr);
		return w !== null ? { width: w, aspect } : { aspect };
	}
	if (hasH) {
		const h = positivePx(hAttr);
		return h !== null ? { width: (h * vbW) / vbH, aspect } : { width: vbW, aspect };
	}
	return { width: vbW, aspect };
}

/** Shows an image of the document, or says why it is not shown. Pictures on other servers are not loaded, only linked. */
export async function showImage(image: HTMLImageElement, session: DocumentSession, src: string): Promise<string | undefined> {
	image.style.removeProperty("width");
	image.style.removeProperty("aspect-ratio");
	try {
		if (src.startsWith(ASSET_SCHEME)) {
			const id = src.slice(ASSET_SCHEME.length);
			const [url, file] = await Promise.all([session.assets.url(id), session.assets.get?.(id).catch(() => undefined)]);
			image.src = url;
			if (file?.mimeType.toLowerCase().startsWith("image/svg+xml")) {
				const size = svgViewBoxSize(new TextDecoder().decode(file.bytes));
				if (size) {
					if (size.width !== undefined) image.style.width = `${size.width}px`;
					image.style.aspectRatio = size.aspect;
				}
			}
			return undefined;
		}
	} catch (error) {
		return `The image could not be loaded: ${error instanceof Error ? error.message : String(error)}`;
	}
	const kind = classifyImageSrc(src);
	if (kind.kind === "allowed") {
		image.src = kind.src;
		return undefined;
	}
	return kind.kind === "external" ? `Image on another site: ${src}` : "This image address is not allowed";
}
