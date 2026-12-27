# src/connector/CLAUDE.md — Connectors

A collection kept in step with a backend of its own through two handlers. The rules of the core are in [src/CLAUDE.md](../CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/connector/connector.js @alexify/syncom/connector — replicate(db, { name, collection, pull, push, live, retryTime, maxRetryTime,
                          batchSize, modifier, resolve }): pulled documents landed as one transaction a page (`source:
                          connector:<name>`), a document that cannot land refused by name, the collection's turns pushed as rows
                          with what the backend was assumed to hold (the canonical text of the backend's shape per sid), conflicts
                          the backend wins, rows refused by name parked (kept with the checkpoint, listed by `parked`), a state
                          the database refused never learned, what a handler that looks back read again (`reread`) passed over
                          where it is known, the checkpoint `{ pull, pushed }` in the `connector` kv namespace —
                          requires symbols.js, engine.js, shape.js, errors.js, hooks.js, emitter.js, same.js, many-writers.js only
src/connector/same.js     canonical, same — the zone's one "the same reading" (keys sorted, an object read through its toJSON() as JSON
                          reads it, a BigInt thrown), kept apart from shape.js's canonical so an adapter weighs nothing of the core —
                          no requires
src/connector/lookback.js checkLookback, lookbackPull — what the four adapters whose cursor is a timestamp share: a pull run that starts
                          `lookback` ms before its checkpoint, the checkpoint never behind (`from` while a run is under way), `reread`
                          for the connector — requires argument-errors.js only
src/connector/jsonfile.js jsonFile(store, { poll }) — one JSON file as a backend, what the two drives share: `n` the position of a document's
                          newest write, the ETag the compare-and-set (412 or 409 read again and tried RETRIES times; an empty text an
                          empty collection), a probe for the stream; requester — the fetch with the common headers that throws with the
                          status — requires same.js and argument-errors.js only
src/connector/couchdb.js  @alexify/syncom/connector/couchdb — couchdb({ url, fetch, headers, longpoll }): the handlers over one CouchDB
                          database through an injected fetch — _changes with the documents, a long poll from the checkpoint as the
                          stream (asked again after a pause doubled up to a minute, ±25 %; a 4xx that will not change ends it, END),
                          _bulk_docs with the revisions last seen, a conflict read back, a probe read back, another refusal the row's
                          `{ sid, error }`; credentials in the url moved to the Authorization header — requires argument-errors.js only
src/connector/graphql.js  @alexify/syncom/connector/graphql — graphql({ url, fetch, headers, request, pull, push, stream }): the application's
                          queries posted and their answers read by its functions; one adapter for every schema — requires argument-errors.js only
src/connector/mongodb.js  @alexify/syncom/connector/mongodb — mongodb({ collection, changes, lookback, now }): the handlers over one
                          collection of the injected driver — _rev, _deleted, _updated the adapter's fields, a change stream the signal
                          (its error or close END), a server's code on a document the row's `{ sid, error }` — requires lookback.js and argument-errors.js only
src/connector/supabase.js @alexify/syncom/connector/supabase — supabase({ client, table, primaryKey, modifiedColumn, deletedColumn, schema,
                          channel, stream, lookback, now }): the handlers over one table through the injected client — PostgREST with the
                          modified column as the compare-and-set, Realtime's postgres_changes the signal (the channel's error, timeout or
                          close END), a code of the database's on a row the row's `{ sid, error }` — requires lookback.js and argument-errors.js only
src/connector/firestore.js @alexify/syncom/connector/firestore — firestore({ sdk, database, collection, stampField, deletedField, stream,
                          lookback }): the handlers over one collection through the injected modular SDK — the server stamp and a
                          tombstone the adapter's fields, a cursor after the checkpoint, a transaction per 500 rows a push, onSnapshot the
                          signal (its error END), a sid or a body the SDK refuses the row's `{ sid, error }` — requires same.js, lookback.js and argument-errors.js only
src/connector/appwrite.js @alexify/syncom/connector/appwrite — appwrite({ client, databases, Query, databaseId, collectionId, deletedField,
                          stream, lookback }): the handlers over one collection through the injected SDK — $updatedAt the position, a
                          boolean attribute the tombstone, a read then a write the push, a 400 the row's `{ sid, error }`, Realtime the
                          signal — requires same.js, lookback.js and argument-errors.js only
