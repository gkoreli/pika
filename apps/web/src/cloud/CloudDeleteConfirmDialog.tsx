import { ConfirmDialog } from "../components/ui";
import type { CloudConversationSummary, CloudVerifiedExportReceipt } from "../lib/cloud";

function displayCloudTitle(conv: Pick<CloudConversationSummary, "name" | "id">): string {
	const name = conv.name?.trim();
	return name ? name : "Untitled conversation";
}

export interface CloudDeleteConfirmDialogProps {
	conversation: CloudConversationSummary;
	drainMode: boolean;
	verifiedReceipt?: CloudVerifiedExportReceipt | undefined;
	hasVerifiedExport: boolean;
	onConfirm: () => void;
	onCancel: () => void;
}

/**
 * Shared confirmation dialog for permanently deleting a Cloud Conversation from either the left
 * sidebar row menu or the conversation canvas. For sealed / drain-mode deletes, requires a
 * verified NDJSON export receipt so the server's conditional delete check (`expectedSealedEntryId`
 * + `expectedSealedSha256`) succeeds.
 */
export function CloudDeleteConfirmDialog({
	conversation,
	drainMode,
	verifiedReceipt,
	hasVerifiedExport,
	onConfirm,
	onCancel,
}: CloudDeleteConfirmDialogProps) {
	const isSealed = conversation.lifecycleState === "sealed";
	const isSealPending = Boolean(conversation.sealPending) && !isSealed;
	const requiresVerifiedExport = isSealed || isSealPending || drainMode;
	const expectedSha = verifiedReceipt?.sealedSha256 ?? conversation.sealedSha256 ?? null;
	const expectedEntryId = verifiedReceipt?.sealedEntryId ?? conversation.sealedEntryId ?? null;

	const confirmDisabled = requiresVerifiedExport && (!isSealed || !hasVerifiedExport);

	return (
		<ConfirmDialog
			label="delete-cloud-conversation"
			title={`Delete “${displayCloudTitle(conversation)}”?`}
			confirmLabel="Delete conversation"
			confirmDisabled={confirmDisabled}
			onConfirm={() => {
				if (confirmDisabled) return;
				onConfirm();
			}}
			onCancel={onCancel}
		>
			<div className="space-y-3 text-ui text-muted">
				<p>This permanently deletes this Cloud Conversation, withdraws its Archive mirror stream, and queues durable storage cleanup.</p>

				{requiresVerifiedExport && (!isSealed || !hasVerifiedExport) && (
					<p className="rounded-sm border border-yellow/30 bg-yellow-soft px-3 py-2 text-talk text-yellow">
						{isSealPending
							? "Sealing confirmation is in progress. Wait for sealing to complete, then export and verify NDJSON before deleting."
							: isSealed
								? "Export and verify this sealed conversation's NDJSON checksum before deleting."
								: "Seal, export, and verify this conversation's NDJSON checksum before deleting in drain mode."}
					</p>
				)}

				{requiresVerifiedExport && isSealed && hasVerifiedExport && (
					<div className="rounded-sm border border-line bg-soft px-3 py-2 text-meta text-muted" data-cloud-sealed-delete-checks="">
						Export checksum verified
						{expectedEntryId !== null ? ` (entry #${expectedEntryId}` : ""}
						{expectedSha
							? `${expectedEntryId !== null ? " · " : " ("}sha256 ${expectedSha.slice(0, 12)}…)`
							: expectedEntryId !== null
								? ")"
								: ""}
						.
					</div>
				)}
			</div>
		</ConfirmDialog>
	);
}
