/**
 * Zero-Monaco external store for active Code Editor status-bar telemetry (`Ln/Col`, selection, indentation, EOL, encoding, language).
 * Updated directly from `CodeEditor.tsx` and subscribed ONLY by `CodeStatusBar.tsx` so cursor movement never re-renders Workspace.
 */
import { normalizePosixPath } from "./files";

export interface CodeEditorStatus {
	nodeId: string;
	tabKey: string;
	path: string;
	line: number;
	column: number;
	selectedChars: number;
	selectedLines: number;
	insertSpaces: boolean;
	tabSize: number;
	eol: "LF" | "CRLF";
	encoding: "UTF-8" | "UTF-8 with BOM";
	languageId: string;
	languageLabel: string;
	readOnly?: boolean;
}

const LANGUAGE_LABELS: Readonly<Record<string, string>> = {
	typescript: "TypeScript",
	javascript: "JavaScript",
	json: "JSON",
	markdown: "Markdown",
	yaml: "YAML",
	rust: "Rust",
	python: "Python",
	go: "Go",
	css: "CSS",
	scss: "SCSS",
	less: "LESS",
	html: "HTML",
	xml: "XML",
	shell: "Shell",
	bash: "Shell",
	sql: "SQL",
	graphql: "GraphQL",
	dockerfile: "Dockerfile",
	ini: "INI",
	toml: "TOML",
	c: "C",
	cpp: "C++",
	csharp: "C#",
	java: "Java",
	kotlin: "Kotlin",
	swift: "Swift",
	ruby: "Ruby",
	php: "PHP",
	lua: "Lua",
	plaintext: "Plain Text",
};

export function formatEditorLanguageLabel(languageId: string, filePath?: string): string {
	const lowerPath = filePath ? normalizePosixPath(filePath).toLowerCase() : "";
	if (languageId === "typescript" && lowerPath.endsWith(".tsx")) return "TypeScript JSX";
	if (languageId === "javascript" && lowerPath.endsWith(".jsx")) return "JavaScript JSX";
	if (lowerPath.endsWith(".toml")) return "TOML";
	const known = LANGUAGE_LABELS[languageId.toLowerCase()];
	if (known) return known;
	if (!languageId) return "Plain Text";
	return languageId.charAt(0).toUpperCase() + languageId.slice(1);
}

function statusEqual(a: CodeEditorStatus | null, b: CodeEditorStatus | null): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return (
		a.nodeId === b.nodeId &&
		a.tabKey === b.tabKey &&
		a.path === b.path &&
		a.line === b.line &&
		a.column === b.column &&
		a.selectedChars === b.selectedChars &&
		a.selectedLines === b.selectedLines &&
		a.insertSpaces === b.insertSpaces &&
		a.tabSize === b.tabSize &&
		a.eol === b.eol &&
		a.encoding === b.encoding &&
		a.languageId === b.languageId &&
		a.languageLabel === b.languageLabel &&
		a.readOnly === b.readOnly
	);
}

let activeStatus: CodeEditorStatus | null = null;
const listeners = new Set<() => void>();

export function setActiveEditorStatus(next: CodeEditorStatus | null): void {
	if (statusEqual(activeStatus, next)) return;
	activeStatus = next;
	for (const listener of [...listeners]) listener();
}

export function clearActiveEditorStatus(tabKey?: string): void {
	if (!activeStatus) return;
	if (tabKey !== undefined && activeStatus.tabKey !== tabKey) return;
	activeStatus = null;
	for (const listener of [...listeners]) listener();
}

export function getActiveEditorStatus(): CodeEditorStatus | null {
	return activeStatus;
}

export function subscribeActiveEditorStatus(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** Compile problems reported by a mounted document editor (LaTeX / Typst) so `CodeStatusBar` shows the same counts. */
export interface DocumentProblemsStatus {
	key: string;
	path?: string;
	errors: number;
	warnings: number;
	onJump?: () => void;
}

let activeDocProblems: DocumentProblemsStatus | null = null;
const docProblemListeners = new Set<() => void>();

export function setDocumentProblems(next: DocumentProblemsStatus | null): void {
	if (
		activeDocProblems === next ||
		(activeDocProblems &&
			next &&
			activeDocProblems.key === next.key &&
			activeDocProblems.path === next.path &&
			activeDocProblems.errors === next.errors &&
			activeDocProblems.warnings === next.warnings &&
			activeDocProblems.onJump === next.onJump)
	) {
		return;
	}
	activeDocProblems = next;
	for (const listener of [...docProblemListeners]) listener();
}

export function clearDocumentProblems(key?: string): void {
	if (!activeDocProblems) return;
	if (key !== undefined && activeDocProblems.key !== key) return;
	activeDocProblems = null;
	for (const listener of [...docProblemListeners]) listener();
}

export function getDocumentProblems(): DocumentProblemsStatus | null {
	return activeDocProblems;
}

export function subscribeDocumentProblems(listener: () => void): () => void {
	docProblemListeners.add(listener);
	return () => docProblemListeners.delete(listener);
}
