------------------------------ MODULE Storage -------------------------------
(***************************************************************************)
(* Model A: Holder and Storage (Rules 1, 2, 4, 5 of contract.md, 9th draft)*)
(*                                                                         *)
(* Draft 9 design:                                                         *)
(* - Each holder has a place in both stores:                               *)
(*     copyKey[h]   in localStorage (created at once on open, without the  *)
(*                  "over" mark), and                                      *)
(*     holderRow[h] in IndexedDB (written in the first tx that succeeds).  *)
(* - A copy is NEVER thrown away. From a copy, a change is taken unless    *)
(*   somebody else has changed that entry since.                           *)
(* - Before every write (in the same step as creating the IDB tx), before  *)
(*   every copy, and at Show, the holder checks copyKey[h] /\ ~overMark[h].*)
(*   Every write also checks holderRow[h] inside its tx once stored.       *)
(* - Three-step Claim:                                                     *)
(*   1. End   (ClaimMarkOver): sets overMark[src]=TRUE in localStorage.    *)
(*      From then on src starts no write and writes no copy; any tx src    *)
(*      created before is ordered before Take by IndexedDB creation order. *)
(*   2. Take  (ClaimTakeTx): in ONE IDB tx, takes src's now-final copy,    *)
(*      claims its entries, and deletes holderRow[src].                    *)
(*   3. Clean up: deletes mirror[src] & copyKey[src] FIRST (ClaimCleanCopy)*)
(*      and overMark[src] LAST (ClaimCleanMark). Any crash mid-claim is    *)
(*      finished idempotently by the next claimer.                         *)
(* - Reopen carries what NEVER left memory by CONTENT (leftVal[h][e]):     *)
(*   a new entry stays as-is; newer content (v=2) of an entry whose older  *)
(*   content (v=1) left becomes a new entry with a new id (v=1 may remain  *)
(*   as returned beside it). Works synchronously during Hide and Close     *)
(*   (new holder starts with copyKey, no row, and free lock).              *)
(* - Pruning (Rule 4): OpenDbTx deletes "removed" rows ONLY if the opener  *)
(*   has not written/copied anything itself yet AND is the only holder in  *)
(*   both stores (no other holderRow, copyKey, or overMark).               *)
(* - Full device: ClaimInMemory keeps the dead holder's lock and sends.    *)
(*                                                                         *)
(* IndexedDB assumption: readwrite transactions on "entries" execute in    *)
(* creation order. Because checking copyKey/\~overMark and starting a      *)
(* write tx happen in one synchronous step, any tx created by src before   *)
(* ClaimMarkOver executes before ClaimTakeTx and before any later prune.   *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
  Holders,                    \* Symmetry set of holders on one address
  NumEntries,                 \* User word tags 1..NumEntries
  MaxSlots,                   \* Entry id slots 1..MaxSlots (>= NumEntries; extra slot for fork/correction)
  MaxRev,                     \* Bound on revisions per slot
  InitMode,                   \* "empty" or "twoClosed" (2 closed holders + 1 opening)
  FullDeviceMode,             \* TRUE: DB writes fail for good; ClaimInMemory active
  PlainHttpMode,              \* TRUE: no Web Locks; opening claims everything
  StaleLocalStorageMode,      \* TRUE: old holder may see localStorage key/overMark stale
  AllowStabilize,             \* TRUE only in liveness configs
  \* --- Deliberate breaks (all FALSE for Draft 9; each must fail TLC) ---
  BreakNoRemovedRow,          \* Removal deletes row instead of writing "removed"
  BreakTwoWriteReplace,       \* Refusal splits into remove write + put write
  BreakClaimWithoutLock,      \* Claim ignores the old holder's lock (HTTPS mode)
  BreakPartialRefusal,        \* CAS refuses rows one by one instead of whole write
  BreakNoHolderRowCheck,      \* Write does not check holderRow[h] inside its tx
  BreakClaimLeavesHolderRow,  \* Claim does not delete old holder's holderRow
  BreakReopenTakesCopied,     \* Reopen on refusal takes all dirty, even copied
  BreakPruneWithOtherHolder,  \* Open deletes "removed" rows while other holderRow exists
  BreakClaimSkipsMirror,      \* Claim takes DB rows without reading copy first
  BreakFullWithoutKeptLock,   \* Full-device ClaimInMemory does not keep dead lock
  BreakHideSkipsKey,          \* Hide writes copy & marks copied without checking copyKey/overMark
  BreakDropNoRowCopy,         \* Claim throws away a copy whose holder has no holderRow
  BreakPruneIgnoresKey,       \* Open deletes "removed" rows even if another copyKey/overMark exists
  BreakTakeBeforeEnd,         \* Claim runs Take before marking old holder as over
  BreakDeleteMarkBeforeCopy,  \* Claim deletes overMark before deleting copy and key
  BreakDropNewerContent,      \* Reopen drops newer content v=2 because its entry left at v=1
  BreakPruneWithOwnCopy       \* Open deletes "removed" rows even when opener already has a copy

WordTags   == 1..NumEntries
Entries    == 1..MaxSlots
NoHolder   == "NONE"
DeadHolder == "DEAD"
NoEntry    == [kind |-> "none"]
NoOp     == [op |-> "none"]
NoTx     == [active |-> FALSE]

AbsentRow ==
  [kind |-> "absent", state |-> "absent", holder |-> NoHolder,
   lastBy |-> NoHolder, wordTag |-> 0, val |-> 0, rev |-> 0, priorVal |-> 0]
LiveRow(s, h, lb, wt, v, r, pv) ==
  [kind |-> "live", state |-> s, holder |-> h,
   lastBy |-> lb, wordTag |-> wt, val |-> v, rev |-> r, priorVal |-> pv]
RemovedRow(lb, r) ==
  [kind |-> "removed", state |-> "removed", holder |-> NoHolder,
   lastBy |-> lb, wordTag |-> 0, val |-> 0, rev |-> r, priorVal |-> 0]
PutOp(s, h, wt, v, r, pv) ==
  [op |-> "put", state |-> s, holder |-> h,
   wordTag |-> wt, val |-> v, rev |-> r, priorVal |-> pv]
RemoveOp(r) ==
  [op |-> "remove", state |-> "removed", holder |-> NoHolder,
   wordTag |-> 0, val |-> 0, rev |-> r, priorVal |-> 0]

EmptyMem     == [e \in Entries |-> NoEntry]
EmptyDirty   == [e \in Entries |-> NoOp]
ZeroLeftVal  == [e \in Entries |-> 0]

\* --- System state (holders, locks, holderRow, copyKey, overMark, DB, copy) ---
VARIABLES
  hState,       \* Per holder: "visible", "hidden", or "gone"
  lockHeld,     \* Per holder: TRUE while its Web Lock is held
  needLock,     \* Per holder: TRUE after Hide-reopen while waiting to acquire lock
  keptLocks,    \* Per holder: dead holders' locks kept in FullDeviceMode
  holderRow,    \* Per holder: TRUE while its row exists in the database
  hasStoredRow, \* Per holder: TRUE once this holder has stored its row in DB
  copyKey,      \* Per holder: TRUE while its key exists in localStorage
  overMark,     \* Per holder: TRUE once End marks this holder as over in localStorage
  srcTaken,     \* Per holder: TRUE once Take committed for this holder (ready for Clean up)
  leftVal,      \* Per holder, per slot: highest val (0..2) that ever left h's memory
  mem,          \* Per holder: own entries and returned entries in memory
  dirty,        \* Per holder: dirty set waiting for DB
  coupled,      \* Per holder: TRUE while a 2-row write (correction) stays coupled
  tx,           \* Per holder: at most one in-flight DB write transaction
  db,           \* Database store: absent, live, or "removed" row per slot
  mirror,       \* Per holder: one localStorage copy written at hide/close
  revClock,     \* Per slot: monotonic revision counter (up to MaxRev)
  splitRep      \* Only used when BreakTwoWriteReplace=TRUE (0 otherwise)

\* --- Check-only facts (stand apart from system state; never guard actions) ---
VARIABLES
  durableWord,    \* Per wordTag: highest words stored in DB or copied while key valid
  settled,        \* Per wordTag: words accepted and kept by the server
  discarded,      \* Per wordTag: TRUE once the person threw the words away
  everRemoved,    \* Per slot: TRUE once a removal reached the DB
  superseded,     \* Per holder: slots claimed away by another holder since h owned them
  bothStoredErr,  \* TRUE if two holders' changes were both stored (or stole a lock)
  droppedPendErr, \* TRUE if a living holder's in-memory pending edit was silently dropped
  envStable       \* TRUE once stabilized (liveness configs only)

checkVars == <<durableWord, settled, discarded, everRemoved, superseded,
               bothStoredErr, droppedPendErr, envStable>>
vars      == <<hState, lockHeld, needLock, keptLocks, holderRow, hasStoredRow,
               copyKey, overMark, srcTaken, leftVal, mem, dirty, coupled, tx,
               db, mirror, revClock, splitRep,
               durableWord, settled, discarded, everRemoved, superseded,
               bothStoredErr, droppedPendErr, envStable>>

-----------------------------------------------------------------------------
(* Helpers *)

Active(h)    == hState[h] \in {"visible", "hidden"}
KeyValid(h)  == copyKey[h] /\ ~overMark[h]
HasDirty(h)  == \E e \in Entries : dirty[h][e] /= NoOp
HasMirror(h) == \E e \in Entries : mirror[h][e] /= NoOp
HasLeft(h)   == \E e \in Entries : leftVal[h][e] > 0

RowCasOk(cur, op, writerH) ==
  IF op = NoOp THEN TRUE
  ELSE IF cur.kind = "absent" THEN TRUE
  ELSE IF cur.lastBy /= writerH THEN FALSE
  ELSE IF cur.kind = "removed" THEN (op.op = "remove" /\ op.rev <= cur.rev)
  ELSE TRUE

RowCheckOk(curHR, hasRow, writerH) ==
  BreakNoHolderRowCheck \/ ~hasRow \/ curHR[writerH]

WholeWriteOk(curDb, curHR, hasRow, ops, writerH) ==
  /\ RowCheckOk(curHR, hasRow, writerH)
  /\ \A e \in Entries : RowCasOk(curDb[e], ops[e], writerH)

ApplyOp(cur, op, writerH) ==
  IF op = NoOp THEN cur
  ELSE IF ~RowCasOk(cur, op, writerH) THEN cur
  ELSE IF cur.kind /= "absent" /\ cur.rev >= op.rev THEN cur
  ELSE IF op.op = "put" THEN
    LiveRow(op.state, op.holder, writerH, op.wordTag, op.val, op.rev, op.priorVal)
  ELSE IF BreakNoRemovedRow THEN AbsentRow ELSE RemovedRow(writerH, op.rev)

ApplyBatch(curDb, curHR, hasRow, ops, writerH) ==
  IF ~RowCheckOk(curHR, hasRow, writerH) THEN curDb
  ELSE IF ~BreakPartialRefusal /\ ~WholeWriteOk(curDb, curHR, hasRow, ops, writerH) THEN curDb
  ELSE [e \in Entries |-> ApplyOp(curDb[e], ops[e], writerH)]

OpWritesRow(curDb, curHR, hasRow, ops, e, writerH) ==
  /\ ops[e] /= NoOp
  /\ RowCheckOk(curHR, hasRow, writerH)
  /\ (BreakPartialRefusal \/ WholeWriteOk(curDb, curHR, hasRow, ops, writerH))
  /\ RowCasOk(curDb[e], ops[e], writerH)
  /\ (curDb[e].kind = "absent" \/ ops[e].rev > curDb[e].rev)

ApplyCopyBatch(curDb, ops, src) ==
  [e \in Entries |-> ApplyOp(curDb[e], ops[e], src)]

CopyWritesRow(curDb, ops, e, src) ==
  /\ ops[e] /= NoOp
  /\ RowCasOk(curDb[e], ops[e], src)
  /\ (curDb[e].kind = "absent" \/ ops[e].rev > curDb[e].rev)

\* Effective device view of slot e: DB plus any unabsorbed copy whose copyKey
\* is still present (Rule 2: a copy is never thrown away).
EffectiveRow(e) ==
  LET writerOf(h) == IF mirror[h][e] /= NoOp /\ mirror[h][e].holder = DeadHolder THEN DeadHolder ELSE h
      hs == {h \in Holders :
               mirror[h][e] /= NoOp
               /\ (copyKey[h] \/ mirror[h][e].holder = DeadHolder)
               /\ (~BreakDropNoRowCopy \/ holderRow[h] \/ mirror[h][e].holder = DeadHolder)
               /\ RowCasOk(db[e], mirror[h][e], writerOf(h))
               /\ (db[e].kind = "absent" \/ mirror[h][e].rev > db[e].rev)}
  IN IF hs = {} THEN db[e]
     ELSE LET maxR == CHOOSE r \in {mirror[h][e].rev : h \in hs} :
                        \A h \in hs : r >= mirror[h][e].rev
              best == CHOOSE h \in hs : mirror[h][e].rev = maxR
          IN ApplyOp(db[e], mirror[best][e], writerOf(best))

VisibleTo(h, row) ==
  IF row.kind /= "live" THEN NoEntry
  ELSE IF row.holder = h \/ row.state = "returned" THEN row
  ELSE NoEntry

MergeMem(h, curDb) ==
  [e \in Entries |->
    LET d == dirty[h][e]  r == curDb[e]
    IN IF d /= NoOp THEN
         IF r.kind /= "absent" /\ (r.rev > d.rev \/ r.kind = "removed" \/ r.lastBy /= h)
         THEN VisibleTo(h, r)
         ELSE IF d.op = "put" THEN LiveRow(d.state, d.holder, h, d.wordTag, d.val, d.rev, d.priorVal)
         ELSE NoEntry
       ELSE IF FullDeviceMode /\ mem[h][e] /= NoEntry /\ mem[h][e].holder = h
            THEN mem[h][e]
            ELSE VisibleTo(h, r)]

MergeDirty(h, curDb) ==
  [e \in Entries |->
    LET d == dirty[h][e]  r == curDb[e]
    IN IF d /= NoOp /\ r.kind /= "absent"
          /\ (r.rev > d.rev \/ r.kind = "removed" \/ r.lastBy /= h)
       THEN NoOp ELSE d]

UpdateLeftValFromOps(curLV, ops) ==
  [e \in Entries |->
    IF ops[e] = NoOp THEN curLV[e]
    ELSE IF ops[e].op = "put" THEN
      IF ops[e].val > curLV[e] THEN ops[e].val ELSE curLV[e]
    ELSE IF curLV[e] = 0 THEN 1 ELSE curLV[e]]

UpdateLeftValWritten(curLV, ops, writtenSet) ==
  [e \in Entries |->
    IF e \notin writtenSet \/ ops[e] = NoOp THEN curLV[e]
    ELSE IF ops[e].op = "put" THEN
      IF ops[e].val > curLV[e] THEN ops[e].val ELSE curLV[e]
    ELSE IF curLV[e] = 0 THEN 1 ELSE curLV[e]]

UpdateDurable(curDur, curDb, curHR, hasRow, ops, writerH, mode, curDirty) ==
  [wt \in WordTags |->
    LET vals == {ops[e].val : e \in {k \in Entries :
                   ops[k] /= NoOp /\ ops[k].op = "put" /\ ops[k].wordTag = wt
                   /\ (mode = "copy"
                       \/ (mode = "db" /\ OpWritesRow(curDb, curHR, hasRow, ops, k, writerH))
                       \/ (mode = "claimCopy" /\ CopyWritesRow(curDb, ops, k, writerH)))
                   /\ ~(mode = "db" /\ (
                          (curDirty[k] /= NoOp /\ curDirty[k].rev > ops[k].rev
                           /\ curDirty[k].op = "put" /\ curDirty[k].state = "returned")
                       \/ (mirror[writerH][k] /= NoOp /\ mirror[writerH][k].rev > ops[k].rev
                           /\ mirror[writerH][k].op = "put" /\ mirror[writerH][k].state = "returned")))}}
    IN IF vals = {} THEN curDur[wt]
       ELSE LET m == CHOOSE v \in vals : \A u \in vals : v >= u
            IN IF m > curDur[wt] THEN m ELSE curDur[wt]]

UpdateEverRem(curRem, curDb, curHR, hasRow, ops, writerH, isClaimCopy) ==
  [e \in Entries |->
    curRem[e] \/ (ops[e] /= NoOp /\ ops[e].op = "remove"
                  /\ (IF isClaimCopy THEN CopyWritesRow(curDb, ops, e, writerH)
                      ELSE OpWritesRow(curDb, curHR, hasRow, ops, e, writerH)))]

StoredConflict(curDb, curHR, hasRow, ops, writerH) ==
  \E e \in Entries :
    OpWritesRow(curDb, curHR, hasRow, ops, e, writerH)
    /\ (e \in superseded[writerH]
        \/ (hasRow /\ ~curHR[writerH])
        \/ curDb[e].kind = "removed"
        \/ (curDb[e].kind = "live" /\ curDb[e].lastBy /= NoHolder /\ curDb[e].lastBy /= writerH))

CopyConflict(curDb, ops, src) ==
  \E e \in Entries :
    CopyWritesRow(curDb, ops, e, src)
    /\ (curDb[e].kind = "removed"
        \/ (curDb[e].kind = "live" /\ curDb[e].lastBy /= NoHolder /\ curDb[e].lastBy /= src))

MergeMirror(curM, nd) ==
  [e \in Entries |->
     IF nd[e] /= NoOp THEN nd[e]
     ELSE IF curM[e] /= NoOp /\ curM[e].holder = DeadHolder THEN curM[e]
     ELSE NoOp]

\* Rule 5 & 2 (Draft 9): while hidden, every change renews the copy ONLY while
\* copyKey[h] is present and NOT marked over.
WriteLocal1(h, e, op, memRow) ==
  LET nd == [dirty[h] EXCEPT ![e] = op]
  IN /\ mem'   = [mem EXCEPT ![h][e] = memRow]
     /\ dirty' = [dirty EXCEPT ![h] = nd]
     /\ IF hState[h] = "hidden" /\ (BreakHideSkipsKey \/ KeyValid(h))
        THEN /\ mirror' = [mirror EXCEPT ![h] = MergeMirror(mirror[h], nd)]
             /\ leftVal' = [leftVal EXCEPT ![h] = UpdateLeftValFromOps(leftVal[h], nd)]
             /\ durableWord' = IF KeyValid(h)
                               THEN UpdateDurable(durableWord, db, holderRow, hasStoredRow[h], nd, h, "copy", nd)
                               ELSE durableWord
        ELSE UNCHANGED <<mirror, leftVal, durableWord>>

DroppedPending(h, newMem) ==
  Active(h) /\ KeyValid(h) /\ (~hasStoredRow[h] \/ holderRow[h]) /\ lockHeld[h] /\
  \E e \in Entries :
    mem[h][e] /= NoEntry /\ mem[h][e].state = "pending" /\ mem[h][e].holder = h
    /\ (newMem[e] = NoEntry \/ newMem[e].state /= "pending")

\* When a living page reopens because its holder is over, every pending content
\* (wt, v) in memory must remain in memory (possibly under a new forked slot)
\* or already be held/settled/discarded on the device/server.
LostPendingOnReopen(h, newMem) ==
  \E e \in Entries :
    mem[h][e] /= NoEntry /\ mem[h][e].state = "pending" /\ mem[h][e].holder = h
    /\ LET wt == mem[h][e].wordTag  v == mem[h][e].val
       IN /\ ~(\E k \in Entries : newMem[k] /= NoEntry /\ newMem[k].state = "pending"
                                  /\ newMem[k].wordTag = wt /\ newMem[k].val >= v)
          /\ ~(\E k \in Entries : EffectiveRow(k).kind = "live"
                                  /\ EffectiveRow(k).wordTag = wt
                                  /\ EffectiveRow(k).val >= v)
          /\ settled[wt] < v
          /\ ~discarded[wt]

\* Rule 2 (Draft 9): Page learns its holder is over -> opens address anew.
\* What never left memory goes BY CONTENT:
\* - keepSame: entries that never left memory at all (leftVal[h][e] = 0), kept as-is.
\* - forkSet:  entries whose older content left (leftVal > 0) but have newer put
\*             content (val > leftVal); moved into a NEW entry slot with a NEW id!
\*             (Under BreakDropNewerContent=TRUE, forkSet is dropped.)
\* - Under BreakReopenTakesCopied=TRUE, all dirty entries are kept as-is.
\* Note: If old h still has an unclaimed copy/mark/row in localStorage/DB and
\* nothing needs to be carried, old h cleanly releases ("gone") so claim finishes
\* its End/Take/CleanUp before h reuses its slot via OpenHolder.
ReopenHolder(h, newHState) ==
  LET keepSame == {e \in Entries :
                     dirty[h][e] /= NoOp
                     /\ (BreakReopenTakesCopied \/ leftVal[h][e] = 0)}
      forkSet  == IF BreakDropNewerContent \/ BreakReopenTakesCopied THEN {}
                  ELSE {e \in Entries :
                          dirty[h][e] /= NoOp /\ dirty[h][e].op = "put"
                          /\ leftVal[h][e] > 0 /\ dirty[h][e].val > leftVal[h][e]}
      freeSlots == {k \in Entries : revClock[k] = 0 /\ k \notin keepSame}
      hasFork   == forkSet /= {}
      forkSrc   == IF hasFork THEN CHOOSE e \in forkSet : TRUE ELSE 1
      forkDst   == IF hasFork /\ freeSlots /= {} THEN CHOOSE k \in freeSlots : TRUE ELSE 0
      \* Require a free slot whenever a fork happens (model bound).
      canFork   == ~hasFork \/ (freeSlots /= {})
      keptDirty == [e \in Entries |->
                      IF e \in keepSame THEN dirty[h][e]
                      ELSE IF hasFork /\ e = forkDst THEN
                        PutOp(dirty[h][forkSrc].state, h, dirty[h][forkSrc].wordTag,
                              dirty[h][forkSrc].val, 1, 0)
                      ELSE NoOp]
      keptMem   == [e \in Entries |->
                      IF keptDirty[e] /= NoOp THEN
                        IF keptDirty[e].op = "put"
                        THEN LiveRow(keptDirty[e].state, h, h, keptDirty[e].wordTag,
                                     keptDirty[e].val, keptDirty[e].rev, keptDirty[e].priorVal)
                        ELSE NoEntry
                      ELSE IF db[e].kind = "live" /\ db[e].state = "returned"
                           THEN db[e] ELSE NoEntry]
      carryAny  == (keepSame /= {}) \/ hasFork
      reopenConflict == BreakReopenTakesCopied /\ (\E e \in keepSame : e \in superseded[h])
      isEndOrHide == newHState \in {"hidden", "gone"}
      oldStillPending == (copyKey[h] /\ HasMirror(h)) \/ holderRow[h] \/ overMark[h]
  IN /\ canFork
     /\ IF newHState = "gone" /\ ~carryAny THEN
          \* Page is closing with nothing new to carry; leave any old holder state
          \* untouched for the claimer to finish cleaning up.
          /\ hState'       = [hState EXCEPT ![h] = "gone"]
          /\ lockHeld'     = [lockHeld EXCEPT ![h] = FALSE]
          /\ needLock'     = [needLock EXCEPT ![h] = FALSE]
          /\ leftVal'      = [leftVal EXCEPT ![h] = ZeroLeftVal]
          /\ mem'          = [mem EXCEPT ![h] = EmptyMem]
          /\ dirty'        = [dirty EXCEPT ![h] = EmptyDirty]
          /\ coupled'      = [coupled EXCEPT ![h] = FALSE]
          /\ tx'           = [tx EXCEPT ![h] = NoTx]
          /\ splitRep'     = [splitRep EXCEPT ![h] = [e \in Entries |-> 0]]
          /\ UNCHANGED <<keptLocks, holderRow, hasStoredRow, copyKey, overMark, srcTaken,
                         db, mirror, revClock, durableWord, settled, discarded,
                         everRemoved, superseded, bothStoredErr, droppedPendErr, envStable>>
        ELSE
          LET newMirror == [e \in Entries |->
                              IF isEndOrHide /\ keptDirty[e] /= NoOp THEN keptDirty[e]
                              ELSE IF mirror[h][e] /= NoOp /\ (copyKey[h] \/ mirror[h][e].holder = DeadHolder) THEN
                                IF mirror[h][e].op = "put" /\ mirror[h][e].holder \in {h, NoHolder}
                                THEN [mirror[h][e] EXCEPT !.holder = DeadHolder]
                                ELSE mirror[h][e]
                              ELSE NoOp]
              newDb == [e \in Entries |->
                          IF db[e].kind = "live" /\ db[e].holder = h
                          THEN [db[e] EXCEPT !.holder = DeadHolder, !.lastBy = DeadHolder]
                          ELSE db[e]]
              newRev == IF hasFork /\ forkDst > 0
                        THEN [revClock EXCEPT ![forkDst] = 1] ELSE revClock
          IN /\ hState'       = [hState EXCEPT ![h] = newHState]
             /\ holderRow'    = [holderRow EXCEPT ![h] = FALSE]
             /\ hasStoredRow' = [hasStoredRow EXCEPT ![h] = FALSE]
             /\ copyKey'      = [copyKey EXCEPT ![h] = TRUE]
             /\ overMark'     = [overMark EXCEPT ![h] = FALSE]
             /\ srcTaken'     = [srcTaken EXCEPT ![h] = FALSE]
             /\ lockHeld'     = [lockHeld EXCEPT ![h] = IF isEndOrHide THEN FALSE ELSE ~PlainHttpMode]
             /\ needLock'     = [needLock EXCEPT ![h] = (newHState = "hidden" /\ ~PlainHttpMode)]
             /\ leftVal'      = [leftVal EXCEPT ![h] =
                                   IF newHState = "hidden" THEN UpdateLeftValFromOps(ZeroLeftVal, keptDirty)
                                   ELSE ZeroLeftVal]
             /\ mem'          = [mem EXCEPT ![h] = IF newHState = "gone" THEN EmptyMem ELSE keptMem]
             /\ dirty'        = [dirty EXCEPT ![h] = IF newHState = "gone" THEN EmptyDirty ELSE keptDirty]
             /\ coupled'      = [coupled EXCEPT ![h] = FALSE]
             /\ db'           = newDb
             /\ mirror'       = [mirror EXCEPT ![h] = newMirror]
             /\ tx'           = [tx EXCEPT ![h] = NoTx]
             /\ revClock'     = newRev
             /\ splitRep'     = [splitRep EXCEPT ![h] = [e \in Entries |-> 0]]
             /\ durableWord'  = IF isEndOrHide /\ carryAny
                                THEN UpdateDurable(durableWord, newDb, holderRow, FALSE, keptDirty, h, "copy", keptDirty)
                                ELSE durableWord
             /\ superseded'   = [superseded EXCEPT ![h] = {}]
             /\ bothStoredErr' = (bothStoredErr \/ reopenConflict)
             /\ droppedPendErr' = (droppedPendErr \/ (newHState /= "gone" /\ LostPendingOnReopen(h, keptMem)))
             /\ UNCHANGED <<keptLocks, settled, discarded, everRemoved, envStable>>

-----------------------------------------------------------------------------
(* Initial State — "empty" or "twoClosed" (3 holders, 2 closed left entries) *)

H1 == CHOOSE h \in Holders : TRUE
H2 == CHOOSE h \in Holders \ {H1} : TRUE
H3 == IF Cardinality(Holders) >= 3
      THEN CHOOSE h \in Holders \ {H1, H2} : TRUE
      ELSE H2

Init ==
  IF InitMode = "twoClosed" /\ Cardinality(Holders) = 3 /\ NumEntries = 2 THEN
    \* H1 closed leaving e1 in DB (with row+key); H2 closed leaving e2 ONLY in
    \* copy (key only, no row — slow/full DB at open!); H3 is opening (key only).
    /\ hState         = [h \in Holders |-> IF h = H3 THEN "visible" ELSE "gone"]
    /\ lockHeld       = [h \in Holders |-> TRUE]
    /\ needLock       = [h \in Holders |-> FALSE]
    /\ keptLocks      = [h \in Holders |-> {}]
    /\ holderRow      = [h \in Holders |-> IF h = H1 THEN TRUE ELSE FALSE]
    /\ hasStoredRow   = [h \in Holders |-> IF h = H1 THEN TRUE ELSE FALSE]
    /\ copyKey        = [h \in Holders |-> TRUE]
    /\ overMark       = [h \in Holders |-> FALSE]
    /\ srcTaken       = [h \in Holders |-> FALSE]
    /\ leftVal        = [h \in Holders |-> ZeroLeftVal]
    /\ mem            = [h \in Holders |-> EmptyMem]
    /\ dirty          = [h \in Holders |-> EmptyDirty]
    /\ coupled        = [h \in Holders |-> FALSE]
    /\ tx             = [h \in Holders |-> NoTx]
    /\ db             = [e \in Entries |->
                           IF e = 1 THEN LiveRow("pending", H1, H1, 1, 1, 1, 0)
                           ELSE AbsentRow]
    /\ mirror         = [h \in Holders |->
                           IF h = H2 THEN [e \in Entries |->
                                             IF e = 2 THEN PutOp("pending", H2, 2, 1, 1, 0)
                                             ELSE NoOp]
                           ELSE EmptyDirty]
    /\ revClock       = [e \in Entries |-> IF e <= 2 THEN 1 ELSE 0]
    /\ splitRep       = [h \in Holders |-> [e \in Entries |-> 0]]
    /\ durableWord    = [wt \in WordTags |-> 1]
    /\ settled        = [wt \in WordTags |-> 0]
    /\ discarded      = [wt \in WordTags |-> FALSE]
    /\ everRemoved    = [e \in Entries |-> FALSE]
    /\ superseded     = [h \in Holders |-> {}]
    /\ bothStoredErr  = FALSE
    /\ droppedPendErr = FALSE
    /\ envStable      = FALSE
  ELSE
    \* Holders start freshly opened with copyKey=TRUE and NO holderRow yet
    \* (models slow or full DB at opening; OpenDbTx or first write stores row).
    /\ hState         = [h \in Holders |-> "visible"]
    /\ lockHeld       = [h \in Holders |-> ~PlainHttpMode]
    /\ needLock       = [h \in Holders |-> FALSE]
    /\ keptLocks      = [h \in Holders |-> {}]
    /\ holderRow      = [h \in Holders |-> FALSE]
    /\ hasStoredRow   = [h \in Holders |-> FALSE]
    /\ copyKey        = [h \in Holders |-> TRUE]
    /\ overMark       = [h \in Holders |-> FALSE]
    /\ srcTaken       = [h \in Holders |-> FALSE]
    /\ leftVal        = [h \in Holders |-> ZeroLeftVal]
    /\ mem            = [h \in Holders |-> EmptyMem]
    /\ dirty          = [h \in Holders |-> EmptyDirty]
    /\ coupled        = [h \in Holders |-> FALSE]
    /\ tx             = [h \in Holders |-> NoTx]
    /\ db             = [e \in Entries |-> AbsentRow]
    /\ mirror         = [h \in Holders |-> EmptyDirty]
    /\ revClock       = [e \in Entries |-> 0]
    /\ splitRep       = [h \in Holders |-> [e \in Entries |-> 0]]
    /\ durableWord    = [wt \in WordTags |-> 0]
    /\ settled        = [wt \in WordTags |-> 0]
    /\ discarded      = [wt \in WordTags |-> FALSE]
    /\ everRemoved    = [e \in Entries |-> FALSE]
    /\ superseded     = [h \in Holders |-> {}]
    /\ bothStoredErr  = FALSE
    /\ droppedPendErr = FALSE
    /\ envStable      = FALSE

-----------------------------------------------------------------------------
(* Entry Actions — Rules 1, 2, 3, 5 *)

TypeNew(h, e) ==
  /\ ~envStable /\ hState[h] = "visible" /\ e \in WordTags
  /\ revClock[e] = 0 /\ revClock[e] < MaxRev
  /\ revClock' = [revClock EXCEPT ![e] = 1]
  /\ WriteLocal1(h, e, PutOp("open", h, e, 1, 1, 0), LiveRow("open", h, h, e, 1, 1, 0))
  /\ UNCHANGED <<hState, lockHeld, needLock, keptLocks, holderRow, hasStoredRow,
                 copyKey, overMark, srcTaken, coupled, tx, db, splitRep, settled,
                 discarded, everRemoved, superseded, bothStoredErr, droppedPendErr,
                 envStable>>

TypeEdit(h, e) ==
  /\ ~envStable /\ hState[h] = "visible" /\ mem[h][e] /= NoEntry /\ mem[h][e].state = "open"
  /\ mem[h][e].holder = h /\ mem[h][e].val = 1 /\ revClock[e] < MaxRev
  /\ LET r == revClock[e] + 1  wt == mem[h][e].wordTag  pv == mem[h][e].priorVal
     IN /\ revClock' = [revClock EXCEPT ![e] = r]
        /\ WriteLocal1(h, e, PutOp("open", h, wt, 2, r, pv), LiveRow("open", h, h, wt, 2, r, pv))
        /\ UNCHANGED <<hState, lockHeld, needLock, keptLocks, holderRow, hasStoredRow,
                       copyKey, overMark, srcTaken, coupled, tx, db, splitRep,
                       settled, discarded, everRemoved, superseded, bothStoredErr,
                       droppedPendErr, envStable>>

Commit(h, e) ==
  /\ ~envStable /\ hState[h] = "visible" /\ revClock[e] < MaxRev
  /\ IF revClock[e] = 0 THEN
       /\ e \in WordTags
       /\ revClock' = [revClock EXCEPT ![e] = 1]
       /\ WriteLocal1(h, e, PutOp("pending", h, e, 1, 1, 0), LiveRow("pending", h, h, e, 1, 1, 0))
       /\ UNCHANGED coupled
     ELSE
       /\ mem[h][e] /= NoEntry /\ mem[h][e].state = "open" /\ mem[h][e].holder = h
       /\ IF mem[h][e].priorVal = 0 THEN
            LET r == revClock[e] + 1  wt == mem[h][e].wordTag  v == mem[h][e].val
            IN /\ revClock' = [revClock EXCEPT ![e] = r]
               /\ WriteLocal1(h, e, PutOp("pending", h, wt, v, r, 0), LiveRow("pending", h, h, wt, v, r, 0))
               /\ UNCHANGED coupled
          ELSE
            LET freeSlots == {k \in Entries : revClock[k] = 0}
            IN /\ freeSlots /= {}
               /\ LET newE == CHOOSE k \in freeSlots : TRUE
                      rOld == revClock[e] + 1
                      wt   == mem[h][e].wordTag
                      nd   == [dirty[h] EXCEPT ![e] = RemoveOp(rOld),
                                               ![newE] = PutOp("pending", h, wt, 2, 1, 0)]
                  IN /\ revClock' = [revClock EXCEPT ![e] = rOld, ![newE] = 1]
                     /\ mem' = [mem EXCEPT ![h][e] = NoEntry,
                                           ![h][newE] = LiveRow("pending", h, h, wt, 2, 1, 0)]
                     /\ dirty' = [dirty EXCEPT ![h] = nd]
                     /\ coupled' = [coupled EXCEPT ![h] = TRUE]
                     /\ UNCHANGED <<mirror, leftVal, durableWord>>
  /\ UNCHANGED <<hState, lockHeld, needLock, keptLocks, holderRow, hasStoredRow,
                 copyKey, overMark, srcTaken, tx, db, splitRep, settled, discarded,
                 everRemoved, superseded, bothStoredErr, droppedPendErr, envStable>>

Cancel(h, e) ==
  /\ ~envStable /\ hState[h] = "visible" /\ mem[h][e] /= NoEntry /\ mem[h][e].state = "open"
  /\ mem[h][e].holder = h /\ revClock[e] < MaxRev
  /\ LET r == revClock[e] + 1  wt == mem[h][e].wordTag  pv == mem[h][e].priorVal
     IN /\ revClock' = [revClock EXCEPT ![e] = r]
        /\ IF pv = 0 THEN
             /\ WriteLocal1(h, e, RemoveOp(r), NoEntry)
             /\ discarded' = [discarded EXCEPT ![wt] = TRUE]
           ELSE
             /\ WriteLocal1(h, e, PutOp("returned", NoHolder, wt, pv, r, 0),
                            LiveRow("returned", NoHolder, h, wt, pv, r, 0))
             /\ durableWord' = [durableWord EXCEPT ![wt] =
                                  IF durableWord[wt] > pv THEN pv ELSE durableWord[wt]]
             /\ UNCHANGED discarded
        /\ UNCHANGED <<hState, lockHeld, needLock, keptLocks, holderRow, hasStoredRow,
                       copyKey, overMark, srcTaken, coupled, tx, db, splitRep,
                       settled, everRemoved, superseded, bothStoredErr,
                       droppedPendErr, envStable>>

