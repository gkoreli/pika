------------------------------ MODULE Delivery ------------------------------
(***************************************************************************)
(* Model B: Delivery and Liveness (Rules 1, 3, 6 of contract.md, 5th draft)*)
(*                                                                         *)
(* Draft 5 changes modeled:                                                *)
(* - Rule 1: changed content after a send goes into a new entry with a new *)
(*   id in the same write that removes the old one (so it was never sent). *)
(* - Rule 2: queue is sent in pending order WITHOUT waiting for each       *)
(*   answer (pipelined over a FIFO WebSocket connection).                  *)
(* - Rule 6: server remembers ONLY "yes" (a repeated "no" may be judged    *)
(*   again); an answer that does not come in time ends the connection.     *)
(* - Known and left: excepted from invariants BY NAME (not weakened).      *)
(* Storage is abstracted as one atomic store that never fails.             *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, Sequences, TLC

CONSTANTS
  Holders,                    \* Set of holders on one address
  NumEntries,                 \* Entry id slots 1..NumEntries
  NeedsSnapshot,              \* Subset of wordTags needing a stored snapshot
  AllowStabilize,             \* TRUE only in liveness configs
  AllowTransientRefusal,      \* TRUE: server may refuse even if place not deleted
  \* --- Deliberate breaks (all FALSE for Draft 5; each must fail TLC) ---
  BreakAnyHolderSends,        \* Any holder may send any pending entry
  BreakRemoveBeforeAnswer,    \* Remove pending entry on Send before server keeps it
  BreakRemoveBeforeSnapshot,  \* Remove snapshot-due entry on Yes before snapshot
  BreakUndoClaimed,           \* Allow undo without makerNeverSent (Draft 1)
  BreakSameIdOnCorrection     \* Reuse same id when committing a corrected entry

Entries  == 1..NumEntries
NoHolder == "NONE"

AbsentRow ==
  [state |-> "absent", holder |-> NoHolder, wordTag |-> 0, val |-> 0, prior |-> FALSE]
Row(s, h, wt, v, p) ==
  [state |-> s, holder |-> h, wordTag |-> wt, val |-> v, prior |-> p]

\* --- System state (holders, atomic store, FIFO wires, server, snapshots) ---
VARIABLES
  hState,         \* Per holder: "alive" or "gone"
  lockHeld,       \* Per holder: TRUE while its Web Lock is held
  conn,           \* Per holder: TRUE when connected to server
  sentOnConn,     \* Per holder: entries sent on THIS connection (ends with conn)
  makerNeverSent, \* Per holder: pending entries this holder made and never sent
  db,             \* Atomic store per entry id
  pendingSeq,     \* Per entry id: order in which it became pending (0 = not yet)
  nextPendingSeq, \* Next pending sequence number (1..NumEntries+1)
  maker,          \* Per entry id: holder that made it pending
  inSnapshot,     \* Subset of entry ids contained in a stored local snapshot
  wire,           \* Per holder: FIFO sequence of requests on current connection
  oldWires,       \* Set of non-empty FIFO tails from closed/disconnected sockets
  respToHolder,   \* In-flight answers: [h: Holders, e: Entries, ans: {"yes","no"}]
  serverKept,     \* Per entry id: TRUE once server accepted this id (remembers yes only)
  serverVal,      \* Per entry id: value accepted by server (0 if not accepted)
  placeDeleted    \* Per wordTag: TRUE if somebody else deleted its place

\* --- Check-only facts (stand apart from system state; never guard actions) ---
VARIABLES
  intendedVal,     \* Per wordTag: latest words written (1 initially, 2 if corrected)
  serverKeptWord,  \* Per wordTag: words accepted by server (0 if not kept)
  discarded,       \* Per wordTag: TRUE once the person threw the words away
  deletedAfterSrv, \* Per wordTag: TRUE if place was deleted AFTER server kept it
  everRefused,     \* Per entry id: TRUE once server refused this entry id
  lateOldAccepted, \* Set of wordTags whose delayed old-wire copy succeeded after refusal
  serverIdActs,    \* Per entry id: number of times server acted on this id
  serverWordActs,  \* Per wordTag: number of times server acted on this logical word
  orderViolation,  \* TRUE if server accepted a later entry of one maker before an unrefused earlier one
  badStep,         \* TRUE if a rule was broken (wrong sender, bad undo, content mismatch)
  envStable        \* TRUE once environment stabilizes (for liveness check only)

checkVars == <<intendedVal, serverKeptWord, discarded, deletedAfterSrv,
               everRefused, lateOldAccepted, serverIdActs, serverWordActs,
               orderViolation, badStep, envStable>>
vars      == <<hState, lockHeld, conn, sentOnConn, makerNeverSent, db,
               pendingSeq, nextPendingSeq, maker, inSnapshot, wire, oldWires,
               respToHolder, serverKept, serverVal, placeDeleted,
               intendedVal, serverKeptWord, discarded, deletedAfterSrv,
               everRefused, lateOldAccepted, serverIdActs, serverWordActs,
               orderViolation, badStep, envStable>>

-----------------------------------------------------------------------------
(* Helpers *)

Alive(h)    == hState[h] = "alive"
HasAlive    == \E h \in Holders : Alive(h)
IsLive(row) == row.state \in {"open", "pending", "confirmed", "returned"}
FreeSlots   == {k \in Entries : db[k].state = "absent"}

SeqHasEntry(s, e) == \E i \in 1..Len(s) : s[i].e = e

AnyWireHasEntry(e) ==
  (\E h \in Holders : SeqHasEntry(wire[h], e))
  \/ (\E s \in oldWires : SeqHasEntry(s, e))

\* Exact general form of "Known and left" (contract.md, fifth draft):
\* a delayed copy on a previous connection (after crash OR disconnect) arrives
\* and is accepted after a later send of the same entry id was refused (since
\* Rule 6 says a repeated "no" may be judged again).
KnownAndLeft(wt) == wt \in lateOldAccepted

\* Order check: server must not accept e2 while an earlier pending entry e1
\* of the same maker was neither accepted, refused, nor discarded before send.
OrderBrokenOnAccept(e2) ==
  \E e1 \in Entries :
    /\ e1 /= e2
    /\ maker[e1] /= NoHolder /\ maker[e1] = maker[e2]
    /\ pendingSeq[e1] > 0 /\ pendingSeq[e1] < pendingSeq[e2]
    /\ ~serverKept[e1]
    /\ ~everRefused[e1]
    /\ ~discarded[e1]

-----------------------------------------------------------------------------
(* Initial State *)

Init ==
  /\ hState           = [h \in Holders |-> "alive"]
  /\ lockHeld         = [h \in Holders |-> TRUE]
  /\ conn             = [h \in Holders |-> TRUE]
  /\ sentOnConn       = [h \in Holders |-> {}]
  /\ makerNeverSent   = [h \in Holders |-> {}]
  /\ db               = [e \in Entries |-> AbsentRow]
  /\ pendingSeq       = [e \in Entries |-> 0]
  /\ nextPendingSeq   = 1
  /\ maker            = [e \in Entries |-> NoHolder]
  /\ inSnapshot       = {}
  /\ wire             = [h \in Holders |-> <<>>]
  /\ oldWires         = {}
  /\ respToHolder     = {}
  /\ serverKept       = [e \in Entries |-> FALSE]
  /\ serverVal        = [e \in Entries |-> 0]
  /\ placeDeleted     = [wt \in Entries |-> FALSE]
  /\ intendedVal      = [wt \in Entries |-> 0]
  /\ serverKeptWord   = [wt \in Entries |-> 0]
  /\ discarded        = [wt \in Entries |-> FALSE]
  /\ deletedAfterSrv  = [wt \in Entries |-> FALSE]
  /\ everRefused      = [e \in Entries |-> FALSE]
  /\ lateOldAccepted  = {}
  /\ serverIdActs     = [e \in Entries |-> 0]
  /\ serverWordActs   = [wt \in Entries |-> 0]
  /\ orderViolation   = FALSE
  /\ badStep          = FALSE
  /\ envStable        = FALSE

-----------------------------------------------------------------------------
(* Entry State Transitions — Rules 1, 2, 3 *)

TypeNew(h, e) ==
  /\ ~envStable /\ Alive(h) /\ db[e].state = "absent" /\ intendedVal[e] = 0
  /\ db'          = [db EXCEPT ![e] = Row("open", h, e, 1, FALSE)]
  /\ intendedVal' = [intendedVal EXCEPT ![e] = 1]
  /\ UNCHANGED <<hState, lockHeld, conn, sentOnConn, makerNeverSent, pendingSeq,
                 nextPendingSeq, maker, inSnapshot, wire, oldWires, respToHolder,
                 serverKept, serverVal, placeDeleted, serverKeptWord, discarded,
                 deletedAfterSrv, everRefused, 
                 lateOldAccepted, serverIdActs, serverWordActs,
                 orderViolation, badStep, envStable>>

DirectCommit(h, e) ==
  /\ ~envStable /\ Alive(h) /\ db[e].state = "absent" /\ intendedVal[e] = 0
  /\ nextPendingSeq <= NumEntries
  /\ db'             = [db EXCEPT ![e] = Row("pending", h, e, 1, FALSE)]
  /\ makerNeverSent' = [makerNeverSent EXCEPT ![h] = makerNeverSent[h] \cup {e}]
  /\ pendingSeq'     = [pendingSeq EXCEPT ![e] = nextPendingSeq]
  /\ nextPendingSeq' = nextPendingSeq + 1
  /\ maker'          = [maker EXCEPT ![e] = h]
  /\ intendedVal'    = [intendedVal EXCEPT ![e] = 1]
  /\ UNCHANGED <<hState, lockHeld, conn, sentOnConn, inSnapshot, wire, oldWires,
                 respToHolder, serverKept, serverVal, placeDeleted,
                 serverKeptWord, discarded, deletedAfterSrv, everRefused,
                 lateOldAccepted,
                 serverIdActs, serverWordActs, orderViolation, badStep, envStable>>

TypeIntoDeleted(h, e) ==
  /\ ~envStable /\ Alive(h) /\ db[e].state = "absent" /\ intendedVal[e] = 0
  /\ placeDeleted[e]
  /\ db'          = [db EXCEPT ![e] = Row("returned", NoHolder, e, 1, FALSE)]
  /\ intendedVal' = [intendedVal EXCEPT ![e] = 1]
  /\ UNCHANGED <<hState, lockHeld, conn, sentOnConn, makerNeverSent, pendingSeq,
                 nextPendingSeq, maker, inSnapshot, wire, oldWires, respToHolder,
                 serverKept, serverVal, placeDeleted, serverKeptWord, discarded,
                 deletedAfterSrv, everRefused, 
                 lateOldAccepted, serverIdActs, serverWordActs,
                 orderViolation, badStep, envStable>>

\* Rule 1 & 3: open -> pending.
\* Corrected entry (prior=TRUE) saves changed content (val=2) into a new entry
\* with a new id in the same write that removes the old one.
Commit(h, e) ==
  /\ ~envStable /\ Alive(h) /\ db[e].state = "open" /\ db[e].holder = h
  /\ IF ~db[e].prior THEN
       /\ nextPendingSeq <= NumEntries
       /\ db'             = [db EXCEPT ![e] = Row("pending", h, db[e].wordTag, db[e].val, FALSE)]
       /\ makerNeverSent' = [makerNeverSent EXCEPT ![h] = makerNeverSent[h] \cup {e}]
       /\ pendingSeq'     = [pendingSeq EXCEPT ![e] = nextPendingSeq]
       /\ nextPendingSeq' = nextPendingSeq + 1
       /\ maker'          = [maker EXCEPT ![e] = h]
       /\ UNCHANGED intendedVal
     ELSE IF BreakSameIdOnCorrection THEN
       LET wt == db[e].wordTag
       IN /\ db'             = [db EXCEPT ![e] = Row("pending", h, wt, 2, FALSE)]
          /\ makerNeverSent' = [makerNeverSent EXCEPT ![h] = makerNeverSent[h] \cup {e}]
          /\ intendedVal'    = [intendedVal EXCEPT ![wt] = 2]
          /\ UNCHANGED <<pendingSeq, nextPendingSeq, maker>>
     ELSE
       /\ FreeSlots /= {} /\ nextPendingSeq <= NumEntries
       /\ LET newE == CHOOSE k \in FreeSlots : TRUE
              wt   == db[e].wordTag
          IN /\ db' = [db EXCEPT ![e]    = Row("removed", NoHolder, 0, 0, FALSE),
                                 ![newE] = Row("pending", h, wt, 2, FALSE)]
             /\ makerNeverSent' = [makerNeverSent EXCEPT ![h] = makerNeverSent[h] \cup {newE}]
             /\ pendingSeq'     = [pendingSeq EXCEPT ![newE] = nextPendingSeq]
             /\ nextPendingSeq' = nextPendingSeq + 1
             /\ maker'          = [maker EXCEPT ![newE] = h]
             /\ intendedVal'    = [intendedVal EXCEPT ![wt] = 2]
  /\ UNCHANGED <<hState, lockHeld, conn, sentOnConn, inSnapshot, wire, oldWires,
                 respToHolder, serverKept, serverVal, placeDeleted,
                 serverKeptWord, discarded, deletedAfterSrv, everRefused,
                 lateOldAccepted, serverIdActs,
                 serverWordActs, orderViolation, badStep, envStable>>

