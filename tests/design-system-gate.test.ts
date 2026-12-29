import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const stylesCssPath = path.join(repoRoot, "apps", "web", "src", "styles.css");
const workspaceCssPath = path.join(repoRoot, "apps", "web", "src", "nodes", "chrome", "workspace.css");

const GUARDED_WORKSPACE_FILES = [
	"apps/web/src/nodes/workspace/FloatingHighlightsCard.tsx",
	"apps/web/src/nodes/workspace/InspectorDrilldown.tsx",
	"apps/web/src/nodes/workspace/inspectorChatrooms.ts",
	"apps/web/src/nodes/workspace/inspectorMemory.ts",
	"apps/web/src/nodes/chrome/Chrome.tsx",
	"apps/web/src/nodes/workspace/AgentRail.tsx",
	"apps/web/src/nodes/workspace/SidebarSearch.tsx",
	"apps/web/src/nodes/workspace/ComposerDock.tsx",
	"apps/web/src/nodes/workspace/ModeStatusPill.tsx",
	"apps/web/src/nodes/workspace/ConversationsView.tsx",
	"apps/web/src/nodes/workspace/hud/HudBezel.tsx",
	"apps/web/src/nodes/workspace/hud/ContextDetailsDialog.tsx",
	"apps/web/src/nodes/workspace/ModelPickerPopover.tsx",
	"apps/web/src/nodes/workspace/hud/ModelCatalogChart.tsx",
	"apps/web/src/nodes/workspace/hud/WaterfallPopover.tsx",
	"apps/web/src/nodes/workspace/hud/ToolStatsPopover.tsx",
	"apps/web/src/nodes/workspace/LspStatusPill.tsx",
	"apps/web/src/nodes/workspace/CodeStatusBar.tsx",
	"apps/web/src/nodes/workspace/SearchPanel.tsx",
	"apps/web/src/nodes/workspace/LspReferenceDrawer.tsx",
	"apps/web/src/nodes/workspace/LspTargetView.tsx",
	"apps/web/src/components/settings/NodeLspSettingsPanel.tsx",
	"apps/web/src/components/Messenger.tsx",
	"apps/web/src/components/RoomBoard.tsx",
	"apps/web/src/components/messenger/Sidebar.tsx",
	"apps/web/src/components/messenger/ThreadHeader.tsx",
	"apps/web/src/components/messenger/MessageList.tsx",
	"apps/web/src/components/messenger/Composer.tsx",
	"apps/web/src/components/messenger/RoomMembersRail.tsx",
	"apps/web/src/components/messenger/MessageReader.tsx",
	"apps/web/src/components/messenger/RoomDialogs.tsx",
	"apps/web/src/components/messenger/primitives.tsx",
	"apps/web/src/pages/Chatrooms.tsx",
	"apps/web/src/pages/workspace/useChatroomsWorkspace.tsx",
] as const;

/** Documents: the shared shell and every mode, so that a new mode is covered without being listed. */
const DOCUMENT_FILES = readdirSync(path.join(repoRoot, "apps/web/src/documents"), { recursive: true, encoding: "utf8" })
	.filter((file) => /\.(?:tsx?|css)$/.test(file))
	.map((file) => path.posix.join("apps/web/src/documents", file.split(path.sep).join("/")));

const RING_STROKE_RE = /\b0(?:px)?\s+0(?:px)?\s+0(?:px)?\s+1px\b/i;
const OFF_SCALE_FONT_RE = /\btext-\[(?:9|9\.5|10|10\.5|11\.5|12\.5|13\.5)px\]/g;

const webSrc = path.join(repoRoot, "apps", "web", "src");
const baselinePath = path.join(repoRoot, "tests", "design-scale-baseline.json");

/**
 * The closed scales of `styles.css` and `icons.tsx`. Text 12, 13, 15, 18, 24 px; icons 14 and 16 px; controls 24, 28,
 * and 44 px; radii 0, 4, 6, and 12 px or a circle; no letter spacing. Heights of other things (avatars, panels) are free,
 * so only the usual heights of controls beside the scale are counted.
 */