Settle(h, e) ==
  /\ Active(h) /\ mem[h][e] /= NoEntry /\ mem[h][e].state = "pending"
  /\ mem[h][e].holder = h /\ revClock[e] < (IF envStable THEN MaxRev + 2 ELSE MaxRev)
  /\ LET r == revClock[e] + 1  wt == mem[h][e].wordTag  v == mem[h][e].val
     IN /\ revClock' = [revClock EXCEPT ![e] = r]
        /\ settled'  = [settled EXCEPT ![wt] = IF v > settled[wt] THEN v ELSE settled[wt]]
        /\ WriteLocal1(h, e, RemoveOp(r), NoEntry)
        /\ UNCHANGED <<hState, lockHeld, needLock, keptLocks, holderRow, hasStoredRow,
                       copyKey, overMark, srcTaken, coupled, tx, db, splitRep,
                       discarded, everRemoved, superseded, bothStoredErr,
                       droppedPendErr, envStable>>

Refuse(h, e) ==
  /\ ~envStable /\ ~FullDeviceMode
  /\ Active(h) /\ mem[h][e] /= NoEntry /\ mem[h][e].state = "pending"
  /\ mem[h][e].holder = h /\ revClock[e] < MaxRev
  /\ LET r == revClock[e] + 1  wt == mem[h][e].wordTag  v == mem[h][e].val
     IN /\ revClock' = [revClock EXCEPT ![e] = r]
        /\ IF BreakTwoWriteReplace THEN
             /\ WriteLocal1(h, e, RemoveOp(r), NoEntry)
             /\ splitRep' = [splitRep EXCEPT ![h][e] = v]
           ELSE
             /\ WriteLocal1(h, e, PutOp("returned", NoHolder, wt, v, r, 0),
                            LiveRow("returned", NoHolder, h, wt, v, r, 0))
             /\ UNCHANGED splitRep
        /\ UNCHANGED <<hState, lockHeld, needLock, keptLocks, holderRow, hasStoredRow,
                       copyKey, overMark, srcTaken, coupled, tx, db, settled,
                       discarded, everRemoved, superseded, bothStoredErr,
                       droppedPendErr, envStable>>

