---------------------- MODULE InternalAdmissionInbox ------------------------
(***************************************************************************)
(* Model 3: Unified Retryable Internal Admission, Bounded 2-Slot Inbox     *)
(* with 3-Sink Fan-Out (catalog, single-track wake, append-only usage),    *)
(* and Atomic watchOnline Protocol (RFC-015 Part 2 + RFC-016: R2-9/15/16,  *)
(* M5, Round 6)                                                            *)
(*                                                                         *)
(* Key invariants & mechanisms modeled:                                    *)
(* - Unified Internal Admission Receiver (ConversationDO / PikaDO) with    *)
(*   durable receipt map (producer, occurrenceId, recipient) -> digest     *)
(*   retained independently of the rotating public 64-entry FIFO:          *)
(*   checks existing receipt BEFORE target seal/delete (M5), returning     *)
(*   idempotent { admitted: true } on matching replay even after seal,     *)
(*   and "conflict" on digest mismatch.                                    *)
(* - Two sessions (s1, s2) sharing the SAME (controllerGen=1, seq=1),      *)
(*   producing 3 mandatory outcomes behind a 2-slot transport window:      *)
(*       e1 = (s1, gen=1, seq=1, idle, turn=t1)                            *)
(*       e2 = (s1, gen=1, seq=2, handed_off, turn=none)                    *)
(*       e3 = (s2, gen=1, seq=1, idle, turn=t2)                            *)
(* - 3 independent retryable PikaDO sinks (catalog, wake, usage; zero      *)
(*   Node -> Cloud approval bridge):                                       *)
(*   * Catalog sink checks seq < sessionMaxSeen \/ seq < catalogWatermark  *)
(*     so superseded events cleanly mark catalog = "skipped".              *)
(*   * Wake sink splits freshness check ("pending" -> "wake_in_flight"     *)
(*     or "skipped") from remote admission delivery ("wake_in_flight" ->   *)
(*     "done" | "dead_letter") so a handoff can interleave cleanly between *)
(*     freshness check and remote acceptance.                              *)
(*   * Usage sink bills each unique turnUuid at most once in PikaDO's      *)
(*     append-only usage ledger even when an event is superseded/stale.    *)
(* - Atomic watchOnline check-and-register against hello generation.       *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  AllowStabilize,                    \* TRUE only in liveness configs
  ActiveEvents,                      \* Subset of AllEvents enabled in this config
  EnableWatch,                       \* TRUE: verify atomic watchOnline vs hello
  EnableDirect,                      \* TRUE: verify direct producer + FIFO rotation + seal-vs-receipt
  \* --- Deliberate breaks (all FALSE in clean configs; each must fail TLC) ---
  BreakDropSessionFromInboxKey,      \* Key PikaDO inbox by (gen, seq) without sessionId
  BreakEvictUnackedAtCap,            \* Evict unacked source event when 2-slot cap reached
  BreakStaleEventWakes,              \* Out-of-order stale idle still emits wake
  BreakNonAtomicWatchOnline,         \* Check offline then insert watch in 2 separate steps
  BreakPublicFifoAdmissionDedup,     \* Dedup admission only via rotating public FIFO
  BreakSealBeforeReceipt             \* Reject sealed target BEFORE checking existing receipt (M5)

AllEvents == {"e1", "e2", "e3"}
Sessions  == {"s1", "s2"}
Turns     == {"t1", "t2"}
AdmKeys   == {"wake:e1", "wake:e2", "wake:e3", "watch:w1", "direct:d1"}
WindowCap == 2

EventMeta(e) ==
  CASE e = "e1" -> [sess |-> "s1", gen |-> 1, seq |-> 1, kind |-> "idle",       turn |-> "t1"]
    [] e = "e2" -> [sess |-> "s1", gen |-> 1, seq |-> 2, kind |-> "handed_off", turn |-> "none"]
    [] e = "e3" -> [sess |-> "s2", gen |-> 1, seq |-> 1, kind |-> "idle",       turn |-> "t2"]

WakeAdmKey(e) ==
  CASE e = "e1" -> "wake:e1"
    [] e = "e2" -> "wake:e2"
    [] e = "e3" -> "wake:e3"

\* Inbox storage key: clean protocol keys by (sessionId, gen, seq) == e;
\* BreakDropSessionFromInboxKey maps e3 (s2, 1, 1) onto e1 (s1, 1, 1)!
InboxKeyOf(e) ==
  IF BreakDropSessionFromInboxKey /\ e = "e3" THEN "e1" ELSE e

AbsentInboxRow ==
  [present |-> FALSE, evt |-> "none",
   catalog |-> "skipped", wake |-> "skipped", usage |-> "skipped"]

TerminalSinkStates  == {"done", "skipped", "dead_letter"}
TerminalWatchStates == {"done", "cancelled", "dead_letter"}

\* --- System state ---
VARIABLES
  \* Node source-retained transitions & 2-slot bounded transport window
  nodeCommitted,      \* Subset of ActiveEvents committed durably at node
  nodeAcked,          \* Subset of ActiveEvents durably ACKed by PikaDO
  window,             \* Bounded 2-slot transport window (subset of nodeCommitted \ nodeAcked)
  nodeWire,           \* In-flight cloud_agent.event frames (subset of window)
  pikaAckWire,        \* In-flight cloud_agent.event_ack frames (subset of ActiveEvents)
  \* PikaDO cloud_agent_inbox & 3 independent retryable sinks (catalog, wake, usage)
  pikaInbox,          \* Per k \in ActiveEvents: inbox row record
  catalogWatermark,   \* Per session: monotone highest seq applied to catalog (0..2)
  sessionMaxSeen,     \* Per session: monotone highest seq committed to pikaInbox (0..2)
  billedTurns,        \* Subset of Turns already billed in PikaDO append-only usage ledger
  \* Unified Internal Admission Receiver (ConversationDO / PikaDO)
  admReceipts,        \* Per AdmKeys: "none" | "d1" | "d2" (durable across retry horizon!)
  publicFifoHasDirect,\* TRUE while "direct:d1" is still in the rotating public 64-entry FIFO
  targetAlive,        \* TRUE while target Conversation/Bot exists; FALSE = deleted/sealed
  directState,        \* Direct internal producer: "none" | "pending" | "done" | "dead_letter"
  \* Atomic watchOnline vs hello generation
  nodeOnline,         \* TRUE when node has completed hello
  helloGen,           \* Monotone hello generation: 0..1
  watchState          \* "none"|"checking_offline"|"watching"|"fired_pending_wake"|TerminalWatchStates

\* --- Check-only ghost variables (never guard system actions) ---
VARIABLES
  everCommitted,          \* Subset of ActiveEvents ever committed at node (never shrunk!)
  evictedUnacked,         \* TRUE if an unacked event was evicted before PikaDO inbox commit
  admCount,               \* Per AdmKeys: number of new admissions created
  digestConflictAdmitted, \* TRUE if a digest mismatch was ever admitted
  sealedOverReceipt,      \* TRUE if a retry of an already-admitted receipt failed as dead_letter on seal
  usageBillCount,         \* Per Turns: number of times usage was billed
  catalogRegressed,       \* TRUE if catalog watermark ever regressed
  staleWakeEmitted,       \* TRUE if an event already stale at freshness check emitted a wake
  watchFireCount,         \* Number of times watchOnline fired
  envStable               \* TRUE once environment faults cease (liveness configs only)

checkVars == <<everCommitted, evictedUnacked, admCount, digestConflictAdmitted,
               sealedOverReceipt, usageBillCount, catalogRegressed,
               staleWakeEmitted, watchFireCount, envStable>>

vars == <<nodeCommitted, nodeAcked, window, nodeWire, pikaAckWire,
          pikaInbox, catalogWatermark, sessionMaxSeen, billedTurns,
          admReceipts, publicFifoHasDirect, targetAlive, directState,
          nodeOnline, helloGen, watchState, everCommitted, evictedUnacked,
          admCount, digestConflictAdmitted, sealedOverReceipt, usageBillCount,
          catalogRegressed, staleWakeEmitted, watchFireCount, envStable>>

-----------------------------------------------------------------------------
(* Helpers *)

SourceUnacked == nodeCommitted \ nodeAcked

InboxHasEvent(e) ==
  LET k == InboxKeyOf(e) IN
  k \in ActiveEvents /\ pikaInbox[k].present /\ pikaInbox[k].evt = e

AdmAlreadyRecorded(k) ==
  IF BreakPublicFifoAdmissionDedup /\ k = "direct:d1"
  THEN publicFifoHasDirect
  ELSE admReceipts[k] /= "none"

-----------------------------------------------------------------------------
(* Initial State *)

Init ==
  /\ nodeCommitted          = {}
  /\ nodeAcked              = {}
  /\ window                 = {}
  /\ nodeWire               = {}
  /\ pikaAckWire            = {}
  /\ pikaInbox              = [k \in ActiveEvents |-> AbsentInboxRow]
  /\ catalogWatermark       = [s \in Sessions |-> 0]
  /\ sessionMaxSeen         = [s \in Sessions |-> 0]
  /\ billedTurns            = {}
  /\ admReceipts            = [k \in AdmKeys |-> "none"]
  /\ publicFifoHasDirect    = FALSE
  /\ targetAlive            = TRUE
  /\ directState            = "none"
  /\ nodeOnline             = FALSE
  /\ helloGen               = 0
  /\ watchState             = "none"
  /\ everCommitted          = {}
  /\ evictedUnacked         = FALSE
  /\ admCount               = [k \in AdmKeys |-> 0]
  /\ digestConflictAdmitted = FALSE
  /\ sealedOverReceipt      = FALSE
  /\ usageBillCount         = [t \in Turns |-> 0]
  /\ catalogRegressed       = FALSE
  /\ staleWakeEmitted       = FALSE
  /\ watchFireCount         = 0
  /\ envStable              = FALSE

-----------------------------------------------------------------------------
(* Part A: Node Source-Retained Transitions & 2-Slot Transport Window *)

\* Commit a mandatory outcome at pika-node preserving per-session causal order.
NodeCommitEvent(e) ==
  /\ ~envStable
  /\ e \in ActiveEvents /\ e \notin everCommitted
  /\ (e = "e2" => "e1" \in everCommitted)
  /\ everCommitted' = everCommitted \cup {e}
  /\ IF BreakEvictUnackedAtCap /\ Cardinality(SourceUnacked) >= WindowCap THEN
       \E victim \in SourceUnacked :
         /\ nodeCommitted'  = (nodeCommitted \ {victim}) \cup {e}
         /\ window'         = window \ {victim}
         /\ nodeWire'       = nodeWire \ {victim}
         /\ evictedUnacked' = (evictedUnacked \/ ~InboxHasEvent(victim))
     ELSE
       /\ nodeCommitted' = nodeCommitted \cup {e}
       /\ UNCHANGED <<window, nodeWire, evictedUnacked>>
  /\ UNCHANGED <<nodeAcked, pikaAckWire, pikaInbox, catalogWatermark,
                 sessionMaxSeen, billedTurns, admReceipts,
                 publicFifoHasDirect, targetAlive, directState, nodeOnline,
                 helloGen, watchState, admCount, digestConflictAdmitted,
                 sealedOverReceipt, usageBillCount, catalogRegressed,
                 staleWakeEmitted, watchFireCount, envStable>>

\* Admit an unacked source event into the 2-slot bounded transport window & send!
NodeWindowSend(e) ==
  /\ nodeOnline
  /\ e \in SourceUnacked /\ e \notin window
  /\ Cardinality(window) < WindowCap
  /\ window'   = window \cup {e}
  /\ nodeWire' = nodeWire \cup {e}
  /\ UNCHANGED <<nodeCommitted, nodeAcked, pikaAckWire, pikaInbox,
                 catalogWatermark, sessionMaxSeen, billedTurns,
                 admReceipts, publicFifoHasDirect, targetAlive, directState,
                 nodeOnline, helloGen, watchState, checkVars>>

\* Alarm-driven retransmit on silent healthy connection (lost event or lost ACK).
NodeAlarmRetransmit(e) ==
  /\ nodeOnline
  /\ e \in window /\ e \notin nodeWire
  /\ nodeWire' = nodeWire \cup {e}
  /\ UNCHANGED <<nodeCommitted, nodeAcked, window, pikaAckWire, pikaInbox,
                 catalogWatermark, sessionMaxSeen, billedTurns,
                 admReceipts, publicFifoHasDirect, targetAlive, directState,
                 nodeOnline, helloGen, watchState, checkVars>>

\* Node receives durable cloud_agent.event_ack, freeing its transport window slot!
NodeReceiveAck(e) ==
  /\ e \in pikaAckWire
  /\ pikaAckWire' = pikaAckWire \ {e}
  /\ nodeAcked'   = nodeAcked \cup {e}
  /\ window'      = window \ {e}
  /\ nodeWire'    = nodeWire \ {e}
  /\ UNCHANGED <<nodeCommitted, pikaInbox, catalogWatermark, sessionMaxSeen,
                 billedTurns, admReceipts, publicFifoHasDirect,
                 targetAlive, directState, nodeOnline, helloGen, watchState,
                 checkVars>>

-----------------------------------------------------------------------------
(* Part B: PikaDO cloud_agent_inbox Commit & 3 Independent Retryable Sinks *)

\* PikaDO commits event into cloud_agent_inbox (unordered delivery allowed!) and ACKs.
PikaInboxCommit(e) ==
  /\ e \in nodeWire
  /\ nodeWire'    = nodeWire \ {e}
  /\ pikaAckWire' = pikaAckWire \cup {e}
  /\ LET k    == InboxKeyOf(e)
         meta == EventMeta(e)
     IN
     IF k \in ActiveEvents /\ ~pikaInbox[k].present THEN
       /\ pikaInbox' = [pikaInbox EXCEPT ![k] =
            [present |-> TRUE,
             evt     |-> e,
             catalog |-> "pending",
             \* Max-seq events (e2, e3) have no higher seq on their session so they enter
             \* "wake_in_flight" directly; e1 explicitly splits freshness check -> wake_in_flight!
             wake    |-> IF e = "e1" THEN "pending" ELSE "wake_in_flight",
             usage   |-> IF meta.turn /= "none" THEN "pending" ELSE "skipped"]]
       /\ sessionMaxSeen' = [sessionMaxSeen EXCEPT ![meta.sess] =
            IF meta.seq > sessionMaxSeen[meta.sess] THEN meta.seq
            ELSE sessionMaxSeen[meta.sess]]
     ELSE
       UNCHANGED <<pikaInbox, sessionMaxSeen>>
  /\ UNCHANGED <<nodeCommitted, nodeAcked, window, catalogWatermark,
                 billedTurns, admReceipts, publicFifoHasDirect,
                 targetAlive, directState, nodeOnline, helloGen, watchState,
                 checkVars>>