const SCALE_RULES = {
	text: /\btext-(?:\[(?!(?:12|13|15|18|24)px\])[\d.]+(?:px|r?em)\]|(?:xs|sm|base|lg|xl|[2-9]xl)\b)|\bfont-size:\s*(?!(?:12|13|15|18|24)px)[\d.]+px/g,
	icon: /(?<=<[A-Z][\w.]*\b[^<>]{0,200}?)\bsize=\{(?!(?:14|16)\})[\d.]+\}/g,
	height: /\b(?:min-)?h-(?:8|9|10|\[(?:22|26|30|32|34|36|38|40)px\])(?![\w.[-])/g,
	radius: /\brounded(?:-[trblse]{1,2})?-(?:\[(?!(?:0|4|6|12)px\])[\d.]+px\]|(?:lg|xl|[2-9]xl)\b)|\bborder-radius:\s*(?!(?:0|4|6|12|9{3,4})px)[\d.]+px/g,
	tracking: /\btracking-(?!normal\b)[\w[-]|\bletter-spacing:(?!\s*(?:0(?![.\d])|normal\b))/g,
} as const;

type ScaleRule = keyof typeof SCALE_RULES;
type ScaleCounts = Partial<Record<ScaleRule, number>>;

function countOffScale(source: string): ScaleCounts {
	const counts: ScaleCounts = {};
	for (const rule of Object.keys(SCALE_RULES) as ScaleRule[]) {
		const found = source.match(SCALE_RULES[rule])?.length ?? 0;
		if (found > 0) counts[rule] = found;
	}
	return counts;
}

/** What each file of the web app has outside the scales today, one line per file; files without any are left out. */
function measureWebApp(): Record<string, ScaleCounts> {
	const measured: Record<string, ScaleCounts> = {};
	for (const { file, source } of webAppSources()) {
		const counts = countOffScale(source);
		if (Object.keys(counts).length > 0) measured[file] = counts;
	}
	return measured;
}

/**
 * The baseline to write: a listed file keeps the smaller of its old and new number for each rule, so writing never
 * accepts a rise; what reached zero is dropped. A file that is not listed yet comes in with its present numbers.
 */
function nextBaseline(baseline: Record<string, ScaleCounts>, measured: Record<string, ScaleCounts>): Record<string, ScaleCounts> {
	const next: Record<string, ScaleCounts> = {};
	for (const [file, counts] of Object.entries(measured)) {
		const listed = Object.hasOwn(baseline, file) ? baseline[file] : undefined;
		const kept: ScaleCounts = {};
		for (const [rule, count] of Object.entries(counts) as [ScaleRule, number][]) {
			const allowed = listed ? Math.min(listed[rule] ?? 0, count) : count;
			if (allowed > 0) kept[rule] = allowed;
		}
		if (Object.keys(kept).length > 0) next[file] = kept;
	}
	return next;
}

/**
 * Bars that are drawn from a number instead of a class: `const TOP_BAR_HEIGHT = 36`, `style={{ height: 36 }}`, and
 * `height: 36px` in a stylesheet, for the usual heights beside 24, 28, and 44 px. Rows and notices of virtual lists
 * (`ROW_HEIGHT`, `TREE_NOTICE_HEIGHT`) are not bars.
 */
