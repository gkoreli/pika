#!/usr/bin/env node
/**
 * Runs hostile pages in the locked frame of web documents (`public/doc-frame.html`) in a real Chrome, and fails when
 * one of them reaches the app, a server, or the network. It uses the shipped frame, policy, bridge, and annotation.
 *
 * Usage: node apps/web/scripts/doc-frame-check.mjs [with|without] [part/parts]      (PIKA_CHROME names another browser)
 * Both passes take over 5 minutes; the arguments run one of them, or a part of its pages.
 *
 * The second pass leaves out `Connection-Allowlist`, as in a browser that does not know it. There the frame has to
 * notice that, and the page has to be shown without its scripts and with nothing that connects.
 */
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HANDLED_LINK, hostilePages, openFrame, runHostile, runUnguarded, startOutside, UNGUARDED } from "../../desktop/tests/hostile-pages.ts";
import { FRAME_HEADERS } from "../src/documents/modes/web/policy.ts";

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { chromium } = createRequire(path.join(web, "../desktop/package.json"))("playwright");
const frameHtml = fs.readFileSync(path.join(web, "public/doc-frame.html"));
const outside = await startOutside();
const { reached } = outside;

let allowlist = true;
const app = http.createServer((request, response) => {
	response.setHeader("content-type", "text/html; charset=utf-8");
	if (request.url === "/doc-frame.html") {
		for (const [name, value] of Object.entries(FRAME_HEADERS)) if (allowlist || name !== "connection-allowlist") response.setHeader(name, value);
		return response.end(frameHtml);
	}
	if (request.url === "/favicon.ico") return response.end();
	if (request.url !== "/") {
		reached.push(`(app)${request.url}`);
		return response.end("secret");
	}
	response.setHeader("set-cookie", "session=secret");
	response.setHeader("content-security-policy", "default-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'");
	response.end("<!doctype html><title>app</title><body>");
});
await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
const A = `http://127.0.0.1:${app.address().port}`;
const pages = hostilePages(A, outside);
const [pass, share = "1/1"] = process.argv.slice(2);
if (![undefined, "with", "without"].includes(pass)) throw new Error(`Unknown pass ${pass}`);
const [part, parts] = share.split("/").map(Number);
if (!(part >= 1 && part <= parts)) throw new Error(`Unknown part ${share}`);
const passes = [true, false].filter((on) => pass === undefined || on === (pass === "with"));

const browser = await chromium.launch({
	executablePath: process.env.PIKA_CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
});
const inFrame = async (run) => {
	const context = await browser.newContext();
	const page = await context.newPage();
	await page.goto(`${A}/`);
	reached.length = 0;
	const enclosed = await openFrame(page);
	if (enclosed !== allowlist) throw new Error(`the frame says enclosed=${enclosed}, but the header is ${allowlist ? "there" : "missing"}`);
	const result = await run(page, enclosed);
	await context.close();
	return result;
};
let failures = 0;
console.log(`Chromium ${browser.version()}`);
for (allowlist of passes) {
	console.log(allowlist ? "All headers" : "Without Connection-Allowlist: the page is shown without its scripts");
	// The check has to be able to notice something, or silence would prove nothing.
	const alive = await inFrame((page, enclosed) => runHostile(page, { name: "alive", code: `tell("alive")` }, enclosed, reached));
	if (alive.problems.includes("told alive") !== allowlist) throw new Error(allowlist ? "the page did not run" : "a script ran");
	if (!alive.answers) throw new Error("the bridge does not answer");
	for (const hostile of (allowlist ? [...pages, HANDLED_LINK] : pages).filter((_page, index) => index % parts === part - 1)) {
		const { problems } = await inFrame((page, enclosed) => runHostile(page, hostile, enclosed, reached));
		if (problems.length > 0) failures++;
		console.log(`  ${problems.length === 0 ? "ok  " : "FAIL"} ${hostile.name}${problems.length ? `: ${problems.join(", ")}` : ""}`);
	}
	for (const name of UNGUARDED) {
		const { out, crashed } = await inFrame((page) => runUnguarded(page, pages.find((page) => page.name === name), reached));
		// With the header, the browser alone has to hold the page; without it, this shows what the header is for.
		if (allowlist && out.length > 0) failures++;
		console.log(`  ${allowlist ? (out.length ? "FAIL" : "ok  ") : "    "} unguarded ${name}: ${out.join(", ") || "nothing got out"}${crashed ? " (the frame crashed)" : ""}`);
	}
}
await browser.close();
app.close();
outside.close();
console.log(failures ? `${failures} checks failed` : "No hostile page got out");
process.exit(failures ? 1 : 0);
