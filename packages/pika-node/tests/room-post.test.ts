/** What a room gets of a bot's answer: all of it, or a cut one that says so (`room-post.ts`). */
import { describe, expect, it } from "vitest";
import { matchesBotSlugMention } from "../src/bot.ts";
import { sessionLink } from "../src/bot-failure.ts";
import { cutNote, keptAnswer, MAX_ROOM_JSON_BYTES, MAX_ROOM_TEXT_BYTES, roomPost } from "../src/room-post.ts";

const LINK = sessionLink("https://me:pw@pika.example/base/@x/u/7/", `sess_${"0".repeat(24)}`)!;
const CUT = `Cut here, the answer is longer. [Open session](${LINK})`;
const LATE = "Written on 25 September at 23:55, posted late because the connection was lost.";
const bytes = (text: string) => Buffer.byteLength(text);
/** Through the store, as `bot.ts` does it. */
const post = (answer: string, late?: string) => roomPost(keptAnswer(answer), late, LINK);
/** A cut post without its last sentence; it checks both limits, and that no character is broken. */
const cutBody = (text: string, late?: string): string => {
	expect(text.endsWith(`\n\n${CUT}`)).toBe(true);
	expect(bytes(text)).toBeLessThanOrEqual(MAX_ROOM_TEXT_BYTES);
	expect(bytes(JSON.stringify(text))).toBeLessThanOrEqual(MAX_ROOM_JSON_BYTES);
	expect(text).toBe(Buffer.from(text).toString());
	const body = text.slice(0, -CUT.length - 2);
	if (!late) return body;
	expect(body.startsWith(`${late}\n\n`)).toBe(true);
	return body.slice(late.length + 2);
};

