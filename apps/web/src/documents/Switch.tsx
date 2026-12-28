/**
 * The switch of Documents: a few parts of which one is chosen, as the views of a document. How a part looks when it is
 * chosen, pointed at, or focused is said only here, so that every switch in the bar and in the canvas agrees.
 */
import type { ComponentProps } from "react";
import { ToggleGroup, ToggleGroupItem } from "../components/ui-shadcn/toggle-group";
import { cx } from "../components/ui";

/** Pointing at a part changes its words only: with a ground it would look more chosen than the chosen one. */
const PART = cx(
	"text-subtle hover:bg-transparent hover:text-ink",
	"data-pressed:bg-raised data-pressed:text-ink data-pressed:shadow-xs data-pressed:hover:bg-raised",
	"dark:data-pressed:bg-line-strong dark:data-pressed:shadow-none dark:data-pressed:hover:bg-line-strong",
	"focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-[-2px] focus-visible:outline-blue-glyph",
);

/** `onChoose` gets the part that was chosen; a press on the chosen one leaves it chosen. */
export function Switch<Value extends string>({
	label,
	value,
	onChoose,
	children,
	...props
}: { label: string; value: Value; onChoose: (value: Value) => void } & Omit<ComponentProps<"div">, "defaultValue" | "onChange" | "dir" | "className" | "style">) {
	return (
		<ToggleGroup size="sm" aria-label={label} className="border-0 bg-soft" value={[value]} onValueChange={([next]) => next && onChoose(next as Value)} {...props}>
			{children}
		</ToggleGroup>
	);
}

/** `icon`: the part shows only an icon, and needs an `aria-label`. */
export function SwitchItem({ icon = false, ...props }: Omit<ComponentProps<typeof ToggleGroupItem>, "className" | "size" | "fullWidth"> & { icon?: boolean }) {
	return <ToggleGroupItem size="sm" className={cx(PART, icon && "w-6.5 px-0")} {...props} />;
}