const BAR_HEIGHT_RULES = {
	code: /\bconst (?!\w*(?:ROW|NOTICE)_)\w*HEIGHT\s*(?::\s*\w+\s*)?=\s*(?:22|26|30|32|34|36|38|40)\b(?!\.)|\bstyle=\{\{[^{}]*\b(?:minH|h)eight:\s*["']?(?:22|26|30|32|34|36|38|40)(?:px)?\b(?!\.)/g,
	css: /(?<![\w-])(?:min-)?height:\s*(?:22|26|30|32|34|36|38|40)px/g,
} as const;

/** The one bar outside the heights, by file and declaration. */
const BAR_HEIGHT_EXCEPTIONS: Record<string, string> = {
	"nodes/workspace/drop-zone.ts: const TAB_STRIP_HEIGHT = 36": "the tabs of a split are a place to drop on, not a control, and stay below the 44 px bar",
};

function findBarHeights(file: string, source: string): string[] {
	return (source.match(file.endsWith(".css") ? BAR_HEIGHT_RULES.css : BAR_HEIGHT_RULES.code) ?? []).map((found) => `${file}: ${found}`);
}

interface CachedWebAppFile {
	file: string;
	source: string;
	lines: readonly string[];
}

let cachedWebAppSources: readonly CachedWebAppFile[] | undefined;

function webAppSources(): readonly CachedWebAppFile[] {
	if (!cachedWebAppSources) {
		cachedWebAppSources = readdirSync(webSrc, { recursive: true, encoding: "utf8" })
			.filter((file) => /\.(?:tsx?|css)$/.test(file))
			.map((file) => file.split(path.sep).join("/"))
			.sort()
			.map((file) => {
				const source = readFileSync(path.join(webSrc, file), "utf8");
				return { file, source, lines: source.split(/\r?\n/) };
			});
	}
	return cachedWebAppSources;
}

interface CssVarViolation {
	file: string;
	line: number;
	name: string;
	value: string;
}

interface FontScaleViolation {
	file: string;
	line: number;
	token: string;
}

function findShadowRingViolations(fileLabel: string, cssText: string): CssVarViolation[] {
	const violations: CssVarViolation[] = [];
	const lines = cssText.split(/\r?\n/);
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i]!;
		const match = line.match(/^\s*(--(?:[a-z0-9-]+-)?shadow(?:-[a-z0-9-]+)?)\s*:\s*([^;]+);?/i);
		if (!match) continue;
		const name = match[1]!;
		const value = match[2]!.trim();
		if (RING_STROKE_RE.test(value)) {
			violations.push({ file: fileLabel, line: i + 1, name, value });
		}
	}
	return violations;
}

function findOffScaleFontSizes(fileLabel: string, sourceText: string): FontScaleViolation[] {
	const violations: FontScaleViolation[] = [];
	const lines = sourceText.split(/\r?\n/);
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i]!;
		for (const match of line.matchAll(OFF_SCALE_FONT_RE)) {
			violations.push({ file: fileLabel, line: i + 1, token: match[0] });
		}
	}
	return violations;
}

/** Every line of the web app in which `rule` finds something, as "file:line: what". */
function findInWebApp(rule: RegExp, exceptions: Readonly<Record<string, string>> = {}): string[] {
	return webAppSources()
		.filter(({ file }) => !Object.hasOwn(exceptions, file))
		.flatMap(({ file, lines }) =>
			lines.flatMap((line, index) => (line.match(rule) ?? []).map((found) => `${file}:${index + 1}: ${found}`)),
		);
}

/** What runs has the ring of a working agent (`WorkingRing`); the icon of a refresh button stays still. */
const SPINNER_RE = /\banimate-spin\b/g;

/** Labels are written in sentence case; an abbreviation as RTT is typed in capitals. */
const UPPERCASE_RE = /(?<![\w-])uppercase(?![\w-])/g;
const UPPERCASE_EXCEPTIONS: Readonly<Record<string, string>> = {
	"docs/docs.css": "the separate documentation site, which has a look of its own",
};

/**
 * A link to a file or a place in the app is blue and has its underline only under the pointer; a web link is ink with an
 * underline. So nothing is blue and underlined at rest, and nothing turns blue only under the pointer.
 */