FinishSplitReplace(h, e) ==
  /\ BreakTwoWriteReplace /\ Active(h) /\ splitRep[h][e] > 0 /\ revClock[e] < MaxRev
  /\ LET r == revClock[e] + 1  v == splitRep[h][e]
         wt == IF e \in WordTags THEN e ELSE 1
     IN /\ revClock' = [revClock EXCEPT ![e] = r]
        /\ WriteLocal1(h, e, PutOp("returned", NoHolder, wt, v, r, 0),
                       LiveRow("returned", NoHolder, h, wt, v, r, 0))
        /\ splitRep' = [splitRep EXCEPT ![h][e] = 0]
        /\ UNCHANGED <<hState, lockHeld, needLock, keptLocks, holderRow, hasStoredRow,
                       copyKey, overMark, srcTaken, coupled, tx, db, settled,
                       discarded, everRemoved, superseded, bothStoredErr,
                       droppedPendErr, envStable>>

\* Rule 2 & 4: atomic claim of a returned entry ("Correct it").
CorrectIt(h, e) ==
  /\ ~envStable /\ ~FullDeviceMode
  /\ hState[h] = "visible" /\ mem[h][e] /= NoEntry /\ mem[h][e].state = "returned" /\ revClock[e] < MaxRev
  /\ IF ~KeyValid(h) \/ (hasStoredRow[h] /\ ~holderRow[h] /\ ~BreakNoHolderRowCheck) THEN
       ReopenHolder(h, hState[h])
     ELSE IF db[e].kind = "live" /\ db[e].state = "returned" /\ db[e].holder = NoHolder THEN
       LET r == revClock[e] + 1
           nxt == LiveRow("open", h, h, db[e].wordTag, db[e].val, r, db[e].val)
           prevLB == db[e].lastBy
       IN /\ revClock' = [revClock EXCEPT ![e] = r]
          /\ holderRow' = [holderRow EXCEPT ![h] = TRUE]
          /\ hasStoredRow' = [hasStoredRow EXCEPT ![h] = TRUE]
          /\ db' = [db EXCEPT ![e] = nxt]
          /\ mem' = [mem EXCEPT ![h][e] = nxt]
          /\ dirty' = [dirty EXCEPT ![h][e] = NoOp]
          /\ leftVal' = [leftVal EXCEPT ![h][e] = IF db[e].val > leftVal[h][e] THEN db[e].val ELSE leftVal[h][e]]
          /\ superseded' = [u \in Holders |->
                              IF u = h THEN superseded[u] \ {e}
                              ELSE IF u = prevLB THEN superseded[u] \cup {e}
                              ELSE superseded[u]]
          /\ UNCHANGED <<hState, lockHeld, needLock, keptLocks, copyKey, overMark,
                         srcTaken, coupled, tx, mirror, splitRep, durableWord,
                         settled, discarded, everRemoved, bothStoredErr,
                         droppedPendErr, envStable>>
     ELSE
       LET nm == MergeMem(h, db)
       IN /\ mem' = [mem EXCEPT ![h] = nm]
          /\ dirty' = [dirty EXCEPT ![h] = MergeDirty(h, db)]
          /\ droppedPendErr' = (droppedPendErr \/ DroppedPending(h, nm))
          /\ UNCHANGED <<hState, lockHeld, needLock, keptLocks, holderRow, hasStoredRow,
                         copyKey, overMark, srcTaken, leftVal, coupled, tx, db, mirror,
                         revClock, splitRep, durableWord, settled, discarded,
                         everRemoved, superseded, bothStoredErr, envStable>>

