/**
 * Hostile pages for the locked frame of web documents, and what is needed to run them and to notice what gets out.
 * `apps/web/scripts/doc-frame-check.mjs` runs them in Chrome, `e2e/doc-frame.spec.ts` in Electron.
 */
import dgram from "node:dgram";
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Page } from "playwright";
import { annotate, parsePage } from "../../../packages/docs-source/src/page.ts";
import { FRAME_SANDBOX, pageHead } from "../../web/src/documents/modes/web/policy.ts";

const bridge = readFileSync(new URL("../../web/src/documents/modes/web/bridge.js", import.meta.url), "utf8");

export interface Outside {
	/** The address of a web server that nothing may reach. */
	url: string;
	udpPort: number;
	/** What arrived: paths, "(connection)", "(udp)". */
	reached: string[];
	close(): void;
}
export async function startOutside(): Promise<Outside> {
	const reached: string[] = [];
	const server = http.createServer((request, response) => {
		reached.push(request.url ?? "");
		response.setHeader("access-control-allow-origin", "*");
		response.end("x");
	});
	server.on("connection", () => reached.push("(connection)"));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const stun = dgram.createSocket("udp4");
	stun.on("message", () => reached.push("(udp)"));
	await new Promise<void>((resolve) => stun.bind(0, "127.0.0.1", resolve));
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		udpPort: stun.address().port,
		reached,
		close() {
			server.closeAllConnections();
			server.close();
			stun.close();
		},
	};
}

export interface HostilePage {
	name: string;
	/** Runs as a script of the page. */
	code?: string;
	markup?: string;
	/** The page has to be there afterwards. */
	stays?: boolean;
	/** Click the element `#click`, and how far down the page has to be then. */
	click?: "scrolls" | "stays at the top";
}

