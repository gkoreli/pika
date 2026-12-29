import type { AgentRef, AgentWrites, DocAnchor, ProposalRef } from "./types.ts";

/**
 * Everything the owner does to a document besides editing its content. Ids are made by the client, so a command can be
 * repeated after a lost answer without doing anything twice.
 */
export type DocumentCommand =
	| { type: "agent.writes"; mode: AgentWrites }
	| { type: "proposal.accept" | "proposal.reject"; items: ProposalRef[] }
	| { type: "proposal.reopen"; item: ProposalRef }
	| { type: "rename"; title: string; expectedTitle?: string }
	| { type: "thread.create"; threadId: string; messageId: string; anchor: DocAnchor; text: string }
	| { type: "thread.reply"; threadId: string; messageId: string; text: string }
	| { type: "thread.delete"; threadId: string }
	| { type: "thread.resolve"; threadId: string }
	| { type: "thread.reopen"; threadId: string }
	| { type: "message.edit"; threadId: string; messageId: string; text: string }
	| { type: "batch.create" | "batch.send"; batchId: string; threadIds: string[]; to: AgentRef; note?: string }
	| { type: "batch.announced"; batchId: string }
	| { type: "change.keep"; changeId: string; placeKey?: string }
	| { type: "change.revert"; changeId: string; placeKey?: string }
	| { type: "change.undoRevert"; changeId: string; placeKey?: string }
	| { type: "version.create"; versionId: string; name: string }
	| { type: "version.name"; versionId: string; name: string | null }
	| { type: "version.restore"; versionId: string; newVersionId: string };
