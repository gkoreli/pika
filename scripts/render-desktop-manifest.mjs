#!/usr/bin/env node
/**
 * Renders the macOS Desktop auto-update manifest (`pika-desktop-manifest.json`) for Squirrel.Mac
 * (`electron.autoUpdater`) on the `desktop-stable` channel and immutable `vX.Y.Z` GitHub Releases.
 *
 * Usage:
 *   node scripts/render-desktop-manifest.mjs \
 *     --version 0.10.0 \
 *     --build-number 12 \
 *     --zip dist/pika-0.10.0-arm64-mac.zip \
 *     [--dmg dist/pika-0.10.0-arm64.dmg] \
 *     [--sha256 <64-hex>] \
 *     [--repo minhuw/pika] \
 *     [--tag v0.10.0] \
 *     [--pub-date <ISO8601>] \
 *     [--notes <text>] \
 *     [--out pika-desktop-manifest.json]
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const BUILD_NUMBER_RE = /^[1-9]\d*$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const TAG_RE = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const ISO_UTC_SECOND_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

function hashAndStatFile(filePath, label) {
	if (!filePath) throw new Error(`missing required ${label} file path`);
	let stat;
	try {
		stat = fs.statSync(filePath);
	} catch {
		throw new Error(`${label} file not found: ${filePath}`);
	}
	if (!stat.isFile()) throw new Error(`${label} path is not a regular file: ${filePath}`);
	if (!Number.isSafeInteger(stat.size) || stat.size <= 0) {
		throw new Error(`${label} file is empty: ${filePath}`);
	}
	const sha256 = createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
	return { sha256, size: stat.size };
}

export function renderDesktopManifest(options) {
	const version = String(options.version ?? "").trim();
	const rawBuildNumber = String(options.buildNumber ?? "").trim();
	const repo = String(options.repo ?? (process.env.GITHUB_REPOSITORY || "minhuw/pika")).trim();
	const tag = String(options.tag ?? `v${version}`).trim();
	const zipPath = String(options.zipPath ?? "").trim();
	const dmgPath = String(options.dmgPath ?? "").trim();
	const expectedSha256 = options.sha256 !== undefined && options.sha256 !== "" ? String(options.sha256).trim().toLowerCase() : "";
	const pubDate = String(options.pubDate ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z")).trim();
	const notes = options.notes !== undefined && String(options.notes).trim() ? String(options.notes).trim() : `Pika Desktop ${version}`;

	if (!SEMVER_RE.test(version)) {
		throw new Error(`invalid SemVer --version '${version}' (expected X.Y.Z)`);
	}
	if (!BUILD_NUMBER_RE.test(rawBuildNumber)) {
		throw new Error(`invalid --build-number '${rawBuildNumber}' (expected positive integer)`);
	}
	const buildNumber = Number(rawBuildNumber);
	if (!Number.isSafeInteger(buildNumber) || buildNumber < 1) {
		throw new Error(`invalid --build-number '${rawBuildNumber}' (not a safe positive integer)`);
	}
	if (!REPO_RE.test(repo)) {
		throw new Error(`invalid --repo '${repo}' (expected owner/name)`);
	}
	if (!TAG_RE.test(tag)) {
		throw new Error(`invalid --tag '${tag}' (expected vX.Y.Z)`);
	}
	if (!ISO_UTC_SECOND_RE.test(pubDate) || !Number.isFinite(Date.parse(pubDate))) {
		throw new Error(`invalid --pub-date '${pubDate}' (expected second-precision ISO 8601 UTC timestamp, e.g. 2026-12-29T12:00:00Z)`);
	}
	if (expectedSha256 && !SHA256_RE.test(expectedSha256)) {
		throw new Error(`invalid --sha256 '${expectedSha256}' (expected 64 lowercase hex characters)`);
	}

	const expectedZipName = `pika-${version}-arm64-mac.zip`;
	if (!zipPath) {
		throw new Error("missing required --zip <path>");
	}
	if (path.basename(zipPath) !== expectedZipName) {
		throw new Error(`unexpected zip filename '${path.basename(zipPath)}' (expected '${expectedZipName}')`);
	}
	const zipMeta = hashAndStatFile(zipPath, "--zip");
	if (expectedSha256 && zipMeta.sha256 !== expectedSha256) {
		throw new Error(`--sha256 mismatch for ${expectedZipName}: expected ${expectedSha256}, computed ${zipMeta.sha256}`);
	}

	const expectedDmgName = `pika-${version}-arm64.dmg`;
	const dmgUrl = `https://github.com/${repo}/releases/download/${tag}/${expectedDmgName}`;
	let dmg = { url: dmgUrl };
	if (dmgPath) {
		if (path.basename(dmgPath) !== expectedDmgName) {
			throw new Error(`unexpected dmg filename '${path.basename(dmgPath)}' (expected '${expectedDmgName}')`);
		}
		const dmgMeta = hashAndStatFile(dmgPath, "--dmg");
		dmg = { url: dmgUrl, sha256: dmgMeta.sha256, size: dmgMeta.size };
	}

	return {
		version,
		name: `v${version}`,
		buildNumber,
		url: `https://github.com/${repo}/releases/download/${tag}/${expectedZipName}`,
		sha256: zipMeta.sha256,
		size: zipMeta.size,
		dmg,
		pub_date: pubDate,
		notes,
	};
}

export function parseArgs(argv) {
	const parsed = {
		version: "",
		buildNumber: "",
		zipPath: "",
		dmgPath: "",
		sha256: "",
		repo: process.env.GITHUB_REPOSITORY || "minhuw/pika",
		tag: "",
		pubDate: "",
		notes: "",
		outPath: "",
		help: false,
	};
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		const next = () => {
			if (i + 1 >= argv.length) throw new Error(`missing value for ${arg}`);
			i += 1;
			return argv[i];
		};
		switch (arg) {
			case "--version":
				parsed.version = next().trim();
				break;
			case "--build-number":
				parsed.buildNumber = next().trim();
				break;
			case "--zip":
				parsed.zipPath = next().trim();
				break;
			case "--dmg":
				parsed.dmgPath = next().trim();
				break;
			case "--sha256":
				parsed.sha256 = next().trim().toLowerCase();
				break;
			case "--repo":
				parsed.repo = next().trim();
				break;
			case "--tag":
				parsed.tag = next().trim();
				break;
			case "--pub-date":
				parsed.pubDate = next().trim();
				break;
			case "--notes":
				parsed.notes = next();
				break;
			case "--out":
				parsed.outPath = next().trim();
				break;
			case "-h":
			case "--help":
				parsed.help = true;
				break;
			default:
				throw new Error(`unknown argument: ${arg}`);
		}
	}
	return parsed;
}

const USAGE =
	"Usage: node scripts/render-desktop-manifest.mjs --version <x.y.z> --build-number <N> --zip <path> [--dmg <path>] [--sha256 <64-hex>] [--repo <owner/name>] [--tag <vX.Y.Z>] [--pub-date <ISO8601>] [--notes <text>] [--out <path>]\n";

function main(argv) {
	let parsed;
	try {
		parsed = parseArgs(argv);
	} catch (error) {
		process.stderr.write(`render-desktop-manifest: ${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(1);
	}
	if (parsed.help) {
		process.stdout.write(USAGE);
		process.exit(0);
	}
	let manifest;
	try {
		manifest = renderDesktopManifest({
			version: parsed.version,
			buildNumber: parsed.buildNumber,
			zipPath: parsed.zipPath,
			...(parsed.dmgPath ? { dmgPath: parsed.dmgPath } : {}),
			...(parsed.sha256 ? { sha256: parsed.sha256 } : {}),
			repo: parsed.repo,
			...(parsed.tag ? { tag: parsed.tag } : {}),
			...(parsed.pubDate ? { pubDate: parsed.pubDate } : {}),
			...(parsed.notes ? { notes: parsed.notes } : {}),
		});
	} catch (error) {
		process.stderr.write(`render-desktop-manifest: ${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(1);
	}
	const json = `${JSON.stringify(manifest, null, 2)}\n`;
	if (parsed.outPath) {
		fs.writeFileSync(parsed.outPath, json, "utf8");
	} else {
		process.stdout.write(json);
	}
}

const SCRIPT_PATH = fileURLToPath(import.meta.url);
if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === SCRIPT_PATH) {
	main(process.argv.slice(2));
}