Cancel(h, e) ==
  /\ ~envStable /\ Alive(h) /\ db[e].state = "open" /\ db[e].holder = h
  /\ IF db[e].prior THEN
       /\ db' = [db EXCEPT ![e] = Row("returned", NoHolder, db[e].wordTag, db[e].val, FALSE)]
       /\ UNCHANGED discarded
     ELSE
       /\ db' = [db EXCEPT ![e] = Row("removed", NoHolder, 0, 0, FALSE)]
       /\ discarded' = [discarded EXCEPT ![db[e].wordTag] = TRUE]
  /\ UNCHANGED <<hState, lockHeld, conn, sentOnConn, makerNeverSent, pendingSeq,
                 nextPendingSeq, maker, inSnapshot, wire, oldWires, respToHolder,
                 serverKept, serverVal, placeDeleted, intendedVal, serverKeptWord,
                 deletedAfterSrv, everRefused, 
                 lateOldAccepted, serverIdActs, serverWordActs,
                 orderViolation, badStep, envStable>>

UndoPending(h, e) ==
  /\ ~envStable /\ Alive(h) /\ db[e].state = "pending" /\ db[e].holder = h
  /\ e \notin sentOnConn[h]
  /\ IF BreakUndoClaimed THEN TRUE ELSE e \in makerNeverSent[h]
  /\ LET wt == db[e].wordTag
     IN /\ db'             = [db EXCEPT ![e] = Row("removed", NoHolder, 0, 0, FALSE)]
        /\ makerNeverSent' = [makerNeverSent EXCEPT ![h] = makerNeverSent[h] \ {e}]
        /\ discarded'      = [discarded EXCEPT ![wt] = TRUE]
        /\ badStep'        = (badStep \/ serverKept[e] \/ AnyWireHasEntry(e))
  /\ UNCHANGED <<hState, lockHeld, conn, sentOnConn, pendingSeq, nextPendingSeq,
                 maker, inSnapshot, wire, oldWires, respToHolder, serverKept,
                 serverVal, placeDeleted, intendedVal, serverKeptWord,
                 deletedAfterSrv, everRefused, 
                 lateOldAccepted, serverIdActs, serverWordActs,
                 orderViolation, envStable>>