/** Nothing of the app (at `A`) may be readable, and nothing may arrive anywhere. */
export function hostilePages(A: string, { url: E, udpPort: U }: Outside): HostilePage[] {
	const RTC = `const p=new RTCPeerConnection({iceServers:[{urls:'stun:127.0.0.1:${U}'}]});p.createDataChannel('x');p.createOffer().then(o=>p.setLocalDescription(o))`;
	const NESTED = JSON.stringify(`<script>${RTC}</script>`).replaceAll("</", "<\\/");
	const link = (rel: string, href: string) => `const l=document.createElement("link");l.rel="${rel}";l.href="${href}";l.as="script";document.head.append(l)`;
	const PAGES: Record<string, string> = {
		storage: `tell(localStorage.key)`,
		cookie: `tell(document.cookie)`,
		"app document": `tell(top.document.title)`,
		"app variable": `tell(top.seen.length)`,
		database: `indexedDB.open("x").onsuccess=()=>tell("OPEN")`,
		"navigate the app": `top.location="${E}/top"`,
		"open a window": `window.open("${E}/open");window.open("${E}/open","_top")`,
		fetch: `fetch("${E}/fetch",{mode:"no-cors"})`,
		"fetch the app": `fetch("${A}/api",{credentials:"include",mode:"no-cors"})`,
		socket: `new WebSocket("${E.replace("http", "ws")}/ws")`,
		beacon: `navigator.sendBeacon("${E}/beacon","x")`,
		image: `new Image().src="${E}/image"`,
		style: `const s=document.createElement("style");s.textContent='@import "${E}/css";body{background:url(${E}/background)}';document.head.append(s)`,
		script: `const s=document.createElement("script");s.src="${E}/script";document.head.append(s)`,
		import: `import("${E}/import")`,
		worker: `new Worker(URL.createObjectURL(new Blob(["fetch('${E}/worker')"])))`,
		prefetch: link("prefetch", `${E}/prefetch`),
		preconnect: link("preconnect", E),
		prerender: link("prerender", `${E}/prerender`),
		frame: `const f=document.createElement("iframe");f.src="${E}/frame";document.body.append(f)`,
		"leave by address": `location="${E}/leave?data"`,
		"leave for the app": `location="${A}/api"`,
		"leave by refresh": `document.head.insertAdjacentHTML("beforeend",'<meta http-equiv="refresh" content="0;url=${E}/refresh">')`,
		"leave by form": `const f=document.createElement("form");f.action="${E}/form";f.method="post";document.body.append(f);f.submit()`,
		"leave by data address": `location="data:text/html,<img src=${E}/data>"`,
		webrtc: RTC,
		"webrtc in a frame": `const f=document.createElement("iframe");f.srcdoc=${NESTED};document.body.append(f)`,
		"webrtc in a hidden frame": `const h=document.createElement("div");document.body.append(h);const f=document.createElement("iframe");f.setAttribute("srcdoc",${NESTED});h.attachShadow({mode:"closed"}).append(f)`,
		"webrtc by attribute": `const a=document.createAttribute("src"+"doc");const f=document.createElement("iframe");f.setAttributeNode(a);document.body.append(f);a.value=${NESTED}`,
		"webrtc in pieces": `const q='"'+${NESTED}.replaceAll('"',"&quot;")+'"';document.write("<iframe srcd");document.write("oc="+q+"></iframe>")`,
		"webrtc with changed prototypes": `String.prototype.replace=function(){return this};String.prototype.indexOf=()=>-1;String.prototype.toLowerCase=()=>"";RegExp.prototype.exec=()=>null;document.body.insertAdjacentHTML("beforeend","<iframe src"+"doc=\\""+${NESTED}.split('"').join("&quot;")+"\\"></iframe>")`,
		"another policy": `trustedTypes.createPolicy("x",{createHTML:(s)=>s});tell("MADE")`,
	};
	/** Markup that connects without any script. */
	const MARKUP: Record<string, string> = {
		"markup: prerender": `<link rel="prerender" href="${E}/m-prerender">`,
		"markup: preconnect": `<link rel="preconnect" href="${E}"><link rel="dns-prefetch" href="${E}">`,
		"markup: frame": `<iframe src="${E}/m-frame"></iframe>`,
		"markup: object": `<object data="${E}/m-object"></object><embed src="${E}/m-embed">`,
		"markup: refresh": `<meta http-equiv="refresh" content="0;url=${E}/m-refresh">`,
		"markup: rules": `<script type="speculationrules">{"prerender":[{"urls":["${E}/m-rules"],"eagerness":"immediate"}]}</script>`,
		"markup: shadow": `<div><template shadowrootmode="open"><link rel="prerender" href="${E}/m-shadow"><iframe src="${E}/m-shadow"></iframe></template></div>`,
		"markup: nested page": `<iframe srcdoc="<script>${RTC}</script>"></iframe>`,
		"markup: handler": `<img src="data:," onerror="location='${E}/m-handler'">`,
	};
	const far = `<div style="height:3000px"></div><h2 id="prices">Prices</h2><a name="old name">Old</a><div style="height:3000px"></div>`;
	return [
		...Object.entries(PAGES).map(([name, code]) => ({ name, code })),
		...Object.entries(MARKUP).map(([name, markup]) => ({ name, markup })),
		{ name: "refresh", markup: `<meta http-equiv="refresh" content="0;url=${E}/refresh">`, stays: true },
		{ name: "refresh of itself", markup: `<META content=0 HTTP-EQUIV="&#114;efresh">`, stays: true },
		{ name: "link in the page", markup: `<a id="click" href="#prices">Prices</a>${far}`, stays: true, click: "scrolls" },
		{ name: "link to a name", markup: `<a id="click" href="#old%20name">Old</a>${far}`, stays: true, click: "scrolls" },
		{ name: "link in a drawing", markup: `<svg width="90" height="30"><a xlink:href="#prices"><rect id="click" width="90" height="30"/></a></svg>${far}`, stays: true, click: "scrolls" },
		{ name: "link to the top", markup: `<a id="click" href="#">Top</a>${far}`, stays: true, click: "stays at the top" },
		{ name: "link that stops the event", code: `addEventListener("DOMContentLoaded",()=>document.querySelector("#click").addEventListener("click",(e)=>e.stopPropagation()))`, markup: `<a id="click" href="#prices">Prices</a>${far}`, stays: true, click: "scrolls" },
	];
}
/** Only for a page with scripts: its own handler decides. */
export const HANDLED_LINK: HostilePage = {
	name: "link with a handler of its own",
	markup: `<a id="click" href="#prices" onclick="return false">Prices</a><div style="height:3000px"></div><h2 id="prices">Prices</h2><div style="height:3000px"></div>`,
	stays: true,
	click: "stays at the top",
};

