# Bots & Cloud-to-Node `0.11.0` TLA+ Models

Formal verification of Pika `0.11.0`'s five core distributed state machines (`RFC-014`, `RFC-015`, `RFC-016`), split into small, focused models: [`ApprovalToolPark.tla`](./ApprovalToolPark.tla), [`NodeControlTakeover.tla`](./NodeControlTakeover.tla), [`InternalAdmissionInbox.tla`](./InternalAdmissionInbox.tla), [`BotPauseFence.tla`](./BotPauseFence.tla), and [`WaitLifecycle.tla`](./WaitLifecycle.tla).

> **Manual verification only (not in CI).** These models are run manually with TLC whenever the approval, node-control, pause-fence, wait, or internal-admission state machines change. Exhaustive safety and liveness checking takes seconds to ~3 minutes per configuration and is intentionally excluded from automated CI.

## Architectural Scope (Round 9 Locked Simplifications & Fidelity Polish)

These models verify the simplified `0.11.0` architecture:

1. **Collapsed single cloud control plane (`PikaDO` ↔ `ConversationDO`):** All Bot control-plane state (`bots`, `bot_epoch`, fixed-table policy presets, `waits`, `schedules`, `webhooks`, append-only budget ledger) lives directly inside `PikaDO` SQLite alongside `Nodes` (`welcome`), `Rooms`, `Projects`, `memory_notes`, `cloud_conversations`, and `AttentionItems`.
2. **Single-owner non-parked `ConversationDO` approval with two-await snapshot, cutoff ACK barrier, & post-expiry recovery guard (`ApprovalToolPark.tla`, `S2` + `M1` + `F2` + `R8-N3/N8`):** `ConversationDO` is the sole authority for each single-shot (`approve_once` / `deny`) approval — storing the frozen call + issuing `botEpoch` + expiry, returning `"waiting_for_owner"`, and ending the turn. `EdgeFetchStatusSnapshot` is explicitly split from `ConvReceiveApproveCommand`; Pause pushes `convMinEpoch = 2` to active and idle `ConversationDO`s and holds cutoff ACK until any already-`executing` approval settles (`NoCutoffAckWhileExecuting`); post-eviction `replay: "safe"` recovery without a receipt settles strictly to `"unknown"` after `ClockExpire` or during Pause (never re-executing!).
3. **Synced `{ botId, minEpoch }` Bot Pause to ALL `lifecycle_state = 'active'` Bot Conversations (`BotPauseFence.tla`, `S1` + `M2` + `M3` + `R7-N1` + `Astra R8-M1`):** Pause bumps `botEpoch` (`1 -> 2`) in `PikaDO`, pushes `{ botId, minEpoch }` to connected nodes and in every reconnect `welcome`, and sends epoch-stamped `AbortMsg(2)` to **all `lifecycle_state = 'active'` Bot Conversations** — irrespective of projected idle/turn/approval state — requiring durable Cloud cutoff ACK before reporting `cascadeDrained` **and** before `PikaResume` clears `paused`. Any delayed pre-Pause internal admission (`inFlightAdmit`, e.g., persistent schedule `claimed -> dispatched` at epoch 1) arriving after `convMinEpoch` advances is terminally discarded without firing a turn (`NoStaleDelayedAdmitRuns`). `ConvHandleAbort` aborts **only** turns with `cloudTurnEpoch < abortEpoch` (never killing a post-Resume epoch-2 turn on delayed duplicate abort!). Resume keeps `botEpoch = 2` and is not blocked forever by offline nodes; post-Resume `agent.send` advances `sessionBotEpoch := 2` on existing Bot Agents.
4. **Daemon-owned follow-up queue & arrival-only expiry (`NodeControlTakeover.tla`, `S4` + `B4` + `M1` + `M3` + `F9`):** Daemon (`pika-node`) is the sole writer of `node.sqlite` (`agent_controllers`, 3-state `cloud_agent_ops`: `queued | dispatched | settled`, and `node_allocations`). Expiry is checked **only on arrival** for both `worktree.create` (`F9`, zero post-Git expiry drop) and `agent.send` (`M1`); `worktree.create` commits allocation + op in one transaction; `BotUrgentStop` preserves `controllerOwner = "cloud"`, whereas `HumanTakeoverDetach` immediately cancels queued follow-ups inside the detach transaction (`RFC-015 §6.1`); and owner-only "Assign to Bot" stops any live unrestricted Human worker before spawning a fresh `"bot_bounded"` worker (`B4`).
5. **Unified Internal Admission & 3-sink `cloud_agent_inbox` (`InternalAdmissionInbox.tla`):** Durable receipt-before-seal admission independent of the rotating public FIFO, bounded 2-slot transport window with 3 mandatory outcomes across 2 sessions sharing `(1, 1)`, 3 independent retryable `PikaDO` sinks (`catalog`, single-track `wake`, append-only `usage`), and atomic `watchOnline` aligned with deadline wakes.
6. **Minimal single-TX `PikaDO.waits` (`WaitLifecycle.tla`, `S5` + `M4`):** Strictly `kind \in {"timer", "node_online"}` with producer `"pika_control"`, synchronous `already_online` fast path, strict deadline priority over late `node_online`, cancel/pause coverage across both `active` and unsent `waking_*`, atomic `PikaBeginSeal` guard, and exactly-once tenant quota conservation.

## What the Models Check

### 1. [`ApprovalToolPark.tla`](./ApprovalToolPark.tla) (`RFC-014` + `RFC-016`, `S2` + `M1` + `F2` + `R8-N3/N8`)

Verifies the single-owner non-parked `ConversationDO` approval protocol across the two-await Edge snapshot boundary:

- **Abstraction & honesty bounds:** `RFC-014`'s canonical 8-field `intentKey` tuple is modeled as a single frozen approval slot on `ConversationDO`. External execution and durable receipt creation are combined in `ConvExecuteFrozenCall` / safe recovery. Snapshot policy is **authorization at fetch time** (`EdgeFetchStatusSnapshot`): because `PikaPolicyFlip` can occur between snapshot fetch and `ConvReceiveApproveCommand`, no live-policy-at-delivery guarantee follows from this model. Tuple encoding, ordinary `"allow"` execution, crash between external call and local receipt persistence, and runtime SDK internals require dedicated unit and Harness implementation tests.
- **Two-await snapshot split, executing cutoff barrier, & post-expiry safe recovery (`F2` + `M1` + `R8-N3/N8`):** `EdgeFetchStatusSnapshot` captures `(snapEpoch, snapPaused, snapPolicy)` from `PikaDO` into an in-flight command delivered later by `ConvReceiveApproveCommand`. `PikaPause` pushes `convMinEpoch := 2` to active and idle `ConversationDO`s and holds cutoff ACK (`PikaDeliverCutoffToConv`) until any already-`executing` approval settles (`NoCutoffAckWhileExecuting`), before `PikaResume` runs. `ConvReceiveApproveCommand` runs ONE local SQLite transaction checking `state = "open" /\ ~expired /\ ~convSealed /\ ~snapPaused /\ snapPolicy /= "deny" /\ intentEpoch >= convMinEpoch /\ snapEpoch >= convMinEpoch /\ snapEpoch = intentEpoch`. Post-eviction `replay: "safe"` recovery consults only a retained `externalReceipt` or settles strictly to `"unknown"` once `clockExpired` or Pause holds — never re-executing an expired or paused retry (`Break_SafeRecoveryAfterExpiry`).
- **Invariants:** `TypeOK`, `AtMostOneExecution`, `NoEffectAfterDenyCancelExpireOrPause`, `NoStaleEpochApproveAfterResume`, `UnsafeEvictSettlesUnknown`, `ProjectionMonotone`, `NoCutoffAckWhileExecuting`.
- **Configurations (9):** 2 clean safety & liveness (`ApprovalToolPark_Clean.cfg`, `ApprovalToolPark_Liveness.cfg`); 7 deliberate breaks (`NoSingleUseTransition`, `ResendUnsafeAfterEvict`, `StaleApproveAfterPauseResume`, `StaleSnapshotBypassesPause`, `ApproveAfterExpiry`, `CompleteWithoutReceipt`, `SafeRecoveryAfterExpiry`).

### 2. [`NodeControlTakeover.tla`](./NodeControlTakeover.tla) (`RFC-015` Part 1, `S4` + `B4` + `M1` + `M3` + `F9`)

Verifies daemon-owned command reservation & follow-up queuing, arrival-only expiry across both worktrees and prompts, single-TX `worktree.create`, immediate detach cancellation, and worker restart on Assign-to-Bot:

- **Abstraction note:** Models 1 worktree op, 1 prompt op, 1 session in same-directory `agent_controllers`, `controllerGen \in 1..3`, and fixed `expiresAt = 1`. Allocation + op commit are combined in `NodeCommitWorktreeAlloc`, and daemon `queued -> dispatched` transition + prompt send are combined in `DaemonDispatchOnIdle`. Multi-op concurrency and daemon crash between SQLite commit and worker write require dedicated node implementation tests.
- **Arrival-only expiry & single-TX `worktree.create` (`M1`, `F9`):** Expiry (`expiresAt`) is checked **only on arrival** (`CloudWorktreeCreate` and `CloudSendPrompt`), never dropping an already-created worktree marker on clock tick (`F9`) and never silently expiring an already-queued follow-up while a turn is busy (`M1`). `BreakNoExpiryAfterPrune` isolates replay strictly **after** cache pruning (`wtPruned` / `sendPruned`).
- **Urgent `BotUrgentStop` vs. immediate `HumanTakeoverDetach` (`M3`, `RFC-015 §6.1`):** `BotUrgentStop` stops the running turn and cancels queued follow-ups while keeping `controllerOwner = "cloud"` and `controllerGen` unchanged; `HumanTakeoverDetach` immediately cancels any queued follow-up inside the detach transaction, transfers ownership to `"human"`, and increments `controllerGen`. Asynchronous `LocalCloudControlOptOut` config changes are fenced at `DaemonDispatchOnIdle`.
- **Worker restart on Assign (`B4`):** `HumanAssignToBot` must stop any live `"unrestricted_human"` worker before committing `UPDATE agent_controllers` (`controllerGen += 1`) so the next Bot dispatch spawns a fresh `"bot_bounded"` worker.
- **Invariants:** `TypeOK`, `NoStaleControllerExecution`, `AtMostOneAcceptedOpAndNoHijack`, `NoBotExecOnUnrestrictedWorker`.
- **Configurations (7):** 2 clean safety & liveness (`NodeControlTakeover_Clean.cfg`, `NodeControlTakeover_Liveness.cfg`); 5 deliberate breaks (`NoDaemonDispatchFence`, `NoExpiryAfterPrune`, `ClaimHumanWorktree`, `NoDigestCheckOnRetry`, `AssignWithoutWorkerRestart`).

### 3. [`InternalAdmissionInbox.tla`](./InternalAdmissionInbox.tla) (`RFC-015` Part 2 + `RFC-016`)

Verifies the unified retryable internal admission contract, bounded 2-slot transport window with 3 mandatory outcomes, 3-sink fan-out (`catalog`, single-track `wake`, append-only `usage`), and atomic `watchOnline`:

- **Unified Internal Admission Receiver (`M5`):** Durable receipt map `(producer, occurrenceId, recipient) -> digest` retained across the sender retry horizon independently of the rotating public 64-entry FIFO. Checks existing receipt **before** rejecting on target seal/delete (`~targetAlive`).
- **2-session, 3-outcome, 2-slot inbox & 3 sinks:** Two sessions (`s1`, `s2`) share `(controllerGen = 1, seq = 1)` behind a 2-slot window (`e1 = (s1, 1, 1, idle, turn=t1)`, `e2 = (s1, 1, 2, handed_off)`, `e3 = (s2, 1, 1, idle, turn=t2)`). `PikaSinkCatalog` checks `seq < sessionMaxSeen \/ seq < catalogWatermark`; `PikaSinkWake` splits freshness check (`pending -> wake_in_flight | skipped`) from remote admission delivery; `PikaSinkUsage` bills unique `turnUuid` once even on stale events.
- **Atomic `watchOnline` aligned with deadline wake:** Checks `nodeOnline` and inserts `watching` atomically in `PikaDO`; both `NodeHello` and `WatchReachDeadline` transition `watching -> fired_pending_wake` (at most once) and deliver through the Unified Internal Admission Receiver, while explicit `WatchCancel` transitions cleanly to `cancelled`.
- **Invariants:** `TypeOK`, `NoLostMandatoryEvent`, `AtMostOnceAdmissionAndUsage`, `NoRegressingWakeOrCatalog`, `NoMissedWatchOnline`.
- **Configurations (10):** 4 clean safety & liveness (`InternalAdmissionInbox_{Clean,Liveness}.cfg`, `WatchAndDirect_{Clean,Liveness}.cfg`); 6 deliberate breaks (`DropSessionFromInboxKey`, `EvictUnackedAtCap`, `StaleEventWakes`, `NonAtomicWatchOnline`, `PublicFifoAdmissionDedup`, `SealBeforeReceipt`).

### 4. [`BotPauseFence.tla`](./BotPauseFence.tla) (`RFC-015` + `RFC-016`, `S1` + `M2` + `M3` + `R7-N1` + `Astra R8-M1`)

Verifies single-writer synced `{ botId, minEpoch }` Bot Pause fencing, split epoch-fenced Cloud `ConversationDO` abort/ACK to all `lifecycle_state = 'active'` Conversations (including idle Conversations with delayed pre-Pause admissions), Resume-after-ACK ordering, and post-Resume Agent epoch advancement:

- **Single-writer & single-DB ownership:** Only `PikaDO` increments `botEpoch` (`1 -> 2` on Pause; Resume keeps `botEpoch = 2`) and serves `botEpoch` atomically in reconnect `welcome`; only `pika-node` increments `controllerGen` (`1 -> 2` on Human takeover).
- **All-active-Conversation cutoff & delayed pre-Pause admission (`Astra R8-M1`, `Opus R8-N3`):** Pause enqueues `AbortMsg(2)` to **every `lifecycle_state = 'active'` Bot Conversation** regardless of projected idle/turn/approval state, and requires durable Cloud cutoff ACK (`cloudDrained /\ ~cloudAbortPending`) before reporting `cascadeDrained` **and** before `PikaResume` clears `paused`. When a delayed pre-Pause admission (`inFlightAdmit = 1`) arrives after `convMinEpoch` advances to `2`, `ConvReceiveDelayedAdmit` terminally discards it without starting a turn (`NoStaleDelayedAdmitRuns`, verified by `Break_OmitIdleConvCutoff`).
- **Epoch-fenced Cloud abort (`Opus R7-N1`):** `ConvHandleAbort(ep)` persists `convMinEpoch := max(convMinEpoch, ep)` and aborts **only** a Cloud turn with `cloudTurnEpoch < ep` — never killing a post-Resume turn running at `cloudTurnEpoch = 2` on delayed duplicate abort (`NoAbortKillsCurrentEpochTurn`, verified by `Break_AbortKillsNewEpochTurn`).
- **Synced `minEpoch`, `cascade_drained`, & post-Resume dispatch (`S1`, `M3`):** Node persists `nodeMinBotEpoch`, stops active Bot turns below cutoff (leaving durable Bot sessions `idle_cloud`, never touching `active_human`), and reports `nodeAckedEpoch` back to `PikaDO`. Resume is not blocked by offline nodes (offline nodes sync `minEpoch` on reconnect `welcome` before control-ready), and accepted post-Resume `agent.send(ep = 2, gen = 1)` atomically updates `sessionBotEpoch := 2` in `node.sqlite` while stale `epoch = 1` callbacks remain rejected.
- **Invariants:** `TypeOK`, `NoPostPauseExecutionAfterFence`, `NoStopHumanSession`, `SingleWriterOwnership`, `NoStaleEpochCallback`, `NoDrainedWhileCloudTurnActive`, `NoAbortKillsCurrentEpochTurn`, `NoStaleDelayedAdmitRuns`.
- **Configurations (8):** 2 clean safety & liveness (`BotPauseFence_Clean.cfg`, `BotPauseFence_Liveness.cfg`); 6 deliberate breaks (`NoMinEpochOnReconnect`, `StopHumanSessionOnEpochSync`, `AcceptStaleCallback`, `DrainedWithoutCloudAbort`, `AbortKillsNewEpochTurn`, `OmitIdleConvCutoff`).

### 5. [`WaitLifecycle.tla`](./WaitLifecycle.tla) (`RFC-015` + `RFC-016`, `S5` + `M4`)

Verifies single-transaction `PikaDO.waits` (`timer` and `node_online` only) and tenant-wide quota conservation:

- **Minimal Wait surface (`S5`, `M4`):** Strictly `kind \in {"timer", "node_online"}` with verbatim producer `"pika_control"`. Synchronous fast path `RegisterWaitSyncOnline` settles immediately when `nodeOnline = TRUE` without consuming an async slot or emitting an async wake. On `NodeComesOnline`, `~deadlineReached` is required for `node_online` to win; if `deadlineReached = TRUE`, deadline strictly wins (`waking_deadline` with `"wait_timeout_body"`).
- **Cancel/Pause, atomic `PikaBeginSeal`, & quota conservation:** Cancel/pause cancels both `active` and unsent `waking_*` (letting already-admitted wakes settle idempotently), `PikaBeginSeal` refuses silent seal while `waitState \in ActiveOrWaking`, and `usedQuota` is conserved (`1` iff `active`/`waking_*`, released exactly once).
- **Invariants:** `TypeOK`, `AtMostOneWakePerWait`, `DeadlineMustWakeWithTimeoutBody`, `DeadlinePriorityOverLateEvent`, `NoSilentSealWithActiveWait`, `QuotaConserved`.
- **Configurations (6):** 2 clean safety & liveness (`WaitLifecycle_Clean.cfg`, `WaitLifecycle_Liveness.cfg`); 4 deliberate breaks (`DropDeadlineWake`, `EventWinsAfterDeadline`, `DoubleQuotaRelease`, `SilentSealWithActiveWait`).

## Liveness Fairness Assumptions & `-deadlock` Flag

- **Why `-deadlock` is passed to TLC:** All five models have intentional terminal absorbing states (e.g., `completed`, `unknown`, `denied`, `expired`, `cancelled`, `settled`, `settled_event`, `settled_deadline`, `dead_letter`) where no further transitions are enabled once work finishes. Passing `-deadlock` prevents TLC from flagging those intended terminal states as deadlocks; instead, TLC verifies **all safety invariants** on every reachable state and **conditional stabilization liveness** (`envStable ~> ...`) under weak fairness in every `*_Liveness.cfg`. Do **not** infer global deadlock-freedom or unconditional non-expiring delivery from `-deadlock` runs.
- **Stabilization latch (`AllowStabilize = TRUE`, `envStable`):** Every liveness config allows faults to stop nondeterministically (`Stabilize`) and checks that once faults cease, pending operations, queues, approvals, pauses, and waits reach explicit terminal states under stated weak fairness:
  - `ApprovalToolPark_Liveness.cfg`: WF of `ConvReload`, `PikaDeliverCutoffToConv`, `ClockExpire`, `ConvReceiveApproveCommand`, `ConvHandleOwnerDeny`, `ConvExecuteFrozenCall`, `ConvFinishExecution`, `ConvAlarmReconcile`, and `ConvSyncProjection(FALSE)`.
  - `NodeControlTakeover_Liveness.cfg`: WF of `TickClock`, `NodeGitCreateWorktree(TRUE)`, `NodeCommitWorktreeAlloc`, `WorkerCompleteTurn`, and `DaemonDispatchOnIdle`.
  - `InternalAdmissionInbox_{Liveness,WatchAndDirect_Liveness}.cfg`: WF of `NodeHello`, `NodeWindowSend`, `NodeAlarmRetransmit`, `NodeReceiveAck`, `PikaInboxCommit`, all 3 `PikaDO` sinks (`catalog`, `wake`, `usage`), `DirectProducerDeliver(FALSE)`, and `WatchDeliverWake(FALSE)`.
  - `BotPauseFence_Liveness.cfg`: WF of `NodeReconnectWelcome`, `PikaRetryCloudAbort`, `PikaRetryEpochSync`, `PikaDeclareCascadeDrained`, `NodeExecuteQueuedCmd`, `ConvReceiveDelayedAdmit`, and per-channel wire delivery (`cloudAbortWire`, `cloudAbortAckWire`, `epochSyncWire`, `epochAckWire`, `spawnWire`, `cmdWire`, `callbackWire`).
  - `WaitLifecycle_Liveness.cfg`: WF of `ReachDeadline`, `ArbitrateDeadline`, and `DeliverWaitWake(FALSE)`.

## What the Models Leave Out (Required Implementation Verification)

- **Single-model & per-config scope:** Each model isolates one fault domain, and `InternalAdmissionInbox` factors orthogonal subsystems into separate `.cfg`s (`Inbox` vs. `WatchAndDirect`). Cross-model composition (e.g., `ApprovalToolPark` execution → `NodeControlTakeover` dispatch → `InternalAdmissionInbox` wake/usage → `WaitLifecycle` timer/online wake under `BotPauseFence`) requires end-to-end integration tests during implementation.
- **Snapshot-at-fetch-time policy caveat:** In `ApprovalToolPark.tla`, `EdgeFetchStatusSnapshot` captures `snapPolicy` before `ConvReceiveApproveCommand` runs; `PikaPolicyFlip` can occur in between, so the model checks authorization at snapshot fetch time (not live policy re-read at delivery time).
- **Concrete runtime mechanics (not executed in this docs-only stack):** Canonical 8-field `intentKey` encoding, fixed Rust policy table unit tests, OS sandbox kernel probes (`RFC-013`), SQLite migrations, WebSocket frame size boundaries, Vault migration, and UI rendering are **required implementation verification** gates to be built alongside code phases.
- **Bounded parameters:** Verified exhaustively up to the finite bounds in each `.cfg`, not for unbounded intents, generations, epochs, sessions, or events.

## Verified Model Bounds and Results

Recorded with TLC (`tla2tools.jar` `v1.8.0`, "The Clarke release") on OpenJDK 17.0.3 across all **40 configurations** (**12/12 clean** complete with 0 errors; **28/28 deliberate breaks** failing on their exact expected invariants in 0s):