\* Rule 2 & 4: atomic claim of a returned entry ("Discard").
Discard(h, e) ==
  /\ ~envStable /\ ~FullDeviceMode
  /\ hState[h] = "visible" /\ mem[h][e] /= NoEntry /\ mem[h][e].state = "returned" /\ revClock[e] < MaxRev
  /\ IF ~KeyValid(h) \/ (hasStoredRow[h] /\ ~holderRow[h] /\ ~BreakNoHolderRowCheck) THEN
       ReopenHolder(h, hState[h])
     ELSE IF db[e].kind = "live" /\ db[e].state = "returned" /\ db[e].holder = NoHolder THEN
       LET r == revClock[e] + 1
           prevLB == db[e].lastBy
       IN /\ revClock' = [revClock EXCEPT ![e] = r]
          /\ holderRow' = [holderRow EXCEPT ![h] = TRUE]
          /\ hasStoredRow' = [hasStoredRow EXCEPT ![h] = TRUE]
          /\ db' = [db EXCEPT ![e] = IF BreakNoRemovedRow THEN AbsentRow ELSE RemovedRow(h, r)]
          /\ mem' = [mem EXCEPT ![h][e] = NoEntry]
          /\ dirty' = [dirty EXCEPT ![h][e] = NoOp]
          /\ discarded' = [discarded EXCEPT ![db[e].wordTag] = TRUE]
          /\ everRemoved' = [everRemoved EXCEPT ![e] = TRUE]
          /\ superseded' = [u \in Holders |->
                              IF u = prevLB /\ u /= h THEN superseded[u] \cup {e}
                              ELSE superseded[u]]
          /\ UNCHANGED <<hState, lockHeld, needLock, keptLocks, copyKey, overMark,
                         srcTaken, leftVal, coupled, tx, mirror, splitRep, durableWord,
                         settled, bothStoredErr, droppedPendErr, envStable>>
     ELSE
       LET nm == MergeMem(h, db)
       IN /\ mem' = [mem EXCEPT ![h] = nm]
          /\ dirty' = [dirty EXCEPT ![h] = MergeDirty(h, db)]
          /\ droppedPendErr' = (droppedPendErr \/ DroppedPending(h, nm))
          /\ UNCHANGED <<hState, lockHeld, needLock, keptLocks, holderRow, hasStoredRow,
                         copyKey, overMark, srcTaken, leftVal, coupled, tx, db, mirror,
                         revClock, splitRep, durableWord, settled, discarded,
                         everRemoved, superseded, bothStoredErr, envStable>>