describe("roomPost", () => {
	it.each([
		["plain", "a", MAX_ROOM_TEXT_BYTES],
		["CJK", "漢", Math.floor(MAX_ROOM_TEXT_BYTES / 3)],
		["emoji", "😀", MAX_ROOM_TEXT_BYTES / 4],
		["text that doubles in JSON", '"', (MAX_ROOM_JSON_BYTES - 2) / 2],
		["line ends", "\n", (MAX_ROOM_JSON_BYTES - 2) / 2],
	])("%s: an answer up to the limit is unchanged, one character more is cut", (_name, unit, most) => {
		const fill = (count: number) => (unit === "\n" ? `x${unit.repeat(count - 1)}y` : unit.repeat(count));
		expect(post(fill(most - 1))).toBe(fill(most - 1));
		expect(post(fill(most))).toBe(fill(most));
		const body = cutBody(post(fill(most + 1)));
		expect(fill(most + 1).startsWith(body)).toBe(true);
		// The cut takes no more than it must.
		if (unit !== "\n") expect(bytes(JSON.stringify(body))).toBeGreaterThan(unit === '"' ? MAX_ROOM_JSON_BYTES - 200 : MAX_ROOM_TEXT_BYTES - 200);
	});

	it("keeps spaces and line ends of an answer that fits", () => {
		const answer = "    indented code\r\n\ttab \n\n";
		expect(post(answer)).toBe(answer);
	});

	it("cuts an answer that would fit without the late note", () => {
		const answer = "line of text\n".repeat(2_520).padEnd(MAX_ROOM_TEXT_BYTES, "b");
		expect(post(answer)).toBe(answer);
		const body = cutBody(post(answer, LATE), LATE);
		expect(body.split("\n").every((line) => line === "line of text")).toBe(true);
	});

	it("cuts at the end of a line", () => {
		const lines = Array.from({ length: 2_000 }, (_, i) => `Line ${i} with some words, ${"漢".repeat(i % 20)}.`);
		const body = cutBody(post(lines.join("\n")));
		const kept = body.split("\n");
		expect(kept).toEqual(lines.slice(0, kept.length));
		expect(bytes(`${body}\n${lines[kept.length]}\n\n${CUT}`)).toBeGreaterThan(MAX_ROOM_TEXT_BYTES);
		// A line that is long but not longer than a room takes stays whole or goes whole.
		expect(cutBody(post(`first\n${"word ".repeat(6_553)}`))).toBe("first");
	});

	it("cuts one line that is too long at a space, else between characters, also joined ones", () => {
		const words = cutBody(post(`Intro\n${"word ".repeat(20_000)}`));
		expect(words).toMatch(/^Intro\n(word )*word$/);
		expect(bytes(words)).toBeGreaterThan(MAX_ROOM_TEXT_BYTES - 200);
		for (const joined of ["👩‍👩‍👧‍👦", "🇩🇪", "👍🏽", "e\u0301"]) {
			for (const shift of ["", "a", "ab", "abc"]) {
				const body = cutBody(post(shift + joined.repeat(20_000)));
				expect(body.slice(shift.length).replaceAll(joined, "")).toBe("");
			}
		}
		// A space far away is no place to cut.
		expect(bytes(cutBody(post(`結果: ${"漢".repeat(20_000)}`)))).toBeGreaterThan(MAX_ROOM_TEXT_BYTES - 200);
	});

	it.each([
		["```ts", "", "```"],
		["~~~~ md", "", "~~~~"],
		["   ```", "   ", "   ```"],
		["- ~~~", "  ", "  ~~~"],
		["1. text\n\n   ````js", "   ", "   ````"],
		["> ```", "> ", "> ```"],
		["> - ```", ">   ", ">   ```"],
	])("closes the code block %j that the cut leaves open", (open, prefix, close) => {
		const code = `${prefix}const a = 1; // \`\`\` ~~~\n`;
		for (const late of [undefined, LATE]) {
			const body = cutBody(post(`Text\n\n${open}\n${code.repeat(3_000)}${close}\nafter`, late), late);
			expect(body.endsWith(`\n${close}`)).toBe(true);
			expect(body.slice(0, -close.length - 1).endsWith(`\n${code.trimEnd()}`)).toBe(true);
		}
		// One line of code that is too long, and a block that is closed again before the cut.
		expect(cutBody(post(`${open}\n${prefix}${"x".repeat(80_000)}`)).endsWith(`x\n${close}`)).toBe(true);
		expect(cutBody(post(`${open}\n${code}${close}\n\n${"some text\n".repeat(5_000)}`)).endsWith("some text")).toBe(true);
	});

	it("does not take a block for open that a dividing line, a paragraph, or the end of its list keeps from being one", () => {
		const text = "end of it\n".repeat(5_000);
		for (const [start, close] of [["- a\n  ```\n  code", ""], ["    ```", ""], ["`a` ``` b", ""], ["* * *\n  ~~~", "\n  ~~~"], ["text\n2. two\n   ```", "\n   ```"], ["- a\nb\n  ```\n", ""], ["-\t~~~\n\tcode\n- b", ""], ["    code\n\n-\n  ~~~", ""], ["-\n\n  ~~~", "\n  ~~~"]]) {
			const body = cutBody(post(`${start}\n${text}`));
			expect([start, body.endsWith(`end of it${close}`)]).toEqual([start, true]);
		}
	});

	it("cuts before a code block of which only the first line would be left", () => {
		const head = "ab\n".repeat(10_880);
		const body = cutBody(post(`${head}~~~~\n${"y".repeat(300)}\n~~~~\n${"z\n".repeat(2_000)}`));
		expect(body).toBe(head.trimEnd());
	});

	it("does not make a call out of the start of a longer name", () => {
		for (let shift = 0; shift < 14; shift++) {
			const name = "@ops-bot-2.x_y";
			// Between characters, with the limit at each place of the name.
			const room = MAX_ROOM_TEXT_BYTES - bytes(`\n\n${CUT}`);
			const body = cutBody(post(`${"漢".repeat(100)}${"é".repeat((room - 300 - shift - (shift % 2)) / 2)}${shift % 2 ? "x" : ""}${name}${"é".repeat(9_000)}`));
			expect(matchesBotSlugMention(body, "ops-bot")).toBe(body.includes(name) && matchesBotSlugMention(name, "ops-bot"));
			expect(body.includes("@") && !body.includes(name)).toBe(false);
		}
		expect(cutBody(post(`@${"a".repeat(80_000)}`)).length).toBeGreaterThan(30_000);
	});

	it("has a sentence without a call, and without a link when there is no server", () => {
		expect(cutNote(LINK)).toBe(CUT);
		expect(cutNote(undefined)).toBe("Cut here, the answer is longer.");
		expect(roomPost(keptAnswer("a ".repeat(40_000)), undefined, undefined).endsWith("a\n\nCut here, the answer is longer.")).toBe(true);
		expect(LINK).toBe("https://pika.example/base/%40x/u/7/s/sess_000000000000000000000000");
		expect(CUT).not.toMatch(/@|me:pw/);
		expect(sessionLink(undefined, "s")).toBeUndefined();
	});
});
