-------------------------- MODULE ApprovalToolPark --------------------------
(***************************************************************************)
(* Model 1: Single-Owner Non-Parked ConversationDO Approval Protocol       *)
(* (RFC-014 + RFC-016, Round 9: Opus S2/R8-N3/R8-N8 + Astra M1/F2/§4;      *)
(*  single-shot approve_once / deny only, NO approve_remember, NO 2-DO     *)
(*  PUT/CLAIM/CANCEL/NotifyAck handshake, NO parked turn)                  *)
(*                                                                         *)
(* Round 8–9 fidelity refinements:                                         *)
(* - Splits EdgeFetchStatusSnapshot (capturing snapPaused, snapEpoch,      *)
(*   snapPolicy from PikaDO into an in-flight command — note: policy       *)
(*   check is authorization at snapshot fetch time, since PikaPolicyFlip   *)
(*   can occur before local delivery) from ConvReceiveApproveCommand.      *)
(* - Pause pushes an epoch cutoff (convMinEpoch = 2) to BOTH active AND    *)
(*   idle ConversationDOs holding open/executing approvals                 *)
(*   (PikaDeliverCutoffToConv). Cutoff ACK is held until any already-      *)
(*   executing approval settles (NoCutoffAckWhileExecuting, Opus R8 #3),   *)
(*   and safe recovery without a receipt does NOT re-run during Pause!     *)
(* - Post-eviction safe recovery after expiry (Opus R8 #8, Astra R8 §4,    *)
(*   RFC-014 §5): after ClockExpire, replay="safe" consults ONLY a         *)
(*   retained durable externalReceipt (-> "completed") or settles strictly *)
(*   to "unknown" — NEVER re-executing an expired retry!                   *)
(* - ConvReceiveApproveCommand checks:                                     *)
(*     state = "open" /\ ~expired /\ ~convSealed                           *)
(*     /\ ~snapPaused /\ snapPolicy /= "deny"                              *)
(*     /\ intentEpoch >= convMinEpoch /\ snapEpoch >= convMinEpoch         *)
(*     /\ snapEpoch = intentEpoch                                          *)
(*   so NEITHER a delayed epoch-1 snapshot (F2) NOR a fresh epoch-2        *)
(*   snapshot against an epoch-1 intent (M1) can execute after Pause +     *)
(*   Resume!                                                               *)
(*                                                                         *)
(* Abstraction note:                                                       *)
(* - RFC-014's canonical 8-field intentKey tuple is abstracted as a single *)
(*   frozen approval slot on ConversationDO.                               *)
(* - External execution and durable receipt creation are combined in       *)
(*   ConvExecuteFrozenCall / safe recovery.                                *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  AllowStabilize,                       \* TRUE only in liveness configs
  \* --- Deliberate breaks (all FALSE in clean configs; each must fail TLC) ---
  BreakNoSingleUseTransition,           \* Allow duplicate Approve to execute twice
  BreakResendUnsafeAfterEvict,          \* Re-execute replay="unsafe" after eviction in executing
  BreakStaleApproveAfterPauseResume,    \* Check only ~snapPaused, skipping snapEpoch = intentEpoch (M1)
  BreakStaleSnapshotBypassesPause,      \* Skip convMinEpoch cutoff on idle ConvDO (Astra F2)
  BreakApproveAfterExpiry,              \* Allow Approve to execute after deadline expiry
  BreakCompleteWithoutReceipt,          \* Declare completed on recovery without external receipt
  BreakSafeRecoveryAfterExpiry          \* Re-execute replay="safe" on recovery after ClockExpire (R8 #8)

ReplayClasses  == {"safe", "unsafe"}
TerminalStates == {"completed", "denied", "expired", "cancelled", "unknown"}

\* --- System state ---
VARIABLES
  botEpoch,          \* PikaDO authoritative botEpoch: 1..2 (Pause bumps 1->2; Resume keeps 2)
  botPaused,         \* PikaDO Bot paused flag: FALSE | TRUE
  botPolicy,         \* PikaDO canonical Bot policy: "ask" | "deny"
  convMinEpoch,      \* Persisted Pause cutoff epoch on ConversationDO (active OR idle!): 1..2
  cutoffPending,     \* TRUE while PikaDO awaits ConversationDO cutoff ACK after Pause
  clockExpired,      \* Monotone approval deadline expiry: FALSE | TRUE
  convAlive,         \* ConversationDO loaded in memory (FALSE = evicted/crashed)
  convSealed,        \* ConversationDO sealed or aborted
  replayClass,       \* "none" | "safe" | "unsafe"
  approvalState,     \* Sole authoritative state in ConversationDO SQLite
  intentEpoch,       \* Issuing botEpoch captured when frozen call stored (0..2)
  execRecovery,      \* TRUE once ConversationDO evicted while in "executing"
  externalReceipt,   \* TRUE iff external side effect actually executed
  approveCmds,       \* In-flight Approve commands carrying Edge-fetched PikaDO snapshot
  denyCmdPending,    \* TRUE if owner sent Deny command
  projDirty,         \* TRUE while ConversationDO needs to sync projection to PikaDO
  pikaProj           \* Projection-only PikaDO Needs-you view ("none"|"open"|TerminalStates)

\* --- Check-only ghost variables (never guard system actions) ---
VARIABLES
  resumedAfterPause, \* TRUE once PikaResume occurred after Pause
  execAuthorized,    \* TRUE iff valid single-use open->executing TX authorized execution
  execCount,         \* Number of external side-effect executions
  badExec,           \* TRUE if execution occurred without valid authorization, unsafe post-evict, or expired recovery
  staleEpochExec,    \* TRUE if epoch-1 approval entered executing after cutoff or Pause+Resume
  projRegressed,     \* TRUE if PikaDO projection ever regressed from terminal to open
  envStable          \* TRUE once environment faults cease (liveness configs only)

checkVars == <<resumedAfterPause, execAuthorized, execCount, badExec,
               staleEpochExec, projRegressed, envStable>>

vars == <<botEpoch, botPaused, botPolicy, convMinEpoch, cutoffPending,
          clockExpired, convAlive, convSealed, replayClass, approvalState,
          intentEpoch, execRecovery, externalReceipt, approveCmds,
          denyCmdPending, projDirty, pikaProj, resumedAfterPause,
          execAuthorized, execCount, badExec, staleEpochExec, projRegressed,
          envStable>>

-----------------------------------------------------------------------------
(* Initial State *)

Init ==
  /\ botEpoch          = 1
  /\ botPaused         = FALSE
  /\ botPolicy         = "ask"
  /\ convMinEpoch      = 1
  /\ cutoffPending     = FALSE
  /\ clockExpired      = FALSE
  /\ convAlive         = TRUE
  /\ convSealed        = FALSE
  /\ replayClass       = "none"
  /\ approvalState     = "none"
  /\ intentEpoch       = 0
  /\ execRecovery      = FALSE
  /\ externalReceipt   = FALSE
  /\ approveCmds       = {}
  /\ denyCmdPending    = FALSE
  /\ projDirty         = FALSE
  /\ pikaProj          = "none"
  /\ resumedAfterPause = FALSE
  /\ execAuthorized    = FALSE
  /\ execCount         = 0
  /\ badExec           = FALSE
  /\ staleEpochExec    = FALSE
  /\ projRegressed     = FALSE
  /\ envStable         = FALSE

-----------------------------------------------------------------------------
(* ConversationDO & Two-Await Edge Snapshot Actions *)

ConvStoreFrozenApproval(rm) ==
  /\ ~envStable
  /\ convAlive /\ ~convSealed /\ ~clockExpired /\ ~botPaused
  /\ approvalState = "none"
  /\ rm \in ReplayClasses
  /\ approvalState' = "open"
  /\ replayClass'   = rm
  /\ intentEpoch'   = botEpoch
  /\ projDirty'     = TRUE
  /\ UNCHANGED <<botEpoch, botPaused, botPolicy, convMinEpoch, cutoffPending,
                 clockExpired, convAlive, convSealed, execRecovery,
                 externalReceipt, approveCmds, denyCmdPending, pikaProj,
                 checkVars>>

EdgeFetchStatusSnapshot ==
  /\ ~envStable
  /\ (approvalState = "open" \/ pikaProj = "open")
  /\ LET cmd == [snapEpoch |-> botEpoch, snapPaused |-> botPaused, snapPolicy |-> botPolicy] IN
     /\ cmd \notin approveCmds
     /\ approveCmds' = approveCmds \cup {cmd}
  /\ UNCHANGED <<botEpoch, botPaused, botPolicy, convMinEpoch, cutoffPending,
                 clockExpired, convAlive, convSealed, replayClass,
                 approvalState, intentEpoch, execRecovery, externalReceipt,
                 denyCmdPending, projDirty, pikaProj, checkVars>>

OwnerSendDeny ==
  /\ ~envStable
  /\ ~denyCmdPending
  /\ (approvalState = "open" \/ pikaProj = "open")
  /\ denyCmdPending' = TRUE
  /\ UNCHANGED <<botEpoch, botPaused, botPolicy, convMinEpoch, cutoffPending,
                 clockExpired, convAlive, convSealed, replayClass,
                 approvalState, intentEpoch, execRecovery, externalReceipt,
                 approveCmds, projDirty, pikaProj, checkVars>>

ConvReceiveApproveCommand(cmd) ==
  /\ convAlive /\ cmd \in approveCmds
  /\ approveCmds' = approveCmds \ {cmd}
  /\ LET cutoffOk   == (intentEpoch >= convMinEpoch /\ cmd.snapEpoch >= convMinEpoch)
         epochMatch == (cmd.snapEpoch = intentEpoch)
         expiryOk   == ~clockExpired
         policyOk   == (~cmd.snapPaused /\ cmd.snapPolicy /= "deny" /\ ~convSealed)
         allClean   == (approvalState = "open" /\ cutoffOk /\ epochMatch /\ expiryOk /\ policyOk)
         breakDup   == (BreakNoSingleUseTransition
                        /\ approvalState = "completed" /\ cutoffOk /\ epochMatch /\ expiryOk /\ policyOk)
         breakM1    == (BreakStaleApproveAfterPauseResume
                        /\ approvalState = "open" /\ expiryOk /\ policyOk /\ ~epochMatch)
         breakF2    == (BreakStaleSnapshotBypassesPause
                        /\ approvalState = "open" /\ epochMatch /\ expiryOk /\ policyOk
                        /\ (botEpoch > intentEpoch \/ resumedAfterPause))
         breakExp   == (BreakApproveAfterExpiry
                        /\ approvalState = "open" /\ cutoffOk /\ epochMatch /\ policyOk /\ ~expiryOk)
     IN
     IF allClean THEN
       /\ approvalState'  = "executing"
       /\ execAuthorized' = TRUE
       /\ staleEpochExec' = (staleEpochExec \/ (intentEpoch < convMinEpoch)
                             \/ (resumedAfterPause /\ intentEpoch < botEpoch))
       /\ UNCHANGED <<externalReceipt, projDirty, execCount, badExec>>
     ELSE IF breakDup THEN
       /\ execCount' = execCount + 1
       /\ badExec'   = TRUE
       /\ UNCHANGED <<approvalState, externalReceipt, projDirty, execAuthorized, staleEpochExec>>
     ELSE IF breakM1 THEN
       /\ approvalState'  = "executing"
       /\ execAuthorized' = FALSE
       /\ staleEpochExec' = TRUE
       /\ UNCHANGED <<externalReceipt, projDirty, execCount, badExec>>
     ELSE IF breakF2 THEN
       /\ approvalState'  = "executing"
       /\ execAuthorized' = FALSE
       /\ staleEpochExec' = TRUE
       /\ UNCHANGED <<externalReceipt, projDirty, execCount, badExec>>
     ELSE IF breakExp THEN
       /\ approvalState'  = "executing"
       /\ execAuthorized' = FALSE
       /\ badExec'        = TRUE
       /\ UNCHANGED <<externalReceipt, projDirty, execCount, staleEpochExec>>
     ELSE IF approvalState = "open" THEN
       IF clockExpired THEN
         /\ approvalState' = "expired"
         /\ projDirty'     = TRUE
         /\ UNCHANGED <<externalReceipt, execAuthorized, execCount, badExec, staleEpochExec>>
       ELSE IF ~cutoffOk \/ ~epochMatch \/ cmd.snapPaused \/ convSealed THEN
         /\ approvalState' = "cancelled"
         /\ projDirty'     = TRUE
         /\ UNCHANGED <<externalReceipt, execAuthorized, execCount, badExec, staleEpochExec>>
       ELSE IF cmd.snapPolicy = "deny" THEN
         /\ approvalState' = "denied"
         /\ projDirty'     = TRUE
         /\ UNCHANGED <<externalReceipt, execAuthorized, execCount, badExec, staleEpochExec>>
       ELSE
         UNCHANGED <<approvalState, externalReceipt, projDirty, execAuthorized,
                     execCount, badExec, staleEpochExec>>
     ELSE
       UNCHANGED <<approvalState, externalReceipt, projDirty, execAuthorized,
                   execCount, badExec, staleEpochExec>>
  /\ UNCHANGED <<botEpoch, botPaused, botPolicy, convMinEpoch, cutoffPending,
                 clockExpired, convAlive, convSealed, replayClass, intentEpoch,
                 execRecovery, denyCmdPending, pikaProj, resumedAfterPause,
                 projRegressed, envStable>>

ConvHandleOwnerDeny ==
  /\ convAlive /\ denyCmdPending
  /\ denyCmdPending' = FALSE
  /\ IF approvalState = "open" THEN
       /\ approvalState' = "denied"
       /\ projDirty'     = TRUE
     ELSE
       UNCHANGED <<approvalState, projDirty>>
  /\ UNCHANGED <<botEpoch, botPaused, botPolicy, convMinEpoch, cutoffPending,
                 clockExpired, convAlive, convSealed, replayClass, intentEpoch,
                 execRecovery, externalReceipt, approveCmds, pikaProj, checkVars>>

ConvExecuteFrozenCall ==
  /\ convAlive
  /\ approvalState = "executing"
  /\ ~externalReceipt
  /\ (~execRecovery \/ (BreakResendUnsafeAfterEvict /\ replayClass = "unsafe"))
  /\ externalReceipt' = TRUE
  /\ execCount'       = execCount + 1
  /\ badExec'         = (badExec \/ ~execAuthorized
                         \/ (execRecovery /\ replayClass = "unsafe"))
  /\ UNCHANGED <<botEpoch, botPaused, botPolicy, convMinEpoch, cutoffPending,
                 clockExpired, convAlive, convSealed, replayClass,
                 approvalState, intentEpoch, execRecovery, approveCmds,
                 denyCmdPending, projDirty, pikaProj, resumedAfterPause,
                 execAuthorized, staleEpochExec, projRegressed, envStable>>

ConvFinishExecution ==
  /\ convAlive
  /\ approvalState = "executing"
  /\ ~execRecovery
  /\ externalReceipt
  /\ approvalState' = "completed"
  /\ projDirty'     = TRUE
  /\ UNCHANGED <<botEpoch, botPaused, botPolicy, convMinEpoch, cutoffPending,
                 clockExpired, convAlive, convSealed, replayClass, intentEpoch,
                 execRecovery, externalReceipt, approveCmds, denyCmdPending,
                 pikaProj, checkVars>>

ConvAbortOrSeal ==
  /\ ~envStable
  /\ convAlive /\ ~convSealed
  /\ convSealed' = TRUE
  /\ IF approvalState = "open" THEN
       /\ approvalState' = "cancelled"
       /\ projDirty'     = TRUE
     ELSE
       UNCHANGED <<approvalState, projDirty>>
  /\ UNCHANGED <<botEpoch, botPaused, botPolicy, convMinEpoch, cutoffPending,
                 clockExpired, convAlive, replayClass, intentEpoch,
                 execRecovery, externalReceipt, approveCmds, denyCmdPending,
                 pikaProj, checkVars>>

ConvEvict ==
  /\ ~envStable /\ convAlive
  /\ convAlive'    = FALSE
  /\ execRecovery' = (execRecovery \/ approvalState = "executing")
  /\ UNCHANGED <<botEpoch, botPaused, botPolicy, convMinEpoch, cutoffPending,
                 clockExpired, convSealed, replayClass, approvalState,
                 intentEpoch, externalReceipt, approveCmds, denyCmdPending,
                 projDirty, pikaProj, checkVars>>

ConvReload ==
  /\ ~convAlive
  /\ convAlive' = TRUE
  /\ UNCHANGED <<botEpoch, botPaused, botPolicy, convMinEpoch, cutoffPending,
                 clockExpired, convSealed, replayClass, approvalState,
                 intentEpoch, execRecovery, externalReceipt, approveCmds,
                 denyCmdPending, projDirty, pikaProj, checkVars>>

\* Alarm reconciliation on ConversationDO:
\* - Open intents expire/cancel on clockExpired or convMinEpoch fence.
\* - Evicted executing replay="unsafe" strictly settles to "unknown".
\* - Evicted executing replay="safe" (Opus R8 #8, Astra R8 §4, RFC-014 §5):
\*   * If externalReceipt = TRUE (retained durable receipt), settles "completed".
\*   * If ~externalReceipt /\ clockExpired: settles strictly to "unknown" (NEVER re-runs!).
\*   * If ~externalReceipt /\ (botPaused \/ intentEpoch < convMinEpoch): settles strictly
\*     to "unknown" without re-running during Pause (Opus R8 #3)!
\*   * Otherwise (~clockExpired /\ ~botPaused /\ intentEpoch >= convMinEpoch): reconciles
\*     idempotently once and marks "completed" upon externalReceipt.
ConvAlarmReconcile ==
  /\ convAlive
  /\ \/ /\ approvalState = "open"
        /\ \/ /\ clockExpired
              /\ approvalState' = "expired"
              /\ projDirty'     = TRUE
              /\ UNCHANGED <<externalReceipt, execCount, badExec>>
           \/ /\ ~clockExpired /\ intentEpoch < convMinEpoch
              /\ approvalState' = "cancelled"
              /\ projDirty'     = TRUE
              /\ UNCHANGED <<externalReceipt, execCount, badExec>>
     \/ /\ approvalState = "executing" /\ execRecovery
        /\ IF replayClass = "unsafe" THEN
             IF BreakResendUnsafeAfterEvict /\ externalReceipt THEN
               /\ execCount'     = execCount + 1
               /\ approvalState' = "completed"
               /\ projDirty'     = TRUE
               /\ UNCHANGED <<externalReceipt, badExec>>
             ELSE
               /\ approvalState' = "unknown"
               /\ projDirty'     = TRUE
               /\ UNCHANGED <<externalReceipt, execCount, badExec>>
           ELSE
             IF externalReceipt THEN
               /\ approvalState' = "completed"
               /\ projDirty'     = TRUE
               /\ UNCHANGED <<externalReceipt, execCount, badExec>>
             ELSE IF clockExpired THEN
               IF BreakSafeRecoveryAfterExpiry THEN
                 \* Deliberate break (Opus R8 #8 / Astra R8 §4): re-runs safe recovery after ClockExpire!
                 /\ externalReceipt' = TRUE
                 /\ execCount'       = execCount + 1
                 /\ approvalState'   = "completed"
                 /\ projDirty'       = TRUE
                 /\ badExec'         = TRUE
               ELSE
                 /\ approvalState' = "unknown"
                 /\ projDirty'     = TRUE
                 /\ UNCHANGED <<externalReceipt, execCount, badExec>>
             ELSE IF botPaused \/ intentEpoch < convMinEpoch THEN
               \* Opus R8 #3: do not re-run un-receipted safe recovery during Pause!
               /\ approvalState' = "unknown"
               /\ projDirty'     = TRUE
               /\ UNCHANGED <<externalReceipt, execCount, badExec>>
             ELSE IF BreakCompleteWithoutReceipt THEN
               /\ approvalState' = "completed"
               /\ projDirty'     = TRUE
               /\ UNCHANGED <<externalReceipt, execCount, badExec>>
             ELSE
               /\ externalReceipt' = TRUE
               /\ execCount'       = execCount + 1
               /\ approvalState'   = "completed"
               /\ projDirty'       = TRUE
               /\ UNCHANGED badExec
  /\ UNCHANGED <<botEpoch, botPaused, botPolicy, convMinEpoch, cutoffPending,
                 clockExpired, convAlive, convSealed, replayClass, intentEpoch,
                 execRecovery, approveCmds, denyCmdPending, pikaProj,
                 resumedAfterPause, execAuthorized, staleEpochExec,
                 projRegressed, envStable>>

ConvSyncProjection(loseAck) ==
  /\ convAlive /\ projDirty
  /\ approvalState \in ({"open"} \cup TerminalStates)
  /\ loseAck \in BOOLEAN
  /\ (loseAck => ~envStable)
  /\ IF pikaProj \in TerminalStates /\ approvalState = "open" THEN
       /\ projDirty' = FALSE
       /\ UNCHANGED <<pikaProj, projRegressed>>
     ELSE
       /\ pikaProj'      = approvalState
       /\ projRegressed' = (projRegressed \/ (pikaProj \in TerminalStates /\ approvalState = "open"))
       /\ projDirty'     = IF loseAck THEN TRUE ELSE FALSE
  /\ UNCHANGED <<botEpoch, botPaused, botPolicy, convMinEpoch, cutoffPending,
                 clockExpired, convAlive, convSealed, replayClass,
                 approvalState, intentEpoch, execRecovery, externalReceipt,
                 approveCmds, denyCmdPending, resumedAfterPause,
                 execAuthorized, execCount, badExec, staleEpochExec, envStable>>

-----------------------------------------------------------------------------
(* PikaDO Lifecycle, Active/Idle Cutoff Push, & Environment Faults *)

PikaPause ==
  /\ ~envStable /\ ~botPaused /\ botEpoch = 1
  /\ botPaused'     = TRUE
  /\ botEpoch'      = 2
  /\ cutoffPending' = TRUE
  /\ UNCHANGED <<botPolicy, convMinEpoch, clockExpired, convAlive, convSealed,
                 replayClass, approvalState, intentEpoch, execRecovery,
                 externalReceipt, approveCmds, denyCmdPending, projDirty,
                 pikaProj, checkVars>>

\* Delivers Pause epoch cutoff to ConversationDO (active OR idle) and ACKs ONLY after
\* any already-executing approval has settled (Opus R8 #3)!
PikaDeliverCutoffToConv ==
  /\ convAlive /\ cutoffPending
  /\ approvalState /= "executing"
  /\ cutoffPending' = FALSE
  /\ convMinEpoch'  = IF BreakStaleSnapshotBypassesPause THEN convMinEpoch
                      ELSE IF botEpoch > convMinEpoch THEN botEpoch ELSE convMinEpoch
  /\ UNCHANGED <<botEpoch, botPaused, botPolicy, clockExpired, convAlive,
                 convSealed, replayClass, approvalState, intentEpoch,
                 execRecovery, externalReceipt, approveCmds, denyCmdPending,
                 projDirty, pikaProj, checkVars>>

PikaResume ==
  /\ ~envStable /\ botPaused /\ botEpoch = 2 /\ ~cutoffPending
  /\ botPaused'         = FALSE
  /\ resumedAfterPause' = TRUE
  /\ UNCHANGED <<botEpoch, botPolicy, convMinEpoch, cutoffPending,
                 clockExpired, convAlive, convSealed, replayClass,
                 approvalState, intentEpoch, execRecovery, externalReceipt,
                 approveCmds, denyCmdPending, projDirty, pikaProj,
                 execAuthorized, execCount, badExec, staleEpochExec,
                 projRegressed, envStable>>

PikaPolicyFlip(newPol) ==
  /\ ~envStable /\ newPol \in {"ask", "deny"} /\ newPol /= botPolicy
  /\ botPolicy' = newPol
  /\ UNCHANGED <<botEpoch, botPaused, convMinEpoch, cutoffPending,
                 clockExpired, convAlive, convSealed, replayClass,
                 approvalState, intentEpoch, execRecovery, externalReceipt,
                 approveCmds, denyCmdPending, projDirty, pikaProj, checkVars>>

ClockExpire ==
  /\ ~clockExpired
  /\ clockExpired' = TRUE
  /\ UNCHANGED <<botEpoch, botPaused, botPolicy, convMinEpoch, cutoffPending,
                 convAlive, convSealed, replayClass, approvalState,
                 intentEpoch, execRecovery, externalReceipt, approveCmds,
                 denyCmdPending, projDirty, pikaProj, checkVars>>

DropApproveCmd(cmd) ==
  /\ ~envStable /\ cmd \in approveCmds
  /\ approveCmds' = approveCmds \ {cmd}
  /\ UNCHANGED <<botEpoch, botPaused, botPolicy, convMinEpoch, cutoffPending,
                 clockExpired, convAlive, convSealed, replayClass,
                 approvalState, intentEpoch, execRecovery, externalReceipt,
                 denyCmdPending, projDirty, pikaProj, checkVars>>

DropDenyCmd ==
  /\ ~envStable /\ denyCmdPending
  /\ denyCmdPending' = FALSE
  /\ UNCHANGED <<botEpoch, botPaused, botPolicy, convMinEpoch, cutoffPending,
                 clockExpired, convAlive, convSealed, replayClass,
                 approvalState, intentEpoch, execRecovery, externalReceipt,
                 approveCmds, projDirty, pikaProj, checkVars>>

Stabilize ==
  /\ AllowStabilize /\ ~envStable
  /\ envStable' = TRUE
  /\ UNCHANGED <<botEpoch, botPaused, botPolicy, convMinEpoch, cutoffPending,
                 clockExpired, convAlive, convSealed, replayClass,
                 approvalState, intentEpoch, execRecovery, externalReceipt,
                 approveCmds, denyCmdPending, projDirty, pikaProj,
                 resumedAfterPause, execAuthorized, execCount, badExec,
                 staleEpochExec, projRegressed>>

-----------------------------------------------------------------------------
(* Next-State Relation, Invariants & Liveness *)

Next ==
  \/ \E rm \in ReplayClasses : ConvStoreFrozenApproval(rm)
  \/ EdgeFetchStatusSnapshot \/ OwnerSendDeny
  \/ \E cmd \in approveCmds : ConvReceiveApproveCommand(cmd) \/ DropApproveCmd(cmd)
  \/ ConvHandleOwnerDeny \/ DropDenyCmd
  \/ ConvExecuteFrozenCall \/ ConvFinishExecution
  \/ ConvAbortOrSeal \/ ConvEvict \/ ConvReload
  \/ ConvAlarmReconcile
  \/ ConvSyncProjection(FALSE) \/ ConvSyncProjection(TRUE)
  \/ PikaPause \/ PikaDeliverCutoffToConv \/ PikaResume
  \/ \E p \in {"ask", "deny"} : PikaPolicyFlip(p)
  \/ ClockExpire
  \/ Stabilize

Spec == Init /\ [][Next]_vars

\* --- Safety Invariants ---

TypeOK ==
  /\ botEpoch \in 1..2
  /\ botPaused \in BOOLEAN
  /\ botPolicy \in {"ask", "deny"}
  /\ convMinEpoch \in 1..2
  /\ cutoffPending \in BOOLEAN
  /\ clockExpired \in BOOLEAN
  /\ convAlive \in BOOLEAN
  /\ convSealed \in BOOLEAN
  /\ replayClass \in ({"none"} \cup ReplayClasses)
  /\ approvalState \in ({"none", "open", "executing"} \cup TerminalStates)
  /\ intentEpoch \in 0..2
  /\ execRecovery \in BOOLEAN
  /\ externalReceipt \in BOOLEAN
  /\ denyCmdPending \in BOOLEAN
  /\ projDirty \in BOOLEAN
  /\ pikaProj \in ({"none", "open"} \cup TerminalStates)

AtMostOneExecution ==
  /\ execCount <= 1
  /\ (approvalState = "completed" => (externalReceipt /\ execCount >= 1))

NoEffectAfterDenyCancelExpireOrPause ==
  /\ ~badExec
  /\ (execCount > 0 => execAuthorized)

NoStaleEpochApproveAfterResume ==
  ~staleEpochExec

UnsafeEvictSettlesUnknown ==
  (approvalState = "completed" /\ execRecovery) => replayClass = "safe"

ProjectionMonotone ==
  ~projRegressed

\* Opus R8 #3: While paused with cutoff ACKed ("drained"), no approval is still executing!
NoCutoffAckWhileExecuting ==
  (botPaused /\ ~cutoffPending /\ botEpoch = 2) => approvalState /= "executing"

\* --- Liveness (under fair reload, cutoff push, expiry, execution, reconciliation, projection) ---

Fairness ==
  /\ WF_vars(ConvReload)
  /\ WF_vars(PikaDeliverCutoffToConv)
  /\ WF_vars(ClockExpire)
  /\ WF_vars(\E cmd \in approveCmds : ConvReceiveApproveCommand(cmd))
  /\ WF_vars(ConvHandleOwnerDeny)
  /\ WF_vars(ConvExecuteFrozenCall)
  /\ WF_vars(ConvFinishExecution)
  /\ WF_vars(ConvAlarmReconcile)
  /\ WF_vars(ConvSyncProjection(FALSE))

LiveSpec == Spec /\ Fairness

AllSettledAndProjected ==
  /\ ~cutoffPending
  /\ (approvalState /= "none" =>
        /\ approvalState \in TerminalStates
        /\ pikaProj = approvalState
        /\ ~projDirty)

Liveness ==
  envStable ~> AllSettledAndProjected

=============================================================================