-----------------------------------------------------------------------------
(* Database Write Runs & Refusal Reopen — Rules 2, 4, 5 *)

\* Rule 2 (Draft 9): Checking KeyValid(h) and creating the IDB transaction happen
\* in ONE synchronous step (no await between them).
WriteStartOne(h, e) ==
  /\ ~FullDeviceMode /\ Active(h) /\ tx[h] = NoTx /\ ~coupled[h] /\ dirty[h][e] /= NoOp
  /\ \/ (/\ ~KeyValid(h) /\ ReopenHolder(h, hState[h]))
     \/ (/\ (KeyValid(h) \/ StaleLocalStorageMode)
         /\ LET ops == [k \in Entries |-> IF k = e THEN dirty[h][e] ELSE NoOp]
            IN /\ tx' = [tx EXCEPT ![h] = [active |-> TRUE, ops |-> ops, stale |-> ~KeyValid(h)]]
               /\ UNCHANGED <<hState, lockHeld, needLock, keptLocks, holderRow, hasStoredRow,
                              copyKey, overMark, srcTaken, leftVal, mem, dirty, coupled,
                              db, mirror, revClock, splitRep, checkVars>>)

WriteStartCoupled(h) ==
  /\ ~FullDeviceMode /\ Active(h) /\ tx[h] = NoTx /\ coupled[h] /\ HasDirty(h)
  /\ \/ (/\ ~KeyValid(h) /\ ReopenHolder(h, hState[h]))
     \/ (/\ (KeyValid(h) \/ StaleLocalStorageMode)
         /\ tx' = [tx EXCEPT ![h] = [active |-> TRUE, ops |-> dirty[h], stale |-> ~KeyValid(h)]]
         /\ UNCHANGED <<hState, lockHeld, needLock, keptLocks, holderRow, hasStoredRow,
                        copyKey, overMark, srcTaken, leftVal, mem, dirty, coupled,
                        db, mirror, revClock, splitRep, checkVars>>)

