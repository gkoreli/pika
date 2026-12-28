/** The mark of a person or an agent, and the time beside it: the same in documents and in a docked conversation. */
import { Sparkle, UserRound } from "lucide-react";
import { formatDateTime } from "../lib/format";
import { uiIcon } from "./icons";
import { cx } from "./ui";

/**
 * A circle with a person for the owner, and one with a spark for an agent. Every agent has the same spark, so its name has
 * to stand beside it or be in the label of the control around it. `working` is for a place that knows it: a blue dot.
 */
export function Avatar({ kind, working = false }: { kind: "owner" | "agent"; working?: boolean }) {
	const Glyph = kind === "owner" ? UserRound : Sparkle;
	return (
		<span
			aria-hidden="true"
			className={cx(
				"relative inline-flex size-5 shrink-0 items-center justify-center rounded-full select-none",
				kind === "owner" ? "bg-person text-on-person" : "bg-agent text-on-agent",
			)}
			data-avatar={kind}
		>
			<Glyph {...uiIcon(14)} />
			{working && (
				<span className="absolute -right-0.5 -bottom-0.5 size-2 rounded-full bg-blue-glyph outline-2 outline-page" data-avatar-working="" />
			)}
		</span>
	);
}

const CLOCK = new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const DAY = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });

/** The time of today, or the day before that. Unlike "2 minutes ago" it stays true while it is shown. */
export function Time({ at }: { at: number }) {
	const date = new Date(at);
	return (
		<time dateTime={date.toISOString()} title={formatDateTime(at)} className="shrink-0 text-meta text-subtle tnum">
			{(date.toDateString() === new Date().toDateString() ? CLOCK : DAY).format(date)}
		</time>
	);
}
