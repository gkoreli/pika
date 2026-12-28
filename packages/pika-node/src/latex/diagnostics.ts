/** Turns what Tectonic, TeX, and BibTeX print into problems a person can act on. */
import type { LatexDiagnostic } from "@pika/protocol/protocol";

const MAX_DIAGNOSTICS = 100;
/** Lines that stick out by less than this are not worth a warning. */
const OVERFULL_PT = 10;
/** The log line that the replacement of `\DocumentMetadata` leaves when a document uses it. */
export const METADATA_MARK = "pika: DocumentMetadata ignored";

export interface EngineOutput {
	/** What the engine printed. */
	output: string;
	/** The TeX log, when one was written. */
	log: string;
	/** The BibTeX log. */
	bibLog: string;
	/** Text files of the document. */
	sources: ReadonlyMap<string, string>;
	/** Directory of the main file with a trailing slash, or "". The engine reports paths relative to it. */
	base: string;
}

const HINTS: readonly [RegExp, string][] = [
	[/^Undefined control sequence/, "The command is misspelled, or the package that defines it is not loaded."],
	[/^Missing \$ inserted/, "Mathematics must stand between $ signs. Write \\_ for an underscore in text."],
	[/^(?:LaTeX Error: )?.*ended by \\end/, "A \\begin and its \\end do not match."],
	[/^(?:Runaway argument|Paragraph ended before|File ended while scanning)/, "A closing brace } is probably missing."],
	[/^Misplaced alignment tab character/, "Write \\& for an ampersand in text."],
	[/^(?:Emergency stop|LaTeX Error: Missing \\begin\{document\})/, "The document needs \\begin{document} and \\end{document}."],
];

function resolveFile(name: string, { sources, base }: EngineOutput): string | undefined {
	const parts: string[] = [];
	for (const part of (base + name).split("/")) {
		if (part === "..") parts.pop();
		else if (part !== "." && part !== "") parts.push(part);
	}
	const path = parts.join("/");
	// For `\input{part}` the engine reports the name without its extension.
	return [path, `${path}.tex`].find((candidate) => sources.has(candidate));
}

/** What TeX had read when it stopped, by line: the last command of it is the one that failed. */
function commandsAt(log: string): Map<number, string> {
	const found = new Map<number, string>();
	for (const [, line, read] of log.matchAll(/^l\.(\d+) (.*)$/gm)) {
		const command = /\\(?:[A-Za-z@]+|.)\s*$/.exec(read!)?.[0].trim();
		if (command && !found.has(Number(line))) found.set(Number(line), command);
	}
	return found;
}

/** Where a label or citation is used: at the line TeX names if a file has it there, else its first use. */
function placeOfKey(key: string, line: number | undefined, sources: ReadonlyMap<string, string>): { file: string; line: number } | undefined {
	let first: { file: string; line: number } | undefined;
	for (const [file, text] of sources) {
		if (!file.endsWith(".tex")) continue;
		const lines = text.split("\n");
		const uses = (at: number) => new RegExp(`\\\\\\w*(?:ref|cite)\\w*\\*?[^\\n]*[{,]\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*[},]`, "i").test(lines[at] ?? "");
		if (line !== undefined && uses(line - 1)) return { file, line };
		const at = first ? -1 : lines.findIndex((_, index) => uses(index));
		if (at >= 0) first = { file, line: at + 1 };
	}
	return first;
}

