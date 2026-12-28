import { COLOR_TOKENS, type Color, type Theme } from "./types.ts";

export const isHex = (value: unknown): value is string => typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);

/** "#rrggbb" of a token or colour. */
export function resolveColor(color: Color, theme: Theme): string {
	if (color.startsWith("#")) return color;
	const value = theme.colors[color as keyof Theme["colors"]];
	if (!value) throw new Error(`Unknown colour "${color}". Use "#rrggbb" or one of: ${COLOR_TOKENS.join(", ")}`);
	return value;
}