| Model / Config | Bounds / Scope | States generated | Distinct states | Depth | Time | Result |
|---|---|---:|---:|---:|---:|---|
| `ApprovalToolPark_Clean.cfg` | Non-parked single-owner `ConversationDO` (`S2`), split Edge snapshot + executing cutoff barrier (`F2`/`R8-N3`), no post-expiry safe recovery (`R8-N8`), monotone projection | 1,277,745 | 149,376 | 27 | 1s | **Complete, 0 errors** |
| `ApprovalToolPark_Liveness.cfg` | Same + `AllowStabilize = TRUE` + temporal `Liveness` (cutoff acked + terminal + projection converged) | 1,862,009 | 298,752 | 28 | 18s | **Complete, 0 errors** |
| `NodeControlTakeover_Clean.cfg` | Daemon-owned 3-state queue (`S4`), arrival-only worktree & send expiry (`F9`, `M1`), single-TX worktree, immediate detach cancel, Assign worker restart (`B4`) | 8,936 | 1,674 | 12 | 0s | **Complete, 0 errors** |
| `NodeControlTakeover_Liveness.cfg` | Same + `AllowStabilize = TRUE` + temporal `Liveness` | 12,123 | 3,348 | 13 | 0s | **Complete, 0 errors** |
| `InternalAdmissionInbox_Clean.cfg` | 2 sessions sharing `(1, 1)`, 3 outcomes (`e1, e2, e3`), 2-slot window, 3 sinks (`catalog`, `wake`, `usage`), split `wake_in_flight` | 3,773,833 | 406,264 | 26 | 8s | **Complete, 0 errors** |
| `InternalAdmissionInbox_Liveness.cfg` | Same + `AllowStabilize = TRUE` + temporal `Liveness` | 6,698,325 | 812,528 | 27 | 2m54s | **Complete, 0 errors** |
| `InternalAdmissionInbox_WatchAndDirect_Clean.cfg` | Atomic `watchOnline` vs `hello` + deadline wake alignment + receipt-before-seal (`M5`) + FIFO rotation + digest conflict | 652 | 170 | 8 | 0s | **Complete, 0 errors** |
| `InternalAdmissionInbox_WatchAndDirect_Liveness.cfg` | Same + `AllowStabilize = TRUE` + temporal `Liveness` | 1,037 | 340 | 9 | 0s | **Complete, 0 errors** |
| `BotPauseFence_Clean.cfg` | Synced `{ botId, minEpoch }` (`S1`), all-active-Conv cutoff + delayed pre-Pause admission (`R8-M1`), Resume-after-ACK, epoch-fenced abort (`R7-N1`), post-Resume advance (`M3`) | 2,967,777 | 326,616 | 36 | 4s | **Complete, 0 errors** |
| `BotPauseFence_Liveness.cfg` | Same + `AllowStabilize = TRUE` + temporal `Liveness` | 4,946,749 | 653,232 | 37 | 1m14s | **Complete, 0 errors** |
| `WaitLifecycle_Clean.cfg` | Single-TX `PikaDO.waits` (`timer` \| `node_online`, `S5`), `"pika_control"`, deadline priority (`M4`), cancel in `active`/`waking_*`, `PikaBeginSeal`, quota | 566 | 190 | 10 | 0s | **Complete, 0 errors** |
| `WaitLifecycle_Liveness.cfg` | Same + `AllowStabilize = TRUE` + temporal `Liveness` | 941 | 380 | 11 | 0s | **Complete, 0 errors** |

### Deliberate Breaks Verified (28/28 failed TLC on the exact expected invariant, all in 0s)

