-------------------------- MODULE BotPauseFence -----------------------------
(***************************************************************************)
(* Model 4: Single-Writer Synced Bot Pause (minEpoch) Fence, Split Epoch-  *)
(* Fenced Cloud Abort/ACK to All Active Bot Conversations (incl. Idle with *)
(* Delayed Pre-Pause Admission), & Post-Resume Agent Epoch Advancement     *)
(* (RFC-015 + RFC-016, Round 9: Opus S1/M2/M3/R7-N1/R8-N3 + Astra R8-M1)   *)
(*                                                                         *)
(* Root simplifications & Round 9 fixes:                                   *)
(* - PikaDO is the single cloud control plane owning BOTH botEpoch AND     *)
(*   node reconnect welcome (single-DB atomic read).                       *)
(* - Single writers:                                                       *)
(*   * ONLY PikaDO increments botEpoch (1 -> 2 on Pause; Resume clears     *)
(*     paused while keeping botEpoch = 2 because nothing dispatches while  *)
(*     paused).                                                            *)
(*   * ONLY pika-node increments controllerGen (1 -> 2 on Human takeover). *)
(* - Pause sets paused = TRUE, increments botEpoch (1 -> 2), pushes        *)
(*   { botId, minEpoch = 2 } to connected nodes (and serves it in every    *)
(*   welcome), and sends epoch-stamped AbortMsg(abortEpoch = 2) to ALL     *)
(*   lifecycle_state = 'active' Bot Conversations — IRRESPECTIVE of        *)
(*   projected idle/turn/approval state (Astra R8 Major #1, Opus R8 #3)!   *)
(* - Durable Cloud cutoff ACK is required before reporting cascadeDrained  *)
(*   AND before PikaResume clears paused (strictly aligned with prose!).   *)
(* - Delayed pre-Pause admission (inFlightAdmit, e.g., persistent schedule *)
(*   claimed -> dispatched at epoch 1 to an idle active Conversation):     *)
(*   when it arrives after convMinEpoch advances to 2, ConversationDO      *)
(*   terminally discards any admission with admitEpoch < convMinEpoch      *)
(*   without firing a turn (NoStaleDelayedAdmitRuns).                      *)
(* - Epoch-fenced Cloud abort (Opus R7 Note 1): ConvHandleAbort(ep)        *)
(*   persists convMinEpoch := max(convMinEpoch, ep) and aborts ONLY a      *)
(*   Cloud turn with cloudTurnEpoch < ep, NEVER killing a post-Resume turn *)
(*   running at cloudTurnEpoch = 2 when a delayed duplicate abort arrives! *)
(* - Node persists nodeMinBotEpoch := max(nodeMinBotEpoch, minEpoch),      *)
(*   stops active Bot-controlled turns & drains queued commands with       *)
(*   epoch < nodeMinBotEpoch (leaving durable Bot sessions idle_cloud,     *)
(*   NEVER touching Human-controlled sessions!), and reports applied       *)
(*   nodeAckedEpoch back to PikaDO. Resume is NOT blocked forever by an    *)
(*   offline node (offline nodes sync minEpoch on reconnect welcome).      *)
(* - Post-Resume dispatch (M3): after Resume (botEpoch = 2), an accepted   *)
(*   agent.send(epoch = 2) with matching controller & gen atomically       *)
(*   advances sessionBotEpoch := 2 in node.sqlite so existing Bot Agents   *)
(*   resume cleanly while stale epoch-1 callbacks are still rejected!      *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  AllowStabilize,                        \* TRUE only in liveness configs
  \* --- Deliberate breaks (all FALSE in clean configs; each must fail TLC) ---
  BreakNoMinEpochOnReconnect,            \* Reconnect welcome skips syncing nodeMinBotEpoch
  BreakStopHumanSessionOnEpochSync,      \* Epoch sync stops Human-taken-over session too
  BreakAcceptStaleCallback,              \* Accept delayed epoch-1 callback after botEpoch = 2
  BreakDrainedWithoutCloudAbort,         \* Claim cascadeDrained while Cloud turn still active (M2)
  BreakAbortKillsNewEpochTurn,           \* Cloud abort skips cloudTurnEpoch < abortEpoch check (R7 Note 1)
  BreakOmitIdleConvCutoff                \* Pause skips cutoff when active Conv appears idle (Astra R8 M1)

Epochs == 1..2

\* --- System state ---
VARIABLES
  \* PikaDO single-DB Bot control plane + split Cloud abort/ACK + delayed admission
  botEpoch,               \* Monotone Bot epoch owned strictly by PikaDO: 1..2
  paused,                 \* TRUE while Bot is paused
  cloudTurnActive,        \* TRUE while a Cloud ConversationDO turn is running
  cloudTurnEpoch,         \* Issuing botEpoch of active Cloud turn (0 if inactive, else 1..2)
  convMinEpoch,           \* Persisted cutoff epoch on ConversationDO: 1..2
  inFlightAdmit,          \* Delayed pre-Pause admission to idle active Conv: 0 (none) | 1 (epoch 1)
  admitIssued,            \* TRUE once pre-Pause delayed admission has been dispatched
  cloudAbortPending,      \* Durable Cloud abort outbox flag in PikaDO (cleared on AbortAckMsg!)
  cloudDrained,           \* TRUE once PikaDO received AbortAckMsg(botEpoch) from ConversationDO
  nodeAckedEpoch,         \* Highest minEpoch reported back to PikaDO by node (1..2)
  cascadeDrained,         \* TRUE once Pause reports cascade_drained to UI
  acceptedCallbackEpochs, \* Subset of Epochs accepted by PikaReceiveCallback
  \* pika-node persisted state
  nodeMinBotEpoch,        \* Persisted node_bot_min_epoch[bot] in node.sqlite: 1..2
  connected,              \* TRUE when node WS is connected to PikaDO
  welcomeSynced,          \* TRUE once welcome synced nodeMinBotEpoch before control-ready
  sessionState,           \* "none" | "active_cloud" | "idle_cloud" | "active_human" | "stopped_human"
  controllerGen,          \* Monotone controllerGen owned strictly by pika-node: 1..2
  sessionBotEpoch,        \* Persisted agent_controllers.bot_epoch: 0..2
  queuedCmdEpoch,         \* Queued Bot command epoch awaiting execution: 0..2
  \* Wire channels (unordered)
  cloudAbortWire,         \* PikaDO -> ConversationDO AbortMsg(abortEpoch) (subset of Epochs)
  cloudAbortAckWire,      \* ConversationDO -> PikaDO AbortAckMsg(abortEpoch) (subset of Epochs)
  epochSyncWire,          \* PikaDO -> Node synced { botId, minEpoch } pushes (subset of Epochs)
  epochAckWire,           \* Node -> PikaDO applied minEpoch reports (subset of Epochs)
  spawnWire,              \* PikaDO -> Node spawn(botEpoch) (subset of Epochs)
  cmdWire,                \* PikaDO -> Node agent.send(ep, gen) (subset of [ep: Epochs, gen: {1}])
  callbackWire            \* Node -> PikaDO completion callbacks (subset of Epochs)

\* --- Check-only ghost variables (never guard system actions) ---
VARIABLES
  reconnectedAfterPause,   \* TRUE once node completed reconnect welcome with botEpoch >= 2
  postPauseExecViolation,  \* TRUE if epoch-1 command executed after nodeMinBotEpoch>=2 or reconnect
  stoppedHumanSession,     \* TRUE if epoch sync ever stopped an active_human session
  staleCallbackAccepted,   \* TRUE if callback with cbEpoch < botEpoch was accepted
  prematureDrainViolation, \* TRUE if cascadeDrained claimed while cloudTurnActive = TRUE
  abortedCurrentEpochTurn, \* TRUE if retried abort killed a turn with cloudTurnEpoch >= abortEpoch
  staleDelayedAdmitRan,    \* TRUE if delayed epoch-1 admit started turn after drain/Resume (Astra R8 M1)
  postResumeExecObserved,  \* Ghost witness: confirms post-Resume epoch-2 dispatch is reachable
  envStable                \* TRUE once environment faults cease (liveness configs only)

checkVars == <<reconnectedAfterPause, postPauseExecViolation,
               stoppedHumanSession, staleCallbackAccepted,
               prematureDrainViolation, abortedCurrentEpochTurn,
               staleDelayedAdmitRan, postResumeExecObserved, envStable>>

vars == <<botEpoch, paused, cloudTurnActive, cloudTurnEpoch, convMinEpoch,
          inFlightAdmit, admitIssued, cloudAbortPending, cloudDrained,
          nodeAckedEpoch, cascadeDrained, acceptedCallbackEpochs,
          nodeMinBotEpoch, connected, welcomeSynced, sessionState,
          controllerGen, sessionBotEpoch, queuedCmdEpoch, cloudAbortWire,
          cloudAbortAckWire, epochSyncWire, epochAckWire, spawnWire, cmdWire,
          callbackWire, reconnectedAfterPause, postPauseExecViolation,
          stoppedHumanSession, staleCallbackAccepted, prematureDrainViolation,
          abortedCurrentEpochTurn, staleDelayedAdmitRan,
          postResumeExecObserved, envStable>>

-----------------------------------------------------------------------------
(* Initial State *)

Init ==
  /\ botEpoch                = 1
  /\ paused                  = FALSE
  /\ cloudTurnActive         = FALSE
  /\ cloudTurnEpoch          = 0
  /\ convMinEpoch            = 1
  /\ inFlightAdmit           = 0
  /\ admitIssued             = FALSE
  /\ cloudAbortPending       = FALSE
  /\ cloudDrained            = TRUE
  /\ nodeAckedEpoch          = 1
  /\ cascadeDrained          = FALSE
  /\ acceptedCallbackEpochs  = {}
  /\ nodeMinBotEpoch         = 1
  /\ connected               = TRUE
  /\ welcomeSynced           = TRUE
  /\ sessionState            = "none"
  /\ controllerGen           = 1
  /\ sessionBotEpoch         = 0
  /\ queuedCmdEpoch          = 0
  /\ cloudAbortWire          = {}
  /\ cloudAbortAckWire       = {}
  /\ epochSyncWire           = {}
  /\ epochAckWire            = {}
  /\ spawnWire               = {}
  /\ cmdWire                 = {}
  /\ callbackWire            = {}
  /\ reconnectedAfterPause   = FALSE
  /\ postPauseExecViolation  = FALSE
  /\ stoppedHumanSession     = FALSE
  /\ staleCallbackAccepted   = FALSE
  /\ prematureDrainViolation = FALSE
  /\ abortedCurrentEpochTurn = FALSE
  /\ staleDelayedAdmitRan    = FALSE
  /\ postResumeExecObserved  = FALSE
  /\ envStable               = FALSE

-----------------------------------------------------------------------------
(* PikaDO Single-DB Control Plane Actions *)

PikaGrantSpawn ==
  /\ ~envStable /\ ~paused
  /\ sessionState = "none" /\ spawnWire = {}
  /\ spawnWire' = spawnWire \cup {botEpoch}
  /\ UNCHANGED <<botEpoch, paused, cloudTurnActive, cloudTurnEpoch,
                 convMinEpoch, inFlightAdmit, admitIssued, cloudAbortPending,
                 cloudDrained, nodeAckedEpoch, cascadeDrained,
                 acceptedCallbackEpochs, nodeMinBotEpoch, connected,
                 welcomeSynced, sessionState, controllerGen, sessionBotEpoch,
                 queuedCmdEpoch, cloudAbortWire, cloudAbortAckWire,
                 epochSyncWire, epochAckWire, cmdWire, callbackWire,
                 checkVars>>

PikaGrantCloudSend ==
  /\ ~envStable /\ ~paused
  /\ [ep |-> botEpoch, gen |-> 1] \notin cmdWire
  /\ cmdWire' = cmdWire \cup {[ep |-> botEpoch, gen |-> 1]}
  /\ UNCHANGED <<botEpoch, paused, cloudTurnActive, cloudTurnEpoch,
                 convMinEpoch, inFlightAdmit, admitIssued, cloudAbortPending,
                 cloudDrained, nodeAckedEpoch, cascadeDrained,
                 acceptedCallbackEpochs, nodeMinBotEpoch, connected,
                 welcomeSynced, sessionState, controllerGen, sessionBotEpoch,
                 queuedCmdEpoch, cloudAbortWire, cloudAbortAckWire,
                 epochSyncWire, epochAckWire, spawnWire, callbackWire,
                 checkVars>>

\* Start an active Cloud ConversationDO turn stamped with current botEpoch (epoch 1 OR post-Resume 2!).
PikaStartCloudTurn ==
  /\ ~envStable /\ ~paused /\ ~cloudTurnActive
  /\ cloudTurnActive' = TRUE
  /\ cloudTurnEpoch'  = botEpoch
  /\ UNCHANGED <<botEpoch, paused, convMinEpoch, inFlightAdmit, admitIssued,
                 cloudAbortPending, cloudDrained, nodeAckedEpoch,
                 cascadeDrained, acceptedCallbackEpochs, nodeMinBotEpoch,
                 connected, welcomeSynced, sessionState, controllerGen,
                 sessionBotEpoch, queuedCmdEpoch, cloudAbortWire,
                 cloudAbortAckWire, epochSyncWire, epochAckWire, spawnWire,
                 cmdWire, callbackWire, checkVars>>

\* Dispatch an internal admission (e.g., persistent schedule claimed -> dispatched at epoch 1)
\* to an idle lifecycle_state='active' Bot Conversation (delivery may be delayed across Pause+Resume!).
PikaDispatchDelayedAdmit ==
  /\ ~envStable /\ ~paused /\ botEpoch = 1
  /\ ~admitIssued /\ ~cloudTurnActive
  /\ inFlightAdmit' = 1
  /\ admitIssued'   = TRUE
  /\ UNCHANGED <<botEpoch, paused, cloudTurnActive, cloudTurnEpoch,
                 convMinEpoch, cloudAbortPending, cloudDrained, nodeAckedEpoch,
                 cascadeDrained, acceptedCallbackEpochs, nodeMinBotEpoch,
                 connected, welcomeSynced, sessionState, controllerGen,
                 sessionBotEpoch, queuedCmdEpoch, cloudAbortWire,
                 cloudAbortAckWire, epochSyncWire, epochAckWire, spawnWire,
                 cmdWire, callbackWire, checkVars>>

\* ConversationDO receives the delayed internal admission: rejects/discards if admitEpoch < convMinEpoch!
ConvReceiveDelayedAdmit ==
  /\ inFlightAdmit > 0
  /\ inFlightAdmit' = 0
  /\ IF inFlightAdmit < convMinEpoch THEN
       \* Terminally discarded without firing a turn!
       UNCHANGED <<cloudTurnActive, cloudTurnEpoch, staleDelayedAdmitRan>>
     ELSE
       \* Starts a turn at inFlightAdmit; violation if already past Pause drain or Resume!
       /\ cloudTurnActive'      = TRUE
       /\ cloudTurnEpoch'       = inFlightAdmit
       /\ staleDelayedAdmitRan' = (staleDelayedAdmitRan
                                   \/ (inFlightAdmit < convMinEpoch)
                                   \/ ((cloudDrained \/ ~paused) /\ botEpoch = 2 /\ inFlightAdmit < botEpoch))
  /\ UNCHANGED <<botEpoch, paused, convMinEpoch, admitIssued,
                 cloudAbortPending, cloudDrained, nodeAckedEpoch,
                 cascadeDrained, acceptedCallbackEpochs, nodeMinBotEpoch,
                 connected, welcomeSynced, sessionState, controllerGen,
                 sessionBotEpoch, queuedCmdEpoch, cloudAbortWire,
                 cloudAbortAckWire, epochSyncWire, epochAckWire, spawnWire,
                 cmdWire, callbackWire, reconnectedAfterPause,
                 postPauseExecViolation, stoppedHumanSession,
                 staleCallbackAccepted, prematureDrainViolation,
                 abortedCurrentEpochTurn, postResumeExecObserved, envStable>>

\* Pause in PikaDO (S1 + M2 + R7 Note 1 + Astra R8 Major #1):
\* Bumps botEpoch 1->2, pushes {botId, minEpoch=2} to connected nodes, AND enqueues
\* AbortMsg(2) to ALL lifecycle_state='active' Bot Conversations even when idle!
PikaPause ==
  /\ ~envStable /\ ~paused /\ botEpoch = 1
  /\ paused'         = TRUE
  /\ botEpoch'       = 2
  /\ cascadeDrained' = FALSE
  /\ epochSyncWire'  = IF connected THEN epochSyncWire \cup {2} ELSE epochSyncWire
  /\ IF BreakOmitIdleConvCutoff /\ ~cloudTurnActive THEN
       \* Deliberate break (Astra R8 Major #1): skips cutoff when active Conv appears idle!
       /\ cloudAbortPending' = FALSE
       /\ cloudDrained'      = TRUE
       /\ UNCHANGED cloudAbortWire
     ELSE
       /\ cloudAbortPending' = TRUE
       /\ cloudDrained'      = FALSE
       /\ cloudAbortWire'    = cloudAbortWire \cup {2}
  /\ UNCHANGED <<cloudTurnActive, cloudTurnEpoch, convMinEpoch, inFlightAdmit,
                 admitIssued, nodeAckedEpoch, acceptedCallbackEpochs,
                 nodeMinBotEpoch, connected, welcomeSynced, sessionState,
                 controllerGen, sessionBotEpoch, queuedCmdEpoch,
                 cloudAbortAckWire, epochAckWire, spawnWire, cmdWire,
                 callbackWire, checkVars>>

\* Durable retry of epoch-stamped Cloud abort while ACK is pending (may create delayed duplicate!).
PikaRetryCloudAbort ==
  /\ cloudAbortPending /\ botEpoch \notin cloudAbortWire
  /\ cloudAbortWire' = cloudAbortWire \cup {botEpoch}
  /\ UNCHANGED <<botEpoch, paused, cloudTurnActive, cloudTurnEpoch,
                 convMinEpoch, inFlightAdmit, admitIssued, cloudAbortPending,
                 cloudDrained, nodeAckedEpoch, cascadeDrained,
                 acceptedCallbackEpochs, nodeMinBotEpoch, connected,
                 welcomeSynced, sessionState, controllerGen, sessionBotEpoch,
                 queuedCmdEpoch, cloudAbortAckWire, epochSyncWire,
                 epochAckWire, spawnWire, cmdWire, callbackWire, checkVars>>

\* ConversationDO handles AbortMsg(ep): advances convMinEpoch, aborts ONLY turns with
\* cloudTurnEpoch < ep (NEVER killing a post-Resume turn at cloudTurnEpoch = 2!),
\* and emits separate AbortAckMsg(ep) back to PikaDO!
ConvHandleAbort(ep) ==
  /\ ep \in cloudAbortWire
  /\ cloudAbortWire'    = cloudAbortWire \ {ep}
  /\ convMinEpoch'      = IF ep > convMinEpoch THEN ep ELSE convMinEpoch
  /\ cloudAbortAckWire' = cloudAbortAckWire \cup {ep}
  /\ IF cloudTurnActive /\ cloudTurnEpoch < ep THEN
       /\ cloudTurnActive' = FALSE
       /\ cloudTurnEpoch'  = 0
       /\ UNCHANGED abortedCurrentEpochTurn
     ELSE IF BreakAbortKillsNewEpochTurn /\ cloudTurnActive /\ cloudTurnEpoch >= ep THEN
       /\ cloudTurnActive'         = FALSE
       /\ cloudTurnEpoch'          = 0
       /\ abortedCurrentEpochTurn' = TRUE
     ELSE
       UNCHANGED <<cloudTurnActive, cloudTurnEpoch, abortedCurrentEpochTurn>>
  /\ UNCHANGED <<botEpoch, paused, inFlightAdmit, admitIssued,
                 cloudAbortPending, cloudDrained, nodeAckedEpoch,
                 cascadeDrained, acceptedCallbackEpochs, nodeMinBotEpoch,
                 connected, welcomeSynced, sessionState, controllerGen,
                 sessionBotEpoch, queuedCmdEpoch, epochSyncWire, epochAckWire,
                 spawnWire, cmdWire, callbackWire, reconnectedAfterPause,
                 postPauseExecViolation, stoppedHumanSession,
                 staleCallbackAccepted, prematureDrainViolation,
                 staleDelayedAdmitRan, postResumeExecObserved, envStable>>

PikaReceiveCloudAbortAck(ep) ==
  /\ ep \in cloudAbortAckWire
  /\ cloudAbortAckWire' = cloudAbortAckWire \ {ep}
  /\ IF ep >= botEpoch THEN
       /\ cloudAbortPending' = FALSE
       /\ cloudDrained'      = TRUE
     ELSE
       UNCHANGED <<cloudAbortPending, cloudDrained>>
  /\ UNCHANGED <<botEpoch, paused, cloudTurnActive, cloudTurnEpoch,
                 convMinEpoch, inFlightAdmit, admitIssued, nodeAckedEpoch,
                 cascadeDrained, acceptedCallbackEpochs, nodeMinBotEpoch,
                 connected, welcomeSynced, sessionState, controllerGen,
                 sessionBotEpoch, queuedCmdEpoch, cloudAbortWire,
                 epochSyncWire, epochAckWire, spawnWire, cmdWire,
                 callbackWire, checkVars>>

PikaRetryEpochSync ==
  /\ connected /\ welcomeSynced
  /\ nodeAckedEpoch < botEpoch
  /\ epochSyncWire' = epochSyncWire \cup {botEpoch}
  /\ UNCHANGED <<botEpoch, paused, cloudTurnActive, cloudTurnEpoch,
                 convMinEpoch, inFlightAdmit, admitIssued, cloudAbortPending,
                 cloudDrained, nodeAckedEpoch, cascadeDrained,
                 acceptedCallbackEpochs, nodeMinBotEpoch, connected,
                 welcomeSynced, sessionState, controllerGen, sessionBotEpoch,
                 queuedCmdEpoch, cloudAbortWire, cloudAbortAckWire,
                 epochAckWire, spawnWire, cmdWire, callbackWire, checkVars>>

PikaReceiveEpochAck(ep) ==
  /\ ep \in epochAckWire
  /\ epochAckWire'   = epochAckWire \ {ep}
  /\ nodeAckedEpoch' = IF ep > nodeAckedEpoch THEN ep ELSE nodeAckedEpoch
  /\ UNCHANGED <<botEpoch, paused, cloudTurnActive, cloudTurnEpoch,
                 convMinEpoch, inFlightAdmit, admitIssued, cloudAbortPending,
                 cloudDrained, cascadeDrained, acceptedCallbackEpochs,
                 nodeMinBotEpoch, connected, welcomeSynced, sessionState,
                 controllerGen, sessionBotEpoch, queuedCmdEpoch,
                 cloudAbortWire, cloudAbortAckWire, epochSyncWire, spawnWire,
                 cmdWire, callbackWire, checkVars>>

PikaDeclareCascadeDrained ==
  /\ paused /\ ~cascadeDrained
  /\ (connected => nodeAckedEpoch >= botEpoch)
  /\ IF BreakDrainedWithoutCloudAbort THEN
       /\ cascadeDrained'          = TRUE
       /\ prematureDrainViolation' = (prematureDrainViolation \/ cloudTurnActive \/ ~cloudDrained)
     ELSE
       /\ cloudDrained /\ ~cloudAbortPending
       /\ cascadeDrained'          = TRUE
       /\ UNCHANGED prematureDrainViolation
  /\ UNCHANGED <<botEpoch, paused, cloudTurnActive, cloudTurnEpoch,
                 convMinEpoch, inFlightAdmit, admitIssued, cloudAbortPending,
                 cloudDrained, nodeAckedEpoch, acceptedCallbackEpochs,
                 nodeMinBotEpoch, connected, welcomeSynced, sessionState,
                 controllerGen, sessionBotEpoch, queuedCmdEpoch,
                 cloudAbortWire, cloudAbortAckWire, epochSyncWire,
                 epochAckWire, spawnWire, cmdWire, callbackWire,
                 reconnectedAfterPause, postPauseExecViolation,
                 stoppedHumanSession, staleCallbackAccepted,
                 abortedCurrentEpochTurn, staleDelayedAdmitRan,
                 postResumeExecObserved, envStable>>

\* Resume in PikaDO (aligned strictly with prose + Astra R8 Major #1):
\* Requires durable Cloud cutoff ACK (cloudDrained /\ ~cloudAbortPending) BEFORE
\* clearing paused, while NOT blocked forever by an offline node!
PikaResume ==
  /\ ~envStable /\ paused /\ botEpoch = 2
  /\ cloudDrained /\ ~cloudAbortPending
  /\ paused'         = FALSE
  /\ cascadeDrained' = FALSE
  /\ UNCHANGED <<botEpoch, cloudTurnActive, cloudTurnEpoch, convMinEpoch,
                 inFlightAdmit, admitIssued, cloudAbortPending, cloudDrained,
                 nodeAckedEpoch, acceptedCallbackEpochs, nodeMinBotEpoch,
                 connected, welcomeSynced, sessionState, controllerGen,
                 sessionBotEpoch, queuedCmdEpoch, cloudAbortWire,
                 cloudAbortAckWire, epochSyncWire, epochAckWire, spawnWire,
                 cmdWire, callbackWire, checkVars>>

PikaReceiveCallback(cbEpoch) ==
  /\ cbEpoch \in callbackWire
  /\ callbackWire' = callbackWire \ {cbEpoch}
  /\ IF cbEpoch >= botEpoch THEN
       /\ acceptedCallbackEpochs' = acceptedCallbackEpochs \cup {cbEpoch}
       /\ UNCHANGED staleCallbackAccepted
     ELSE IF BreakAcceptStaleCallback THEN
       /\ acceptedCallbackEpochs' = acceptedCallbackEpochs \cup {cbEpoch}
       /\ staleCallbackAccepted'  = TRUE
     ELSE
       UNCHANGED <<acceptedCallbackEpochs, staleCallbackAccepted>>
  /\ UNCHANGED <<botEpoch, paused, cloudTurnActive, cloudTurnEpoch,
                 convMinEpoch, inFlightAdmit, admitIssued, cloudAbortPending,
                 cloudDrained, nodeAckedEpoch, cascadeDrained, nodeMinBotEpoch,
                 connected, welcomeSynced, sessionState, controllerGen,
                 sessionBotEpoch, queuedCmdEpoch, cloudAbortWire,
                 cloudAbortAckWire, epochSyncWire, epochAckWire, spawnWire,
                 cmdWire, reconnectedAfterPause, postPauseExecViolation,
                 stoppedHumanSession, prematureDrainViolation,
                 abortedCurrentEpochTurn, staleDelayedAdmitRan,
                 postResumeExecObserved, envStable>>

-----------------------------------------------------------------------------
(* pika-node Actions — Single-Writer controllerGen & Synced minEpoch *)

NodeHandleEpochSync(ep) ==
  /\ ep \in epochSyncWire
  /\ connected /\ welcomeSynced
  /\ epochSyncWire' = epochSyncWire \ {ep}
  /\ LET newMin == IF ep > nodeMinBotEpoch THEN ep ELSE nodeMinBotEpoch IN
     /\ nodeMinBotEpoch' = newMin
     /\ epochAckWire'    = epochAckWire \cup {newMin}
     /\ IF BreakStopHumanSessionOnEpochSync /\ sessionState = "active_human" THEN
          /\ sessionState'        = "stopped_human"
          /\ stoppedHumanSession' = TRUE
          /\ UNCHANGED queuedCmdEpoch
        ELSE IF sessionState = "active_cloud" /\ sessionBotEpoch < newMin THEN
          /\ sessionState'   = "idle_cloud"
          /\ queuedCmdEpoch' = 0
          /\ UNCHANGED stoppedHumanSession
        ELSE IF queuedCmdEpoch > 0 /\ queuedCmdEpoch < newMin THEN
          /\ queuedCmdEpoch' = 0
          /\ UNCHANGED <<sessionState, stoppedHumanSession>>
        ELSE
          UNCHANGED <<sessionState, queuedCmdEpoch, stoppedHumanSession>>
  /\ UNCHANGED <<botEpoch, paused, cloudTurnActive, cloudTurnEpoch,
                 convMinEpoch, inFlightAdmit, admitIssued, cloudAbortPending,
                 cloudDrained, nodeAckedEpoch, cascadeDrained,
                 acceptedCallbackEpochs, connected, welcomeSynced,
                 controllerGen, sessionBotEpoch, cloudAbortWire,
                 cloudAbortAckWire, spawnWire, cmdWire, callbackWire,
                 reconnectedAfterPause, postPauseExecViolation,
                 staleCallbackAccepted, prematureDrainViolation,
                 abortedCurrentEpochTurn, staleDelayedAdmitRan,
                 postResumeExecObserved, envStable>>

NodeHandleSpawn(ep) ==
  /\ ep \in spawnWire
  /\ spawnWire' = spawnWire \ {ep}
  /\ IF sessionState = "none" /\ ep >= nodeMinBotEpoch THEN
       /\ sessionState'    = "active_cloud"
       /\ sessionBotEpoch' = ep
       /\ queuedCmdEpoch'  = ep
     ELSE
       UNCHANGED <<sessionState, sessionBotEpoch, queuedCmdEpoch>>
  /\ UNCHANGED <<botEpoch, paused, cloudTurnActive, cloudTurnEpoch,
                 convMinEpoch, inFlightAdmit, admitIssued, cloudAbortPending,
                 cloudDrained, nodeAckedEpoch, cascadeDrained,
                 acceptedCallbackEpochs, nodeMinBotEpoch, connected,
                 welcomeSynced, controllerGen, cloudAbortWire,
                 cloudAbortAckWire, epochSyncWire, epochAckWire, cmdWire,
                 callbackWire, checkVars>>

NodeAcceptSendAndAdvanceSessionEpoch(m) ==
  /\ m \in cmdWire
  /\ cmdWire' = cmdWire \ {m}
  /\ IF sessionState \in {"active_cloud", "idle_cloud"}
        /\ controllerGen = m.gen
        /\ m.ep >= nodeMinBotEpoch
        /\ m.ep >= sessionBotEpoch
        /\ queuedCmdEpoch = 0 THEN
       /\ sessionState'    = "active_cloud"
       /\ sessionBotEpoch' = m.ep
       /\ queuedCmdEpoch'  = m.ep
     ELSE
       UNCHANGED <<sessionState, sessionBotEpoch, queuedCmdEpoch>>
  /\ UNCHANGED <<botEpoch, paused, cloudTurnActive, cloudTurnEpoch,
                 convMinEpoch, inFlightAdmit, admitIssued, cloudAbortPending,
                 cloudDrained, nodeAckedEpoch, cascadeDrained,
                 acceptedCallbackEpochs, nodeMinBotEpoch, connected,
                 welcomeSynced, controllerGen, cloudAbortWire,
                 cloudAbortAckWire, epochSyncWire, epochAckWire, spawnWire,
                 callbackWire, checkVars>>

NodeExecuteQueuedCmd ==
  /\ queuedCmdEpoch > 0 /\ sessionState = "active_cloud"
  /\ IF queuedCmdEpoch < nodeMinBotEpoch THEN
       /\ queuedCmdEpoch' = 0
       /\ sessionState'   = "idle_cloud"
       /\ UNCHANGED <<callbackWire, postPauseExecViolation, postResumeExecObserved>>
     ELSE
       /\ queuedCmdEpoch'         = 0
       /\ sessionState'           = "idle_cloud"
       /\ callbackWire'           = callbackWire \cup {queuedCmdEpoch}
       /\ postPauseExecViolation' =
            (postPauseExecViolation
             \/ (queuedCmdEpoch < nodeMinBotEpoch)
             \/ (reconnectedAfterPause /\ welcomeSynced /\ queuedCmdEpoch < botEpoch))
       /\ postResumeExecObserved' = (postResumeExecObserved \/ queuedCmdEpoch = 2)
  /\ UNCHANGED <<botEpoch, paused, cloudTurnActive, cloudTurnEpoch,
                 convMinEpoch, inFlightAdmit, admitIssued, cloudAbortPending,
                 cloudDrained, nodeAckedEpoch, cascadeDrained,
                 acceptedCallbackEpochs, nodeMinBotEpoch, connected,
                 welcomeSynced, controllerGen, sessionBotEpoch,
                 cloudAbortWire, cloudAbortAckWire, epochSyncWire,
                 epochAckWire, spawnWire, cmdWire, reconnectedAfterPause,
                 stoppedHumanSession, staleCallbackAccepted,
                 prematureDrainViolation, abortedCurrentEpochTurn,
                 staleDelayedAdmitRan, envStable>>

HumanTakeover ==
  /\ ~envStable
  /\ sessionState \in {"active_cloud", "idle_cloud"} /\ controllerGen = 1
  /\ sessionState'   = "active_human"
  /\ controllerGen'  = 2
  /\ queuedCmdEpoch' = 0
  /\ UNCHANGED <<botEpoch, paused, cloudTurnActive, cloudTurnEpoch,
                 convMinEpoch, inFlightAdmit, admitIssued, cloudAbortPending,
                 cloudDrained, nodeAckedEpoch, cascadeDrained,
                 acceptedCallbackEpochs, nodeMinBotEpoch, connected,
                 welcomeSynced, sessionBotEpoch, cloudAbortWire,
                 cloudAbortAckWire, epochSyncWire, epochAckWire, spawnWire,
                 cmdWire, callbackWire, checkVars>>

NodeDisconnect ==
  /\ ~envStable /\ connected
  /\ connected'     = FALSE
  /\ welcomeSynced' = FALSE
  /\ UNCHANGED <<botEpoch, paused, cloudTurnActive, cloudTurnEpoch,
                 convMinEpoch, inFlightAdmit, admitIssued, cloudAbortPending,
                 cloudDrained, nodeAckedEpoch, cascadeDrained,
                 acceptedCallbackEpochs, nodeMinBotEpoch, sessionState,
                 controllerGen, sessionBotEpoch, queuedCmdEpoch,
                 cloudAbortWire, cloudAbortAckWire, epochSyncWire,
                 epochAckWire, spawnWire, cmdWire, callbackWire, checkVars>>

NodeReconnectWelcome ==
  /\ ~connected
  /\ connected'             = TRUE
  /\ welcomeSynced'         = TRUE
  /\ reconnectedAfterPause' = (reconnectedAfterPause \/ botEpoch >= 2)
  /\ IF BreakNoMinEpochOnReconnect THEN
       UNCHANGED <<nodeMinBotEpoch, sessionState, queuedCmdEpoch, epochAckWire>>
     ELSE
       LET newMin == IF botEpoch > nodeMinBotEpoch THEN botEpoch ELSE nodeMinBotEpoch IN
       /\ nodeMinBotEpoch' = newMin
       /\ epochAckWire'    = epochAckWire \cup {newMin}
       /\ IF sessionState = "active_cloud" /\ sessionBotEpoch < newMin THEN
            /\ sessionState'   = "idle_cloud"
            /\ queuedCmdEpoch' = 0
          ELSE IF queuedCmdEpoch > 0 /\ queuedCmdEpoch < newMin THEN
            /\ queuedCmdEpoch' = 0
            /\ UNCHANGED sessionState
          ELSE
            UNCHANGED <<sessionState, queuedCmdEpoch>>
  /\ UNCHANGED <<botEpoch, paused, cloudTurnActive, cloudTurnEpoch,
                 convMinEpoch, inFlightAdmit, admitIssued, cloudAbortPending,
                 cloudDrained, nodeAckedEpoch, cascadeDrained,
                 acceptedCallbackEpochs, controllerGen, sessionBotEpoch,
                 cloudAbortWire, cloudAbortAckWire, epochSyncWire, spawnWire,
                 cmdWire, callbackWire, postPauseExecViolation,
                 stoppedHumanSession, staleCallbackAccepted,
                 prematureDrainViolation, abortedCurrentEpochTurn,
                 staleDelayedAdmitRan, postResumeExecObserved, envStable>>

DropCloudAbort(ep) ==
  /\ ~envStable /\ ep \in cloudAbortWire
  /\ cloudAbortWire' = cloudAbortWire \ {ep}
  /\ UNCHANGED <<botEpoch, paused, cloudTurnActive, cloudTurnEpoch,
                 convMinEpoch, inFlightAdmit, admitIssued, cloudAbortPending,
                 cloudDrained, nodeAckedEpoch, cascadeDrained,
                 acceptedCallbackEpochs, nodeMinBotEpoch, connected,
                 welcomeSynced, sessionState, controllerGen, sessionBotEpoch,
                 queuedCmdEpoch, cloudAbortAckWire, epochSyncWire,
                 epochAckWire, spawnWire, cmdWire, callbackWire, checkVars>>

DropCloudAbortAck(ep) ==
  /\ ~envStable /\ ep \in cloudAbortAckWire
  /\ cloudAbortAckWire' = cloudAbortAckWire \ {ep}
  /\ UNCHANGED <<botEpoch, paused, cloudTurnActive, cloudTurnEpoch,
                 convMinEpoch, inFlightAdmit, admitIssued, cloudAbortPending,
                 cloudDrained, nodeAckedEpoch, cascadeDrained,
                 acceptedCallbackEpochs, nodeMinBotEpoch, connected,
                 welcomeSynced, sessionState, controllerGen, sessionBotEpoch,
                 queuedCmdEpoch, cloudAbortWire, epochSyncWire, epochAckWire,
                 spawnWire, cmdWire, callbackWire, checkVars>>

DropEpochSync(ep) ==
  /\ ~envStable /\ ep \in epochSyncWire
  /\ epochSyncWire' = epochSyncWire \ {ep}
  /\ UNCHANGED <<botEpoch, paused, cloudTurnActive, cloudTurnEpoch,
                 convMinEpoch, inFlightAdmit, admitIssued, cloudAbortPending,
                 cloudDrained, nodeAckedEpoch, cascadeDrained,
                 acceptedCallbackEpochs, nodeMinBotEpoch, connected,
                 welcomeSynced, sessionState, controllerGen, sessionBotEpoch,
                 queuedCmdEpoch, cloudAbortWire, cloudAbortAckWire,
                 epochAckWire, spawnWire, cmdWire, callbackWire, checkVars>>

DropEpochAck(ep) ==
  /\ ~envStable /\ ep \in epochAckWire
  /\ epochAckWire' = epochAckWire \ {ep}
  /\ UNCHANGED <<botEpoch, paused, cloudTurnActive, cloudTurnEpoch,
                 convMinEpoch, inFlightAdmit, admitIssued, cloudAbortPending,
                 cloudDrained, nodeAckedEpoch, cascadeDrained,
                 acceptedCallbackEpochs, nodeMinBotEpoch, connected,
                 welcomeSynced, sessionState, controllerGen, sessionBotEpoch,
                 queuedCmdEpoch, cloudAbortWire, cloudAbortAckWire,
                 epochSyncWire, spawnWire, cmdWire, callbackWire, checkVars>>

Stabilize ==
  /\ AllowStabilize /\ ~envStable
  /\ envStable' = TRUE
  /\ UNCHANGED <<botEpoch, paused, cloudTurnActive, cloudTurnEpoch,
                 convMinEpoch, inFlightAdmit, admitIssued, cloudAbortPending,
                 cloudDrained, nodeAckedEpoch, cascadeDrained,
                 acceptedCallbackEpochs, nodeMinBotEpoch, connected,
                 welcomeSynced, sessionState, controllerGen, sessionBotEpoch,
                 queuedCmdEpoch, cloudAbortWire, cloudAbortAckWire,
                 epochSyncWire, epochAckWire, spawnWire, cmdWire, callbackWire,
                 reconnectedAfterPause, postPauseExecViolation,
                 stoppedHumanSession, staleCallbackAccepted,
                 prematureDrainViolation, abortedCurrentEpochTurn,
                 staleDelayedAdmitRan, postResumeExecObserved>>

-----------------------------------------------------------------------------
(* Next-State Relation, Invariants & Liveness *)

Next ==
  \/ PikaGrantSpawn \/ PikaGrantCloudSend \/ PikaStartCloudTurn
  \/ PikaDispatchDelayedAdmit \/ ConvReceiveDelayedAdmit
  \/ PikaPause \/ PikaRetryCloudAbort \/ PikaRetryEpochSync
  \/ PikaDeclareCascadeDrained \/ PikaResume
  \/ \E ep \in cloudAbortWire    : ConvHandleAbort(ep) \/ DropCloudAbort(ep)
  \/ \E ep \in cloudAbortAckWire : PikaReceiveCloudAbortAck(ep) \/ DropCloudAbortAck(ep)
  \/ \E ep \in epochSyncWire     : NodeHandleEpochSync(ep) \/ DropEpochSync(ep)
  \/ \E ep \in epochAckWire      : PikaReceiveEpochAck(ep) \/ DropEpochAck(ep)
  \/ \E ep \in spawnWire         : NodeHandleSpawn(ep)
  \/ \E m  \in cmdWire           : NodeAcceptSendAndAdvanceSessionEpoch(m)
  \/ \E ep \in callbackWire      : PikaReceiveCallback(ep)
  \/ NodeExecuteQueuedCmd
  \/ HumanTakeover
  \/ NodeDisconnect \/ NodeReconnectWelcome
  \/ Stabilize

Spec == Init /\ [][Next]_vars

\* --- Safety Invariants ---

TypeOK ==
  /\ botEpoch \in Epochs
  /\ paused \in BOOLEAN
  /\ cloudTurnActive \in BOOLEAN
  /\ cloudTurnEpoch \in 0..2
  /\ convMinEpoch \in Epochs
  /\ inFlightAdmit \in 0..1
  /\ admitIssued \in BOOLEAN
  /\ cloudAbortPending \in BOOLEAN
  /\ cloudDrained \in BOOLEAN
  /\ nodeAckedEpoch \in Epochs
  /\ cascadeDrained \in BOOLEAN
  /\ acceptedCallbackEpochs \subseteq Epochs
  /\ nodeMinBotEpoch \in Epochs
  /\ connected \in BOOLEAN
  /\ welcomeSynced \in BOOLEAN
  /\ sessionState \in {"none", "active_cloud", "idle_cloud", "active_human", "stopped_human"}
  /\ controllerGen \in 1..2
  /\ sessionBotEpoch \in 0..2
  /\ queuedCmdEpoch \in 0..2

NoPostPauseExecutionAfterFence ==
  ~postPauseExecViolation

NoStopHumanSession ==
  ~stoppedHumanSession

SingleWriterOwnership ==
  /\ (controllerGen = 2 => (sessionState = "active_human" \/ stoppedHumanSession))
  /\ (nodeMinBotEpoch <= botEpoch)
  /\ (nodeAckedEpoch <= nodeMinBotEpoch)
  /\ (convMinEpoch <= botEpoch)

NoStaleEpochCallback ==
  ~staleCallbackAccepted

NoDrainedWhileCloudTurnActive ==
  /\ ~prematureDrainViolation
  /\ (cascadeDrained => (cloudDrained /\ ~cloudTurnActive))

\* Opus R7 Note 1: Retried epoch-stamped abort NEVER kills a current-epoch post-Resume turn!
NoAbortKillsCurrentEpochTurn ==
  ~abortedCurrentEpochTurn

\* Astra R8 Major #1: Delayed pre-Pause admission to an idle active Conversation NEVER
\* starts a turn after Pause drain or Resume!
NoStaleDelayedAdmitRuns ==
  ~staleDelayedAdmitRan

\* --- Liveness (under fair reconnect, epoch sync, split Cloud abort/ACK, and delivery) ---

Fairness ==
  /\ WF_vars(NodeReconnectWelcome)
  /\ WF_vars(PikaRetryCloudAbort)
  /\ WF_vars(PikaRetryEpochSync)
  /\ WF_vars(PikaDeclareCascadeDrained)
  /\ WF_vars(NodeExecuteQueuedCmd)
  /\ WF_vars(ConvReceiveDelayedAdmit)
  /\ WF_vars(\E ep \in cloudAbortWire    : ConvHandleAbort(ep))
  /\ WF_vars(\E ep \in cloudAbortAckWire : PikaReceiveCloudAbortAck(ep))
  /\ WF_vars(\E ep \in epochSyncWire     : NodeHandleEpochSync(ep))
  /\ WF_vars(\E ep \in epochAckWire      : PikaReceiveEpochAck(ep))
  /\ WF_vars(\E ep \in spawnWire         : NodeHandleSpawn(ep))
  /\ WF_vars(\E m  \in cmdWire           : NodeAcceptSendAndAdvanceSessionEpoch(m))
  /\ WF_vars(\E ep \in callbackWire      : PikaReceiveCallback(ep))

LiveSpec == Spec /\ Fairness

PauseDrainedOrFenced ==
  /\ connected /\ welcomeSynced
  /\ nodeMinBotEpoch = botEpoch
  /\ nodeAckedEpoch = botEpoch
  /\ convMinEpoch = botEpoch
  /\ inFlightAdmit = 0
  /\ ~cloudAbortPending
  /\ spawnWire = {} /\ cmdWire = {} /\ callbackWire = {}
  /\ queuedCmdEpoch = 0
  /\ (paused =>
        /\ cloudDrained
        /\ cascadeDrained
        /\ ~cloudTurnActive
        /\ sessionState /= "active_cloud")

Liveness ==
  envStable ~> PauseDrainedOrFenced

=============================================================================
