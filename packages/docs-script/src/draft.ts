import {
	attrsAt,
	diffText,
	fromMarkup,
	newYText,
	plainText,
	type RichText,
	readRich,
	replaceText,
	richFromPlain,
	richToMarkup,
} from "@pika/docs-canvas";
import { byteLength, DocumentError, type JsonValue, DOCUMENT_LIMITS as LIMITS } from "@pika/documents";
import type { AgentThreadView } from "@pika/documents/authority";
import * as Y from "yjs";
import { limit, refuse } from "./runtime.ts";

export type Fields = Record<string, unknown>;
export type Operation = Fields & { op: string };
export type Ref = { $handle: string; $type: string };
export type Reply = { threadId: string; text: string };
export const ref = (id: string, type: string): Ref => ({ $handle: id, $type: type });
export const object = (value: unknown, name = "options"): Fields => {
	if (!value || typeof value !== "object" || Array.isArray(value)) refuse(`Expected an object for ${name}.`);
	return value as Fields;
};
export const string = (value: unknown, name: string): string => (typeof value === "string" ? value : refuse(`${name} must be a string.`));
export const number = (value: unknown, name: string): number =>
	typeof value === "number" && Number.isFinite(value) ? value : refuse(`${name} must be a finite number.`);
export const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
export const aliases: Record<string, string> = { width: "w", height: "h", fontSize: "size", backgroundColor: "fill", label: "text" };
export const normalize = (k: string) => (Object.hasOwn(aliases, k) ? aliases[k]! : k);

export interface Part {
	id: string;
	type: string;
	place: string;
	fields: Fields;
	base?: string;
	rich?: RichText;
}
export function richFields(rich: RichText) {
	return { text: plainText(rich), markup: richToMarkup(rich) };
}

/** Compute the same word edits as the native editor, retaining every untouched run. */
function preserving(old: RichText, next: string): RichText {
	const before = plainText(old);
	if (before === next) return old;
	const temp = new Y.Doc();
	try {
		const text = newYText(old);
		temp.getMap("local").set("text", text);
		const changes = diffText(before, next);
		if (changes.length > 256) limit("Too many separate replacements in one label. Edit it in smaller pieces.");
		temp.transact(() => {
			for (const { from, to, insert } of changes) replaceText(text, from, to, insert, attrsAt(old, from + 1));
		});
		return readRich(text);
	} finally {
		temp.destroy();
	}
}

/** A capability registry for only this document. Never index a host class with guest input. */
export abstract class Draft {
	abstract readonly kind: string;
	readonly parts = new Map<string, Part>();
	readonly prior = new Map<string, Fields>();
	readonly reads = new Map<string, Set<string>>();
	readonly ops: Operation[] = [];
	readonly lines: number[] = [];
	readonly replies: Reply[] = [];
	readonly pictures = new Set<string>();
	readonly notices = new Map<string, number>();
	readonly issues: { target: string; message: string }[] = [];
	readonly changed = new Map<string, Set<string>>();
	readonly threads: AgentThreadView[];
	readonly previous: "same" | "unknown" | "compare";
	currentLine = 1;
	private names = 0;
	private work = 0;
	private bytes = 0;
	private operations = 0;
	protected readonly made = new Set<string>();
	constructor(threads: AgentThreadView[], previous: Draft["previous"]) {
		this.threads = threads;
		this.previous = previous;
	}
	abstract handle(id: string, name: string, args: unknown[]): unknown;

