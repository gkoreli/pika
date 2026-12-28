import type { LinkValue } from "@pika/documents/table";
import { accept, type ColumnTypeModule, COUNTS, type Parsed, refuse } from "../column-type.ts";
import { textSortKey, wellFormed } from "../strings.ts";

function link(address: string, title: string): Parsed<LinkValue> {
	let url = wellFormed(address).trim();
	if (/^[^\s@/:?#]+@[^\s@/:?#]+\.[^\s@/:?#]+$/.test(url)) url = `mailto:${url}`;
	// "example.com/x", but not "file.txt:5" or a word.
	else if (/^(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}(?::\d+)?(?:[/?#]\S*)?$/u.test(url)) url = `https://${url}`;
	const [, scheme, rest] = /^(https?:\/\/(?=[^\s/?#])|mailto:(?=[^\s@]+@)|tel:(?=[+\d(]))([^\s\p{Cc}]+)$/iu.exec(url) ?? [];
	if (!scheme || !rest) return refuse("invalid", `${JSON.stringify(address)} is not a link of the kind https, http, mailto, or tel`);
	const name = wellFormed(title).trim().replace(/\s+/g, " ");
	// "](" ends the title in `toText`.
	return accept({ url: scheme.toLowerCase() + rest.replaceAll("](", "%5D("), ...(name && { title: name }) });
}
const shown = ({ url, title }: LinkValue) => title ?? url.replace(/^(?:https?:\/\/|mailto:|tel:)/, "");

/** An address, or `[title](address)`. "example.com" gets https. Sort key: string, as for a text, of the title or the address without its scheme. */
export const linkType: ColumnTypeModule<"link"> = {
	type: "link",
	editable: true,
	groupable: false,
	sortKeyKind: "string",
	operators: ["is", "is_not", "contains", "not_contains", "starts_with", "ends_with", "is_empty", "is_not_empty"],
	summaries: COUNTS,
	validate(value) {
		if (typeof value !== "object" || value === null || Array.isArray(value) || typeof value.url !== "string") {
			return refuse("invalid", 'A link is { "url": "https://…", "title": "…" }');
		}
		if (value.title !== undefined && typeof value.title !== "string") return refuse("invalid", "The title of a link is a text");
		return link(value.url, value.title ?? "");
	},
	parse(text) {
		const [, title, url] = /^\s*\[(.*)\]\((\S+)\)\s*$/s.exec(text) ?? [];
		return url === undefined ? link(text, "") : link(url, title!);
	},
	format: (value) => value.title ?? value.url,
	toText: ({ url, title }) => (title === undefined ? url : `[${title}](${url})`),
	sortKey: (value) => value && textSortKey(shown(value)),
};
