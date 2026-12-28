/**
 * shadcn/ui's toggle group (Base UI flavour, `registry/bases/base/ui/toggle-group.tsx`; MIT, see SHADCN-LICENSE),
 * styled as Pika's recessed segmented control (`bg-soft` track with an elevated `bg-raised` pressed segment).
 */
import { Toggle as TogglePrimitive } from "@base-ui/react/toggle";
import { ToggleGroup as ToggleGroupPrimitive } from "@base-ui/react/toggle-group";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "./utils";

const toggleGroupVariants = cva("shrink-0 items-stretch gap-0.5 rounded-sm border border-line bg-sidebar p-0.5", {
	variants: {
		size: {
			sm: "h-7",
			md: "h-7",
		},
		fullWidth: {
			false: "inline-flex",
			true: "flex w-full",
		},
	},
	defaultVariants: { size: "md", fullWidth: false },
});

const toggleGroupItemVariants = cva(
	"inline-flex items-center justify-center rounded-xs font-medium whitespace-nowrap text-muted transition-colors duration-[120ms] hover:text-ink focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-[-2px] focus-visible:outline-blue-glyph data-pressed:bg-raised data-pressed:text-ink",
	{
		variants: {
			size: {
				sm: "px-2.5 text-ui",
				md: "px-3 text-ui",
			},
			fullWidth: {
				false: "",
				true: "min-w-0 flex-1",
			},
		},
		defaultVariants: { size: "md", fullWidth: false },
	},
);

function ToggleGroup<Value extends string>({
	className,
	size,
	fullWidth,
	...props
}: ToggleGroupPrimitive.Props<Value> & VariantProps<typeof toggleGroupVariants>) {
	return <ToggleGroupPrimitive data-slot="toggle-group" className={cn(toggleGroupVariants({ size, fullWidth }), className)} {...props} />;
}

function ToggleGroupItem({
	className,
	size,
	fullWidth,
	...props
}: TogglePrimitive.Props & VariantProps<typeof toggleGroupItemVariants>) {
	return <TogglePrimitive data-slot="toggle-group-item" className={cn(toggleGroupItemVariants({ size, fullWidth }), className)} {...props} />;
}

export { ToggleGroup, ToggleGroupItem, toggleGroupItemVariants, toggleGroupVariants };