CorrectIt(h, e) ==
  /\ ~envStable /\ Alive(h) /\ db[e].state = "returned" /\ db[e].holder = NoHolder
  /\ db[e].val = 1
  /\ db' = [db EXCEPT ![e] = Row("open", h, db[e].wordTag, db[e].val, TRUE)]
  /\ UNCHANGED <<hState, lockHeld, conn, sentOnConn, makerNeverSent, pendingSeq,
                 nextPendingSeq, maker, inSnapshot, wire, oldWires, respToHolder,
                 serverKept, serverVal, placeDeleted, checkVars>>

Discard(h, e) ==
  /\ ~envStable /\ Alive(h) /\ db[e].state = "returned" /\ db[e].holder = NoHolder
  /\ db'        = [db EXCEPT ![e] = Row("removed", NoHolder, 0, 0, FALSE)]
  /\ discarded' = [discarded EXCEPT ![db[e].wordTag] = TRUE]
  /\ UNCHANGED <<hState, lockHeld, conn, sentOnConn, makerNeverSent, pendingSeq,
                 nextPendingSeq, maker, inSnapshot, wire, oldWires, respToHolder,
                 serverKept, serverVal, placeDeleted, intendedVal, serverKeptWord,
                 deletedAfterSrv, everRefused, 
                 lateOldAccepted, serverIdActs, serverWordActs,
                 orderViolation, badStep, envStable>>

