# src/mongodb/CLAUDE.md — MongoDB

The engine over MongoDB, Node only, the driver injected. The engine contract and the rules of the core are in [src/CLAUDE.md](../CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/mongodb/mongodb.js    @alexify/syncom/mongodb — mongoEngine({ client, db, name, transactions, changes }): the engine over one
                          MongoDB database — kv, records (JSON text), pieces, copies, catalog (a document per record's row), log (a document per entry with its group's
                          first seq), meta, blobs (a head) and blobParts (its bytes), uniques (a unique key's reservations), locks, mutexes, waits (a named lock's waiters);
                          `_id` MongoDB's ObjectId, the key the flat
                          fields over a unique compound index per collection; a bulk write per collection per write set, in a session transaction under
                          `transactions: true`; change streams as `db.changes`; many writers (`concurrent`): a slot's log, a
                          record's `rev`, a set checked and landed in its transaction, a group's `with`; the subpath also exports
                          mongoSharedLog — requires engine.js, local-id.js, blobs/chunked.js, errors.js, concurrent.js, shared-log.js,
                          lease.js, sleep.js only
src/mongodb/lease.js      createLeases({ mutexes, waits, ensure }) → `hold(collection, key, options, errors)`: the engine's leases — the
                          database's and a named lock's made or taken in one statement on the server's clock (`take`), renewed on one
                          timer an engine (`createRenewals`), a name's waiters in line (`lineOf`); what a lease says of itself
                          (`leaseErrors`, `mutexErrors`), `isDuplicate`, `token`; who holds a lease and who it replaced (`holderOf`: `pid`, `host`, `since`, `ttl` on the document) — requires errors.js, random.js, runtime.js, sleep.js only
src/mongodb/shared-log.js mongoSharedLog({ client, db, name, collection, changes, poll, gapTimeout, retention: { maxEntries, topics }, logger }):
                          a shared log (wrpc's BrokerLog shape) over two collections — a topic's entries (unique `{ topic, n }`) numbered by its head
                          document (`<collection>_heads`, unique `topic`: epoch, next, first) in one findOneAndUpdate; a read a range by `n` (the head once a
                          page) then a tail woken by a change stream or a poll; a hole told, a tombstone passed; 410/400 as wrpc's feeds
                          speak them; trim, trimBefore, retention — requires argument-errors.js, random.js, sleep.js, logger.js only
```

## Rules

- **The driver is the application's.** `mongoEngine({ client })` takes the connected `MongoClient` (or `{ db }`, a
  `Db`), never requires `mongodb`, never connects or closes: `engine.close()` does nothing, `engine.destroy()`
  drops the database. The driver is a devDependency for `tests/engine.mongodb.test.js` under `MONGODB_URL` alone;
  `tests/utils/fake-mongo.js` is what every other test runs over — as much of the driver as the engine speaks, and
  it throws on a method it lacks, so a test never passes on one the real driver would not have. A new call on a
  collection is added to the fake first.
- **`_id` is MongoDB's; syncom's key is a unique index.** Every document gets the ObjectId the server gives it at
  its insert, never set or named by syncom (an upsert's `$set` keeps the one a document has; the server refuses a
  change of it, code 66, and so does the fake). The key is the flat fields over a UNIQUE compound index made once per
  engine (`INDEXES`): kv `{ p, ns, key }`, records `{ p, sid }`, pieces `{ p, sid, name }`, copies `{ p, tag, sid }`,
  log `{ p, s, seq }`, meta `{ p, key }`, catalog `{ p, sid }`, blobs `{ p, digest }`, blobParts `{ p, id, n }`, uniques
  `{ p, entity, key, value }`, locks `{ p }`, mutexes `{ p, name }`; every point read, filter, `$in`, range and sort names those fields, never `_id`. A record's `_id` is the
  storage-local id of the contract (src/engine.js): `records.get`/`getMany` answer it beside the stored object as its
  24 hex digits (`hexOf`: whatever has `toHexString`), `raw` the text as handed in, and `write()` resolves `{ assigned }`
  — sid → `_id` of the records its upserts INSERTED, read off the bulk write's `upsertedIds` (an index names an
  operation, `assignedBy` its row; a removal names none; a sid the set also removes drops out); under transactions the
  same, kept by the callback (`within` never reads what `withTransaction` resolves, which is not the callback's
  answer on every driver version). A row's `_id` and a stored object's own `_id` and `rev` (one read back,
  `withoutLocalId`) are never written. The fake makes
  ObjectIds (`FakeObjectId`), holds unique indexes (E11000, in a bulk `writeErrors[0].code`) and answers `upsertedIds`.
- **Every put is an upsert; a set is ordered.** Without `transactions` a write set is a bulk write per collection
  in the files engine's order — the reservations (`uniquesOf`: a key's `deleteMany`, a value's `deleteOne`, a
  holder's upsert, in that order, every statement fenced), kv puts, the tags' copies, the pieces a record makes, the
  records (and the removals), the pieces it drops, kv removals — so a failure midway leaves what the replay lands again whole, and
  never a changed record without the copy the tag keeps of it. A log or meta document that does not parse at open is
  counted `corrupt` and left out (`log.row.unreadable`, `log.meta.unreadable`); the segments list in memory moves once
  the medium has it. The catalog is a document a record (`row`, its JSON): a save writes the rows that changed, never
  the catalog as one document, which 16 MiB would end. A reservation is a document of `uniques` (`sid`, `gen`) and a
  key's listing one query sorted by `value`, the server's order of texts (their UTF-8 bytes), `count` the server's
  `countDocuments` of the path. The log's group
  is one ordered bulk write too, but a failed group's seqs are taken back and reused, and the failed write may
  have landed — whole or in part, its acknowledgement lost — so a group that failed after it landed is not a
  group: every document carries its group's `first` and `last`, every group's bulk write begins by wiping every
  document at or past its first seq (nothing acknowledged sits there: a seq is handed out once per epoch), the
  catch of a failed append wipes them as a best effort, and `load` leaves out a newest group short of its
  documents. Under `transactions: true` the set is one session transaction and `atomicBatch` holds (`within`: the driver runs it again for two minutes of its own while it conflicts or the server is away — `transactionTimeout` is the ENGINE's bound, the callback refusing to begin again past it with `ALX_ERR_ENGINE_UNREACHABLE` `timeout`: the driver's `timeoutMS` is no option of `withTransaction` in 7.8, and racing the transaction would reject one that may still commit);
  that needs the client (sessions are its) and a replica set. `kv.create` is the one `insertOne`: the key's unique
  index refuses a key held (E11000 → `EEXIST`).
- **The lease is the server's clock and a generation; every document carries the generation (the fence).**
  `lock()` makes or takes the lease document in ONE statement (`take`): `findOneAndUpdate` by the key alone,
  `upsert`, its pipeline taking a document that lapsed (`$cond` on `expires < $$NOW`; one the upsert just made has
  none) with `gen` one up (`COUNTED`) and laying a live one back as it is — which writes nothing, so a waiter costs
  one round trip a poll and no write. The lapse cannot be the FILTER's: the server refuses `$expr` in the predicate
  of an upsert (224; the fake does too — only a real server said so). It renews with `{ p, owner, gen }` on `$$NOW`,
  and a release leaves the document lapsed (`expires: new Date(0)`, `pid` null: let go of, no takeover) so the count goes on; the document names its holder (`pid`, `host`, `since`, `ttl`: `holderOf`, `ALX_ERR_LOCKED`'s `holder`) and the take keeps who it replaced (`prior*`, read off the document as it lapsed: every field of one `$set` stage reads the document as it came in); `remove(path)` deletes it.
  No `Date.now()` reaches a filter or a stored expiry. A handle writes with the generation of the lease it holds; one that never locked — opened
  with `lock: false`, or `copyEngine`'s target — writes with the generation the lease document held at its
  open, 0 where none ever did. Every put is
  `updateOne({ <the key's fields>, gen: { $not: { $gt: gen } } }, { $set: { …, gen } }, { upsert: true })`
  and every `deleteOne`/`deleteMany` carries the same filter: a document of a newer lease does not match, the
  upsert tries an insert, the key's unique index collides (the server retries an upsert on E11000 only where its
  filter is the key's equalities alone, and `gen` is no equality), E11000 stops the ordered bulk and the statement — the write set,
  the log group, a seal, the index, a kv or copies put — fails as `ALX_ERR_LEASE_LOST` (`fenced`; `kv.create`'s E11000
  stays `EEXIST`). Under `transactions: true` the lease (`{ p, owner, gen }`) is read inside the transaction
  first, absent → `ALX_ERR_LEASE_LOST` before anything is written. The driver is 6 or later (`findOneAndUpdate` answers
  the document; `taken?.value ?? taken` reads an older one defensively). Every lease the engine holds is renewed on
  ONE timer, in one bulk write a tick at the shortest margin among them (keyed by the holder's token: a lease lost and
  not yet noticed and the next on the same path are two); a tick that lands short or fails hands each lease its own
  renewal, which tells the lost one from the rest and keeps its retry (`late`, then lost) as it is.
- **Many writers: a slot's log, a record's count, a set checked inside its transaction.** `concurrent` is
  `transactions && changes`. `open(path, { slot })` (`isSlot`, an ArgumentError otherwise) keys the handle's log
  by the slot — every log document carries `s` (`''` without one; one without `s`, an earlier build's, is read by no
  slot: the first version), every filter of the log names it, the index and segments are `index:<slot>`/`segments:<slot>` — and
  leaves every other store the path's. A record document carries `rev`, `$inc` at every put (1 at the insert);
  `get`/`getMany` answer it beside `_id`, `raw` and the text never. A set where a row carries `rev` or `uniques` a
  `claim` is refused without transactions (ArgumentError); inside the transaction `conflictsOf` reads every written
  record's rev (one `$in`) and the claims' holders (one `$or` a key, `value: { $in }`) BEFORE any statement, and
  throws `ALX_ERR_WRITE_CONFLICT { sids, uniques }` naming all that moved — so a conflict costs a read and writes
  nothing; `revs` is that read plus the set's own writes (no read where no row is based on a rev: `revs` empty). The
  row's statement carries its condition as well (`rev`, or `$exists: false` for 0): a rev-0 row that collides with
  `{ p, sid }` is a record the read missed — the conflict (`recordsLanded`, by the bulk's failed index); a rev-k row
  that collides was found by the read, so its document is a newer lease's — the fence's ALX_ERR_LEASE_LOST, as every
  put. On a server two transactions over one document are a WriteConflict the driver's `withTransaction` runs again;
  the fake runs a client's transactions one at a time, which comes to the same for these statements. `log.append`'s
  `with` is a write set landed in the group's transaction (`landOf`, then the group's bulk): the answer
  `{ assigned, revs }` where it was `true`, a conflict to `onFail` as any failed group. A removal at a rev
  (`[sid, rev]`, `removalOf`: `plan.judged`) is read with the rows a set is based on and deleted under its rev; a
  reservation's removal that names its holder carries `sid` in its filter (`uniquesOf`). A slot's handle never locks:
  it writes with the generation the lease document held at its open — so the generation tells one holder of a slot
  from the next no more than it tells two slots apart. It is opened as the HOLDER of the slot's lock instead
  (`open(path, { slot, holder })`, `holder` what `mutex()` answered: `{ name, owner, gen }`, `isHolder`), and every
  transaction of it begins in `fenced` with a WRITE to that `mutexes` document (`$inc` of `writes` under `slotMatch`):
  no document matched is `slotLost` — ALX_ERR_LEASE_LOST with `slot`, nothing written. A write, never a read: a
  takeover is a write to the same document, so the server makes the two conflict (one waits, or runs again) where a
  read would let the takeover land between the transaction's snapshot and its commit. The best-effort wipe after a
  failed group goes through `fenced` too for such a handle: unfenced, it took the next holder's entries. The price
  of the write: a holder FROZEN inside a transaction (stopped, swapped out) keeps its lease document locked until
  the server ends the transaction (`transactionLifetimeLimitSeconds`, 60 s by default — 58 and 85 s measured), so
  its slot is free then, not at `staleAfter`; `take` waits a third of the lease at most (`maxTimeMS`, less where the wait has less left, `TAKE_FLOOR` at least: one
  try is a round trip; out of time is the lock held), so an opener that asked to fail is told within it and a wait keeps its `timeout`.
- **The catalog's rows ride in a set's transaction (`catalogRows`: `transactions && changes`).** `catalogOf` makes the member's operations once the records' bulk write answered (`assigned`): `remove`, then `put` — a row of a record the set INSERTED stored with the `_id` MongoDB gave it, one laid at a rev only where the transaction reads the record at that rev (left out otherwise). Two transactions that write one row conflict on its document, so a row laid for a record read never lands over the one a later write of the record carried. `catalog.rows()` lists the collection whatever the head says; a row that does not parse is no row.
- **A named lock is the lease over another key, without the fence.** `db.mutex(name, options)` is `hold()` over
  `mutexes` `{ p, name }` — made, or taken once lapsed, with `gen` the larger of one up and the server's clock in ms (`TIMED`: the token of a name whose document is gone never begins at 1 again), renewed on the engine's one tick (a bulk write
  per collection), let lapse at a release (`expires` a millisecond back on `$$NOW`, never the epoch: the TTL index on `expires`, `MUTEX_KEEP` a week, takes the document of a name nobody asked for since — the `locks` collection has none, its generation is the fence) — and answers `{ token: gen, expiresAt, subscribe, release }`
  (src/named-lock.js hands `token` out as the fencing token), and `holder` — who holds the name, for a handle opened
  as it. Nothing is fenced by it but such a handle (a slot's, the rule above): it guards the application's work, not
  this handle's documents. `db.held(prefix)` reads what is leased now on the server's clock (`$$NOW`) and takes
  nothing — `{ lock, names }`: whether the database's lease is live, the live mutexes whose name begins with
  `prefix` — for an opener that must not take a lease to look (several writers of one writer's; one writer of the
  slots: taking the lease is what would fence them). `ALX_ERR_LOCKED { path, lock }` while held, `onLost` hears `ALX_ERR_LOCK_LOST` once;
  `remove(path)` deletes the path's mutexes and tickets. Those who wait for a NAME stand in line (`lineOf`: a document of `waits` `{ p, name, id }`, `since` and `seen` the server's `$$NOW`, live while `seen` is within the lease, a TTL on `seen`): `take` is asked only by the one with no live ticket before its own, a newcomer passes none, the head asks alone — one round trip a poll — and the k-th counts the tickets ahead every k polls; `queue: false` (a slot) stands in none, nor does the database's lease; `maxPoll` lets a wait that may last for good ask twice as far apart each time (the maintenance's). A wait never sleeps past its deadline, sleeps a jittered `poll` its
  `signal` cuts short (`sleep(ms, signal)`), and reads the signal before every take. A lease's `staleAfter` and `poll`
  are numbers a timer takes (`isPeriod`, an ArgumentError before the server is asked): `staleAfter` is an operand of
  the server's `$add` on `$$NOW`, and an object there would be an expression of the caller's.
- **The shared log numbers in the head, tells a hole, and is not the engine's log.** `mongoSharedLog` keeps a
  topic's entries apart from the engine's `log` collection (a follower never reads the writer's op log — it hosts
  from the shared log, src/hubs/shared.js) — an entry unique by `{ topic, n }`, a head by `topic`, `_id` MongoDB's
  in both: `append` takes a number from the topic's head document
  (`findOneAndUpdate` with a pipeline, upsert — the one round trip two appenders agree through, so two never share
  a number) and inserts the entry after it, so a reader that finds `n + 1` before `n` waits `gapTimeout` for `n`
  (an insert is one round trip behind its number), reads it once more, and then yields it as a HOLE — `{ id,
value: null, headers: { hole: '1' } }`, `shared.hole` warned — which the hub tells (`ALX_ERR_SHARED_LOG_FAILED` `hole`)
  and passes; never skipped in silence. An insert that failed marks its number a tombstone (`hole: true`, best
  effort) and one slower than `gapTimeout` — a live reader may have passed it — marks its number and takes a fresh
  one (`MAX_RENUMBER` times, then 503): a tombstone is passed without a word, nothing was lost. The epoch is
  minted once per topic (`$ifNull` keeps the first) and a topic never appended to adopts the first head it sees.
  A tail is one per topic per instance, shared by its readers: a change stream matched to the topic on the server
  wakes them (the timer a watchdog then, `poll × WATCHDOG`), a poll every `poll` ms where there is none or it failed
  (`shared.stream.failed`); a read checks the head once per page (another epoch, or a trim past the reader, is 410).
  `trim`, `trimBefore(topic, id)` (what a writer landed of its inbox — the hub calls it every `INBOX_TRIM_EVERY`
  inbox entries) and `retention.maxEntries` (the topics `retention.topics` names; every one without the list) move
  `first` with `$max` — the fake supports `$max` for it — and delete below it.
- **A change stream is one path's records, matched on the server, and its end is heard.** `db.changes`
  watches `records` alone (the `log` collection is not watched: a follower hosts from the shared log, never
  from the writer's op log) with a pipeline — `$match` on `fullDocument.p`, or for a deletion on
  `fullDocumentBeforeChange.p`, then `$project` without `fullDocument.t` and `fullDocumentBeforeChange.t` — under
  `fullDocument: 'updateLookup'` (every put is an upsert, and an update event carries no document otherwise) and
  `fullDocumentBeforeChange: 'whenAvailable'`: a deletion's event names the document's `_id` alone, so its path
  and its sid are the PRE-IMAGE's, which `records` keeps — made with `changeStreamPreAndPostImages` by
  `createCollection`, or changed so by `collMod` where `listCollections` finds it without them (or another made it
  meanwhile, NamespaceExists, 48): `collMod` is a dbAdmin's privilege, asked only then, so an engine of the
  readWrite role opens over a collection made so. Pre-images are
  MongoDB 6.0's: with `changes` on, the first open asks the server's version once (`admin().serverInfo()`, else
  `command({ buildInfo })`; a Db that answers neither is taken at its word) and refuses an older one as an
  `ArgumentError` naming the version and `changes: false`. Every
  record and log document carries `w`, the writer's token — one per `open(path)`, so two handles of one engine
  tell each other apart — and what carries its own is dropped. A deletion's pre-image carries the token of the
  document's last writer, not of its remover, so the sids this instance removed are remembered (`deleted`, by
  sid, once the write landed, only while a subscription is live) and dropped once. One message per document, never per set: a follower re-reads what it hears. The stream's
  `error`, `close` and `end` are listened to (an unheard `error` would crash the process): the listener hears
  `{ error }` once and the subscription is over — the follower subscribes again and reads every record again
  (`ALX_ERR_FOLLOW_LOST`). `changes: false` for a standalone server, where `watch` would fail.
- **A blob is a head document and its bytes documents of `blobParts`.** `blobs` is `chunkedBlobs`
  (src/blobs/chunked.js) over two collections: `blobs` `{ p, digest }` → `{ id, size, count }`, and `blobParts`
  `{ p, id, n }` → `{ b }` of `BLOB_PART` (4 MiB; `b` the driver's Binary, answered as a Uint8Array through
  `bytesOf`; a fake's own Uint8Array as it is) — a document holds 16 MiB, and a part is what a stream holds in hand. 4
  MiB by measure against a server (60 MiB, a part a round trip: 506 ms to write and 179 to read; 15 MiB parts 479 and
  165, 1 MiB 604 and 192). Every statement is `fenced` like any other of the handle. The HEAD is laid with
  `$setOnInsert` under a filter of the key alone: a head that is there is never written over, whoever laid it and
  under which lease — a blob is content-addressed, and a follower lays heads beside its writer's — so an E11000 there
  (a server retries such an upsert itself) is two writers laying one digest's head at once, answered `false`, never
  `ALX_ERR_LEASE_LOST`. A head is REMOVED by
  `findOneAndDelete` under the fence — found and taken in one round trip, where it was a find and a delete; a head a
  newer lease laid is not this handle's and reads as none; a driver older than 6 answers `{ value }` around the
  document — and a small blob is PUT in two (its part, its head: `chunkedBlobs` asks for no head first where a blob is
  one part), where both were three. `partIds` reads the first part of every id (`n: 0`), never a part's bytes; `has`
  and `list` read heads alone. The engine says nothing of the room (no `estimate`): the server's disk is the server's.