src/connector/gdrive.js   @alexify/syncom/connector/gdrive — gdrive({ fetch, token, headers, name, fileId, folder, endpoint, poll }): one JSON
                          file of the collection in the user's Drive (the application data folder) through an injected fetch — the oldest
                          by createdTime, the v2 metadata's ETag, alt=media, the media upload under If-Match (never without: no ETag is
                          a 428, the file read all the same), a create listed again (an older file wins, ours deleted), a file found
                          where the last read found none a 412 — requires jsonfile.js and argument-errors.js only
src/connector/onedrive.js @alexify/syncom/connector/onedrive — onedrive({ fetch, token, headers, path, drive, endpoint, poll }): one JSON file
                          of the collection in the user's OneDrive through Microsoft Graph — root:/<path> for the eTag, /content, PUT
                          under If-Match or, for a file not known, conflictBehavior=fail (a 409 another device's) — requires jsonfile.js and argument-errors.js only
```

## Rules

- **A pull is a write of this node; an echo is no write; the backend's state is what a document is judged against.**
  What the backend hands over lands through `db.transact` as `set`/`delete` stamped here — a pulled record reaches
  every peer like a local one, and the backend never sees an op or a meta — under `source: 'connector:<name>'`,
  which the connector's own `transaction` listener passes (never pushed back). A document is judged against
  `#known` (the backend's state as the canonical text of ITS shape, before `modifier.pull`), never against the
  record alone (`#judge`, inside a turn, so a push never judges under it — the rule on turns below): the text known
  is an echo (`#assumedText`) — this node's own write come back — and makes no op; over a pending edit it changes
  nothing (the push compares the edit against it), and over a record that reads otherwise with nothing pending it
  lands after all (a landing that never happened); another text over a pending edit is a conflict (`#decide`: the
  backend wins or `resolve`; `#landResolution` in the page's transaction under the `:resolve` actor, the `conflict`
  event after it) — never a silent write over the edit; another text over a record with nothing pending lands
  unless the record reads so already (`isSame`). Comparing the document with the record instead (as the first
  version did) overwrote an unpushed edit with the backend's older state. `$type` never leaves (`plain`) and is
  laid back on what comes in. A pulled document that is no document (`documentOf`: a sid, an object or `deleted`) is
  said (`connector.document.malformed`) and left out, never the page. A document is judged one by one, before
  the transaction and inside it (`#judge`): another collection's record (`seam.row(sid).type`, a tombstone's too —
  a backend's tombstone never deletes a record of another collection), a sealed one (`row.encrypted`: a connector
  never reads it through the decrypting `get`), a value with no JSON text (`textOf` throws: a BigInt — the known
  text is the canonical of the RAW value, `same.js`'s canonical reading an object through its `toJSON()` as JSON
  does, so a Date is its ISO text and never `{}`), a `modifier.pull` that throws, what it answers that is no JSON
  (`isJson` AFTER the modifier, `#shaped`: a Date or an SDK's class is never flattened, and a modifier is where an
  application converts it — the check once ran before it and refused what the modifier was written to convert), and
  the engine's own refusal at `tx.set`/`tx.delete` (a validator's, a field's) are each `#refuse('pull', sid, reason,
cause)` — the `refused` event, `connector.document.refused`,
  `stats.refused` — and the rest of the page lands, the checkpoint moving past it. Only a landing that fails WHOLE
  (the engine, the database closing) is the pull's failure (`#failed('pull')`): the checkpoint stays, the page is
  tried again. Never let a throw of one document stop a page, and never let a page's failure move the checkpoint.
  A state is learned (`#learn`) only AFTER it landed — the page's `learned` pairs once its transaction has, a
  resolution once `#landResolution` did — and a document refused for what it holds (every reason but `collection`
  and `sealed`) is NOT learned: NOBODY WINS (the user's decision). Its sid joins `#unlanded` (saved with the
  checkpoint as `refused`), so a later local edit goes with the state known assumed and meets the backend's version as
  a conflict `resolve` decides, and an edit of it counts as pending in `#judge` though nothing else remembers it
  (`#quiet`: the record against the state known — a parked row, a restart); `reSync()` asks first (`#reask`, on the
  pull queue): a record still as last landed is PROBED through the push handler and the answer judged by `#judge`, in the probe's own turn
  (landed, or refused again), one edited since goes pending. `#learn` clears the sid, and so does an echo. Learning
  before `tx.set` (as the first version did) made a refused state the backend's: never pulled again, and a local
  edit pushed over the backend with no conflict.
