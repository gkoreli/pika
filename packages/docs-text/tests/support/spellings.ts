/** Small sources in which everything is spelled in a way that the serializer would not choose itself. */
export const SOURCES: Record<string, string> = {
	emphasis: "a __bold__ _em_ *em* **b** ~one~ ~~two~~ `c` z\n",
	nested: "x __a _b_ c__ *d **e** f* _**g h**_ y\n",
	touching: "__a__*b* _c_**d** e\n",
	setext: "Title _em_ __b__\n=====\n\nSub *x*\ntwo\n---\n\n***\n\n__bold__ _em_ *em* `code`\n",
	closedHeading: "## A __b__ _c_ ##\n\n#\tTab _e_\n",
	references: "See [a link][ref] and [ref] and [ref][] and <http://x.y>.\n\n[ref]: http://e.com  \"T\"\n",
	links: "A [one](<u v> 'T'), [t _w_ __o__](http://a.b (x)) http://bare.org/a_b and <me@x.org> or __[ref]__ _<http://x.y>_ e.\n\n[ref]: /u\n",
	escapes: "1\\) a\\*b \\_c\\_ \\[d\\] __e__ \\\\ f_g 2 * 3 \\# &lt;\n",
	entities: "&copy; a&amp;b __c__ &#65;d &nbsp;_e_ &quot;f&quot;\n",
	breaks: "one  \n__two__\\\n_three_<br>four<br/>five     \nsix\nseven _s_\n",
	lists: "+ a __b__\n+ _c_ d\n\n* [ ] e _f_\n* [x] __g__ h\n\n1) h __i__\n2) j\n   k _l_\n\n- m\n\n  n __o__\n",
	table: "a|b _c_\n:-|--:\n__d__ e|`f\\|g` h\n i  |\n",
	bareTable: "a|b\n-|-\nc|__d__\ne\n|f|\n",
	quote: "> a __b__\nlazy _c_\n>\n>d __e__  \n> f\n>> g _h_\n",
	code: "`` a`b `` and ` ` `c` and `d\ne` __f__\n\n~~~js\nx __y__\n\nz\n~~~\n\n    i _j_\n",
	inlineAtoms: "![i](u 'T') __a__ $x$ _b_ <kbd>c</kbd>[^1] _d_\n\n[^1]: n\n",
	crlf: "Title\r\n===\r\n\r\na __b__\r\n_c_ d  \r\ne [ref]\r\n\r\n+ f _g_\r\n\r\n[ref]: /u\r\n",
	leadingBlanks: "\n\n\n\n__a__ _b_\n",
	oddLeadingBlanks: "\n\n\nStart __after__ blanks.\n\n\n",
	oneLeadingBlank: "\n__a__ b\n",
	trailingBlanks: "a _b_\n\n\n\n\n",
	blanksBetween: "a _b_\n\n\n\n\n__c__ d\n",
	blanksInQuote: "> a _b_\n>\n>\n>\n>\n> __c__\n",
	noNewline: "a __b__ _c_",
	chinese: "中文__注意__。_a_“b”**好：** 文\n",
};

const SPACE = "Markdown drops a space at the start of a block and at both ends of a cell, so the one that is left there is encoded.";
const HEADING = "A space in front of the closing #s belongs to them, so it is encoded.";
const LINE = "Markdown drops a space at the start of a line, so it goes in front of the line ending, or takes its place behind a mark.";
const BREAK = "A break of two spaces would take the space that is now in front of it along, so it becomes a backslash.";
const LAST_BREAK = "The space or the end behind the break would be dropped with the line ending, so it becomes a tag.";
const TILDE = "The tilde would join those of the mark that now follows it, so it is escaped.";
const ITEM = "An item cannot begin with an empty paragraph and go on behind a blank line. What follows leaves the item, byte for byte.";