\* Sink 1: Monotone catalog update.
\* Checks BOTH sessionMaxSeen and applied catalogWatermark so any event
\* superseded by a newer committed seq cleanly skips without regression.
PikaSinkCatalog(k) ==
  /\ k \in ActiveEvents /\ pikaInbox[k].present /\ pikaInbox[k].catalog = "pending"
  /\ LET meta == EventMeta(pikaInbox[k].evt) IN
     IF meta.seq < sessionMaxSeen[meta.sess] \/ meta.seq < catalogWatermark[meta.sess] THEN
       /\ pikaInbox' = [pikaInbox EXCEPT ![k].catalog = "skipped"]
       /\ UNCHANGED <<catalogWatermark, catalogRegressed>>
     ELSE
       /\ catalogWatermark' = [catalogWatermark EXCEPT ![meta.sess] = meta.seq]
       /\ pikaInbox'        = [pikaInbox EXCEPT ![k].catalog = "done"]
       /\ catalogRegressed' = (catalogRegressed \/ meta.seq < catalogWatermark[meta.sess])
  /\ UNCHANGED <<nodeCommitted, nodeAcked, window, nodeWire, pikaAckWire,
                 sessionMaxSeen, billedTurns, admReceipts,
                 publicFifoHasDirect, targetAlive, directState, nodeOnline,
                 helloGen, watchState, everCommitted, evictedUnacked, admCount,
                 digestConflictAdmitted, sealedOverReceipt, usageBillCount,
                 staleWakeEmitted, watchFireCount, envStable>>