\* Rule 4 & 2: Whole-write check of holderRow[h] (once stored) + CAS.
\* First transaction that succeeds stores holderRow[h] (hasStoredRow'[h]=TRUE).
WriteCommit(h) ==
  /\ ~FullDeviceMode /\ Active(h) /\ tx[h].active
  /\ LET ops == tx[h].ops
         rowOk == RowCheckOk(holderRow, hasStoredRow[h], h)
         ok    == WholeWriteOk(db, holderRow, hasStoredRow[h], ops, h)
     IN IF ~ok /\ ~BreakPartialRefusal THEN
          IF ~rowOk \/ ~KeyValid(h) THEN
            ReopenHolder(h, hState[h])
          ELSE
            IF \E e \in Entries : ops[e] /= NoOp /\ ~RowCasOk(db[e], ops[e], h)
                                  /\ ~(db[e].kind = "live" /\ db[e].state = "returned") THEN
              ReopenHolder(h, hState[h])
            ELSE
              LET nm == MergeMem(h, db)
              IN /\ mem'   = [mem EXCEPT ![h] = nm]
                 /\ dirty' = [dirty EXCEPT ![h] = MergeDirty(h, db)]
                 /\ coupled' = [coupled EXCEPT ![h] = FALSE]
                 /\ tx'    = [tx EXCEPT ![h] = NoTx]
                 /\ droppedPendErr' = (droppedPendErr \/ DroppedPending(h, nm))
                 /\ UNCHANGED <<hState, lockHeld, needLock, keptLocks, holderRow, hasStoredRow,
                                copyKey, overMark, srcTaken, leftVal, db, mirror,
                                revClock, splitRep, durableWord, settled, discarded,
                                everRemoved, superseded, bothStoredErr, envStable>>
        ELSE
          LET newDb == ApplyBatch(db, holderRow, hasStoredRow[h], ops, h)
              newDirty == [e \in Entries |->
                             IF dirty[h][e] /= NoOp /\ ops[e] /= NoOp /\ dirty[h][e].rev = ops[e].rev
                             THEN NoOp ELSE dirty[h][e]]
              allClean == \A e \in Entries : newDirty[e] = NoOp
              written == {e \in Entries : OpWritesRow(db, holderRow, hasStoredRow[h], ops, e, h)}
          IN /\ db' = newDb
             /\ holderRow' = IF rowOk THEN [holderRow EXCEPT ![h] = TRUE] ELSE holderRow
             /\ hasStoredRow' = IF rowOk THEN [hasStoredRow EXCEPT ![h] = TRUE] ELSE hasStoredRow
             /\ dirty' = [dirty EXCEPT ![h] = newDirty]
             /\ coupled' = [coupled EXCEPT ![h] = IF allClean THEN FALSE ELSE coupled[h]]
             /\ mirror' = IF allClean /\ KeyValid(h)
                          THEN [mirror EXCEPT ![h] = [e \in Entries |->
                                  IF mirror[h][e] /= NoOp /\ mirror[h][e].holder = DeadHolder
                                  THEN mirror[h][e] ELSE NoOp]]
                          ELSE mirror
             /\ leftVal' = [leftVal EXCEPT ![h] = UpdateLeftValWritten(leftVal[h], ops, written)]
             /\ tx' = [tx EXCEPT ![h] = NoTx]
             /\ durableWord' = UpdateDurable(durableWord, db, holderRow, hasStoredRow[h], ops, h, "db", newDirty)
             /\ everRemoved' = UpdateEverRem(everRemoved, db, holderRow, hasStoredRow[h], ops, h, FALSE)
             /\ bothStoredErr' = (bothStoredErr \/ StoredConflict(db, holderRow, hasStoredRow[h], ops, h))
             /\ UNCHANGED <<hState, lockHeld, needLock, keptLocks, copyKey, overMark,
                            srcTaken, mem, revClock, splitRep, settled, discarded,
                            superseded, droppedPendErr, envStable>>

WriteCommitSilent(h) ==
  /\ ~FullDeviceMode /\ (~envStable \/ hState[h] = "gone") /\ tx[h].active
  /\ WholeWriteOk(db, holderRow, hasStoredRow[h], tx[h].ops, h)
  /\ LET ops == tx[h].ops
     IN /\ db' = ApplyBatch(db, holderRow, hasStoredRow[h], ops, h)
        /\ holderRow' = [holderRow EXCEPT ![h] = TRUE]
        /\ leftVal' = IF Active(h) THEN [leftVal EXCEPT ![h] = UpdateLeftValFromOps(leftVal[h], ops)] ELSE leftVal
        /\ tx' = [tx EXCEPT ![h] = NoTx]
        /\ durableWord' = UpdateDurable(durableWord, db, holderRow, hasStoredRow[h], ops, h, "db", dirty[h])
        /\ everRemoved' = UpdateEverRem(everRemoved, db, holderRow, hasStoredRow[h], ops, h, FALSE)
        /\ bothStoredErr' = (bothStoredErr \/ StoredConflict(db, holderRow, hasStoredRow[h], ops, h))
        /\ UNCHANGED <<hState, lockHeld, needLock, keptLocks, hasStoredRow, copyKey,
                       overMark, srcTaken, mem, dirty, coupled, mirror, revClock,
                       splitRep, settled, discarded, superseded, droppedPendErr, envStable>>

WriteFail(h) ==
  /\ tx[h].active
  /\ (~envStable \/ (hState[h] = "gone" /\ ~WholeWriteOk(db, holderRow, hasStoredRow[h], tx[h].ops, h)))
  /\ tx' = [tx EXCEPT ![h] = NoTx]
  /\ UNCHANGED <<hState, lockHeld, needLock, keptLocks, holderRow, hasStoredRow,
                 copyKey, overMark, srcTaken, leftVal, mem, dirty, coupled, db,
                 mirror, revClock, splitRep, checkVars>>

SyncFromDB(h) ==
  /\ Active(h) /\ (MergeMem(h, db) /= mem[h] \/ MergeDirty(h, db) /= dirty[h])
  /\ LET nm == MergeMem(h, db)
     IN /\ mem' = [mem EXCEPT ![h] = nm]
        /\ dirty' = [dirty EXCEPT ![h] = MergeDirty(h, db)]
        /\ droppedPendErr' = (droppedPendErr \/ DroppedPending(h, nm))
        /\ UNCHANGED <<hState, lockHeld, needLock, keptLocks, holderRow, hasStoredRow,
                       copyKey, overMark, srcTaken, leftVal, coupled, tx, db, mirror,
                       revClock, splitRep, durableWord, settled, discarded,
                       everRemoved, superseded, bothStoredErr, envStable>>

-----------------------------------------------------------------------------
(* Holder Lifecycle, Opening (with Draft 9 Prune) & 3-Step Claim *)

\* Rule 4 (Draft 9): Opening DB tx creates holderRow[h] and deletes "removed"
\* rows ONLY if h has not written or copied anything itself yet AND is the only
\* holder in both stores (no other holderRow, copyKey, or overMark).
\* IndexedDB creation-order: any tx created by another holder before its key &
\* mark disappeared executes before this prune tx.
OpenDbTx(h) ==
  /\ ~FullDeviceMode /\ Active(h) /\ KeyValid(h) /\ ~hasStoredRow[h] /\ tx[h] = NoTx
  /\ LET otherHR  == \E u \in Holders : u /= h /\ holderRow[u]
         otherKey == \E u \in Holders : u /= h /\ (copyKey[u] \/ overMark[u])
         hasDead  == (\E e \in Entries : db[e].kind = "live" /\ db[e].holder = DeadHolder)
                     \/ (\E u \in Holders, e \in Entries : mirror[u][e] /= NoOp /\ mirror[u][e].holder = DeadHolder)
         ownClean == ~HasDirty(h) /\ ~HasMirror(h) /\ ~HasLeft(h)
         canPrune == BreakPruneWithOtherHolder
                     \/ (~otherHR /\ ~hasDead /\ (BreakPruneIgnoresKey \/ ~otherKey)
                         /\ (BreakPruneWithOwnCopy \/ ownClean))
         noOlderTx == BreakPruneWithOtherHolder \/ BreakPruneIgnoresKey
                      \/ (\A u \in Holders : IF u = h \/ tx[u] = NoTx THEN TRUE ELSE tx[u].stale)
         newDb == IF canPrune THEN [e \in Entries |-> IF db[e].kind = "removed" THEN AbsentRow ELSE db[e]]
                  ELSE db
     IN /\ (~canPrune \/ noOlderTx)
        /\ holderRow'    = [holderRow EXCEPT ![h] = TRUE]
        /\ hasStoredRow' = [hasStoredRow EXCEPT ![h] = TRUE]
        /\ db'           = newDb
        /\ mem'          = [mem EXCEPT ![h] = MergeMem(h, newDb)]
        /\ UNCHANGED <<hState, lockHeld, needLock, keptLocks, copyKey, overMark,
                       srcTaken, leftVal, dirty, coupled, tx, mirror, revClock,
                       splitRep, checkVars>>

\* Rule 2 (Draft 9): Acquire Web Lock after reopening during Hide (free at start).
AcquireLock(h) ==
  /\ ~PlainHttpMode /\ Active(h) /\ needLock[h] /\ ~lockHeld[h] /\ KeyValid(h)
  /\ lockHeld' = [lockHeld EXCEPT ![h] = TRUE]
  /\ needLock' = [needLock EXCEPT ![h] = FALSE]
  /\ UNCHANGED <<hState, keptLocks, holderRow, hasStoredRow, copyKey, overMark,
                 srcTaken, leftVal, mem, dirty, coupled, tx, db, mirror, revClock,
                 splitRep, checkVars>>

\* Rule 2 & 5 (Draft 9): Hide checks KeyValid(h) synchronously. If gone/marked,
\* opens anew synchronously (new key, no row, free lock) with un-left content!
Hide(h) ==
  /\ ~envStable /\ hState[h] = "visible"
  /\ \/ (/\ ~BreakHideSkipsKey /\ ~KeyValid(h) /\ ReopenHolder(h, "hidden"))
     \/ (/\ (KeyValid(h) \/ BreakHideSkipsKey \/ StaleLocalStorageMode)
         /\ hState' = [hState EXCEPT ![h] = "hidden"]
         /\ IF HasDirty(h) THEN
              /\ mirror' = [mirror EXCEPT ![h] = MergeMirror(mirror[h], dirty[h])]
              /\ leftVal' = [leftVal EXCEPT ![h] = UpdateLeftValFromOps(leftVal[h], dirty[h])]
              /\ durableWord' = IF KeyValid(h) \/ StaleLocalStorageMode
                                THEN UpdateDurable(durableWord, db, holderRow, hasStoredRow[h], dirty[h], h, "copy", dirty[h])
                                ELSE durableWord
            ELSE UNCHANGED <<mirror, leftVal, durableWord>>
         /\ UNCHANGED <<lockHeld, needLock, keptLocks, holderRow, hasStoredRow, copyKey,
                        overMark, srcTaken, mem, dirty, coupled, tx, db, revClock,
                        splitRep, settled, discarded, everRemoved, superseded,
                        bothStoredErr, droppedPendErr, envStable>>)

\* Rule 2 (Draft 9): Show checks KeyValid(h) synchronously; if gone/marked, opens anew.
Show(h) ==
  /\ hState[h] = "hidden"
  /\ IF ~KeyValid(h) THEN
       ReopenHolder(h, "visible")
     ELSE
       /\ hState' = [hState EXCEPT ![h] = "visible"]
       /\ UNCHANGED <<lockHeld, needLock, keptLocks, holderRow, hasStoredRow, copyKey,
                      overMark, srcTaken, leftVal, mem, dirty, coupled, tx, db, mirror,
                      revClock, splitRep, checkVars>>

LoseLock(h) ==
  /\ ~envStable /\ ~FullDeviceMode /\ ~PlainHttpMode
  /\ hState[h] = "hidden" /\ lockHeld[h]
  /\ lockHeld' = [lockHeld EXCEPT ![h] = FALSE]
  /\ UNCHANGED <<hState, needLock, keptLocks, holderRow, hasStoredRow, copyKey,
                 overMark, srcTaken, leftVal, mem, dirty, coupled, tx, db, mirror,
                 revClock, splitRep, checkVars>>

HolderEndedByBrowser(h) ==
  /\ ~envStable /\ ~PlainHttpMode /\ Active(h) /\ ~lockHeld[h]
  /\ IF ~KeyValid(h) THEN
       ReopenHolder(h, hState[h])
     ELSE
       /\ hState' = [hState EXCEPT ![h] = "gone"]
       /\ needLock' = [needLock EXCEPT ![h] = FALSE]
       /\ IF HasDirty(h) THEN
            /\ mirror' = [mirror EXCEPT ![h] = MergeMirror(mirror[h], dirty[h])]
            /\ durableWord' = UpdateDurable(durableWord, db, holderRow, hasStoredRow[h], dirty[h], h, "copy", dirty[h])
          ELSE UNCHANGED <<mirror, durableWord>>
       /\ leftVal' = [leftVal EXCEPT ![h] = ZeroLeftVal]
       /\ mem' = [mem EXCEPT ![h] = EmptyMem]
       /\ dirty' = [dirty EXCEPT ![h] = EmptyDirty]
       /\ coupled' = [coupled EXCEPT ![h] = FALSE]
       /\ splitRep' = [splitRep EXCEPT ![h] = [e \in Entries |-> 0]]
       /\ UNCHANGED <<lockHeld, keptLocks, holderRow, hasStoredRow, copyKey, overMark,
                      srcTaken, tx, db, revClock, settled, discarded, everRemoved,
                      superseded, bothStoredErr, droppedPendErr, envStable>>

Close(h) ==
  /\ ~envStable /\ Active(h)
  /\ \/ (/\ ~KeyValid(h) /\ ReopenHolder(h, "gone"))
     \/ (/\ (KeyValid(h) \/ StaleLocalStorageMode)
         /\ hState' = [hState EXCEPT ![h] = "gone"]
         /\ needLock' = [needLock EXCEPT ![h] = FALSE]
         /\ LET nothingLeft == ~HasDirty(h) /\ tx[h] = NoTx /\ ~HasMirror(h)
                               /\ \A e \in Entries : ~(db[e].kind = "live" /\ db[e].holder = h)
            IN /\ holderRow' = IF nothingLeft THEN [holderRow EXCEPT ![h] = FALSE] ELSE holderRow
               /\ hasStoredRow' = IF nothingLeft THEN [hasStoredRow EXCEPT ![h] = FALSE] ELSE hasStoredRow
               /\ copyKey'   = IF nothingLeft THEN [copyKey EXCEPT ![h] = FALSE] ELSE copyKey
               /\ IF HasDirty(h) THEN
                    /\ mirror' = [mirror EXCEPT ![h] = MergeMirror(mirror[h], dirty[h])]
                    /\ durableWord' = UpdateDurable(durableWord, db, holderRow, hasStoredRow[h], dirty[h], h, "copy", dirty[h])
                  ELSE UNCHANGED <<mirror, durableWord>>
               /\ superseded' = IF nothingLeft THEN [superseded EXCEPT ![h] = {}] ELSE superseded
         /\ leftVal' = [leftVal EXCEPT ![h] = ZeroLeftVal]
         /\ mem' = [mem EXCEPT ![h] = EmptyMem]
         /\ dirty' = [dirty EXCEPT ![h] = EmptyDirty]
         /\ coupled' = [coupled EXCEPT ![h] = FALSE]
         /\ splitRep' = [splitRep EXCEPT ![h] = [e \in Entries |-> 0]]
         /\ UNCHANGED <<lockHeld, keptLocks, overMark, srcTaken, tx, db, revClock,
                        settled, discarded, everRemoved, bothStoredErr, droppedPendErr,
                        envStable>>)

Crash(h) ==
  /\ ~envStable /\ Active(h)
  /\ hState' = [hState EXCEPT ![h] = "gone"]
  /\ needLock' = [needLock EXCEPT ![h] = FALSE]
  /\ leftVal' = [leftVal EXCEPT ![h] = ZeroLeftVal]
  /\ mem' = [mem EXCEPT ![h] = EmptyMem]
  /\ dirty' = [dirty EXCEPT ![h] = EmptyDirty]
  /\ coupled' = [coupled EXCEPT ![h] = FALSE]
  /\ splitRep' = [splitRep EXCEPT ![h] = [e \in Entries |-> 0]]
  /\ superseded' = IF ~holderRow[h] /\ ~copyKey[h] /\ ~overMark[h]
                   THEN [superseded EXCEPT ![h] = {}] ELSE superseded
  /\ UNCHANGED <<lockHeld, keptLocks, holderRow, hasStoredRow, copyKey, overMark,
                 srcTaken, tx, db, mirror, revClock, durableWord, settled, discarded,
                 everRemoved, bothStoredErr, droppedPendErr, envStable>>

ReleaseLock(h) ==
  /\ hState[h] = "gone" /\ lockHeld[h]
  /\ \A u \in Holders : ~(Active(u) /\ h \in keptLocks[u])
  /\ lockHeld' = [u \in Holders |->
                    IF u = h \/ u \in keptLocks[h] THEN FALSE ELSE lockHeld[u]]
  /\ keptLocks' = [keptLocks EXCEPT ![h] = {}]
  /\ UNCHANGED <<hState, needLock, holderRow, hasStoredRow, copyKey, overMark,
                 srcTaken, leftVal, mem, dirty, coupled, tx, db, mirror, revClock,
                 splitRep, checkVars>>

