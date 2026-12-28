/**
 * shadcn/ui's input (Base UI flavour, `registry/bases/base/ui/input.tsx`; MIT, see SHADCN-LICENSE), styled with
 * Pika's unified tokens: 28 px, monospace for paths and branch names, and the blue ring on focus.
 */
import { Input as InputPrimitive } from "@base-ui/react/input";
import { useTextField } from "../../lib/composition";
import { cn } from "./utils";

export const INPUT =
	"h-7 w-full min-w-0 rounded-sm border border-line-strong bg-raised px-2.5 font-mono text-ui text-ink outline-none placeholder:text-subtle focus:border-blue-glyph focus:shadow-[0_0_0_2px_var(--color-blue-soft)] aria-invalid:border-red-glyph";

function Input({ className, ...props }: InputPrimitive.Props) {
	return <InputPrimitive data-slot="input" className={cn(INPUT, className)} {...useTextField(props)} {...props} />;
}

export { Input };
