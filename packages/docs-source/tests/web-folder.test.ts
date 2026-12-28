import { parse } from "parse5";
import { describe, expect, it } from "vitest";
import { annotate, bundleWebFolderHtml, parsePage, resolveInsideWebFolder, withoutConnections } from "../src/index.ts";

const bytes = (s: string) => new TextEncoder().encode(s);

describe("resolveInsideWebFolder", () => {
	it("resolves safe relative references, strips query/hash, percent-decodes, and rejects escapes/external/inline/anchor", () => {
		expect(resolveInsideWebFolder("index.html", "styles.css")).toEqual({ ok: true, path: "styles.css" });
		expect(resolveInsideWebFolder("index.html", "./css/main.css?v=2#top")).toEqual({ ok: true, path: "css/main.css" });
		expect(resolveInsideWebFolder("css/main.css", "../img/logo.png")).toEqual({ ok: true, path: "img/logo.png" });
		expect(resolveInsideWebFolder("index.html", "中文/样式.css")).toEqual({ ok: true, path: "中文/样式.css" });
		expect(resolveInsideWebFolder("index.html", "%E4%B8%AD%E6%96%87/pic.png")).toEqual({ ok: true, path: "中文/pic.png" });

		// Anchors & inline schemes
		expect(resolveInsideWebFolder("index.html", "")).toMatchObject({ ok: false, kind: "anchor" });
		expect(resolveInsideWebFolder("index.html", "#section-1")).toMatchObject({ ok: false, kind: "anchor" });
		expect(resolveInsideWebFolder("index.html", "data:image/png;base64,AA==")).toMatchObject({ ok: false, kind: "inline" });
		expect(resolveInsideWebFolder("index.html", "blob:null/123")).toMatchObject({ ok: false, kind: "inline" });

		// External schemes
		for (const ext of ["https://cdn.example.com/app.js", "http://example.com/a.css", "//cdn.example.com/x.png", "mailto:a@b.c"]) {
			expect(resolveInsideWebFolder("index.html", ext), ext).toMatchObject({ ok: false, kind: "external" });
		}

		// Outside folder / traversal / backslash / file:
		for (const bad of [
			"../secret.css",
			"css/../../secret.css",
			"%2e%2e/secret.css",
			"/etc/passwd",
			"file:///etc/passwd",
			"css\\main.css",
			"a\0b.png",
		]) {
			expect(resolveInsideWebFolder("index.html", bad), bad).toMatchObject({ ok: false, kind: "outside" });
		}

		// Forbidden dot-segments (.env, %2eenv, .git, .hidden) and node_modules
		for (const forbidden of [
			".env",
			"%2eenv",
			".git/config",
			"sub/.git/HEAD",
			".hidden/a.css",
			"node_modules/pkg/a.js",
		]) {
			expect(resolveInsideWebFolder("index.html", forbidden), forbidden).toMatchObject({ ok: false, kind: "forbidden" });
		}
	});
});