-----------------------------------------------------------------------------
(* Holder Crash/Close, Lock & Atomic Claim — Rule 2 *)

CloseOrCrash(h) ==
  /\ ~envStable /\ Alive(h)
  /\ hState'         = [hState EXCEPT ![h] = "gone"]
  /\ conn'           = [conn EXCEPT ![h] = FALSE]
  /\ sentOnConn'     = [sentOnConn EXCEPT ![h] = {}]
  /\ makerNeverSent' = [makerNeverSent EXCEPT ![h] = {}]
  /\ oldWires'       = IF Len(wire[h]) > 0 THEN oldWires \cup {wire[h]} ELSE oldWires
  /\ wire'           = [wire EXCEPT ![h] = <<>>]
  /\ respToHolder'   = {m \in respToHolder : m.h /= h}
  /\ UNCHANGED <<lockHeld, db, pendingSeq, nextPendingSeq, maker, inSnapshot,
                 serverKept, serverVal, placeDeleted, checkVars>>

ReleaseLock(h) ==
  /\ hState[h] = "gone" /\ lockHeld[h]
  /\ lockHeld' = [lockHeld EXCEPT ![h] = FALSE]
  /\ UNCHANGED <<hState, conn, sentOnConn, makerNeverSent, db, pendingSeq,
                 nextPendingSeq, maker, inSnapshot, wire, oldWires, respToHolder,
                 serverKept, serverVal, placeDeleted, checkVars>>

ClaimDead(h, src) ==
  /\ Alive(h) /\ src /= h /\ ~lockHeld[src]
  /\ LET cSet == {e \in Entries : IsLive(db[e]) /\ db[e].holder = src}
     IN /\ cSet /= {}
        /\ db' = [e \in Entries |->
                    IF e \in cSet THEN
                      IF db[e].state = "open"
                      THEN Row("returned", NoHolder, db[e].wordTag, db[e].val, FALSE)
                      ELSE Row(db[e].state, h, db[e].wordTag, db[e].val, FALSE)
                    ELSE db[e]]
        /\ UNCHANGED <<hState, lockHeld, conn, sentOnConn, makerNeverSent,
                       pendingSeq, nextPendingSeq, maker, inSnapshot, wire,
                       oldWires, respToHolder, serverKept, serverVal,
                       placeDeleted, checkVars>>

-----------------------------------------------------------------------------
(* Network (Pipelined FIFO), Server & Snapshots — Rules 2, 3, 6 *)