\* Sink 2a: Freshness check BEFORE remote admission delivery.
\* Once marked "wake_in_flight", a subsequent handoff commit is explicitly in_flight!
PikaSinkWakeCheckFresh(k) ==
  /\ k \in ActiveEvents /\ pikaInbox[k].present /\ pikaInbox[k].wake = "pending"
  /\ LET meta    == EventMeta(pikaInbox[k].evt)
         isStale == meta.seq < sessionMaxSeen[meta.sess]
     IN
     IF isStale /\ ~BreakStaleEventWakes THEN
       /\ pikaInbox' = [pikaInbox EXCEPT ![k].wake = "skipped"]
       /\ UNCHANGED staleWakeEmitted
     ELSE
       /\ pikaInbox'        = [pikaInbox EXCEPT ![k].wake = "wake_in_flight"]
       /\ staleWakeEmitted' = (staleWakeEmitted \/ isStale)
  /\ UNCHANGED <<nodeCommitted, nodeAcked, window, nodeWire, pikaAckWire,
                 catalogWatermark, sessionMaxSeen, billedTurns,
                 admReceipts, publicFifoHasDirect, targetAlive, directState,
                 nodeOnline, helloGen, watchState, everCommitted,
                 evictedUnacked, admCount, digestConflictAdmitted,
                 sealedOverReceipt, usageBillCount, catalogRegressed,
                 watchFireCount, envStable>>