OpenHolder(h) ==
  /\ ~envStable /\ hState[h] = "gone" /\ ~lockHeld[h] /\ ~holderRow[h] /\ ~copyKey[h] /\ ~overMark[h]
  /\ tx[h] = NoTx /\ ~HasMirror(h)
  /\ \A e \in Entries : ~(db[e].kind = "live" /\ db[e].holder = h)
  /\ hState'       = [hState EXCEPT ![h] = "visible"]
  /\ lockHeld'     = [lockHeld EXCEPT ![h] = ~PlainHttpMode]
  /\ needLock'     = [needLock EXCEPT ![h] = FALSE]
  /\ holderRow'    = [holderRow EXCEPT ![h] = FALSE]
  /\ hasStoredRow' = [hasStoredRow EXCEPT ![h] = FALSE]
  /\ copyKey'      = [copyKey EXCEPT ![h] = TRUE]
  /\ overMark'     = [overMark EXCEPT ![h] = FALSE]
  /\ srcTaken'     = [srcTaken EXCEPT ![h] = FALSE]
  /\ leftVal'      = [leftVal EXCEPT ![h] = ZeroLeftVal]
  /\ mem'          = [mem EXCEPT ![h] = MergeMem(h, db)]
  /\ superseded'   = [superseded EXCEPT ![h] = {}]
  /\ UNCHANGED <<keptLocks, dirty, coupled, tx, db, mirror, revClock, splitRep,
                 durableWord, settled, discarded, everRemoved, bothStoredErr,
                 droppedPendErr, envStable>>

\* --- 3-Step Claim (Draft 9 Rule 2): End -> Take -> Clean up ---

\* Step 1 (End): mark src as over in localStorage synchronously.
ClaimMarkOver(h, src) ==
  /\ ~FullDeviceMode /\ Active(h) /\ src /= h /\ ~overMark[src]
  /\ (copyKey[src] \/ holderRow[src] \/ HasMirror(src)
      \/ (\E e \in Entries : db[e].kind = "live" /\ db[e].holder = src))
  /\ IF BreakClaimWithoutLock THEN TRUE
     ELSE IF PlainHttpMode THEN (~Active(src) \/ ~envStable)
     ELSE ~lockHeld[src]
  /\ IF ~KeyValid(h) THEN
       ReopenHolder(h, hState[h])
     ELSE
       /\ overMark' = [overMark EXCEPT ![src] = TRUE]
       /\ srcTaken' = [srcTaken EXCEPT ![src] = FALSE]
       /\ bothStoredErr' = (bothStoredErr \/ (~PlainHttpMode /\ lockHeld[src]))
       /\ UNCHANGED <<hState, lockHeld, needLock, keptLocks, holderRow, hasStoredRow,
                      copyKey, leftVal, mem, dirty, coupled, tx, db, mirror, revClock,
                      splitRep, durableWord, settled, discarded, everRemoved,
                      superseded, droppedPendErr, envStable>>

\* Step 2 (Take): in ONE IDB tx, takes src's now-final copy (even without row!),
\* claims its entries, and deletes holderRow[src].
\* Ordered after any tx[src] created before ClaimMarkOver (IndexedDB creation order).
ClaimTakeTx(h, src) ==
  /\ ~FullDeviceMode /\ Active(h) /\ src /= h
  /\ (overMark[src] \/ (BreakTakeBeforeEnd /\ (PlainHttpMode \/ ~lockHeld[src])))
  /\ (BreakTakeBeforeEnd \/ BreakClaimWithoutLock \/ (IF tx[src] = NoTx THEN TRUE ELSE tx[src].stale))
  /\ (holderRow[src] \/ HasMirror(src) \/ (~srcTaken[src] /\ copyKey[src])
      \/ (\E e \in Entries : db[e].kind = "live" /\ db[e].holder = src))
  /\ IF ~KeyValid(h) \/ (hasStoredRow[h] /\ ~holderRow[h] /\ ~BreakNoHolderRowCheck) THEN
       ReopenHolder(h, hState[h])
     ELSE
       LET canTakeCopy == ~BreakClaimSkipsMirror /\ copyKey[src] /\ HasMirror(src)
                          /\ (~BreakDropNoRowCopy \/ holderRow[src])
           absDb == IF canTakeCopy THEN ApplyCopyBatch(db, mirror[src], src) ELSE db
           cSet  == {e \in Entries : absDb[e].kind = "live" /\ absDb[e].holder = src}
       IN /\ \A e \in cSet : revClock[e] < (IF envStable THEN MaxRev + 2 ELSE MaxRev)
          /\ LET nc == [e \in Entries |-> IF e \in cSet THEN revClock[e] + 1 ELSE revClock[e]]
                 newDb == [e \in Entries |->
                             IF e \in cSet THEN
                               IF absDb[e].state = "open"
                               THEN LiveRow("returned", NoHolder, h, absDb[e].wordTag, absDb[e].val, nc[e], 0)
                               ELSE LiveRow(absDb[e].state, h, h, absDb[e].wordTag, absDb[e].val, nc[e], 0)
                             ELSE absDb[e]]
                 nm == MergeMem(h, newDb)
             IN /\ revClock' = nc
                /\ db' = newDb
                /\ holderRow' = [holderRow EXCEPT ![h] = TRUE,
                                                  ![src] = IF BreakClaimLeavesHolderRow THEN holderRow[src] ELSE FALSE]
                /\ hasStoredRow' = [hasStoredRow EXCEPT ![h] = TRUE]
                /\ srcTaken' = [srcTaken EXCEPT ![src] = TRUE]
                /\ mem' = [mem EXCEPT ![h] = nm]
                /\ dirty' = [dirty EXCEPT ![h] = MergeDirty(h, newDb)]
                /\ leftVal' = [leftVal EXCEPT ![h] =
                                 [e \in Entries |->
                                    IF e \in cSet /\ newDb[e].val > leftVal[h][e]
                                    THEN newDb[e].val ELSE leftVal[h][e]]]
                /\ durableWord' = IF canTakeCopy
                                  THEN UpdateDurable(durableWord, db, holderRow, FALSE, mirror[src], src, "claimCopy", EmptyDirty)
                                  ELSE durableWord
                /\ everRemoved' = IF canTakeCopy
                                  THEN UpdateEverRem(everRemoved, db, holderRow, FALSE, mirror[src], src, TRUE)
                                  ELSE everRemoved
                /\ superseded' = [superseded EXCEPT ![h] = superseded[h] \ cSet,
                                                    ![src] = superseded[src] \cup cSet]
                /\ bothStoredErr' = (bothStoredErr \/ (~PlainHttpMode /\ lockHeld[src])
                                     \/ (canTakeCopy /\ CopyConflict(db, mirror[src], src)))
                /\ droppedPendErr' = (droppedPendErr \/ DroppedPending(h, nm))
                /\ UNCHANGED <<hState, lockHeld, needLock, keptLocks, copyKey, overMark,
                               coupled, tx, mirror, splitRep, settled, discarded, envStable>>

\* Step 3a (Clean up — copy and key FIRST): after Take committed, deletes copy & key.
ClaimCleanCopy(h, src) ==
  /\ ~FullDeviceMode /\ Active(h) /\ src /= h /\ KeyValid(h)
  /\ srcTaken[src] /\ (copyKey[src] \/ (\E e \in Entries : mirror[src][e] /= NoOp /\ mirror[src][e].holder /= DeadHolder))
  /\ (overMark[src] \/ BreakTakeBeforeEnd \/ BreakDeleteMarkBeforeCopy)
  /\ (BreakClaimLeavesHolderRow \/ ~holderRow[src])
  /\ (BreakTakeBeforeEnd \/ BreakClaimWithoutLock \/ BreakDeleteMarkBeforeCopy \/ (IF tx[src] = NoTx THEN TRUE ELSE tx[src].stale))
  /\ copyKey' = [copyKey EXCEPT ![src] = FALSE]
  /\ mirror'  = [mirror EXCEPT ![src] = [e \in Entries |->
                   IF mirror[src][e] /= NoOp /\ mirror[src][e].holder = DeadHolder
                   THEN mirror[src][e] ELSE NoOp]]
  /\ UNCHANGED <<hState, lockHeld, needLock, keptLocks, holderRow, hasStoredRow,
                 overMark, srcTaken, leftVal, mem, dirty, coupled, tx, db, revClock,
                 splitRep, checkVars>>

\* Step 3b (Clean up — mark LAST): deletes overMark[src] AFTER copy & key are gone!
\* (Under BreakDeleteMarkBeforeCopy=TRUE, deletes overMark[src] BEFORE copy & key!)
ClaimCleanMark(h, src) ==
  /\ ~FullDeviceMode /\ Active(h) /\ src /= h /\ KeyValid(h)
  /\ overMark[src] /\ srcTaken[src]
  /\ (BreakDeleteMarkBeforeCopy \/ (~copyKey[src] /\ \A e \in Entries : IF mirror[src][e] = NoOp THEN TRUE ELSE mirror[src][e].holder = DeadHolder))
  /\ (BreakClaimLeavesHolderRow \/ ~holderRow[src])
  /\ overMark' = [overMark EXCEPT ![src] = FALSE]
  /\ srcTaken' = [srcTaken EXCEPT ![src] = IF BreakDeleteMarkBeforeCopy THEN srcTaken[src] ELSE FALSE]
  /\ superseded' = IF hState[src] = "gone" /\ ~holderRow[src] /\ ~copyKey[src]
                   THEN [superseded EXCEPT ![src] = {}] ELSE superseded
  /\ UNCHANGED <<hState, lockHeld, needLock, keptLocks, holderRow, hasStoredRow,
                 copyKey, leftVal, mem, dirty, coupled, tx, db, mirror, revClock,
                 splitRep, durableWord, settled, discarded, everRemoved,
                 bothStoredErr, droppedPendErr, envStable>>