Connect(h) ==
  /\ Alive(h) /\ ~conn[h]
  /\ conn' = [conn EXCEPT ![h] = TRUE]
  /\ UNCHANGED <<hState, lockHeld, sentOnConn, makerNeverSent, db, pendingSeq,
                 nextPendingSeq, maker, inSnapshot, wire, oldWires, respToHolder,
                 serverKept, serverVal, placeDeleted, checkVars>>

Disconnect(h) ==
  /\ ~envStable /\ conn[h]
  /\ (Len(wire[h]) = 0 \/ Cardinality(oldWires) < 1)
  /\ conn'         = [conn EXCEPT ![h] = FALSE]
  /\ sentOnConn'   = [sentOnConn EXCEPT ![h] = {}]
  /\ oldWires'     = IF Len(wire[h]) > 0 THEN oldWires \cup {wire[h]} ELSE oldWires
  /\ wire'         = [wire EXCEPT ![h] = <<>>]
  /\ respToHolder' = {m \in respToHolder : m.h /= h}
  /\ UNCHANGED <<hState, lockHeld, makerNeverSent, db, pendingSeq, nextPendingSeq,
                 maker, inSnapshot, serverKept, serverVal, placeDeleted, checkVars>>

\* Rule 6: an answer that does not come in time ends the connection.
AnswerTimeout(h) ==
  /\ Alive(h) /\ conn[h]
  /\ \E e \in sentOnConn[h] :
       /\ ~SeqHasEntry(wire[h], e)
       /\ \A m \in respToHolder : ~(m.h = h /\ m.e = e)
  /\ conn'         = [conn EXCEPT ![h] = FALSE]
  /\ sentOnConn'   = [sentOnConn EXCEPT ![h] = {}]
  /\ oldWires'     = IF Len(wire[h]) > 0 THEN oldWires \cup {wire[h]} ELSE oldWires
  /\ wire'         = [wire EXCEPT ![h] = <<>>]
  /\ respToHolder' = {m \in respToHolder : m.h /= h}
  /\ UNCHANGED <<hState, lockHeld, makerNeverSent, db, pendingSeq, nextPendingSeq,
                 maker, inSnapshot, serverKept, serverVal, placeDeleted, checkVars>>

\* Rule 2 (session.ts:1075): send in pendingSeq order WITHOUT waiting for answers
\* (every earlier pending entry of h must already be in sentOnConn[h]).
Send(h, e) ==
  /\ Alive(h) /\ conn[h] /\ db[e].state = "pending"
  /\ IF BreakAnyHolderSends THEN TRUE ELSE db[e].holder = h
  /\ e \notin sentOnConn[h]
  /\ \A e1 \in Entries :
       (db[e1].state = "pending" /\ db[e1].holder = h
        /\ pendingSeq[e1] < pendingSeq[e]) => e1 \in sentOnConn[h]
  /\ sentOnConn'     = [sentOnConn EXCEPT ![h] = sentOnConn[h] \cup {e}]
  /\ makerNeverSent' = [makerNeverSent EXCEPT ![h] = makerNeverSent[h] \ {e}]
  /\ wire'           = [wire EXCEPT ![h] = Append(wire[h], [e |-> e, wt |-> db[e].wordTag, val |-> db[e].val])]
  /\ IF BreakRemoveBeforeAnswer THEN
       /\ db'      = [db EXCEPT ![e] = Row("removed", NoHolder, 0, 0, FALSE)]
       /\ badStep' = TRUE
     ELSE
       /\ UNCHANGED db
       /\ badStep' = (badStep \/ (db[e].holder /= h))
  /\ UNCHANGED <<hState, lockHeld, conn, pendingSeq, nextPendingSeq, maker,
                 inSnapshot, oldWires, respToHolder, serverKept, serverVal,
                 placeDeleted, intendedVal, serverKeptWord, discarded,
                 deletedAfterSrv, everRefused, 
                 lateOldAccepted, serverIdActs, serverWordActs,
                 orderViolation, envStable>>

DeletePlace(wt) ==
  /\ ~envStable /\ intendedVal[wt] > 0 /\ ~placeDeleted[wt]
  /\ placeDeleted'    = [placeDeleted EXCEPT ![wt] = TRUE]
  /\ deletedAfterSrv' = [deletedAfterSrv EXCEPT ![wt] = deletedAfterSrv[wt] \/ (serverKeptWord[wt] > 0)]
  /\ UNCHANGED <<hState, lockHeld, conn, sentOnConn, makerNeverSent, db,
                 pendingSeq, nextPendingSeq, maker, inSnapshot, wire, oldWires,
                 respToHolder, serverKept, serverVal, intendedVal, serverKeptWord,
                 discarded, everRefused, 
                 lateOldAccepted, serverIdActs, serverWordActs,
                 orderViolation, badStep, envStable>>