const LINK_RE = /\bdecoration-blue\b|(?<![\w:/-])hover:text-blue\b|(?<![\w:-])text-blue(?=[^"'`]*(?<![\w:-])underline(?![\w-]))|(?<![\w:-])underline(?![\w-])(?=[^"'`]*(?<![\w:-])text-blue\b)/g;

/** Amber is the token `yellow`, so a class with `amber` draws nothing; a checked box or a chosen option is ink. */
const COLOUR_RE = /\b(?:text|bg|border|fill|stroke)-amber\b|(?<![\w-])accent-blue\b|\bchecked \? "[^"]*\b(?:border|bg|text)-blue\b/g;

/** The size of an icon in an object that is spread into it, as `{ ...ICON, size: 11 }`, which the `icon` rule does not see. */
const SPREAD_ICON_RE = /\{ (?:\.\.\.\w+, )?size: (?!(?:14|16)\b(?!\.))[\d.]+/g;
const SPREAD_ICON_EXCEPTIONS: Readonly<Record<string, string>> = {
	"nodes/workspace/RunTimeline.tsx": "the compact timeline of a run still has signs of 11 px beside its text",
};

/** Glass is only in `.surface-inspector`, which is a rule of `styles.css`, not a class of Tailwind. */
const GLASS_RE = /\bbackdrop-blur\b/g;
const GLASS_EXCEPTIONS: Readonly<Record<string, string>> = {
	"nodes/workspace/DevLatencyHud.tsx": "a tool for developers, which floats over any view",
};

describe("Pika Design System ratchet gate (`docs/specs/DESIGN_SYSTEM.md`)", { timeout: 30_000 }, () => {
	it("enforces strict shadow-vs-border separation (zero `0 0 0 1px` rings in any shadow token)", () => {
		const stylesCss = readFileSync(stylesCssPath, "utf8");
		const workspaceCss = readFileSync(workspaceCssPath, "utf8");

		const violations = [
			...findShadowRingViolations("apps/web/src/styles.css", stylesCss),
			...findShadowRingViolations("apps/web/src/nodes/chrome/workspace.css", workspaceCss),
		];

		expect(
			violations,
			`Shadow CSS variables must never embed \`0 0 0 1px\` border rings (use explicit \`border\` instead):\n${violations
				.map((v) => `  ${v.file}:${v.line} ${v.name}: ${v.value}`)
				.join("\n")}`,
		).toEqual([]);

		for (const token of ["--shadow-composer", "--shadow-popover", "--shadow-float", "--shadow-hud", "--shadow-hud-float"]) {
			const matches = stylesCss.match(new RegExp(`${token}:`, "g")) ?? [];
			expect(matches.length, `${token} must be defined in both light and dark themes in styles.css`).toBe(2);
		}
	});

	it("defines canonical semantic surface classes and proportional radii in styles.css", () => {
		const stylesCss = readFileSync(stylesCssPath, "utf8");

		for (const surfaceClass of [".surface-composer", ".surface-popover", ".surface-inspector"]) {
			expect(stylesCss, `Missing required semantic surface class ${surfaceClass} in styles.css`).toContain(surfaceClass);
		}

		for (const radiusRule of [
			"--radius-xs: 4px;",
			"--radius-sm: 6px;",
			"--radius-md: 12px;",
			"--radius-lg: 12px;",
		]) {
			expect(stylesCss, `Missing proportional radius token \`${radiusRule}\` in styles.css`).toContain(radiusRule);
		}
	});

	it("forbids off-scale micro font sizes in redesigned core workspace chrome & inspector files", () => {
		const violations: FontScaleViolation[] = [];
		for (const relPath of [...GUARDED_WORKSPACE_FILES, ...DOCUMENT_FILES]) {
			const fullPath = path.join(repoRoot, relPath);
			const source = readFileSync(fullPath, "utf8");
			violations.push(...findOffScaleFontSizes(relPath, source));
		}

		expect(
			violations,
			`Off-scale micro font sizes violate the integer type scale (12 / 13 / 15 / 18 / 24px):\n${violations
				.map((v) => `  ${v.file}:${v.line} -> ${v.token}`)
				.join("\n")}`,
		).toEqual([]);
	});

	/**
	 * A file that is not in the baseline may have nothing outside the scales; a listed one no more than its number.
	 * After lowering a number, or merging a branch that brings files from before the scales, write the file again with
	 * `PIKA_WRITE_DESIGN_BASELINE=1 pnpm run test:gates`. That only lowers the numbers of listed files and adds files
	 * that are not listed; a rise in a listed file still fails and has to be fixed in the source.
	 */
	it("adds no size outside the closed scales", () => {
		const measured = measureWebApp();
		if (process.env.PIKA_WRITE_DESIGN_BASELINE === "1") {
			const listed = JSON.parse(readFileSync(baselinePath, "utf8")) as Record<string, ScaleCounts>;
			const lines = Object.entries(nextBaseline(listed, measured)).map(([file, counts]) => `\t${JSON.stringify(file)}: ${JSON.stringify(counts)}`);
			writeFileSync(baselinePath, `{\n${lines.join(",\n")}\n}\n`);
		}
		const baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as Record<string, ScaleCounts>;
		const grown = Object.entries(measured).flatMap(([file, counts]) =>
			(Object.entries(counts) as [ScaleRule, number][])
				.filter(([rule, count]) => count > (baseline[file]?.[rule] ?? 0))
				.map(([rule, count]) => `  apps/web/src/${file}: ${rule} ${count}, allowed ${baseline[file]?.[rule] ?? 0}`),
		);
		expect(grown, `Sizes outside the closed scales (see the tokens in styles.css and uiIcon in icons.tsx):\n${grown.join("\n")}`).toEqual([]);
	});

	it("draws no bar outside the heights but the tab strip of a split", () => {
		const sources = webAppSources();
		expect(sources.flatMap(({ file, source }) => findBarHeights(file, source))).toEqual(Object.keys(BAR_HEIGHT_EXCEPTIONS));
		// Its height is for that strip alone: another bar that borrows the constant is a second exception.
		expect(sources.flatMap(({ file, source }) => (source.match(/\bheight: TAB_STRIP_HEIGHT \}/g) ?? []).map(() => file))).toEqual(["nodes/workspace/WorkspaceView.tsx"]);
		expect(sources.filter(({ source }) => /\bTAB_STRIP_HEIGHT\b/.test(source)).map(({ file }) => file)).toEqual(["nodes/workspace/WorkspaceView.tsx", "nodes/workspace/drop-zone.ts"]);
	});

	it("turns nothing but the ring of what runs", () => {
		expect(findInWebApp(SPINNER_RE), "Use `WorkingRing` for what runs, and `aria-busy` on a refresh button").toEqual([]);
	});

	it("draws no label in capitals but on the documentation site", () => {
		expect(findInWebApp(UPPERCASE_RE, UPPERCASE_EXCEPTIONS), "Write labels in sentence case").toEqual([]);
	});

	it("draws links to files in blue and web links in ink", () => {
		expect(findInWebApp(LINK_RE), "A file: `text-blue hover:underline`. A web page: `text-ink underline`").toEqual([]);
	});

	it("draws checked boxes in ink, and names no colour that is not a token", () => {
		expect(findInWebApp(COLOUR_RE), "Use `yellow` for amber, and `accent` or `ink` for what is checked").toEqual([]);
	});

	it("spreads no other size of icon than 14 and 16 px", () => {
		expect(findInWebApp(SPREAD_ICON_RE, SPREAD_ICON_EXCEPTIONS), "Use `uiIcon(14)` or `uiIcon(16)`").toEqual([]);
	});

	it("blurs the ground of nothing but the inspector", () => {
		expect(findInWebApp(GLASS_RE, GLASS_EXCEPTIONS), "Use a plain ground, or `.surface-inspector` for the inspector").toEqual([]);
	});

	it("never accepts a rise in a listed file when the baseline is written", () => {
		expect(
			nextBaseline(
				{
					"mixed.tsx": { text: 5, icon: 2, height: 1 },
					"clean.tsx": { text: 1 },
					"deleted.tsx": { text: 4 },
				},
				{
					"mixed.tsx": { text: 3, icon: 4, radius: 2 },
					"new.tsx": { text: 7, tracking: 1 },
				},
			),
		).toEqual({
			// text fell, icon rose and keeps its old number, height reached zero, radius is a new rule and stays forbidden.
			"mixed.tsx": { text: 3, icon: 2 },
			"new.tsx": { text: 7, tracking: 1 },
		});
	});

	it("validates gate matchers catch real violations cleanly", () => {
		expect('<Loader2 className="shrink-0 animate-spin" />'.match(SPINNER_RE)).toHaveLength(1);
		expect('className="text-meta uppercase" sm:uppercase text-transform: uppercase; isUppercase toUpperCase()'.match(UPPERCASE_RE)).toHaveLength(3);
		for (const link of ["text-blue/80 underline", "underline p-1 text-blue", "text-ink hover:text-blue", "underline decoration-blue/40"]) expect(link.match(LINK_RE), link).toHaveLength(1);
		for (const link of ["text-blue underline-offset-2 hover:underline", "text-ink underline decoration-muted"]) expect(link.match(LINK_RE), link).toBeNull();
		expect("{ ...ICON, size: 11.5 } { size: 10, x: 1 } { size: 14 } { size: 16, x: 1 } { ...uiIcon(14) }".match(SPREAD_ICON_RE)).toHaveLength(2);
		expect("bg-page/95 backdrop-blur-xs".match(GLASS_RE)).toHaveLength(1);
		expect('text-amber accent-blue checked ? "border-blue bg-page" : "" text-yellow accent-accent'.match(COLOUR_RE)).toHaveLength(3);
		expect(
			countOffScale(
				'<Check size={13} /> <Mark author={a} size={14} /> className="text-[11px] text-[13px] text-[18px] text-[20px] text-sm text-ink h-8 h-7 h-[26px] h-[320px] rounded-[6px] rounded-[8px] rounded-full tracking-[-0.01em]"',
			),
		).toEqual({ text: 3, icon: 1, height: 2, radius: 1, tracking: 1 });
		expect(countOffScale("a { font-size: 12.5px; border-radius: 10px; letter-spacing: -0.006em; } b { font-size: 24px; border-radius: 9999px; letter-spacing: 0; }")).toEqual({
			text: 1,
			radius: 1,
			tracking: 1,
		});
		expect(
			findBarHeights(
				"a.tsx",
				'const TOP_BAR_HEIGHT = 36; const ROW_HEIGHT = 30; const LIST_NOTICE_HEIGHT = 36; const BAR_HEIGHT = 44; <div style={{ width: 9, height: 36 }} /> <div style={{ height: 360 }} /> <div style={{ minHeight: "40px" }} />',
			),
		).toHaveLength(3);
		expect(findBarHeights("a.css", "a { height: 36px; } b { min-height: 32px; } c { line-height: 32px; height: 44px; max-height: 36px; }")).toHaveLength(2);
		expect(
			findShadowRingViolations(
				"sample.css",
				"--shadow-popover: 0 12px 24px rgb(0 0 0 / 0.2), 0 0 0 1px rgb(0 0 0 / 0.1);\n--ws-composer-shadow: 0 0 0 1px rgb(0 0 0 / 0.15);",
			),
		).toHaveLength(2);
		expect(
			findShadowRingViolations("sample.css", "--shadow-popover: 0 12px 32px -8px rgb(28 27 25 / 0.14);"),
		).toEqual([]);
		expect(
			findOffScaleFontSizes("sample.tsx", 'className="text-[9px] text-[10.5px] text-[11.5px] text-[12.5px] text-[12px]"').map(
				(v) => v.token,
			),
		).toEqual(["text-[9px]", "text-[10.5px]", "text-[11.5px]", "text-[12.5px]"]);
	});
});
