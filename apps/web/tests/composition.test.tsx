import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isComposing, useComposition } from "../src/lib/composition";

type Field = HTMLInputElement | HTMLTextAreaElement;
const TEXT = "Meet at 东门 today.";
const AT = TEXT.indexOf("东门");

const seen = vi.fn<(value: string) => void>();
const saved = vi.fn<(value: string) => void>();
const gaveUp = vi.fn();
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

function Plain({ tag: Tag, controlled }: { tag: "input" | "textarea"; controlled: boolean }) {
	const [value, setValue] = useState(TEXT);
	const composition = useComposition();
	return (
		<Tag
			{...composition}
			{...(controlled ? { value } : { defaultValue: TEXT })}
			onChange={(event: { target: Field }) => {
				seen(event.target.value);
				setValue(event.target.value);
			}}
			// The state, as the owners of controlled fields save it.
			onBlur={(event: { target: Field }) => saved(controlled ? value : event.target.value)}
			onKeyDown={(event: React.KeyboardEvent) => {
				if (isComposing(event)) return;
				if (event.key === "Escape") gaveUp();
				if (event.key === "Enter") saved(value);
			}}
		/>
	);
}

/** What the browser writes: past React, then an input event. */
const shows = (field: Field, value: string, caret: number, isComposing = true) => {
	Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
	field.setSelectionRange(caret, caret);
	act(() => void field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertCompositionText", isComposing })));
};
const state = (field: Field) => [field.value, field.selectionStart, field.selectionEnd, field.selectionDirection];
const letters = (field: Field, text: string, start = AT, end = AT + 2) => shows(field, TEXT.slice(0, start) + text + TEXT.slice(end), start + text.length);

const KINDS = [
	["controlled input", "input", true],
	["uncontrolled input", "input", false],
	["controlled textarea", "textarea", true],
	["uncontrolled textarea", "textarea", false],
] as const;

describe.each(KINDS)("a composition in a plain field: %s", (_, tag, controlled) => {
	const begin = (start = AT, end = AT + 2, direction: "forward" | "backward" = "backward") => {
		const field = render(<Plain tag={tag} controlled={controlled} />).container.querySelector<Field>(tag)!;
		field.focus();
		field.setSelectionRange(start, end, direction);
		fireEvent.compositionStart(field, { data: TEXT.slice(start, end) });
		letters(field, "dong", start, end);
		return field;
	};

	it.each(["forward", "backward"] as const)("gives the selection back after Escape, %s", (direction) => {
		const field = begin(AT, AT + 2, direction);
		fireEvent.keyDown(field, { key: "Escape", isComposing: true, keyCode: 229 });
		letters(field, "");
		fireEvent.compositionEnd(field, { data: "" });
		expect(state(field)).toEqual([TEXT, AT, AT + 2, direction]);
		expect(seen).toHaveBeenLastCalledWith(TEXT);
		expect(gaveUp).not.toHaveBeenCalled();
		fireEvent.blur(field);
		expect(saved.mock.calls).toEqual([[TEXT]]);
	});

	it("gives it back after Backspace has removed the last letter", () => {
		const field = begin();
		letters(field, "d");
		fireEvent.keyDown(field, { key: "Backspace", isComposing: true, keyCode: 229 });
		letters(field, "");
		fireEvent.compositionEnd(field, { data: "" });
		expect(state(field)).toEqual([TEXT, AT, AT + 2, "backward"]);
	});

	it("gives it back when the key comes after the end, as in Safari, and does not take the key", () => {
		const field = begin();
		letters(field, "");
		fireEvent.compositionEnd(field, { data: "" });
		fireEvent.keyDown(field, { key: "Escape", isComposing: false, keyCode: 229 });
		expect(state(field)).toEqual([TEXT, AT, AT + 2, "backward"]);
		expect(gaveUp).not.toHaveBeenCalled();
		// The next one is the field's own.
		fireEvent.keyDown(field, { key: "Escape", keyCode: 27 });
		expect(gaveUp).toHaveBeenCalledTimes(1);
	});

	it("gives it back when the letters go away only after the end", () => {
		const field = begin();
		fireEvent.compositionEnd(field, { data: "" });
		fireEvent.keyDown(field, { key: "Escape", isComposing: false, keyCode: 229 });
		letters(field, "");
		expect(state(field)).toEqual([TEXT, AT, AT + 2, "backward"]);
		expect(seen).toHaveBeenLastCalledWith(TEXT);
	});

	it("keeps a result, and takes a deletion after it for what it is", () => {
		const field = begin();
		letters(field, "北门");
		fireEvent.compositionEnd(field, { data: "北门" });
		expect(state(field)).toEqual(["Meet at 北门 today.", AT + 2, AT + 2, "none"]);
		letters(field, "");
		expect(field.value).toBe("Meet at  today.");
		fireEvent.blur(field);
		expect(saved.mock.calls).toEqual([["Meet at  today."]]);
	});

	it("leaves the text and the caret alone when nothing was selected", () => {
		const field = begin(AT, AT);
		letters(field, "", AT, AT);
		seen.mockClear();
		fireEvent.compositionEnd(field, { data: "" });
		expect(state(field).slice(0, 3)).toEqual([TEXT, AT, AT]);
		expect(seen).not.toHaveBeenCalled();
	});

	it("takes the next composition over the same selection", () => {
		const field = begin();
		letters(field, "");
		fireEvent.compositionEnd(field, { data: "" });
		fireEvent.compositionStart(field, { data: "东门" });
		letters(field, "北门");
		fireEvent.compositionEnd(field, { data: "北门" });
		expect(field.value).toBe("Meet at 北门 today.");
	});

	it("saves the letters on the screen when the field is left in the middle", () => {
		const field = begin();
		fireEvent.blur(field);
		fireEvent.compositionEnd(field, { data: "dong" });
		expect(saved.mock.calls).toEqual([["Meet at dong today."]]);
	});

	it("saves the text from before when the field is left with the letters gone and no end yet", () => {
		const field = begin();
		letters(field, "");
		fireEvent.blur(field);
		expect(saved.mock.calls).toEqual([[TEXT]]);
	});
});

it("keeps a browser from emptying a search field at the Escape of an input method only", () => {
	function Search() {
		return <input type="search" {...useComposition()} defaultValue={TEXT} />;
	}
	const field = render(<Search />).container.querySelector("input")!;
	// False when the default of the browser is prevented.
	expect(fireEvent.keyDown(field, { key: "Escape", isComposing: true, keyCode: 229 })).toBe(false);
	expect(fireEvent.keyDown(field, { key: "Escape", isComposing: false, keyCode: 229 })).toBe(false);
	expect(fireEvent.keyDown(field, { key: "a", isComposing: true, keyCode: 229 })).toBe(true);
	expect(fireEvent.keyDown(field, { key: "Escape", keyCode: 27 })).toBe(true);
});