\* Sink 2b (M5 Receipt-Before-Seal): Remote admission delivery for in_flight wake.
PikaSinkWakeDeliver(k, loseReply) ==
  /\ k \in ActiveEvents /\ pikaInbox[k].present /\ pikaInbox[k].wake = "wake_in_flight"
  /\ loseReply \in BOOLEAN
  /\ (loseReply => (~envStable /\ k = "e1"))
  /\ LET e  == pikaInbox[k].evt
         ak == WakeAdmKey(e)
     IN
     IF BreakSealBeforeReceipt /\ ~targetAlive THEN
       /\ pikaInbox'         = IF loseReply THEN pikaInbox
                               ELSE [pikaInbox EXCEPT ![k].wake = "dead_letter"]
       /\ sealedOverReceipt' = (sealedOverReceipt \/ AdmAlreadyRecorded(ak))
       /\ UNCHANGED <<admReceipts, admCount>>
     ELSE IF AdmAlreadyRecorded(ak) THEN
       \* M5: Existing receipt checked BEFORE targetAlive/seal -> idempotent success!
       /\ pikaInbox' = IF loseReply THEN pikaInbox
                       ELSE [pikaInbox EXCEPT ![k].wake = "done"]
       /\ UNCHANGED <<admReceipts, admCount, sealedOverReceipt>>
     ELSE IF ~targetAlive THEN
       /\ pikaInbox' = IF loseReply THEN pikaInbox
                       ELSE [pikaInbox EXCEPT ![k].wake = "dead_letter"]
       /\ UNCHANGED <<admReceipts, admCount, sealedOverReceipt>>
     ELSE
       /\ admReceipts' = [admReceipts EXCEPT ![ak] = "d1"]
       /\ admCount'    = [admCount EXCEPT ![ak] = admCount[ak] + 1]
       /\ pikaInbox'   = IF loseReply THEN pikaInbox
                         ELSE [pikaInbox EXCEPT ![k].wake = "done"]
       /\ UNCHANGED sealedOverReceipt
  /\ UNCHANGED <<nodeCommitted, nodeAcked, window, nodeWire, pikaAckWire,
                 catalogWatermark, sessionMaxSeen, billedTurns,
                 publicFifoHasDirect, targetAlive, directState, nodeOnline,
                 helloGen, watchState, everCommitted, evictedUnacked,
                 digestConflictAdmitted, usageBillCount, catalogRegressed,
                 staleWakeEmitted, watchFireCount, envStable>>

