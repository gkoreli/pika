------------------------ MODULE NodeControlTakeover -------------------------
(***************************************************************************)
(* Model 2: Daemon-Owned Follow-Up Queue, Single-TX Worktree Commit,       *)
(* Takeover Generation Fence, Urgent Stop vs Detach, & Assign Worker       *)
(* Restart (RFC-015 Part 1, Round 8: Opus S4 + B4 + M1 + Astra M3 + F9)    *)
(*                                                                         *)
(* Key ownership & Round 8 alignments:                                     *)
(* - Daemon (pika-node) is the SOLE writer of node.sqlite (agent_controllers*)
(*   + cloud_agent_ops + node_allocations). Worker (agent-host) never      *)
(*   writes node.sqlite and holds no competing follow-up queue (Opus S4).  *)
(* - cloud_agent_ops uses 3 clean lifecycle states:                        *)
(*     queued | dispatched | settled (Opus §3.1)                           *)
(*   Expiry (expires_at) is checked ONLY on arrival for BOTH worktree.create*)
(*   (Astra F9 / Opus §4: zero post-Git expiry drop!) and agent.send       *)
(*   (Opus M1: never silently expiring an already-queued follow-up while a *)
(*   turn is busy!). BreakNoExpiryAfterPrune isolates post-prune arrival   *)
(*   replay strictly after cache pruning.                                  *)
(* - worktree.create commits node_allocations + cloud_agent_ops in ONE     *)
(*   node.sqlite transaction (Opus §2); human or unmarked checkouts settle *)
(*   strictly as "conflict".                                               *)
(* - Bot-preserving urgent agent.stop (BotUrgentStop) stops the running    *)
(*   turn and cancels queued follow-ups while KEEPING controllerOwner =    *)
(*   "cloud". Explicit Human "Take over" (HumanTakeoverDetach) immediately *)
(*   cancels any queued follow-up inside the detach transaction (matching  *)
(*   RFC-015 §6.1 1-to-1!), transfers ownership to "human", and increments *)
(*   controllerGen (Astra M3).                                             *)
(* - Owner-only "Assign to Bot" (HumanAssignToBot) MUST stop any live      *)
(*   unrestricted Human worker FIRST, commit UPDATE agent_controllers      *)
(*   (controllerGen += 1), and spawn a fresh "bot_bounded" worker before   *)
(*   any Bot command can execute (Opus B4).                                *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  AllowStabilize,                    \* TRUE only in liveness configs
  EnableWorktree,                    \* TRUE: verify single-TX worktree & post-Git recovery
  EnablePrompt,                      \* TRUE: verify daemon-owned queue, stop/detach & assign
  \* --- Deliberate breaks (all FALSE in clean configs; each must fail TLC) ---
  BreakNoDaemonDispatchFence,        \* Daemon dispatches queued follow-up without gen/owner fence
  BreakNoExpiryAfterPrune,           \* Re-admit expired op strictly AFTER cache prune (Astra §3)
  BreakClaimHumanWorktree,           \* Recovery claims human or unmarked partial worktree
  BreakNoDigestCheckOnRetry,         \* Retry with mismatched digest accepted
  BreakAssignWithoutWorkerRestart    \* Assign skips stopping unrestricted Human worker (Opus B4)

Digests == {"d1", "d2"}

\* --- System state ---
VARIABLES
  clock,             \* Logical clock: 0..1 (non-extendable expiresAt = 1)
  \* Part A: Arrival-only expiry & single-TX worktree commit (Astra F9)
  wtOpStatus,        \* "none" | "queued" | "settled"
  wtOutcome,         \* "none" | "ok" | "conflict" | "fenced"
  wtOpDigest,        \* "none" | "d1" | "d2"
  wtOpExpiresAt,     \* 0..1
  wtOrigExp,         \* Immutable non-extendable expiresAt bound into opId (0..1)
  wtPruned,          \* TRUE once expired wt op row was pruned from cache (Astra §3)
  gitState,          \* "none" | "human" | "git_partial_no_marker" | "git_with_marker"
  allocOwner,        \* "none" | "cloud_op"
  \* Part B: Daemon-owned follow-up queue (S4), agent_controllers, & worker bounds (B4)
  controllerGen,     \* Daemon monotone controllerGeneration in agent_controllers: 1..3
  controllerOwner,   \* "cloud" | "human" | "none"
  localOptOut,       \* TRUE if local cloudControl set to "off"
  sessionDeleted,    \* TRUE if human deleted session
  workerAlive,       \* TRUE while worker process is running
  workerBounds,      \* "none" | "bot_bounded" | "unrestricted_human"
  agentBusy,         \* TRUE while worker is executing a turn
  sendOpStatus,      \* 3-state cloud_agent_ops: "none" | "queued" | "dispatched" | "settled"
  sendOutcome,       \* "none" | "succeeded" | "cancelled" | "fenced" | "unknown"
  sendOpDigest,      \* "none" | "d1" | "d2"
  sendOpExpiresAt,   \* 0..1
  sendOrigExp,       \* Immutable non-extendable expiresAt bound into opId (0..1)
  sendOpGen,         \* 0..3
  sendPruned         \* TRUE once expired send op row was pruned from cache (Astra §3)

\* --- Check-only ghost variables (never guard system actions) ---
VARIABLES
  wtExecCount,               \* Number of times worktree Git creation executed
  sendExecCount,             \* Number of times queued prompt dispatched to worker
  staleExecViolation,        \* TRUE if queued prompt dispatched after takeover/opt-out/delete
  expiredExecViolation,      \* TRUE if an op executed after expired post-prune replay
  hijackedHumanWorktree,     \* TRUE if recovery claimed human or unmarked partial worktree
  digestMismatchExec,        \* TRUE if a retry with mismatched digest was accepted
  unrestrictedExecViolation, \* TRUE if Bot prompt executed on unrestricted_human worker (Opus B4)
  envStable                  \* TRUE once environment faults cease (liveness configs only)

checkVars == <<wtExecCount, sendExecCount, staleExecViolation,
               expiredExecViolation, hijackedHumanWorktree,
               digestMismatchExec, unrestrictedExecViolation, envStable>>

vars == <<clock, wtOpStatus, wtOutcome, wtOpDigest, wtOpExpiresAt, wtOrigExp,
          wtPruned, gitState, allocOwner, controllerGen, controllerOwner,
          localOptOut, sessionDeleted, workerAlive, workerBounds, agentBusy,
          sendOpStatus, sendOutcome, sendOpDigest, sendOpExpiresAt,
          sendOrigExp, sendOpGen, sendPruned, wtExecCount, sendExecCount,
          staleExecViolation, expiredExecViolation, hijackedHumanWorktree,
          digestMismatchExec, unrestrictedExecViolation, envStable>>

-----------------------------------------------------------------------------
(* Initial State *)

Init ==
  /\ clock                     = 0
  /\ wtOpStatus                = "none"
  /\ wtOutcome                 = "none"
  /\ wtOpDigest                = "none"
  /\ wtOpExpiresAt             = 0
  /\ wtOrigExp                 = 0
  /\ wtPruned                  = FALSE
  /\ gitState                  = "none"
  /\ allocOwner                = "none"
  /\ controllerGen             = 1
  /\ controllerOwner           = "cloud"
  /\ localOptOut               = FALSE
  /\ sessionDeleted            = FALSE
  /\ workerAlive               = TRUE
  /\ workerBounds              = "bot_bounded"
  /\ agentBusy                 = FALSE
  /\ sendOpStatus              = "none"
  /\ sendOutcome               = "none"
  /\ sendOpDigest              = "none"
  /\ sendOpExpiresAt           = 0
  /\ sendOrigExp               = 0
  /\ sendOpGen                 = 0
  /\ sendPruned                = FALSE
  /\ wtExecCount               = 0
  /\ sendExecCount             = 0
  /\ staleExecViolation        = FALSE
  /\ expiredExecViolation      = FALSE
  /\ hijackedHumanWorktree     = FALSE
  /\ digestMismatchExec        = FALSE
  /\ unrestrictedExecViolation = FALSE
  /\ envStable                 = FALSE

-----------------------------------------------------------------------------
(* Part A: Arrival-Only Expiry & Single-TX worktree.create (Astra F9) *)

CloudWorktreeCreate(d, exp) ==
  /\ EnableWorktree /\ ~envStable
  /\ ~localOptOut
  /\ d \in Digests /\ exp = 1
  /\ (wtOrigExp = 0 => d = "d1")
  /\ (wtOrigExp /= 0 => exp = wtOrigExp)
  /\ LET postPruneSkip == (BreakNoExpiryAfterPrune /\ wtPruned) IN
     IF ~postPruneSkip /\ exp <= clock THEN
       UNCHANGED <<wtOpStatus, wtOutcome, wtOpDigest, wtOpExpiresAt, wtOrigExp,
                   digestMismatchExec>>
     ELSE IF wtOpStatus = "none" THEN
       /\ wtOpStatus'    = "queued"
       /\ wtOutcome'     = "none"
       /\ wtOpDigest'    = d
       /\ wtOpExpiresAt' = exp
       /\ wtOrigExp'     = IF wtOrigExp = 0 THEN exp ELSE wtOrigExp
       /\ UNCHANGED digestMismatchExec
     ELSE IF d /= wtOpDigest THEN
       IF BreakNoDigestCheckOnRetry THEN
         /\ digestMismatchExec' = TRUE
         /\ UNCHANGED <<wtOpStatus, wtOutcome, wtOpDigest, wtOpExpiresAt, wtOrigExp>>
       ELSE
         UNCHANGED <<wtOpStatus, wtOutcome, wtOpDigest, wtOpExpiresAt, wtOrigExp,
                     digestMismatchExec>>
     ELSE
       UNCHANGED <<wtOpStatus, wtOutcome, wtOpDigest, wtOpExpiresAt, wtOrigExp,
                   digestMismatchExec>>
  /\ UNCHANGED <<clock, wtPruned, gitState, allocOwner, controllerGen,
                 controllerOwner, localOptOut, sessionDeleted, workerAlive,
                 workerBounds, agentBusy, sendOpStatus, sendOutcome,
                 sendOpDigest, sendOpExpiresAt, sendOrigExp, sendOpGen,
                 sendPruned, wtExecCount, sendExecCount, staleExecViolation,
                 expiredExecViolation, hijackedHumanWorktree,
                 unrestrictedExecViolation, envStable>>

HumanCreateWorktree ==
  /\ EnableWorktree /\ ~envStable
  /\ gitState = "none"
  /\ gitState' = "human"
  /\ UNCHANGED <<clock, wtOpStatus, wtOutcome, wtOpDigest, wtOpExpiresAt,
                 wtOrigExp, wtPruned, allocOwner, controllerGen,
                 controllerOwner, localOptOut, sessionDeleted, workerAlive,
                 workerBounds, agentBusy, sendOpStatus, sendOutcome,
                 sendOpDigest, sendOpExpiresAt, sendOrigExp, sendOpGen,
                 sendPruned, checkVars>>

\* Arrival expiry already passed at CloudWorktreeCreate (no post-arrival expiry drop [Astra F9]!).
NodeGitCreateWorktree(withMarker) ==
  /\ EnableWorktree
  /\ wtOpStatus = "queued"
  /\ (gitState = "none" \/ (BreakNoExpiryAfterPrune /\ wtPruned /\ gitState = "git_with_marker"))
  /\ ~localOptOut
  /\ withMarker \in BOOLEAN
  /\ (~withMarker => ~envStable)
  /\ IF withMarker THEN
       /\ gitState'             = "git_with_marker"
       /\ wtExecCount'          = wtExecCount + 1
       /\ expiredExecViolation' = (expiredExecViolation \/ (wtPruned /\ wtOpExpiresAt <= clock))
     ELSE
       /\ gitState' = "git_partial_no_marker"
       /\ UNCHANGED <<wtExecCount, expiredExecViolation>>
  /\ UNCHANGED <<clock, wtOpStatus, wtOutcome, wtOpDigest, wtOpExpiresAt,
                 wtOrigExp, wtPruned, allocOwner, controllerGen,
                 controllerOwner, localOptOut, sessionDeleted, workerAlive,
                 workerBounds, agentBusy, sendOpStatus, sendOutcome,
                 sendOpDigest, sendOpExpiresAt, sendOrigExp, sendOpGen,
                 sendPruned, sendExecCount, staleExecViolation,
                 hijackedHumanWorktree, digestMismatchExec,
                 unrestrictedExecViolation, envStable>>

\* Single-TX commit of node_allocations + cloud_agent_ops in node.sqlite (Opus §2, Astra F9)!
\* Does NOT drop an already-created worktree marker on clock expiry (arrival-only expiry!).
NodeCommitWorktreeAlloc ==
  /\ EnableWorktree
  /\ wtOpStatus = "queued"
  /\ (localOptOut \/ gitState /= "none")
  /\ IF localOptOut THEN
       /\ wtOpStatus' = "settled"
       /\ wtOutcome'  = "fenced"
       /\ UNCHANGED <<allocOwner, hijackedHumanWorktree>>
     ELSE IF gitState = "git_with_marker" THEN
       /\ allocOwner' = "cloud_op"
       /\ wtOpStatus' = "settled"
       /\ wtOutcome'  = "ok"
       /\ UNCHANGED hijackedHumanWorktree
     ELSE
       IF BreakClaimHumanWorktree THEN
         /\ allocOwner'            = "cloud_op"
         /\ wtOpStatus'            = "settled"
         /\ wtOutcome'             = "ok"
         /\ hijackedHumanWorktree' = TRUE
       ELSE
         /\ wtOpStatus' = "settled"
         /\ wtOutcome'  = "conflict"
         /\ UNCHANGED <<allocOwner, hijackedHumanWorktree>>
  /\ UNCHANGED <<clock, wtOpDigest, wtOpExpiresAt, wtOrigExp, wtPruned,
                 gitState, controllerGen, controllerOwner, localOptOut,
                 sessionDeleted, workerAlive, workerBounds, agentBusy,
                 sendOpStatus, sendOutcome, sendOpDigest, sendOpExpiresAt,
                 sendOrigExp, sendOpGen, sendPruned, wtExecCount,
                 sendExecCount, staleExecViolation, expiredExecViolation,
                 digestMismatchExec, unrestrictedExecViolation, envStable>>

NodePruneExpiredWtOp ==
  /\ EnableWorktree /\ ~envStable
  /\ wtOpStatus = "settled" /\ clock >= wtOpExpiresAt
  /\ wtOpStatus'    = "none"
  /\ wtOutcome'     = "none"
  /\ wtOpDigest'    = "none"
  /\ wtOpExpiresAt' = 0
  /\ wtPruned'      = TRUE
  /\ UNCHANGED <<clock, wtOrigExp, gitState, allocOwner, controllerGen,
                 controllerOwner, localOptOut, sessionDeleted, workerAlive,
                 workerBounds, agentBusy, sendOpStatus, sendOutcome,
                 sendOpDigest, sendOpExpiresAt, sendOrigExp, sendOpGen,
                 sendPruned, checkVars>>

-----------------------------------------------------------------------------
(* Part B: Daemon-Owned Follow-Up Queue (S4), Stop vs Detach, & Assign (B4) *)

BotStartPriorTurn ==
  /\ EnablePrompt /\ ~envStable
  /\ controllerOwner = "cloud" /\ ~sessionDeleted /\ ~localOptOut
  /\ ~agentBusy /\ sendOpStatus = "none"
  /\ workerAlive'  = TRUE
  /\ workerBounds' = IF workerAlive THEN workerBounds ELSE "bot_bounded"
  /\ agentBusy'    = TRUE
  /\ UNCHANGED <<clock, wtOpStatus, wtOutcome, wtOpDigest, wtOpExpiresAt,
                 wtOrigExp, wtPruned, gitState, allocOwner, controllerGen,
                 controllerOwner, localOptOut, sessionDeleted, sendOpStatus,
                 sendOutcome, sendOpDigest, sendOpExpiresAt, sendOrigExp,
                 sendOpGen, sendPruned, checkVars>>

CloudSendPrompt(d, g, exp) ==
  /\ EnablePrompt /\ ~envStable
  /\ d \in Digests /\ g \in 1..3 /\ exp = 1
  /\ (sendOrigExp = 0 => d = "d1")
  /\ (sendOrigExp /= 0 => exp = sendOrigExp)
  /\ ~sessionDeleted /\ ~localOptOut /\ controllerOwner = "cloud"
  /\ g = controllerGen
  /\ LET postPruneSkip == (BreakNoExpiryAfterPrune /\ sendPruned) IN
     IF ~postPruneSkip /\ exp <= clock THEN
       UNCHANGED <<sendOpStatus, sendOutcome, sendOpDigest, sendOpExpiresAt,
                   sendOrigExp, sendOpGen, digestMismatchExec>>
     ELSE IF sendOpStatus = "none" THEN
       /\ sendOpStatus'    = "queued"
       /\ sendOutcome'     = "none"
       /\ sendOpDigest'    = d
       /\ sendOpExpiresAt' = exp
       /\ sendOrigExp'     = IF sendOrigExp = 0 THEN exp ELSE sendOrigExp
       /\ sendOpGen'       = g
       /\ UNCHANGED digestMismatchExec
     ELSE IF d /= sendOpDigest THEN
       IF BreakNoDigestCheckOnRetry THEN
         /\ digestMismatchExec' = TRUE
         /\ UNCHANGED <<sendOpStatus, sendOutcome, sendOpDigest,
                        sendOpExpiresAt, sendOrigExp, sendOpGen>>
       ELSE
         UNCHANGED <<sendOpStatus, sendOutcome, sendOpDigest, sendOpExpiresAt,
                     sendOrigExp, sendOpGen, digestMismatchExec>>
     ELSE
       UNCHANGED <<sendOpStatus, sendOutcome, sendOpDigest, sendOpExpiresAt,
                   sendOrigExp, sendOpGen, digestMismatchExec>>
  /\ UNCHANGED <<clock, wtOpStatus, wtOutcome, wtOpDigest, wtOpExpiresAt,
                 wtOrigExp, wtPruned, gitState, allocOwner, controllerGen,
                 controllerOwner, localOptOut, sessionDeleted, workerAlive,
                 workerBounds, agentBusy, sendPruned, wtExecCount,
                 sendExecCount, staleExecViolation, expiredExecViolation,
                 hijackedHumanWorktree, unrestrictedExecViolation, envStable>>

DaemonDispatchOnIdle ==
  /\ EnablePrompt
  /\ sendOpStatus = "queued" /\ ~agentBusy
  /\ LET fenced   == (sendOpGen /= controllerGen \/ controllerOwner /= "cloud"
                      \/ localOptOut \/ sessionDeleted)
         nextBnds == IF workerAlive THEN workerBounds ELSE "bot_bounded"
     IN
     IF ~BreakNoDaemonDispatchFence /\ fenced THEN
       /\ sendOpStatus' = "settled"
       /\ sendOutcome'  = "fenced"
       /\ UNCHANGED <<workerAlive, workerBounds, agentBusy, sendExecCount,
                      staleExecViolation, expiredExecViolation,
                      unrestrictedExecViolation>>
     ELSE
       /\ sendOpStatus'              = "dispatched"
       /\ workerAlive'               = TRUE
       /\ workerBounds'              = nextBnds
       /\ agentBusy'                 = TRUE
       /\ sendExecCount'             = sendExecCount + 1
       /\ staleExecViolation'        = (staleExecViolation \/ fenced)
       /\ expiredExecViolation'      = (expiredExecViolation \/ (sendPruned /\ sendOpExpiresAt <= clock))
       /\ unrestrictedExecViolation' = (unrestrictedExecViolation \/ nextBnds /= "bot_bounded")
       /\ UNCHANGED sendOutcome
  /\ UNCHANGED <<clock, wtOpStatus, wtOutcome, wtOpDigest, wtOpExpiresAt,
                 wtOrigExp, wtPruned, gitState, allocOwner, controllerGen,
                 controllerOwner, localOptOut, sessionDeleted,
                 sendOpDigest, sendOpExpiresAt, sendOrigExp, sendOpGen,
                 sendPruned, wtExecCount, hijackedHumanWorktree,
                 digestMismatchExec, envStable>>

WorkerCompleteTurn ==
  /\ EnablePrompt /\ agentBusy
  /\ agentBusy' = FALSE
  /\ IF sendOpStatus = "dispatched" THEN
       /\ sendOpStatus' = "settled"
       /\ sendOutcome'  = "succeeded"
     ELSE
       UNCHANGED <<sendOpStatus, sendOutcome>>
  /\ UNCHANGED <<clock, wtOpStatus, wtOutcome, wtOpDigest, wtOpExpiresAt,
                 wtOrigExp, wtPruned, gitState, allocOwner, controllerGen,
                 controllerOwner, localOptOut, sessionDeleted, workerAlive,
                 workerBounds, sendOpDigest, sendOpExpiresAt, sendOrigExp,
                 sendOpGen, sendPruned, checkVars>>

WorkerCrash ==
  /\ EnablePrompt /\ ~envStable /\ workerAlive
  /\ workerAlive'  = FALSE
  /\ workerBounds' = "none"
  /\ agentBusy'    = FALSE
  /\ IF sendOpStatus = "dispatched" THEN
       /\ sendOpStatus' = "settled"
       /\ sendOutcome'  = "unknown"
     ELSE
       UNCHANGED <<sendOpStatus, sendOutcome>>
  /\ UNCHANGED <<clock, wtOpStatus, wtOutcome, wtOpDigest, wtOpExpiresAt,
                 wtOrigExp, wtPruned, gitState, allocOwner, controllerGen,
                 controllerOwner, localOptOut, sessionDeleted, sendOpDigest,
                 sendOpExpiresAt, sendOrigExp, sendOpGen, sendPruned, checkVars>>

BotUrgentStop ==
  /\ EnablePrompt /\ ~envStable
  /\ controllerOwner = "cloud" /\ ~sessionDeleted /\ ~localOptOut
  /\ (agentBusy \/ sendOpStatus \in {"queued", "dispatched"})
  /\ workerAlive'  = FALSE
  /\ workerBounds' = "none"
  /\ agentBusy'    = FALSE
  /\ IF sendOpStatus = "queued" THEN
       /\ sendOpStatus' = "settled"
       /\ sendOutcome'  = "cancelled"
     ELSE IF sendOpStatus = "dispatched" THEN
       /\ sendOpStatus' = "settled"
       /\ sendOutcome'  = "unknown"
     ELSE
       UNCHANGED <<sendOpStatus, sendOutcome>>
  /\ UNCHANGED <<clock, wtOpStatus, wtOutcome, wtOpDigest, wtOpExpiresAt,
                 wtOrigExp, wtPruned, gitState, allocOwner, controllerGen,
                 controllerOwner, localOptOut, sessionDeleted, sendOpDigest,
                 sendOpExpiresAt, sendOrigExp, sendOpGen, sendPruned, checkVars>>

\* Explicit Human "Take over" detach (RFC-015 §6.1 1-to-1!): immediately cancels any
\* queued follow-up inside the detach transaction, transfers ownership to "human",
\* and increments controllerGen!
HumanTakeoverDetach ==
  /\ ~envStable
  /\ ~sessionDeleted /\ controllerOwner = "cloud" /\ controllerGen < 3
  /\ controllerGen'   = controllerGen + 1
  /\ controllerOwner' = "human"
  /\ workerAlive'     = FALSE
  /\ workerBounds'    = "none"
  /\ agentBusy'       = FALSE
  /\ IF sendOpStatus = "queued" THEN
       /\ sendOpStatus' = "settled"
       /\ sendOutcome'  = "cancelled"
     ELSE IF sendOpStatus = "dispatched" THEN
       /\ sendOpStatus' = "settled"
       /\ sendOutcome'  = "unknown"
     ELSE
       UNCHANGED <<sendOpStatus, sendOutcome>>
  /\ UNCHANGED <<clock, wtOpStatus, wtOutcome, wtOpDigest, wtOpExpiresAt,
                 wtOrigExp, wtPruned, gitState, allocOwner, localOptOut,
                 sessionDeleted, sendOpDigest, sendOpExpiresAt, sendOrigExp,
                 sendOpGen, sendPruned, checkVars>>

HumanStartUnrestrictedWorker ==
  /\ EnablePrompt /\ ~envStable
  /\ controllerOwner = "human" /\ ~sessionDeleted /\ ~workerAlive
  /\ workerAlive'  = TRUE
  /\ workerBounds' = "unrestricted_human"
  /\ UNCHANGED <<clock, wtOpStatus, wtOutcome, wtOpDigest, wtOpExpiresAt,
                 wtOrigExp, wtPruned, gitState, allocOwner, controllerGen,
                 controllerOwner, localOptOut, sessionDeleted, agentBusy,
                 sendOpStatus, sendOutcome, sendOpDigest, sendOpExpiresAt,
                 sendOrigExp, sendOpGen, sendPruned, checkVars>>

HumanAssignToBot ==
  /\ EnablePrompt /\ ~envStable
  /\ ~sessionDeleted /\ ~localOptOut /\ ~agentBusy
  /\ controllerOwner = "human" /\ controllerGen < 3
  /\ controllerGen'   = controllerGen + 1
  /\ controllerOwner' = "cloud"
  /\ IF BreakAssignWithoutWorkerRestart THEN
       UNCHANGED <<workerAlive, workerBounds>>
     ELSE
       /\ workerAlive'  = FALSE
       /\ workerBounds' = "none"
  /\ UNCHANGED <<clock, wtOpStatus, wtOutcome, wtOpDigest, wtOpExpiresAt,
                 wtOrigExp, wtPruned, gitState, allocOwner, localOptOut,
                 sessionDeleted, agentBusy, sendOpStatus, sendOutcome,
                 sendOpDigest, sendOpExpiresAt, sendOrigExp, sendOpGen,
                 sendPruned, checkVars>>

HumanDeleteSession ==
  /\ ~envStable /\ ~sessionDeleted /\ controllerGen < 3
  /\ sessionDeleted'  = TRUE
  /\ controllerOwner' = "none"
  /\ controllerGen'   = controllerGen + 1
  /\ workerAlive'     = FALSE
  /\ workerBounds'    = "none"
  /\ agentBusy'       = FALSE
  /\ IF sendOpStatus = "queued" THEN
       /\ sendOpStatus' = "settled"
       /\ sendOutcome'  = "cancelled"
     ELSE IF sendOpStatus = "dispatched" THEN
       /\ sendOpStatus' = "settled"
       /\ sendOutcome'  = "unknown"
     ELSE
       UNCHANGED <<sendOpStatus, sendOutcome>>
  /\ UNCHANGED <<clock, wtOpStatus, wtOutcome, wtOpDigest, wtOpExpiresAt,
                 wtOrigExp, wtPruned, gitState, allocOwner, localOptOut,
                 sendOpDigest, sendOpExpiresAt, sendOrigExp, sendOpGen,
                 sendPruned, checkVars>>

\* Config opt-out (asynchronous relative to queued rows; DaemonDispatchOnIdle fences queued work!).
LocalCloudControlOptOut ==
  /\ ~envStable /\ ~localOptOut /\ controllerGen < 3
  /\ localOptOut'     = TRUE
  /\ controllerOwner' = "none"
  /\ controllerGen'   = controllerGen + 1
  /\ workerAlive'     = FALSE
  /\ workerBounds'    = "none"
  /\ agentBusy'       = FALSE
  /\ IF sendOpStatus = "dispatched" THEN
       /\ sendOpStatus' = "settled"
       /\ sendOutcome'  = "unknown"
     ELSE
       UNCHANGED <<sendOpStatus, sendOutcome>>
  /\ UNCHANGED <<clock, wtOpStatus, wtOutcome, wtOpDigest, wtOpExpiresAt,
                 wtOrigExp, wtPruned, gitState, allocOwner, sessionDeleted,
                 sendOpDigest, sendOpExpiresAt, sendOrigExp, sendOpGen,
                 sendPruned, checkVars>>

NodePruneExpiredSendOp ==
  /\ EnablePrompt /\ ~envStable
  /\ sendOpStatus = "settled" /\ clock >= sendOpExpiresAt
  /\ sendOpStatus'    = "none"
  /\ sendOutcome'     = "none"
  /\ sendOpDigest'    = "none"
  /\ sendOpExpiresAt' = 0
  /\ sendOpGen'       = 0
  /\ sendPruned'      = TRUE
  /\ UNCHANGED <<clock, wtOpStatus, wtOutcome, wtOpDigest, wtOpExpiresAt,
                 wtOrigExp, wtPruned, gitState, allocOwner, controllerGen,
                 controllerOwner, localOptOut, sessionDeleted, workerAlive,
                 workerBounds, agentBusy, sendOrigExp, checkVars>>

-----------------------------------------------------------------------------
(* Clock & Stabilization *)

TickClock ==
  /\ clock < 1
  /\ clock' = clock + 1
  /\ UNCHANGED <<wtOpStatus, wtOutcome, wtOpDigest, wtOpExpiresAt, wtOrigExp,
                 wtPruned, gitState, allocOwner, controllerGen,
                 controllerOwner, localOptOut, sessionDeleted, workerAlive,
                 workerBounds, agentBusy, sendOpStatus, sendOutcome,
                 sendOpDigest, sendOpExpiresAt, sendOrigExp, sendOpGen,
                 sendPruned, checkVars>>

Stabilize ==
  /\ AllowStabilize /\ ~envStable
  /\ envStable' = TRUE
  /\ UNCHANGED <<clock, wtOpStatus, wtOutcome, wtOpDigest, wtOpExpiresAt,
                 wtOrigExp, wtPruned, gitState, allocOwner, controllerGen,
                 controllerOwner, localOptOut, sessionDeleted, workerAlive,
                 workerBounds, agentBusy, sendOpStatus, sendOutcome,
                 sendOpDigest, sendOpExpiresAt, sendOrigExp, sendOpGen,
                 sendPruned, wtExecCount, sendExecCount, staleExecViolation,
                 expiredExecViolation, hijackedHumanWorktree,
                 digestMismatchExec, unrestrictedExecViolation>>

-----------------------------------------------------------------------------
(* Next-State Relation, Invariants & Liveness *)

Next ==
  \/ \E d \in Digests : CloudWorktreeCreate(d, 1)
  \/ HumanCreateWorktree
  \/ NodeGitCreateWorktree(TRUE) \/ NodeGitCreateWorktree(FALSE)
  \/ NodeCommitWorktreeAlloc
  \/ NodePruneExpiredWtOp
  \/ BotStartPriorTurn
  \/ \E d \in Digests, g \in 1..3 : CloudSendPrompt(d, g, 1)
  \/ DaemonDispatchOnIdle
  \/ WorkerCompleteTurn
  \/ WorkerCrash
  \/ BotUrgentStop
  \/ HumanTakeoverDetach
  \/ HumanStartUnrestrictedWorker
  \/ HumanAssignToBot
  \/ HumanDeleteSession \/ LocalCloudControlOptOut
  \/ NodePruneExpiredSendOp
  \/ TickClock
  \/ Stabilize

Spec == Init /\ [][Next]_vars

\* --- Safety Invariants ---

TypeOK ==
  /\ clock \in 0..1
  /\ wtOpStatus \in {"none", "queued", "settled"}
  /\ wtOutcome \in {"none", "ok", "conflict", "fenced"}
  /\ gitState \in {"none", "human", "git_partial_no_marker", "git_with_marker"}
  /\ controllerGen \in 1..3
  /\ controllerOwner \in {"cloud", "human", "none"}
  /\ workerAlive \in BOOLEAN
  /\ workerBounds \in {"none", "bot_bounded", "unrestricted_human"}
  /\ agentBusy \in BOOLEAN
  /\ sendOpStatus \in {"none", "queued", "dispatched", "settled"}
  /\ sendOutcome \in {"none", "succeeded", "cancelled", "fenced", "unknown"}

NoStaleControllerExecution ==
  ~staleExecViolation

AtMostOneAcceptedOpAndNoHijack ==
  /\ wtExecCount <= 1
  /\ sendExecCount <= 1
  /\ ~expiredExecViolation
  /\ ~hijackedHumanWorktree
  /\ ~digestMismatchExec
  /\ (gitState \in {"human", "git_partial_no_marker"} => allocOwner /= "cloud_op")

NoBotExecOnUnrestrictedWorker ==
  ~unrestrictedExecViolation

\* --- Liveness (under fair worker completion, daemon dispatch, and worktree commit) ---

Fairness ==
  /\ WF_vars(TickClock)
  /\ WF_vars(NodeGitCreateWorktree(TRUE))
  /\ WF_vars(NodeCommitWorktreeAlloc)
  /\ WF_vars(WorkerCompleteTurn)
  /\ WF_vars(DaemonDispatchOnIdle)

LiveSpec == Spec /\ Fairness

AllSettled ==
  /\ wtOpStatus /= "queued"
  /\ sendOpStatus \notin {"queued", "dispatched"}
  /\ ~agentBusy

Liveness ==
  envStable ~> AllSettled

=============================================================================