\* Rule 6: Server pops the head of a live holder's FIFO wire or an old socket's FIFO tail.
\* Remembers ONLY "yes" (idempotent repeat); a repeated "no" may be judged again.
ServerAcceptFromLive(h) ==
  /\ Len(wire[h]) > 0
  /\ LET req == Head(wire[h])
     IN /\ wire' = [wire EXCEPT ![h] = Tail(wire[h])]
        /\ IF serverKept[req.e] THEN
             /\ badStep' = (badStep \/ (serverVal[req.e] /= req.val))
             /\ UNCHANGED <<serverKept, serverVal, serverKeptWord, serverIdActs,
                            serverWordActs, orderViolation, lateOldAccepted>>
           ELSE
             /\ ~placeDeleted[req.wt]
             /\ serverKept'     = [serverKept EXCEPT ![req.e] = TRUE]
             /\ serverVal'      = [serverVal EXCEPT ![req.e] = req.val]
             /\ serverKeptWord' = [serverKeptWord EXCEPT ![req.wt] = req.val]
             /\ serverIdActs'   = [serverIdActs EXCEPT ![req.e] = serverIdActs[req.e] + 1]
             /\ serverWordActs' = [serverWordActs EXCEPT ![req.wt] = serverWordActs[req.wt] + 1]
             /\ orderViolation' = (orderViolation \/ OrderBrokenOnAccept(req.e))
             /\ UNCHANGED <<badStep, lateOldAccepted>>
        /\ IF conn[h] /\ req.e \in sentOnConn[h]
           THEN respToHolder' = respToHolder \cup {[h |-> h, e |-> req.e, ans |-> "yes"]}
           ELSE UNCHANGED respToHolder
        /\ UNCHANGED <<hState, lockHeld, conn, sentOnConn, makerNeverSent, db,
                       pendingSeq, nextPendingSeq, maker, inSnapshot, oldWires,
                       placeDeleted, intendedVal, discarded, deletedAfterSrv,
                       everRefused, 
                       envStable>>

ServerAcceptFromOld(s) ==
  /\ s \in oldWires /\ Len(s) > 0
  /\ LET req == Head(s)
         rest == Tail(s)
     IN /\ oldWires' = (oldWires \ {s}) \cup (IF Len(rest) > 0 THEN {rest} ELSE {})
        /\ IF serverKept[req.e] THEN
             /\ badStep' = (badStep \/ (serverVal[req.e] /= req.val))
             /\ UNCHANGED <<serverKept, serverVal, serverKeptWord, serverIdActs,
                            serverWordActs, orderViolation, lateOldAccepted>>
           ELSE
             /\ ~placeDeleted[req.wt]
             /\ serverKept'     = [serverKept EXCEPT ![req.e] = TRUE]
             /\ serverVal'      = [serverVal EXCEPT ![req.e] = req.val]
             /\ serverKeptWord' = [serverKeptWord EXCEPT ![req.wt] = req.val]
             /\ serverIdActs'   = [serverIdActs EXCEPT ![req.e] = serverIdActs[req.e] + 1]
             /\ serverWordActs' = [serverWordActs EXCEPT ![req.wt] = serverWordActs[req.wt] + 1]
             /\ orderViolation' = (orderViolation \/ OrderBrokenOnAccept(req.e))
             /\ lateOldAccepted' = IF everRefused[req.e] THEN lateOldAccepted \cup {req.wt}
                                   ELSE lateOldAccepted
             /\ UNCHANGED badStep
        /\ UNCHANGED <<hState, lockHeld, conn, sentOnConn, makerNeverSent, db,
                       pendingSeq, nextPendingSeq, maker, inSnapshot, wire,
                       respToHolder, placeDeleted, intendedVal, discarded,
                       deletedAfterSrv, everRefused, 
                       envStable>>

ServerRefuseFromLive(h) ==
  /\ Len(wire[h]) > 0
  /\ LET req == Head(wire[h])
     IN /\ ~serverKept[req.e]
        /\ (AllowTransientRefusal \/ placeDeleted[req.wt])
        /\ wire'        = [wire EXCEPT ![h] = Tail(wire[h])]
        /\ everRefused' = [everRefused EXCEPT ![req.e] = TRUE]
        /\ IF conn[h] /\ req.e \in sentOnConn[h]
           THEN respToHolder' = respToHolder \cup {[h |-> h, e |-> req.e, ans |-> "no"]}
           ELSE UNCHANGED respToHolder
        /\ UNCHANGED <<hState, lockHeld, conn, sentOnConn, makerNeverSent, db,
                       pendingSeq, nextPendingSeq, maker, inSnapshot, oldWires,
                       serverKept, serverVal, placeDeleted, intendedVal,
                       serverKeptWord, discarded, deletedAfterSrv, 
                       lateOldAccepted, serverIdActs,
                       serverWordActs, orderViolation, badStep, envStable>>

