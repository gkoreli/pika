/** Tab-separated text as Excel and Google Sheets write and read it. */

const quoted = (text: string): string => (/[\t\r\n]|^"/.test(text) ? `"${text.replaceAll('"', '""')}"` : text);

export const toTsv = (rows: readonly (readonly string[])[]): string => rows.map((row) => row.map(quoted).join("\t")).join("\n");

/**
 * A cell is quoted only when its closing quote ends it: both products write a cell such as `"a" or b` as it is. The
 * line break after the last row, which Excel adds, is not another row.
 */
export function parseTsv(text: string): string[][] {
	const rows: string[][] = [];
	let row: string[] = [];
	let at = 0;
	for (;;) {
		const cell = quotedCell(text, at) ?? plainCell(text, at);
		row.push(cell.text);
		at = cell.end;
		if (text[at] === "\t") {
			at += 1;
			continue;
		}
		rows.push(row);
		row = [];
		if (at >= text.length) return rows;
		at += text.startsWith("\r\n", at) ? 2 : 1;
		if (at >= text.length) return rows;
	}
}

function plainCell(text: string, from: number): { text: string; end: number } {
	let end = from;
	while (end < text.length && !"\t\r\n".includes(text[end]!)) end += 1;
	return { text: text.slice(from, end), end };
}

function quotedCell(text: string, from: number): { text: string; end: number } | undefined {
	if (text[from] !== '"') return undefined;
	let at = from + 1;
	for (;;) {
		const quote = text.indexOf('"', at);
		if (quote < 0) return undefined;
		if (text[quote + 1] === '"') {
			at = quote + 2;
			continue;
		}
		const end = quote + 1;
		if (end < text.length && !"\t\r\n".includes(text[end]!)) return undefined;
		return {
			text: text
				.slice(from + 1, quote)
				.replaceAll('""', '"')
				.replaceAll("\r\n", "\n"),
			end,
		};
	}
}