\* Claim abandoned rows/mirror entries from a reopened holder's previous ID.
ClaimDeadId(h) ==
  /\ ~FullDeviceMode /\ Active(h)
  /\ LET deadMirror(e) ==
           LET us == {u \in Holders : mirror[u][e] /= NoOp /\ mirror[u][e].holder = DeadHolder}
           IN IF us = {} THEN NoOp ELSE mirror[CHOOSE u \in us : TRUE][e]
         dmOps == [e \in Entries |-> deadMirror(e)]
         absDb == [e \in Entries |->
                     IF dmOps[e] /= NoOp /\ RowCasOk(db[e], dmOps[e], DeadHolder)
                        /\ (db[e].kind = "absent" \/ dmOps[e].rev > db[e].rev)
                     THEN LiveRow(dmOps[e].state, DeadHolder, DeadHolder, dmOps[e].wordTag,
                                  dmOps[e].val, dmOps[e].rev, dmOps[e].priorVal)
                     ELSE db[e]]
         cSet == {e \in Entries : absDb[e].kind = "live" /\ absDb[e].holder = DeadHolder}
     IN /\ (cSet /= {} \/ (\E u \in Holders, e \in Entries : mirror[u][e] /= NoOp /\ mirror[u][e].holder = DeadHolder))
        /\ IF ~KeyValid(h) \/ (hasStoredRow[h] /\ ~holderRow[h] /\ ~BreakNoHolderRowCheck) THEN
             ReopenHolder(h, hState[h])
           ELSE
             /\ \A e \in cSet : revClock[e] < (IF envStable THEN MaxRev + 2 ELSE MaxRev)
             /\ LET nc == [e \in Entries |-> IF e \in cSet THEN revClock[e] + 1 ELSE revClock[e]]
                    newDb == [e \in Entries |->
                                IF e \in cSet THEN
                                  IF absDb[e].state \in {"open", "returned"}
                                  THEN LiveRow("returned", NoHolder, h, absDb[e].wordTag, absDb[e].val, nc[e], 0)
                                  ELSE LiveRow(absDb[e].state, h, h, absDb[e].wordTag, absDb[e].val, nc[e], 0)
                                ELSE absDb[e]]
                    nm == MergeMem(h, newDb)
                IN /\ revClock' = nc
                   /\ db' = newDb
                   /\ holderRow' = [holderRow EXCEPT ![h] = TRUE]
                   /\ hasStoredRow' = [hasStoredRow EXCEPT ![h] = TRUE]
                   /\ mirror' = [u \in Holders |->
                                   [e \in Entries |->
                                      IF mirror[u][e] /= NoOp /\ mirror[u][e].holder = DeadHolder
                                      THEN NoOp ELSE mirror[u][e]]]
                   /\ mem' = [mem EXCEPT ![h] = nm]
                   /\ dirty' = [dirty EXCEPT ![h] = MergeDirty(h, newDb)]
                   /\ leftVal' = [leftVal EXCEPT ![h] =
                                    [e \in Entries |->
                                       IF e \in cSet /\ newDb[e].val > leftVal[h][e]
                                       THEN newDb[e].val ELSE leftVal[h][e]]]
                   /\ droppedPendErr' = (droppedPendErr \/ DroppedPending(h, nm))
                   /\ UNCHANGED <<hState, lockHeld, needLock, keptLocks, copyKey, overMark,
                                  srcTaken, coupled, tx, splitRep, durableWord, settled,
                                  discarded, everRemoved, superseded, bothStoredErr, envStable>>

\* Rule 2 (full device): DB writes fail for good; claim in memory keeping src's lock!
ClaimInMemory(h, src) ==
  /\ FullDeviceMode /\ Active(h) /\ src /= h /\ ~lockHeld[src]
  /\ LET absDb == IF copyKey[src] /\ HasMirror(src)
                  THEN ApplyCopyBatch(db, mirror[src], src) ELSE db
         cSet  == {e \in Entries : absDb[e].kind = "live" /\ absDb[e].holder = src}
     IN /\ cSet /= {}
        /\ \A e \in cSet : ~(mem[h][e] /= NoEntry /\ mem[h][e].holder = h)
        /\ LET claimedMem ==
                 [e \in Entries |->
                    IF e \in cSet THEN
                      IF absDb[e].state = "open"
                      THEN LiveRow("returned", NoHolder, h, absDb[e].wordTag, absDb[e].val, absDb[e].rev, 0)
                      ELSE LiveRow(absDb[e].state, h, h, absDb[e].wordTag, absDb[e].val, absDb[e].rev, 0)
                    ELSE mem[h][e]]
               dupClaim == \E u \in Holders : u /= h /\ Active(u) /\
                             \E e \in cSet : mem[u][e] /= NoEntry /\ mem[u][e].holder = u
           IN /\ mem' = [mem EXCEPT ![h] = claimedMem]
              /\ lockHeld' = IF BreakFullWithoutKeptLock THEN lockHeld
                             ELSE [lockHeld EXCEPT ![src] = TRUE]
              /\ keptLocks' = IF BreakFullWithoutKeptLock THEN keptLocks
                              ELSE [keptLocks EXCEPT ![h] = keptLocks[h] \cup {src}]
              /\ bothStoredErr' = (bothStoredErr \/ dupClaim)
              /\ UNCHANGED <<hState, needLock, holderRow, hasStoredRow, copyKey, overMark,
                             srcTaken, leftVal, dirty, coupled, tx, db, mirror, revClock,
                             splitRep, durableWord, settled, discarded, everRemoved,
                             superseded, droppedPendErr, envStable>>

Stabilize ==
  /\ AllowStabilize /\ ~envStable /\ (\E h \in Holders : Active(h))
  /\ envStable' = TRUE
  /\ UNCHANGED <<hState, lockHeld, needLock, keptLocks, holderRow, hasStoredRow,
                 copyKey, overMark, srcTaken, leftVal, mem, dirty, coupled, tx, db,
                 mirror, revClock, splitRep, durableWord, settled, discarded,
                 everRemoved, superseded, bothStoredErr, droppedPendErr>>

-----------------------------------------------------------------------------
(* Next-state relation, Invariants & Liveness *)

Next ==
  \/ \E h \in Holders, e \in Entries :
       TypeNew(h, e) \/ TypeEdit(h, e) \/ Commit(h, e) \/ Cancel(h, e)
       \/ Settle(h, e) \/ Refuse(h, e) \/ FinishSplitReplace(h, e)
       \/ CorrectIt(h, e) \/ Discard(h, e) \/ WriteStartOne(h, e)
  \/ \E h \in Holders :
       WriteStartCoupled(h) \/ WriteCommit(h) \/ WriteCommitSilent(h) \/ WriteFail(h)
       \/ SyncFromDB(h) \/ OpenDbTx(h) \/ AcquireLock(h)
       \/ Hide(h) \/ Show(h) \/ LoseLock(h) \/ HolderEndedByBrowser(h)
       \/ Close(h) \/ Crash(h) \/ ReleaseLock(h) \/ OpenHolder(h) \/ ClaimDeadId(h)
  \/ \E h, src \in Holders :
       ClaimMarkOver(h, src) \/ ClaimTakeTx(h, src)
       \/ ClaimCleanCopy(h, src) \/ ClaimCleanMark(h, src)
       \/ ClaimInMemory(h, src)
  \/ Stabilize

Spec == Init /\ [][Next]_vars

\* 1. Durable words (stored in DB, or copied while key valid) are in an entry,
\*    settled on server, or discarded. ZERO exceptions in Draft 9!
Inv1_NoLostWords ==
  \A wt \in WordTags :
    durableWord[wt] > 0 =>
      \/ (\E e \in Entries : EffectiveRow(e).kind = "live"
                             /\ EffectiveRow(e).wordTag = wt
                             /\ EffectiveRow(e).val >= durableWord[wt])
      \/ settled[wt] >= durableWord[wt]
      \/ discarded[wt]

\* 2. Never two live entries for the SAME content (wordTag, val);
\*    (older draft v=1 may remain listed as returned beside newer v=2).
\*    Never changes of two holders both stored on one entry.
Inv2_NeverBothStored ==
  /\ ~bothStoredErr
  /\ \A wt \in WordTags, v \in 1..2 :
       Cardinality({e \in Entries :
         EffectiveRow(e).kind = "live"
         /\ EffectiveRow(e).wordTag = wt
         /\ EffectiveRow(e).val = v}) <= 1

\* 4. What was removed never comes back.
Inv4_NoResurrection ==
  \A e \in Entries :
    everRemoved[e] => db[e].kind /= "live" /\ EffectiveRow(e).kind /= "live"

\* 6. Synced active holders see the same returned entries.
Inv6_ReturnedSame ==
  \A h1, h2 \in Holders, e \in Entries :
    (Active(h1) /\ Active(h2) /\ dirty[h1][e] = NoOp /\ dirty[h2][e] = NoOp
     /\ mem[h1][e] = VisibleTo(h1, db[e]) /\ mem[h2][e] = VisibleTo(h2, db[e])
     /\ mem[h1][e] /= NoEntry /\ mem[h1][e].state = "returned")
    => mem[h1][e].val = mem[h2][e].val

\* 8. A pending edit in memory of a living page is never dropped by anything
\*    but the person.
Inv8_LivingPendingNotDropped == ~droppedPendErr

\* Liveness for FullDeviceMode & PlainHttpMode: once stabilized, nothing stays pending.
DrainFairness ==
  /\ \A h \in Holders :
       WF_vars(ReleaseLock(h)) /\ WF_vars(WriteStartCoupled(h)) /\ WF_vars(WriteCommit(h))
       /\ WF_vars(WriteCommitSilent(h)) /\ WF_vars(WriteFail(h))
       /\ WF_vars(OpenDbTx(h)) /\ WF_vars(ClaimDeadId(h))
  /\ \A h, src \in Holders :
       WF_vars(ClaimInMemory(h, src)) /\ WF_vars(ClaimMarkOver(h, src))
       /\ WF_vars(ClaimTakeTx(h, src)) /\ WF_vars(ClaimCleanCopy(h, src))
       /\ WF_vars(ClaimCleanMark(h, src))
  /\ \A h \in Holders, e \in Entries :
       WF_vars(WriteStartOne(h, e)) /\ WF_vars(Settle(h, e))

DrainLiveSpec == Spec /\ DrainFairness

AllPendingSettled ==
  \A e \in Entries :
    (EffectiveRow(e).kind = "live" /\ EffectiveRow(e).state = "pending")
    => settled[EffectiveRow(e).wordTag] >= EffectiveRow(e).val

NoPendingAtRest ==
  /\ AllPendingSettled
  /\ \A h \in Holders, e \in Entries :
       (Active(h) /\ mem[h][e] /= NoEntry /\ mem[h][e].state = "pending")
       => settled[mem[h][e].wordTag] >= mem[h][e].val

DrainLiveness == envStable ~> NoPendingAtRest

Symmetry == Permutations(Holders)

=============================================================================