\* Sink 3: Append-only usage billing (STILL bills unique turnUuid ONCE even when event is stale!).
PikaSinkUsage(k, loseReply) ==
  /\ k \in ActiveEvents /\ pikaInbox[k].present /\ pikaInbox[k].usage = "pending"
  /\ loseReply \in BOOLEAN
  /\ (loseReply => (~envStable /\ k = "e1"))
  /\ LET t == EventMeta(pikaInbox[k].evt).turn IN
     /\ IF t \in billedTurns THEN
          UNCHANGED <<billedTurns, usageBillCount>>
        ELSE
          /\ billedTurns'    = billedTurns \cup {t}
          /\ usageBillCount' = [usageBillCount EXCEPT ![t] = usageBillCount[t] + 1]
     /\ pikaInbox' = IF loseReply THEN pikaInbox
                     ELSE [pikaInbox EXCEPT ![k].usage = "done"]
  /\ UNCHANGED <<nodeCommitted, nodeAcked, window, nodeWire, pikaAckWire,
                 catalogWatermark, sessionMaxSeen, admReceipts,
                 publicFifoHasDirect, targetAlive, directState, nodeOnline,
                 helloGen, watchState, everCommitted, evictedUnacked, admCount,
                 digestConflictAdmitted, sealedOverReceipt, catalogRegressed,
                 staleWakeEmitted, watchFireCount, envStable>>

-----------------------------------------------------------------------------
(* Part C: Direct Internal Producer on the Same Unified Admission Contract *)

DirectProducerStart ==
  /\ EnableDirect
  /\ ~envStable /\ directState = "none"
  /\ directState' = "pending"
  /\ UNCHANGED <<nodeCommitted, nodeAcked, window, nodeWire, pikaAckWire,
                 pikaInbox, catalogWatermark, sessionMaxSeen, billedTurns,
                 admReceipts, publicFifoHasDirect, targetAlive,
                 nodeOnline, helloGen, watchState, checkVars>>

\* Retryable admission checking existing receipt BEFORE targetAlive/seal (M5)!
DirectProducerDeliver(loseReply) ==
  /\ directState = "pending"
  /\ loseReply \in BOOLEAN
  /\ (loseReply => ~envStable)
  /\ LET ak == "direct:d1" IN
     IF BreakSealBeforeReceipt /\ ~targetAlive THEN
       /\ directState'       = IF loseReply THEN "pending" ELSE "dead_letter"
       /\ sealedOverReceipt' = (sealedOverReceipt \/ AdmAlreadyRecorded(ak))
       /\ UNCHANGED <<admReceipts, publicFifoHasDirect, admCount>>
     ELSE IF AdmAlreadyRecorded(ak) THEN
       /\ directState' = IF loseReply THEN "pending" ELSE "done"
       /\ UNCHANGED <<admReceipts, publicFifoHasDirect, admCount, sealedOverReceipt>>
     ELSE IF ~targetAlive THEN
       /\ directState' = IF loseReply THEN "pending" ELSE "dead_letter"
       /\ UNCHANGED <<admReceipts, publicFifoHasDirect, admCount, sealedOverReceipt>>
     ELSE
       /\ admReceipts'         = [admReceipts EXCEPT ![ak] = "d1"]
       /\ publicFifoHasDirect' = TRUE
       /\ admCount'            = [admCount EXCEPT ![ak] = admCount[ak] + 1]
       /\ directState'         = IF loseReply THEN "pending" ELSE "done"
       /\ UNCHANGED sealedOverReceipt
  /\ UNCHANGED <<nodeCommitted, nodeAcked, window, nodeWire, pikaAckWire,
                 pikaInbox, catalogWatermark, sessionMaxSeen, billedTurns,
                 targetAlive, nodeOnline, helloGen, watchState,
                 everCommitted, evictedUnacked, digestConflictAdmitted,
                 usageBillCount, catalogRegressed, staleWakeEmitted,
                 watchFireCount, envStable>>