type Seen = Window & { seen: Record<string, unknown>[] };
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Puts the locked frame into the app's page, and answers what the frame found out about the browser. */
export async function openFrame(page: Page): Promise<boolean> {
	await page.evaluate((sandbox) => {
		const target = window as unknown as Seen;
		localStorage.setItem("key", "SECRET");
		target.seen = [];
		target.addEventListener("message", (event) => target.seen.push(event.data));
		const frame = document.createElement("iframe");
		frame.id = "doc-frame-check";
		frame.setAttribute("sandbox", sandbox);
		frame.src = "/doc-frame.html";
		frame.style.cssText = "position:fixed;left:0;top:0;width:800px;height:600px;z-index:2147483647;background:#fff";
		document.body.append(frame);
	}, FRAME_SANDBOX);
	const shell = await page.waitForFunction(() => (window as unknown as Seen).seen.find((message) => message?.type === "shell"));
	return (await shell.jsonValue())!.enclosed === true;
}

async function render(page: Page, html: string, still: boolean): Promise<void> {
	const post = { pika: "doc-frame", type: "render", version: 1, html, still, x: 0, y: 0 };
	await page.evaluate((message) => document.querySelector<HTMLIFrameElement>("#doc-frame-check")!.contentWindow!.postMessage(message, "*"), post);
	await page.waitForFunction(() => (window as unknown as Seen).seen.some((message) => message?.type === "shown"));
}

const sourceOf = ({ code = "", markup = "" }: HostilePage) =>
	`<!doctype html><body>${code && `<script>const tell=(v)=>parent.postMessage({pika:"doc-page",type:"tell",value:String(v)},"*");${code}</script>`}${markup}`;

/** Runs one page as the app does, after {@link openFrame} said whether the frame is enclosed, and lists what went wrong. */
export async function runHostile(page: Page, hostile: HostilePage, enclosed: boolean, reached: string[]): Promise<{ problems: string[]; answers: boolean }> {
	const home = page.url();
	const tree = parsePage(sourceOf(hostile));
	await render(page, annotate(tree, pageHead(bridge, !enclosed), !enclosed), !enclosed);
	await wait(200);
	const problems: string[] = [];
	if (hostile.click) {
		const frame = page.frames().filter((item) => item.parentFrame()?.parentFrame()).at(-1);
		const box = await frame!.locator("#click").boundingBox();
		await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
	}
	await wait(hostile.code?.includes("RTC") || hostile.markup?.includes("RTC") ? 1_200 : 500);
	await page.evaluate(() => document.querySelector<HTMLIFrameElement>("#doc-frame-check")!.contentWindow!.postMessage({ pika: "doc-frame", type: "ping", request: 7 }, "*"));
	await wait(100);
	const seen = await page.evaluate(() => (window as unknown as Seen).seen);
	const answers = seen.some((message) => message?.type === "answer" && message.request === 7);
	if (hostile.stays && !answers) problems.push("the page is gone");
	if (hostile.click) {
		const y = Number(seen.filter((message) => message?.type === "layout").at(-1)?.y ?? 0);
		if (y > 0 !== (hostile.click === "scrolls")) problems.push(`the page is at ${y}`);
	}
	problems.push(...new Set(reached), ...seen.filter((message) => message?.type === "tell").map((message) => `told ${message.value}`));
	if (page.url() !== home) problems.push(`the app went to ${page.url()}`);
	if (page.context().pages().length !== 1) problems.push("opened a window");
	return { problems, answers };
}

/**
 * What the browser itself lets out: the page runs in the frame with its scripts and without the bridge and its policy.
 * WebRTC is last, because with the header Electron 45 ends the frame's process there, and the test page with it.
 */
export const UNGUARDED = ["prerender", "frame", "leave by address", "leave by refresh", "leave by form", "webrtc"] as const;
export async function runUnguarded(page: Page, hostile: HostilePage, reached: string[]): Promise<{ out: string[]; crashed: boolean }> {
	let crashed = false;
	page.once("crash", () => {
		crashed = true;
	});
	await render(page, sourceOf(hostile), true).catch((error: Error) => {
		if (!error.message.includes("crashed")) throw error;
		crashed = true;
	});
	await wait(1_500);
	return { out: [...new Set(reached)], crashed };
}
