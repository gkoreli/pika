/** Says that an agent's node may not use documents, and lets the owner allow it on the spot. */
import { useState } from "react";
import { sanitize } from "../nodes/contract";
import { errorText } from "./hooks";
import type { DocumentAgentTarget, NodeUpdateRequired } from "./host";

/** Renders nothing when the agent may use documents, or when an older server does not say. */
export function DocumentAccessHint({
	target,
	notify,
}: {
	target: Pick<DocumentAgentTarget, "missingAccess"> | undefined;
	notify: (message: string, tone: "info" | "error") => void;
}) {
	const [busy, setBusy] = useState(false);
	const missing = target?.missingAccess;
	if (!missing) return null;
	const name = sanitize(missing.nodeName);
	const allow = async () => {
		setBusy(true);
		try {
			await missing.allow();
		} catch (error) {
			notify(`Could not allow documents for ${name}: ${errorText(error)}`, "error");
		} finally {
			setBusy(false);
		}
	};
	return (
		<p className="flex items-start gap-1.5 text-meta text-muted" role="status" data-missing-document-access="">
			<span className="min-w-0 flex-1 break-words">Agents on {name} cannot use documents yet.</span>
			<button
				type="button"
				disabled={busy}
				onClick={() => void allow()}
				aria-label={`Allow agents on ${name} to use documents`}
				className="-my-0.5 inline-flex h-6 shrink-0 items-center rounded-xs px-1 font-medium text-ink ws-ghost"
				data-allow-documents=""
			>
				{busy ? "Allowing…" : "Allow"}
			</button>
		</p>
	);
}

/** Says that a connected node lacks document tools, and opens that machine in Settings. */
export function NodeUpdateHint({ update }: { update: NodeUpdateRequired | undefined }) {
	if (!update) return null;
	const name = sanitize(update.nodeName);
	return (
		<p className="flex items-start gap-1.5 text-meta text-muted" role="status" data-update-node-documents={update.nodeId}>
			<span className="min-w-0 flex-1 break-words">Update pika-node on {name} to use documents.</span>
			<button
				type="button"
				onClick={update.openSettings}
				aria-label={`Open ${name} in Settings`}
				className="-my-0.5 inline-flex h-6 shrink-0 items-center rounded-xs px-1 font-medium text-blue-glyph ws-ghost"
				data-open-node-settings={update.nodeId}
			>
				Settings
			</button>
		</p>
	);
}