\* Replay of direct:d1 with MISMATCHED digest "d2" must return conflict and never admit.
DirectProducerMismatchRetry ==
  /\ ~envStable
  /\ admReceipts["direct:d1"] = "d1"
  /\ IF AdmAlreadyRecorded("direct:d1") THEN
       UNCHANGED <<admReceipts, publicFifoHasDirect, admCount, digestConflictAdmitted>>
     ELSE
       /\ admReceipts'            = [admReceipts EXCEPT !["direct:d1"] = "d2"]
       /\ admCount'               = [admCount EXCEPT !["direct:d1"] = admCount["direct:d1"] + 1]
       /\ digestConflictAdmitted' = TRUE
       /\ UNCHANGED publicFifoHasDirect
  /\ UNCHANGED <<nodeCommitted, nodeAcked, window, nodeWire, pikaAckWire,
                 pikaInbox, catalogWatermark, sessionMaxSeen, billedTurns,
                 targetAlive, directState, nodeOnline, helloGen,
                 watchState, everCommitted, evictedUnacked, sealedOverReceipt,
                 usageBillCount, catalogRegressed, staleWakeEmitted,
                 watchFireCount, envStable>>

\* Rotating public 64-entry FIFO clears publicFifoHasDirect (must NOT affect admReceipts!).
PublicFifoRotate ==
  /\ ~envStable /\ publicFifoHasDirect
  /\ publicFifoHasDirect' = FALSE
  /\ UNCHANGED <<nodeCommitted, nodeAcked, window, nodeWire, pikaAckWire,
                 pikaInbox, catalogWatermark, sessionMaxSeen, billedTurns,
                 admReceipts, targetAlive, directState,
                 nodeOnline, helloGen, watchState, checkVars>>

-----------------------------------------------------------------------------
(* Part D: Atomic watchOnline Check-and-Register against hello Generation *)

RegisterWatchAtomic ==
  /\ EnableWatch
  /\ ~envStable /\ ~BreakNonAtomicWatchOnline
  /\ watchState = "none"
  /\ IF nodeOnline THEN
       /\ watchState'     = "done"
       /\ watchFireCount' = watchFireCount + 1
     ELSE
       /\ watchState' = "watching"
       /\ UNCHANGED watchFireCount
  /\ UNCHANGED <<nodeCommitted, nodeAcked, window, nodeWire, pikaAckWire,
                 pikaInbox, catalogWatermark, sessionMaxSeen, billedTurns,
                 admReceipts, publicFifoHasDirect, targetAlive,
                 directState, nodeOnline, helloGen, everCommitted,
                 evictedUnacked, admCount, digestConflictAdmitted,
                 sealedOverReceipt, usageBillCount, catalogRegressed,
                 staleWakeEmitted, envStable>>

RegisterWatchStep1Check ==
  /\ EnableWatch
  /\ ~envStable /\ BreakNonAtomicWatchOnline
  /\ watchState = "none" /\ ~nodeOnline
  /\ watchState' = "checking_offline"
  /\ UNCHANGED <<nodeCommitted, nodeAcked, window, nodeWire, pikaAckWire,
                 pikaInbox, catalogWatermark, sessionMaxSeen, billedTurns,
                 admReceipts, publicFifoHasDirect, targetAlive,
                 directState, nodeOnline, helloGen, checkVars>>

RegisterWatchStep2Insert ==
  /\ ~envStable /\ BreakNonAtomicWatchOnline
  /\ watchState = "checking_offline"
  /\ watchState' = "watching"
  /\ UNCHANGED <<nodeCommitted, nodeAcked, window, nodeWire, pikaAckWire,
                 pikaInbox, catalogWatermark, sessionMaxSeen, billedTurns,
                 admReceipts, publicFifoHasDirect, targetAlive,
                 directState, nodeOnline, helloGen, checkVars>>

NodeHello ==
  /\ ~nodeOnline /\ helloGen < 1
  /\ nodeOnline' = TRUE
  /\ helloGen'   = helloGen + 1
  /\ IF watchState = "watching" THEN
       /\ watchState'     = "fired_pending_wake"
       /\ watchFireCount' = watchFireCount + 1
     ELSE
       UNCHANGED <<watchState, watchFireCount>>
  /\ UNCHANGED <<nodeCommitted, nodeAcked, window, nodeWire, pikaAckWire,
                 pikaInbox, catalogWatermark, sessionMaxSeen, billedTurns,
                 admReceipts, publicFifoHasDirect, targetAlive,
                 directState, everCommitted, evictedUnacked, admCount,
                 digestConflictAdmitted, sealedOverReceipt, usageBillCount,
                 catalogRegressed, staleWakeEmitted, envStable>>

