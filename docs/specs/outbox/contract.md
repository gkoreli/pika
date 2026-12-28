# The contract of the outbox

This page is the measure. [TLA+](./tla/README.md) checks the rules, a model test checks the code, and a reader can hold it in the head.

**In one sentence:** what you wrote and the server does not have yet lives in exactly one entry, and an entry has one state, one holder and one revision.

**Words.** *You* are the person. An *address* is the document or conversation that something was written for. A *holder* is one address opened in one window; it has a Web Lock of its own while it is open, which says that it lives, and a place of its own in each store, a row in the database and a key in localStorage, which say that it may write there. The background sender, which sends for documents nobody has open, is a holder like any other. The *copy* is what a holder puts into localStorage when its page may end.

## Where each fact lives, and nowhere else

| Fact | Its only place |
|---|---|
| What waits, and what is to happen with it | the entry |
| Who may change an entry, and who changed it last | its row in the database |
| Whether a holder may still write | its own row in the database, and its own key in localStorage without the mark "over" |
| What the device does not have yet | the dirty set of the holder |
| What of an entry has left the memory of the page, stored or copied | the holder, by revision; it goes with the entry |
| Under which number an entry was sent on this connection | the session: a map from id to number, nothing else; it ends with the connection |
| Whether an entry may have been sent before | the holder that made it knows; one that was loaded or claimed counts as sent |
| Whether the server has it | the server's answer to the entry's id |
| Lists, counts, "not saved", the question before leaving | computed from entries each time |

## Rules

1. **One place.** A field that you write in is one entry; in running text every change is one. An entry keeps its id to the end, and an id stands for one content once it may have been sent. "Correct it" opens the returned entry under its own id; what you then save is a new entry with a new id, in the write that removes the old one. An edit that a reload cannot repeat, such as a paste over a range, is an entry too; a later holder cannot send it and returns it.
2. **One holder.** An `open`, `pending` or `confirmed` entry names its holder. Only the holder takes it into its page, changes, sends and settles it. Other windows count it and say that it waits in another window. A `returned` entry has no holder.
   - **Claim** is the only way to another holder. It needs the free lock of the old one and has three steps. **End:** it marks the old holder as over in localStorage; from then on that holder changes nothing in either store, so what it left stands still. **Take:** in one transaction it takes the copy, then the entries, and deletes the row of the old holder. **Clean up:** it deletes the copy and the key, and the mark last. Whoever finds a claim that stopped half way does it again; taking the same thing twice changes nothing. From a copy, a change is taken unless somebody else has changed that entry since. Nothing else takes from a copy; lists may count what is in it. A returned entry is claimed when you correct or discard it. Of two claims the first wins and the second is told.
   - Whoever opens an address waits for the locks of its other holders and claims when one is free. Whoever is connected does the same for addresses nobody has open.
   - Claimed entries are first taken into the page, all kinds in one way, also at the start. What is not sent yet then goes in the order in which it became `pending`.
   - **A holder is over when its place is gone.** Opening creates the key at once, and the row goes into the first transaction that succeeds; until then the database may be slow or full, and the copy alone counts. Before every write and every copy, in the same step, and each time the page is shown, the holder looks whether its key is there and not marked. Every write also looks for its row inside its own transaction, once the row has been stored; without it the write is refused whole. (The key alone is not enough: a browser does not promise when another process sees a change of localStorage, while transactions of the database have one order for all.) The place goes by a claim, when you delete the document, or when the holder closes and leaves nothing behind.
   - When a page finds that its holder is over, it opens the address anew, also while it is being hidden or closed. It ends the holder itself when the browser ends its lock or when the page comes back from the back/forward cache. The new holder takes with it whatever never left the memory of this page, neither stored nor copied, since nobody else can have it: a new entry as it is, and newer content of an entry that did leave as a new entry with a new id. The older content is with whoever claimed it, and may stay listed as returned. A field keeps its words on the screen; what you save from there is a new entry.
   - A holder that closes first stores what is dirty, or puts it into its copy, and then gives up its lock, also when the page stays.
   - If a claim cannot be stored because the device is full, the window keeps the old holder's lock, takes the entries into its page and sends them.
   - When you delete a document, or throw away what waits for it, all its entries are removed and the rows of all its holders go, in one transaction, and after it their keys.
   - Without Web Locks (plain http), opening claims everything, and the older window is over at its next write; it opens the address anew without claiming, so that two windows do not take it from each other for ever. Without storage, a window is alone.