- **A push follows the turns and assumes the backend's state.** Every `transaction` event but this connector's own
  pulls hands the records of the collection it changed (the row's type, a purge's `type`; never a sealed one) to
  `#pending`, a Map of sid → the log position BEFORE the turn (`#last`, the newest turn heard); one push is in flight
  at a time, `batchSize` rows a call, a row `{ sid, data, deleted, assumed }` — `assumed` the backend's state as this
  node last knew it, for a compare-and-set backend. `#known` holds that state per sid as the CANONICAL TEXT of the
  backend's shape (`modifier.push` applied; a pulled document before `modifier.pull`), null for nothing held: a row
  whose text equals it has nothing to say and leaves `#pending` without a call (`#rowsOf`) — that is how a resolution
  the backend won, or a turn that leaves the record as the backend holds it, makes no second write. The handler's
  answer is judged row by row (`#answered`): a row not answered is the backend's now (`#learn`); `{ sid, error }` is a
  row refused by name — parked (`#park`: out of pending, `#parked`, the `refused` event with the error's code),
  tried again by a turn of the record or `reSync()`; a record `modifier.push` throws on (`#rowsOf`) is parked the same
  way, reason `modifier` — it once left pending with no word kept: neither pending nor parked, forgotten by a
  restart, reverted by the next echo of the backend's state; a document is a conflict (`#resolveConflicts`), judged as a
  pulled one first — its text (`textOf`), then `#shaped` (`modifier.pull` ONCE, `isJson` on its answer; a failure
  parks the row, reason `value` or `modifier`; `#decide` takes the application's shape and applies no modifier — the
  pull's conflict path once ran `modifier.pull` twice): the backend wins — the record set to its state under
  `source: 'connector:<name>:resolve'` — unless `resolve` says otherwise (a `resolve` that throws is
  `connector.resolve.failed` and the backend wins); the landing is one transaction with a
  try/catch per row (a resolution the engine refuses is `#refuse('push')`, the record stands, the backend's state NOT
  learned — `#unlanded`, nobody wins — and the row parked, so a turn of the record or `reSync()` meets the same
  conflict again; it once learned the refused state and pushed the record over the backend), the backend's state
  learned and the `conflict` events told AFTER it landed, and the sids stay pending for the next round — equal to the
  backend's state they say nothing, different they go with it assumed. A backend answering a conflict for a row that
  assumed exactly what it holds, twice in a row (`#contradicted`), has the row parked (`reason: 'conflict'`) — never
  a loop at microtask speed (it starved the event loop once). A turn heard while its sid is in flight is pending
  again after the push (`#redo`), from that turn's position. Everything after the handler answered — the reads, the
  landing — runs inside one try: a failure keeps every row pending, is `#failed('push')` and tried again; `#flush()`
  never rejects (`.catch(NOOP)` where it is not awaited). `pushed` is a FRONTIER (`#frontier`): before the oldest
  turn still pending, or the newest turn heard (`#last`, never `log.lastEventId` — a position reserved but not yet
  announced would be claimed) where nothing is pending — a restart pushes `log.since(pushed)` (each sid pending since
  before its first entry there, `formatId(seq - 1)`; a tombstone's row keeps its collection, a PURGE's names none —
  `#purged`: such a sid is this connector's where the checkpoint still holds the backend's state of it, a digest, and
  goes as a deletion; skipped by its row alone, as it once was, a purge made while no connector ran never reached the
  backend) or every record of the collection once where the log cannot
  resume (`connector.rebuild`: each a probe, `#probing`; tombstones not among them). Durably, `#digests` names the
  backend's state per sid (DIGEST_LENGTH of the seam's `digest` of the text; `[SOURCE].digest` is `hashText` so the
  connector bundles no hasher), saved with the checkpoint as one kv text `{ pull, pushed, known, refused, parked,
pulledAt, pushedAt }` — the last two when the backend last answered a pull and a push (`#lastAt`, `stats()`'s
  `lastPull`/`lastPush`: a time that is no positive integer reads as none) —
  (`#write`; `refused` the sids of `#unlanded`, `parked` the next rule's), loaded into `#digests` alone: a pulled
  document is judged by digest where the text is not in memory (`#assumedText`), and a push of such a record is a
  PROBE (`#assumedOf` → `assumed: undefined`): the handler answers what the backend
  holds without writing, and `#answered` learns it where the digest names it (or, knowing nothing durably, where the
  backend holds nothing or the row itself) and keeps the sid pending for the next round — the row then goes with that
  state assumed or says nothing — or lands a conflict. `#known` is bounded (KNOWN_MAX, the oldest not pending
  forgotten, `#forget`): past it a push probes first. The save is coalesced (`#save`: `#isDirty`, one `#saveLoop` in
  flight, SAVE_GAP between writes, `#hurry`/`#flushSave` for at once — the end of a pull run, a push, a stream page,
  `cancel()`); a page's save is not awaited, so the pages of a run coalesce; a crash between a landing and its save
  lands the page again (at least once) and makes an offline edit of that record a conflict. Every document and row is counted through the seam's writer (`#count`:
  `syncom.connector.rows` by direction and result — pulled, applied, pushed, probed, refused, parked, conflict,
  failed; `stats()` the same from memory). A handler that throws is
  told (`error`, `ALX_ERR_REPLICATION_FAILED` with `direction` and `retryIn`), kept
  (`errors`, the newest twenty) and tried again after a backoff (`#failed`: `retryTime · 2^n` up to `maxRetryTime`,
  ±25 % jitter, `#attempts` per direction reset by a success); nothing is skipped and no checkpoint moves past it. A
  pull whose checkpoint does not move while it answers full pages is asked `MAX_STALLS` times, then left to the stream.
- **A parked row is kept with the checkpoint, and stays an edit waiting to go.** `#parked` is a Map of sid → why
  (`reasonOf`: the `refused` event's reason as text, `REASON_MAX` characters) — every `#park`, and a resolution the
  engine refused (`#resolveConflicts`) — saved in the checkpoint text as `parked: { sid: reason }` and restored by
  `#load`. The turn of a parked row is BEHIND `pushed`, so nothing the log holds remembers it: kept in memory alone
  (as it once was), a restart left the row neither pending nor parked — the edit never reached the backend,
  `stats().parked` said 0 and `reSync()` had nothing to try. A sid leaves `#parked` only where its edit is settled
  or the log remembers it: the backend took the row (`#answered`), the row has nothing to say (`#rowsOf`), the
  backend's state landed over the record (`#judge`'s `settled`: a state the record reads as, or a conflict the
  backend won), a turn of the record made it pending (`#heard`, a redo, `#collectPending` — the log read at start,
  a rebuild's records). `reSync()` (`#retryParked`) makes a parked sid pending WITHOUT taking it out: the position
  it then waits since names no turn of its record, so a retry cut short by a failing push or a crash must find it
  parked at the next start — never `#parked.clear()` before the answer; `stats().parked` and the `parked` getter
  count the sids not pending. `#judge` judges a parked row as an edit waiting to go (`waiting`): the state known is
  skipped over it and another state is a conflict — `echo && !pending && !reads` once landed "a landing that never
  happened" over a parked edit, and a restart's pull (or a re-read) made that a silent loss. `#parkable` says what
  is still a row, at `#load` and `#retryParked`: the collection's record, or what is left of one (a tombstone, a
  purge's row naming no collection, no row) — pushed as a deletion — never a sealed record nor another
  collection's (a tombstone revived by a `write` under another `$type`), which are forgotten. No constant bounds
  the Map: an entry is a record of the collection, as a digest is, and its reason is bounded. A restart may push a
  parked row once more where `pushed` stands before its turn (an older turn, or another row of its transaction,
  still pending at the save): at least once, as the frontier is.
- **A lookback is the adapter's rewind and the connector's passing over; the checkpoint stays opaque.** A cursor
  that is a timestamp misses a document that became visible later with an older stamp (a transaction that committed
  late, a writer's slower clock) — inherent to the cursor, so the remedy lives where the cursor does: the four
  adapters that resume by a stamp (supabase, mongodb, firestore, appwrite) take `lookback` ms (0 by default,
  `checkLookback`: a TypeError otherwise) and hand their pull to `lookbackPull` (lookback.js) over six doors —
  `parse`, `millis`, `since`, `read`, `positionOf`, `documentOf`. CouchDB's sequence, a drive's `n` under one ETag
  and GraphQL (the application's own cursor, rewound in its `variables`) take none. A run starts `lookback` before the
  checkpoint's stamp (`since`); the checkpoint is the newest position pulled through and NEVER moves back (a row at or
  behind it moves nothing); a full page answers `{ ...mark, from }` — where the next page reads on — so the checkpoint
  moves page by page (never `MAX_STALLS`), a run cut short goes on from `from`, and the short page drops it: the next
  run rewinds again. The handler is stateless — it once kept what it had handed over and left it out, which a landing
  that failed whole turned into a lost document (the retry was handed nothing). What the connector needs it is told:
  `reread`, how many of the page's documents, the first ones, are at or behind the checkpoint (`#pullPages` holds it
  to a non-negative integer, a TypeError as a failed pull). `#judge(documents, reread)` passes over such a document
  where its state is known (`#reread`: `#assumedText`, the text then kept in `#known` so the next reading compares
  texts, not digests; a deletion where nothing is known of the sid — a record gone on both sides leaves no digest, and
  an old tombstone read again must never delete, nor conflict with, a record made here since) or where it is refused
  as it was told (`#told`: sid → the digest of the document refused, or the reason where it has no text; recorded for a
  handler that says `reread` alone, dropped by `#learn`, cleared by `reSync()`, which judges the window anew): BEFORE
  `#shaped` and the transaction — no modifier call, no read of the record, no "landing that never happened" over a
  record that reads otherwise — and out of `pulled`, `received` and `refused`. Everything else of the window (a late
  arrival, another state) is judged as any document: it lands, or is a conflict over an edit waiting to go. Never
  count or say a passed-over document, and never make the checkpoint the handler's memory of what it handed over. A
  hand-written handler does the same by hand (docs/guide/connectors.md): rewind its own cursor, answer `reread`, never
  a checkpoint behind the one it was handed.
- **Live is the backend's stream or a timer, never a hook on the peers; one queue lands everything.** The live half
  begins when the first pull run comes through (`#pullRun` → `#follow`, once: `#isFollowing`), never before.
  `pull.stream(emit, { checkpoint })` hands pages, `'RESYNC'` or `'END'`: a page is `#enqueue`d on the pull side's
  one queue (`#queue`, `#queued`) behind the runs and pages before it and NEVER moves `checkpoint.pull` — a pull run
  does (`#pullPages`), so a page that fails to land (`#failed('pull')`, a run after the backoff) is pulled again,
  never passed over; `RESYNC` is `#pullAll()`, which runs once more after the run in flight where one is (`#isStale`,
  checked in the loop and in the run's `finally` — a RESYNC between the last check and `#pulling = null` was lost
  once); `END` stops following and `#later('pull')` follows again from the checkpoint as it stands (a page stream
  re-reads from there: no gap) and pulls once. With a stream `#safety` pulls every `safetyTime` (0: none); without
  one `#timer` pulls every `retryTime`. The initial replication is `#hasInitialPull && #hasInitialPush`, each set on success
  alone (a run through; a drain without failure). `cancel()` is for good (the stream stopped, the timers cleared,
  the listener of `transaction` off, the queue's tail and the push awaited, what is dirty saved, the waiters
  rejected). The database's close cancels the connector AHEAD of its engine — the seam's `closing(fn)`, which
  `close()` awaits before the links, the seal and the engine: a push that is with the backend ends and the
  checkpoint is written while there is an engine to write to. Never the `close` event for that: it is told after the
  engine closed, and an event is never waited for (the checkpoint was once saved into nothing). `reSync()` pulls and
  pushes again. Under `/shared`
  the leader runs the connector (`leader` is the plan's; not here yet). On a mesh, one connector per backend: two
  nodes each pushing what the other pulled make a conflict of every write.
- **A turn is the read AND the judgement.** `#exclusive` chains one turn after another: a pull's page (`#pullPage`:
  the handler called, the page held to its shape, `#judge`, the checkpoint moved), a push's batch (`#pushBatch`: the
  rows read, the handler called, the answer judged, the conflicts landed), a probe of `#reask` (asked, judged). The
  handler's call is INSIDE the turn on both sides, so a pull and a push are never in flight together and no push is
  answered between a page's read and its judgement — the page is judged against what the connector knew of each
  record when the backend was read. The pull's handler once ran outside the turn and only `#land` inside: a page
  read before a push was answered and judged after it held the older state, which landed over the newer record
  (`!echo`, nothing pending) or, over an edit made since, was a conflict the stale state won — the edit lost. Never
  call a handler outside a turn, and never `#exclusive` from inside one (`#judge` runs its transaction directly: a
  nested turn waits for the one it is in). A page of the STREAM is not read in a turn — the backend read it before
  `emit` — so it cannot be held to that: `#streamed` notes the count of turns (`#turns`) when the page is handed
  over, and while one waits (`#streaming`) every turn that learns of records afresh notes them (`#touch`: a push's
  rows, a page's or a probe's documents; the Map is cleared when no stream page waits). `#judge(documents, undefined,
since)` leaves out a stream document whose record a turn learned of after `since`, unless it holds exactly the
  state now known (an echo, judged as one): not counted, and `#pullAll()` asked — a stream page never moves the
  checkpoint, so the pull reads the record as it stands and nothing is skipped. What no count can see is a page that
  crossed a push on the wire and was handed over after its answer: judged as it comes, corrected by the backend's
  next word. No clock of the backend's is compared anywhere, and there is no option.
- **An adapter is the two handlers over an injected client, and nothing of the backend's.** No SDK, no HTTP client
  and no protocol of the backend's ships with syncom: an adapter takes `fetch`, the driver's collection or the
  vendor's client as it is given, answers `{ pull, push }` to spread into `replicate()`'s options, and requires
  nothing but the zone's own helpers (`scripts/size.js` holds each to a budget of about 2 KB). What a compare-and-set
  needs — the revision or the stamp last seen for a document — lives in the adapter's memory for the connector's life:
  a connector started anew learns it with its first pull, a push of a document never seen lands as a new one and is a
  conflict where one exists. A row with
  `assumed: undefined` is a PROBE: the adapter reads the document and answers it among the refused as the backend
  holds it (a deletion for none), writing nothing. A conflict is answered as the backend holds the document (a
  deletion where it holds nothing), never guessed. A backend whose
  schema is the application's (GraphQL) takes the queries and the readers as options — syncom knows no schema. Every
  adapter is tested over a fake of its backend in `tests/utils/fake-<name>.js` (`fake-couch`, `fake-graphql`,
  `fake-mongo` — the engine's, `fake-supabase`, `fake-firestore`, `fake-appwrite`, `fake-drive` — Google Drive's and
  Graph's faces over one file store) through one scenario in `tests/connector.adapters.test.js`: a local write out
  without `$type`, the backend's write in, a change behind the adapter's back a conflict the backend wins, a deletion
  both ways, a restart resumed.
- **An adapter reads the one checkpoint shape it writes.** A position is a stored format (it sits in the connector's
  checkpoint text), and nothing is published: `parse` in supabase.js, mongodb.js, firestore.js and appwrite.js takes
  exactly what the adapter answers — `{ at, sid }` (a string stamp, a number), `{ seconds, nanoseconds, sid }`,
  `{ updatedAt, sid }` — and anything else is NO checkpoint (null: the pull starts from the beginning, the connector
  passing over what it knows by its digests). No reader, upgrade or fallback for a shape an earlier build wrote: the
  stamp alone that Supabase and MongoDB once read on, and Firestore's `{ at, id }` in milliseconds, are gone.
  `tests/package/formats.test.js` hands each adapter the others' shapes and the old ones and holds it to that; CouchDB
  (`last_seq`, CouchDB's own), a drive (`n`, a number) and GraphQL (the application's) have one shape each.
- **A backend without a compare-and-set says so.** Where the backend writes conditionally (CouchDB's `_rev`, Mongo's
  `replaceOne` on `_rev`, PostgREST's match on the modified column, a Firestore transaction, a drive's `If-Match`) a
  conflict is decided by the backend itself. Appwrite has no such write: the adapter reads, compares and writes, and
  a write landing between is overwritten — the docs say so, as the matrix says it of RxDB's. A drive is one JSON
  file of the collection (`jsonfile.js`), not a file per document with a lock file (RxDB's scheme): one ETag decides,
  a 412 or a 409 reads the file again, and the collection stays under the drive's simple-upload size (Graph: 4 MB).
  A drive's write is NEVER unconditional: where no file is known, Graph is asked with `conflictBehavior=fail` (a 409
  is another device's file, judged like a 412) and Drive is asked to list again after the create — the oldest file by
  `createdTime` is the collection's, ours is deleted, the rows judged against it (a 412); a device whose last read
  found no file and whose push finds one another device made since is answered the same 412 (its ETag asked first) —
  and a file whose metadata answers no ETag is read but refused (428), never taken for no file. Two devices' first
  pushes into an empty drive once left the second over the first, then deleted the first's record through "the
  backend wins"; a 428 for a file another device made once left a device retrying the same push until its next pull.
- **An adapter's error is a plain `Error` with `statusCode`, on purpose.** An adapter bundles nothing of the core (about
  2 KB each, `scripts/size.js`): `src/errors.js` in each would double it. The connector wraps what a handler throws as
  `ALX_ERR_REPLICATION_FAILED` with it as the `cause` (`#failed`), so a caller switches on a code all the same.