WatchDeliverWake(loseReply) ==
  /\ watchState = "fired_pending_wake"
  /\ loseReply \in BOOLEAN
  /\ (loseReply => ~envStable)
  /\ LET ak == "watch:w1" IN
     IF BreakSealBeforeReceipt /\ ~targetAlive THEN
       /\ watchState'        = IF loseReply THEN "fired_pending_wake" ELSE "dead_letter"
       /\ sealedOverReceipt' = (sealedOverReceipt \/ AdmAlreadyRecorded(ak))
       /\ UNCHANGED <<admReceipts, admCount>>
     ELSE IF AdmAlreadyRecorded(ak) THEN
       /\ watchState' = IF loseReply THEN "fired_pending_wake" ELSE "done"
       /\ UNCHANGED <<admReceipts, admCount, sealedOverReceipt>>
     ELSE IF ~targetAlive THEN
       /\ watchState' = IF loseReply THEN "fired_pending_wake" ELSE "dead_letter"
       /\ UNCHANGED <<admReceipts, admCount, sealedOverReceipt>>
     ELSE
       /\ admReceipts' = [admReceipts EXCEPT ![ak] = "d1"]
       /\ admCount'    = [admCount EXCEPT ![ak] = admCount[ak] + 1]
       /\ watchState'  = IF loseReply THEN "fired_pending_wake" ELSE "done"
       /\ UNCHANGED sealedOverReceipt
  /\ UNCHANGED <<nodeCommitted, nodeAcked, window, nodeWire, pikaAckWire,
                 pikaInbox, catalogWatermark, sessionMaxSeen, billedTurns,
                 publicFifoHasDirect, targetAlive, directState,
                 nodeOnline, helloGen, everCommitted, evictedUnacked,
                 digestConflictAdmitted, usageBillCount, catalogRegressed,
                 staleWakeEmitted, watchFireCount, envStable>>

\* Aligns with WaitLifecycle.tla: deadline fires a timeout wake via Unified Internal
\* Admission (NEVER silently terminating to "expired" without waking!), while explicit
\* cancel terminates cleanly to "cancelled".
WatchReachDeadline ==
  /\ ~envStable
  /\ watchState = "watching"
  /\ watchState'     = "fired_pending_wake"
  /\ watchFireCount' = watchFireCount + 1
  /\ UNCHANGED <<nodeCommitted, nodeAcked, window, nodeWire, pikaAckWire,
                 pikaInbox, catalogWatermark, sessionMaxSeen, billedTurns,
                 admReceipts, publicFifoHasDirect, targetAlive,
                 directState, nodeOnline, helloGen, everCommitted,
                 evictedUnacked, admCount, digestConflictAdmitted,
                 sealedOverReceipt, usageBillCount, catalogRegressed,
                 staleWakeEmitted, envStable>>

WatchCancel ==
  /\ ~envStable
  /\ watchState = "watching"
  /\ watchState' = "cancelled"
  /\ UNCHANGED <<nodeCommitted, nodeAcked, window, nodeWire, pikaAckWire,
                 pikaInbox, catalogWatermark, sessionMaxSeen, billedTurns,
                 admReceipts, publicFifoHasDirect, targetAlive,
                 directState, nodeOnline, helloGen, checkVars>>

-----------------------------------------------------------------------------
(* Network Drops, Target Seal/Delete, & Stabilization *)

TargetDeleteOrSeal ==
  /\ ~envStable /\ targetAlive
  /\ targetAlive' = FALSE
  /\ UNCHANGED <<nodeCommitted, nodeAcked, window, nodeWire, pikaAckWire,
                 pikaInbox, catalogWatermark, sessionMaxSeen, billedTurns,
                 admReceipts, publicFifoHasDirect, directState,
                 nodeOnline, helloGen, watchState, checkVars>>

DropNodeWire(e) ==
  /\ ~envStable /\ e \in nodeWire
  /\ nodeWire' = nodeWire \ {e}
  /\ UNCHANGED <<nodeCommitted, nodeAcked, window, pikaAckWire, pikaInbox,
                 catalogWatermark, sessionMaxSeen, billedTurns,
                 admReceipts, publicFifoHasDirect, targetAlive, directState,
                 nodeOnline, helloGen, watchState, checkVars>>

DropPikaAck(e) ==
  /\ ~envStable /\ e \in pikaAckWire
  /\ pikaAckWire' = pikaAckWire \ {e}
  /\ UNCHANGED <<nodeCommitted, nodeAcked, window, nodeWire, pikaInbox,
                 catalogWatermark, sessionMaxSeen, billedTurns,
                 admReceipts, publicFifoHasDirect, targetAlive, directState,
                 nodeOnline, helloGen, watchState, checkVars>>

Stabilize ==
  /\ AllowStabilize /\ ~envStable
  /\ envStable' = TRUE
  /\ UNCHANGED <<nodeCommitted, nodeAcked, window, nodeWire, pikaAckWire,
                 pikaInbox, catalogWatermark, sessionMaxSeen, billedTurns,
                 admReceipts, publicFifoHasDirect, targetAlive,
                 directState, nodeOnline, helloGen, watchState, everCommitted,
                 evictedUnacked, admCount, digestConflictAdmitted,
                 sealedOverReceipt, usageBillCount, catalogRegressed,
                 staleWakeEmitted, watchFireCount>>

-----------------------------------------------------------------------------
(* Next-State Relation, Invariants & Liveness *)

