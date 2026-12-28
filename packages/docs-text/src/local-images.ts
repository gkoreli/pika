/** Relative picture paths as written in Markdown. Callers resolve them against the
 * document folder, and the node enforces containment and file policy separately. */
export function* localImageLinks(text: string) {
	const references = new Set<string>();
	for (const match of text.matchAll(/!\[([^\]\n]*)\](?:\[([^\]\n]*)\])?(?!\()/g)) {
		references.add((match[2] || match[1]!).trim().toLowerCase());
	}
	for (const m of text.matchAll(/(?:!\[[^\]\n]*\]\(\s*|^ {0,3}\[(?!\^)([^\]\n]+)\]:[ \t]*|<img\b[^>]*?\bsrc=["'])(?:<([^>\n]+)>|([^'"\s)<>]+))/gim)) {
		if (m[1] && !references.has(m[1].trim().toLowerCase())) continue;
		let url: string;
		try {
			url = decodeURIComponent((m[2] ?? m[3]!).split(/[?#]/)[0]!);
		} catch {
			continue;
		}
		if (/^(?:[a-z]+:|\/)|\0/i.test(url) || !/\.(?:avif|bmp|gif|ico|jpe?g|png|svg|webp|tiff?|heic)$/i.test(url)) continue;
		yield url;
	}
}