ServerRefuseFromOld(s) ==
  /\ s \in oldWires /\ Len(s) > 0
  /\ LET req == Head(s)
         rest == Tail(s)
     IN /\ ~serverKept[req.e]
        /\ (AllowTransientRefusal \/ placeDeleted[req.wt])
        /\ oldWires'    = (oldWires \ {s}) \cup (IF Len(rest) > 0 THEN {rest} ELSE {})
        /\ everRefused' = [everRefused EXCEPT ![req.e] = TRUE]
        /\ UNCHANGED <<hState, lockHeld, conn, sentOnConn, makerNeverSent, db,
                       pendingSeq, nextPendingSeq, maker, inSnapshot, wire,
                       respToHolder, serverKept, serverVal, placeDeleted,
                       intendedVal, serverKeptWord, discarded, deletedAfterSrv,
                       
                       lateOldAccepted, serverIdActs, serverWordActs,
                       orderViolation, badStep, envStable>>

\* Answer lost while the connection stands (conn[m.h] stays TRUE).
AnswerLost(m) ==
  /\ ~envStable /\ m \in respToHolder
  /\ respToHolder' = respToHolder \ {m}
  /\ UNCHANGED <<hState, lockHeld, conn, sentOnConn, makerNeverSent, db,
                 pendingSeq, nextPendingSeq, maker, inSnapshot, wire, oldWires,
                 serverKept, serverVal, placeDeleted, checkVars>>

ReceiveYes(m) ==
  /\ m \in respToHolder /\ m.ans = "yes" /\ Alive(m.h)
  /\ respToHolder' = respToHolder \ {m}
  /\ sentOnConn'   = [sentOnConn EXCEPT ![m.h] = sentOnConn[m.h] \ {m.e}]
  /\ IF db[m.e].state = "pending" /\ db[m.e].holder = m.h THEN
       LET wt == db[m.e].wordTag
       IN IF (wt \in NeedsSnapshot) /\ ~BreakRemoveBeforeSnapshot THEN
            /\ db' = [db EXCEPT ![m.e] = Row("confirmed", m.h, wt, db[m.e].val, FALSE)]
            /\ UNCHANGED badStep
          ELSE
            /\ db' = [db EXCEPT ![m.e] = Row("removed", NoHolder, 0, 0, FALSE)]
            /\ badStep' = (badStep \/ ((wt \in NeedsSnapshot) /\ m.e \notin inSnapshot))
     ELSE UNCHANGED <<db, badStep>>
  /\ UNCHANGED <<hState, lockHeld, conn, makerNeverSent, pendingSeq, nextPendingSeq,
                 maker, inSnapshot, wire, oldWires, serverKept, serverVal,
                 placeDeleted, intendedVal, serverKeptWord, discarded,
                 deletedAfterSrv, everRefused, 
                 lateOldAccepted, serverIdActs, serverWordActs,
                 orderViolation, envStable>>

ReceiveNo(m) ==
  /\ m \in respToHolder /\ m.ans = "no" /\ Alive(m.h)
  /\ respToHolder' = respToHolder \ {m}
  /\ sentOnConn'   = [sentOnConn EXCEPT ![m.h] = sentOnConn[m.h] \ {m.e}]
  /\ IF db[m.e].state = "pending" /\ db[m.e].holder = m.h
     THEN db' = [db EXCEPT ![m.e] = Row("returned", NoHolder, db[m.e].wordTag, db[m.e].val, FALSE)]
     ELSE UNCHANGED db
  /\ UNCHANGED <<hState, lockHeld, conn, makerNeverSent, pendingSeq, nextPendingSeq,
                 maker, inSnapshot, wire, oldWires, serverKept, serverVal,
                 placeDeleted, checkVars>>

SnapshotStored(e) ==
  /\ serverKept[e] /\ e \notin inSnapshot
  /\ inSnapshot' = inSnapshot \cup {e}
  /\ UNCHANGED <<hState, lockHeld, conn, sentOnConn, makerNeverSent, db,
                 pendingSeq, nextPendingSeq, maker, wire, oldWires, respToHolder,
                 serverKept, serverVal, placeDeleted, checkVars>>

RemoveConfirmed(h, e) ==
  /\ Alive(h) /\ db[e].state = "confirmed" /\ db[e].holder = h /\ e \in inSnapshot
  /\ db' = [db EXCEPT ![e] = Row("removed", NoHolder, 0, 0, FALSE)]
  /\ UNCHANGED <<hState, lockHeld, conn, sentOnConn, makerNeverSent, pendingSeq,
                 nextPendingSeq, maker, inSnapshot, wire, oldWires, respToHolder,
                 serverKept, serverVal, placeDeleted, checkVars>>

Stabilize ==
  /\ AllowStabilize /\ ~envStable /\ HasAlive
  /\ envStable' = TRUE
  /\ UNCHANGED <<hState, lockHeld, conn, sentOnConn, makerNeverSent, db,
                 pendingSeq, nextPendingSeq, maker, inSnapshot, wire, oldWires,
                 respToHolder, serverKept, serverVal, placeDeleted, intendedVal,
                 serverKeptWord, discarded, deletedAfterSrv, everRefused,
                 
                 lateOldAccepted, serverIdActs, serverWordActs, orderViolation,
                 badStep>>