Next ==
  \/ \E e \in ActiveEvents :
       NodeCommitEvent(e) \/ NodeWindowSend(e) \/ NodeAlarmRetransmit(e)
       \/ NodeReceiveAck(e) \/ PikaInboxCommit(e)
       \/ DropNodeWire(e) \/ DropPikaAck(e)
  \/ \E k \in ActiveEvents :
       PikaSinkCatalog(k)
       \/ PikaSinkWakeCheckFresh(k)
       \/ PikaSinkWakeDeliver(k, FALSE) \/ PikaSinkWakeDeliver(k, TRUE)
       \/ PikaSinkUsage(k, FALSE) \/ PikaSinkUsage(k, TRUE)
  \/ DirectProducerStart
  \/ DirectProducerDeliver(FALSE) \/ DirectProducerDeliver(TRUE)
  \/ DirectProducerMismatchRetry
  \/ PublicFifoRotate
  \/ RegisterWatchAtomic \/ RegisterWatchStep1Check \/ RegisterWatchStep2Insert
  \/ NodeHello
  \/ WatchDeliverWake(FALSE) \/ WatchDeliverWake(TRUE)
  \/ WatchReachDeadline
  \/ WatchCancel
  \/ TargetDeleteOrSeal
  \/ Stabilize

Spec == Init /\ [][Next]_vars

\* --- Safety Invariants ---

TypeOK ==
  /\ nodeCommitted \subseteq ActiveEvents
  /\ nodeAcked \subseteq ActiveEvents
  /\ window \subseteq ActiveEvents
  /\ Cardinality(window) <= WindowCap
  /\ nodeWire \subseteq ActiveEvents
  /\ pikaAckWire \subseteq ActiveEvents
  /\ billedTurns \subseteq Turns
  /\ helloGen \in 0..1
  /\ directState \in {"none", "pending", "done", "dead_letter"}
  /\ watchState \in ({"none", "checking_offline", "watching", "fired_pending_wake"} \cup TerminalWatchStates)

\* 1. No committed mandatory source event is ever dropped or evicted before
\*    durable PikaDO inbox commit/ACK, even with 3 outcomes and a 2-slot window.
NoLostMandatoryEvent ==
  /\ ~evictedUnacked
  /\ \A e \in everCommitted :
       (e \in SourceUnacked) \/ InboxHasEvent(e)

\* 2. Every (producer, occurrenceId, recipient) admits at most once (surviving
\*    lost replies, public FIFO rotation, and post-admission seal), digest
\*    mismatches never admit, and every unique turnUuid bills usage at most once.
AtMostOnceAdmissionAndUsage ==
  /\ ~digestConflictAdmitted
  /\ ~sealedOverReceipt
  /\ \A k \in AdmKeys : admCount[k] <= 1
  /\ \A t \in Turns   : usageBillCount[t] <= 1

\* 3. Out-of-order older sequence never regresses catalog or emits a wake that
\*    was already stale at freshness check time.
NoRegressingWakeOrCatalog ==
  /\ ~catalogRegressed
  /\ ~staleWakeEmitted

\* 4. Atomic watchOnline never sits "watching" while node is already online,
\*    and fires at most once.
NoMissedWatchOnline ==
  /\ (watchState = "watching" => ~nodeOnline)
  /\ watchFireCount <= 1

\* --- Liveness (under fair alarms, transport recovery, and node hello) ---

Fairness ==
  /\ WF_vars(NodeHello)
  /\ \A e \in ActiveEvents :
       /\ WF_vars(NodeWindowSend(e))
       /\ WF_vars(NodeAlarmRetransmit(e))
       /\ WF_vars(NodeReceiveAck(e))
       /\ WF_vars(PikaInboxCommit(e))
  /\ \A k \in ActiveEvents :
       /\ WF_vars(PikaSinkCatalog(k))
       /\ WF_vars(PikaSinkWakeCheckFresh(k))
       /\ WF_vars(PikaSinkWakeDeliver(k, FALSE))
       /\ WF_vars(PikaSinkUsage(k, FALSE))
  /\ WF_vars(DirectProducerDeliver(FALSE))
  /\ WF_vars(WatchDeliverWake(FALSE))

LiveSpec == Spec /\ Fairness

AllDrained ==
  /\ SourceUnacked = {}
  /\ \A e \in everCommitted :
       LET k == InboxKeyOf(e) IN
       /\ InboxHasEvent(e)
       /\ pikaInbox[k].catalog \in TerminalSinkStates
       /\ pikaInbox[k].wake    \in TerminalSinkStates
       /\ pikaInbox[k].usage   \in TerminalSinkStates
       /\ (EventMeta(e).turn /= "none" => EventMeta(e).turn \in billedTurns)
  /\ (directState /= "none" => directState \in {"done", "dead_letter"})
  /\ (watchState /= "none" => watchState \in TerminalWatchStates)

Liveness ==
  envStable ~> AllDrained

=============================================================================