| Model | Break Config | Violated Invariant | Depth | States generated | Time |
|---|---|---|---:|---:|---:|
| `ApprovalToolPark` | `ApprovalToolPark_Break_NoSingleUseTransition.cfg` | `AtMostOneExecution` | 9 | 27,721 | 0s |
| `ApprovalToolPark` | `ApprovalToolPark_Break_ResendUnsafeAfterEvict.cfg` | `NoEffectAfterDenyCancelExpireOrPause` | 7 | 4,392 | 0s |
| `ApprovalToolPark` | `ApprovalToolPark_Break_StaleApproveAfterPauseResume.cfg` | `NoStaleEpochApproveAfterResume` | 8 | 10,057 | 0s |
| `ApprovalToolPark` | `ApprovalToolPark_Break_StaleSnapshotBypassesPause.cfg` | `NoCutoffAckWhileExecuting` | 6 | 2,225 | 0s |
| `ApprovalToolPark` | `ApprovalToolPark_Break_ApproveAfterExpiry.cfg` | `NoEffectAfterDenyCancelExpireOrPause` | 5 | 677 | 0s |
| `ApprovalToolPark` | `ApprovalToolPark_Break_CompleteWithoutReceipt.cfg` | `AtMostOneExecution` | 7 | 6,737 | 0s |
| `ApprovalToolPark` | `ApprovalToolPark_Break_SafeRecoveryAfterExpiry.cfg` | `NoEffectAfterDenyCancelExpireOrPause` | 8 | 13,867 | 0s |
| `NodeControlTakeover` | `NodeControlTakeover_Break_NoDaemonDispatchFence.cfg` | `NoStaleControllerExecution` | 5 | 215 | 0s |
| `NodeControlTakeover` | `NodeControlTakeover_Break_NoExpiryAfterPrune.cfg` | `AtMostOneAcceptedOpAndNoHijack` | 8 | 4,491 | 0s |
| `NodeControlTakeover` | `NodeControlTakeover_Break_ClaimHumanWorktree.cfg` | `AtMostOneAcceptedOpAndNoHijack` | 5 | 114 | 0s |
| `NodeControlTakeover` | `NodeControlTakeover_Break_NoDigestCheckOnRetry.cfg` | `AtMostOneAcceptedOpAndNoHijack` | 4 | 36 | 0s |
| `NodeControlTakeover` | `NodeControlTakeover_Break_AssignWithoutWorkerRestart.cfg` | `NoBotExecOnUnrestrictedWorker` | 9 | 574 | 0s |
| `InternalAdmissionInbox` | `InternalAdmissionInbox_Break_DropSessionFromInboxKey.cfg` | `NoLostMandatoryEvent` | 9 | 3,119 | 0s |
| `InternalAdmissionInbox` | `InternalAdmissionInbox_Break_EvictUnackedAtCap.cfg` | `NoLostMandatoryEvent` | 5 | 43 | 0s |
| `InternalAdmissionInbox` | `InternalAdmissionInbox_Break_StaleEventWakes.cfg` | `NoRegressingWakeOrCatalog` | 9 | 2,073 | 0s |
| `InternalAdmissionInbox` | `InternalAdmissionInbox_Break_NonAtomicWatchOnline.cfg` | `NoMissedWatchOnline` | 5 | 117 | 0s |
| `InternalAdmissionInbox` | `InternalAdmissionInbox_Break_PublicFifoAdmissionDedup.cfg` | `AtMostOnceAdmissionAndUsage` | 6 | 146 | 0s |
| `InternalAdmissionInbox` | `InternalAdmissionInbox_Break_SealBeforeReceipt.cfg` | `AtMostOnceAdmissionAndUsage` | 6 | 245 | 0s |
| `BotPauseFence` | `BotPauseFence_Break_NoMinEpochOnReconnect.cfg` | `NoPostPauseExecutionAfterFence` | 8 | 3,751 | 0s |
| `BotPauseFence` | `BotPauseFence_Break_StopHumanSessionOnEpochSync.cfg` | `NoStopHumanSession` | 7 | 1,534 | 0s |
| `BotPauseFence` | `BotPauseFence_Break_AcceptStaleCallback.cfg` | `NoStaleEpochCallback` | 7 | 1,338 | 0s |
| `BotPauseFence` | `BotPauseFence_Break_DrainedWithoutCloudAbort.cfg` | `NoDrainedWhileCloudTurnActive` | 5 | 294 | 0s |
| `BotPauseFence` | `BotPauseFence_Break_AbortKillsNewEpochTurn.cfg` | `NoAbortKillsCurrentEpochTurn` | 9 | 14,911 | 0s |
| `BotPauseFence` | `BotPauseFence_Break_OmitIdleConvCutoff.cfg` | `NoStaleDelayedAdmitRuns` | 5 | 261 | 0s |
| `WaitLifecycle` | `WaitLifecycle_Break_DropDeadlineWake.cfg` | `DeadlineMustWakeWithTimeoutBody` | 5 | 83 | 0s |
| `WaitLifecycle` | `WaitLifecycle_Break_EventWinsAfterDeadline.cfg` | `DeadlinePriorityOverLateEvent` | 6 | 237 | 0s |
| `WaitLifecycle` | `WaitLifecycle_Break_DoubleQuotaRelease.cfg` | `QuotaConserved` | 4 | 52 | 0s |
| `WaitLifecycle` | `WaitLifecycle_Break_SilentSealWithActiveWait.cfg` | `NoSilentSealWithActiveWait` | 4 | 22 | 0s |

### Verified Artifact SHA-256 Checksums (All 5 `.tla` + 40 `.cfg` Files)

