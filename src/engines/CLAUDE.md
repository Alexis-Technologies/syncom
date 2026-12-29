# src/engines/CLAUDE.md — Engines: served over a port, copied between

What is done with engines rather than by one. The engine contract and the rules of the core are in [src/CLAUDE.md](../CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/engines/engines.js    @alexify/syncom/engines — serveEngine, remoteEngine, connectEngine, copyEngine — requires remote.js, copy.js only
src/engines/remote.js     serveEngine(engine, port, { allow, logger }) answers the contract over a message port — every call checked against a
                          table of the stores, their methods and their arguments; remoteEngine(port, { name, capabilities, timeout })
                          and connectEngine(port, { timeout }) are the engine on the other side: a message per call, the log store's
                          getters kept from the last answer, change events, a lease's loss and its life (`leaseEvent`) pushed, the
                          port's death, its error and a timeout (30 s by default) ALX_ERR_ENGINE_UNREACHABLE, stats(); an engine's
                          lease (`lock`) and named lock (`mutex`) waited for on this side, a try a call (so in no line of the name's waiters) — requires engine.js, blobs/door.js, write-set.js, shape.js, errors.js, wire-error.js, sleep.js, logger.js only
src/engines/copy.js       copyEngine(from, to, { path, batch, blobs, logger }): the database at a path copied — kv (not the lock nor the `locks` and `waits`
                          namespaces, nor the `uniques` namespace or store; the identity last),
                          the blobs (a read piped into a session where both engines stream, hashed as it goes), records with their pieces, a tag's
                          copies, the log (sealed entries as one segment, `batch` a group; open groups as they were) and its
                          index — both held for the copy, the target empty (ALX_ERR_TARGET_NOT_EMPTY), a failure
                          taken away again; a database several instances write refused (ALX_ERR_MANY_WRITERS `copy`) — requires engine.js, local-id.js, errors.js, lock.js, concurrent.js, crypto/keys.js, crypto/hasher.js, many-writers.js, logger.js, random.js only
```

## Rules

- **Only bytes cross the port.** `remoteEngine` is a proxy of the stores: every call one message, its answer or its
  error back (a `SyncomError` with its code and fields, a `TypeError`, an `EEXIST` — never a file system's `path`,
  `syscall` or `errno`). A callback never crosses — `append`'s `onFail` is the answer `{ landed: false, error }`,
  `scrub`'s `entriesBetween` the scrubbed entries themselves, sent along (the journal rebuilds nothing from less than
  it held: src/fs/CLAUDE.md); `drop(segment)` names the segment by its range, since the proxy's `segments` are
  copies, and the OpLog reads `segments` again after every drop. An error crosses with its `cause` one level deep
  (`{ name, message, code }`). `held` (an engine of its own lease) and `sweep` (the served side's, under the lock
  this side holds) are asked over the port; `estimate` and the catalog's store are not, and the proxy says so
  (`indexes`, `catalogRows` false) — every wrapper's members are held to the contract's by
  `tests/package/engine-wrappers.test.js`. The OpLog reads the log store's getters at once, so
  the proxy keeps them from the last answer. A record's `_id` crosses as the medium answered it — in a read, and in
  `write`'s `{ assigned }`, sent as the Map's entries and rebuilt on the other side (a port need not clone a Map; a
  served engine that answers nothing is an empty Map) — and a row's `_id` goes over to `checkWriteSet`. The database
  lives where it is opened (its seqs are minted there); the served side is one engine for every port it answers. A
  proxy is one writer's: it answers `concurrent: false` whatever the served engine says, since a slot
  (`open(path, { slot })`) and a log group's write set (`append(…, { with })`) do not cross the port.
- **The served side trusts the port as it trusts the process, no further.** A call names a store and a method of the
  contract — the table in remote.js, `Object.hasOwn` — and nothing else: not a `lock`, a files engine's `fsi`, an
  inherited `valueOf`. Every key, sid, tag, piece's name, path and reservation (an entity and a key non-empty texts, a
  value a text) is checked before a store sees it (`isKvKey`, `isRecordSid`, `checkWriteSet`: a key becomes a file
  name in the files engine, a value a filter in MongoDB); `uniques.get`/`list` are the served store's reads, the set
  its one writer, and the proxy has the store where its `capabilities.uniques` says so. A path
  may be opened only where `allow` lists it, and `remove(path)` takes what this port opened (or what `allow` lists).
  An answer that does not clone crosses as an error. A port that closes or a worker that exits fails every call
  waiting and every call after as `ALX_ERR_ENGINE_UNREACHABLE` (`reason: 'closed'`), and the served side lets go of what
  that port held — its leases, subscriptions, databases; a call past `timeout` fails the same (`reason: 'timeout'`).
  A group's append takes `{ first, last, sealedTo }` alone (`with` refused by name: it reached the engine
  unchecked), a scrub's seqs are positive safe integers and the entries between two are the ones held, never every
  integer (one past 2⁵³ walked the served thread for good); a subscription id is used once, a port holds
  `MAX_HANDLES` (1 024) databases; a refusal is said on the served side (`serveEngine({ logger })`:
  `engines.serve.refused`), and so is what the served engine says of its files: a logger does not cross the port, so
  `open` is handed this side's — a segment of the log that did not read in a worker was heard by nobody.
  A refusal of the served side is a `TypeError`: the call was wrong, not the data. A LEASE's options (`lock`, `mutex`) are held to what a lease may be asked (`leaseOptions`: `staleAfter` and `poll` numbers a timer takes — an object there was an expression of the caller's in MongoDB's pipeline, run by the server — and `queue` a boolean), the engine is asked `mode: 'fail'` whatever the message says (a wait is the proxy's, `waited`: a try a call), and a lease granted after the port stopped is released at once (`kept`): one that waited over here took `@slot.0` for a port that had closed, with nobody left to let go of it.
- **A copy is the node, not a snapshot of it.** `copyEngine` carries the identity, the epoch, the vector and the heads
  (the log's index) with every entry, so the node opens on the new engine as itself and a peer resumes its cursor
  without a bootstrap. A record's `_id` is NOT carried: it is the source medium's own name of the record, so a row
  goes without it (`withoutLocalId`) and the target names every record its own way. Both databases are held as
  `createDatabase()` holds them (the lock key, or the engine's lease — lost on the way, the copy fails
  `ALX_ERR_LEASE_LOST`), the lock key itself is not copied, and a target that holds
  `node.json` or a record is refused. The identity — the keys (with their file mode, `KEY_FILE_MODE`), then
  `node.json` — lands LAST, so a copy cut short is no node of that name, and a copy that fails removes what it wrote
  (`to.remove(path)`: the target was empty). A copy MARKS its target first — `copy.json` `{ from, started }` in the
  root namespace, removed last — so one cut short by a crash (the mark without `node.json`) is taken away by the next
  copy into that target before it begins; the lock's keys (`isLockKey`: `lock.json`, a claim on it, a holder's beat), `copy.json` and `moved.json` (a rotated source's fence,
  src/identity.js) are never copied. The sealed entries go as one segment, `batch` entries a group: retention
  compacts it as a whole, which it would have done piece by piece. The kv namespaces copied are `KV_NAMESPACES`
  (src/engine.js) and a tag's — a plugin's namespace of its own is added there — less `locks` and `waits` (a named lock is its
  holder's, a ticket its waiter's) and `uniques`: a unique key's reservations and the core's marker of the keys reserved are derived from the
  records, so neither the namespace nor the `uniques` store is copied, and the target reserves again at its open.
- **What a copy could not read, or could not clean up, is said: nobody's promise rejects with it.** Both media are opened
  with the caller's logger (`createLogger`): a segment of the source's log that fails its checksum is not in the copy, and
  a copy of such a database answered `entries: 0` and nothing else. `tags.json` that does not read and records carried
  as text are `engines.copy.unread`; of a cleanup's failures one is thrown, where the copy itself did not throw, and the
  rest are `engines.copy.cleanup.failed` with the step. The copy done is one line, `engines.copy`.
- **A copy knows what its source's log lost.** What did not read is not copied, and what is copied reads whole: the target
  sealed it as one segment and called its past complete. So the loss goes in the index (`indexOf`: `droppedTs` the newest
  stamp known, as `OpLog` moves it at an open that lost entries), an index made where there is none that reads, and the
  answer says `lost` (the owner's decisions, 2026-12-29: carried and never refused, since a database on a failing disk is
  copied to be saved). An engine's `log.load()` answers `lost` for every entry it left out: SQLite and MongoDB kept it
  for `health` alone, and said of a torn row that nothing was gone. Entries are appended in groups without a hole
  (`groupsOf`): MongoDB takes a newest group short of its documents for one never acknowledged, and dropped it whole.
- **A copy may land beside its source.** `copyEngine(from, to, { path, targetPath })` opens the target at `targetPath`
  (`path` by default): the at-rest key's rotation copies a database into another path of the same engine, sealed under
  the new key; the same engine and the same path is refused (a TypeError) before anything is held. The attachments'
  blobs are copied one by one where both engines keep them (`counts.blobs`), each HELD WHOLE BY NEITHER where both
  keyspaces stream (`copyBlob`: the source's `read` written into a session of the target a chunk at a time, a chunk
  read only when the one before it was written, the leases checked at every chunk — a blob may outlast one — the
  bytes counted against the size the read said and HASHED as they go by (`createHasher`, awaited: the browser's
  is asynchronous), committed only if they are that many and their SHA-256 is the digest, `ALX_ERR_BLOB_MISMATCH`
  `reason: 'length'` or `'digest'` otherwise; whatever fails, the session is aborted) and read, hashed and put whole
  where either side keeps a blob whole — so a blob past 64 MiB into such a target is the source's own
  `ALX_ERR_BLOB_TOO_LARGE`, and the copy's failure. The bytes ARE hashed, by the user's decision (2026-12-12; it was
  a count alone before): a copy is the last time anybody reads every byte, and where bytes that rotted would
  become the target's for good. What a copy hashes is what the keyspace hands it, so it holds only where that is
  the blob's own bytes: an engine copied from UNDER its at-rest wrapper holds ciphertext under a plain blob's
  digest, and such a copy says `blobs: 'carry'` (counted alone) — `rotateAtRest` never needs it, it copies through
  `atRest()` on both sides. The hasher costs each bundle that carries the copy about a kilobyte (`/engines`,
  `/encryption`, `/dump`). A target WITHOUT a blobs store while the
  source holds blobs is `ALX_ERR_BLOBS_UNSUPPORTED` (`engine`, `blobs`), refused after the emptiness check and before anything
  is written — a copy that silently dropped every blob would leave registers naming bytes nowhere.
