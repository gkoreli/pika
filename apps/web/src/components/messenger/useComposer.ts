import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { useApi } from "../../lib/api";
import { isComposing } from "../../lib/composition";
import { plural } from "../../lib/format";
import { MAX_TEXT_BYTES, RELAY_EVENTS_KEY, RELAY_ROOMS_KEY, relayRoomKey, utf8Length } from "../../lib/relay";
import { sendRelayIdempotent } from "../../lib/relaySend";
import type { RelayRoom } from "../../lib/types";
import type { ThreadDraftMeta } from "../../nodes/message-drafts";
import { buildMentionCandidates, detectActiveMention, formatError, names } from "./helpers";
import type { DmThread, MentionCandidate, ReplyDraft, SendFeedback, ThreadSelection } from "./types";
import { useThreadDraft } from "./useThreadDraft";

export interface ComposerController {
	inputRef: RefObject<HTMLTextAreaElement | null>;
	/** For the field: what an input method needs, and the draft. */
	fieldProps: Partial<ReturnType<typeof useThreadDraft>["fieldProps"]>;
	text: string;
	urgent: boolean;
	selectedMentions: ReadonlySet<string>;
	sending: boolean;
	sendFeedback: SendFeedback | null;
	activeMentionMatch: { query: string; atIndex: number } | null;
	mentionCandidates: MentionCandidate[];
	activeMentionIndex: number;
	bytes: number;
	tooLong: boolean;
	canSend: boolean;
	mentionHint: string;
	onTextChange: (value: string, cursor: number) => void;
	onCursorChange: (cursor: number) => void;
	onToggleUrgent: () => void;
	onToggleMention: (token: string) => void;
	onInsertMention: (candidate: MentionCandidate) => void;
	onKeyDown: (e: ReactKeyboardEvent<HTMLTextAreaElement>) => void;
	onSend: () => Promise<void>;
	focusInput: () => void;
}