export function readDiagnostics(engine: EngineOutput): LatexDiagnostic[] {
	const { output, bibLog, sources } = engine;
	// TeX breaks its log at 79 characters.
	const log = engine.log.replace(/^(.{79})\n/gm, "$1");
	const found: LatexDiagnostic[] = [];
	const seen = new Set<string>();
	const add = (item: LatexDiagnostic) => {
		const key = `${item.severity}:${item.file}:${item.line}:${item.message}`;
		if (seen.has(key)) return;
		seen.add(key);
		found.push({ ...item, message: item.message.slice(0, 1_000) });
	};

	if (/^note: Running external tool biber/m.test(output)) {
		add({
			severity: "error",
			message: "This document uses biblatex, which needs the program biber. pika does not have it.",
			hints: ["Use BibTeX instead: for ACM papers \\bibliographystyle{ACM-Reference-Format} and \\bibliography{…}."],
		});
	}
	const commands = commandsAt(engine.log);
	// Only the last pass counts: earlier ones say the same, or things that a later pass settled.
	for (const line of output.slice(Math.max(0, output.lastIndexOf("unning TeX"))).split("\n")) {
		const match = /^(error|warning): (?:(.+?):(\d+): )?(.*)$/.exec(line);
		if (!match) continue;
		const severity = match[1] as "error" | "warning";
		const at = match[3] === undefined ? undefined : Number(match[3]);
		const file = match[2] === undefined ? undefined : resolveFile(match[2], engine);
		let message = match[4]!.replace(/^! /, "").trim();
		if (severity === "warning") {
			const over = /^Overfull \\hbox \(([\d.]+)pt too wide\)/.exec(message);
			if (!over || Number(over[1]) < OVERFULL_PT || !file || at === undefined) continue;
			add({ severity, message: `This line sticks out of its column by ${Math.round(Number(over[1]))} pt.`, hints: [], file, line: at });
			continue;
		}
		// Said after every error, and about nothing in particular.
		if (at === undefined && /^(?:something bad happened inside|the .* engine had an unrecoverable error|halted on|No such file or directory \(os error)/.test(message)) continue;
		const hints = HINTS.filter(([pattern]) => pattern.test(message)).map(([, hint]) => hint);
		const command = at !== undefined && /^Undefined control sequence/.test(message) ? commands.get(at) : undefined;
		if (command) message = `Undefined control sequence ${command}`;
		const missing = /File `([^']+)' not found/.exec(message)?.[1];
		if (missing) {
			message = `The file ${missing} was not found.`;
			hints.push("It is neither in this document nor in the package collection. Check the name, or add the file.");
		}
		// An error inside a package has a place the document does not contain.
		add({ severity, message, hints, ...(file && { file, ...(at !== undefined && { line: at }) }) });
	}

	if (log.includes(METADATA_MARK)) {
		add({
			severity: "warning",
			message: "\\DocumentMetadata is ignored here, so the PDF is not tagged for accessibility.",
			hints: ["Your source and its export keep the command."],
		});
	}
	// After an error, labels and citations are missing only because the run did not get that far.
	if (!found.some((item) => item.severity === "error")) for (const [, kind, key, line] of log.matchAll(/^(?:LaTeX|Package natbib) Warning: (Reference|Citation) [`']([^']+)' on page .*? undefined(?: on input line (\d+))?/gm)) {
		const place = placeOfKey(key!, line === undefined ? undefined : Number(line), sources);
		add({ severity: "warning", message: `${kind === "Reference" ? "There is no label" : "There is no bibliography entry"} “${key}”.`, hints: [], ...place });
	}
	for (const [, label] of log.matchAll(/^LaTeX Warning: Label [`']([^']+)' multiply defined/gm)) {
		add({ severity: "warning", message: `The label “${label}” is defined more than once.`, hints: [] });
	}
	const characters = new Set([...log.matchAll(/^Missing character: There is no (\S+)/gm)].map(([, character]) => character!));
	if (characters.size > 0) {
		add({ severity: "warning", message: `The font has no ${[...characters].slice(0, 5).join(" ")}${characters.size > 5 ? " and others" : ""}, so nothing is printed there.`, hints: ["Choose a font with these characters, for example with fontspec."] });
	}
	for (const [, message, line, name] of bibLog.matchAll(/^(.+)---line (\d+) of file (.+\.bib)$/gm)) {
		const file = resolveFile(name!, engine);
		add({ severity: "error", message: `Bibliography: ${message}`, hints: [], ...(file && { file, line: Number(line) }) });
	}
	for (const [, name] of bibLog.matchAll(/^I couldn't open (?:style|database) file (.+)$/gm)) {
		add({ severity: "error", message: `The bibliography file ${name} was not found.`, hints: [] });
	}
	return found.sort((a, b) => Number(a.severity === "warning") - Number(b.severity === "warning")).slice(0, MAX_DIAGNOSTICS);
}