describe("bundleWebFolderHtml", () => {
	it("inlines stylesheets, recursive @import, CSS url(), classic scripts, images, video poster, srcset, icon, and inline style url()", async () => {
		const rawHtml = `<!doctype html>
<html>
<head>
  <link rel="icon" href="img/favicon.ico">
  <link rel="stylesheet" href="css/main.css" media="screen">
  <style>
    /* url(ignored.png) */
    .inline { background: url('img/bg.png'); }
  </style>
</head>
<body>
  <h1 style="background-image: url(img/bg.png)">Hi</h1>
  <img src="img/logo.png" srcset="img/logo.png 1x, img/logo-2x.png 2x">
  <video poster="img/poster.jpg"><source src="media/clip.mp4"></video>
  <script src="js/app.js" defer></script>
</body>
</html>`;
		const annotated = annotate(parsePage(rawHtml), "", false);
		const texts = new Map<string, string>([
			["css/main.css", '/* @import "https://ignored.test/x.css"; */\n@import "sub/theme.css";\nbody { color: red; }'],
			["css/sub/theme.css", '@font-face { src: url("../../fonts/inter.woff2"); }\n/* </style> escape test */'],
			["js/app.js", 'console.log("ok </script>");'],
		]);
		const bins = new Map<string, { bytes: Uint8Array; mimeType: string }>([
			["img/favicon.ico", { bytes: bytes("ICO"), mimeType: "image/x-icon" }],
			["img/bg.png", { bytes: bytes("BG"), mimeType: "image/png" }],
			["img/logo.png", { bytes: bytes("LOGO1"), mimeType: "image/png" }],
			["img/logo-2x.png", { bytes: bytes("LOGO2"), mimeType: "image/png" }],
			["img/poster.jpg", { bytes: bytes("POSTER"), mimeType: "image/jpeg" }],
			["media/clip.mp4", { bytes: bytes("MP4"), mimeType: "video/mp4" }],
			["fonts/inter.woff2", { bytes: bytes("WOFF2"), mimeType: "font/woff2" }],
		]);

		const res = await bundleWebFolderHtml({
			html: annotated,
			entryPath: "index.html",
			still: false,
			texts,
			readBinary: async (p) => bins.get(p),
		});

		expect(res.warnings).toEqual([]);
		expect(res.html).toContain('<style data-pika-inlined="css/main.css" media="screen">');
		expect(res.html).toContain("data:font/woff2;base64,");
		expect(res.html).toContain("<\\/style>");
		expect(res.html).toContain('data-pika-id="');
		expect(res.html).toContain("data:image/png;base64,");
		expect(res.html).toContain("data:image/jpeg;base64,");
		expect(res.html).toContain("data:video/mp4;base64,");
		expect(res.html).toContain("data:image/x-icon;base64,");
		expect(res.html).toContain('console.log("ok <\\/script>");');
		expect(res.html).toContain("defer>");
		expect(res.html).not.toContain('src="js/app.js"');
	});

	it("does not inline scripts when still === true, while still inlining CSS and images safely with withoutConnections", async () => {
		const rawHtml = `<!doctype html><html><head><link rel="stylesheet" href="a.css"></head><body><img src="pic.png"><script src="app.js"></script></body></html>`;
		const annotated = annotate(parsePage(rawHtml), "", false);
		const texts = new Map([
			["a.css", "body { background: blue; }"],
			["app.js", "window.RAN = true;"],
		]);
		const res = await bundleWebFolderHtml({
			html: annotated,
			entryPath: "index.html",
			still: true,
			texts,
			readBinary: async (p) => (p === "pic.png" ? { bytes: bytes("PNG"), mimeType: "image/png" } : undefined),
		});
		expect(res.warnings).toEqual([]);
		expect(res.html).toContain('<style data-pika-inlined="a.css">body { background: blue; }</style>');
		expect(res.html).toContain("data:image/png;base64,");
		expect(res.html).not.toContain("window.RAN");
		const stripped = withoutConnections(res.html);
		expect(stripped).toContain("<style data-pika-inlined=");
		expect(stripped).toContain("data:image/png;base64,");
		expect(stripped).not.toContain("<script");
	});

	it("warns visibly on external URLs, outside-folder paths, ES modules, missing files, circular CSS @import, and size limits", async () => {
		const rawHtml = `<!doctype html>
<html>
<head>
  <link rel="stylesheet" href="https://cdn.example.com/style.css">
  <link rel="stylesheet" href="../secret.css">
  <link rel="stylesheet" href="missing.css">
  <link rel="stylesheet" href="cycle-a.css">
</head>
<body>
  <img src="https://cdn.example.com/pic.png">
  <img src="../outside.png">
  <img src="huge.png">
  <img src="missing.png">
  <script type="module" src="mod.js"></script>
  <script src="https://cdn.example.com/lib.js"></script>
  <script src="../evil.js"></script>
  <script src="esm-classic.js"></script>
</body>
</html>`;
		const texts = new Map([
			["cycle-a.css", '@import "cycle-b.css";'],
			["cycle-b.css", '@import "cycle-a.css";'],
			["esm-classic.js", 'import { x } from "./other.js";\nconsole.log(x);'],
		]);
		const res = await bundleWebFolderHtml({
			html: rawHtml,
			entryPath: "index.html",
			still: false,
			texts,
			readBinary: async (p) => (p === "huge.png" ? { bytes: new Uint8Array(200), mimeType: "image/png" } : undefined),
			maxAssetBytes: 100,
			maxTotalBytes: 250,
		});

		const msgs = res.warnings.map((w) => w.message);
		expect(msgs).toEqual(
			expect.arrayContaining([
				expect.stringContaining("External stylesheet https://cdn.example.com/style.css"),
				expect.stringContaining("../secret.css is outside this folder"),
				expect.stringContaining("Stylesheet missing.css was not found"),
				expect.stringContaining("Circular stylesheet @import"),
				expect.stringContaining("External asset https://cdn.example.com/pic.png"),
				expect.stringContaining("../outside.png is outside this folder"),
				expect.stringContaining("Asset huge.png is larger than"),
				expect.stringContaining("Asset missing.png was not found"),
				expect.stringContaining("ES module script (mod.js) is not supported"),
				expect.stringContaining("External script https://cdn.example.com/lib.js"),
				expect.stringContaining("../evil.js is outside this folder"),
				expect.stringContaining("esm-classic.js uses ES module imports/exports"),
			]),
		);
		expect(res.html).not.toContain("https://cdn.example.com/style.css");
		expect(res.html).not.toContain("../secret.css");
		expect(res.html).not.toContain("https://cdn.example.com/lib.js");
		expect(res.html).not.toContain("mod.js");
	});

	it("enforces web-page allowlist, rejects dotfiles & disallowed extensions, and reports rejected reasons (>512 KiB, outside symlinks, cap)", async () => {
		const rawHtml = `<!doctype html>
<html>
<head>
  <link rel="stylesheet" href=".hidden/a.css">
  <link rel="stylesheet" href="notes.txt">
  <link rel="stylesheet" href="big.css">
  <link rel="stylesheet" href="outside.css">
</head>
<body>
  <img src=".env">
  <img src="%2eenv">
  <img src=".git/config">
  <img src="key.pem">
  <img src="symlink-out.png">
  <script src="lib.min.js"></script>
  <script src="notes.txt"></script>
</body>
</html>`;
		const rejected = new Map<string, string>([
			["big.css", "is larger than 512 KiB and cannot be inlined"],
			["lib.min.js", "is larger than 512 KiB and cannot be inlined"],
			["outside.css", "leads outside this folder and cannot be loaded"],
			["symlink-out.png", "leads outside this folder and cannot be loaded"],
		]);
		const binaryCalls: string[] = [];
		const res = await bundleWebFolderHtml({
			html: rawHtml,
			entryPath: "index.html",
			still: false,
			texts: new Map([
				["notes.txt", "ALLOWED_DATA_TXT"],
				["key.pem", "SECRET_PEM"],
				[".hidden/a.css", "body{color:red}"],
			]),
			rejected,
			readBinary: async (p) => {
				binaryCalls.push(p);
				return { bytes: bytes("SHOULD_NOT_READ"), mimeType: "application/octet-stream" };
			},
		});

		expect(binaryCalls).toEqual([]);
		expect(res.html).not.toContain("SECRET_PEM");
		expect(res.html).not.toContain("body{color:red}");
		expect(res.html).not.toContain("SHOULD_NOT_READ");
		// notes.txt is allowed as bundled data for fetch/XHR, but still rejected as <link rel=stylesheet> and <script src>.
		expect(res.html).toContain("ALLOWED_DATA_TXT");
		const msgs = res.warnings.map((w) => w.message);
		expect(msgs).toEqual(
			expect.arrayContaining([
				expect.stringContaining(".hidden/a.css"),
				expect.stringContaining(".env"),
				expect.stringContaining("%2eenv"),
				expect.stringContaining(".git/config"),
				expect.stringContaining("key.pem"),
				expect.stringContaining("notes.txt"),
				expect.stringContaining("Stylesheet big.css is larger than 512 KiB"),
				expect.stringContaining("Script lib.min.js is larger than 512 KiB"),
				expect.stringContaining("Stylesheet outside.css leads outside this folder"),
				expect.stringContaining("Asset symlink-out.png leads outside this folder"),
			]),
		);
		expect(msgs.some((m) => m.includes("lib.min.js was not found"))).toBe(false);
		expect(msgs.some((m) => m.includes("big.css was not found"))).toBe(false);
	});

	it("escapes <!--<script> in inlined scripts so HTML5 parsing keeps the rest of the document intact and JS still evaluates", async () => {
		const run = async (js: string, css = "body{}") => {
			const res = await bundleWebFolderHtml({
				html: "<!doctype html><html><head><link rel=stylesheet href=a.css><script src=a.js></script></head><body><p>after</p><script>window.AFTER=1;</script></body></html>",
				entryPath: "index.html",
				still: false,
				texts: new Map([
					["a.js", js],
					["a.css", css],
				]),
				readBinary: async () => undefined,
			});
			const tree = parse(res.html);
			const tags: string[] = [];
			const scripts: string[] = [];
			const walk = (node: { tagName?: string; attrs?: { name: string }[]; childNodes?: unknown[]; content?: unknown; value?: string }) => {
				if (node.tagName) {
					const isFolderHead = node.tagName === "script" && node.attrs?.some((a) => a.name === "data-pika-folder-head");
					if (!isFolderHead) {
						tags.push(node.tagName);
						if (node.tagName === "script") {
							const text = (node.childNodes?.[0] as { value?: string } | undefined)?.value ?? "";
							scripts.push(text);
						}
					}
				}
				for (const c of node.childNodes ?? []) walk(c as never);
				if (node.content) walk(node.content as never);
			};
			walk(tree as never);
			return { html: res.html, tags, scripts };
		};

		const trick = await run("var a = '<!--<script>'; return a;");
		expect(trick.tags).toEqual(["html", "head", "style", "script", "body", "p", "script"]);
		expect(new Function(trick.scripts[0]!)()).toBe("<!--<script>");

		const upper = await run("var a = '<!--\\n<SCRIPT x>'; return a;");
		expect(upper.tags).toEqual(["html", "head", "style", "script", "body", "p", "script"]);
		expect(new Function(upper.scripts[0]!)()).toBe("<!--\n<SCRIPT x>");

		const annexB = await run("<!-- comment <script>\nreturn 42;");
		expect(annexB.tags).toEqual(["html", "head", "style", "script", "body", "p", "script"]);
		expect(new Function(annexB.scripts[0]!)()).toBe(42);

		const regex = await run("var re = /<script>/i; return re.test('<script>');");
		expect(regex.tags).toEqual(["html", "head", "style", "script", "body", "p", "script"]);
		expect(new Function(regex.scripts[0]!)()).toBe(true);

		const styleClose = await run("var s = '</SCRIPT x><img>'; return s;", "a { content: '</STYLE x><img>'; }");
		expect(styleClose.tags).toEqual(["html", "head", "style", "script", "body", "p", "script"]);
		expect(new Function(styleClose.scripts[0]!)()).toBe("</SCRIPT x><img>");
	});

	it("caps CSS @import breadth and enforces maxTotalBytes across repeated references to the same asset", async () => {
		// 1. 6-way x 8-level @import fan-out must terminate quickly via total import count cap
		const texts = new Map<string, string>();
		for (let i = 0; i < 8; i++) {
			texts.set(`${i}.css`, Array.from({ length: 6 }, () => `@import "${i + 1}.css";`).join("\n"));
		}
		texts.set("8.css", "body { color: green; }");
		const t0 = Date.now();
		const fanOut = await bundleWebFolderHtml({
			html: '<link rel="stylesheet" href="0.css">',
			entryPath: "index.html",
			still: false,
			texts,
			readBinary: async () => undefined,
		});
		expect(Date.now() - t0).toBeLessThan(2_000);
		expect(fanOut.html.length).toBeLessThan(100_000);
		expect(fanOut.warnings.some((w) => w.message.includes("@import"))).toBe(true);

		// 2. Repeated 1 MB image 60 times must stop at the 32 MiB output limit instead of producing an 80 MB HTML string
		const oneMb = new Uint8Array(1_000_000);
		const repeated = await bundleWebFolderHtml({
			html: '<img src="a.png">'.repeat(60),
			entryPath: "index.html",
			still: false,
			texts: new Map(),
			readBinary: async () => ({ bytes: oneMb, mimeType: "image/png" }),
		});
		expect(repeated.html.length).toBeLessThan(35 * 1024 * 1024);
		expect(repeated.warnings.some((w) => w.message.includes("preview limit"))).toBe(true);
	});
});
