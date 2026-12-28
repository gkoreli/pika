# Outbox TLA+ models

Formal verification of [the outbox contract](../contract.md) (rules 1–6), split into two focused models: [`Storage.tla`](./Storage.tla) and [`Delivery.tla`](./Delivery.tla).

> **Manual verification only (not in CI).** These models are run manually with TLC whenever the rules in `../contract.md` change. Exhaustive model checking takes minutes to tens of minutes per configuration and is intentionally excluded from automated CI.

## What the models check

### `Storage.tla` (Model A — Rules 1, 2, 4, 5)

Checks holder ownership, persistence, claims, and pruning with the server abstracted to `Settle` / `Refuse`:

- Holders with Web Lock + `localStorage` copy key + `"over"` mark + IndexedDB holder row (stored on the first successful transaction, supporting slow or full DB at open).
- Whole-write CAS, 2-row coupled corrections, and 3-step claim (`End -> Take -> Clean up`) with idempotent crash recovery mid-claim.
- Reopen carrying content that never left memory by value (forking newer content into a new entry id), including synchronous reopen during `Hide` and `Close` with a free lock.
- Atomic lone-holder `"removed"` row pruning (only when the opener has written/copied nothing yet and is the sole holder in both stores).
- Full-device `ClaimInMemory` (keeping the dead holder's lock while draining), plain-HTTP no-lock mode, and cross-process stale-`localStorage` mode (`StaleLocalStorageMode`).

**Configurations:**
- Clean safety & liveness: `Storage_2h1e.cfg`, `Storage_3h1e.cfg`, `Storage_3h2e_TwoClosed.cfg`, `Storage_2h2e.cfg` (larger), `Storage_PlainHttp_2h1e.cfg`, `Storage_PlainHttp_Liveness.cfg`, `Storage_FullDevice_Liveness.cfg`.
- Stale-`localStorage` cross-process variant: `Storage_StaleLS_2h1e.cfg`, `Storage_StaleLS_2h1e_Inv246.cfg`, `Storage_StaleLS_Break7_NoHolderRowCheck.cfg`, `Storage_StaleLS_Break8_ClaimLeavesHolderRow.cfg`.
- Deliberate breaks (17 configs): `Storage_Break1_NoRemovedRow.cfg`, `Storage_Break4_TwoWriteReplace.cfg`, `Storage_Break5_ClaimWithoutLock.cfg`, `Storage_Break6_PartialRefusal.cfg`, `Storage_Break7_NoHolderRowCheck.cfg`, `Storage_Break8_ClaimLeavesHolderRow.cfg`, `Storage_Break9_ReopenTakesCopied.cfg`, `Storage_Break10_PruneWithOtherHolder.cfg`, `Storage_Break11_ClaimSkipsMirror.cfg`, `Storage_Break12_FullWithoutKeptLock.cfg`, `Storage_Break13_HideSkipsKey.cfg`, `Storage_Break14_DropNoRowCopy.cfg`, `Storage_Break15_PruneIgnoresKey.cfg`, `Storage_Break16_TakeBeforeEnd.cfg`, `Storage_Break17_DeleteMarkBeforeCopy.cfg`, `Storage_Break18_DropNewerContent.cfg`, `Storage_Break19_PruneWithOwnCopy.cfg`.

### `Delivery.tla` (Model B — Rules 1, 3, 6 + liveness)

Checks state transitions, pipelined delivery, idempotency, and quiescence with storage abstracted as one atomic infallible store:

- The four entry states and allowed transitions (`Inv3_Rule3`).
- Pipelined FIFO sending without waiting for answers (`Inv_ServerOrder`) and atomic claim.
- Server remembering `"yes"` only (repeated `"no"` may be judged again; the late-old-request race is excepted by name as documented under "Known and left" in `../contract.md`).
- Lost answers + request-timeout disconnect, place deleted, stored snapshots, undo-before-send, and liveness at rest (`NoDeadOpen /\ NoPending /\ NoConfirmed /\ NoWordInTwoPlaces`).

**Configurations:**
- Clean safety & liveness: `Delivery_2h2e.cfg`, `Delivery_3h2e.cfg`, `Delivery_2h3e.cfg` (larger), `Delivery_Liveness_2h2e.cfg`.
- Deliberate breaks (5 configs): `Delivery_Break2_AnyHolderSends.cfg`, `Delivery_Break3_RemoveBeforeAnswer.cfg`, `Delivery_Break3b_RemoveBeforeSnapshot.cfg`, `Delivery_Break7_UndoClaimed.cfg`, `Delivery_Break8_SameIdOnCorrection.cfg`.

### Stale-`localStorage` cross-process variant

HTML does not promise when another renderer process observes a `localStorage` write, while IndexedDB transactions are globally ordered. Allowing the old holder to read `copyKey`/`overMark` stale (while pre-`End` IndexedDB transactions still obey creation order) confirms:

1. **Why the DB holder row check stays:** under linearizable `localStorage`, `Storage_Break7_NoHolderRowCheck.cfg` and `Storage_Break8_ClaimLeavesHolderRow.cfg` do not fail because checking the key and starting the transaction are one synchronous step. Under `StaleLocalStorageMode`, both fail (`Storage_StaleLS_Break7_NoHolderRowCheck.cfg` in 10 steps / 5 s, `Storage_StaleLS_Break8_ClaimLeavesHolderRow.cfg` in 15 steps / 57 s). With the row check intact, every stale write after `holderRow[h]` has been stored is refused whole.
2. **Two millisecond-window races documented under "Known and left" in `../contract.md`:** slow-open resurrection when `holderRow[h]` was never stored yet (15 steps, `Storage_StaleLS_2h1e_Inv246.cfg` / `Storage_StaleLS_2h1e.cfg`), and a stale `Hide` overwriting a copy right after `ClaimTakeTx` read it (9 steps, `Storage_StaleLS_2h1e.cfg`).

### Liveness fairness assumptions

Once storage works (or stays full in `FullDeviceMode`), the network holds, and at least one window stays open (`envStable`):

- **`Delivery_Liveness_2h2e.cfg`:** weak fairness of `ReleaseLock` (OS/browser releases Web Locks of dead tabs), `AnswerTimeout` (finite request timer closes a stalled socket on silently lost answers), `Connect` (reconnect backoff restores the socket), `ClaimDead` (`navigator.locks` wakes living holders), `Send` / `ServerAccept|Refuse` / `ReceiveYes|No` (connected holder drains its FIFO queue), and `SnapshotStored` / `RemoveConfirmed` (snapshot writer persists confirmed state).
- **`Storage_FullDevice_Liveness.cfg` and `Storage_PlainHttp_Liveness.cfg`:** weak fairness of `ReleaseLock`, `WriteStartOne`/`WriteStartCoupled`/`WriteCommit` (and `WriteCommitSilent`/`WriteFail` for transactions already created by closed tabs), `OpenDbTx`, `ClaimMarkOver`/`ClaimTakeTx`/`ClaimCleanCopy`/`ClaimCleanMark`/`ClaimDeadId`, `ClaimInMemory`, and `Settle`.

## What the models leave out

Because these are bounded, split formal models, passing TLC does **not** prove the following:

- **Split models:** `Storage.tla` and `Delivery.tla` verify storage/claims and network/delivery separately; cross-cutting interactions between partial DB failure/mirrors and multi-step pipelined network retries are not jointly checked.
- **Storage & browser mechanics:** `QuotaExceededError` trimming, per-write retry decomposition (Rule 5), `localStorage` quota overflow on the copy or `"over"` mark, corrupt/unreadable rows (Rule 7), bulk document deletion (Rule 2), `beforeunload` prompts, `BroadcastChannel` ordering, multiple addresses sharing one DB, background-sender lifecycle, Yjs/CRDT merging, IME composition, and UI rendering.
- **Bounded scope:** verified exhaustively up to the bounds in the table below, not for unbounded holders, entries, or revisions.

## Verified model bounds and results

Recorded with TLC `v1.8.0` ("The Clarke release", `tla2tools.jar`) on OpenJDK 17.0.3:

| Model / Config | Bounds (holders, entries, slots, MaxRev) | What smaller bound cuts off | States generated | Distinct states | Depth | Time | Result |
|---|---|---|---:|---:|---:|---:|---|
| `Storage_2h1e.cfg` | 2h, 1e, MaxSlots=2, MaxRev=3 | >3 revs on one slot (e.g. >1 claim+refuse+correct chain on same slot) | 27,954,151 | 2,352,550 | 42 | 6m19s | **Complete, 0 errors** |
| `Storage_2h1e.cfg` (larger) | 2h, 1e, MaxSlots=2, MaxRev=4 | — | 93,657,377 | 9,734,147 | 24 | 20m | Stopped — no fault within these bounds |
| `Storage_3h1e.cfg` | 3h, 1e, MaxSlots=1, MaxRev=2 | 2nd slot (fork/2-row correction, checked in `2h1e`) & >2 revs/slot | 169,206,535 | 9,749,556 | 35 | 29m20s | **Complete, 0 errors** |
| `Storage_3h1e.cfg` (larger 1) | 3h, 1e, MaxSlots=1, MaxRev=3 | 2nd slot (fork/2-row correction) | 229,693,691 | 18,133,992 | 21 | 45m | Stopped — no fault within these bounds |
| `Storage_3h1e.cfg` (larger 2) | 3h, 1e, MaxSlots=2, MaxRev=3 | >3 revs/slot | 102,735,575 | 8,673,576 | 17 | 27m | Stopped — no fault within these bounds |
| `Storage_3h2e_TwoClosed.cfg` | 3h, 2e, MaxSlots=2, MaxRev=2, `twoClosed` | >2 revs/slot (2nd claim/correction after initial claim of closed entries) | 4,889,495 | 322,864 | 41 | 43s | **Complete, 0 errors** |
| `Storage_PlainHttp_2h1e.cfg` | 2h, 1e, MaxSlots=2, MaxRev=3, no locks | >3 revs/slot | 7,331,992 | 670,145 | 28 | 1m33s | **Complete, 0 errors** |
| `Storage_PlainHttp_Liveness.cfg` | 2h, 1e, MaxSlots=2, MaxRev=2 (+2 drain), no locks | >2 pre-stabilize revs/slot; covers two windows staying open + close/crash | 4,692,439 | 540,599 | 26 | 6m57s | **Complete, 0 errors** (safety + liveness) |
| `Storage_FullDevice_Liveness.cfg` | 3h, 2e, MaxSlots=2, MaxRev=3, `twoClosed`, full DB | DB never recovers; covers `ClaimInMemory` keeping dead lock + drain | 1,227 | 446 | 21 | 1s | **Complete, 0 errors** (safety + liveness) |
| `Delivery_2h2e.cfg` | 2h, 2e, pipelined FIFO, yes-only server, `Inv_ServerOrder` | >2 entries, >2 holders | 16,544,402 | 2,328,634 | 43 | 47s | **Complete, 0 errors** |
| `Delivery_3h2e.cfg` | 3h, 2e, pipelined FIFO, yes-only server, `Inv_ServerOrder` | >2 entries | 80,313,664 | 9,613,612 | 45 | 6m50s | **Complete, 0 errors** |
| `Delivery_Liveness_2h2e.cfg` | 2h, 2e, safety + temporal `Liveness`, `<=1` old wire tail | >1 simultaneous disconnected old socket tail | 34,689,651 | 5,910,060 | 45 | 14m59s | **Complete, 0 errors** (safety + liveness) |

**Deliberate breaks verified (every break failed TLC as expected, in 0–57 s):**
- **`Storage.tla` (15 linearizable-`localStorage` breaks):** `BreakNoRemovedRow` (Inv4, 7 steps, 1 s), `BreakTwoWriteReplace` (Inv1, 4 steps, 0 s), `BreakClaimWithoutLock` (Inv2, 2 steps, 0 s), `BreakPartialRefusal` (Inv1, 10 steps, 45 s), `BreakReopenTakesCopied` (Inv2, 7 steps, 1 s), `BreakPruneWithOtherHolder` (Inv4, 8 steps, 3 s), `BreakClaimSkipsMirror` (Inv1, 7 steps, 1 s), `BreakFullWithoutKeptLock` (Inv8, 7 steps, 0 s), `BreakHideSkipsKey` (Inv8, 10 steps, 5 s), `BreakDropNoRowCopy` (Inv1, 3 steps, 0 s), `BreakPruneIgnoresKey` (Inv4, 9 steps, 7 s), `BreakTakeBeforeEnd` (Inv1, 8 steps, 2 s), `BreakDeleteMarkBeforeCopy` (Inv1, 10 steps, 4 s), `BreakDropNewerContent` (Inv8, 9 steps, 2 s), `BreakPruneWithOwnCopy` (Inv4, 10 steps, 2 s).
- **`Storage.tla` (2 stale-`localStorage` breaks):** `Storage_StaleLS_Break7_NoHolderRowCheck.cfg` (Inv2, 10 steps, 5 s) and `Storage_StaleLS_Break8_ClaimLeavesHolderRow.cfg` (Inv2, 15 steps, 57 s).
- **`Delivery.tla` (5 breaks):** `BreakAnyHolderSends` (Inv2, 3 steps, 0 s), `BreakRemoveBeforeAnswer` (Inv1, 3 steps, 0 s), `BreakRemoveBeforeSnapshot` (Inv2/3, 5 steps, 0 s), `BreakUndoClaimed` (Inv2/3, 5 steps, 0 s), `BreakSameIdOnCorrection` (Inv2/3, 11 steps, 1 s).

## Running TLC manually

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

Run from the repository root, pointing `-metadir` at a temporary directory outside the repo so TLC never leaves `states/` artifacts in the working tree:

```sh
# Fast parse + deliberate-break sanity check (~1 s each; both must report an invariant violation)
METADIR="$(mktemp -d)"
java -XX:+UseParallelGC -Xmx2g -cp "$TLA2TOOLS_JAR" tlc2.TLC \
  -deadlock -noGenerateSpecTE -workers auto -metadir "$METADIR" \
  -config docs/specs/outbox/tla/Storage_Break5_ClaimWithoutLock.cfg \
  docs/specs/outbox/tla/Storage.tla
rm -rf "$METADIR"

METADIR="$(mktemp -d)"
java -XX:+UseParallelGC -Xmx2g -cp "$TLA2TOOLS_JAR" tlc2.TLC \
  -deadlock -noGenerateSpecTE -workers auto -metadir "$METADIR" \
  -config docs/specs/outbox/tla/Delivery_Break2_AnyHolderSends.cfg \
  docs/specs/outbox/tla/Delivery.tla
rm -rf "$METADIR"
```

Run the clean models after changing `docs/specs/outbox/contract.md`:

```sh
# Storage safety (~6 min for 2h1e; swap config for 3h1e, 3h2e_TwoClosed, PlainHttp_*, FullDevice_Liveness)
METADIR="$(mktemp -d)"
java -XX:+UseParallelGC -Xmx4g -cp "$TLA2TOOLS_JAR" tlc2.TLC \
  -deadlock -workers auto -metadir "$METADIR" \
  -config docs/specs/outbox/tla/Storage_2h1e.cfg \
  docs/specs/outbox/tla/Storage.tla
rm -rf "$METADIR"

# Delivery safety (~47 s for 2h2e, ~7 min for 3h2e) and liveness (~15 min for Liveness_2h2e)
METADIR="$(mktemp -d)"
java -XX:+UseParallelGC -Xmx4g -cp "$TLA2TOOLS_JAR" tlc2.TLC \
  -deadlock -workers auto -metadir "$METADIR" \
  -config docs/specs/outbox/tla/Delivery_2h2e.cfg \
  docs/specs/outbox/tla/Delivery.tla
rm -rf "$METADIR"

METADIR="$(mktemp -d)"
java -XX:+UseParallelGC -Xmx4g -cp "$TLA2TOOLS_JAR" tlc2.TLC \
  -deadlock -workers auto -metadir "$METADIR" \
  -config docs/specs/outbox/tla/Delivery_Liveness_2h2e.cfg \
  docs/specs/outbox/tla/Delivery.tla
rm -rf "$METADIR"
```

For larger exploratory runs (`Storage_2h2e.cfg`, `Delivery_2h3e.cfg`, or `Storage_3h1e.cfg` with higher bounds), add `-checkpoint 10` so a stopped run can be resumed with `-recover`:

```sh
METADIR="$(mktemp -d)"
java -XX:+UseParallelGC -Xmx4g -cp "$TLA2TOOLS_JAR" tlc2.TLC \
  -deadlock -workers auto -checkpoint 10 -metadir "$METADIR" \
  -config docs/specs/outbox/tla/Storage_2h2e.cfg \
  docs/specs/outbox/tla/Storage.tla
rm -rf "$METADIR"
```