export function useComposer({
	resolvedSelection,
	resolvedKey,
	resolvedKeyRef,
	activeRoom,
	activeDm,
	replyTo,
	onClearReply,
	onReplySent,
	onRestoreReply,
	onWrite,
	onMessageSent,
}: {
	resolvedSelection: ThreadSelection | null;
	resolvedKey: string;
	resolvedKeyRef: RefObject<string>;
	activeRoom?: RelayRoom;
	activeDm?: DmThread;
	replyTo: ReplyDraft | null;
	onClearReply: () => void;
	/** Its message is posted. The owner can have chosen another one meanwhile. */
	onReplySent: (sent: ReplyDraft | null) => void;
	/** Restores a persisted reply target when returning to a thread or after a failed send. */
	onRestoreReply?: (reply: ReplyDraft | null) => void;
	onWrite: () => void;
	onMessageSent: () => void;
}): ComposerController {
	const api = useApi();
	const queryClient = useQueryClient();
	const inputRef = useRef<HTMLTextAreaElement>(null);

	const { text, meta, setMeta, setText, composingRef, send, fieldProps } = useThreadDraft(resolvedKey, inputRef);
	const [cursorPos, setCursorPos] = useState(0);
	const [dismissedMentionAt, setDismissedMentionAt] = useState<number | null>(null);
	const [activeMentionIndex, setActiveMentionIndex] = useState(0);
	const [urgent, setUrgent] = useState(() => Boolean(meta?.urgent));
	const [selectedMentions, setSelectedMentions] = useState<ReadonlySet<string>>(() => new Set(meta?.mentions ?? []));
	const [sending, setSending] = useState(false);
	const [sendFeedback, setSendFeedback] = useState<SendFeedback | null>(null);

	const [prevThreadKey, setPrevThreadKey] = useState(resolvedKey);
	if (prevThreadKey !== resolvedKey) {
		setPrevThreadKey(resolvedKey);
		setSelectedMentions(new Set(meta?.mentions ?? []));
		setSendFeedback(null);
		setDismissedMentionAt(null);
		setCursorPos(0);
		setUrgent(Boolean(meta?.urgent));
	}

	const buildMeta = (next: { mentions?: ReadonlySet<string>; urgent?: boolean; reply?: ReplyDraft | null } = {}): ThreadDraftMeta | undefined => {
		const m = [...(next.mentions ?? selectedMentions)];
		const u = next.urgent ?? urgent;
		const r = next.reply !== undefined ? next.reply : replyTo;
		if (m.length === 0 && !u && !r) return undefined;
		return {
			...(m.length > 0 ? { mentions: m } : {}),
			...(u ? { urgent: true } : {}),
			...(r ? { replyTo: { id: r.id, text: r.preview, sender: r.sender } } : {}),
		};
	};

	// Keep mentions, urgency ("Notify"), and reply target synced when switching threads, reloading, or after a failed send.
	const lastMetaSigRef = useRef<string>("");
	useEffect(() => {
		const sig = `${resolvedKey}\0${JSON.stringify(meta ?? null)}`;
		if (lastMetaSigRef.current === sig) return;
		lastMetaSigRef.current = sig;
		if (!meta) return;
		if (meta.urgent !== undefined) setUrgent(Boolean(meta.urgent));
		if (meta.mentions && meta.mentions.length > 0) setSelectedMentions(new Set(meta.mentions));
		if (meta.replyTo && onRestoreReply) {
			onRestoreReply({
				id: meta.replyTo.id,
				sender: meta.replyTo.sender ?? "",
				preview: meta.replyTo.text ?? "",
			});
		}
	}, [meta, onRestoreReply, resolvedKey]);

	// Persist replyTo changes into the thread's outbox entry metadata.
	const prevReplyIdRef = useRef<string | undefined>(replyTo?.id);
	useEffect(() => {
		if (prevReplyIdRef.current === replyTo?.id) return;
		prevReplyIdRef.current = replyTo?.id;
		setMeta(buildMeta({ reply: replyTo }));
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [replyTo]);

	// Inline @mention detection at the cursor inside rooms
	const activeMentionMatch = useMemo(() => {
		if (resolvedSelection?.kind !== "room" || !activeRoom) return null;
		return detectActiveMention(text, cursorPos, dismissedMentionAt);
	}, [resolvedSelection, activeRoom, text, cursorPos, dismissedMentionAt]);

	const mentionCandidates = useMemo<MentionCandidate[]>(() => {
		if (!activeMentionMatch || !activeRoom) return [];
		return buildMentionCandidates(activeRoom, activeMentionMatch.query);
	}, [activeMentionMatch, activeRoom]);

	useEffect(() => {
		setActiveMentionIndex(0);
	}, [activeMentionMatch?.query, activeMentionMatch?.atIndex]);

	const insertMentionCandidate = (candidate: MentionCandidate) => {
		if (!activeMentionMatch || composingRef.current) return;
		const before = text.slice(0, activeMentionMatch.atIndex);
		const after = text.slice(cursorPos);
		const inserted = `@${candidate.token} `;
		const nextText = `${before}${inserted}${after}`;
		const nextPos = before.length + inserted.length;
		setText(nextText);
		setCursorPos(nextPos);
		setDismissedMentionAt(null);
		requestAnimationFrame(() => {
			const node = inputRef.current;
			if (!node) return;
			node.focus();
			node.setSelectionRange(nextPos, nextPos);
		});
	};

	const toggleMention = (token: string) => {
		const next = new Set(selectedMentions);
		if (token === "all") {
			if (next.has("all")) next.delete("all");
			else {
				next.clear();
				next.add("all");
			}
		} else {
			next.delete("all");
			if (!next.delete(token)) next.add(token);
		}
		setSelectedMentions(next);
		setMeta(buildMeta({ mentions: next }));
	};

	const bytes = utf8Length(text);
	const tooLong = bytes > MAX_TEXT_BYTES;
	const canSend = Boolean(resolvedSelection && (activeRoom || activeDm)) && text.trim() !== "" && !tooLong && !sending;

	const mentionHint = selectedMentions.has("all")
		? "Wakes every member"
		: selectedMentions.size > 0
			? `Wakes ${plural(selectedMentions.size, "agent")}`
			: "History only unless @mentioned";

	const handleSend = async () => {
		if (!canSend || !resolvedSelection || composingRef.current) return;
		const targetKey = resolvedKey;
		setSending(true);
		setSendFeedback(null);
		const sendMeta = buildMeta();
		const message = send(sendMeta);
		setCursorPos(0);
		try {
			if (resolvedSelection.kind === "dm") {
				const sent = await sendRelayIdempotent(
					api,
					{
						to: resolvedSelection.sessionId,
						text,
						urgent,
						...(replyTo ? { replyTo: replyTo.id } : {}),
					},
					{ ...(message ? { id: message.id, sentAt: message.sentAt } : {}) },
				);
				message?.taken();
				if (resolvedKeyRef.current === targetKey) {
					onMessageSent();
					setUrgent(false);
					onReplySent(replyTo);
					setSendFeedback({
						tone: sent.status === "delivered" ? "ok" : "queued",
						message:
							sent.status === "delivered"
								? "Delivered"
								: "Queued: delivered when the session takes it, or dropped after 5 minutes",
					});
				}
				await queryClient.invalidateQueries({ queryKey: RELAY_EVENTS_KEY });
			} else {
				const mentions = [...selectedMentions];
				const sent = await sendRelayIdempotent(
					api,
					{
						room: resolvedSelection.room,
						text,
						...(mentions.length > 0 ? { mentions } : {}),
						urgent,
						...(replyTo ? { replyTo: replyTo.id } : {}),
					},
					{ ...(message ? { id: message.id, sentAt: message.sentAt } : {}) },
				);
				message?.taken();
				if (resolvedKeyRef.current === targetKey) {
					onMessageSent();
					setUrgent(false);
					onReplySent(replyTo);
					setSelectedMentions((current) => (current === selectedMentions ? new Set() : current));
					const notified = sent.notified?.length ?? 0;
					const ambiguous = sent.ambiguous ?? [];
					// The server lists an ambiguous token among the unmatched too, for older clients.
					const unmatched = (sent.unmatched ?? []).filter((token) => !ambiguous.some((item) => item.token === token));
					setSendFeedback({
						tone: "ok",
						message:
							(notified > 0 ? `Posted and notified ${plural(notified, "agent")}` : "Posted to the room's history")
							+ (unmatched.length > 0
								? `. Not members: ${unmatched.map((token) => `@${token.replace(/^@/, "")}`).join(", ")}`
								: "")
							+ ambiguous.map((item) => `. @${item.token.replace(/^@/, "")} could be ${names(item.members)}`).join(""),
					});
				}
				await Promise.all([
					queryClient.invalidateQueries({ queryKey: RELAY_ROOMS_KEY }),
					queryClient.invalidateQueries({ queryKey: relayRoomKey(resolvedSelection.room) }),
					queryClient.invalidateQueries({ queryKey: RELAY_EVENTS_KEY }),
				]);
			}
		} catch (cause) {
			message?.failed();
			if (resolvedKeyRef.current === targetKey) {
				setSendFeedback({
					tone: "error",
					message: formatError(cause),
				});
			}
		} finally {
			setSending(false);
		}
	};

	const onComposerKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
		if (composingRef.current || isComposing(e)) return;
		if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
			e.preventDefault();
			void handleSend();
			return;
		}
		if (activeMentionMatch && mentionCandidates.length > 0) {
			if (e.key === "ArrowDown") {
				e.preventDefault();
				setActiveMentionIndex((idx) => (idx + 1) % mentionCandidates.length);
				return;
			}
			if (e.key === "ArrowUp") {
				e.preventDefault();
				setActiveMentionIndex((idx) => (idx - 1 + mentionCandidates.length) % mentionCandidates.length);
				return;
			}
			if (e.key === "Enter" || e.key === "Tab") {
				e.preventDefault();
				const chosen = mentionCandidates[activeMentionIndex] ?? mentionCandidates[0];
				if (chosen) insertMentionCandidate(chosen);
				return;
			}
			if (e.key === "Escape") {
				e.preventDefault();
				e.stopPropagation();
				setDismissedMentionAt(activeMentionMatch.atIndex);
				return;
			}
		}
		if (e.key === "Escape" && replyTo) {
			e.preventDefault();
			onClearReply();
		}
	};

	return {
		inputRef,
		fieldProps,
		text,
		urgent,
		selectedMentions,
		sending,
		sendFeedback,
		activeMentionMatch,
		mentionCandidates,
		activeMentionIndex,
		bytes,
		tooLong,
		canSend,
		mentionHint,
		onTextChange: (value, cursor) => {
			onWrite();
			setText(value);
			setCursorPos(cursor);
			setDismissedMentionAt(null);
		},
		onCursorChange: setCursorPos,
		onToggleUrgent: () => {
			const next = !urgent;
			setUrgent(next);
			setMeta(buildMeta({ urgent: next }));
		},
		onToggleMention: toggleMention,
		onInsertMention: insertMentionCandidate,
		onKeyDown: onComposerKeyDown,
		onSend: handleSend,
		focusInput: () => inputRef.current?.focus(),
	};
}