3. **Four states, and only these steps.** One function makes them; every other step is an error.
   - new to open, pending or returned; new to confirmed only for text of others that an own edit builds on
   - open to pending (sent off), returned (cannot be saved, or its holder is over), removed (cancelled)
   - pending to confirmed (the server has it, a snapshot is due), returned (refused, or what it was written into is gone), removed (the server has it and nothing else is needed; its maker undid it and never sent it; you threw it away; or it was refused and has no words that could be listed)
   - confirmed to removed (a stored snapshot contains it)
   - returned to open ("Correct it"), removed (discarded)
   - any state to removed, when its content went into another entry in the same write
4. **Nothing comes back.** A write is taken whole or refused whole. It is taken only while its holder has its place (rule 2). A returned entry has no holder: a change to it is taken only if nobody else changed it since this holder saw it or wrote it; losing it ends nobody, and new words in the refused write are listed as returned. Of two changes by one holder the higher revision wins, and one that is there already counts as stored. A removal is a change: the row then says "removed". Whoever opens an address deletes these rows if it has not written or copied anything itself yet and, in the same transaction, is the only holder of the address in both stores: then nothing older can still arrive.
5. **All or nothing.** What belongs together is one write for one address, and each write is its own transaction, so one that does not fit holds back no other. Entries changed in one write stay together until it is stored; a later change to one of them joins it. When the page is hidden or ends, everything dirty goes into the copy, one value per holder, before the event returns; while the page is hidden, every change renews it. The copy may leave out only what explains (text of others, the source of a paste). It is emptied when what is in it is stored; the key stays.
6. **Confirmed means kept.** The server says yes only to what it keeps where you can find it: in the document, or in its history. Table edits and comments carry their entry's id, and the server acts once on it; a repeated yes gets the same answer, even if the thing was deleted since. A repeated no may be judged again. Running text needs no id, since Yjs applies a change once. An answer that does not come in time ends the connection, and the entry is sent again on the next.
7. **Errors are loud and small.** A step that is not allowed, or a row that cannot be read, is an error with the entry's id, and the entry is listed with its words. It stops that entry and no other. One exception, as today: if the server refuses a change of running text, the document says that it cannot save, because later letters build on it; what waits stays and can be exported.

**What may be lost:** what the device has not stored yet when a visible page crashes; while the device stores, that is at most the last 200 ms. The same when a page ends while localStorage is full, or when a document closes while both the database and localStorage are full. In running text, what was written later on top of a lost change is lost with it. If the device cannot store, the field says so and leaving asks.

**Known and left:** a request on an earlier connection arrives after the same entry was sent again on a later one and refused there, and the server accepts it. If you corrected the entry meanwhile, the server has both. It needs no crash and no second window, but a refusal that is not repeated and a request that is on its way longer than a person takes to correct.

Also known: a page that lost its lock without knowing it, and that in the same moment still sees an old state of localStorage from another process. If its row was never stored, it can bring back an entry that was discarded elsewhere; if it writes its copy just after the claimer has read it, what was written last is lost. Both need the lost lock, the claim and the stale view within milliseconds.

Also known: an entry that the server already has can be listed as returned, when the page crashed before the device had stored that it was sent.

Also known: if an entry is taken in memory on a full device and discarded or settled before the database has space again, and the page closes or crashes while the database is still full, the old holder's copy or database row still stands and the entry can show up again on the next opening.

Also known: without Web Locks (plain http), if both the database and localStorage are full at the same time, a window cannot mark an older holder over in either store and leaves its entries until one store has space.

Also known: if a page freezes while localStorage is full, an in-flight database write finishes silently before the page wakes, its lock is lost and claimed elsewhere, and the page then closes without waking while localStorage has space again, it cannot know the write finished and may copy the same words again as a second entry.

**Messages, pictures, and repository files:** a receiver that does not know entry ids (an older node without `message-id`, or an older room server that returns its own id) gets no automatic second send; on a lost answer the message returns to its field with its words intact. For receivers that do know ids, an unanswered message is resent automatically with the same id while under five minutes old, and returns to its field if older. Pictures, mentions, urgency, and reply targets of a message live inside its entry and leave with it. Repository file buffers keep their own editing lifecycle and share the outbox's database store, window locks, and claim; choosing "Use the file's" stores the words taken out as a `returned` entry.

## How we know that it holds

- **TLA+** checks rules 1 to 6 with every order of events for a few holders and entries ([tla/](./tla/README.md)).
- **The model test** checks the code: random sequences from a seed, over the real LiveSession, LiveTable and Outbox on one fake browser, with the real authorities as server. After every step: each word is in an entry or on the server, or you threw it away, or somebody deleted it after the server had it; it is on the server at most once and listed at most once. At rest no word is in two places and nothing waits. Every fault that TLA+ found is a named case.
- When either finds a fault, the question is first which rule was broken and why it could be. A special case for one sequence is not a repair.
- **The browser suite** stays for what neither can see: input methods, focus, the real order of events and locks.