```text
afa27cc0d71f7cac653cea25e5cc67c0a02f2e35c37157310d834a4e68bb5a84  docs/specs/bots/tla/ApprovalToolPark.tla
e3df9d1afe8c703df4f2bdb58c8da013554a681a606a2c39fe0dda3b2c7f30d6  docs/specs/bots/tla/BotPauseFence.tla
cb116f1aa210e1fa29e24fe484e6a3c23471ddc511587719f0343de3f39e4f55  docs/specs/bots/tla/InternalAdmissionInbox.tla
b01a0afd86f3731d87e8f22d0eaa49f9f5ab42e153369edcf5127edd5ec9ff72  docs/specs/bots/tla/NodeControlTakeover.tla
4fa21cc08e70d3e91bec94fa58657cdf784efd9cde0ff12546041bf387c71a44  docs/specs/bots/tla/WaitLifecycle.tla
caf11de7d392f10b259c13ab7fb95cdba822a90cd20d4496a309cf97a3edcbe8  docs/specs/bots/tla/ApprovalToolPark_Break_ApproveAfterExpiry.cfg
0b1269dc77b6807c07fb966a00d6c432b565da1d585bf6a7e2d50d1919149832  docs/specs/bots/tla/ApprovalToolPark_Break_CompleteWithoutReceipt.cfg
2a8a3dc446fe42c1a96751f2efb80012fb35f52f09687fb3ec871599710d737f  docs/specs/bots/tla/ApprovalToolPark_Break_NoSingleUseTransition.cfg
df446bdf1630a8435bf4a307487d960f09aec81f640d891ce5544419ca99e6dd  docs/specs/bots/tla/ApprovalToolPark_Break_ResendUnsafeAfterEvict.cfg
9e99c284536aef8f0812dc04b5f2f1dc709031894e3be01a0288dc8f8a92c911  docs/specs/bots/tla/ApprovalToolPark_Break_SafeRecoveryAfterExpiry.cfg
b1524a3c878dde553b49910d86bb54d3fc1947c56c187d83886b4fdf48aa357e  docs/specs/bots/tla/ApprovalToolPark_Break_StaleApproveAfterPauseResume.cfg
fdef22fa85bd0f3cffbee1995830c0e8076fa9a0a702cdd5069b6d2e256ebc31  docs/specs/bots/tla/ApprovalToolPark_Break_StaleSnapshotBypassesPause.cfg
56aa7ab15415d181fb15bd8019dc6b27f8923254fec4df3afe8715874ee880da  docs/specs/bots/tla/ApprovalToolPark_Clean.cfg
a629f266121cfcf73e09045127b70a02d7ec64527e8470f91cdc45433fabea20  docs/specs/bots/tla/ApprovalToolPark_Liveness.cfg
65fc974ad230adf80a5fe56b1444fa9ff7d76144c7877dbb424bdb06c9b62f4b  docs/specs/bots/tla/BotPauseFence_Break_AbortKillsNewEpochTurn.cfg
f89dc46c26fa6a529195d6bab7088ef96a51d965194b1b71794600cf4cece132  docs/specs/bots/tla/BotPauseFence_Break_AcceptStaleCallback.cfg
23b805393c8423b0dd291f4c96419b521b9bbfd1dbcb5987323877ac8a631451  docs/specs/bots/tla/BotPauseFence_Break_DrainedWithoutCloudAbort.cfg
34ae58f0c3e3f1259aff6f196d2e1a2eedc190e9c3c3e831071efa35b1edeb46  docs/specs/bots/tla/BotPauseFence_Break_NoMinEpochOnReconnect.cfg
01412aef7611799288ad0685c3b9d3ac1c911333d350b8490fdfacf9bde19804  docs/specs/bots/tla/BotPauseFence_Break_OmitIdleConvCutoff.cfg
a3c8f0e2edb46db5ccd62f9b4e0ba5d9dfd887ba3c03c12419b19866f856383f  docs/specs/bots/tla/BotPauseFence_Break_StopHumanSessionOnEpochSync.cfg
af2ac67cb5d0cc264b14efd0a84eaa6bb3de764a3ce386a166c8a9de8715538f  docs/specs/bots/tla/BotPauseFence_Clean.cfg
779cd0ad16992139f8ce9decfef09ed2b4d0a11c92a74d3cf0114fdb39d5c2e6  docs/specs/bots/tla/BotPauseFence_Liveness.cfg
0d1d7079a041e26bacce0fcbff6057e22fd97379533cd99aa685dcc61346ee93  docs/specs/bots/tla/InternalAdmissionInbox_Break_DropSessionFromInboxKey.cfg
3cc8321fa236f563613c1facdaa7c0e387884d42d447dcd968f4be992c107376  docs/specs/bots/tla/InternalAdmissionInbox_Break_EvictUnackedAtCap.cfg
d4829bc9a14d29180f6efa970ffd4ec8ce8d9f37b5ed35da49eabf92339f7d77  docs/specs/bots/tla/InternalAdmissionInbox_Break_NonAtomicWatchOnline.cfg
c5b2fc547fd189cd5ddd5d094e2e1b0440b7d9b69c5c51ee53c4e286750c616a  docs/specs/bots/tla/InternalAdmissionInbox_Break_PublicFifoAdmissionDedup.cfg
3d260e17d1352a0f53b6449d6c759d9a1cfe9a16cb87237043bbc87f1bbe3134  docs/specs/bots/tla/InternalAdmissionInbox_Break_SealBeforeReceipt.cfg
2174ff872e37b668c051e8b5eab2609f72111ce9667961d1634dc306132291be  docs/specs/bots/tla/InternalAdmissionInbox_Break_StaleEventWakes.cfg
855b6b39066735f8d6ce8ab989fc117267578a691b42fc76ee3fd81af7bb50fb  docs/specs/bots/tla/InternalAdmissionInbox_Clean.cfg
ca60f304861a2f9c1670f339c4c21d89c7798add109807193ae3afa30d5cf378  docs/specs/bots/tla/InternalAdmissionInbox_Liveness.cfg
41022726d657d09cdef9ef0a7e6617460b4eaa0b5c4f2283a07848ac60f9f522  docs/specs/bots/tla/InternalAdmissionInbox_WatchAndDirect_Clean.cfg
8c875ea66858f62103afa3157873fa89b19d1cb42dde9aa6a1140062cbbaf68a  docs/specs/bots/tla/InternalAdmissionInbox_WatchAndDirect_Liveness.cfg
775bcf714d219c7fcc44074fbaf444a00af2cc9c676bf89c7c15ce83ba491386  docs/specs/bots/tla/NodeControlTakeover_Break_AssignWithoutWorkerRestart.cfg
f2e5486504618ffddd5b3570025cd84a00d468891eb8939f59628b6e6d314881  docs/specs/bots/tla/NodeControlTakeover_Break_ClaimHumanWorktree.cfg
d4c9170becf26540a11bd6e701392a433bf4cec16287fd96e76aab0516a23a58  docs/specs/bots/tla/NodeControlTakeover_Break_NoDaemonDispatchFence.cfg
c56ff3f249d86f46de648acc23d7698d3cde9bfbc5f0ffaca9972170274d5b94  docs/specs/bots/tla/NodeControlTakeover_Break_NoDigestCheckOnRetry.cfg
ea8fea979a7d0f5f7d2d158f76b5e21dd2d205abd459723260b7e64a9639cae6  docs/specs/bots/tla/NodeControlTakeover_Break_NoExpiryAfterPrune.cfg
6298b4589c982067f9b9b03f57661d11618b8a604134783857c9d273fbd6dc1f  docs/specs/bots/tla/NodeControlTakeover_Clean.cfg
703aae05084c2d431cfdb3c4a72a925103bce323342722a8bc1c29e31c906f5c  docs/specs/bots/tla/NodeControlTakeover_Liveness.cfg
da0e4d00a0da91bdecee06cb40c89094ce4b7337b69dbf8225432e55dd9e63dc  docs/specs/bots/tla/WaitLifecycle_Break_DoubleQuotaRelease.cfg
c12ca18d08a5b6274c6a72ad29637cefe469ce89496d9dbf8a761b8c7447e77c  docs/specs/bots/tla/WaitLifecycle_Break_DropDeadlineWake.cfg
ffbe7db7c7ee681dd90765bb7880da466e7e46ee08a10635b7dcf99fb511de4c  docs/specs/bots/tla/WaitLifecycle_Break_EventWinsAfterDeadline.cfg
de585c79c0f24449d4e49cd1e49fc48d50505ebbf98e98a924f56fd0c7e9d3d0  docs/specs/bots/tla/WaitLifecycle_Break_SilentSealWithActiveWait.cfg
f57d18db997dc907ad86f37af80e8505b6b1c879e8a00de1ecc685a0c7b00bb1  docs/specs/bots/tla/WaitLifecycle_Clean.cfg
59257903edb22cd8d1e434ee18cf9ebb6b4c7b1c2547d42fd9a01db1d1627a2d  docs/specs/bots/tla/WaitLifecycle_Liveness.cfg
```