const LINE_END = "A line ending that is now at the end of a block is written as the space that it stood for.";
const HEADING_END = "What closes or underlines a heading ends both halves of it, and an empty paragraph goes behind it.";
const START = "At the start of a block the underscores would open a mark, so they are escaped.";
const EMPTY = "A quote cannot begin, and an item can neither begin nor end, with an empty paragraph. No text is lost.";
const BLANKS = "The new blank lines go in front of the indentation or the quote mark of the block behind them.";
const NUMBERS = "The items behind the new one count on. Nothing else in them changes.";
const LINES = "The second block goes where the first one is written: in front of its underline, or with the marker and the indentation of its list.";
const ENDINGS = "New lines end with a line feed. The module never holds other line endings (`normalizeSource`).";

/** What changes more than the character, or the place of the split, and the marks around it, and why Markdown leaves no other way. */
export const FORCED: Record<string, { at: string[]; change: string; why: string }[]> = {
	emphasis: [
		{ at: ["delete at 1", "split at 2", "split at 7", "split at 10", "split at 13", "split at 15", "split at 21", "split at 25", "split at 27"], change: "encodes the space", why: SPACE },
		{ at: ["delete at 21"], change: "\"~ \" -> \"\\\\~\"", why: TILDE },
	],
	nested: [
		{ at: ["delete at 1", "split at 2", "split at 8", "split at 14", "split at 18"], change: "encodes the space", why: SPACE },
	],
	touching: [
		{ at: ["split at 3", "split at 6"], change: "encodes the space", why: SPACE },
	],
	setext: [
		{ at: ["join 11 to 13"], change: "\"__b__\\n=====\\n\\nSub *x*\\ntwo\\n---\" -> \"**b**Sub *x*\\ntwo\\n=====\"", why: LINES },
		{ at: ["join 22 to 25"], change: "\"\\n---\\n\\n***\\n\\n__bold__ _em_ *em* `code`\" -> \"**bold** _em_ *em* `code`\\n---\"", why: LINES },
		{ at: ["split at 6", "split at 9", "split at 16", "split at 29", "split at 32", "split at 35"], change: "encodes the space", why: SPACE },
		{ at: ["split at 11", "split at 22"], change: "\"\" -> \"\\n\\n\"", why: HEADING_END },
		{ at: ["split at 18"], change: "\"\" -> \"---\\n\\n&#32;\"", why: SPACE },
		{ at: ["split at 19"], change: "\"\" -> \" \\n---\\n\"", why: LINE_END },
	],
	closedHeading: [
		{ at: ["join 6 to 8"], change: "\"_c_ ##\\n\\n#\\tTab _e_\" -> \"*c*Tab _e_ ##\"", why: LINES },
		{ at: ["delete at 1", "split at 2", "split at 4", "split at 11"], change: "encodes the space", why: SPACE },
		{ at: ["split at 3", "split at 5"], change: "\"\" -> \"&#32; ##\\n\\n##\"", why: SPACE },
		{ at: ["delete at 5"], change: "\" _c_\" -> \"&#32;\"", why: HEADING },
		{ at: ["split at 6"], change: "\"\" -> \"\\n\\n\"", why: HEADING_END },
		{ at: ["split at 8"], change: "\"\" -> \" \\n\\n#\"", why: HEADING_END },
	],
	references: [
		{ at: ["split at 4", "split at 11", "split at 15", "split at 19", "split at 23", "split at 27", "split at 31"], change: "encodes the space", why: SPACE },
	],
	links: [
		{ at: ["delete at 1", "split at 2", "split at 7", "split at 13", "split at 33", "split at 37", "split at 46", "split at 49", "split at 53", "split at 64"], change: "encodes the space", why: SPACE },
	],
	escapes: [
		{ at: ["split at 3", "split at 7", "split at 11", "split at 15", "split at 17", "split at 19", "split at 23", "split at 25", "split at 27", "split at 29", "split at 31"], change: "encodes the space", why: SPACE },
	],
	entities: [
		{ at: ["delete at 1", "split at 2", "split at 6", "split at 8", "split at 11", "split at 14"], change: "encodes the space", why: SPACE },
	],
	breaks: [
		{ at: ["split at 4"], change: "\"  \" -> \"\\n\\n\\\\\"", why: BREAK },
		{ at: ["split at 5"], change: "\"  \" -> \"<br>\\n\"", why: LAST_BREAK },
		{ at: ["split at 9"], change: "\"\\\\\" -> \"<br>\\n\"", why: LAST_BREAK },
		{ at: ["split at 24"], change: "\"     \" -> \"\\n\\n\\\\\"", why: BREAK },
		{ at: ["split at 25"], change: "\"     \" -> \"<br>\\n\"", why: LAST_BREAK },
		{ at: ["split at 28"], change: "\"\" -> \"\\n&#32;\"", why: SPACE },
		{ at: ["split at 29"], change: "\"\" -> \" \\n\"", why: LINE_END },
		{ at: ["split at 34"], change: "encodes the space", why: SPACE },
	],
	lists: [
		{ at: ["join 13 to 19", "join 29 to 35", "join 47 to 53"], change: "moves lines", why: LINES },
		{ at: ["delete at 3", "split at 4", "delete at 10", "split at 11", "delete at 35", "split at 36", "split at 45", "delete at 56", "split at 57"], change: "encodes the space", why: SPACE },
		{ at: ["split at 35", "split at 37", "split at 38"], change: "renumbers", why: NUMBERS },
		{ at: ["delete at 42"], change: "\"j\\n   \" -> \"&#32;\"", why: SPACE },
		{ at: ["split at 43"], change: "\"   \" -> \"3) &#32;\"", why: SPACE },
		{ at: ["delete at 44"], change: "\"\\n   k\" -> \" \\n  \"", why: LINE },
		{ at: ["split at 44"], change: "\"\\n  \" -> \" \\n3)\"", why: LINE_END },
		{ at: ["delete at 53"], change: "not exact: \"m\" -> \"\"", why: ITEM },
		{ at: ["split at 54"], change: "not exact: \"\" -> \"- \\n\\n\"", why: EMPTY },
		{ at: ["split at 56"], change: "\"\" -> \"\\n\\n\"", why: BLANKS },
		{ at: ["split at 59"], change: "not exact: \"\" -> \"\\n\\n\"", why: EMPTY },
	],
	table: [
		{ at: ["delete at 6", "delete at 13"], change: "encodes the space", why: SPACE },
		{ at: ["delete at 8"], change: "\" _c_\" -> \"&#32;\"", why: SPACE },
		{ at: ["delete at 15"], change: "\" e\" -> \"&#32;\"", why: SPACE },
		{ at: ["delete at 22"], change: "\" h\" -> \"&#32;\"", why: SPACE },
	],
	quote: [
		{ at: ["delete at 2", "split at 3", "split at 10", "delete at 14", "split at 15", "delete at 22", "split at 23"], change: "encodes the space", why: SPACE },
		{ at: ["split at 2"], change: "not exact: \"\" -> \"\\n>\\n> \"", why: EMPTY },
		{ at: ["split at 5"], change: "\"\" -> \">\\n> &#32;\"", why: SPACE },
		{ at: ["split at 6"], change: "\"\\n\" -> \" \\n>\\n> \"", why: LINE_END },
		{ at: ["delete at 16"], change: "\"__e__  \" -> \"\\\\\"", why: BREAK },
		{ at: ["split at 17"], change: "\"  \" -> \"\\n>\\n>\\\\\"", why: BREAK },
		{ at: ["delete at 18"], change: "\"  \\n> f\" -> \"<br>\"", why: LAST_BREAK },
		{ at: ["split at 18"], change: "\"  \\n> \" -> \"<br>\\n>\\n>\"", why: LAST_BREAK },
		{ at: ["split at 22"], change: "not exact: \"\" -> \"\\n>>\\n>> \"", why: EMPTY },
	],
	code: [
		{ at: ["split at 4", "split at 8", "split at 10", "split at 12", "split at 16", "split at 20"], change: "encodes the space", why: SPACE },
	],
	inlineAtoms: [
		{ at: ["delete at 1", "split at 2", "split at 4", "split at 6", "split at 8", "split at 13"], change: "encodes the space", why: SPACE },
	],
	crlf: [
		{ at: ["join 6 to 8"], change: "\"\\r\\n===\\r\\n\\r\\na __b__\\r\\n_c_ d  \\r\\ne [ref]\" -> \"a __b__\\r\\n_c_ d  \\r\\ne [ref]\\r\\n===\"", why: LINES },
		{ at: ["split at 6", "split at 8", "split at 21"], change: "\"\\r\\n\\r\" -> \"\\n\\n\\n\"", why: ENDINGS },
		{ at: ["delete at 8", "split at 9", "split at 13", "split at 17", "delete at 25", "split at 26"], change: "encodes the space", why: SPACE },
		{ at: ["split at 11"], change: "\"\\r\\n\" -> \"\\n\\n&#32;\"", why: SPACE },
		{ at: ["delete at 12"], change: "\"\\r\\n_c_\" -> \" \"", why: LINE },
		{ at: ["split at 12"], change: "\"\\r\" -> \" \\n\"", why: ENDINGS },
		{ at: ["delete at 14"], change: "\"d  \" -> \"\\\\\"", why: BREAK },
		{ at: ["split at 15"], change: "\"  \" -> \"\\n\\n\\\\\"", why: BREAK },
		{ at: ["delete at 16"], change: "\"  \\r\\ne\" -> \"<br>\"", why: LAST_BREAK },
		{ at: ["split at 16"], change: "\"  \\r\" -> \"<br>\\n\"", why: LAST_BREAK },
	],
	leadingBlanks: [
		{ at: ["delete at 5", "split at 6"], change: "encodes the space", why: SPACE },
	],
	oddLeadingBlanks: [
		{ at: ["split at 8", "split at 14"], change: "encodes the space", why: SPACE },
	],
	oneLeadingBlank: [
		{ at: ["delete at 1", "split at 2"], change: "encodes the space", why: SPACE },
	],
	trailingBlanks: [
		{ at: ["delete at 1", "split at 2"], change: "encodes the space", why: SPACE },
	],
	blanksBetween: [
		{ at: ["delete at 1", "split at 2", "delete at 8", "split at 9"], change: "encodes the space", why: SPACE },
	],
	blanksInQuote: [
		{ at: ["delete at 2", "split at 3"], change: "encodes the space", why: SPACE },
		{ at: ["split at 2"], change: "not exact: \"\" -> \"\\n>\\n> \"", why: EMPTY },
		{ at: ["split at 9"], change: "\"\" -> \"\\n>\"", why: BLANKS },
	],
	noNewline: [
		{ at: ["delete at 1", "split at 2", "split at 4"], change: "encodes the space", why: SPACE },
	],
	chinese: [
		{ at: ["split at 3"], change: "\"_\" -> \"\\n\\n\\\\_\\\\\"", why: START },
		{ at: ["split at 4"], change: "\"_\" -> \"\\\\_\\n\\n\\\\\"", why: START },
		{ at: ["split at 16"], change: "encodes the space", why: SPACE },
	],
};

const INTERRUPT = "An empty item cannot interrupt a paragraph, so a blank line goes between the paragraph and the list that stood directly below it.";

/** The same for real files, whose places move: the shape of the change says which reason it is. */
export const FORCED_SHAPES: { shape: RegExp; why: string }[] = [
	{ shape: / -> "&?#32;"$|: encodes the space$/, why: SPACE },
	{ shape: /^split at \d+: "" -> "\\n&#32;"$/, why: SPACE },
	{ shape: /^split at \d+: parts the list from the paragraph$/, why: INTERRUPT },
	{ shape: /: renumbers$/, why: NUMBERS },
	{ shape: /: moves lines$/, why: LINES },
	{ shape: /^"(?:\\r)?\\n.* -> " (?:\\n.*)?"$/, why: LINE },
	{ shape: / -> "&#\d+;(?:"$|[*_])/, why: "A mark that ends or begins with punctuation cannot stand next to a letter, so the letter is encoded: `**bar:**&#87;hile`." },
];