-----------------------------------------------------------------------------
(* Next-state relation, Invariants & Liveness *)

Next ==
  \/ \E h \in Holders, e \in Entries :
       TypeNew(h, e) \/ DirectCommit(h, e) \/ TypeIntoDeleted(h, e)
       \/ Commit(h, e) \/ Cancel(h, e) \/ UndoPending(h, e)
       \/ CorrectIt(h, e) \/ Discard(h, e) \/ Send(h, e) \/ RemoveConfirmed(h, e)
  \/ \E h \in Holders :
       CloseOrCrash(h) \/ ReleaseLock(h) \/ Connect(h) \/ Disconnect(h)
       \/ AnswerTimeout(h) \/ ServerAcceptFromLive(h) \/ ServerRefuseFromLive(h)
  \/ \E h, src \in Holders : ClaimDead(h, src)
  \/ \E e \in Entries : DeletePlace(e) \/ SnapshotStored(e)
  \/ \E s \in oldWires : ServerAcceptFromOld(s) \/ ServerRefuseFromOld(s)
  \/ \E m \in respToHolder : AnswerLost(m) \/ ReceiveYes(m) \/ ReceiveNo(m)
  \/ Stabilize

Spec == Init /\ [][Next]_vars

\* 1. Every word is in an entry, on the server, discarded, or deleted after server had it
\*    (excepting KnownAndLeft by name when late old copy overwrites corrected val).
Inv1_WordPlace ==
  \A wt \in Entries :
    (intendedVal[wt] > 0 /\ ~KnownAndLeft(wt)) =>
      \/ (\E e \in Entries : IsLive(db[e]) /\ db[e].wordTag = wt /\ db[e].val = intendedVal[wt])
      \/ serverKeptWord[wt] = intendedVal[wt]
      \/ discarded[wt]
      \/ deletedAfterSrv[wt]

\* 2. Never two live entries for the same words; never two holders sending one entry.
Inv2_OnePlaceOneHolder ==
  /\ ~badStep
  /\ \A wt \in Entries :
       Cardinality({e \in Entries : IsLive(db[e]) /\ db[e].wordTag = wt}) <= 1
  /\ \A e \in Entries :
       Cardinality({h \in Holders : e \in sentOnConn[h]}) <= 1

\* 3. Only the steps of rule 3 (returned has no holder; others have one).
Inv3_Rule3 ==
  /\ ~badStep
  /\ \A e \in Entries :
       IsLive(db[e]) => ((db[e].state = "returned") <=> (db[e].holder = NoHolder))

\* 5. Server acts at most once on each entry id, and at most once on each logical word
\*    except in the named KnownAndLeft case.
Inv5_ServerAtMostOnce ==
  /\ \A e \in Entries  : serverIdActs[e] <= 1
  /\ \A wt \in Entries : ~KnownAndLeft(wt) => serverWordActs[wt] <= 1

\* Order invariant: server never accepts a later entry of one maker before an
\* earlier entry of the same maker that it had not refused (and was not undone).
Inv_ServerOrder == ~orderViolation

Fairness ==
  /\ \A h \in Holders :
       WF_vars(ReleaseLock(h)) /\ WF_vars(AnswerTimeout(h)) /\ WF_vars(Connect(h))
       /\ WF_vars(ServerAcceptFromLive(h) \/ ServerRefuseFromLive(h))
  /\ \A h, src \in Holders : WF_vars(ClaimDead(h, src))
  /\ \A h \in Holders, e \in Entries : WF_vars(Send(h, e)) /\ WF_vars(RemoveConfirmed(h, e))
  /\ \A e \in Entries : WF_vars(SnapshotStored(e))
  /\ WF_vars(\E s \in oldWires : ServerAcceptFromOld(s) \/ ServerRefuseFromOld(s))
  /\ WF_vars(\E m \in respToHolder : ReceiveYes(m) \/ ReceiveNo(m))

LiveSpec == Spec /\ Fairness

NoDeadOpen        == \A e \in Entries : db[e].state = "open" => Alive(db[e].holder)
NoPending         == \A e \in Entries : db[e].state /= "pending"
NoConfirmed       == \A e \in Entries : db[e].state /= "confirmed"
NoWordInTwoPlaces == \A wt \in Entries :
                       ~KnownAndLeft(wt) =>
                         ~(\E e \in Entries : IsLive(db[e]) /\ db[e].wordTag = wt
                                              /\ serverKeptWord[wt] > 0)

Liveness ==
  envStable ~> (NoDeadOpen /\ NoPending /\ NoConfirmed /\ NoWordInTwoPlaces)

Symmetry == Permutations(Holders)

=============================================================================