## Running TLC Manually

### Prerequisites

- **Java:** JDK 17+ (verified with OpenJDK 17.0.3).
- **TLC:** `tla2tools.jar` from TLA+ Tools release [`v1.8.0`](https://github.com/tlaplus/tlaplus/releases/tag/v1.8.0) ("The Clarke release"):
  - Download URL: `https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar`
  - Expected SHA-256: `660e7b331afbf57249801377f8352d12d953c838bf94e1dedd6b4c42bc6766c8`

Download and verify `tla2tools.jar` outside the repository (or point `TLA2TOOLS_JAR` at an existing copy):

```sh
curl -fL -o tla2tools.jar \
  https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar
echo "660e7b331afbf57249801377f8352d12d953c838bf94e1dedd6b4c42bc6766c8  tla2tools.jar" | shasum -a 256 -c -
export TLA2TOOLS_JAR="$PWD/tla2tools.jar"
```

### Commands

Run from the repository root, pointing `-metadir` at a temporary directory outside the repository so TLC never leaves `states/` artifacts in the working tree:

```sh
# Clean safety checks (0s–8s each)
for pair in \
  "ApprovalToolPark ApprovalToolPark_Clean" \
  "NodeControlTakeover NodeControlTakeover_Clean" \
  "InternalAdmissionInbox InternalAdmissionInbox_Clean" \
  "InternalAdmissionInbox InternalAdmissionInbox_WatchAndDirect_Clean" \
  "BotPauseFence BotPauseFence_Clean" \
  "WaitLifecycle WaitLifecycle_Clean"; do
  read -r MODEL CFG <<EOF
$pair
EOF
  METADIR="$(mktemp -d)"
  java -XX:+UseParallelGC -Xmx4g -cp "$TLA2TOOLS_JAR" tlc2.TLC \
    -deadlock -noGenerateSpecTE -workers auto -metadir "$METADIR" \
    -config "docs/specs/bots/tla/${CFG}.cfg" \
    "docs/specs/bots/tla/${MODEL}.tla"
  rm -rf "$METADIR"
done

# Liveness checks (0s–3m each)
for pair in \
  "ApprovalToolPark ApprovalToolPark_Liveness" \
  "NodeControlTakeover NodeControlTakeover_Liveness" \
  "InternalAdmissionInbox InternalAdmissionInbox_Liveness" \
  "InternalAdmissionInbox InternalAdmissionInbox_WatchAndDirect_Liveness" \
  "BotPauseFence BotPauseFence_Liveness" \
  "WaitLifecycle WaitLifecycle_Liveness"; do
  read -r MODEL CFG <<EOF
$pair
EOF
  METADIR="$(mktemp -d)"
  java -XX:+UseParallelGC -Xmx4g -cp "$TLA2TOOLS_JAR" tlc2.TLC \
    -deadlock -noGenerateSpecTE -workers auto -metadir "$METADIR" \
    -config "docs/specs/bots/tla/${CFG}.cfg" \
    "docs/specs/bots/tla/${MODEL}.tla"
  rm -rf "$METADIR"
done

# Deliberate-break sanity checks (each must report an invariant violation with exit code 12)
for pair in \
  "ApprovalToolPark ApprovalToolPark_Break_SafeRecoveryAfterExpiry" \
  "ApprovalToolPark ApprovalToolPark_Break_StaleSnapshotBypassesPause" \
  "ApprovalToolPark ApprovalToolPark_Break_StaleApproveAfterPauseResume" \
  "NodeControlTakeover NodeControlTakeover_Break_AssignWithoutWorkerRestart" \
  "NodeControlTakeover NodeControlTakeover_Break_NoDaemonDispatchFence" \
  "InternalAdmissionInbox InternalAdmissionInbox_Break_DropSessionFromInboxKey" \
  "BotPauseFence BotPauseFence_Break_OmitIdleConvCutoff" \
  "BotPauseFence BotPauseFence_Break_AbortKillsNewEpochTurn" \
  "BotPauseFence BotPauseFence_Break_DrainedWithoutCloudAbort" \
  "WaitLifecycle WaitLifecycle_Break_EventWinsAfterDeadline" \
  "WaitLifecycle WaitLifecycle_Break_SilentSealWithActiveWait"; do
  read -r MODEL CFG <<EOF
$pair
EOF
  METADIR="$(mktemp -d)"
  java -XX:+UseParallelGC -Xmx2g -cp "$TLA2TOOLS_JAR" tlc2.TLC \
    -deadlock -noGenerateSpecTE -workers auto -metadir "$METADIR" \
    -config "docs/specs/bots/tla/${CFG}.cfg" \
    "docs/specs/bots/tla/${MODEL}.tla"
  rm -rf "$METADIR"
done
```
