# src/idb/CLAUDE.md — IndexedDB

The backend over IndexedDB (a file store) and the engine over it (object stores). The engine contract and the rules of the core are in [src/CLAUDE.md](../CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/idb/idb.js            @alexify/syncom/idb — createIdbFsi({ name, store, indexedDB }): one object store keyed [dir, name], a transaction
                          per file (the file store a database opened over before the engines), and the engine's export — requires engine.js and argument-errors.js only
src/idb/engine.js         idbEngine({ name, indexedDB, IDBKeyRange, durability, channel }): the engine over object stores — kv [p, ns, key],
                          records [p, sid] (the object as handed, `id` its `_id` and `rev` its count of writes beside), pieces [p, sid, name],
                          copies [p, tag, sid], log [p, s, seq] (a slot's, '' without one) with the group's first seq, meta [p, key] (the
                          log's index and segments, a slot's under `index:<slot>`/`segments:<slot>`, the catalog's rows, `ids` the last
                          `_id` handed out), blobs [p, digest] (a head),
                          blobParts [p, id, n] (its bytes), uniques [p, entity, key, value] (a unique key's reservation: its sid) and
                          catalog [p, sid] (a record's catalog row, several writers');
                          one readwrite transaction per write set and per log group (the group's landing in it, `with`), key ranges for
                          listings, a BroadcastChannel for another tab and another handle (a token each); many writers where there is a
                          channel (`concurrent`) — requires engine.js, local-id.js, blobs/chunked.js, errors.js, concurrent.js, random.js only
```

## Rules

- **A key range, never a scan; a transaction per write set, never per file.** Every key of every store begins with the
  database's path `p`, so one IndexedDB database serves many databases and `remove(path)` is a range delete per store. A
  listing is `getAllKeys` over `[...prefix]`..`[...prefix, []]` (a shorter array sorts before any it is a prefix of; an
  array component sorts after every string and number, so `[]` is the ceiling). A write set is one readwrite transaction
  over the stores it touches, every request queued before the first `await` (IndexedDB auto-commits a transaction the
  loop leaves idle), committed explicitly where `commit()` exists — and aborted where a request throws (a value no
  structured clone takes), so the requests queued before it go with it; the log's group is one transaction over `log`
  (and the stores of the landing it carries, `with`).
  The segments list in memory moves once the medium has it. Booleans never reach a key (none of the keys holds one).
- **Objects, not texts.** A record is the structured clone of the object the write set handed in, read back as an
  object; `raw(sid)` stringifies on demand; a text that is no record is kept as `{ text }` and reads as `ALX_ERR_INTEGRITY`.
  The log's entries are clones too (a scrub puts the stripped entries again — `scrub`), and the catalog's rows are one
  meta value. `fake-indexeddb` runs it all under Node (`tests/engine.idb.test.js`, `tests/sync.engine.idb-engine.test.js`).
- **A record's `_id` is counted in the set's own transaction, or from a block reserved in one.** The counter is `meta` `[p, 'ids']`,
  read and moved inside the readwrite transaction of the write set that makes a record (`readSet`), so another tab that
  writes next counts on from it and a set that aborts takes nothing of it. A handle WITHOUT a slot reserves a BLOCK
  there (`IDS_BLOCK`, 256 past what the set took: `takeIds`, `landRecords`) and hands the `_id`s of the rows the core
  says are new (`fresh`, src/engine.js) out of it with no read of the counter, of the row, and no write of the
  counter: an insert of one writer was a read of each and a write a record. The block is taken at the planning (two
  sets of one turn never share an `_id`), is the handle's only once its set is in the medium (an aborted set
  reserved nothing), and its rest is skipped where the handle goes — never handed out twice, two tabs' counts
  never meet. The `_id` rides on the record's row (`id`,
  beside `stored` — the object handed in is never touched, and its own `_id` and `rev`, one read back, are not kept;
  a read lays the row's on the clone it answers). A row that names its `_id` (the one the core read) is taken at its
  word and costs no read in a handle without a slot: a set whose every row names one, none based on a rev and
  nothing claimed, queues its requests at once, as before — and so does a set of fresh rows the block covers. A row that names none and says nothing is looked up in the same transaction (the row it would
  overwrite keeps its `_id`), and the set's requests wait for that read — one round, all of them together.
- **A blob is a head row and its bytes rows of `blobParts`.** `blobs` is `chunkedBlobs` (src/blobs/chunked.js) over
  the two stores: `blobs` `[p, digest]` → `{ id, size, count }`, `blobParts` `[p, id, n]` → a Uint8Array of
  `BLOB_PART` (1 MiB) — so a blob passes the engine a part at a time and a session's rows are named by no head. A
  head is laid in ONE transaction with the look for another (`putHead`): never over one, which is what makes the
  first commit of a digest win between two tabs. Each part is a transaction of its own — a blob in one transaction
  would be the blob in memory. `partIds` reads the keys of the path's parts alone, never their bytes.
- **Ten stores, made at once, at version 1.** `kv`, `records`, `pieces`, `copies`, `log`, `meta`, `blobs`,
  `blobParts`, `uniques` and `catalog` are made in the one `onupgradeneeded` a new database gets. Nothing is published, so
  there is no older database to upgrade: a store added before the first release joins `STORES` at version 1 and a
  development database is deleted, not upgraded (IndexedDB refuses a database of a higher version). After the first
  release a new store is a new version, never a store made outside the upgrade.
- **A reservation is a row of `uniques`, queued in the set's transaction.** `[p, entity, key, value]` → `{ sid }`: a
  set's `drop` is a range delete over the key, its `remove` a delete, its `put` a put, made in that order (IndexedDB
  runs a transaction's requests as they were made) and aborted with the set. `count` is one `count()` over the
  path's range, no row read; `list` is one `getAll` over the key's range, after `after` exclusive, in IndexedDB's
  order of keys: a text's code units.
- **What a removal judged is read with what the set is based on.** `planOf` keeps the removals at a rev (`judged`,
  `[sid, rev]`) and the reservations removed from a named holder (`released`); `readSet` reads their rows in the one
  round before any write, `checkMoved` fails a moved record as it fails a moved row, and `landUniques` deletes a
  named holder's row only where the read found it still that sid's (`freed`) — never in a request's callback: the
  transaction is committed as soon as its requests are queued.
- **The catalog is two things: one writer's value, several writers' rows.** One writer's catalog is ONE value of `meta` (`[p, 'catalog']`: `{ indexes, stamp, rows }`, a structured clone, saved whole). Several writers land a row with every record instead (`capabilities.catalogRows`, `canBroadcast`): the `catalog` store `[p, sid]` → `{ row }`, put in the set's transaction after its records (`landCatalog`) — a row of a record the set made with the `_id` it counted, one laid at a rev only where `readSet` found its record still at it (`standing`, read in the one round before any write: never in a request's callback). `catalog.rows()` reads the head's `indexes` and the store's range; a WHOLE save of one writer's clears the store — its rows are in step with nothing once one writer writes.
- **A slot's handle writes as the holder of its lock.** `open(path, { slot, holder })` (`{ name, id }` of the kv
  lease, `isHolder`; none under Web Locks, where a lock is never lost): every readwrite transaction of the handle
  (`writing`) joins the `kv` store and reads the lock's row first (`heldBy`) — IndexedDB runs two readwrite
  transactions over one store one at a time — and an id that is not the holder's is `slotLost`: ALX_ERR_LEASE_LOST with
  `slot`, the transaction aborted. A write of the `locks` namespace, and of `waits` (the tickets of those who wait for a named lock), is the medium's (`plain`, `isMediums`); a blob's is not asked.
- **Several writers: a slot's log, a record's count, a set checked inside its transaction.** `concurrent` is
  `canBroadcast`: IndexedDB's transactions make every check atomic, but an instance learns what the others wrote
  through the channel alone — without one its cache and catalog would never hear of them. `open(path, { slot })` (a
  record sid's class, `isSlot` of src/concurrent.js: src/shape.js would ship whole with the subpath; an ArgumentError
  otherwise) keys the handle's log rows `[p, s, seq]` (`''` without a slot: the log store's key is the slot's from
  the first version, a development database made before it is deleted) and its index and segments
  `index:<slot>`/`segments:<slot>`; every other store is the path's. A record's row carries `rev`, its count of
  writes: one up from the row the set read in its own transaction, 1 at its insert. A slot's handle reads every row
  it puts (`planOf`: the others compare against its count); a handle without a slot reads what it read before — a
  row that names no `_id`, a row based on a rev — and puts a rewrite that names its `_id` without a read and without
  a count, read back as rev 1 (`revOf`): one writer, whom nobody compares against, keeps its write a set of requests
  queued at once. A set with a row based on a rev or a `uniques.claim` reads those rows and the claims' holders in
  one round BEFORE any write (`readSet`), and `checkMoved` throws `ALX_ERR_WRITE_CONFLICT { sids, uniques }` naming
  everything that moved — the transaction aborted, nothing written; IndexedDB runs two readwrite transactions over
  one store one at a time, across connections and tabs alike, which is the compare-and-set. `log.append`'s `with` is
  a write set landed in the group's transaction (`landSet`): the answer `{ assigned, revs }` where it was `true`, a
  conflict to `onFail` as any failed group. `revs` is answered where a row was based on a rev (empty otherwise), a
  record the set made and removed in neither map. Every message a handle posts carries its own token (`mint`, one
  per `open`), so two instances over one engine in one tab hear each other and neither hears itself. Slots and the
  `maintenance` lock are src/named-lock.js's: Web Locks in a browser, the `locks` kv namespace elsewhere.