	name() {
		return "$p" + ++this.names;
	}
	charge(units: number) {
		this.work += units;
		if (!Number.isFinite(this.work) || this.work > 500_000)
			limit("Too much host work. Cache the collection or measurement and use filtered queries.");
	}
	note(message: string) {
		this.notices.set(message, (this.notices.get(message) ?? 0) + 1);
	}
	track(place: string, id: string) {
		const ids = this.changed.get(place) ?? new Set<string>();
		ids.add(id);
		this.changed.set(place, ids);
	}
	queue(op: Operation) {
		this.bytes += byteLength(JSON.stringify(op));
		if (this.bytes > LIMITS.updateBytes || ++this.operations > 4000) limit("One script allows 4,000 changes and 4 MiB of operations.");
		this.ops.push(op);
		this.lines.push(this.currentLine);
	}
	part(value: unknown, type?: string): Part {
		const p = typeof value === "string" ? this.parts.get(value) : undefined;
		if (!p || (type && p.type !== type)) refuse(`No ${type ?? "item"} with id ${String(value).slice(0, 100)}. Use a current handle or id.`);
		return p;
	}
	token(p: Part) {
		return ref(p.id, p.type);
	}
	seen(p: Part, key: string) {
		const keys = this.reads.get(p.id) ?? new Set<string>();
		keys.add(key);
		this.reads.set(p.id, keys);
	}
	guard(p: Part, key: string) {
		if (this.previous === "same" || p.id.startsWith("$") || this.made.has(p.id) || this.reads.get(p.id)?.has(key)) return;
		const old = this.prior.get(p.id);
		const current = key === "*" ? p.fields : p.fields[key];
		if (old && same(key === "*" ? old : old[key], current)) {
			this.seen(p, key);
			return;
		}
		const value = JSON.stringify(current ?? null).slice(0, 320);
		throw DocumentError.conflict(
			`${p.id}.${key} changed or has no retained observation. Current value: ${value}. Compare it with the expected value before writing.`,
			[{ address: p.id, field: key, current: value }],
		);
	}
	fields(spec: Fields) {
		const result: Fields = Object.create(null);
		for (const [name, raw] of Object.entries(spec)) {
			const key = normalize(name);
			if (key !== name) this.note(`${name} means ${key}`);
			if (Object.hasOwn(result, key)) refuse(`Give only one spelling for ${key}.`);
			if (["fill", "color", "stroke"].includes(key) && raw === "accent1") {
				this.note("accent1 means accent");
				result[key] = "accent";
			} else result[key] = raw;
		}
		return result;
	}
	plainEdit(old: RichText | undefined, text: string): RichText {
		const previous = old && plainText(old);
		if (!old || !previous) return richFromPlain(text);
		this.charge(Math.min(130000, Math.ceil((text.length * previous.length) / 32)));
		return preserving(old, text);
	}
	words(p: Part, patch: Fields) {
		if (!("text" in patch || "markup" in patch)) return;
		if ("text" in patch && "markup" in patch) refuse("Choose either text or markup.");
		const old = p.rich;
		const raw = patch.markup ?? patch.text;
		this.charge(1 + Math.ceil((JSON.stringify(raw)?.length ?? 0) / 8));
		if (typeof raw === "string" && raw.length > 32768) limit("One label can have at most 32,768 characters.");
		let rich: RichText;
		if ("markup" in patch) rich = fromMarkup(string(raw, "markup"), { maths: this.kind === "diagram" });
		else if (Array.isArray(raw))
			rich = raw.flatMap((v) => richFromPlain(string(v, "bullet")).map((para) => ({ ...para, attrs: { list: "bullet" as const } })));
		else {
			const text = string(raw, "text");
			if (/\*[^*\n]+\*|^\s*[-*] /m.test(text))
				this.issues.push({
					target: p.id,
					message: "This plain text contains visible markup. Set markup for formatting or use an array for bullets.",
				});
			rich = this.plainEdit(old, text);
		}
		p.rich = rich;
		delete patch.markup;
		patch.text = richToMarkup(rich, { maths: this.kind === "diagram" });
		Object.assign(p.fields, richFields(rich));
	}
	read(p: Part, key: string): unknown {
		const name = normalize(key);
		if (key !== name) this.note(`${key} means ${name}`);
		if (!Object.hasOwn(p.fields, name)) refuse(`There is no ${key} on a ${p.type}. Use ${Object.keys(p.fields).slice(0, 24).join(", ")}.`);
		this.seen(p, name);
		return p.fields[name];
	}
	search(items: Part[], method: string, query: unknown) {
		this.charge(items.length);
		const fields = typeof query === "string" ? { type: query } : object(query ?? {});
		for (const key of Object.keys(fields))
			if (!["id", "type", "text", "contains", "placeholder", "shape", "parent", "from", "to"].includes(key))
				refuse(`Unknown query field ${key}. Use type, text, contains or id.`);
		const list = items.filter((p) =>
			Object.entries(fields).every(([k, v]) => {
				if (k === "contains") return String(p.fields.text ?? "").includes(string(v, "contains"));
				return (k === "id" ? p.id : k === "type" ? p.type : p.fields[k]) === v;
			}),
		);
		if (method === "one") {
			if (list.length !== 1)
				refuse(
					`Expected one match, found ${list.length}. Candidates: ${list
						.slice(0, 5)
						.map((p) => p.id)
						.join(", ")}.`,
				);
			return this.token(list[0]!);
		}
		if (method === "inspect") return list.map(({ id, type, fields }) => ({ id, type, ...fields }));
		return list.map((p) => this.token(p));
	}
	protected target(address: string): unknown {
		const part = this.parts.get(address);
		return part ? this.token(part) : null;
	}
	dispatch = (id: string, method: string, args: unknown[], line = 1): unknown => {
		this.currentLine = line;
		this.charge(1);
		if (id === "doc" && method === "kind") return this.kind;
		if (id === "doc" && method === "get")
			return this.target(string(args[0], "id")) ?? refuse("No item with that id. Read the document for current ids.");
		if (id === "doc" && method === "show") {
			for (const value of args) this.pictures.add(this.part(value).place);
			return null;
		}
		if (id === "doc" && method === "read" && args[0] === "comments") {
			return this.threads.map((t) => ref(t.id, "thread"));
		}
		const thread = this.threads.find((t) => t.id === id);
		if (thread) {
			if (method === "reply") {
				if (this.replies.some((r) => r.threadId === id)) refuse("Reply only once per thread.");
				this.replies.push({ threadId: id, text: string(args[0], "reply") });
				return null;
			}
			if (method === "read") {
				const key = string(args[0], "property");
				if (key === "target") {
					return !thread.detached && thread.address ? this.target(thread.address) : null;
				}
				if (["quote", "place", "address", "rangeIds", "messages", "status"].includes(key)) return thread[key as keyof AgentThreadView];
			}
			refuse("Read target, quote or messages, or use reply(text).");
		}
		return this.handle(id, method, args);
	};
}

export function resolveIds(value: JsonValue, created: Record<string, string>): JsonValue {
	if (typeof value === "string") return Object.hasOwn(created, value) ? created[value]! : value;
	if (Array.isArray(value)) return value.map((item) => resolveIds(item, created));
	if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveIds(v, created)]));
	return value;
}
