--------------------------- MODULE WaitLifecycle ----------------------------
(***************************************************************************)
(* Model 5: Single-Transaction PikaDO.waits Lifecycle & Quota Conservation *)
(* (RFC-015 + RFC-016, Round 7: Opus S5 + B2 + Astra M4 + §3)              *)
(*                                                                         *)
(* Root simplifications (S5, M4):                                          *)
(* - Strictly models kind \in {"timer", "node_online"} ONLY (NO agent_done,*)
(*   NO room_message, NO webhook, NO competing PikaHandleNormalEvent —     *)
(*   agent completions always wake directly via their own occurrenceId,    *)
(*   closing Opus B2!).                                                    *)
(* - Producer atom is verbatim "pika_control" (Astra §3 & Opus Minor 3).   *)
(* - Single-TX PikaDO ownership: PikaDO atomically owns bots.paused,       *)
(*   waits, nodeOnline, PikaBeginSeal, and the tenant-wide Wait quota      *)
(*   counter across both Bots and plain Human Conversations.               *)
(* - Synchronous fast path: RegisterWaitSyncOnline settles immediately     *)
(*   ("settled_event") when nodeOnline = TRUE without consuming an async   *)
(*   slot or emitting an async wake.                                       *)
(* - Deadline priority (Astra M4): when node_online arrives after          *)
(*   deadlineReached = TRUE, deadline MUST win ("waking_deadline" with     *)
(*   "wait_timeout_body"), NEVER "waking_event"!                           *)
(* - Cancel / Pause: cancels cleanly from "active" AND from "waking_*" if  *)
(*   the wake has not yet been admitted at the target Conversation         *)
(*   (releasing the quota slot exactly once; already-admitted wakes settle *)
(*   idempotently!).                                                       *)
(* - Atomic PikaBeginSeal rejects silent seal while a Wait is active or    *)
(*   waking, and Wait registration is rejected once convSealed = TRUE.     *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  AllowStabilize,                    \* TRUE only in liveness configs
  \* --- Deliberate breaks (all FALSE in clean configs; each must fail TLC) ---
  BreakDropDeadlineWake,             \* Deadline transitions to "expired" without waking
  BreakEventWinsAfterDeadline,       \* Late node_online wins after deadlineReached (Astra M4)
  BreakDoubleQuotaRelease,           \* Duplicate cancel/retry decrements tenant quota twice
  BreakSilentSealWithActiveWait      \* Allow PikaBeginSeal while Wait is active or waking

WaitKinds          == {"timer", "node_online"}
ActiveOrWaking     == {"active", "waking_event", "waking_deadline"}
TerminalWaitStates == {"settled_event", "settled_deadline", "cancelled", "expired", "dead_letter"}
Bodies             == {"none", "wait_online_body", "wait_timeout_body"}
Producers          == {"none", "pika_control"}

\* --- System state ---
VARIABLES
  waitKind,          \* "none" | "timer" | "node_online"
  waitState,         \* "none" | ActiveOrWaking | TerminalWaitStates
  winner,            \* "none" | "wait_event" | "wait_deadline" | "cancelled"
  waitOutboxBody,    \* "none" | "wait_online_body" | "wait_timeout_body"
  nodeOnline,        \* TRUE once target node completed hello
  deadlineReached,   \* Monotone deadline clock flag
  botPaused,         \* PikaDO bots.paused flag
  targetAlive,       \* TRUE while target Conversation exists (FALSE = deleted)
  convSealed,        \* PikaDO cloud_conversations.sealing flag (atomic PikaBeginSeal!)
  usedQuota,         \* Tenant-wide Wait quota counter: 0..1
  quotaHeld,         \* TRUE iff this Wait currently holds 1 tenant quota slot
  admBody,           \* Target Conversation durable receipt body for "occ_wait"
  admProducer        \* Target Conversation durable receipt producer for "occ_wait"

\* --- Check-only ghost variables (never guard system actions) ---
VARIABLES
  wakeAdmCount,          \* Number of new wakes admitted on target Conversation for this Wait
  missedDeadlineWake,    \* TRUE if deadline settled without waking target
  lateEventWonViolation, \* TRUE if node_online won after deadlineReached = TRUE (Astra M4)
  sealedWhileActive,     \* TRUE if PikaBeginSeal succeeded while Wait was active or waking
  doubleQuotaRelease,    \* TRUE if quota was released more than once
  envStable              \* TRUE once environment faults cease (liveness configs only)

checkVars == <<wakeAdmCount, missedDeadlineWake, lateEventWonViolation,
               sealedWhileActive, doubleQuotaRelease, envStable>>

vars == <<waitKind, waitState, winner, waitOutboxBody, nodeOnline,
          deadlineReached, botPaused, targetAlive, convSealed, usedQuota,
          quotaHeld, admBody, admProducer, wakeAdmCount, missedDeadlineWake,
          lateEventWonViolation, sealedWhileActive, doubleQuotaRelease,
          envStable>>

-----------------------------------------------------------------------------
(* Initial State *)

Init ==
  /\ waitKind              = "none"
  /\ waitState             = "none"
  /\ winner                = "none"
  /\ waitOutboxBody        = "none"
  /\ nodeOnline            = FALSE
  /\ deadlineReached       = FALSE
  /\ botPaused             = FALSE
  /\ targetAlive           = TRUE
  /\ convSealed            = FALSE
  /\ usedQuota             = 0
  /\ quotaHeld             = FALSE
  /\ admBody               = "none"
  /\ admProducer           = "none"
  /\ wakeAdmCount          = 0
  /\ missedDeadlineWake    = FALSE
  /\ lateEventWonViolation = FALSE
  /\ sealedWhileActive     = FALSE
  /\ doubleQuotaRelease    = FALSE
  /\ envStable             = FALSE

-----------------------------------------------------------------------------
(* Single-Transaction PikaDO Wait Registration & Arbitration *)

\* Synchronous fast path: node is already online at registration -> settles immediately
\* without consuming an async Wait slot or emitting an async wake!
RegisterWaitSyncOnline ==
  /\ ~envStable /\ ~convSealed /\ targetAlive /\ ~botPaused
  /\ waitState = "none" /\ nodeOnline
  /\ waitKind'  = "node_online"
  /\ waitState' = "settled_event"
  /\ winner'    = "wait_event"
  /\ UNCHANGED <<waitOutboxBody, nodeOnline, deadlineReached, botPaused,
                 targetAlive, convSealed, usedQuota, quotaHeld, admBody,
                 admProducer, checkVars>>

\* Async Wait registration in PikaDO (prohibited once convSealed = TRUE!).
RegisterWaitAsync(k) ==
  /\ ~envStable /\ ~convSealed /\ targetAlive /\ ~botPaused
  /\ waitState = "none" /\ usedQuota = 0
  /\ k \in WaitKinds
  /\ (k = "node_online" => ~nodeOnline)
  /\ waitKind'  = k
  /\ waitState' = "active"
  /\ usedQuota' = usedQuota + 1
  /\ quotaHeld' = TRUE
  /\ UNCHANGED <<winner, waitOutboxBody, nodeOnline, deadlineReached,
                 botPaused, targetAlive, convSealed, admBody, admProducer,
                 checkVars>>

\* Node hello arrives in PikaDO (Astra M4: enforces ~deadlineReached priority!).
NodeComesOnline ==
  /\ ~nodeOnline
  /\ nodeOnline' = TRUE
  /\ IF waitState = "active" /\ waitKind = "node_online" THEN
       IF ~deadlineReached THEN
         /\ waitState'      = "waking_event"
         /\ winner'         = "wait_event"
         /\ waitOutboxBody' = "wait_online_body"
         /\ UNCHANGED lateEventWonViolation
       ELSE IF BreakEventWinsAfterDeadline THEN
         \* Deliberate break (Astra M4): lets late node_online win after deadlineReached!
         /\ waitState'             = "waking_event"
         /\ winner'                = "wait_event"
         /\ waitOutboxBody'        = "wait_online_body"
         /\ lateEventWonViolation' = TRUE
       ELSE
         \* Deadline priority: deadline wins even if hello arrives first in SQLite!
         /\ waitState'      = "waking_deadline"
         /\ winner'         = "wait_deadline"
         /\ waitOutboxBody' = "wait_timeout_body"
         /\ UNCHANGED lateEventWonViolation
     ELSE
       UNCHANGED <<waitState, winner, waitOutboxBody, lateEventWonViolation>>
  /\ UNCHANGED <<waitKind, deadlineReached, botPaused, targetAlive, convSealed,
                 usedQuota, quotaHeld, admBody, admProducer, wakeAdmCount,
                 missedDeadlineWake, sealedWhileActive, doubleQuotaRelease,
                 envStable>>

\* Atomic PikaDO alarm arbitration on deadline: MUST wake with "wait_timeout_body"!
ArbitrateDeadline ==
  /\ waitState = "active" /\ deadlineReached
  /\ IF BreakDropDeadlineWake THEN
       /\ waitState'          = "expired"
       /\ usedQuota'          = IF quotaHeld THEN usedQuota - 1 ELSE usedQuota
       /\ quotaHeld'          = FALSE
       /\ missedDeadlineWake' = TRUE
       /\ UNCHANGED <<winner, waitOutboxBody>>
     ELSE
       /\ waitState'      = "waking_deadline"
       /\ winner'         = "wait_deadline"
       /\ waitOutboxBody' = "wait_timeout_body"
       /\ UNCHANGED <<usedQuota, quotaHeld, missedDeadlineWake>>
  /\ UNCHANGED <<waitKind, nodeOnline, deadlineReached, botPaused, targetAlive,
                 convSealed, admBody, admProducer, wakeAdmCount,
                 lateEventWonViolation, sealedWhileActive, doubleQuotaRelease,
                 envStable>>

\* Explicit Cancel or Bot Pause: cancels from "active" AND cancels unsent "waking_*"
\* (if target has not yet recorded admBody); already-admitted waking settles idempotently!
CancelOrPauseWait(isPause) ==
  /\ ~envStable
  /\ isPause \in BOOLEAN
  /\ (isPause => ~botPaused)
  /\ waitState \in ActiveOrWaking
  /\ botPaused' = (botPaused \/ isPause)
  /\ IF admBody = "none" THEN
       /\ waitState'      = "cancelled"
       /\ winner'         = "cancelled"
       /\ waitOutboxBody' = "none"
       /\ usedQuota'      = IF quotaHeld THEN usedQuota - 1 ELSE usedQuota
       /\ quotaHeld'      = FALSE
     ELSE
       \* Wake already admitted at target Conversation (reply was lost): let idempotent delivery settle!
       UNCHANGED <<waitState, winner, waitOutboxBody, usedQuota, quotaHeld>>
  /\ UNCHANGED <<waitKind, nodeOnline, deadlineReached, targetAlive, convSealed,
                 admBody, admProducer, checkVars>>

\* Retry of cancel/cleanup after Wait already terminal MUST NOT double-release quota.
RetryCancelCleanup ==
  /\ ~envStable
  /\ waitState \in TerminalWaitStates
  /\ IF BreakDoubleQuotaRelease /\ ~quotaHeld THEN
       /\ doubleQuotaRelease' = TRUE
       /\ usedQuota'          = IF usedQuota > 0 THEN usedQuota - 1 ELSE 0
     ELSE
       UNCHANGED <<usedQuota, doubleQuotaRelease>>
  /\ UNCHANGED <<waitKind, waitState, winner, waitOutboxBody, nodeOnline,
                 deadlineReached, botPaused, targetAlive, convSealed,
                 quotaHeld, admBody, admProducer, wakeAdmCount,
                 missedDeadlineWake, lateEventWonViolation, sealedWhileActive,
                 envStable>>

-----------------------------------------------------------------------------
(* Unified Internal Admission Wake Delivery (with Lost Reply & Retry) *)

DeliverWaitWake(loseReply) ==
  /\ waitState \in {"waking_event", "waking_deadline"}
  /\ loseReply \in BOOLEAN
  /\ (loseReply => ~envStable)
  /\ LET nextSettled == IF waitState = "waking_event" THEN "settled_event" ELSE "settled_deadline" IN
     IF admBody /= "none" THEN
       \* Receipt already recorded on target Conversation: idempotent reply!
       IF loseReply THEN
         UNCHANGED <<waitState, usedQuota, quotaHeld, admBody, admProducer, wakeAdmCount>>
       ELSE
         /\ waitState' = nextSettled
         /\ usedQuota' = IF quotaHeld THEN usedQuota - 1 ELSE usedQuota
         /\ quotaHeld' = FALSE
         /\ UNCHANGED <<admBody, admProducer, wakeAdmCount>>
     ELSE IF ~targetAlive THEN
       IF loseReply THEN
         UNCHANGED <<waitState, usedQuota, quotaHeld, admBody, admProducer, wakeAdmCount>>
       ELSE
         /\ waitState' = "dead_letter"
         /\ usedQuota' = IF quotaHeld THEN usedQuota - 1 ELSE usedQuota
         /\ quotaHeld' = FALSE
         /\ UNCHANGED <<admBody, admProducer, wakeAdmCount>>
     ELSE
       /\ admBody'      = waitOutboxBody
       /\ admProducer'  = "pika_control"
       /\ wakeAdmCount' = wakeAdmCount + 1
       /\ IF loseReply THEN
            UNCHANGED <<waitState, usedQuota, quotaHeld>>
          ELSE
            /\ waitState' = nextSettled
            /\ usedQuota' = IF quotaHeld THEN usedQuota - 1 ELSE usedQuota
            /\ quotaHeld' = FALSE
  /\ UNCHANGED <<waitKind, winner, waitOutboxBody, nodeOnline, deadlineReached,
                 botPaused, targetAlive, convSealed, missedDeadlineWake,
                 lateEventWonViolation, sealedWhileActive, doubleQuotaRelease,
                 envStable>>

-----------------------------------------------------------------------------
(* Deadline, Atomic PikaBeginSeal, Target Deletion, & Stabilization *)

ReachDeadline ==
  /\ ~deadlineReached
  /\ deadlineReached' = TRUE
  /\ UNCHANGED <<waitKind, waitState, winner, waitOutboxBody, nodeOnline,
                 botPaused, targetAlive, convSealed, usedQuota, quotaHeld,
                 admBody, admProducer, checkVars>>

\* Atomic PikaBeginSeal inside PikaDO (serialized against Wait registration & activity!).
PikaBeginSeal ==
  /\ ~envStable /\ ~convSealed /\ targetAlive
  /\ (BreakSilentSealWithActiveWait \/ waitState \notin ActiveOrWaking)
  /\ convSealed'        = TRUE
  /\ sealedWhileActive' = (sealedWhileActive \/ waitState \in ActiveOrWaking)
  /\ UNCHANGED <<waitKind, waitState, winner, waitOutboxBody, nodeOnline,
                 deadlineReached, botPaused, targetAlive, usedQuota, quotaHeld,
                 admBody, admProducer, wakeAdmCount, missedDeadlineWake,
                 lateEventWonViolation, doubleQuotaRelease, envStable>>

TargetDelete ==
  /\ ~envStable /\ targetAlive
  /\ targetAlive' = FALSE
  /\ UNCHANGED <<waitKind, waitState, winner, waitOutboxBody, nodeOnline,
                 deadlineReached, botPaused, convSealed, usedQuota, quotaHeld,
                 admBody, admProducer, checkVars>>

Stabilize ==
  /\ AllowStabilize /\ ~envStable
  /\ envStable' = TRUE
  /\ UNCHANGED <<waitKind, waitState, winner, waitOutboxBody, nodeOnline,
                 deadlineReached, botPaused, targetAlive, convSealed,
                 usedQuota, quotaHeld, admBody, admProducer, wakeAdmCount,
                 missedDeadlineWake, lateEventWonViolation, sealedWhileActive,
                 doubleQuotaRelease>>

-----------------------------------------------------------------------------
(* Next-State Relation, Invariants & Liveness *)

Next ==
  \/ RegisterWaitSyncOnline
  \/ \E k \in WaitKinds : RegisterWaitAsync(k)
  \/ NodeComesOnline
  \/ ArbitrateDeadline
  \/ CancelOrPauseWait(TRUE) \/ CancelOrPauseWait(FALSE)
  \/ RetryCancelCleanup
  \/ DeliverWaitWake(FALSE) \/ DeliverWaitWake(TRUE)
  \/ ReachDeadline \/ PikaBeginSeal \/ TargetDelete
  \/ Stabilize

Spec == Init /\ [][Next]_vars

\* --- Safety Invariants ---

TypeOK ==
  /\ waitKind \in ({"none"} \cup WaitKinds)
  /\ waitState \in ({"none"} \cup ActiveOrWaking \cup TerminalWaitStates)
  /\ winner \in {"none", "wait_event", "wait_deadline", "cancelled"}
  /\ waitOutboxBody \in Bodies
  /\ nodeOnline \in BOOLEAN
  /\ deadlineReached \in BOOLEAN
  /\ botPaused \in BOOLEAN
  /\ targetAlive \in BOOLEAN
  /\ convSealed \in BOOLEAN
  /\ usedQuota \in 0..1
  /\ quotaHeld \in BOOLEAN
  /\ admBody \in Bodies
  /\ admProducer \in Producers

\* 1. At most one wake admitted on target Conversation per Wait occurrence.
AtMostOneWakePerWait ==
  wakeAdmCount <= 1

\* 2. Deadline MUST wake with "wait_timeout_body" and producer "pika_control".
DeadlineMustWakeWithTimeoutBody ==
  /\ ~missedDeadlineWake
  /\ (winner = "wait_deadline" /\ admBody /= "none" =>
        admBody = "wait_timeout_body" /\ admProducer = "pika_control")
  /\ (waitState = "settled_deadline" =>
        admBody = "wait_timeout_body" /\ admProducer = "pika_control")
  /\ (waitState = "settled_event" /\ admBody /= "none" =>
        admBody = "wait_online_body" /\ admProducer = "pika_control")

\* 3. Deadline has strict priority over late node_online (Astra M4).
DeadlinePriorityOverLateEvent ==
  ~lateEventWonViolation

\* 4. Target Conversation never silently seals while a Wait is active or waking.
NoSilentSealWithActiveWait ==
  /\ ~sealedWhileActive
  /\ (convSealed => waitState \notin ActiveOrWaking)

\* 5. Tenant-wide Wait quota slot is conserved (held iff active/waking; released at most once).
QuotaConserved ==
  /\ ~doubleQuotaRelease
  /\ (quotaHeld <=> waitState \in ActiveOrWaking)
  /\ usedQuota = IF quotaHeld THEN 1 ELSE 0

\* --- Liveness (under fair deadline, arbitration, and alarm delivery) ---

Fairness ==
  /\ WF_vars(ReachDeadline)
  /\ WF_vars(ArbitrateDeadline)
  /\ WF_vars(DeliverWaitWake(FALSE))

LiveSpec == Spec /\ Fairness

WaitSettledAndQuotaReleased ==
  /\ (waitState /= "none" => waitState \in TerminalWaitStates)
  /\ usedQuota = 0
  /\ ~quotaHeld

Liveness ==
  envStable ~> WaitSettledAndQuotaReleased

=============================================================================
