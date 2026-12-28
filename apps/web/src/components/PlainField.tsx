/**
 * The bare `<input>` and `<textarea>` for fields that bring a look of their own: they behave as the shared `Input` does
 * under an input method and at undo (`useTextField`). Use these and not the elements, for all that takes words.
 */
import type { ComponentProps } from "react";
import { useTextField } from "../lib/composition";

export function PlainInput(props: ComponentProps<"input">) {
	return <input {...useTextField(props)} {...props} />;
}

export function PlainTextarea(props: ComponentProps<"textarea">) {
	return <textarea {...useTextField(props)} {...props} />;
}
