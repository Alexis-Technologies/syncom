# Changelog

All notable changes to **`@alexify/syncom`** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

This package has not been published to npm yet, and will not be until it does
what it is meant to. `package.json` carries `0.0.1`, a development placeholder,
not the version of the first release — that is chosen when the release is cut.
There is no released version section until then; everything below lands in it.

**Upgrading a checkout from before the performance branch** (nothing is published, so no
reader of the older shapes was kept): a log directory written before it does not read — its
files have no per-line checksum, so each is told `checksum` and kept under `log/corrupt/`, its
unsealed tail is not replayed, and the node begins a new epoch; a node built from `main` refuses
this branch's ops as `malformed` (the short own references of a splice, a cut or a mark) with no
refusal at `hello`, since `PROTOCOL` stays 1 until the first publication. Keystrokes made at once
or typed through a transaction or a handle that continue each other are one op, so one `change`
and one `commit` event, not one per call.

**Upgrading a checkout from before review №6** (nothing published): a tombstone's catalog row keeps its collection
and its `deleted` stamp, and a folded tombstone lives whole in the `tombstones` kv namespace. Tombstones folded by the
earlier build were stamps on a catalog row alone and were lost at any rebuild: a database that ran that build's
`cleanup` is best re-synced from a peer.

**Upgrading a checkout from before review №7** (nothing published): a blob sealed at rest is iv ‖ ciphertext bytes
now and a MongoDB blob is chunked — blobs written by the older build do not read (fetch them from a peer again, or
re-put them); the channel between the tabs of `@alexify/syncom/shared` carries `{ id, args, retry }`, so a leader and a
follower of two builds do not speak; `syncom/blob` names the record (`{ digest, id, name }`) and a host serves a
digest alone only under `allow.blob: 'any'`; a host's `query` and `count` answer `capped` beside the rows and refuse a
`$regex` unless the unit takes them; the host's revocations live in `revoked.json` of the root kv.

**Every stored format is its first version** (nothing published): no format was ever released, so none stands above
1 and no reader, upgrade or fallback is kept for what an earlier build wrote. The catalog file is `format: 1` (it
had climbed to 5, with a reader of 4 for a tag's catalog), the IndexedDB database is version 1 with its seven stores
made at once (it was 2, upgraded at its open), and a log line's scrub is the op's own mark alone. A development
database of an earlier build is deleted, not migrated: IndexedDB refuses to open a database of a higher version
(`VersionError` — delete it in the browser), a live catalog of another format is rebuilt at the open, and a tag whose
catalog is of another format is dropped (`tags.dropped`). `tests/package/formats.test.js` holds every format and
version constant of `src/` to 1 until the first release.

**Upgrading a checkout from before alexiskills 1.1** (nothing published): every error code carries the `ALX_ERR_`
prefix — switch on `ALX_ERR_NOT_FOUND`, never `NOT_FOUND`; a wrong argument is an `ArgumentError` (`name`
`'ArgumentError'`, `code` `ALX_ERR_INVALID_ARGUMENT`) and a refused value a `DataError` whose fields are under
`details` — both still `instanceof TypeError`. A host's refusal keeps its numeric code and its `reason`.

**Upgrading a checkout from before alexiskills 1.2** (nothing published): every error class takes
`(message, options = {})`, as `Error` does — `new SyncomError('ALX_ERR_NOT_FOUND', 'gone', { id })` is
`new SyncomError('gone', { code: 'ALX_ERR_NOT_FOUND', id })`, `new DataError(code, message, details)` is
`new DataError(message, { code, details })`, `new HookError(hook, cause)` is `new HookError(message, { hook, cause })`
and `new ValidationError(entity, issues)` is `new ValidationError(message, { entity, issues })`. What an error carries
is unchanged (`err.code`, `err.id`, `err.details`). A connector adapter's error for a backend's answer carries
`statusCode`, no longer `status`.

### Changed (breaking)

- **A connection holds one node.** A second node that greets on a connection another one stands on is refused with 409
  `CONNECTION_TAKEN`, an `error` event of its database that says to give it a connection of its own. It took the place
  of the first before: the first ended with `ALX_ERR_HANDSHAKE_LOOP` and heard of nothing any more, and the second was
  told nothing. The same node may greet again, and so may another user's once the identity before is over; a unit of
  its own on the server is a place of its own. The new procedure `syncom/bye` (`{ node }` → `{ left }`) frees a
  connection that stays open. `PROTOCOL` stays 1. SYNC-67. Budgets raised by measure: `/host`
  38.85 (38.813 KB, 182 B of it), `/hubs` 26.05 (26.030 KB, 158 B), `/all` 283.8 (283.792 KB, 225 B).
- **One rule of a logger, at every door that takes one.** Without a `logger` the console hears `warn` and `error`, `false`
  or `null` silences it, and one that is given hears every level: so `createDatabase()` had it, while `serveEngine()`,
  `mongoSharedLog()` and an `OpLog` opened by hand said nothing unless they were given one. A worker that served a
  database with a damaged log was silent, and so was the page: a logger does not cross the port. `serveEngine()` hands
  its own to the engine it serves now, and `copyEngine()`, `migrateStorage({ mode: 'copy' })`, `rotateAtRest()` and
  `dropDatabase()` take one. A copy leaves out what its source no longer reads, and says so. Pass `logger: false` where
  the console is not to hear it. TEL-5. Budgets raised by measure: `/engines` 19.8 (19.768 KB, 275 B of it),
  `/encryption` 19.5 (19.486 KB, 300 B), `/replication` 43.45 (43.446 KB, 201 B), `/versions` 41.2 (41.197 KB, 223 B),
  `/dump` 16.15 (16.139 KB, 261 B).

- **A browser client carries what a client needs.** The core, `/idb` and `/sync` in one bundle are 138.9 KB, 181.5
  before, and `pnpm size` holds that bundle to 138.95 from now on: what a page never runs is in blocks of its own, the four
  changes below. `@alexify/syncom/all` registers every one of them and works as it did.

- **`/sync` is the dialing side alone.** What a node that is dialed runs is a plugin of its own, `@alexify/syncom/host`,
  and the hubs of a shared log another, `@alexify/syncom/hubs`. A server that opens the lean core registers them beside
  `sync` — `plugins: [sync, host]`, and `[sync, host, hubs]` with `sync.sharedLog` — and calls what it called: without the
  plugin `db.sync.unit()`, `revoke()`, `unrevoke()`, `reauthorize()`, `release()`, `sessions()`, `hosted()` and `shared()`
  are `ALX_ERR_PLUGIN_MISSING`, and `sync.authorizeWrite` and `sync.sharedLog` are refused at the open. The types moved with
  them: `SyncUnit`, `SyncUnitOptions`, `SyncLimits` and `HostedPeer` to `/host`, `SharedStats` to `/hubs`. SYNC-63, SYNC-64.

- **What takes another node's state left the core for `@alexify/syncom/replication`.** `db.applyRemote()`,
  `mergeSnapshot()` and `adoptVector()` are its methods and `outbound()` its export, no longer the root's. The `sync` plugin
  brings them, so who syncs names nothing more; a database that merges a branch (`/branch`) or a dump
  (`importJSON({ mode: 'merge' })`, `migrateStorage({ mode: 'merge' })`), or carries ops over a transport of its own,
  registers it — `ALX_ERR_PLUGIN_MISSING` otherwise. `snapshot()`, a dump written and one read as inserts stay the core's.
  SYNC-10.

- **A browser database names its engine.** `createDatabase({ path })` without `engine`, or with `fsi`, is an
  `ArgumentError` in a browser that names the two it may mean: `idbEngine()` of `@alexify/syncom/idb`, and `filesEngine()`
  of the new `@alexify/syncom/fs` — the files engine over OPFS, or over a backend given. `defaultFsi`, `read`, `write`,
  `exists`, `remove`, `list` and `filesEngine` are its exports, and the browser entry's no more. In Node.js
  `createDatabase({ path })` opens files as it did, and so does `/all` over OPFS in a browser. Two `filesEngine()` over one
  backend are one medium now: a second open of a path in a process meets the first (`closeDuplicates`, `lock: 'wait'`)
  whichever way each was opened. ENG-20, ENG-21.

- **Budgets of the lean client, by measure:** the main entry 94.8 (94.755 KB, 20.2 KB less), `/versions` 41 (40.979 KB,
  8.2 KB less); `/sync` 70.7 (70.691 KB) and `/replication` 43.3 (43.251 KB), each bundled alone with the op model, the log
  and the commit path of the core; `/fs` 15.7 (15.696 KB), `/host` 38.4 (38.399 KB), `/hubs` 25.85 (25.819 KB),
  `/presence` 5.25 (5.217 KB, 91 B more), `/all` 282.1 (282.064 KB, 1.4 KB more).

- **A node goes on asking for what was taken back from it.** After a `sync.revoke()` the registry entry of a node keeps
  the `scopes` it was registered with and has what is left as `granted` (it took the scope out of `scopes`, and nobody
  could give it back): read `granted ?? scopes` for what a node has of a host. SYNC-41.

- **`sync.revoke()` returns a promise, and what it takes back stays taken.** Access ends at the call, as before; the
  promise resolves once the revocation is on the medium and rejects with `ALX_ERR_UNPERSISTED` where it is not — a write
  that failed was a line of the log, and a restart granted the scopes again. On a hub that cannot write it is
  `ALX_ERR_READ_ONLY`, as `release()` is: it went no further than that process. A node granted everything (`'*'`) keeps
  the rest, `['*', '@a']`: it forgot what it had of `a` and was sent every new record of it. What was taken back is a
  row a node (`revoked/<hash>` of the kv, in place of `revoked.json`), read at every hello, so every instance over one
  database goes by it; a row that does not read makes that node's hello 503 `UNDECIDED`, where a torn `revoked.json`
  granted every node everything. SYNC-52. Budgets raised by measure: the main entry 114.15 (114.119 KB, 232 B of it),
  `/branch` 8.4 (8.356 KB, 296 B of it), `/presence` 5.15 (5.121 KB, 26 B of it), `/all` 271.7 (271.679 KB, 735 B of
  it), `/sync` 61.5 (61.450 KB, 786 B of it), `/versions` 48.6 (48.589 KB, 186 B of it), `/dump` 15.95 (15.903 KB, 9 B
  of it).

- **No credential goes through syncom: `token` is gone from `addNode()`, from `hello` and from the registry on disk.** It
  was sent for `authorize()` to read and lay in `remote/<url>.json` as plain text. Who calls is the transport's to know:
  give wrpc's client `headers` or `bearerAuth` (`@alexify/wrpc/auth`) in `sync.connect`.

- **On a host that knows its users a node is somebody's, and so is an op.** A node id was whatever its caller said,
  and `op.actor` whatever the writer wrote: a signed-in user could greet as another's phone, push ops in its name and
  sign an edit with a colleague's. The first user a node greets as has it now (`unit({ nodes: 'bind' })`, the default;
  kept in the `nodes` namespace of the database, told between the hubs of a shared log), and another's hello as it is
  403 `NODE_CLAIMED` until `sync.release(node)`; `'prove'` leaves it to the holder of its key, `'app'` to the
  application. A user's node pushes its own ops alone, unless `unit({ relays })` names it: a hub that dials another as
  a user has to be named, and is told what stays with it (`ALX_ERR_NOT_RELAYED`). An op that names an author names the
  user behind the node, or is refused (`reason: 'actor'`; `unit({ actor })` reads another field, `false` holds it to
  nobody). Without a principal — no `auth` on the server, another transport — nothing of this is asked. SYNC-42 to
  SYNC-44. Budgets raised by measure: the main entry 112.4 (112.389 KB, 196 B of it), `/branch` 8.1 (8.067 KB, 47 B),
  `/all` 267.65 (267.643 KB, 2384 B), `/chain` 4.55 (4.502 KB, 4 B), `/sync` 58.9 (58.869 KB, 3369 B).

- **A host asks what the USER may have: `unit({ scopes })` in place of `unit({ authorize })`.** `authorize(context,
  hello)` said yes or no to a node once, at hello, and the scopes were whatever the node had named. `scopes(principal,
  hello)` answers with the scopes the user behind the node may have — `principal` as the transport knows its caller,
  wrpc's `auth` — and the node is granted what it asked for of them (`granted` in hello's answer, in `peers()` and
  `listNodes()`). It is asked again before the next thing is taken or sent once the answer is `revalidate` ms old (60
  000) or wrpc looked at the user anew, `recheck()` among it; what the user lost goes at once, and comes back with the
  next hello that grants it. While the function throws nothing goes either way and nothing is lost (503 `UNDECIDED`).
  Whether a caller may call at all is wrpc's `auth` to say. A database with a `sync.scope` is not hosted without
  `scopes`; `scopes: '*'` says that everybody may have everything. `unit()` refuses an option it does not know, so an
  `authorize` left behind is an error and no open door. `peer.principal` names the user in `authorizeWrite`,
  `beforeSend`, the `hello` and `refused` events; `ALX_ERR_REVOKED` and `onRevoke` say `durable`. SYNC-38 to SYNC-41.
  Budgets raised by measure: `/all` 265.35 (265.314 KB, 2077 B of it), `/sync` 55.6 (55.579 KB, 1961 B).

- **A host's refusal names its check in `details.check`, not in `reason`.** The dialer never saw `reason`: wrpc carries
  an error's code, message and `details` alone. `error.details.check` is what an application reads where it read
  `error.reason` (over the in-process link, the one place it was there), `error.details.detail` what a snapshot refused
  503 `SHARED_LOG` had as `detail`. A 403 has `details.reason: 'forbidden'` beside it, wrpc's own word. The host's log
  lines, metrics and the `refused` event keep `reason`. `MemoryLink` hands an error over as wrpc does: a failure of the
  host's own — a hook that threw — is a 500 without its words.

- **A host that scopes its records refuses a client that does not.** A node without `sync.scope` mints every op a global
  one, so what it wrote went to every peer of its host, whatever board or tenant the record named — the WebRTC hub
  example did just that. Its hello says so now (`scoped`, and the link's `direction`), and a host with a scope function
  answers 400 `UNSCOPED`, the peer `terminal`. Give the client the host's scope function, or register the host with
  `direction: 'pull'`: such a node reads, and its pushes and uploads are 403 `READ_ONLY`. A thin client that greets over a
  socket and only queries says `direction: 'pull'` too. SYNC-35.

- **`syncom.lock.wait` is `syncom.open.lock.wait` (code review №12, cluster 9; the owner's decision 11).** What
  `createDatabase()` spent taking its lock or slot had a name one letter from the named locks' `syncom.locks.wait`;
  renamed, no alias.
- **Sixteen names are no longer free for an entity's `statics` under `/all`.** `@alexify/syncom/all` registers the
  `mql` plugin, which puts MongoDB's driver methods on every collection: `find`, `findOne`, `countDocuments`,
  `estimatedDocumentCount`, `aggregate`, `insertOne`, `insertMany`, `updateOne`, `updateMany`, `replaceOne`,
  `deleteOne`, `deleteMany`, `findOneAndUpdate`, `findOneAndReplace`, `findOneAndDelete`, `bulkWrite`. An entity that
  declares a static under one of them — `statics: { find() { … } }` opened as it was before the plugin — is refused
  at `createDatabase()` and at `addCollections()`: a static never shadows a collection's method. The refusal names
  the plugin now (`statics.find is the collection method find() of the 'mql' plugin — rename the static, or open
  without the plugin`), where it said "a member of every Collection already" of a name no Collection of the core
  has. Rename the static, or open through the core with the plugins listed by hand, `mql` left out.
- **The record id is `sid`, everywhere.** The id of one record was `id` in a row, on a `Document`, in an op and in
  every format that holds one, beside a node's id, a list element's, a mark's, a tree node's, a blob's and an event's;
  it is `sid` now, the one name for it, and the others keep theirs. A row reads `{ ...data, sid }` — a cursor's,
  `fetch()`'s, a live result's, `populate`'s, the MCP tools', a connector's, a dump's (`{ sid, data, meta }`) — and
  `Document#sid`, `Reference#sid` and `TextHandle#sid` name it; a query says `sid` (`select({ sid: { $in: sids } })`,
  `order('sid')`, a page token `{ keys, sid }`), and a `TextIndex` answers `{ sid, score }`.
  `createDatabase({ getSid })` mints it (and still the node id of a fresh directory), `Database.generateSid()` is the
  default, `findBySids(sids)` reads many, and an entity's `sidField` (`sid`, or the schema's `<entity>Id`) or a
  composite `sid: { fields, separator }` derives it; `ALX_ERR_INVALID_SID` and `ALX_ERR_SID_IMMUTABLE` are the codes,
  and an error that names a record carries `sid` (`sids` on `ALX_ERR_UNPERSISTED`), as the events and the hooks'
  contexts do (`change { sid, action }`, a commit's changes, a conflict, a bulk's verdicts, a push's refusals). An op's
  key is `sid`, in the header's slot and `packOps`' as before — both positional, so a fingerprint, a digest and a
  signature are the bytes they were and `PROTOCOL` stays 1 — while a chain block's data is `{ sid, hash }`, its hash
  with it. The engine contract has `records.sids()` and `copies.sids(tag)` and a write set's rows `{ sid, … }`:
  MongoDB's field and SQLite's column are `sid` (their indexes and keys too), IndexedDB's key paths `['p', 'sid']`,
  `['p', 'sid', 'name']` and `['p', 'tag', 'sid']`. `syncom/blob` and `syncom/blobPut` take `{ digest, sid, name }`,
  an upload waiting on disk is `{ v, url, sid, name, at }`, a connector's checkpoint `{ at, sid }`,
  `{ seconds, nanoseconds, sid }` or `{ updatedAt, sid }` (a backend's own `_id`, `$id` or `id` stays its own), the
  span attribute `syncom.record.sid`, and every log line's field that named a record `sid` (`sids` for a list). A
  development database of an earlier build is deleted, not migrated. The longer name costs bytes, the budgets raised
  by measure: the main entry 88.1 (88.098 KB, 43 B of it, and 6 B the name's registry check left over the budget of
  the commit before), `/all` 215.45 (215.429 KB, 58 B), `/query` 18.15 (18.108 KB, 8 B).
- **A database has a name.** `createDatabase({ name })` was an alias of `path`; it is now what the database is called
  — its path where it is given none, and the path its name where that is absent. Every log record carries it as
  `db`, every span and metric as `syncom.db`, the `lease` event and the shared facade's events as `name`, the messages
  of its errors (`Database 'inbox' at tenant-7/inbox …`) and `stats().name`; `db.name` reads it. It is kept with the
  database at its first open (`name.json` of its root namespace): an open that names none takes it, a follower reads
  its writer's, and one that names another rejects with `ALX_ERR_NAME_MISMATCH` (`DataError`, `{ name, stored, path }`).
  A branch is called `<parent's name>:<path>` unless named. Budgets raised by measure: the main entry 88.05 (88.036
  KB, 772 B of it), `/all` 215.4 (215.353 KB, 960 B), `/telemetry` 5.55 (5.529 KB, 160 B), `/sync` 51.15 (51.130 KB,
  73 B), `/testing` 10.3 (10.294 KB, 72 B), `/branch` 7.75 (7.700 KB, 40 B), `/shared` 9.55 (9.514 KB, 32 B).
- **Every record has a storage-local `_id`.** The medium's own id of the record's document: MongoDB's ObjectId (as
  its 24-hex string), SQLite's rowid, a counter of the IndexedDB, memory and files engines — never replicated, never
  in an op, a snapshot or a dump, stable while the document lives. A query's rows carry it (`{ ...data, sid, _id }`),
  so do `doc._id` and `db.localIdOf(sid)`; it is queryable and sortable (`select({ _id })`, `{ _id: { $in } }`,
  `order('_id')`, `index: ['_id']`), answered from the catalog (its row's eighth cell). `get()` leaves it out — what
  feeds a connector or an attachment never carries it — and it is read-only: a whole record written leaves an `_id`
  key out, a field write, an operator or an unset naming it is an `ArgumentError`. The engine contract answers it on
  every read and `write()` resolves `{ assigned }` for the records a set made (`capabilities.localId`). SQLite's
  `records` table keys by `id INTEGER PRIMARY KEY AUTOINCREMENT` (a record made again never gets an id back), the files
  engine reserves its counter ahead in `^ids.json`, IndexedDB counts in its meta store, and `atRest()` stores a record
  as `{ sealed }` so the inner engine keeps its own `_id` in the clear. Budgets raised by measure: the main entry 89.65
  (89.624 KB, 1563 B of it), `/all` 217.25 (1852 B), `/query` 18.65 (504 B), `/idb` 8.25 (326 B), `/encryption` 16.05
  (204 B), `/versions` 45.45 (197 B), `/testing` 10.5 (182 B), `/engines` 14.75 (180 B), `/memory` 6.4 (177 B), `/dump`
  13.05 (105 B), `/local` 3.25 and `/connector` 11.25 (3 B each).
- **MongoDB's `_id` is MongoDB's.** Every collection's documents keep the ObjectId the driver gives them; syncom's
  key is a unique compound index over the flat fields (`{ p, sid }`, `{ p, ns, key }`, `{ p, seq }`…, the lease
  `{ p }`, the shared log's `{ topic, n }`), its fence the same E11000 on that index. A follower hears a deletion by
  its pre-image (`changeStreamPreAndPostImages` on `records`), so change streams need MongoDB 6.0 or later — an older
  server is an `ArgumentError` at the first open unless `changes: false`.

- **The lock key is a lease that frees itself.** A `lock.json` was held for as long as its pid was alive, whatever
  its age: a worker thread that crashed or was `terminate()`d without `close()`, a container restarted under the same
  pid, or a pid another process took kept the database locked until the process restarted. `lock.json` now names its
  holder (`{ id, pid, threadId, host, started, space, since, ttl }`) and is never written again; the holder beats under a key
  of its own (`lock.<id>.beat`) every third of `lock.staleAfter`, which is 30 s now (it was 30 minutes for a lock whose
  pid could not be checked). A lock is stale once its process is known gone (another pid of the host, dead; this pid
  of an earlier start) or once it was not beaten for its holder's lease. The holder fences itself: two thirds of the
  lease without a beat that landed (a blocked event loop, a laptop that slept, a clock that jumped) is no longer safe
  to beat plainly, so it takes its lock again under an exclusive claim on its own incarnation
  (`lock.json.takeover.<id>`) while its writes wait, and goes on where nobody took it; where the lock or the claim is
  another opener's it is `ALX_ERR_LEASE_LOST` (`reason: 'taken'`), and the database is read-only from there.
  `stats().lock.expiresAt` and the `lease` event now speak of the lock key too. Node.js's `navigator.locks` is one
  thread's (a worker's lock is not seen by another thread), so it is still never used for the lock. Budgets raised
  by measure: the main entry 87.3 (87.282 KB, 1557 B of it), `/all` 214.45 (214.415 KB, 1590 B), `/engines` 14.55
  (14.542 KB, 1112 B), `/encryption` 15.85 (15.812 KB, 1119 B), `/dump` 12.95 (12.911 KB, 1109 B).

- **`branchInfo().missing` is `{ count, sample }`.** It listed every digest a branch was made without: a fork with
  `attachments: false` of a store of 5 000 files wrote 335 KB of them into `branch.json`, read whole at every
  `branchInfo()`. It counts them and names the first hundred.
- **An `advance` is an op a scope.** A word on a joined state runs in the stream of that scope's merges
  (`origin@~@from@scope`), so whoever has it has the state it speaks of, and a peer is told of no scope it does not
  take; it was one op that named them all. `adoptVector()` answers `{ ops, vector }` in place of the one op, and
  `applyRemote()` `adopted`, the streams such a word moved. Budgets, by measure: the core 82.8 → 83.1 KB (83.063
  measured, 307 B of it), `/all` 208.75 → 209.4 (209.362, 645 B), `/sync` 49.8 → 50.3 (50.292, 540 B), `/branch` 6.55 →
  6.75 (6.730, 186 B), `/text` 45.2 → 45.45 (45.440, 287 B), `/tree` 9.1 → 9.35 (9.342, 279 B), `/versions` 43.35 →
  43.65 (43.617, 282 B), `/cleanup` 3.65 → 3.95 (3.902, 272 B).
- **The ops of a joined state run in a stream per source and scope.** A `merge` and an `advance` are of
  `origin@~@from` — `origin@~@from@scope` for a record's scope — where they all shared `origin@~`; `from` is a stream
  name, or the op is malformed. A vector of a node that joined a scoped host has a key a scope. A development
  database of an earlier build that joined a state numbers those ops the old way: it is deleted, not migrated. `applyRemote()` answers
  `gapped` beside `gaps`, and a push's answer too.
- **`ahead: 'hold'` holds whatever carries data of a newer version, and loses none of it.** A bootstrap applied a newer
  host's records at once, and so did the `merge` a relay had made of one: only an op that said its version was held. Now
  a snapshot's record, a relayed `merge` and an imported dump's record are held by the version of the record. What is
  held stays in the log past any retention until the node runs that version — it was dropped, and no peer offered it
  again — so `sync.retention.ops` may be anything under `'hold'`, and `schemaInfo.held` is `{ replayed }`: `lost`, and
  the log's `droppedHeld` and `resetDroppedHeld()`, are gone. `snapshot()` serves a record with what is held of it: a
  node that joined through a holder took its vector and never got those records. A `delete` and a `purge` are not held.
  Opened with `ahead: 'apply'`, a node applies what it held. A newer record that a snapshot applied under `'apply'` is
  told (`schema` `{ kind: 'ahead', held: false }`) as an op is. The log grows from the first held op on: about 42 MB for
  50 000 small writes. Budgets, by measure: the core 81.9 → 82.4 KB (82.375 measured, 522 B of it), `/all` 206.9 →
  207.5 (207.479, 606 B), `/versions` 42.7 → 43.2 (43.178, 512 B), `/attachments` 12.1 → 12.15 (12.117, 25 B).
- **A dump of another schema version is read, not refused.** `importJSON()` compared the hash of `schema.snapshot`
  alone: a backup of yesterday's version was `ALX_ERR_SCHEMA_MISMATCH` after an upgrade, though a merge reads it through
  the lens as it reads a peer's records, and two databases without a snapshot were never compared at all, so an insert
  between two versions landed in the old shape under the new version and no migration ever saw it. Now an older version
  comes in either way; a newer one by `merge`, and is refused to an `insert` (it would be migrated twice after an
  upgrade), whole and before anything lands; one version under two hashes is
  refused unless `force: true`, which takes nothing else. The error says `reason` — `'version'` or `'hash'` — and
  `expected`/`given` are the versions or the hashes. `dump.schema.version` says what version records without a meta are
  of. Budgets, by measure: the core 81.7 → 81.9 KB (81.865 measured, 200 B of it), `/all` 206.65 → 206.9 (206.883,
  300 B), `/sync` 48.8 → 48.85 (48.814, 67 B), `/versions` 42.55 → 42.7 (42.678, 140 B), `/dump` 9.3 → 10.25 (10.208,
  981 B), `/attachments` 11.95 → 12 (11.965, 60 B).
- **`s3Blobs()` asks for a twelfth command class, `DeleteObjectsCommand` (code review №8, SC-6).** An `sdk`
  object that names the commands by hand — to keep a bundle small — names it too, or the store refuses to be made
  (`ALX_ERR_INVALID_ARGUMENT`, naming the class). The `@aws-sdk/client-s3` module itself has it.
- **The `transfer` event has a `phase` (code review №8, O-7).** It told ticks alone — `bytes` of `size`, once a
  mebibyte and once more at the end — so a listener knew neither that a transfer had begun nor that it was over,
  and one that broke stood at its last step for good; `db.attachments.get()` of bytes this node lacked told
  nothing at all. A transfer is told from its `start` (`bytes` 0) through `progress` to its `end` — or `failed`,
  with the `error` — for an upload, a `fetchBlob` and a `fetchBytes` alike. A listener that read `bytes === size`
  as "done" reads `phase === 'end'`: the last step of a blob of whole mebibytes has the same bytes. A direct
  upload that falls back to the link is a `failed` transfer and another from its own `start`, where it climbed to
  the whole and began again. `sync.transfers()` lists the transfers under way (`BlobTransfer`). Budgets, by
  measure: `/sync` 48.2 → 48.4 KB (48.371 measured, 188 B of it), `/all` 205.75 → 205.95 (205.931, 206 B).
- **A blob sealed at rest binds its length to its key (code review №8, S-6).** The key of a sealed blob is
  sealed at `<n>:<path>/blobs/<digest>#<bytes at rest>`, where it was the place alone. A blob sealed by an earlier
  build does not open (`ALX_ERR_DECRYPT_FAILED`, `reason: 'key'`): the format's number stays 1, nothing is
  published, and a development database whose blobs are sealed is deleted, not migrated. A failure to open a blob
  says more than `key` now (below), and a sealed keyspace's `read()` of a blob that is not there answers `null`
  from its first ask, as `size()` did.
- **`uploads` is a kv namespace of a database (code review №8, SC-2).** `KV_NAMESPACES` names it: `copyEngine`
  copies it, the files engine keeps it as a directory and `engine.remove(path)` sweeps it. `uploads.json` of the
  root namespace is read no more, and `MAX_UPLOADS` is gone.
- **The publication of a blobs store is by digest and variant (code review №8, S-4).** `BlobPublication`:
  `url(digest, variant?)`, `published(digest, variant?)`, `unpublish(digest, variant?)`, `list()` → `[{ digest,
  variant }]` (it answered digests), and `publish(digest, words)` — at the door a register's `{ type, encoding }`
  and nothing else, behind it `{ type, encoding?, disposition?, variant }` as the door decided them (a store
  implements that side). The key of a published copy that says a type or an encoding is `<digest>.<variant>`:
  a URL handed out for such a copy by an earlier build is no copy's any more — the next `url()` lays the new one,
  and a `sweep()` takes the old one back. New types `BlobCopy` and `BlobCopyWords`.
- **The directory lock is exclusive or refused** (the alexiskills review, E2; js-async-concurrency). Outside a browser
  the lock was `lock.json` written and read back where the backend had no exclusive `create`, and two openers could
  each read their own and both hold the database — minting the same seqs, which is what the lock exists to prevent.
  A backend without `create` and without Web Locks is now `ALX_ERR_LOCK_UNSUPPORTED` (a `DataError`; `lock: false`
  opens it), and the IndexedDB file store (`createIdbFsi`) has an exclusive `create` through `add()`. A stale lock is
  taken over by one opener at a time, under an exclusive claim on the incarnation it read
  (`lock.json.takeover.<id>`): two that read the same stale lock once both removed it, the second removing the
  first's new one. `lock: 'wait'` gives up after 60 seconds by default
  (`timeout: Infinity` waits for good), and under Web Locks too, through the request's signal: it ignored `timeout`
  there and waited forever. The poll is jittered and the owner id comes from `crypto.getRandomValues`.

- **Every error class takes `(message, options = {})`, as `Error` does (alexiskills 1.2).** `SyncomError`,
  `DataError`, `HookError`, `ValidationError`, `ArgumentError` and `ArgumentRangeError` take the message first and
  the rest in `options`: the code, the fields the code documents (laid on a `SyncomError` under their own names, as
  before; a `DataError`'s `details`), and the standard `cause`, set only when it is not `undefined`. `HookError` and
  `ValidationError` set their code themselves; syncom writes a `ValidationError`'s message as before. The 152
  constructions of `src/` are rewritten; a field is never assigned to an error after it is made (the schema
  plugin's `cause`, Supabase's), and `SyncomErrorOptions` and `DataErrorOptions` are exported types.
- **A connector adapter's error for a backend's answer carries `statusCode`, as `error-handling` asks**, no longer
  `status`: CouchDB's, GraphQL's, Google Drive's, OneDrive's and the requester they share.

- **Every error code starts with `ALX_ERR_`, as every Alexis library's does (alexiskills 1.1).** The 71 codes of
  `SyncomErrorCode` and the 8 of `DataErrorCode` keep their names after the prefix: `NOT_FOUND` is
  `ALX_ERR_NOT_FOUND`, `INVALID_ID` is `ALX_ERR_INVALID_ID`. A host's wire refusal is not an error code and keeps its
  numeric `code` and its `reason` (`403` `READ_ONLY`, `404` `BLOB_NOT_FOUND`), as wrpc carries them.
- **A wrong argument is an `ArgumentError`, a refused value a `DataError`.** Every one of the 556 `TypeError`s of
  `src/` is now one of syncom's own classes, exported from the root: an `ArgumentError` (`code`
  `ALX_ERR_INVALID_ARGUMENT`) for a wrong argument, option, definition or hook result, an `ArgumentRangeError` (a
  `RangeError`, the same code) where `@alexify/syncom/order` threw a `RangeError`, and a `DataError` — what `typed()`
  made — for a value of data or configuration: one shape, its code and `details` (`{ entity, field }` of an id a
  collection refused, `{ length, max }` of a blob past the cap), where the fields used to ride on the error. Both
  TypeError kinds still pass `instanceof TypeError`; `name` is the class's. The `TypedErrorCode` type is
  `DataErrorCode`, and `ErrorCode` is the union of every code.

- **The log's files and an op's payload changed shape** (nothing is published, `PROTOCOL` stays
  1): a log file is `{"e":[[seq, fp, header, payload, rest?, flags?]],"c":"<crc32>"}`, its CRC-32
  checked before it is parsed, and a segment is the lines its groups were journaled as and a
  trailer; an op names what is its own origin's without the origin — a run by its stamp, an
  element as `ts:offset`.

- A record id is `[A-Za-z0-9_@-][A-Za-z0-9._@-]{0,127}`; every writer rejects
  anything else (`code: 'ALX_ERR_INVALID_ID'`), `get()`/`has()` answer absent, and a
  peer's op or snapshot record with another id is dropped as `malformed`.
- `applyRemote()` answers `{ applied, skipped, duplicates, gaps, malformed,
  unsigned, forged }` (the `sync` and `apply` events carry the new counts too), and takes
  `adoptFrom`: an `advance` is adopted only when its origin is that node.
- `storage.on('error')` payloads carry `code` — `ALX_ERR_OP_REFUSED`, `ALX_ERR_OP_INVALID`,
  `ALX_ERR_SKEW`.
- `createDatabase({ sync: { maxSkew } })` (default 24 hours) bounds how far ahead of the
  node's clock a peer's stamp may be.
- A hosted unit refuses `push` ops outside the peer's hello scopes (answer
  field `outOfScope`, `refused` event) and serves `snapshot`/`changes` for the
  granted scopes only (403 when none of the asked ones is).
- `loadKeys` rejects with `code: 'ALX_ERR_KEYS_INCOMPLETE'` when exactly one of
  `public.pem`/`private.pem` exists; before, it generated a new pair.
- `fsi.write(dir, name, content, options?)` takes an optional `{ mode }` hint;
  `withSync` forwards it. Adapters without permissions ignore it.

- **`createDatabase()` is exclusive by default.** A second instance over the same
  directory used to open silently and mint the seqs of the first; it now
  rejects with `code: 'ALX_ERR_LOCKED'` unless `lock: 'wait'` or `lock: false`.
- **Smart contracts moved to `@alexify/syncom/contracts`.** `SmartContract`
  and `DataReader` (and their types) are no longer on the package root:
  `SmartContract.load` runs code from the chain, and a process that never
  imports the subpath — a hub — never does.
- An entity definition is `{ schema?, idField?, validate?, index?, unique?,
  fields?, search? }` and any other key is a `TypeError` at `createDatabase()`; a legacy field
  map (`Post: { title: 'string' }`) goes under `fields`. A `schema` with a
  key other than `version` and `entities`, and a `getId` that is not a
  function, are refused at `createDatabase()` too (the latter used to be ignored).
- `SyncManager` is constructed as `new SyncManager(storage, options)`; nodes
  no longer carry `type: 'uplink' | 'downlink'` — every registered node is
  dialed, and any node can host. `src/sync.browser.js` is gone: one
  `src/sync.js` over `fsi` serves both halves, and the browser registry is
  persisted in OPFS.
- The in-memory `Database.#updates` array and `addUpdate()` are gone; the
  operation log replaces them. `set()` on an existing record is a whole-record
  write; `update()` on a counter field, and `inc()` on a register field, throw.
- `delete()` leaves a tombstone on disk; `list()`, `get()` and `has()` hide it.
- The browser bundle budget was raised from 5 KB to 14 KB min+gzip for the
  replication engine.
- **Node.js ≥ 24 is required** (was `>=18`).
- Browser modules follow the `*.browser.js` pattern:
  `src/{crypto,fsi,sync}-browser.js` → `src/{crypto,fsi,sync}.browser.js`.
- The default storage directory is `syncom` (was `gs`).
- Type names `GsRecord` / `GsCollection` → `SyncomDocument` / `SyncomCollection`.
- `exports` gained a `browser` condition resolving to `browser.js` /
  `browser.d.ts`, and a `./package.json` entry.
- The `bench:compare` and `size:compare` scripts were removed; they pointed at
  files that were never written.

### Added

- **A real fallback from the WebSocket to Server-Sent Events.** The WebSocket page hands the client a list, `[ClientWsTransport,
  ClientSseTransport]`, where it showed SSE alone, and says when wrpc goes through it: for the first connection, and
  later only under a finite `reconnect.retries`. The example and a test run it behind a network that kills every
  WebSocket. The page also says what each wrpc import adds to a browser's bundle. SYNC-25.
- **A node in a SharedWorker and its tabs on one connection.** The SharedWorker page shows it over wrpc 5.1: the worker
  syncs through a client, wrpc's `WrpcClientProxy` lends that client to the tabs for the calls they make to the server
  themselves, and a router beside it takes their writes. The recipe runs as an example over IndexedDB and as a test over
  real servers. TABS-10.
- **`keepOpen`: a node, or a tab's writes, over a client the application goes on using.** `createWrpcLink(client, {
  keepOpen: true })` and `createSharedChannel(client, { keepOpen: true })` leave the client open as they close, and the
  application closes it. A node switched off closed the client of whoever shared it, and could not come back over it; a
  tab's channel closes after every call that failed, so one write past its timeout ended the writes and the API calls of
  that tab for good. The node says goodbye to its host instead (`syncom/bye`), and the next may stand on the connection.
  `SyncLink` has `keepOpen` for a link of your own. SYNC-68, TABS-9. Budgets raised by measure: `/sync`
  70.95 (70.920 KB, 93 B of it), `/all` 283.95 (283.930 KB, 139 B), a whole browser client 139.45 (139.413 KB, 119 B).
- **One telemetry value for syncom and wrpc.** `createDatabase({ telemetry })` and `createTelemetry()` take what
  `createTelemetry()` of `@alexify/wrpc/telemetry` answers, the only form a wrpc 5 client takes. Handed to a database
  before, it recorded nothing and a warning said so (`telemetry.unusable`). It is known by its shape, wrpc is not
  required, and `includeIdentity: false` inside it is heard. `WrpcTelemetryLike` types it. Budget raised by measure:
  `/telemetry` 6.9 (6.852 KB, 31 B of it).
- **The life of a database and of a connection is in the log.** At `debug`: `open.start`, `open.done` (how long, how much of
  the log was replayed) and `close.done`; `sync.peer.connected` and `sync.peer.disconnected` where a node dials,
  `sync.session.open` and `sync.session.close` where it is hosted. At `info`: `sync.bootstrap`, a state fetched whole, and
  `sync.scopes.forgotten`, the records a lost scope took out of this node, which no op says. An open that takes long says
  which step while it runs, at `warn` (`open.step.slow`): under `lock: 'wait'` it waited for another instance for up to a
  minute without a word. TEL-7, SYNC-65. Budgets raised by measure: the main entry 95.1 (95.053 KB, 267 B of it), `/all`
  283.25 (283.236 KB, 477 B), `/sync` 70.85 (70.829 KB, 140 B), `/host` 38.6 (38.575 KB, 66 B), `/hubs` 25.9 (25.853 KB,
  24 B), and a whole browser client 139.3 (139.297 KB, 424 B).

- **Failures that nobody heard are said.** Each is a line of the logger now, where a `catch` swallowed it or only an event
  carried it, gone without a listener. `/shared`: an instance that would not close (`tabs.close.failed`), a leader that
  lost the election and could not open as a follower (`tabs.demote.failed`). Hosts and hubs: a torn row that kept a node
  from greeting for good (`sync.node.unread`), a write another hub reports refused (`sync.error`), a slot's cursor that
  does not read (`shared.cursor.unreadable`). A purge that could not look through the evidence copies
  (`log.corrupt.unscrubbed`). Telemetry that was given and records nothing, which used to be off in silence
  (`telemetry.unusable`; `createTelemetry()` takes a `logger`). TEL-6, TABS-8. Budgets raised by measure: `/fs` 15.75
  (15.727 KB, 31 B of it), `/blobs` 7.35 (7.324 KB, 30 B), `/all` 282.8 (282.771 KB, 244 B), `/host` 38.55 (38.511 KB,
  24 B), `/telemetry` 6.85 (6.822 KB, 351 B), `/shared` 10.55 (10.516 KB, 86 B).

- **Every operation over a whole database says what it did.** A copy of a database whose log had lost a segment answered
  `entries: 0` and nothing else. `copyEngine()` says what it copied (`engines.copy`), what its source holds that does not
  read (`engines.copy.unread`, beside the lines an open would write) and what it could not clean up behind itself
  (`engines.copy.cleanup.failed`); `rotateAtRest()` where the database went (`database.moved`); `dropDatabase()` what
  `drop()` said already (`database.drop`). `branch.fork`, `branch.merge` and `branch.drop` say a branch's life, and
  `branch.merge.failed` how far a merge had come; a fork that could not take its files away again, which was silent, is
  `branch.sweep.failed`. `migrate()` is `schema.migrated`, or `schema.migrate.failed` with how many records it had moved.
  ENG-22, BRANCH-5, SCHEMA-7. Budgets raised by measure: `/engines` 20 (19.988 KB, 224 B of it), `/branch` 8.65 (8.619
  KB, 216 B), `/all` 282.55 (282.532 KB, 378 B), `/encryption` 19.75 (19.742 KB, 262 B), `/schema` 9.45 (9.438 KB, 99 B),
  `/dump` 16.75 (16.730 KB, 234 B).

- **A dump says what it did.** An import of thousands of records left no trace in the log, and one that broke halfway did
  not say how much it had written. Each operation is one line now: `dump.export`, `dump.export.blobs` and `dump.import`
  at `info`, `dump.import.failed` at `warn` with how many records had landed. An export left before its last page is
  `whole: false`, and `exportBlobs()` warns of the files this node does not hold (`dump.blobs.missing`), as an import did.
  DUMP-6. Budget raised by measure: `/dump` 16.55 (16.502 KB, 372 B of it).

- **`sync.unrevoke(node, scopes)`** gives back to a node what `sync.revoke()` took from it, every scope for `['*']`: a
  phone that was found, a tablet handed on. The node has again what its user may have, at once where it is connected,
  and fetches the records anew. It resolves to the scopes the node lacks no more, with an `unrevoke` event, a
  `sync.unrevoke` line and the `syncom.unrevoke` counter. Over a shared log a revocation another hub made meanwhile
  stands: the row of a node keeps a mark a scope and a hub (`revoked/<hash>`: `{ v, node, marks }`, no list of scopes),
  and the entry of the topic is `revoked`. SYNC-57.
  Budgets raised by measure: `/all` 278.3 (278.257 KB, 1606 B of it), `/sync` 66.5 (66.497 KB, 1216 B of it),
  `/telemetry` 6.4 (6.371 KB, 48 B of it).

- **A host says what becomes of its sessions.** A user's rights narrowed or ended left no trace at the host: no line, no
  event, no count. The manager's `session` event tells one cut short (`reason`: `'narrowed'`, `'refused'`,
  `'identity'`, `'claimed'`), the log a line with the user's id (`sync.session.cut`), and `syncom.session.changes` counts
  them. `syncom.scopes.duration` times the unit's `scopes`; `syncom.sessions.undecided`, and `undecided` in
  `sync.sessions()`, are the sessions nobody can tell the rights of; `syncom.shared.words` is what a hub could not say
  to the others yet. A function that fails is one line in ten seconds (`failures`), not one a session. The lines of a
  node bound or released name its user. SYNC-55.
  Budgets raised by measure: the main entry 114.65 (114.605 KB, 19 B of it), `/all` 275.9 (275.894 KB, 639 B of it),
  `/sync` 64.75 (64.721 KB, 357 B of it), `/telemetry` 6.35 (6.324 KB, 297 B of it), `/versions` 49 (48.970 KB, 22 B
  of it).

- **`sync.reauthorize(where)`: rights that changed, said at once.** The unit's `scopes` is asked again after
  `revalidate` ms, a minute; an application that takes a role away says so now, and from there on nothing goes to the
  sessions `where({ node, principal })` picks by the answer before: a feed at rest ends, the rooms are left, the node
  forgets what its user may have no more. A hello under way is asked anew. On this hub; for every server and thread of
  an application say it by wrpc's `server.rpc.recheck({ subject })`, which each hub hears. SYNC-45. Budgets raised by
  measure: `/all` 267.9 (267.883 KB, 246 B of it), `/sync` 59.15 (59.120 KB, 257 B).

- **A follower of a database several instances write (code review №12, cluster 12; the owner's decisions 14 and
  17).** `createDatabase({ readOnly: true })` over a database marked several instances' — or beside `writers: 'many'` —
  follows them: no slot and no place in their pool, over any engine they share (SQLite's file too), the catalog's rows
  read (or every record), what each slot lands heard through the engine's change stream and read without its chain
  block, and nothing written — no node, no name, no keys (a pair a plugin needs is made in memory), no chain
  (`validate()` is `ALX_ERR_NO_CHAIN`). It fell as `ALX_ERR_READ_ONLY … kv.put refused` at its open, and `readOnly`
  beside `writers: 'many'` was a `TypeError`. `stats().writers` is `{ mode: 'many', slot: null, origin: null }`; as a
  host it refuses a push (`READ_ONLY`): no instance of several reads the inbox. Every SQLite handle has `changes` (one
  of no slot hears every slot's rows), and the key pairs of a follower of several writers live in the read-only wrapper's memory (a follower of one writer reads the writer's). MANY-28.
  Budgets raised by measure: the main entry 111.1 (111.074 KB, 405 B of it), `/all` 260.7 (260.696 KB, 407 B).
- **A database narrows what a caller may hand the driver syntax.** `/mql` is an API for the application's own
  code: a `$regex` runs as it is given and a stage holds 100 000 rows. An application that lets a request's caller
  build a filter can now say so: `createDatabase({ mql: { regex: false, limits: { stageRows, pattern, batch } } })`.
  `regex: false` refuses a pattern — a `RegExp`, a `$regex` — anywhere in a filter, an update, a projection, a
  pipeline or a bulk's operations, before anything is read or written; `limits` lowers how many rows a stage holds,
  how long a pattern is, and how many documents one `insertMany()` or `bulkWrite()` takes (unbounded by default).
  A setting only narrows — a limit past the bound it lowers is an `ArgumentError` at the open — and a database that
  sets none pays nothing: its methods are not wrapped. MQL-10. Budgets raised by measure: `/mql` 23.3 (23.252 KB, 959
  B of it), `/all` 253.3 (253.300 KB, 904 B).
- **A connector says when its backend last answered.** `replication.stats()` has `lastPull` and `lastPush`: when
  the backend last answered a pull (a page, or a page of its stream) and a push, in ms, `null` before the first.
  They are kept with the checkpoint, so a restart says how long the backend has gone unread before it reads it
  again.
- **The instance that leads the maintenance sweeps the lock names' counts.** The count a named lock leaves in the
  medium was taken out a week on only by an instance that let go of a lock (at its first release and every 256th),
  so a database whose instances no longer used `db.locks` kept every count it ever made. Whoever leads the
  maintenance sweeps them too — one writer at its open, an instance of several once the `@maintenance` lock is its
  own — and a day apart while it leads, in the background, with or without the locks plugin. The maintenance is
  still asked for only from the first live thing on: an instance nothing asked to lead sweeps nothing. Budgets
  raised by measure: the main entry 105.05 (105.043 KB, 177 B of it), `/all` 251.55 (251.535 KB, 179 B).
- **A named lock held is a span, and a span says its slot.** `db.locks.request()` holds its name under a span,
  `syncom.lock`, from the grant to the release — the writes `fn` makes are its children — with the fencing token,
  how it ended (`released` / `lost`) and the lock's name, an identity key now (`syncom.lock.name`: off under
  `includeIdentity: false`, as a record's sid is). With several writers every span carries `syncom.slot`, the slot
  of the instance that made it: on spans and log records alone, never a metric's label. A plugin's `setup(ctx)` is
  handed `slot`. Budgets raised by measure: `/all` 251.4 (251.360 KB, 118 B of it), `/locks` 8.95 (8.928 KB, 108 B),
  `/versions` 46.8 (46.757 KB, 7 B).
- **`stats().uniques`, and the engines count their reservations.** `db.stats().uniques` is `{ storage, catalog,
  duplicates, reservations, countedAt }`: how many unique keys the storage checks and how many the catalog alone,
  the duplicates a backfill found since the open, and how many reservations the storage held at `countedAt`. The
  number is the engine's — a new member of the contract, `uniques.count()`, every reservation of the database: one
  indexed count over SQLite, IndexedDB and MongoDB, one listing of the namespace over the files engine (no file
  read), carried over a port — asked for in the background when `stats()` is asked and the number is a minute old,
  so `stats()` itself still reads memory alone; `null` until the first count is in and where the engine keeps no
  reservations. A count that fails is `uniques.count.failed` (warn). Budgets raised by measure: the main entry 104.9
  (104.866 KB, 253 B of it), `/all` 251.25 (251.245 KB, 270 B), `/idb` 10.6 (10.570 KB, 23 B), `/testing` 11.05
  (11.003 KB, 18 B).
- **A named lock says since when, and `stats()` counts them.** `db.locks.query()` answers `since` and `expiresAt`
  for a lock held — when it was granted, when its lease lapses unless renewed (`null` under Web Locks, where a lock
  is never lost) — and `since` for a request that waits; `db.stats().locks` is `{ held, pending }`, the two counts
  and never a name (`null` without the plugin). Budgets raised by measure: `/all` 251 (250.981 KB, 65 B of it),
  `/locks` 8.85 (8.822 KB, 47 B).
- **What the instances over one medium do is told.** Several writers, their leases and their named locks were
  nearly silent; an operator could not tell a conflict storm from an idle fleet, who held a lock that refused an
  open, or how far behind an instance was. New, all of it off the hot path of one writer:
  - **conflicts** — `stats().conflicts` (`{ retried, exhausted }`), the counter `syncom.write.conflicts` (by
    `syncom.result`, `syncom.path`: `write` / `transact` / `page`, and `syncom.reason` where a write was given up)
    and the histogram `syncom.write.attempts`; a `syncom.commit` span of a transaction made again carries
    `syncom.attempts`, and a transaction's ops are counted once, for the try that landed (two inserts met by two
    conflicts read as six commits). A hook's context says which try it runs in: `ctx.attempt` (1; past it where
    several writers made the write again — `beforeWrite` and the validator run at every try, `afterWrite` once);
  - **locks** — `ALX_ERR_LOCKED` by the lock key names its `holder` (`{ pid, host, since, ttl }`); log events
    `storage.lock.takeover` (whose stale lock an open took over), `storage.lease.fenced` (a holder that could not
    beat in time took its lock again and writes on) and `storage.slot.held` (the slot of an instance of several
    writers, how long it asked, the token — the slot is on every log record of the instance after it, and the wait
    is `syncom.lock.wait`); the histograms `syncom.locks.wait` and `syncom.locks.held` of `db.locks`, by how each
    ended, never by a lock's name;
  - **the maintenance and the others** — the counter `syncom.maintenance.changes` (by `syncom.leader`),
    `stats().follow` for an instance of several writers too, with `waiting` (the records heard and not read again
    yet), and the counter `syncom.follow.records`;
  - **reservations and the open** — `uniques.backfill` and `uniques.duplicate` (never the value; also counted as a
    `unique` conflict: the `conflict` event of a backfill at an open has no listener yet), `open.duplicate.closed`,
    `name.unreadable`, and a marker of the reserved keys that does not read is `ALX_ERR_CORRUPT` naming it (it was
    a bare `SyntaxError`).

  The writer contract gains `recordWriteConflict`, `recordLock`, `recordMaintenance` and `recordFollow`, each
  optional. `syncom.db` is an identity key now: off every span and every metric under `includeIdentity: false`
  (a hub that opens a database a tenant minted a series a tenant). Budgets raised by measure: the main entry 104.35
  (104.313 KB, 905 B of it), `/all` 250.55 (250.550 KB, 1492 B), `/locks` 8.8 (8.776 KB, 553 B), `/telemetry` 5.95
  (5.908 KB, 389 B), `/versions` 46.75 (46.750 KB, 274 B), `/encryption` 17.6 (17.598 KB, 141 B), `/dump` 14.5 (14.468
  KB, 123 B), `/engines` 17.3 (17.282 KB, 122 B), `/attachments` 12.25 (12.224 KB, 39 B), `/sync` 51.7 (51.650 KB, 36 B).

- **The catalog's rows ride with the records over MongoDB and IndexedDB too.** `capabilities.catalogRows` is
  true wherever an engine is `concurrent`: MongoDB under `transactions` with change streams — the rows a set carries
  are a bulk write of `catalog` in its transaction, made once the records' answered the `_id`s; a row laid at a rev
  is left out where the transaction reads another — and IndexedDB with a channel: a tenth object store, `catalog`
  (`[p, sid]`, made at version 1 with the others: a development database is deleted, not upgraded), put in the
  set's readwrite transaction, a row laid at a rev only where the set's one round of reads found its record at it.
  One writer's catalog over IndexedDB stays the one value of `meta`; a whole save of it clears the rows. An instance
  of several writers opens from the rows on every medium that carries them. Budgets raised by measure: `/idb` 10.25
  (10.239 KB, 328 B of it).
- **Several writers open from the catalog's rows, which ride with the records (SQLite).** An instance of
  `writers: 'many'` built its catalog from the records at every open — every record read and its row derived. Where
  the engine says `capabilities.catalogRows` (SQLite here; MongoDB and IndexedDB in the entry above), every
  write set that writes, seals or removes a record carries its catalog row (`catalog: { put: [[sid, row, rev?]],
  remove: [sid] }`, landed in the set's transaction — a row of a record the set makes takes the `_id` the engine
  gives it), so the rows in the engine are in step with the records, and an instance opens from them:
  `catalog.rows()`, then the records' sids LISTED — a record whose row is of another build (a row is stamped with
  the definitions and the schema version it was derived under) or that has none (what one writer wrote) is read,
  and its row laid at the rev read, never over one another instance wrote since. One more instance over 50 000
  records opens in 68 ms where it took 224 (one writer reopens in 64); over 10 000, 13 ms where it took 41. One
  writer that opens after several rebuilds its catalog (the head several write, `'~rows'`, is no index key).
  Budgets raised by measure: the main entry 101.7 (101.672 KB, 885 B of it), `/all` 246.8 (246.798 KB, 917 B),
  `/query` 19.1 (19.063 KB, 281 B), `/engines` 16.2 (16.159 KB, 144 B), `/local` 3.35 (3.304 KB, 9 B), `/dump` 13.65
  (13.602 KB, 8 B).
- **How a write is made again after a conflict is the application's to say (several writers).** With
  `writers: 'many'` a write another instance moved first was made again 8 times at most (`writers.retries`), after a
  pause fixed in the code, and a transaction's `fn` always ran again. Four levers now, the defaults as they were:
  `writers.backoff: { step, max }` — the pause before a try, a random wait of up to `step` ms doubled at every try,
  `max` at most (4 and 250; `{ step: 0, max: 0 }` none); `writers.retryFor` — a time in ms no try starts past
  (`Infinity`), whichever of it and `retries` comes first giving the write up; `writers.onConflict(info)` — the
  application's word before each new try of a local write or transaction (`{ kind, sid, sids, uniques, attempt,
  elapsed }`), `false` giving it up there, run as a hook (a throw is the write's `ALX_ERR_HOOK_FAILED`, a write from
  it `ALX_ERR_IN_HOOK`); and `retries` / `retryFor` on ONE call, over the database's — in the options of every write
  method (`set`, `insert`, `update`, `swap`, `modify`, `unset`, `inc`, `add`, `remove`, `delete`, `purge`, the list,
  text and tree methods, `applyDelta`, `applyPatches`, `restore`, `compact`, a Document's `save`, a collection's
  writes, bulks and `remove()`, a cursor's `update`/`modify`/`delete`, the driver syntax's writers) and of
  `transact()` for its `fn`: `{ retries: 1 }` runs it once and rejects at a conflict. A write given up says why:
  `ALX_ERR_WRITE_CONFLICT` carries `reason` (`'retries'`, `'time'`, `'refused'`) and `elapsed` beside `attempts`, and
  `sid` is `null` for a transaction whose conflict names no record (it was the text `'(a transaction)'`). A peer's page
  is landed again by `retries`, `backoff` and `retryFor` alone. `{ mode: 'one' }` refuses the new options as it does
  the others; `collection.remove()` takes `retries` and `retryFor` beside `purge` and `actor`. Types: `WritersOptions`,
  `RetryOptions` (what `WriteOptions`, `StorageDataOptions` and so `TransactOptions`, `UpdateOptions`, `DeleteOptions`
  extend), `WriteConflictInfo`, and `retries`/`retryFor` in `MqlWriteOptions`. Budgets raised by measure: the main
  entry 100.15 (100.135 KB, 828 B of it), `/all` 245 (244.990 KB, 960 B), `/versions` 46.35 (46.318 KB, 329 B),
  `/undo` 9.35 (9.329 KB, 35 B).
- **Named locks.** `@alexify/syncom/locks`, in `/all`: `db.locks.request(name, [options], fn)` holds a name for one
  instance at a time among every instance over the database's medium while `fn` runs, and resolves to what `fn` answers
  — Web Locks' shape, with `ifAvailable` (`fn(null)` where the name is held), `timeout` (60 s, then `ALX_ERR_LOCKED`,
  which now names the `lock`; `0` tries once) and `signal`; `query()` says what this instance holds, in the order
  granted, and waits for, in the order asked. The requests of a name queue in one instance, and one from inside its own
  `fn` is an `ArgumentError`. Every grant hands `fn` a fencing token (`lock.token`), above every one granted for the
  name before, for what the lock guards to refuse a stale holder by. The medium is Web Locks in a browser, the engine's
  own where it has one (`EngineDb.mutex`: MongoDB's `mutexes` collection, unique `{ p, name }`, the database lease's
  code over another key, its `gen` the token; carried over a port, the caller's side waiting, and through `atRest()` and
  `blobsEngine()`), else the `locks` kv namespace, held as the database's lock key is (src/lock.js `acquireKey`, the
  lease over any key, `acquireLock` its root keys as before) and counted in `<name>~gen`. A lock lost while `fn` runs
  aborts `lock.signal`, and `request()` rejects with the new `ALX_ERR_LOCK_LOST` (`path`, `lock`, `reason: 'taken' |
  'late'`, `cause`) whatever `fn` answered; `close()` refuses what waits and lets go of what is held, `ALX_ERR_CLOSED`.
  A follower takes named locks (the read-only and the leased views let the `locks` namespace and `mutex` through),
  `copyEngine()` never copies them, and `openShared()`'s `shared.locks` holds one over a handle of the engine of its
  own, through a promotion or a demotion. A lock that could not be let go of is the `locks.release.failed` warning. A
  named lock is shared by the instances over one medium, never by nodes that replicate. The Named locks guide, and a
  section of Leader election on several servers: the leader across machines is whoever holds the database's lock or the
  engine's lease, its address the application's to keep, and `channel({ path, generation })` dials it anew. A wait for a
  lock — the database's, an engine's lease, a named one — never sleeps past its deadline (it overshot by up to a poll).
  Budgets raised by measure: the main entry 90 (89.957 KB, 341 B of it), `/all` 219.95 (2765 B), `/engines` 15.4 (676
  B), `/encryption` 16.35 (319 B), `/dump` 13.35 (300 B), `/shared` 9.8 (245 B), `/sync` 51.2 (54 B), `/testing` 10.55
  (52 B); `/locks` 6.5 (6.453 KB), new.
- **Unique keys the storage keeps.** `createDatabase({ unique: 'storage' })`, or a key's own `{ fields, check: 'storage'
  }` in an entity's `unique` (`'catalog'`, the default, the catalog's map alone): the engine keeps a reservation per
  value a live record holds — the value and the smallest sid among its holders — written by the landing in the same
  write set as the records (atomic where the engine has transactions), the values a deferred row moved before it landed
  included. Two records of one value (peers that wrote apart) leave it to the smaller sid, the next one by sid once it
  lets go. A key that comes to be checked by the storage is backfilled from the catalog at the open or at
  `addCollections()` (every other holder told as `conflict`, `op: null`), one that no longer is has its reservations
  dropped, against the marker `uniques/keys.json`. The engine contract: `capabilities.uniques`, the write set's
  `uniques` (`drop`, `remove`, `put`), the store `db.uniques` (`get`, `list`) — memory, files (the `uniques` namespace),
  SQLite, IndexedDB and MongoDB (a `uniques` collection, fenced) keep them, an engine across a port carries them,
  `atRest()` keeps none (a value would be in the clear: a key checked by the storage is an `ArgumentError` over it),
  `copyEngine()` leaves them for the target to make. With one writer a local write is refused by the catalog as before;
  the reservations are what holds the constraint among several writers. Budgets raised by measure: the main entry 92.25
  (92.210 KB, 2307 B of it), `/all` 222.85 (2945 B), `/engines` 15.8 (387 B), `/testing` 10.9 (380 B), `/memory` 6.75
  (374 B), `/idb` 8.5 (268 B), `/schema` 9.2 (208 B), `/encryption` 16.45 (101 B), `/query` 18.7 (82 B), `/blobs` 7.05
  (50 B), `/dump` 13.4 (45 B), `/signing` 7.4 (38 B), `/chain` 4.3 and `/pipeline` 4.05 (36 B each).
- **Several writers over one MongoDB.** `createDatabase({ writers: 'many' })` (or `{ mode: 'many', instance, slots,
  retries }`): every instance writes, each through a SLOT of its own — `instance`'s, else the first free of `slots`
  (64), held by the named lock `@slot.<name>` — and a slot is a node: its identity and origin, its op log (the engine
  opens the log per slot, `open(path, { slot })`), its keys and its chain's index, under `~<slot>` namespaces of the kv
  (src/slot.js), over the records, reservations, blocks and attachments every instance shares. A local write lands with
  its log group in ONE transaction (src/log.js `land`: the group carries the records its ops made), each record at the
  `rev` it was read at; where another instance moved one first nothing lands (`ALX_ERR_WRITE_CONFLICT`), the records are
  read again and the write is made again from its prepare — `expect`, `swap`, an insert's absence, the validator and a
  unique value (claimed in the same transaction) decided again over the storage — with a growing pause, `retries` (8)
  times, then the conflict with `sid` and `attempts`; a transaction's `fn` runs again. A peer's page lands after its log
  as before, its records applied again over what another instance moved. The others' writes are heard through the change
  stream. Needs `capabilities.concurrent` (MongoDB with `transactions` and `changes`): `defer: 0`, `unique: 'storage'`,
  a catalog built at every open; `tag()`, a database with tags and `drop()` are `ALX_ERR_MANY_WRITERS`, a follower a
  `TypeError`. MongoDB: log documents keyed `{ p, s, seq }`, a record's `rev` counted up at every write, a write set's
  row based on a `rev`, `uniques.claim`, `log.append(…, { with })` landing a set with its group, `revs` in the answer;
  served over a port and under `atRest()` an engine says `concurrent: false`. `stats().writers`. Budgets raised by
  measure: the main entry 95.65 (95.604 KB, 3476 B of it — the named lock a slot is held by joins the core), `/all`
  225.35 (2579 B), `/versions` 45.95 (513 B), `/engines` 15.85 (85 B), `/encryption` 16.5 (58 B), `/testing` 11 (57 B),
  `/idb` 8.55 (53 B), `/memory` 6.8 (52 B), `/dump` 13.45 (47 B).
- **Several writers host, and keep their maintenance on one instance.** With `sync.sharedLog` (`mongoSharedLog()`) every
  instance of `writers: 'many'` hosts: it relays what it accepts to the topic, serves every feed from it, and shadows
  the others' entries (they are in the records already) — its hello answers its relayed vector joined with the shadow,
  no inbox is read — so a client resumes on any instance. `db.maintenance` (`{ db, isLeader(), live(make) }`, a shared
  leader's shape) says where what writes for the whole database runs: the writer with one, the holder of the named lock
  `@maintenance` with several (src/maintenance.js); `cleanup()` and `createPipeline()` take it as their `leader` and are
  a `TypeError` without one under several writers, `replicate()` is `ALX_ERR_MANY_WRITERS`.
  tests/many-writers.mongodb.test.js: three processes over one replica set. Budgets raised by measure: the main entry
  96.15 (96.104 KB, 511 B of it), `/all` 225.95 (608 B), `/connector` 11.35 (88 B), `/sync` 51.3 (75 B), `/pipeline` 4.1
  (65 B).
- **Several writers over one SQLite file.** `sqliteEngine()` is `capabilities.concurrent`: the handles of the engine and
  of every other connection to the file — another engine of the process, another process on the host (WAL) — and for
  `:memory:` the engine's handles alone. A slot's log rows keyed `(p, s, seq)`, its index and segments
  `index:<slot>`/`segments:<slot>`; a record's `rev` (1 at its INSERT, one up at every UPDATE, both RETURNING it: `revs`
  for every record a set wrote); a set's revs and claims checked as the first statements of its `BEGIN IMMEDIATE`,
  refused whole (`ALX_ERR_WRITE_CONFLICT { sids, uniques }`); `log.append(…, { with })`. A slot's handle notes every set
  that writes or removes a record in a `changes` table (its token, the sids, `n` one up from the path's last), and its
  `db.changes` reads the rows past its cursor every `poll` ms (`sqliteEngine({ poll })`, 50) where `PRAGMA data_version`
  moved, or at once after a set of the engine's own — one `{ p, records }` a poll, never its own; a row trimmed past a
  reader (a minute is kept, the path's last always) is `ALX_ERR_FOLLOW_LOST` `reason: 'trimmed'`. Engines of one process
  over one file share the file's lane; `busy_timeout` is set before `journal_mode`. A handle without a slot notes
  nothing. A record's text no longer carries a stored object's own `_id`/`rev`, and a record a set made and removed is
  not in its `assigned`. tests/many-writers.sqlite.test.js: the suite over a file and `:memory:`, two engines over a
  file, three processes over one file.
- **Several writers over IndexedDB.** `idbEngine()` is `concurrent` where there is a channel (`channel: null` refuses
  `writers: 'many'`: the others would never be heard); a slot's log keyed `[p, s, seq]` with its index and segments
  under `index:<slot>`/`segments:<slot>` (the log store's key changed at version 1: delete a development database); a
  record's `rev`, counted at every write of a slot's handle from the row its set reads in its own transaction (a handle
  without a slot reads what it read before, so a rewrite by `_id` reads back as rev 1); a set based on revs or claims
  read and checked in its readwrite transaction before any write, refused whole (`ALX_ERR_WRITE_CONFLICT { sids, uniques
  }`); `uniques.claim`; `log.append(…, { with })` in one transaction; `revs` beside `assigned`, a removed sid in
  neither; a token per handle, so two instances over one engine in one tab hear each other. Slots and the maintenance
  lock are Web Locks in a browser. The IndexedDB guide's "Write from several tabs".
- **syncom's own locks are named apart.** The slots and the maintenance of several writers are the named locks
  `@slot.<name>` and `@maintenance`, and `db.locks.request()` refuses a name that starts with `@` (`ArgumentError`): a
  lock of the application's could have been a slot. A group that met another writer's write is `log.append.conflict` at
  debug — the write is made again — never `log.append.failed` nor counted among the failures. Budgets raised by measure:
  `/idb` 9.4 (9.387 KB, 881 B of it, its several writers), the main entry 96.2 (96.164 KB, 62 B), `/all` 226.05 (83 B),
  `/versions` 46 (33 B), `/locks` 6.55 (17 B).
- **MongoDB driver syntax over the collections (`@alexify/syncom/mql`).** `createDatabase({ plugins: [query, mql] })`
  (in `/all`) puts the driver's methods on every collection: `find()` (a `FindCursor`: `sort`, `skip`, `limit`,
  `project`, `toArray`, `next`, `hasNext`, `tryNext`, `forEach`, `map`, `rewind`, `close`, `clone`, `for await`, read a
  page at a time), `findOne()`, `countDocuments()`, `estimatedDocumentCount()`, `aggregate()` (an `AggregationCursor`),
  `insertOne()`, `insertMany()`, `updateOne()`, `updateMany()`, `replaceOne()`, `deleteOne()`, `deleteMany()`,
  `findOneAndUpdate()`, `findOneAndReplace()`, `findOneAndDelete()`, `bulkWrite()`. A document is `{ _id, sid, ...data
  }` — `_id` the storage's own id (an answer waits for the landing that names it: `insertedId`, `upsertedId`, beside
  `insertedSid`/`upsertedSid`), `sid` the record's; both work in a filter, a sort and a projection, and `_id` given to
  an insert is an `ArgumentError`. A filter is translated into syncom's query (null as a field not there, BSON `$type`
  aliases over an array's elements, a field-level `$not`, a RegExp as a value or in `$in`, a Date its ISO text,
  `$comment` dropped, `$text: { $search }`); `$where`, `$expr`, `$jsonSchema`, the geospatial and bitwise operators are
  refused by name. An update over a field is syncom's operators by the field's kind; over a path into one (`a.b`,
  `items.0`) it runs in memory as MongoDB's and sets the field whole; `$setOnInsert`, `$pullAll`, `$currentDate` and a
  `$pull` by a condition are translated; positional updates refused. Every write is a transaction, the matches read
  again inside it; an upsert inserts the filter's equalities with the update laid. A bulk that a write of it was
  refused rejects with the new `ALX_ERR_BULK_WRITE` (`writeErrors`, `result`, JSON). A pipeline's leading `$match`,
  `$sort`, `$skip`, `$limit` go to the cursor; `$match`, `$project`, `$addFields`/`$set`, `$unset`, `$group` (`$sum`,
  `$avg`, `$min`, `$max`, `$first`, `$last`, `$push`, `$addToSet`, `$count`), `$sort`, `$skip`, `$limit`, `$count` and
  `$unwind` run in memory over the stream, a stage holding 100 000 rows at most (the new `ALX_ERR_STAGE_LIMIT`), with
  the field paths, `$literal`, arithmetic, comparison, boolean, `$cond`, `$ifNull`, `$concat`, `$toLower`, `$toUpper`,
  `$size`, `$arrayElemAt` and `$in` expressions. `distinct()` stays the collection's own. The core's seam: a plugin's
  `collection: { methods, writers }` hook (src/writes.js `withCollectionMethods`), bound on every Collection and laid on
  `/shared`'s SharedCollection through `Symbol.for('syncom.collectionMethods')` — a follower runs the readers over its own
  instance and forwards the writers to the leader (a RegExp as `{ $regex, $options }`); a name a Collection answers to,
  or an entity's `statics` named like one, is refused. syncom's own operators take `$mul` and `$push`'s `$position`,
  `$slice` and `$sort` (a register's array; a list the first two). The catalog answers `{ sid }`/`{ sid: { $in } }` from
  its rows, and `{ _id }` keeps to the collection asked (a record of another collection came back). An `$elemMatch` of
  `$and`/`$or`/`$nor`/`$not` is a filter of the element. The MongoDB syntax guide and reference, MQL-1..8,
  tests/mql.test.js and its lean twin, and tests/mql.mongodb.test.js — the same calls against a real MongoDB under
  `MONGODB_URL`, the answers compared. Budgets raised by measure: the main entry 97.4 (97.393 KB, 1258 B of it), `/all`
  242 (16354 B), `/shared` 10.05 (253 B), `/query` 18.8 (84 B), `/presence` 4.9 (35 B), `/local` 3.3 (34 B),
  `/connector` 11.4 (30 B), `/mcp` 3.15 (32 B), `/attachments` 12.2 (24 B), `/pipeline` 4.15 (31 B); `/mql` 18.35
  (18.332 KB), new.

- **A second writer of one database in a process is met before its engine opens.** The writers of a process are held
  by their engine (or the files engine's backend) and path (src/registry.js): a second one is `ALX_ERR_LOCKED` at once
  under `lock: 'fail'` (`is open in this process already`), waits for the first under `'wait'`, and
  `closeDuplicates: true` closes the instance before it first — a module a dev server reloads. A follower and
  `lock: false` are never counted.

- **Quill.** `@alexify/syncom/quill`: `createQuill(storage, id, path, { Quill }, options)` — Quill 2's own class,
  injected — and `attach(quill)`. The document is held as the ProseMirror adapter holds one: a marker per block-level
  node, a line a textblock (`header` a heading, a run of code lines one code block), the quote or the list it stands
  in containers, an item a line's own, its other formats the textblock's attrs; `bold` is `strong` and `italic` `em`,
  an image a slot of ProseMirror's image, a video a leaf. So a field reads the same in Quill, in ProseMirror and in
  `blocks()`, and a heading or a list on the last line, which the binding over Quill's own deltas refused, is held. An
  edit inside lines leaves op by op through a layout of the lines, any other as the difference of two readings; a
  peer's change lands the same two ways, silently, with the selection carried; what Quill shows otherwise goes with
  the editor's next edit, never as an answer; a marker Quill has no blot for, or an image URL its `sanitize` would
  change, is a placeholder that keeps it. `commands(undoManager)` gives undo and redo and the key bindings for
  Quill's keyboard module, ahead of its history, which is made to record this editor's edits alone — it took a peer's
  text back. `cursors(presence)` drives the editor's quill-cursors module. `formats` maps lines, marks and embeds of
  your own; `quillToSpans`/`spansToQuill` are exported. Quill and quill-cursors are optional peer dependencies;
  the typings describe what the adapter reads of them, as quill 2.0's own do not compile under `nodenext`. Budget:
  `/quill` 14.2 KB (13.8 measured), of it 2.7 for what the review below found.
- **The Quill adapter, reviewed.** Found by probes and by a fuzz whose third node is no Quill and writes what Quill
  never would (`QUILL_FUZZ=<seeds>` runs more of it):
  - An IME: a peer's change that landed while one composed took the composed text with it and went to the field a second
    time. It waits for the composition to end.
  - A peer's marker could stop the binding for every client of the field: a formula where the page has no KaTeX, any
    embed a Quill made with `formats` does not list, a mark named `cursor`, a heading of level 7. The editor's own
    registry is asked for each value first, and what it does not take is a placeholder or is not shown.
  - The first keystroke in Quill took the marks it has no format for off the field, for everyone: a ProseMirror comment,
    a link of another protocol. They stay, and so do a paragraph's `id`, an image's title, where an ordered list starts.
  - What Quill has formats for and the field had not: a video's width and alignment, a table module's cells.
  - Structure Quill cannot hold is told before the next edit sends it, by `onUnfit` or a warn, as ProseMirror's is.
  - `formats: { embeds: { video: null } }` keeps a peer's video out under any key of its marker.
  - A document opens in an empty editor three times as fast (10 000 lines under jsdom: 6.3 s, now 2.0).
- **`followCursors()` and `unfitReporter()` of `/editor`, for an adapter.** The three adapters had a copy each of a
  room's cursors and the selection published, and each copy a gap: every peer's cursor was asked for on its own at
  every keystroke (20 keystrokes in a room of 50 were 1020 lookups, now 2), and CodeMirror's and Quill's dropped the
  selection made while one was being published. An adapter tells a failure of its own through the second argument of its
  `onChange(listener, fail)`, and `onStop` hears that error rather than one made up to be refused. A binding that stops
  on failures with no `onStop` is logged as `editor.stopped`. `onUnfit` tells a loss alone, in ProseMirror too: the
  paragraph an empty document shows is none.
- **`signal` and `onProgress` of `branch()`, `merge()`, `importJSON()` and `migrateStorage({ mode: 'merge' })`.** A
  signal stops the call between two pages or amid a file: a fork leaves nothing, the others go on from there when they
  are called again. `onProgress({ blobs, digest, size })` hears of each file. The files go four at once between stores
  that stream, where each waited for the one before: a fork of 200 files over a store 20 ms away took 9.1 s and takes
  2.5 s. A store that holds a file whole, as the files engine does, is still given one at a time. The first failure
  stops the rest. `syncom.blobs.carry` is the span and `syncom.blobs.carried` the count. Budgets, by measure: `/branch`
  7.05 → 7.7 KB (7.661 measured, 657 B of it), `/dump` 11.2 → 11.85 (11.828, 655 B), `/all` 212.75 → 212.85 (212.816,
  98 B), `/telemetry` 5.3 → 5.4 (5.373, 94 B).
- **`peers()` says which streams have a gap.** `gaps` is `{ pull, push }`, the streams whose ops are not taken since
  earlier ones are missing, with what is `held` and the first seq `offered`, until the stream goes on and through a
  restart too. A node with a gap looked healthy: `awaitInSync()` resolved, nothing was pending, and the error was the
  last one only until the next.
- **`schema.aheadMax`, and what waits is told.** Under `ahead: 'hold'` an op held for a newer version keeps the log, and
  everything after it, until the node runs that version. The version is the writer's word, so one op of a version nobody
  will ever run, from any client that may write, stopped a host's compaction for good: 40 001 entries in place of 262.
  A pushed op, or a `merge` by its record's version, more than `aheadMax` versions ahead (10 by default) is refused:
  its header is logged and relayed, the pusher hears `ALX_ERR_WRITE_REFUSED` with `reason: 'ahead'` and keeps its record.
  What a host this node reads sends is held whatever it says. `schemaInfo.waiting` is `{ ops, records, versions, since }`,
  `syncom.schema.waiting` the gauge, and `log.pinned` (warn) says once that the log is at twice its retention for it.
  Held entries are indexed: a page of a snapshot walked the whole log for them.
- **`unit({ relays })`: whose word a host takes from a push.** A node that reads one host and pushes to another hands
  over the state it joined, and the writes that follow are a gap there, since a pusher's word on what a state covers
  is never taken. A host names its own servers in `relays` (with `prove: true`) and takes theirs.
- **`ALX_ERR_GAP`.** Ops past what their receiver holds of a stream are told as a sync `error`, once a stream and a
  hello: they were a line of the log (`sync.gaps`, `sync.push.gaps`), and on a hub reading its topic nothing at all —
  there it is `ALX_ERR_SHARED_LOG_FAILED` `gap` (`shared.gaps`). Budgets, by measure, of this and the streams of a
  joined state: the core 82.4 → 82.8 KB (82.763 measured, 397 B of it), `/all` 207.5 → 208.75 (208.732, 1 283 B),
  `/sync` 48.85 → 49.8 (49.765, 944 B), `/versions` 43.2 → 43.35 (43.342, 168 B), `/text` 45.1 → 45.2 (45.160, 85 B),
  `/tree` 9.05 → 9.1 (9.069, 76 B), `/cleanup` 3.55 → 3.65 (3.637, 94 B), `/presence` 4.8 → 4.85 (4.812, 19 B),
  `/signing` 7.2 → 7.25 (7.210, 18 B).
- **A dump's attachments have their bytes: `exportBlobs()` and `importJSON({ blobs })`.** A dump holds an attachment's
  entry alone, and a database restored from one listed files it could not read (`ALX_ERR_BLOB_NOT_FOUND`), with no word
  of it. `exportBlobs(db, dump, { skip })` hands out the bytes the dump's live records name, a blob at a time — each
  digest once, no other blob of the store, `chunks: null` for one this node does not hold — and `importJSON(db, dump, {
  blobs })` takes them: a function of a digest, asked only for what the store lacks, or an iterable (`exportBlobs()`'
  own). Each is checked by digest (`ALX_ERR_BLOB_MISMATCH`) and stored ahead of the records, held against a `sweep()`
  until they land; a failure lands no record, and the same import goes on from there. The answer is `{ mode, records,
  blobs, missing }`, and `dump.blobs.missing` (warn) says where bytes are nowhere. Budgets, by measure: `/dump` 10.25 →
  11.1 KB (11.066 measured, 879 B of it), `/attachments` 12 → 12.1 (12.093, 131 B).
- **A transfer of a blob is a span, and is timed (code review №8, O-9, O-11).** `syncom.blob.upload` and
  `syncom.blob.download` — one a transfer this node makes, with `syncom.blob.size` and `syncom.via`, ended with
  `syncom.result` (`ok`, or `failed` with the error); `syncom.blob.duration` (ms, by `syncom.direction`) for every
  blob counted as having crossed a link whole — uploaded, fetched, served, received (`recordBlob`'s fourth
  argument, for a writer of your own); `syncom.blob.sessions`, a gauge of the write sessions held open for a blob
  on its way. Budgets, by measure, with the two fixes of the same task (a blob counted as served when its last
  piece went; a host's failure lines): `/sync` 48.4 → 48.7 KB (48.664 measured, 300 B of it), `/all` 205.95 → 206.4
  (206.393, 473 B), `/telemetry` 5.05 → 5.2 (5.168, 132 B).
- **A unit may bound the transfers of blobs it carries at once: `limits.blobsAtOnce` and `limits.blobsPerPeer`
  (code review №8, SC-1).** A transfer is bytes passing through the host — an upload being kept, a download being
  read out, a report of a direct upload being checked — and each holds a session's buffers or a reading of the
  store: over a bucket `(concurrency + 1) × partSize`, 40 MiB with the defaults, and nothing bounded their number
  (sixteen streams of one peer held 320 MiB at 5 MiB parts, with no call refused). Past either limit a call is 503
  `BUSY`, which is no refusal: a dialer sends the bytes with its next push. A probe, a signed URL and a link take
  no slot. **Neither has a default** — a unit that names none takes as many as its peers start, as before; a host
  open to peers it does not trust sets both (`docs/guide/attachments-s3.md`, "Bound what the server holds at once",
  and SECURITY.md say so). The `syncom.blobs` counter has the result `busy`. Budgets, by measure: `/sync` 44 →
  44.35 KB (44.307 measured, 355 B of it), `/all` 200.85 → 201.2 (201.162, 359 B).
- **A store of their own for the attachments' bytes: `@alexify/syncom/blobs`.** `blobsEngine(engine, store)` wraps
  an engine so that its databases keep their blobs in `store` and every other byte where the engine keeps it — a
  bucket beside MongoDB, another disk beside the files. The wrapper substitutes `db.blobs`, the one member every
  reader of a blob goes through, so the attachments plugin, a sync host's `blob` and `blobPut`, the dialer's
  `fetchBlob`, a follower's handle, the at-rest and read-only wrappers, a served engine and `copyEngine` reach the
  store with no change. A store is a `name`, `open(path)` → the five functions of the blobs contract, and
  `remove(path)`: a keyspace a path. The wrapper is the door (a digest and a `Uint8Array` within the cap, or a
  `TypeError`; the list the digests alone), keeps the engine's name, and removes the store's blobs before the
  engine's database. `memoryBlobs()` is the store in memory; `Blobs`, `BlobStore` and `BlobsEngine` are the types.
  The door of every store moved from `src/blobs.js` to `src/blobs/door.js`.
- **A blobs store may pass a blob on in pieces: the stream members of the contract.** Beside the whole `get` and
  `put`, a keyspace has `maxBytes`, `size(digest)`, `read(digest, { start, end })` → `{ size, chunks }`,
  `write({ digest, length })` → a session (`write(chunk)`, `commit(digest)`, `abort()`) and `collect({ olderThan })`
  — all of them or none (`BlobRange`, `BlobReading`, `BlobSession` in the types). Nothing of a session is seen
  until its commit, an abort leaves no trace, and a store never hashes: whoever writes a stream counts and hashes
  it and commits only what matches. This is the contract alone; the stores and the paths that stream follow it.
  `chunkedBlobs(medium)` (`src/blobs/chunked.js`, internal) is that contract over a medium of heads and parts, for
  the engines' own stores: a session may commit for 12 hours (`ALX_ERR_BLOB_SESSION_EXPIRED` after), and `collect`
  takes parts no head names only once they are older than that.
- **The attachments' bytes in S3: `@alexify/syncom/s3`.** `s3Blobs({ client, sdk, bucket, prefix, input })` is a
  blobs store over a bucket, for `blobsEngine(engine, store)` — MongoDB for the records and S3 for the files is
  `blobsEngine(mongoEngine({ client }), s3Blobs({ … }))`. The service is asked through an AWS SDK v3 client the
  application made and hands in, as the MongoDB engine takes its driver: syncom requires nothing of the SDK, has no
  signer and no HTTP of its own, keeps no credential, and leaves the region, the endpoint (an S3-compatible service
  is one), the retries and the request handler to the client. A database's blobs lie under
  `<prefix>blobs/<path as one segment>/<digest>`, each an `application/octet-stream` of the stored bytes; `input`
  adds fields to a new object (`ServerSideEncryption`, `StorageClass`). A blob that is not there is `null`/`false`;
  whatever else the service refuses is the new `ALX_ERR_BLOB_STORE_FAILED` (`statusCode`, `reason`, `operation`, `key`,
  `retry`, `attempts`, `cause`); a whole read is bounded by the cap of a blob. Under it a blob is still a whole
  `Uint8Array` of 64 MiB at most — what MongoDB's own blobs store already took, in parts: a document's
  16 MiB never bounded an attachment. The package keywords gain `s3` and `aws`; `@aws-sdk/client-s3` is a
  devDependency, for the types and the tests.
- **`atRest(store)` seals a blobs store of its own, and `rotateAtRest` takes `wrap`.** A store given to `atRest`
  comes back with every blob sealed at the place the engine wrapper seals an engine's own, so the two compose either
  way round and open each other's bytes. It is what the files engine beside a store needs: `atRest(fsi)` seals what
  the backend holds, the store is not the backend's, and without `atRest(store)` its blobs would lie in the clear.
  `rotateAtRest(…, { wrap })` lays the caller's wrapper over the sealed source and target before the copy
  (`wrap(engine, side)`, `side` `'from'` or `'to'`), so a store composed outside the sealed engine goes to the new
  path under the new key. The `/encryption` budget is 11.05 KB (it was 10.8; 11.013 KB measured, 219 bytes of it)
  and `/all` 189.9 KB (it was 189.7; 189.897 KB measured): the encryption block is one of `/all`'s.

- **Connectors: `@alexify/syncom/connector`.** `replicate(db, { name, collection, pull, push })` keeps one
  collection in step with a backend of its own through two handlers: `pull(checkpoint, batchSize)` — the
  backend's documents since a position, landed as this node's writes (one transaction a page, a document
  equal to the record making no op, so an echo is nothing), `pull.stream(emit)` for the backend's live
  changes — and `push(rows)` — the collection's records as the turns change them, with what the backend was
  assumed to hold, the rows it refuses answered as conflicts the backend wins unless `resolve` decides. The
  checkpoint `{ pull, pushed }` lives in the `connector` kv namespace; a restart pulls from it and pushes
  what the log holds since it. A handler that fails is `ALX_ERR_REPLICATION_FAILED` (`direction`) on the connector's
  `error` event and tried again after `retryTime`. `awaitInitialReplication()`, `awaitInSync()`, `reSync()`,
  `cancel()`, `stats()`.
- **Connector adapters: `/connector/couchdb`, `/connector/graphql`, `/connector/mongodb`, `/connector/supabase`.**
  Each answers `{ pull, push }` for `replicate()` over an injected client — a `fetch` for CouchDB (`_changes` with the
  documents, a long poll as the stream, `_bulk_docs` with the revisions last seen) and GraphQL (the application's
  queries posted, their answers read by its functions, its subscription the stream), the driver's collection for
  MongoDB (`_rev`, `_deleted`, `_updated` the adapter's fields, a change stream the signal), the vendor's client for
  Supabase (PostgREST with the modified column as the compare-and-set, Realtime the signal). A conflict is answered
  as the backend holds the document; nothing of a backend's SDK ships, each adapter weighs under 2 KB.
- **Connector adapters: `/connector/firestore`, `/connector/appwrite`, `/connector/gdrive`, `/connector/onedrive`.**
  Firestore over the injected modular SDK (the server stamp and a tombstone the adapter's fields, a cursor after
  the checkpoint, one transaction a push, `onSnapshot` the signal); Appwrite over the injected `Databases`, `Query`
  and client (`$updatedAt` the position, a boolean attribute the tombstone, a read then a write the push — Appwrite
  has no compare-and-set, said in the docs — Realtime the signal); Google Drive and OneDrive as one JSON file of
  the collection in the user's drive through an injected `fetch` and token, the file's ETag the compare-and-set
  (a 412 read again and tried once more), a probe of the ETag the stream (`poll`).
- **The wrpc recipes, run.** The protocol over wrpc's Server-Sent Events transport (`ClientSseTransport`: a dialer
  bootstraps from the snapshot page itself, pushes and hears live updates), a thin client over plain HTTP reading
  `syncom/query`/`syncom/count` with its hello carried in the call (`hello: { node, token, scopes }` — taken as a
  hello is and kept nowhere, for a transport where one request is one client), and two hubs over a wrpc
  `MemoryBroker`'s log — each a case of `tests/wrpc.integration.test.js` and a section of the wrpc guide.
- **Several tabs: `@alexify/syncom/shared`.** `openShared({ createDatabase, path, engine, channel, election })`
  runs several instances over one database: one leads (a full database — it writes, dials and hosts), the others
  follow as `readOnly` databases over the same engine, hearing the leader's writes through the engine's change
  stream and writing through the leader over a channel (`createSharedChannel` of the wrpc subpath over a
  SharedWorker's port; `shared.serve()` the leader's procedures). The election is Web Locks, or a heartbeat over a
  `BroadcastChannel`; the leader gone, the next instance opens the database as the leader with the same node id
  and log, every live thing (`live`, `document`) made again, a write in flight tried again (`ALX_ERR_LEADER_LOST` past
  `failover` ms). A follower's `transact` is recorded and carried whole. `ALX_ERR_NOT_LEADER` for what is the leader's
  (`sync`, `serve`). The memory engine announces every write set to the instances listening (`changes`), as the
  IndexedDB engine does.
- **Attachments: `@alexify/syncom/attachments`.** `createDatabase({ plugins: [attachments({ compression })] })` hands
  the core `db.attachments`: `put(id, name, bytes, { type })` keeps the bytes in the engine's new `blobs` store under
  their SHA-256 and names them on the record as the register `_attachments/<name>` (`{ digest, type, length,
  encoding? }`), which replicates like any field; `get` reads them — bytes this node lacks are asked of the peers it
  dials (`syncom/blob`: a stream, or base64 on a text transport), checked against the digest and kept; none has
  them, `ALX_ERR_BLOB_NOT_FOUND` — `has`, `list`, `remove`. Compression through `CompressionStream`. Every engine keeps blobs
  (IndexedDB in a seventh object store; the files engine as base64 under `blobs/`), the at-rest
  wrapper seals them, `copyEngine()` carries them, a read-only database reads them. `unit({ allow: { blob } })`,
  `sync.fetchBlob(digest)`.
- **`@alexify/syncom/testing`.** What a test over syncom stands on — the memory engine, `MemoryLink` (an in-process
  `SyncLink` with a transport's hazards: latency, a page dropped or doubled, a disconnect and wrpc's reconnect),
  `createMesh(names, edges, { createStorage })` from an adjacency list, `settle()`, `waitUntil()`, `withDatabase()` —
  the one copy this repository's suite runs on. A smoke of the package runs under Deno and Bun in CI
  (`tests/smoke/smoke.js`: a database in memory, two nodes over the link); `package.json` declares
  `"type": "commonjs"`, which is what Deno reads a checkout's `.js` files by.
- **`@alexify/syncom/mcp`.** `createTools(db, { collections, readOnly, limit })`: the tools an agent calls over a
  database in the Model Context Protocol's shape — `<Collection>_query`, `_count`, `_get`, `_changes`,
  `_wait_changes`, and `_insert`, `_upsert`, `_delete` unless `readOnly` — as `{ name, description, inputSchema,
  execute }`, every argument checked against the schema before anything runs; registering them with an MCP server
  or WebMCP's `navigator.modelContext` is the caller's.
- **`toObservable(store)`** of `@alexify/syncom/store`: an interop Observable over a store for Angular's `async`
  pipe and `toSignal()`, RxJS's `from()`; Angular and Preact signals recipes in the frameworks guide.
- **Sealed records in queries.** A collection's `encrypted: true` records are read whole at the key holder and
  matched, ordered, windowed and counted like the rest — they join the candidates of every plan over the collection
  (no index knows them: they alone are read, the plain rows answered from the index and the catalog as before; an
  ordered page over an index stays the index's, the sealed records read once and laid where they sort, and
  `explain().sealed` says how many; `$text` leaves them out). The facade's collections read them
  (`select(query, { sealed: false })` leaves them out); a cursor made through the `[CURSOR]` seam leaves them out
  unless asked (`{ sealed: true }`), so a host's `query`/`count`, an agent's tools (`createTools(db, { sealed })`
  opts in) and a connector never hand a sealed record out of the key holder (review №7, E1). The catalog keeps the
  sealed listing per put instead of rebuilding it after every write.
- **Quota.** `db.quota()` (`{ usage, quota }`: the browser's Storage API estimate, a file system's free space) and
  `db.persist()`; a log append refused for want of room is `ALX_ERR_QUOTA` (the platform's error as `cause`) and a record
  file that could not be written for it `ALX_ERR_UNPERSISTED` with `quota: true`.
- **Key rotation at rest: `rotateAtRest(engine, { path, from, to, into })`** of `@alexify/syncom/encryption` — the
  database sealed under one key copied whole into another path or engine sealed under the next, the same node;
  never in place. `copyEngine()` takes `targetPath` and answers `blobs`.
- **The host's rules and the dialer's: `authorizeWrite`, `beforeSend`, `prove`, `revoke`, `query`.**
  `unit({ authorizeWrite })` rules what a peer writes, op by op, with the record as it is and as the op
  would leave it: a refused op is logged as a scrub leaves it (skipped, scrubbed, the twentieth slot of the
  wire says so), relayed as a no-op — no stream has a gap — and the pusher reverts its own op to what the
  host holds (`ALX_ERR_WRITE_REFUSED`), or forgets the record where the host holds nothing. `sync.hooks.beforeSend`
  sends an op the dialer withholds the same way: its header alone. `unit({ prove })` (on under
  `signatures: 'require'`) asks every peer to prove it holds the key that is its id — a `challenge` at
  hello, `syncom/prove` with its signature, 403 `UNPROVEN` until then — and the dialer proves by itself.
  `sync.revoke(node, scopes)` takes scopes back from a peer: its feeds end, `syncom/revoke` reaches it, its
  next hello grants less; the peer narrows its registry entry, reports `ALX_ERR_REVOKED`, runs `sync.hooks.onRevoke`
  or forgets the records of those scopes — `db.forget(id)`: a record gone here with no op, its log entries
  scrubbed and flagged skipped. `unit({ query: true })` serves `query` and `count` to thin clients: a Mango
  query over an entity through the query plugin, the rows in the peer's scopes, capped by
  `limits.rowsPerQuery`.
- **One-way links, a host's `allow`, the idle page and the three awaits, register conflicts told.**
  `addNode({ direction })`: `'pull'` subscribes alone (nothing of this node goes to the peer, `sync()` pushes
  nothing to it, retention does not wait for its acknowledgement), `'push'` pushes alone (no feed, no bootstrap),
  `'both'` as before. `unit({ allow: { push, changes, snapshot } })` serves each procedure or refuses it by code
  (403 `READ_ONLY` for a push, 403 `NOT_SERVED` for a snapshot or a feed). A host's feed sends one empty page
  marked `idle` once it is read to its end — `peers()[i].caughtUp` on the dialer — and `awaitInSync()`,
  `awaitInitialReplication()` and `awaitDocumentPushed(id)` wait on it, on the pushes and on the peers'
  acknowledgements (`{ signal }` cuts a wait short). A peer's register write stamped below the one this node
  holds is a `conflict` of kind `register` — the op, the field, the winner and the loser — beside the `unique`
  kind; `syncom.conflicts` counts both.
- **A log shared by the hubs of a mesh: `createDatabase({ sync: { sharedLog } })`.** A broker's log —
  wrpc's `BrokerLog`: Redis Streams, NATS, Kafka, AMQP, the memory broker — or `mongoSharedLog()` of
  `@alexify/syncom/mongodb` (two collections of a MongoDB database, a topic's entries numbered by its head
  document, a change stream or a poll as the tail). Every op a hub accepts goes to the topic once, a
  batch an entry; every other hub applies it from there; `changes` is served from the topic, so a
  client's cursor is a position in the log — the same on every hub, whose hello answers the log's
  epoch — and a client moved between hubs resumes without a bootstrap; a client with no cursor
  bootstraps from a hub's snapshot, positioned at a marker. A read-only hub — a follower over MongoDB, a
  writer whose lease was lost — hosts over it: its hello answers the vector as the log moved it, its
  feed comes from the log, and a push is forwarded to the inbox (`<topic>.inbox`) for a hub that writes
  to land; `sync.unit()` without a shared log stays `ALX_ERR_READ_ONLY`. `sync.shared()` is the cursors, the
  watermark and the counts. A failure is `ALX_ERR_SHARED_LOG_FAILED` with its `reason` (`append`, `lost`,
  `gone`, `stuck`, `marker`, `stopped`), and recovered from: an append that fails is appended again from
  the log once the broker answers, a trimmed cursor reads from the oldest entry, a stuck entry waits for
  `sync.stop()` and `start()`. The option was reserved and refused before.
- **Collections at run time: `db.collections`, `addCollections()`, `removeCollection()`.** The collections
  by name as one frozen object, and definitions added after the open — each as an entity of
  `createDatabase({ schema })` would be, its validator, indexes, unique keys and search fields in force at
  once over the records of its type the catalog holds (indexed from the records, `Catalog.define`) — or
  forgotten (the records stay). Nothing of it is persisted: the application adds them after every open,
  and the schema's hash in hello does not move; a reopen under fewer definitions rebuilds the catalog.
  The schema plugin's. The catalog's watchers hear what a change was to the collection (`insert`,
  `update`, `remove`) beside whether the row moved.
- **Records named by their data; bulk writes; `upsert()`, `insertIfAbsent()`.** `insert()` (the
  database's, a collection's, `tx.insert()`) writes under the id the data names — an entity's composite
  id (`id: { fields, separator }`, derived from the fields, which stay in the record) or the id field's
  value (which leaves the data) — and mints one only when the data names none; a live record under a
  named id is `ALX_ERR_EXISTS`, decided inside the queue. `collection.upsert(data)` writes the named record whole,
  `insertIfAbsent(data)` only when none is live (the Document either way). `bulkInsert(rows)`,
  `bulkUpsert(rows)`, `bulkRemove(ids)` are ONE transaction with a verdict per row — `{ success, error:
  [{ index, id, data, error }] }`: a row refused on its own account (its validator, a unique key, its
  id, its collection) stays out and the rest land; a batch that cannot reach the disk lands nothing.
- **Update operators and `ifMatch`.** `update(id, delta)` — the database's, a collection's, `tx`'s — takes
  `$set`, `$unset`, `$inc`, `$addToSet`, `$pull`, `$push`, `$pop`, `$min`, `$max` and `$rename` in place of
  fields (every key one of them, or none), each laid onto the write API by the kind of its field
  (`src/operators.js`): `$inc` is `inc()` on a counter and `ALX_ERR_FIELD_KIND` on a register, `$addToSet`/`$pull`
  are `add()`/`remove()` on a set and a last-writer-wins rewrite of an array a register holds,
  `$push`/`$pop` a `push()`/`splice()` on a list and a rewrite of a register's array, `$min`/`$max` a set
  only where the comparison holds, `$rename` an `unset` and a `set` — decided inside the queue over the
  record as it reads, written as one transaction, refused whole where a kind refuses its part.
  `update(id, delta, { ifMatch: query })` writes only where the record matches the Mango query (the
  `query` plugin's), inside the queue, and resolves to whether it did.
- **Tombstone cleanup: `@alexify/syncom/cleanup`.** `cleanup(db, { minimumDeletedTime, runEach, awaitSync })`
  folds an old tombstone whole — its collection, the data the delete carried, its meta — into the `tombstones`
  kv namespace and removes the file and its pieces in ONE write set (`EntryStore.foldMany`); the catalog row
  stays, and a read of the id finds the tombstone in the namespace — a peer's op stamped below it is still
  moot (below an unset or a set removal above the delete too), a revival above it writes a file again and
  takes the kv entry away in the same set, a snapshot still hands the deletion on whole, a rebuild of the
  catalog reads the namespace beside the records. The sweep reads no file: a tombstone's row keeps its
  collection and its `deleted` stamp. With `awaitSync` a tombstone this node made is folded
  only once every enabled registered node acknowledged its delete (one the log no longer retains folds but is
  never dropped); `run({ drop: true })` takes the entry and the row too.
- **Pipelines: `@alexify/syncom/pipeline`.** `createPipeline(db, { name, source, handler })` runs a handler
  over every change of a collection, in order, inside one transaction per turn — at least once: a handler
  that throws stops the pipeline before the turn (`ALX_ERR_PIPELINE_FAILED`), and `start()` hands it over again — and keeps the turn's
  log position as its checkpoint after the transaction landed — a reopen resumes from it (the turns since
  replayed from the log), or hands every record of the source over once where the log cannot resume. The
  `transaction` event carries `eventId`, the log position of the turn's last op.
- **Dumps: `@alexify/syncom/dump`.** `exportJSON(db)` is every record a snapshot would hand a peer — live
  ones and tombstones, each with its meta, under the node, the schema's version and hash, the kinds and
  the log position (`meta: false`: the live data alone); `exportPages` the same a page at a time.
  `importJSON(db, dump, { mode })` joins it back as a `merge` (a bootstrap: one op per record, exact to
  the source) or as an `insert` (plain writes under the same ids, new ops — a foreign `{ records: [{ id,
  data }] }` too); a dump made under another schema hash is `ALX_ERR_SCHEMA_MISMATCH` unless forced.
  `migrateStorage({ from, to, path })` moves a database between engines as the same node (`copyEngine`),
  or by `merge` into a new one.
- **Local documents: `@alexify/syncom/local`.** `createDatabase({ plugins: [local] })` hands the core
  `db.local` — `get`, `set`, `delete`, `list`, `observe`, `scoped` — JSON values kept in the `local` kv
  namespace beside the records that never become an op: not logged, not in the catalog or a snapshot,
  never at a peer; `collection.local` prefixes the collection's name, the database emits `local`, and
  `toStore(db.local, key)` follows one. Registered by `/all`.
- **App state: `@alexify/syncom/state`.** `createState(db, name)` — one object kept by name, read and
  written by path (`get('theme')`, `set('panel/width', 320)`, `set('count', (n) => n + 1)`), over the
  record `state.<name>`, every path a register of its own (two nodes writing different paths both keep
  theirs), or over a local document with `{ local: true }`; `observe(path, listener)`, `toStore(state, path)`.
- **`findByIds()`, `indexAdvisor()`.** `collection.findByIds(ids)` reads many records in one call of the
  engine — a `Map` of the live ones of the collection. `indexAdvisor(db)` (`@alexify/syncom/inspect`)
  watches every plan the cursors make and suggests the keys — the equalities, a range field, the sort —
  that would serve the queries no index served or sorted (`suggest()` → `[{ entity, index, queries }]`);
  `explain()` carries `uses`, what a query asks of its fields.
- **Compound indexes, a planner, `explain()`.** An entity's `index` takes compound keys beside fields —
  `index: ['orgId', ['orgId', 'createdAt']]`, or a metaschema `indexes` entry kept whole — each a sorted
  key the catalog keeps (in memory, rebuilt from the rows at load) beside the equality postings. A cursor
  is planned once over them: the index with the longest prefix of equalities, then one field more for a
  range (`$gt`/`$gte`/`$lt`/`$lte`) or the sort; where the rows come sorted by the index an ordered,
  limited cursor reads `offset + limit` records and no more, a sort it cannot serve is read by the prefix
  and sorted after. `cursor.explain()` shows the plan: the scan (`text`, `index`, `postings`,
  `collection`), the index and how it is entered, `sortedByIndex`, `covered`, `residual`.
- **Keyset paging, `distinct()`/`countBy()`, `nearest()`.** `cursor.page()` hands back `{ rows, next }` and
  `cursor.after(next)` the cursor from after that row — keyset paging in the result's one order (the
  keys, then the id), so a row is never read twice and one that came between the pages is taken where
  it sorts; `cursor.stream({ batch })` — what `for await` is — reads the rows `fetch()` would give a batch
  at a time by keyset, in bounded memory. `distinct(field)` and `countBy(field)` on a
  cursor and a collection group the matches by a field, from the catalog alone where it is indexed.
  `nearest(field, vector, k, { distance })` ranks the matches by a vector field — cosine, euclidean,
  manhattan, dot (`@alexify/syncom/search` exports the four, and `isVector`) or a function — a scan with
  the `k` best kept.
- **Live queries kept, not run again; `watchCount()`; the query cache.** `watch()` keeps its rows as the
  collection changes: the record that changed is read once, matched and placed (in and matching → moved
  to where it sorts; in and not → out; not in and matching → in; a full window that lost a row, or a
  `$text` query, runs the cursor again) and emits only when an id came, went or moved or a row reads
  as another object — never the same rows twice. `watchCount()` keeps the matching ids and moves the
  count by one per change. Every `watch()` of one query shares one run; a `fetch()` of a query the
  catalog has not moved since reads nothing (the run's rows while it runs, the last result after, up to
  a hundred unobserved queries, the least recently used let go of first); a cursor with a `filter(fn)`
  runs every time. A result has one order — the keys, then the id; a `$text` query without keys keeps
  the index's ranking — so an unordered cursor hands its rows out by id.
- **Queries: immutable cursors, `$type`/`$size`/`$mod`/`$all`/`$elemMatch`/`$nor`, `matches()`.** Every
  builder of a cursor — `order`, `desc`, `limit`, `offset`, `filter`, `projection`, `populate` — hands back
  a new cursor and leaves the one it was called on as it was, so two may be built on one. The predicate
  takes `$type` (`null`, `boolean`, `number`, `string`, `array`, `object`), `$size`, `$mod`, `$all`,
  `$elemMatch` (an object element by a query of its fields, a scalar one by the operators) and `$nor`.
  `cursor.matches(doc)` and `matches(query)` from `@alexify/syncom/query` test a document in hand.
- **`collection.remove({ purge })`, `db.drop()`, `dropDatabase(path, { engine, fsi })`.** A collection's
  records deleted as ops that replicate — tombstones, or purges scrubbed from every log — in pages of
  500, each page one transaction; the definition stays (`removeCollection()` forgets it). A database
  dropped: closed, then every store of it removed from the engine (`engine.remove(path)`), so a node
  opened at the path again is a new node; `dropDatabase()` does it for a closed one, held by the lock —
  another instance's open database is `ALX_ERR_LOCKED`, never emptied under it. `src/layout.js` names every
  directory a database keeps under its path, and `tests/package/layout.test.js` holds every module
  that names a kv namespace to it.
- **ORM: `methods` and `statics`.** An entity's `methods` go on every `Document` of the collection, bound
  to it and hidden from enumeration (a field is enumerable, a method is not); its `statics` on the
  collection. A name a Document or a Collection answers to already is a `TypeError` where the
  definition is taken.
- **Collection events.** A collection is an emitter: `change` (`{ id, action }`) and `insert`,
  `update`, `remove` (`{ id }`) — what the catalog decided of a record of its own, once per landing
  (a record joining the collection, written or revived, an `insert`; one leaving it, deleted or
  purged, a `remove`; several ops of one turn one `update`) — with one listener of the catalog per
  collection, taken at the first `on()` and let go of at the last `off()`.
- **Declared references: `refs`, `populate()`.** An entity declares the records its fields name —
  `refs: { author: 'Author', tags: ['Tag'] }`, or read off a metaschema schema's relations (`author:
  'Author'`, `{ type }`, `{ many }` naming an entity of the model) — and a `Document` reads such a field
  as a `Reference` (an array of them for many; `id`, `document()` → the Document or `null` where the
  record is not there, the id as JSON), `document.populate(field)` resolves it, and a cursor's
  `populate(fields)` lays the records (`{ id, …data }`, or `null`) into a page in one read per field.
  Nothing else is a Reference any more: the heuristic that made one of any string equal to a known id
  is gone (a `Document` read strings through `hasRecord()` on every refresh; an unrelated string that
  matched an id became a Reference).
- **Writes by query: a cursor's `update(delta)`, `modify(fn)`, `delete({ data })`.** One transaction over
  the records the cursor matched when it started (its order, offset and limit applied), each written
  inside the queue as the method says; `{ matched, written }` — a record gone meanwhile is skipped. A
  cursor at a tag is read-only.
- **`delete(id, { data })`.** The fields a delete carries lie on the tombstone at its stamp — below
  what keeps a record alive, so the record is as dead as without them and `get()` answers `null` —
  and whoever reads the tombstone reads them: the `delete` change carries `data`, a peer's hook sees
  the op's, a snapshot page the tombstone's, and a revival above the tombstone builds on them. On the
  database, a collection, a `Document`, `tx` and a cursor.
- **`modify(id, fn)`** — on the database, a collection and `tx`: `fn(copy)` runs inside the mutation queue
  over a copy of the record as it reads, and what it leaves (what it returns, or the copy when it returns
  nothing) is written as the ops that take the record there — a field changed a `set`, a field gone an
  `unset`, `null` a delete — as one transaction. Two calls on one record compose, each reading what the
  one before it left: no lost update, no conflict to retry. A field of another kind than a register
  changed by the function is `ALX_ERR_FIELD_KIND`.
- **`ALX_ERR_IN_TRANSACTION`.** A write made through the database from inside `transact()`'s or `modify()`'s
  function — which holds the mutation queue the write would wait for — is refused at once, where it used
  to deadlock (told by the function's async context in Node; the browser half has none and such a write
  still waits there). A write made meanwhile by anyone else queues, as it always did.
- **Storage engines: `createDatabase({ engine })`.** Every byte a database persists goes through
  its engine — a factory of databases, each a set of stores: `kv` by namespace and key (`node.json`,
  `schema.json`, `tags.json`, the keys, the lock, the chain's blocks, the registry, a catalog),
  `records` by id with `raw`, `getMany` and `ids` in id order, `pieces`, a tag's `copies`, `log`
  (the op log's medium) and `write(batch)` — one write set per batch of records, atomic where the
  medium has transactions. `filesEngine(fsi)` (`src/files/`) is the engine every backend becomes,
  today's layout byte for byte; `createDatabase({ fsi })` builds it, so nothing on disk changes.
  `isEngine`, `storage.engine`, `storage.fsi` (`null` under a native engine); `capabilities` say what a
  medium can do; `tests/suites/engine.js` is the contract as a test, run over every backend that
  ships. The log's medium is a store too (`src/files/journal.js`: the journals, segments, `corrupt/`
  and `index.json` behind `load`/`append`/`seal`/`sealed`/`segments`/`drop`/`saveIndex`/`scrub`;
  `new OpLog(path, { store })`), and `loadKeys(ns, { kv })`, `loadSigningKeys(ns, { kv })`,
  `new Blockchain(path, { kv })` take a kv beside an fsi. A plugin's `setup(ctx)` and `open(ctx)`
  carry `db`. See [Engines](https://syncomjs.vercel.app/guide/backends#engines).
- **The engine in memory: `memoryEngine()`** (`@alexify/syncom/memory`, beside `memory()`). A record is
  kept as the object it was handed, the op log as rows, the catalog's rows as they are: nothing is
  stringified or parsed on the way in or out. One engine object serves every database that opens
  through it — a mesh in one process, a path per node — and a path outlives its instance until
  `engine.remove(path)`, so a reopen reads what the last instance wrote. `EntryStore` copies a meta at
  its first block in pieces instead of changing the stored object in place, since a native engine shares it.
- **The engine over IndexedDB: `idbEngine()`** (`@alexify/syncom/idb`, beside `createIdbFsi()`). Six object
  stores keyed by the database's path — `kv`, `records` (the object as handed), `pieces`, `copies`, `log`
  (a row per entry), `meta` (the log's index and segments, the catalog's rows) — a write set in ONE
  readwrite transaction, a log group in one, key ranges for every listing, another tab's writes heard
  through a `BroadcastChannel` (`db.changes`); `engine.close()`, `engine.destroy()`. A database's write costs
  two transactions where the file store spent one per file and rewrote the catalog whole — with the chain
  on too: `Blockchain.block(data)` hands the block and its tail back as the kv puts of the landing's write
  set, `committed(hash)` moves the tail once they are down (`addBlock` writes at once, for a chain of its own).
- **The engine over SQLite: `sqliteEngine()`** (`@alexify/syncom/sqlite`, Node only). Six tables keyed by the
  database's path in one file, `:memory:` by default — `kv`, `records` (the JSON text), `pieces`, `copies`, `log` (a
  row per entry), `meta` — through `node:sqlite`, required inside the factory (experimental in Node: a warning at the
  require, which the engine does not silence), or a driver with `exec` and `prepare` → `{ run, get, all }` whose answers
  may be promises (better-sqlite3, expo-sqlite). A write set is one transaction, a log group one, every statement goes
  through one lane; WAL for a file, `synchronous = FULL` once a database opens `durable`; `engine.close()`,
  `engine.destroy()`.
- **The engine over MongoDB: `mongoEngine()`** (`@alexify/syncom/mongodb`, Node only, the driver's client
  injected — `mongodb` is a devDependency for one test under `MONGODB_URL`, `tests/utils/fake-mongo.js` the
  driver every other test runs over). Six collections keyed by the database's path in one MongoDB database —
  `kv`, `records` (the JSON text), `pieces`, `copies`, `log` (a document per entry), `meta` — a document's `_id`
  its key as JSON, the key's fields flat beside it over an index per collection. A write set is a bulk write per
  collection: one session transaction under `transactions: true` (a replica set; `atomicBatch`), in order
  otherwise, every put an upsert so a set that failed midway is landed again whole by the replay; a log group
  is one bulk write. Another process hears every record and log document through a change stream
  (`db.changes`), this instance's own told apart by the writer's token on each document; `changes: false` on
  a standalone server. `engine.destroy()` drops the database; nothing is connected or closed here. The database
  is held by a lease (`capabilities.lock: 'native'`, `db.lock()`): one document per path on the server's clock
  (`$$NOW`, never the client's), renewed every third of `lock.staleAfter` (30 s by default), a lapsed one taken
  over with its generation `gen` one up. Every document a holder writes carries that generation and every put,
  removal and log group is fenced to its generation or older, so a writer whose lease another instance took
  cannot write over anything the new holder wrote (`ALX_ERR_LEASE_LOST` from the engine; under `transactions: true` the
  lease is checked inside the transaction first): it hears `error` `ALX_ERR_LEASE_LOST` once, is read-only from then on
  (`ALX_ERR_READ_ONLY` on every write) and writes nothing more — not at its close, where what it had logged but not landed
  is held as `ALX_ERR_UNPERSISTED`. A renewal that fails is tried again every `lock.poll` ms while two thirds of
  `staleAfter` are left, then given up; the `lease` event tells of every renewal (`renewed`), the first failure
  of a run (`late`, the log event `storage.lease.late`) and the loss (`lost`), and `stats().lock` is
  `{ kind: 'kv' | 'native', mode, expiresAt, lost }`. A log group whose write failed after it landed (the
  acknowledgement lost) is wiped by the next group and left out by a reopen, never replayed. The driver is 6.0
  or later; `engine.remove(path)` takes the lease document too.
- **An engine over a message port, and a database moved between engines: `@alexify/syncom/engines`.**
  `serveEngine(engine, port)` answers the engine contract over a `MessagePort` (a worker thread, a
  SharedWorker, Electron's main process); `remoteEngine(port, { name, capabilities })` and
  `connectEngine(port)` are the engine on the other side — every call a message, an error back with its
  code, a change stream and a lease's loss pushed, a failed append failing its group here. The database stays
  where it is opened; only its bytes cross. `copyEngine(from, to, { path, batch })` copies a database between
  engines — records with their pieces, a tag's copies, every kv text, the op log with its index — so the node
  opens on the new engine as itself (identity, epoch, vector, heads) and no peer bootstraps; both databases
  closed and held for the copy, the target empty (`ALX_ERR_TARGET_NOT_EMPTY`).
- **An engine encrypted at rest: `atRest(engine, options)`** (`@alexify/syncom/encryption`, beside `atRest(fsi)`).
  The same key over an engine's stores: every record (as one text), piece, copy, kv text, log entry and the
  log's index a ciphertext bound to its place (`data/<id>.json`, `log/<seq>`…), the keys and the index's `floor`
  in the clear; `capabilities.indexes` off. A database over it reads nothing from the plain engine and the plain
  engine nothing of it (`ALX_ERR_DECRYPT_FAILED` either way). The files engine is wrapped at its backend.
- **A follower: `createDatabase({ readOnly: true })`.** Reads what another instance writes through the same
  engine and writes nothing — no lock, no replay of the log's tail, no catalog save, not even the log's index;
  every write, `applyRemote()`, `mergeSnapshot()`, `transact()`, `tag()` and `repair()` reject with `ALX_ERR_READ_ONLY`.
  Only an engine several instances may open at once takes a follower (`capabilities.shared`: memory, IndexedDB,
  MongoDB); the files engine and SQLite refuse one with a `TypeError`. A follower's log and vector are as of its
  open: it reads; it neither dials (`sync.connect` is a `TypeError`) nor hosts (`sync.unit()` is `ALX_ERR_READ_ONLY`,
  `reason: 'hosting'`) until the shared log lands. Over an engine with a change stream (IndexedDB across tabs,
  MongoDB across processes) a record the writer lands is read again, a live `Document` of it refreshed and its
  watchers woken — subscribed before the load, so nothing landed while the follower opens is missed; a stream
  that ends (an error, a close) is `error` `ALX_ERR_FOLLOW_LOST` once, the follower subscribes again and reads every
  record again. The MongoDB stream is matched to the database's path on the server and carries no record text;
  the `log` collection is not watched. `stats().readOnly`, `storage.readOnly`.
- **A synchronous editor's handle on a text: `storage.openText(id, key, { window, actor, source })`**
  (the `text` plugin's). `insert`, `insertEmbed`, `delete`, `format` and `applyDelta` edit at once
  over the handle's reading — the field as announced, its edits on top — and `toString()`,
  `length`, `slice()` and `spans()` read it; `observe()` hears every other writer's change as a
  delta in the handle's indices. The edits are logged a window later (the storage's `defer`) as
  one transaction, keystrokes that continue each other as one op; a flush that cannot be logged
  rejects `flushed` with the new `ALX_ERR_UNLOGGED` and drops what was not logged — its edits, the flushes
  taken behind it and what was typed since — and the storage logs `handle.unlogged`; a step that
  fails after the append (an `afterWrite` hook) leaves the edits logged. The storage's `flush()`,
  `tag()` and `close()` flush every open handle, one that cannot be logged stopping none of the
  others, as do `compact()`, `restore()` and `applyPatches()` of the record. Handles follow the
  storage's turns through one listener (as many handles as the application opens), and a field's
  run reservations go with its last handle. A hook sees a handle's edit resolved (`ctx.resolved`,
  `content`, `current`); `applyDelta` is checked whole before anything is made; keystrokes typed on
  are one change as they are one op; a handle on a deleted record reads empty (an edit writes it
  again, as the storage's would) and one on a purged record refuses an edit as `ALX_ERR_NOT_FOUND`;
  `repair(id)` resets the handles on the record. Several writers of one node over
  one text — handles and the storage — never grow one run from two readings.
- **Keystrokes fold into one op.** Sent without waiting (made at once, outside the queue), typed
  through a transaction or through a handle, keystrokes that continue each other — typed on at
  the end of their run, or a chain of cuts — are logged as one op; a signing node folds those of a
  transaction too. A handle folds a word typed backward as well (each keystroke right before the
  one typed last, 256 characters an op): typing at the start of a text through a handle, 60 000
  keystrokes are 236 ops, not 60 000, and 135 000 keystrokes a second, not 48 000.
- **`bench/compare` measures a text typed through a handle** (`syncom-edit`), and `bench/write.js`
  the layers of one write (`--detail`, `--profile`, another checkout under `SYNCOM_BENCH_ROOT`).

- **A mark op costs its anchors, not a tree.** The index of the marks in force built its segment tree
  (O(m)) at every mark op; it sorts the anchors per op and builds the tree by the first read alone —
  a mark over 20 000 characters under 5 000 marks goes from 4 000 to 7 400 a second, the rest of the
  engine's rows unchanged (A/B against the commit before, two samples each). `join` reads a snapshot's
  block through `normalizeJson` instead of hydrating it into a rope only to serialize it again, and a
  floor that moved and takes nothing gives `prune` a version of its own, never the base written on a
  version another holder reads under its own floor. A splice's markers and an op's own references
  are laid by functions of their modules, not a closure per op.
- **What the write path does is measured.** `stats()` adds `commits: { fast, queued, coalesced }` — the
  local writes made at once, through the queue, and folded into the write before them — and
  `handles: { open, pending, extents }` for the text handles. `syncom.commits` carries
  `syncom.path` (`queue` / `fast`) and the result `coalesced`; `syncom.handle.flushes` counts a
  handle's flushes by result (`ok` / `unlogged` / `error`); the writer contract gains
  `recordHandleFlush`. Telemetry no longer turns the fast path off: a write made at once is
  counted and timed, never spanned. `stats().log.corrupt` counts every log file that did not read
  whole at open, a segment cut short as much as a checksum that did not match, and a journal's
  last line altered is corrupt, not torn.
- **What the log and the deferred window do is measured.** New metrics:
  `syncom.log.group.ops` (ops per group the log wrote),
  `syncom.log.append.failures`, `syncom.defer.flush.duration`, and the gauges
  `syncom.inflight`, `syncom.deferred`, `syncom.held`; a group that cannot
  be written logs `log.append.failed`. `stats()` adds `plugins`, `defer: {
  window, flushCost, positions }`, `observers`, and in `log` the open and
  unapplied groups, the torn lines and lost entries of the open, and the
  failed appends. The writer contract gains `recordAppendFailure` and
  `recordFlush`, and `recordAppend` the group's size.
- **What an editor adapter shares: `createFit`, `undoSteps`,
  `failureReporter`** (`@alexify/syncom/editor`). The fit — what an
  editor's document differs from the field by, held for its next edit, and
  the index maps across it —, the undo commands that wait for the binding's
  edits, and the failure report were written twice, in the ProseMirror and
  the CodeMirror adapter; both use these now, and an adapter of another
  editor can.
- **ProseMirror and CodeMirror: `indexOf(pos)` and `posOf(index)`.** A
  position of the attached editor's document as an index of the field and
  back, through what the field lacks of the document until the editor's
  next edit sends it — for code that speaks to the storage directly.
  ProseMirror's `indexOfPos` and `posOfIndex` stay the document's own.
- **The log appends to a journal.** A backend may offer `append(dir, name,
  content)`; `node:fs` does (through a few descriptors it holds open, the
  least recently used closed first), and so do `memory()`, `layered()`
  over layers that all have it, and `durable` (an append followed by
  `sync`). Over it the log writes each group of ops as one line of a
  journal, `log/open/<seq>-<token>.jsonl`, begun again at every roll and
  removed once the roll has sealed its groups, instead of a file per group
  made and later unlinked. A torn last line is left out at open
  (`log.open.torn`); a line inside that does not read is lost and counted
  like an unreadable segment; the files are read newest first, so a group
  whose append failed after its line landed is shadowed by the group that
  took its seqs. OPFS, IndexedDB and `atRest` (a file is one ciphertext)
  write a file per group as before. With the window fix under Fixed, on
  disk the pure build inserts about 5,500 records a second (from 2,900), updates and increments about 20,000
  (from 3,400), and types 21,000 characters a second at the end of a text
  (from 4,900) and 8,500 to 9,000 elsewhere (from 1,100 to 1,900).
- **Benchmarks by build, and a durable line.** The cross-library comparison
  measures syncom as two builds — the pure CRDT (the core with `text` and
  `sync`, no signatures, no chain, `defer: 16`) and `@alexify/syncom/all`,
  signed and chained — in place of the chain-on and chain-off rows; typing
  into a text now runs on disk too, every keystroke awaited until each
  library reports it stored (y-leveldb, Loro's appended updates,
  automerge-repo's flush, syncom's log append); and the bundle sizes count
  the core, the core with `text`, and `/all`, resolving the subpaths through
  the package's `exports`. The matrices are decided again from this code:
  in the CRDT comparison syncom now has nested fields, children of list
  elements and tree nodes, embeds, blocks, deltas, events by path, editor
  and UI bindings, transactions, origins and messages, presence, scoped
  undo with cursors, version comparison, forks at any version, blame,
  `unset`, surrogate checks, typed records, a wire spec, checksums and
  anonymized dumps.
- **CodeMirror.** `@alexify/syncom/codemirror`: `createCodeMirror(storage,
  id, path, { state, view })` — CodeMirror's own modules, injected — gives
  an extension for the editor's state and `attach(view)`. An edit's
  ChangeSet leaves as a delta of exact splices; a peer's delta lands as a
  ChangeSet, so the selection maps through it; what CodeMirror makes of the
  text otherwise (`\r\n` read as a line break) is held and goes out with the
  editor's next edit, so the field comes to hold what the editor shows and
  opening an editor writes nothing. `cursors(presence)` and
  `commands(manager)` as for ProseMirror; `keys` for `keymap.of()`.
  CodeMirror is an optional peer dependency (types only).
- **ProseMirror.** `@alexify/syncom/prosemirror`: `createProseMirror(storage,
  id, path, { model, state, transform, view })` — ProseMirror's own modules,
  injected — gives a plugin for the editor's state and `attach(view)`. The
  document is one text with a block marker per block-level node in
  document order (a container, a textblock, a leaf; `parents` the
  containers it sits in), so lists, items and quotes round-trip;
  `docToSpans`/`spansToDoc` and `indexOfPos`/`posOfIndex` are exported. An
  edit leaves as the delta between the documents, a peer's lands as one
  replace step with the selection carried by text index; what the schema
  cannot hold is left out and sent as an edit, so the field comes to fit
  the schema. `cursorPlugin(presence)` shows a room's cursors as
  decorations and publishes this editor's selection; `commands(manager)`
  are undo and redo over the storage's undo stack. ProseMirror is an
  optional peer dependency (types only).
- **Framework stores.** `@alexify/syncom/store`: `toStore(source)` makes a
  query cursor (its rows), a live `Document` (its data), a presence (its
  states) or a storage and a record id (the record as `get()` reads it, or
  one field by path) one store object — `subscribe(run)` with Svelte's
  contract, `getSnapshot()` stable for React's `useSyncExternalStore`, the
  source watched from the first subscriber to the last; `fromEvents(emitter,
  events, read)` for anything else. No framework is imported;
  docs/guide/frameworks.md has React, Svelte, Vue and Solid.
- **Editor binding.** `@alexify/syncom/editor`: `createTextBinding(storage,
  id, path, adapter)` keeps an editor's document and a text field the same
  through deltas — the editor's edits reach the field as one transaction
  each, a peer's reach the editor rebased over what it holds beyond the
  field — with a shadow of the field, one delta in flight at a time and
  `applyDelta`'s new `expect`: a delta the field moved under is refused as
  `ALX_ERR_STALE` before any op and sent again rebased. `compose`, `transform`,
  `transformIndex`, `applyToText` over Quill-form deltas; `spansToDelta`,
  `deltaToSpans`, `spansToBlocks`, `blocksToSpans`; `diffSpans`/`diffBlocks`,
  the delta between two readings, markers and marks included;
  `selectionToTokens`/`tokensToSelection`, a selection as cursor tokens;
  `presenceCursors`, a room's cursors resolved to indices. A plugin method
  that transacts, called inside a transaction, now runs within it.
- **A text insert's change carries its marks.** A `splice` change of a text
  now has `marks` — the marks its content reads with, one it landed inside
  or one that grew over it — and `toDelta` puts them on the insert as
  attributes, so a delta composed over the reading before gives the reading
  after, rich, not only the string. `applyDelta` sets an insert's attributes
  exactly: a mark that would have grown over typed text is taken off it.

- **Wire format reference.** `docs/reference/wire.md`: the op and its
  eighteen slots, every type's code and payload, what a signature covers
  (the header array, the salted digest), the log files and their checksums,
  the record file and its `meta`, the chain block, the four procedures with
  their arguments, answers and refusal codes, the presence event, the
  bounds a node holds a peer to, and the compatibility policy — every
  example run against the package.
- **Typed records.** A collection's records are typed by the schema: from the
  entity's Standard Schema (`~standard.types` — zod, valibot, arktype:
  `SchemaOutput<S>` is what a record reads as, `SchemaInput<S>` what a write
  takes) or from a `Schema<{ Post: Post }>` annotation (`Shapes`, a phantom
  the types alone read). `SyncomCollection<R, I>`: `get` is `R | null`,
  `insert`/`set` take `I`, `update` a `Partial<I>` plus any field by path,
  `select`/`count` a `MangoQuery<R>` that names the record's fields, `id` or a
  dotted path, a cursor of `QueryRow<R>`; `SyncomDocument<R>` has a property
  per field, `data()` as `R | null`, `delta()` as `Partial<R>`. The storage's
  own readers take the type — `get<R>`, `record<R>`, `getCachedData<R>`, a
  tag view's `get<R>`/`collection<R>`, a transaction's `get<R>` — or infer it
  from the annotation; `RecordData` (`Record<string, unknown>`) wherever the
  schema says no more. `insert`, `set` and `update` take `object`.
  [TypeScript](https://syncomjs.vercel.app/guide/typescript) is the page.
- **Devtools.** `@alexify/syncom/inspect`: `inspect(storage, id)` lays a
  record out raw — the data in the op model's terms and the composed
  reading, the reset stamps, every field with its kind, whether the reading
  shows it and the kind's counts and stamps, the record's retained log
  entries — and `anonymize(value, { salt, keys })` copies anything JSON
  with every string hashed out, the shape kept, for a bug report.
- **A fork at any version; who wrote what.** `branch(parent, { from: { at } })`
  forks at an event id, a stamp or a vector, through the new
  `storage.atVersion(at)` — every record folded to the version, its vector,
  pages to join; `ALX_ERR_HISTORY_GONE` when the log no longer gives it exactly.
  `lastEditorOf(id, field)` and `editorsOf(id)` read a record's writers from
  its metadata, and the text plugin's `editorOf(id, key, index)` who
  inserted an element — `{ origin, ts }`, a node and a stamp.
- **Log checksums, `retention: 'all'`.** Every log file — a sealed segment,
  an open batch — carries `hash`, the xxHash32 of its entries' JSON
  (`src/hash.js`, pure JS, no dependency on the signing plugin); a file that
  does not match at open is unreadable, as a torn one is: a segment lost
  (`droppedTs` moves) and counted in `stats().log.corrupt`, an open file
  dropped. `sync.retention: 'all'` keeps every segment, so every version
  stays exact.
- **Presence.** `@alexify/syncom/presence`: `createPresence(storage, { scope,
  timeout })` holds this node's ephemeral state and the states it heard of
  — who is here, what they edit, where their cursor is — per node, newest
  by its clock, gone without a renewal, signed with the node's key when the
  signing plugin is registered and verified on arrival (a forged or, under
  `'require'`, an unsigned state is refused), never logged. The sync plugin
  carries it: `storage.sync.presence(instance)` sends updates to every host
  as the `syncom/presence` event; a host's unit checks them (the peer's own
  node, its scopes, a rate), relays them to the scope's room and hands a
  newcomer the room's states at hello. The link contract gains an optional
  `send(event, data)`; the wrpc adapter maps it to `sendEvent` and the
  unit's events.
- **Undo: transactions, groups, step meta, a scoped stack.** A
  transaction's commits are one undo step whatever the interval;
  `group(fn)` (and `groupStart()`/`groupEnd()`) makes one step of everything
  committed meanwhile; every step carries `meta`, the application's object —
  a selection kept as cursor tokens, say, put there on `push` and restored
  on `pop` through `position()` — which travels to its redo step and back;
  `steps` lists them. `createUndo()` takes `trackedSources` (a
  transaction's `source`), `records` (ids or a predicate) and `paths`
  (fields, with what hangs under them; a step's inverse then keeps to
  them), and `onPush`/`onPop`. A write at a prefix of a step's field, or
  under it, counts as a change of the field.
- **Observe, deltas and positions.** `observe(id, path?, listener)` — on a
  `Document` too — hands a listener one record's changes a turn at a time,
  under a path or whole, local and a peer's alike, until the returned
  function is called. The `text` plugin adds `toDelta(changes, field?)`,
  composing a text's changes into one delta in Quill's form (an embed slot as
  `{ insert: { embed: marker } }`, a reset as `null`), `applyDelta(id, key,
  delta)`, making a delta the field's edits as one transaction, and
  `position(id, key, cursor)` / `positions()`, a cursor's index and side.
- **Changes, and the `transaction` event.** Every op announced reports what
  the reading shows of it, in the write API's terms and the reading's
  indices: `applyOp()` returns `changes`, a `change` event carries them as its
  third argument, a `commit` event as `changes` (with `txn`, the first seq
  of the transaction it was made in), and a new `transaction` event hands
  one turn's worth at once — a write, a `transact()`, a peer's page, a joined
  snapshot — tagged by record. A splice's cuts and insert are read from the
  rope in O(log n); a tree move names the node, its parent and the sibling
  before it; a field changed another way is a `reset` with its value.
- **Transactions.** `transact(fn, { actor, source, message })` runs `fn(tx)`
  inside the mutation queue — `tx` the write API less `purge()`, the plugins'
  methods included, plus `get()`/`has()` reading what the transaction wrote —
  and appends the ops as one group once `fn` returns: all durable or none,
  one chain block, each record's file written once, the `commit` events
  after, in order; a throw or a refused write leaves nothing appended.
  `message` (at most 1 024 characters) rides on every op in the signed
  header — the 18th wire slot, `msg` — and `history()` lists it per version.
  `applyPatches()`, `restore()` and `compact()` are transactions now: a hook
  or a validator refusing a later op leaves nothing written (it used to
  leave the earlier ops committed). Yjs's transaction *origin* is syncom's
  `source`: `origin` names the node an op is from.
- **Embeds and blocks in a text.** A document is one text: what is not a
  character — an image, a mention, the start of a paragraph or a heading —
  is an embed slot (U+FFFC) whose value is a marker `{ type, parents, attrs,
  isEmbed }` (Automerge's model). `insertEmbed()` and `splitBlock()` insert
  a slot with its marker (a `splice` carrying `vals`), `updateBlock()` and
  `setAt()` on a text replace it (an `assign`, last writer wins),
  `joinBlock()` cuts a block marker, `block()` and `blocks()` read the
  markers and the document by block, and `spans()` tells them apart: every
  span now carries a `type` — `'text'`, `'embed'` (its marker and marks) or
  `'block'`. `get()` reads a slot as the character; `updateText()`, `splice()`
  and `push()` refuse a text that adds one. A diff hands a splice patch its
  `vals` and a changed marker a `setAt` patch; `restore()`, `compact()` and
  an undo lay the markers again; a `commit` event carries them as `embeds`.
- **Paths: fields with stable segments.** A field name may be a path —
  `update(id, { 'profile/city': 'Kyiv' })`, `inc(id, 'stats/views')` — a
  field of its own under its prefix, merged on its own, so two nodes writing
  different children of one prefix both keep theirs; a read composes the
  paths into nested objects over the register at the prefix. A register
  written at a prefix resets what hangs under it below its stamp (a later
  child survives), an unset of the prefix takes the subtree, a counter, a
  set or a block holds its prefix alone (`ALX_ERR_FIELD_KIND` with `prefix`; from a
  peer, what hung under it goes), and a record holds at most 4 096 fields
  (`ALX_ERR_FIELD_KIND`, `kind: 'bound'`, `detail: 'paths'`). `/` is reserved for
  paths. A hook's `current`, a validator, a query and a `Document` see the
  paths composed; the ops, the log and a snapshot keep them apart.
- **Children of elements and nodes.** A list's element and a tree's node
  carry fields of their own, named through the element's name or the node's
  id — `items/<name>/body`, `outline/<node>/title` — each a field like any
  other, merged on its own, read composed into the element (over its value)
  or as the node's `data`; `elementAt()` and `elements()` name a list's
  elements. A write under an element or a node that is not there is
  `ALX_ERR_NOT_FOUND`; a field under a removed one is unreachable until `compact()`.
- **A surrogate pair is never split.** `splice()`, `mark()`, `unmark()` and
  `cursor()` refuse an index of a text between the two halves of a pair with
  `ALX_ERR_SURROGATE` (`id`, `field`, `index`), `updateText()` diffs by code points
  where a pair is about, and content with a lone half is a `TypeError`.
- **`unset()`, and `compareVectors()`.** `unset(id, fields)` — on the storage,
  a collection and a `Document`, and as the `unset` patch — removes fields of
  any kind: an `unset` op (wire code `u`) moves the fields' own reset
  watermark (`meta.gone`), so what they held below it goes, an older
  concurrent write of them is moot and a newer one makes them again; a
  field the record does not hold is no op. A diff removes a field with it
  instead of a whole-record reset, so an undo of a step that added a field
  is field by field. `compareVectors(a, b)` says how two version vectors
  stand: behind, ahead, equal or concurrent.
- **The write path: group commit, a free queue, `defer: 16`.** The log reserves
  an op's seq the moment it is appended and writes the ops appended while a
  file is in flight as one file after it; the mutation queue moves on to the
  next write at the append, which builds on the entry in flight, while the
  disk, the record file, the `afterWrite` hook and the events follow in log
  order — what the caller awaits (`stats().inflight`). Record files lag the
  log by 16 ms by default (`createDatabase({ defer })`; `0` lands every write at once),
  and `storage.flush()` lands them now. Writes queued behind one another are
  signed on the thread pool. On the memory backend a text takes 44 000
  keystrokes a second pipelined (from 5 000) and 19 000 awaited one by one
  (from 9 000, where the log's roll was quadratic under a window).
- **A rope under every list and text.** A sequence block is a persistent
  B+-tree over its runs' segments (`src/text/btree.js`), its run records in a
  persistent map and a placed run's segments and children in chunked lists:
  an op — a keystroke at the end of a run, an insert anywhere, a cut, a
  peer's run with what hangs under it — lands in O(log n) and leaves a new
  block, the one before reading as it did; a text's reading is cached on the
  rope, so a keystroke costs the path it copied, never the text; a block is
  hydrated from its JSON once, piece by piece, and serialized in walk order
  when read; `placeInsert` reads the rope in O(log n). `bench/sequence.js`:
  527 000 appends a second (from 171 000), 65 000 inserts at random places
  of a 100 KB text of 10 000 runs (from 98), 120 000 prepends to a text of
  10 000 runs (from 98), a 100 KB text hydrated and read 11 500 times a
  second (from 383). A block object carries `k`, `ts`, the maps and `runs`
  alone: `lengthOf(block)` and `totalOf(block)` replace its `length` and
  `total` properties. The `text` entry's budget is 22 KB (21.5 measured), the
  `all` entry's 80 KB.
- **Plugins, and the package in blocks.** The kinds beyond registers, counters
  and sets are plugins registered per storage — `createDatabase({ plugins: [text, tree] })`
  with `text` from `@alexify/syncom/text` (lists and texts) and `tree` from
  `@alexify/syncom/tree` — never process-wide; `@alexify/syncom/all` is the
  core with every shipped plugin registered, the API as it was. The main
  entry is the core alone (54 KB min+gzip, from 66). A method, a patch action
  or a local op of a plugin the storage was not opened with is refused with
  `ALX_ERR_PLUGIN_MISSING` naming the subpath; a peer's op of such a kind is refused as
  `reason: 'kind'`, logged and relayed (a hub without the text plugin carries
  the text between two nodes that have it), a snapshot block of it is left
  out with a `sync.record.kind` warning; `hello` names the kinds both ways and
  a node does not bootstrap from a host that lacks one of its own
  (`ALX_ERR_KINDS_MISMATCH`); `node.json` remembers the kinds a directory ran with and
  a reopen without one is refused. `storage.plugins`, `storage.kinds`,
  `createPlugins()`. Every subpath is a folder under `src/` and the root holds
  four files; `meta.seqs`/`meta.trees` became one `meta.blocks` slot keyed by
  field, each block naming its kind (`k`).
- **Security as blocks.** The identity and the signatures, the chain and the
  sealing of records are plugins too, each what it was as one piece:
  `signing` (`@alexify/syncom/signing`) makes the node id its Ed25519 key,
  signs every own op and verifies a peer's under `sync.signatures`; `chain`
  (`@alexify/syncom/chain`) writes a block per applied batch, checks a cold
  read and gives `validate()` its walk; `encryption`
  (`@alexify/syncom/encryption`) seals `{ encrypted: true }` records for this
  node's RSA pair. The key functions — `calculateHash`, `generateSigningKeys`,
  `loadSigningKeys`, `sign`, `verify`; `generateKeys`, `loadKeys`, `encrypt`,
  `decrypt` — and `Blockchain` moved to those subpaths off the root, each
  with its own browser types where Web Crypto is async. Without `signing` the
  node id is what `getId` mints (a UUID by default; cuid, ulid… through
  `createDatabase({ getId })`), nothing is signed or checked, and a directory keeps the
  key it was given as its id (one born without the plugin is rekeyed once,
  with `identity.rekeyed`, when it arrives); without `chain` no block is
  written and `validate()` is `ALX_ERR_NO_CHAIN` naming the plugin. What the options
  ask for and no plugin provides is `ALX_ERR_PLUGIN_MISSING` at `createDatabase()`:
  `sync.signatures: 'require'` without `signing`, `chain: true` without
  `chain`, `encrypted: true` without `encryption`. The chain and the schema
  hash use SHA-256 through Web Crypto on both platforms (`src/crypto/digest.js`), so
  the core has no crypto half. New: `atRest(fsi, { key | password, salt })`
  — a backend wrapper (every file AES-256-GCM under one key, PBKDF2 from a
  password, `ALX_ERR_DECRYPT_FAILED` with a `reason` for a file that is not the
  key's). The main entry is 51 KB; `/all` registers all five plugins.
- **Backends as blocks.** `memory()` — the backend in memory, what
  `createMemoryFsi()` was — is `@alexify/syncom/memory`, off the root; the
  core keeps the contract (`isFsi`). New: `layered([top, …, bottom], { write,
  fill, queue })` from `@alexify/syncom/layered`, one backend over several —
  a read is the first hit top down, filled upward; a write lands on every
  layer in list order, `'through'` (the default) or `'back'` from a queue the
  top answers ahead of (`flush()`, `close()`, `pending`); `create` is
  exclusive across the layers, so a lock on the disk is a lock whatever the
  memory above it holds, and under `'back'` nothing stale is read from below.
- **Sync as a block.** The sync manager — the dialing side and the hosting
  unit — is the `sync` plugin, `@alexify/syncom/sync` (`SyncManager` and
  `isSyncLink` with it); without it `storage.sync` is `ALX_ERR_PLUGIN_MISSING`, and
  the core still takes a peer's page through `applyRemote()` and selects
  what a peer lacks with `outbound()`, now exported from the root — the
  updates API a transport of the application's own carries. The options,
  the hooks, the link contract and the apply path stay in the core, which
  is 44 KB.
- **Schema as a block.** The entity definitions — the validators adapted,
  the id fields, the indexes, the migrations and the lens — are the `schema`
  plugin, `@alexify/syncom/schema`, read once at `createDatabase()`; the core applies
  them (collections, validation on the write path, the catalog's indexes,
  `schemaInfo`, `migrate()`, `check()`) and keeps `ValidationError`. Without
  the plugin `createDatabase({ schema })` and `createDatabase({ validator })` are
  `ALX_ERR_PLUGIN_MISSING`, as are `migrate()` and `check()`, and records are
  untyped. The core is 42 KB.
- **Telemetry as a block.** The OpenTelemetry adapter — `{ api }` or
  `{ tracer, meter }` into the writer the engine records through — is the
  `telemetry` plugin, `@alexify/syncom/telemetry`, with `createTelemetry()`
  to build a writer by hand; the core keeps the writer contract, the
  disabled writer and `traced`, takes a writer given to `createDatabase({ telemetry })`
  as it is, and refuses an api or a tracer without the plugin
  (`ALX_ERR_PLUGIN_MISSING`). An `OpLog` opened on its own takes a writer. The core
  is 40 KB.
- **Queries as a block.** The cursor — the Mango predicate, the planner,
  `fetch()`/`count()`/`one()`/`watch()` — is the `query` plugin,
  `@alexify/syncom/query`: `select()` and `count()` on a collection, and on
  a view at a tag, are its; without it they throw `ALX_ERR_PLUGIN_MISSING`. The
  catalog, its indexes and the text index behind `$text` (`createDatabase({ search })`)
  stay in the core, kept whether or not anything queries them. The core is
  39 KB.
- **Versions as a block.** The past — `get(id, { at })` and `history()`
  folded from the log, `diff()` between versions, `restore()`, and the tags
  (`tag`, `untag`, `tags`, `at`, copy-on-write at the record-file seam) — is
  the `versions` plugin, `@alexify/syncom/versions`; `applyPatches()` and
  `compact()`, the present and its patches, stay in the core (the undo
  subpath stands on them). Without the plugin those methods throw
  `ALX_ERR_PLUGIN_MISSING`, `stats().tags` is `null`, and a directory that holds tags
  is refused at `createDatabase()`, since its copies would not be kept. The core is
  35 KB — from 66 before the blocks; `pnpm size` checks that the core and
  every block bundled together weigh what `/all` weighs, so nothing is
  bundled twice, and every block's suite runs over the lean core with the
  plugins given by hand as well as over `/all`.
- **Lists and text.** A field can be a list — an array edited by position —
  or a text — a string typed into: `splice(id, key, index, count, content)`
  and `push(id, key, content)`, on the storage and on a live Record. Two
  nodes inserting at one spot both keep theirs, each writer's run whole
  (Fugue, the rule Loro and list-positions use), a deleted element keeps its
  place for the anchors into it, and a reset drops what is below it. A
  `splice` op carries the cut ranges and either the anchor of a new run or
  the writer's own run to extend — a keystroke at the end of one's run adds
  no key to the record. The index is resolved inside the mutation queue;
  past the length is `ALX_ERR_OUT_OF_RANGE`. Mixing kinds is refused locally as for
  sets (`ALX_ERR_FIELD_KIND` with `kind: 'list' | 'text'`); between peers the kinds'
  precedence decides — register, counter, set, list, text, tree (see Fixed).
  Lists and texts cross a
  schema version through `migrate()`, are indexed and queried as the arrays
  and strings they read as, and converge over a mesh in the seeded fuzz.
  A list is movable: `setAt(id, key, index, value)` and `move(id, key,
  from, to)` are a value and a position register per element, so two nodes
  moving one element concurrently leave it once, at the newer move's place,
  and a move concurrent with a removal brings the element back.
  `updateText(id, key, text)` diffs a text field against a whole new string
  inside the mutation queue (Myers, UTF-16 units) and sends one splice per
  hunk — what an editor hands over becomes the edits that merge. A text
  carries rich text: `mark(id, key, start, end, name, value, { expand, many })`,
  `unmark(id, key, start, end, name)`, `unmarkById(id, key, markId)` and
  `spans()` — a mark is two anchors, an element and a side
  each, so the same tree rule that places typed text decides whether it takes
  the style (Peritext, Loro); per name the newest mark wins, and a `many`
  mark stacks with every other of its name (comments), removable only by id.
  `cursor(id, key, index, { side })` names a place that survives edits around
  it and `index(id, key, cursor)` says where it is now. `@alexify/syncom/order`
  (1.0 KB, off the main entry) mints fractional indexes — strings that
  sort with `<`, with room between any two — for ordering records by a
  position field. Browser budget 42 → 52 KB.
- **Trees.** A field can be a tree: `treeMove(id, key, node, parent, { after,
  before })` puts a node under a parent at a place among its siblings and
  `treeRemove(id, key, node)` takes it out with everything under it, on the
  storage and on a live Record; the field reads as `[{ id, children }]`. A
  `tree` op is one move — the node, its parent (`null` a root, `'$trash'`
  removed) and a fractional index between its neighbours — and the record
  keeps every move of every node; the tree is their fold in stamp order with
  a move that would put a node under itself skipped (Kleppmann et al. 2021,
  the rule Loro's movable tree follows), so two nodes moving concurrently so
  that each would hang under the other agree that the older move stands. A
  parent under the node itself rejects with `ALX_ERR_CYCLE` (new code), a sibling not
  under the parent with `ALX_ERR_NOT_FOUND`, both decided inside the mutation queue;
  a move to where the node is makes no op. `migrate()` carries a tree across
  a schema version and counts `trees`. Browser budget 52 → 55 KB — the move
  log and the fold, and `@alexify/syncom/order` now in the core for the
  places.
- **History and read-at-version.** `history(id, { limit, before })` lists a
  record's past as this node's log holds it, newest first, a page at a time
  (`before`, an event id, pages back from it) — one version per op the
  node applied, with the record as it read after it through the lens and
  `afterRead` — and `get(id, { at })` reads one back: by event id (what this
  node held after that log entry), by stamp (every op stamped at or below
  it, the same on every node) or by `{ vector }` (every op it covers); a
  collection's `get` takes `at` too. Both are a fold of the retained log
  (`src/history.js`), exact while nothing was dropped and, after compaction,
  from a reset stamped above `droppedTs`; `history()` reports `exact` and
  `complete`, `get()` rejects with `ALX_ERR_HISTORY_GONE` (`reason: 'compacted' |
  'scrubbed' | 'merge' | 'epoch'`) or `ALX_ERR_INVALID_VERSION` (new codes). A
  purge leaves the ops listed with their content gone; an encrypted record
  has no past. The read hooks see `at`. New page: Versions and history.
  Browser budget 55 → 56.5 KB.
- **Tags.** `tag(name)` — a name of the record-id form — names the storage
  as it is now and keeps it on this node: the catalog of the moment plus a
  copy of each record's file
  taken before its first change after the tag — nothing per record until it
  changes, one file after, in the newest tag only. `at(name)` reads records
  as they were (`get`, `has`), `get(id, { at: { tag } })` too; `untag()`
  moves to the next older tag the copies it needs; `tags()` lists them. A
  copy carries its chain block and is checked like the file; a copy that
  cannot be written leaves the record held (`ALX_ERR_UNPERSISTED`) and the tag
  reading the file; a purge reaches every tag. A tag is the whole storage:
  `at(name).list()`, `at(name).collection('Post').select()`/`count()`/`get()`
  over the tag's own catalog (no `watch()`, no `$text`), and
  `at(name).snapshot()` pages the storage as it was for another storage's
  `mergeSnapshot()`. Tags do not replicate. New codes `ALX_ERR_TAG_EXISTS` and
  `ALX_ERR_TAG_NOT_FOUND`; `tags.json` and `tags/` on disk. Browser budget
  56.5 → 58 KB.
- **Diff, restore, patches, the commit event.** `diff(id, from, to)` is the
  list of patches — plain JSON in the terms of the write API: `put`,
  `write`, `inc`, `add`, `remove` (as observed, or exactly the `removals`
  named), `splice`, `treeMove`, `treeRemove`, `delete`, `purge` — that
  turns the record at one version into the record at another, per field by
  kind, with a `write` plus the other kinds made again whole when a
  register is gone or a field changed kind; `applyPatches(id, patches)`
  realizes a list in one turn of the mutation queue — every patch checked as
  the method of its name checks its arguments (`src/args.js`, a `TypeError`
  otherwise), every op rehearsed over a scratch record before the first
  append, so a list lands whole or not at all; `restore(id, at)` leads
  back with new ops, a version of its own that merges like any write. The
  storage raises `commit` for every op of its own once durable — the op,
  its seq, the source, the record before and after, the kinds — built only
  while something listens: what an undo stack keeps. A text's marks are not
  diffed. Browser budget 58 → 60.5 KB.
- **Undo and redo.** `@alexify/syncom/undo` — `createUndo(storage, {
  mergeInterval, limit, scope, exclude, actor })` — is an undo stack over one
  node's own writes, fed by the `commit` event: every commit adds the
  patches that take it back, commits close together make one step, `mark()`
  closes a step, a new write clears the redo stack. `undo()`/`redo()` apply
  a step through `applyPatches()` — new ops that merge like any write — and
  leave a field anyone else changed since alone (`skipped`), a whole-record
  step with a conflict whole, unless `force`; an undone add revokes its own
  tag alone. Events `push`, `pop`, `change`; `canUndo`, `canRedo`, `size`,
  `clear()`, `stop()` (on `close()` too). The manager pins the log from its
  oldest step. A subpath (6.0 KB alone, budget 6; its patch vocabulary, the
  argument checks, Myers, Emitter and shape helpers are the core's and dedupe
  in a bundle).
- **Branches.** `@alexify/syncom/branch` — `branch(parent, { path, from?:
  { tag }, ...options })` forks a storage into a new directory under a new
  identity, standing at the parent's state or at a tag of it (its snapshot
  pages joined, its vector adopted, `branch.json` written); `merge(source,
  { into })` hands either side what the other lacks as ops through
  `applyRemote` — `src/sync/outbound.js`, the selection a push makes, now shared
  with the sync manager, asked for every stream, a third node's included —
  or, when one of those streams is out of the source's log, as a join of
  state (`joined: true`); `branchInfo()`, `drop()`. A branch is a storage
  like any other; a merge into a parent that dials peers reaches them. New
  code `ALX_ERR_BRANCH_EXISTS`: a path that holds a branch, or any files, is never
  taken over; `drop()` removes a branch alone (a storage without
  `branch.json` is a `TypeError`), and a fork that fails leaves nothing
  behind. A subpath that bundles no engine (3.2 KB, budget 3.5).
- **Faster lists and text.** The index a sequence field is read through
  (the Fugue walk) is built once per change and kept on the cached entry
  (`entry.seqIndex`, never persisted): the resolver that places an insert
  and the fold that reads the field back share it. The build itself parses
  a run's tuple once — an unchanged run keeps its tuple between blocks —
  and keeps one per-slot array instead of three per run; a reset prunes
  through the same parse; a local write observes the record's clock
  without rebuilding its metadata. Typing into a two-thousand-character
  text: at the start 174 → 1,100 ops/s, anywhere 320 → 2,000, at the end
  6,400 → 9,500 (in memory, on one machine); in the cross-library scenarios,
  whose text grows past ten thousand characters, 155 → 399, 224 → 541 and
  1,260 → 1,780 — every op still works over every run of the field, and the
  record file is written whole.
- **The log knows what it dropped.** `storage.log.droppedTs` is the newest
  stamp among the ops compaction dropped, or an open could not read — `0`
  while nothing ever was — persisted in `index.json`; a record's retained
  entries are its whole past only from a reset stamped above it.
  `storage.log.pin(keep)` holds the segments a reader of the past needs,
  like `retain` does for the sync manager, until the returned function is
  called; `stats().log.droppedTs` reports it.
- **`compact(id)` and deferred record files.** `compact(id)` rewrites a
  record as the ops its reading takes today — a `write` of the registers,
  then one op per field of another kind (a text or a list as one run, a tree
  as one move per node) — so what lies under it goes by the reset rule here
  and on every peer and the record reads the same: the answer to a tree's
  move log and a text's runs growing until a reset. It resolves to how many
  ops it took, `0` for a record that is not there. `createDatabase({ defer: ms })`
  lets a local write's record file and chain block wait up to `ms`: the log
  append is durable at once, the cache and the catalog read the held entry,
  one timer lands every record due, one file each under one block, `tag()` and
  `close()` flush first, a peer's page or a replay that writes the record
  settles its slot, and a crash before the flush replays the batch like a
  failed file write. Off by default; one keystroke into a 10 KB text on
  `node:fs`, 1,431 → 2,810 ops/s with the chain (on the memory backend the
  file is not the cost, and nothing changes). `stats()` gains `held` and
  `deferred`; a push and a branch merge walk the retained log without
  copying it (`OpLog.scan()`).
- **A keystroke costs its own run, not the field.** A splice that only
  appends to the writer's run carries the held index over (`extendIndex`)
  instead of walking the field again, and the reading with it — applying a
  character at the end of a thousand-character text runs at 155,000 ops/s
  in `applyOp`; an insert elsewhere, or under a peer's concurrent run, still
  walks. `spans()` is one sweep over the walk, O(characters + marks ×
  active) instead of O(characters × marks). A tree is folded once per block
  however often it is read (a 20,000-move tree: one fold of about 100 ms,
  then about 1 ms for a move's checks and the render), a `move()` reads one
  list value instead of rendering the list, and `history()` runs the lens
  and `afterRead` for the versions it hands out only. `bench/tree.js`,
  `bench/tags.js` and `bench/history.js`.
- **Telemetry for versions.** `tag()`, `untag()`, `history()`,
  `get(id, { at })` and `applyPatches()` — so `restore()` and `compact()` —
  are spans: `syncom.tag`, `syncom.untag`, `syncom.history`,
  `syncom.version`, `syncom.patches` (each op a `syncom.commit` child), none
  carrying a record id, an origin, a url or a scope. `stats().log.pins` and
  `stats().tags`. `tests/package/telemetry-events.test.js` fails when a log
  event, a span or a metric of `src/` has no row in the telemetry guide.
- **`INVARIANTS.md`.** Every guarantee — `SYNC-n`, `OPS-n`, `LIST-n`,
  `SEQ-n`, `TREE-n`, `RLE-n`, `BOUND-n`, `LOG-n`, `VER-n`, `TAG-n`,
  `PATCH-n`, `UNDO-n`, `BRANCH-n` — names the tests that hold it, and
  `tests/package/invariants.test.js` fails when an id names no test or a
  named title is gone. The sync-engine suite gains a seeded walk under
  hazards: a link that drops, comes back and may deliver a page twice, the
  dialer closed and reopened mid-walk; after it the two nodes converge and
  every record folds back to its present.
- **Full-text search.** An entity names its `search: ['title', 'body']`
  fields and `createDatabase({ search: createSearch() })` gives the index —
  `@alexify/syncom/search`, a subpath under 1 KB, so a node that never
  searches ships none of it. `select({ $text: 'quick fox', orgId })` is
  fuzzy, typo-tolerant trigram search ranked by TF-IDF over the record's
  length, best first unless ordered, narrowed by any equality, with `limit`,
  `one()`, `count()` and `watch()` as for any cursor; text is normalized
  (marks stripped, lower case). The catalog keeps each record's search text
  (an older `catalog.json` is rebuilt once) and replays it into
  the index at open, so no record is read; an index that throws is logged
  (`catalog.search`), never failing the write. A `TextIndex` of your own fits
  too. Browser budget 40 → 41 KB.

- **Signed operations.** Every op a node makes is signed with its Ed25519
  key, and the node id *is* that key — the raw public key in base64url — so a
  peer verifies an op against its `origin` through any relay, with no key
  exchange. The signature covers the header and a salted digest of the
  payload; a purge scrubs the payload and the nonce and leaves a header that
  still verifies. `createDatabase({ sync: { signatures: 'verify' | 'require' | false } })`:
  A peer's page is verified sixty-four ops at a time, on Node's thread pool
  (Web Crypto in the browser), so a replica is not held to one check after
  another. `'verify'` (the default) checks a signature when there is one, `'require'`
  refuses unsigned ops and keyless origins too (and a keyless `hello`, 403
  `UNSIGNED`). Refusals are `forged`/`unsigned` in the apply result and the
  `refused` event, `error` events `ALX_ERR_BAD_SIGNATURE`/`ALX_ERR_UNSIGNED` once per page,
  `syncom.ops.received{refused}` and `syncom.ops.rejected{forged|unsigned}`.
  New: `generateSigningKeys`, `loadSigningKeys`, `sign`, `verify` on both
  halves (async in the browser), `SigningKeyPair`, `storage.signatures`,
  `keys/sign-public.pem` and `sign-private.pem`, `node.json` rekeyed once
  from a UUID (`identity.rekeyed`) and refused when it names another key
  (`ALX_ERR_IDENTITY_MISMATCH`), `packOps` slots 15–17 (`sig`, `digest`, `nonce`).
  Browser budget 38 → 40 KB.

- **Observed-remove sets.** A third field kind next to the register and the
  counter: `storage.add(id, field, elements)` and `storage.remove(...)` (and
  `record.add`/`record.remove`) commit `add`/`remove` ops (wire codes `+`/`-`,
  payload in the key/value slots). Two nodes that add concurrently both keep
  theirs; an element one node removes while another re-adds it survives, since
  a remove names the adds its node had seen (`meta.sets[field][element][origin]
  = [added, removed]`); a reset drops and clamps slots so metas agree in any
  order. A set reads sorted by element text. The kind rule gains
  `reason: 'set'` (`ALX_ERR_FIELD_KIND`, `ALX_ERR_OP_REFUSED`); a set op is validated as the
  record it leaves; `migrate()` adds sets back and reports `sets`. The catalog
  posts an indexed array under each element, so `{ tags: 'bug' }` narrows to
  the arrays holding it — a covered count and a loaded fetch used to disagree
  on an indexed array. Browser budget 37 → 38 KB.

- **Benchmarks against nine libraries and a comparison with eighteen.**
  `pnpm bench:compare` measures syncom against Yjs, Automerge, Loro, TinyBase,
  PouchDB, RxDB, Fireproof, GUN and OrbitDB (insert, update, read, a converging
  counter, a batch, replicating a store; in memory and on disk; a cold start;
  typing into a text at its end, its start and anywhere, against the three
  CRDT libraries), each pair in a fresh process and checked before it is
  timed; the libraries
  live in `bench/compare`'s own `package.json`, never in syncom's
  devDependencies. `pnpm bench:size` measures browser bundles, `pnpm bench
  --save` records syncom's own benchmarks, `pnpm bench:report` turns all three
  into the charts of the docs and the README. `docs/comparison.json` (rendered
  by `pnpm docs:comparison`) compares forty-eight features, each cell decided
  from the published source. New pages: Why syncom?, Compared with
  alternatives, Compared with RxDB (300 rows from its code and docs),
  Compared with CRDT libraries (Yjs, Automerge and Loro as CRDT libraries
  only: 141 rows from their repositories, `docs/comparison-crdt.json`, with
  the size of each whole package from `pnpm bench:size`), Benchmarks,
  Architecture.

- **`storage.repair(id)`.** A record whose file fails its integrity check
  (`ALX_ERR_INTEGRITY`) or is torn is rebuilt from this node's log: the retained
  entries of the id replayed from the first whole-record op (`write`,
  `merge`, `delete`, `purge`), written back with a chain block of its own —
  `{ ops, alive }`. `ALX_ERR_UNRECOVERABLE` when the log holds no such op (compacted
  away, never written here, encrypted). `OpLog.entriesOf(id)` is what it
  reads; `record.repaired` is logged at info.
- **Queries: the first page costs its reads, not its sort.** An ordered
  cursor with a `limit` keeps only the best `offset + limit` rows as the
  candidates go by (a bounded, stable top-k) instead of sorting every match;
  a loaded cursor reads its candidates sixteen at a time, in candidate
  order; the catalog narrows through every `$and` branch and through an
  `$or` whose branches all name an indexed equality; `ids()` is cached
  until the collection changes, `indexed()` is one set per collection.
  Browser budget 36 → 37 KB (36.5 measured), for this, `repair()` and the
  log read together.
- **A scoped feed moves past other scopes' ops.** `OpLog.read(eventId, {
  scopes, limit })` answers `{ entries, last }` — `last` the seq of the last
  entry examined, in scope or not; the host's `changes` feed moves its
  cursor there when a wake brings nothing for the peer, so an op of another
  scope is looked at once, not on every wake (`since()` is `read().entries`).
  The cursor moves to a real entry's position, never to `lastEventId`, which
  runs ahead of the entries while an append is in flight.
- **Benches for the apply path and for replication.** `bench/apply.js`
  (`applyOp`, `packOps`/`unpackOps`, `applyRemote` pages of 100 and 500
  writes, sets and incs, with and without the chain) and `bench/sync.js`
  (a write applied one and two hops away over the memory link, a snapshot
  page, a 2 000-record bootstrap, a scoped feed under another scope's
  appends); the cold-read row of `bench/storage.js` closes the instance it
  opens.
- **`SyncomError`: every operational error carries a `code`.** What syncom
  rejects with when an operation cannot be done — `ALX_ERR_CLOSED`, `ALX_ERR_IN_HOOK`,
  `ALX_ERR_NOT_FOUND`, `ALX_ERR_FIELD_KIND`, `ALX_ERR_ENCRYPTED`, `ALX_ERR_INTEGRITY`, `ALX_ERR_CORRUPT`,
  `ALX_ERR_DOWNGRADE`, `ALX_ERR_LOCKED`, `ALX_ERR_KEYS_INCOMPLETE`, `ALX_ERR_BAD_ENVELOPE`, `ALX_ERR_BLOCK_NOT_FOUND`,
  `ALX_ERR_NOT_CONTRACT`, `ALX_ERR_NODE_EXISTS`, `ALX_ERR_NODE_NOT_FOUND`, `ALX_ERR_BAD_HELLO`,
  `ALX_ERR_HANDSHAKE_LOOP`, `ALX_ERR_PAGE_FAILED`, `ALX_ERR_STUCK`, `ALX_ERR_STREAMS_UNSUPPORTED`, `ALX_ERR_SKEW`,
  `ALX_ERR_OP_UNREADABLE`, `ALX_ERR_OP_REFUSED`, `ALX_ERR_OP_INVALID` — is a `SyncomError` (exported
  from the package root, `SyncomErrorCode` the union) with the fields the
  code documents (`field`/`kind`, `id`, `url`, `hash`, `cursor`/`attempt`,
  `op`…) and `cause`; `HookError` and `ValidationError` are `SyncomError`s.
  A wrong argument stays a `TypeError` without a code (`ALX_ERR_INVALID_ID`,
  `ALX_ERR_TYPE_IMMUTABLE` and `ALX_ERR_NO_CHAIN` keep theirs). A host's wire refusal keeps
  its numeric code and gains `reason` (`HELLO_FIRST`, `ALX_ERR_BAD_HELLO`,
  `PROTOCOL`, `SELF`, `UNAUTHORIZED`, `SCOPES`, `OPS_PER_PUSH`,
  `BYTES_PER_PUSH`, `OPS_PER_SECOND`), logged in `sync.hello.refused`. No
  message changed; three registry argument errors (`addNode` without a url
  or with bad scopes, `start()` without `connect`) are now `TypeError`s.
  Browser budget 35.5 → 36 KB.
- **`createDatabase({ chain: false })`.** A node that only replicates — a hub — keeps
  no hash-linked chain: two file writes less per record (the chain grew by
  one block file per write and was never compacted), reads without the
  block re-check, `validate()` rejecting with `code: 'ALX_ERR_NO_CHAIN'`.
- **WebRTC, through wrpc 2.** No transport code in syncom: a `PeerLink`'s
  `remote` from `@alexify/wrpc/webrtc` is a `WrpcClient`, which
  `createWrpcLink()` takes as it is, and `storage.sync.unit()` mounts on a
  browser's `PeerHost` as on a server — a browser node hosts. The
  integration suite runs syncom over a raw data channel (a fake pair)
  attached to an `RpcServer` (both directions, a streamed bootstrap, a
  channel factory that reconnects and resumes) and to a `PeerHost`
  (`authorize` on the pseudo-session, 403, the unit's limits). A guide,
  [WebRTC](https://syncomjs.vercel.app/guide/webrtc), with the dial, host,
  signaling, mesh and raw-channel recipes. devDependency `@alexify/wrpc`
  1.0.0 → ^2.0.1.
- **Purge.** `storage.purge(id)` forgets a record for good: a `purge` op
  (the 7th op type, `meta.purged`) that wins over every other op at any
  stamp and that nothing later revives, plus `OpLog.scrub(id)` — every entry
  of the id stripped of its payload in memory and in the files
  (`LogEntry.scrubbed`), position and stamp kept. A peer that receives the
  purge, or anything else about the id afterwards, scrubs its own log the
  same way. A scrub rewrites files in place; a crash mid-way tears one,
  which a resuming peer answers with a bootstrap. Browser budget raised
  27.5 → 28 KB.
- **Hosting limits.** `storage.sync.unit({ limits: { opsPerPush,
  bytesPerPush, opsPerSecond } })` refuses a page over the first two with
  code 413 and a peer over the third (a token bucket per peer) with 429 —
  codes the dialer reports and recovers from at its next handshake, never a
  hang-up; the `syncom.ops.limited` metric counts them. `unit({ meta })` is
  copied onto all four procedures for a wrpc `onRequest` hook to read.
  `isSharedLog()` and the `SharedLog` type reserve the contract of the
  broker-backed hub mode (the shape of wrpc's `BrokerLog`);
  `createDatabase({ sync: { sharedLog } })` is refused until that mode exists.
  Browser budget raised 26.5 → 27.5 KB.
- **Who wrote it.** `createDatabase({ actor })` — a string, or a function asked per
  write — and a per-write `{ actor }` on `insert`, `set`, `update`, `inc`,
  `delete`, `swap`, `saveData`, `Record.save/inc/delete`, the collection's
  methods and `migrate()` stamp the op with `actor` (the 14th packed slot;
  older readers ignore it). It is a claim, not a signature: it rides on the
  op into every log, `change` and `beforeApply`, never into the record.
  `WriteContext.actor`.
- **Queries.** `collection.select(query)` is a cursor over a Mango-shaped
  query (`{ field: value }`, `$eq` `$ne` `$in` `$nin` `$gt` `$gte` `$lt`
  `$lte` `$exists` `$regex`/`$options`, `$and` `$or` `$not`, dotted paths,
  an array field holding a scalar) with `order`/`desc`, `limit`/`offset`,
  `filter`, `projection`, `fetch`/`count`/`one`, `for await`, and
  `watch(listener)` — run now and after every change to the collection,
  coalesced. A query whose fields are all indexed (and has no filter) is
  answered from the catalog alone; an equality on an indexed field narrows
  the records read. `collection.count(query)`. **Unique keys**: an entity's
  `unique` fields (single or composite) are refused on a local write with
  a `ValidationError` issue `{ code: 'unique', conflict }`; a peer's op
  that leaves two records on one key is applied and reported through the
  `conflict` event `{ kind: 'unique', entity, fields, id, other, op }` and
  the `syncom.conflicts` metric. Browser budget raised 24.5 → 26.5 KB.
- **The record catalog.** Every live record's id, collection and indexed
  field values stay in memory (`src/catalog.js`), kept by every write and
  persisted as `<path>/index/catalog.json` stamped with the log position it
  reflects (every `catalog.flushEvery` changes, default 64, and at close);
  a reopen re-reads only what the log changed since, or rebuilds from one
  scan of `data/` when it cannot say. `list()` and `hasRecord()` answer from
  it with no I/O — `list()` used to be four reads and a hash per record.
  `cache: { max }` bounds the entry cache (default 5000, LRU, a live
  `Document` pins its own; absent ids are no longer cached), and
  `integrity: 'lazy'` skips the chain check on a cold read. Browser budget
  raised 23 → 24.5 KB.
- **One instance per directory.** `createDatabase()` holds the directory — Web Locks
  in the browser, `<path>/lock.json` with the pid elsewhere (stale once the
  process is gone, or after 30 minutes without a pid) — and a second
  `createDatabase()` of it rejects with `code: 'ALX_ERR_LOCKED'`; `lock: 'wait'` waits,
  `lock: false` leaves the coordination to the caller. `close()` releases
  it; an `createDatabase()` that fails releases it too. Browser budget raised
  22 → 23 KB (with the injected backend).
- `@alexify/syncom/idb` — `createIdbFsi({ name, store, indexedDB })`, the
  backend over IndexedDB for browsers where OPFS is unavailable or unwanted:
  one object store keyed by `[dir, name]` with an index on `dir`, opened
  lazily, reopened after a `versionchange`, closed by its own `close()`.
  `fake-indexeddb` is a devDependency for its tests.
- **The backend is injected.** `createDatabase({ fsi })` takes any object with the
  five functions of the contract (`read`, `write`, `exists`, `remove`,
  `list`) and routes the records, the log, the chain, the keys and the
  registry through it; `storage.fsi` is what the storage uses. `isFsi()`,
  `memory()` (a backend in memory, for tests, SSR and benchmarks —
  two storages opened over one share it), and `createDatabase({ durable: true })`:
  every write followed by the backend's `sync` (fsync on `node:fs`; a
  backend without one logs at debug). `loadKeys`, `Blockchain` and `OpLog`
  take `{ fsi }` too.
- **Reading across schema versions.** A record of an older version is read
  through a lens: `schema.migrations` (keyed by the version migrated to,
  storage-wide or per entity, `up(data, { entity, id, from, to })`), then
  the entity's Standard Schema validator (aliases and defaults — a metaschema
  model reads a renamed field with no migration written); `schema.lens`
  picks the steps. `get()`, `Document` and `swap()` read the view, `update()`
  validates and folds through it; `snapshot()`, `getCachedData()` and
  replication stay raw. `storage.migrate({ entities?, batch? })` rewrites
  the old records as whole-record writes of their view with the counters
  added back — idempotent, one node runs it. `schema.ahead`: `'apply'`
  (default) applies an op from a newer version as it is and emits `schema`
  `{ kind: 'ahead', op, held: false }`; `'hold'` keeps it in the log
  (`LogEntry.held`, `OpLog.held()`, `droppedHeld`) until an open runs that
  version, reported as `schemaInfo.held = { replayed, lost }`. Browser
  budget raised 20.5 → 22 KB.
- **Schema versions on the wire.** `createDatabase({ schema: { version, snapshot } })`:
  the version (a positive integer, 1 by default) is stamped on every op this
  node makes as `v` (the 13th slot of the packed shape; older readers ignore
  it), and a record remembers the version of its last whole-record write as
  `meta.v` (a `set` that creates the entry takes its op's; a merge takes the
  higher). `snapshot` is any JSON describing the schema (metaschema's
  `model.toJSON()`), hashed and kept in `<path>/schema.json`
  `{ version, migrated, hash }`; `storage.schemaInfo` is `{ version, hash,
  previous }`, `previous` being what the file held before this open when
  that differed (an upgrade to migrate after, a snapshot change, a logged
  downgrade). `hello` carries `schema: { version, hash } | null` both ways:
  `authorize(context, hello)` sees it, `listNodes()[0].remote.schema` keeps
  it, the `peer` and `hello` events carry it, and the same version with
  another hash is reported on both sides as the storage's `schema` event
  `{ kind: 'drift', peer, version, hash, local }` plus a warning — never
  refused. `WriteContext.v`.
- **Schema validation, injected.** An entity definition
  (`createDatabase({ schema: { entities: { Project: { schema, idField, validate, index, unique, fields } } } })`)
  may carry a validator of any of three shapes, none of them a dependency: a
  Standard Schema (`~standard` — an entity of a metaschema `Model`, zod,
  valibot, arktype), a compiled function (ajv), or a plain object compiled
  through `createDatabase({ validator })` (JSON Schema, TypeBox; an Ajv instance fits).
  Every write to the collection is validated as the whole record it leaves,
  after the op is applied and before anything is logged; what the validator
  returns (defaults, aliases, stripped keys) is what is written and
  replicated, a `set` keeping only its own keys. A failed write rejects with
  `ValidationError` (`code: 'ALX_ERR_VALIDATION_FAILED'`, `entity`, `issues`,
  `cause`). A peer's op the schema refuses is skipped like a `beforeApply`
  `false` and reported through the `error` event (`entity`, `issues`). The id
  is handed to the validator under `idField` — `id`, metaschema's
  `<entityName>Id`, or none — and dropped from its output; `validate: false`
  reads a definition-only schema. `storage.check(entity, data)`,
  `Collection.set()`, `$type` immutable on the local write path, `index` /
  `unique` (explicit or off a metaschema schema) checked at open.
  `@alexify/metaschema` is a devDependency for one skip-guarded integration
  test. Browser budget raised 18 → 20 KB.
- **Hooks.** `createDatabase({ hooks })` — `beforeWrite` (sees the op being made and
  the record it lands on; may replace the data of a write or a set; a throw
  refuses the write), `afterWrite` (the durable op), `beforeRead` /
  `afterRead` (refuse or redact what `get()` returns — `swap`, `snapshot` and
  the cache stay raw), `beforeApply` (per remote op; `false` skips it here
  while it is still logged and relayed, a throw aborts the batch before
  anything is durable), `afterApply`. `createDatabase({ sync: { hooks } })` —
  `beforeConnect` (`false` leaves a node registered but not dialled) and
  `beforeBootstrap` (`false` refuses to join a peer's whole state). Hooks run
  inside the operation; a throw rejects it with `HookError` (`code:
  'ALX_ERR_HOOK_FAILED'`, `hook`, `cause`). A write issued from a hook is refused
  rather than left to deadlock the queue. `applyRemote` reports `skipped`
  and takes a `peer` descriptor. Browser budget raised 17 → 18 KB.
- **Events are contained.** Every event now goes out through one path:
  listeners are invoked at once, never awaited, and a throwing listener is
  logged at debug instead of failing the write it observed (or, for the
  fire-and-forget emits in `Document` and `SyncManager`, becoming an unhandled
  rejection). A `change` listener that writes back queues behind the write.
  New events: `apply` and `close` on the storage; `start`, `stop`, `node`,
  `connect` and (hosting side) `hello` on the manager. Typed event maps
  (`StorageEvents`, `SyncEvents`, `RecordEvents`) and the `SyncManager`
  members the types were missing (`started`, `enableNode`, `sync`, `peers`,
  `unit`).
- **OpenTelemetry, injected.** `createDatabase({ telemetry: { api } })` (the
  `@opentelemetry/api` module) or `{ tracer, meter }` — the same object wrpc's
  `telemetry` option takes, and no dependency on either. Spans:
  `syncom.commit`, `syncom.apply`, `syncom.replay`, `syncom.push`,
  `syncom.bootstrap`, `syncom.log.roll`. Metrics: `syncom.commits`,
  `syncom.write.duration`, `syncom.ops.received`, `syncom.ops.rejected`,
  `syncom.replication.lag`, `syncom.push.ops`, `syncom.bootstraps`,
  `syncom.log.segments`, `syncom.log.append.duration`. syncom carries no
  trace context of its own: its spans nest under whatever is active, so with
  wrpc telemetry on both ends a write on one node and its application on the
  next are one trace. `includeIdentity: false` keeps record ids and peer
  urls off spans; they are never metric labels. `storage.telemetry` exposes
  the writer; `OpLog` takes the option directly. Browser budget raised
  14 → 17 KB for it.
- **Replication.** Every write is now an operation — `write` (`insert`/`set`),
  `set` (`update`/`swap`/`record.save`), `inc`, `delete` — appended to a
  persisted log (`src/log.js`) and applied through a record-level model
  (`src/ops.js`) that converges in any order: last-writer-wins registers,
  per-origin counters, tombstones with revival. `SyncManager` dials the
  registered nodes through an injected `sync.connect(node)` factory, pushes
  what a peer lacks, subscribes to what it learns, relays across a mesh,
  resumes from the last event id and bootstraps from a snapshot when it
  cannot; `storage.sync.unit()` is the router unit a host mounts.
- `@alexify/syncom/wrpc` — `createWrpcLink(client)` adapts a `WrpcClient`
  (injected, never a dependency) to the link contract; `isSyncLink`,
  `SYNC_INTROSPECTION`.
- `Database`: `inc()`, `list()`, `close()`, `applyRemote()`, `snapshot()`,
  `mergeSnapshot()`, `adoptVector()`, `nodeId`, `vector`, `log`, the `change`
  and `error` events; `Record.inc()`; live records follow remote changes and
  keep unsaved edits on top. Options `logger`, `encrypted`, `sync`.
- `SyncManager`: `stop()`, `sync()`, `peers()`, `enableNode()`, `unit()`, the
  `peer`/`sync`/`bootstrap`/`error` events; scopes (`addNode({ scopes })`,
  `sync.scope`) for partial replication.
- Encryption at rest is a hybrid envelope (AES-256-GCM under an RSA-OAEP
  SHA-256 wrapped key), identical in both halves, with no payload ceiling;
  `createDatabase({ encrypted: true })` and `insert/set(…, { encrypted })`.
- `fsi.list(dir)`; `OpLog`, `applyOp`, `mergeEntry`, `isAlive` exports.
- `src/utils.js` and `src/utils.browser.js` — the `Emitter`, `generateUUID`,
  `between`, `fileExists` and `directoryExists` helpers the source needs,
  vendored in so the package keeps its zero-runtime-dependency promise.
- `browser.d.ts` — the browser half of the type surface, declaring
  `calculateHash`, `encrypt` and `decrypt` as promise-returning (Web Crypto is
  async where `node:crypto` is not) and re-exporting everything else from
  `index.d.ts`.
- `scripts/size.js` — bundle-size report per `exports` entry, with a
  min+gzip budget on the browser entry that fails the run when exceeded, and a
  resolve-time check that rejects any bare import reaching a browser bundle.
- `bench/` — `crdt`, `hash`, `chain`, `storage` and `emitter` benchmarks over a
  shared harness, plus `run-all.js` so `pnpm bench` covers the whole folder.
- `tests/package/consistency.test.js` — asserts that `exports`, `files`, the
  `browser` map, the `.d.ts` files, the `scripts/size.js` rows and the docs
  keywords/version all agree with `package.json`.
- `tests/utils.test.js`, `tests/utils.browser.test.js`,
  `tests/index.browser.test.js` and `tests/{index,browser}.test-d.ts`.
- A VitePress documentation site under `docs/`, and `.github/workflows/ci.yml`
  running lint + format + size, the test matrix, and the docs build.
- `CHANGELOG.md`, `SECURITY.md`, `CONTRIBUTING.md`, `CLAUDE.md`, `vercel.json`.

### Changed

- **The options of `sync.unit()` are checked in a module of their own** (`src/sync/options.js`); nothing of them
  changed. Budgets raised by measure: `/all` 281.3 (281.269 KB, 110 B of it), `/sync` 69.4 (69.384 KB, 157 B of it).

- **The sync manager is the dialing side again.** What a host keeps of the nodes that greeted it, and the undoing of what
  a host refused, are modules of their own (src/sync/hosted.js, src/sync/undoing.js); nothing else changes.
  Budgets raised by measure: `/all` 276.05 (276.040 KB, 150 B of it), `/sync` 64.9 (64.865 KB, 148 B of it).

- **One rule in one place (code review №12, cluster 14).** A pause a signal cuts short was written seven times and a
  timer's period checked four times by three rules — `staleAfter: 1000.5` passed the open and was refused at a served
  MongoDB's door: `src/sleep.js` (`sleep`, `idle` — a loop's pause that keeps no process alive — `MAX_TIMER`,
  `isPeriod`, a whole number of ms) is the one; `lock.staleAfter` and `lock.poll` are whole numbers of ms now. A record
  sid's class, said in four modules and held equal by a test, is said once (`src/sid.js`, with the least of some
  sids); a removal's sid once (`sidOfRemoval`, src/concurrent.js); every `ALX_ERR_MANY_WRITERS` is made by one
  constructor (`manyWritersSaying`, six were made by hand). The cursor's row symbol is `ROW_VIEW`, apart from a
  transaction's `[VIEW]`, and the seam the facade hands its blocks (`db[SOURCE]`) is held to a list as the core is.
  Five messages said `Storage at …` beside the others' `Database at …`, `Catalog({ fsi, path })` was the tests' alone
  (gone: a store or a rows store), and two exports nobody took are taken out (`slot.js` `NODE_NAMESPACES`,
  `nodeNamespace`; `/mql`'s runtime `MqlCursor`, the type stays).
  Budgets raised by measure: the main entry 111.4 (111.387 KB, 79 B of it), `/sync` 52.4 (52.354 KB, 285 B), `/encryption` 19.15 (19.143 KB, 246 B), `/dump` 15.9 (15.853 KB, 230 B), `/pipeline` 5.85 (5.835 KB, 229 B), `/engines` 19.5 (19.453 KB, 202 B), `/shared` 10.45 (10.432 KB, 199 B), `/locks` 10.05 (10.021 KB, 175 B), `/connector` 11.95 (11.912 KB, 130 B), `/branch` 8.05 (8.021 KB, 127 B), `/signing` 7.8 (7.753 KB, 63 B), `/inspect` 5.8 (5.799 KB, 60 B), `/presence` 5.05 (5.005 KB, 59 B), `/schema` 9.35 (9.316 KB, 59 B), `/undo` 9.6 (9.554 KB, 52 B), `/text` 45.65 (45.645 KB, 52 B), `/mql` 24.55 (24.536 KB, 48 B), `/all` 261.15 (261.140 KB, 44 B), `/idb` 11.05 (11.027 KB, 30 B).
- **`updateMany()` of the driver syntax no longer reads every record three times.** To say `modifiedCount`,
  `/mql` read a record, let the update read it again, read it a third time after and compared the two readings
  whole. The update takes the reading its caller holds, and the transaction says which fields its ops changed
  in the record: those are compared, one by one, and the record is read again only where a change is a path
  into a field — and once for the record a `findOneAndUpdate` answers. `modifiedCount` is what it was, MongoDB's:
  a field laid as it was, a counter moved by nothing, a pull of nothing modify nothing (twenty-one operators'
  cases held to their counts, the same before and after). Measured over 2 000 records in memory, the best of five:
  an `$inc` 74 911 → 93 522 records a second, a `$set` of the value already there 82 408 → 101 879. Two members
  of the seam between the database and its plugins, by symbols: the public `Transaction` is as it was.
  Budgets raised by measure: the main entry 105.45 (105.403 KB, 73 B of it), `/all` 252.15 (252.113 KB, 216 B), `/mql`
  22.35 (22.315 KB, 194 B), `/versions` 46.9 (46.883 KB, 45 B), `/local` 3.4 (3.358 KB, 39 B), `/cleanup` 4 (3.982 KB,
  38 B), `/dump` 14.6 (14.562 KB, 35 B), `/undo` 9.5 (9.479 KB, 33 B), `/text` 45.6 (45.563 KB, 33 B), `/locks` 9
  (8.978 KB, 33 B), `/mcp` 3.2 (3.175 KB, 33 B), `/branch` 7.9 (7.876 KB, 31 B), `/presence` 4.95 (4.924 KB, 31 B),
  `/attachments` 12.3 (12.276 KB, 31 B), `/pipeline` 5.05 (5.008 KB, 30 B), `/sync` 51.75 (51.703 KB, 24 B).
- **A bulk reads its rows' records in one read of the engine.** `bulkInsert()`, `bulkUpsert()` and `bulkRemove()`,
  and the driver syntax's `insertMany()`, `updateMany()` and `deleteMany()`, each asked the engine for every
  record on its own before writing it — a round trip a row over MongoDB. The transaction reads the records its
  rows name ahead of its writes, in one `records.getMany` a page: 100 named inserts were 100 point reads and are
  one page read and none. A row with no sid of its own is still made under a minted one and read by itself. No
  contract of an engine changed.
  Budgets raised by measure: the main entry 105.35 (105.332 KB, 238 B of it), `/mql` 22.15 (22.126 KB, 325 B), `/all`
  251.95 (251.902 KB, 284 B), `/versions` 46.85 (46.839 KB, 84 B), `/connector` 11.45 (11.407 KB, 14 B).
- **A tag, an open and a covered select no longer pay for the `_id` nobody asked by.** The whole benchmark at the
  end of this work showed three rows slower than before it — `tag()` 16 to 19 %, a covered `select` 14 %, the open
  of 10 000 records in memory 12 % — put down to the `_id` in every catalog row and not looked into. Profiled, the
  cause was two things. The catalog kept a map of every row's `_id` to its sid, a `Map.set` a row at every load,
  at every tag and at every open, for the one question a query by `_id` asks: it is made from the rows the first
  time one is asked and kept in step from then on. And a covered select copied every projected row through JSON
  and back — nine tenths of its time, a seventh of that the field more: a projection is an object of its own, so
  it is copied as it is built, a value that is an object alone through JSON. Measured against the commit before
  this work, the best of five runs: a covered equality over 2 000 rows 37 068 → 349 810 a second (31 483 before
  the fix), `tag()` + `untag()` over 1 000 records 3 789 → 3 521 (3 174), the open 341 → 325 (289). What is left
  of the last two is the `_id` written and read with every row — the format, not a map. No format changed.
  Budgets raised by measure: the main entry 105.1 (105.100 KB, 58 B of it), `/all` 251.65 (251.626 KB, 93 B), `/query`
  19.2 (19.155 KB, 86 B).
- **One writer's path is as short as it was, an idle SQLite reader rests, and a MongoDB transaction has a bound.**
  Five things the instances' work had made cost more than they should. (1) A write of one writer made more
  promises than before the lease: the gated view's `log.append` was an async function awaiting nothing, and
  `#persistBatch` an async wrapper of the landing — both are plain dispatchers now (an update with the deferred
  window: 66.4 promises → 62.4, as on main; an insert 78.2 → 74.2). (2) `catalog.json` grew by 28 % a row with
  `_id`, 11 bytes of it a `false,null` a live record's row carried for nothing: `_id` is the sixth cell now, ahead
  of the two few rows have (`[sid, type, v, encrypted, fields, _id, gone, eighth]`; nothing is published, and a
  catalog of the older cells is rebuilt from the records). (3) The files engine wrote a set's reservations one
  file after another — a key that comes to be reserved, 10 000 values, 10 000 writes in a row at the open: eight
  at a time now, as its other files are. (4) A SQLite engine that listens for other writers asked the file
  `PRAGMA data_version` twenty times a second for good: the poll rests — every `poll` ms (50) while there is news,
  twice as far apart after every poll that found none, up to ten polls, every `poll` again from the first news —
  and a set kicks a poll only where another handle of the engine listens (a writer alone on its connection read
  its own change row back at every write). A write of another process is heard within half a second after a quiet
  spell, within `poll` among writes. (5) `mongoEngine({ transactionTimeout })`: the driver runs a transaction
  again for as long as it conflicts or the server is away, two minutes of its own, the write queue held behind
  it; past the engine's bound the transaction is not begun again and the write set rejects
  `ALX_ERR_ENGINE_UNREACHABLE` (`reason: 'timeout'`, `tries`, the last failure as `cause`), nothing landed. Held
  against a real server: a write over a record another transaction holds gave up after 256 ms at a bound of 200,
  and was still being tried after 2.5 s without one. (The driver's own `timeoutMS` is no option of
  `withTransaction` in 7.8, which is why the bound is the engine's.) Budgets raised by measure: the main entry 103.45
  (103.430 KB, 67 B of it), `/all` 249.1 (249.093 KB, 73 B).
- **An insert of one writer reads its absent record once again.** A record's `_id` cost an insert a second read of
  the record that is not there: the core reads the medium for the sid and finds none, and the files engine and
  IndexedDB then read it again to learn the `_id` of the row they would overwrite — IndexedDB reading and writing
  its counter beside. A write set's row says `fresh: true` now where the core read and found no record (one
  writer's word, in the contract and `checkWriteSet`), and an engine takes it at that: the files engine reads
  nothing more (2.00 reads an insert → 1.00, as before `_id`), and an IndexedDB handle without a slot hands the
  `_id`s out of a block of 256 it reserved in the counter — no read of the counter or the row and no write of the
  counter an insert; two tabs count in blocks of their own, an aborted set reserves nothing, a block's rest is
  skipped and never handed out twice. Measured (best of 5, this machine's disk): IndexedDB (the fake) 4 499 → 5 638
  inserts a second, 5 662 before `_id`; files with the deferred window 8 941 → 9 500 (9 903 before `_id`), at
  `defer: 0` within the noise. Budgets raised by measure: the main entry 103.4 (103.364 KB, 108 B of it), `/idb` 10.5
  (10.456 KB, 204 B), `/all` 249.05 (249.021 KB, 144 B), `/engines` 17.2 (17.163 KB, 35 B).
- **An instance that waits costs its medium little.** An instance of several writers that did not lead the
  maintenance asked for `@maintenance` ten times a second for as long as another led, and one that waited for a slot
  as often; over MongoDB an ask was two round trips, and a scan for a slot tried every held one on the way (slot K:
  K tries that failed). Eight idle instances were 140 calls a second, sixty-four about 1260. A wait that may last
  for good asks twice as far apart each time now, up to twenty polls (2 s at the default `lock.poll`; a third of
  the lease at most): the maintenance changes hands within that of a close, a slot is taken within that of its
  release. Over MongoDB an ask is one statement (the lease's `take`, since the token's commit), and a scan for a
  slot reads which slots are held once (`db.held`) and tries a free one alone. A `db.locks.request()` still asks
  every `lock.poll`: its wait is expected to end. Measured over 600 ms at a poll of 10 ms: one patient waiter 7
  statements over MongoDB (60), a handful of reads over the kv (120). Budgets raised by measure: the main entry 103.3
  (103.259 KB, 182 B of it), `/all` 248.85 (248.810 KB, 189 B), `/locks` 8.2 (8.162 KB, 85 B), `/encryption` 17.5
  (17.460 KB, 23 B).
- **`/mql` is quicker where it was measurably slow.** A `$sort` with a `$limit` after it kept the first `limit`
  rows in order as they came, each put in its place by a shift of the rows after it — O(n·k): 20 000 of 50 000 kept
  took 771 ms where the scan takes 235. Past 1 024 rows kept, the rows are gathered to twice the limit (100 000 at
  most), sorted and cut back, a row no better than the worst kept passed by: 327 ms, the same rows in the same
  order, never more held than a stage may hold. And an insert inside a transaction read the engine twice for its own
  record — its absence, then its prepare — so `insertMany`, a collection's bulk and any `transact()` of N named
  inserts made 2N point reads: a record read as absent stays so for the transaction until one of its ops makes it
  (N reads). Budgets raised by measure: the main entry 102.05 (102.007 KB, 129 B of it), `/all` 247.6 (247.559 KB, 253
  B), `/versions` 46.45 (46.428 KB, 77 B), `/mql` 21.75 (21.719 KB, 59 B).
- **A small blob costs fewer asks and less memory (code review №8, P-6, P-7, P-8, P-9).** Four small things on
  the path of every small attachment. A write session's buffer is as long as the blob was said to be
  (`write({ length })`), where it was a whole part — a mebibyte, four over MongoDB, for a blob of a kilobyte:
  2.5 GiB of buffers between two collections for 5000 small puts. A whole put of one part asks for no head first
  (its head decides: the first commit of a digest wins), and MongoDB removes a head by `findOneAndDelete`: a small
  blob is put in two round trips and removed in two, where both were three. SQLite's and IndexedDB's stores hand
  out a part as the driver read it, with no second copy (a stream read of 64 MiB: 20 ms → 14). And around a small
  upload a host no longer asks its store twice whether it holds the blob — the probe asked; a stream past 4 MiB is
  still asked for, to be let go of unread — nor asks whether a copy is published before it lays one for an
  attachment just put. Budgets, by measure — the session's buffer and the put ride wherever an engine's blobs do:
  `/blobs` 6.9 → 7.0 KB (6.979 measured, 106 B of it), `/idb` 7.8 → 7.9 (7.878, 103 B), `/memory` 6.1 → 6.2
  (6.190, 98 B), `/testing` 10.15 → 10.25 (10.208, 94 B), `/all` 206.5 → 206.65 (206.622, 131 B), `/sync` 48.75 →
  48.8 (48.759, 33 B).
- **The browser's hasher pauses without a timer (code review №8, P-5).** A stream is named by a SHA-256 in
  JavaScript there, which lets the event loop run every 8 ms of work — through `setTimeout(0)`: a browser clamps a
  nested timer to 4 ms, so a third of a large put's time was spent waiting (149 MiB/s against 237, measured), and
  a hidden tab throttles a timer to a second, where a stream was hashed at 1.8 MiB/s. It pauses by
  `scheduler.yield()` where the platform has it, else by a message to itself (a `MessageChannel`), which nothing
  clamps. Budgets, by measure — the hasher rides in five bundles: `/sync` 48.7 → 48.75 KB (48.727 measured, 55 B
  of it), `/all` 206.45 → 206.5 (206.494, 51 B), `/encryption` 14.7 → 14.75 (14.710, 58 B), `/engines` 13.4 →
  13.45 (13.411, 58 B), `/dump` 9.2 → 9.3 (9.250, 62 B).
- **A signed link costs no HEAD every time it is asked for (code review №8, P-4).** `db.attachments.url()` and a
  peer's `link` asked the store what lies under the digest (`presign.check`, a `HeadObject`) at every call: a
  hundred links were a hundred requests, where a published copy was remembered for five minutes. The S3 store
  remembers what a check FOUND for five minutes too, and forgets it when the keyspace removes the blob;
  `presign.check(digest, { fresh: true })` asks the service whatever is remembered, and a host asks so for a
  peer's word that its bytes went to a URL. A blob another process removed is taken to be there until the five
  minutes are up — a link to it is then the bucket's own 404. Budget, by measure: `/s3` 7.8 → 8.0 KB (7.958
  measured, 172 B of it).
- **A sweep removes blobs a batch at a time (code review №8, SC-6).** `db.attachments.sweep()` removed one blob a
  request — and over a store that publishes copies three, one of them twice: 500 blobs nobody named took 3 s at
  5 ms a request and 11 s at 20. A keyspace may have `removeMany(digests)` now (`Blobs.removeMany`, optional: the
  wrapper hands it on behind its door, the at-rest keyspace too), and a sweep removes a thousand blobs a call
  through it; the S3 store sends `DeleteObjects`, a thousand keys a request, for it and for `remove(path)` — the
  same 500 blobs are one request. A key the service does not remove fails the call with that key and the
  service's word for it. The published copies no register publishes are taken back BEFORE the blobs, from the
  list the sweep took: `removeMany` removes the blobs alone, and a sweep cut between the two leaves a blob nobody
  names, never a copy that outlives its blob. `bench/attachments.js` has the two sweeps side by side. Budgets, by
  measure: `/blobs` 6.8 → 6.9 KB (6.876 measured, 102 B of it), `/attachments` 11.8 → 11.95 (11.902, 112 B),
  `/encryption` 14.65 → 14.7 (14.653, 35 B), `/all` 206.4 → 206.45 (206.436, 44 B); `/s3` stays within its own
  (7.790 of 7.8, 124 B).
- **A sealed attachment is read in two asks of its store, and a small one in one (code review №8, P-3).** A
  stream read of a blob sealed at rest asked the keyspace under it three times — the size, the key off the end,
  the segments — where a plain blob takes one: over a bucket a `HeadObject` and two `GetObject`s for every
  attachment shown. It asks for the segments the range lies in with the 60 bytes after them, whose answer says how
  long the blob is at rest, and then for the key; where the range lies in the blob's last segment — every
  attachment of up to a mebibyte, read whole — those 60 bytes are the key, and the read is one request. The first
  reading is let go of on every way out, and read to its end where its segments were, so no connection is closed
  under a read. Budgets, by measure, for this and the two entries of S-6 and M-4: `/encryption` 13.85 → 14.65 KB
  (14.619 measured, 814 B of it), `/all` 204.7 → 205.4 (205.382, 712 B), and — `gone` moved to the bounds every
  keyspace shares — `/sync` 47.8 → 47.85 (47.829, 66 B), `/attachments` 11.5 → 11.55 (11.502, 58 B).
- **A peer is sent three uploads at once, the smaller first (code review №8, SC-4).** Uploads went one at a time
  a peer, in the order noted: a kilobyte landed only once the 512 MiB noted before it had, and every attachment
  cost its two round trips alone on the link. A pass asks this node's store the size of what may go, and sends
  three at a time in the order of the sizes. A host that carries fewer for one peer (`limits.blobsPerPeer`) answers
  503 `BUSY` to what set out together — no failure, no `error` event: the dialer sends that peer one at a time
  until it is greeted anew. Budgets, by measure: `/sync` 46.15 → 46.45 KB (46.432 measured, 291 B of it), `/all`
  203.15 → 203.4 (203.369, 276 B).
- **A blob's transfers are a zone of their own, `src/sync/blobs/` (code review №8, M-7).** The dialing side —
  what a node owes its hosts and what it fetches from them — is `BlobTransfers` (`transfers.js`), which the manager
  lends its peers and keeps three delegates of (`fetchBlob`, `fetchBytes`, `blobLink`); the host's two procedures,
  `blob` and `blobPut`, are `host.js`; the upload queue and the direct transfers moved in beside them (`uploads.js`,
  `direct.js`, `direct-body.js` and its browser half — `package.json#browser` follows). Cut out of `manager.js`,
  `hosting.js` and `reads.js` as they were: no behaviour changed and no name of the public API moved. The dialer's
  option reader is `dialerDirect` and the unit's `unitDirect` (both were `normalizeDirect`). The rules of the
  transfers left `src/sync/CLAUDE.md`, which stood at its 300 lines, for the zone's own note. The move costs two
  modules' wrappers and a class's constructor: the `/sync` budget goes 42.65 → 43.1 KB (43.073 measured, 454 B of
  it) and `/all` 199.6 → 200 KB (199.985 measured, 424 B).
- **The memory engine's blobs are heads and parts: a blob passes it in pieces.** `memoryEngine()`'s blobs store has
  the stream members (parts of 1 MiB under an id of their own, `maxBytes` 5 GiB through a session; a whole `get` and
  `put` stay within 64 MiB), over the shared `chunkedBlobs`. A blob is never written over: a `put` of a digest the
  store holds leaves it as it is, so a reader never has a blob rewritten under it — to replace what a digest holds,
  remove it first (the reference says so of every store; two tests that planted other bytes with a second `put`
  remove first now). Budgets, by measure: `/memory` 4.3 → 5.9 KB (5.887; 1 649 B, after the stream view was left
  out of an engine's bundle), `/all` 189.9 → 191.35 (191.348), `testing` 8.05 → 9.6 (9.573).
- **The IndexedDB engine's blobs are heads and parts too**, in an eighth object store: `blobs` `[p, digest]` holds a
  head and `blobParts` `[p, id, n]` the bytes, a mebibyte a row. The database's version stays 1: nothing is
  published, and a development database made before this is deleted, not upgraded. Budget, by measure: `/idb` 6 →
  7.6 KB (7.572; 1 636 B).
- **The SQLite engine's blobs are heads and parts as well**, in a ninth table: `blobs (p, digest)` holds a head and
  `blob_parts (p, id, n)` the bytes, a mebibyte a row. `blob_parts` is the one table with rowids — measured, 64 MiB
  of parts are read in 12 ms from it against 53 ms `WITHOUT ROWID`, and written a third faster. A file made before
  this is deleted, not upgraded.
- **An upload is held whole by neither end, and a stream that broke is told apart from bytes that are wrong.**
  Over a binary stream a dialer reads its blobs store a part at a time and a host writes the pieces into a session
  of its store as they arrive (`keep`), each read only when the one before it was stored — a slow store holds the
  dialer back. `syncom/blobPut`'s probe now says the `size`, so a host refuses an upload past what it takes before a
  byte crosses, and what it takes is the lower of `limits.bytesPerBlob` and its store's own cap: 64 MiB where the
  unit says nothing (a store that takes gigabytes does not open a host to them unasked), the store's cap under
  `bytesPerBlob: Infinity`. A host answers by what became of the stream: 400 `BAD_BLOB`/`BLOB_MISMATCH` for bytes
  that are wrong — final — and the new 503 `STREAM_STALLED` (the transport failed the stream: wrpc's 408 and 413)
  and 503 `STORE_FAILED` (the host's store failed), which the dialer tries again with its next push and the host
  logs as `sync.blobPut.failed`, not as a refusal. Before, a store that failed under an upload was an uncaught
  error of the call. `MemoryLink`'s streams fail as wrpc 3.1's do — 400 past the announced size or short of it,
  499 let go of by the sender, 503 the socket gone — and the new `failStream` option breaks one on purpose (408,
  413). A download is still read whole; that follows. Budgets, by measure: `/sync` 35.85 → 38.3 KB (38.255; 2 472
  B: the checked stream writer, the stream view, SHA-256 in pieces, the answers), `/all` 191.45 → 193.55 (193.541),
  `testing` 9.6 → 9.95 (9.907).
- **A download is held whole by neither end, and `sync.fetchBlob` fetches into the store.** A host serves a blob from
  its store's read, a part at a time, and `fetchBlob(digest, { id, name })` writes the stream into a session of this
  node's blobs store, committed only if it is the digest's. **It now resolves to `{ size, via }`** — the blob's
  bytes and the url of the peer they came from — not to the bytes: the new `sync.fetchBytes()` is the whole fetch,
  and what `db.attachments.get()` asks. One transfer serves everyone who asks for a digest meanwhile. A stream that
  broke on its way is the next peer's turn and no longer counted as a mismatch; a blob larger than this node's
  store takes is `ALX_ERR_BLOB_TOO_LARGE` and a failure of its store is thrown as it is, no other peer asked. Over a
  connection without a stream a host answers at most 4 MiB inline, as base64, and 413 `NEEDS_STREAM` past it (it
  answered whatever the transport's message limit let through). Budgets, by measure: `/sync` 38.3 → 38.8 KB
  (38.781), `/all` 193.55 → 194.05 (194.042).
- **The bytes go up beside the pushes, and a transfer tells its progress.** An upload ran on its peer's push chain,
  so every op to that peer waited behind the bytes; it runs on a chain of its own now, one pass at a time a peer.
  `awaitInSync()` still waits for the bytes and `peers()[i].pending` counts them. The sync manager's new `transfer`
  event says how far a blob is on its way — `{ direction: 'upload' | 'download', url, digest, id, attachment, bytes,
  size }`, once a mebibyte at most and once more at the end — and costs nothing while nobody listens. Budgets, by
  measure: `/sync` 38.8 → 39.05 KB (39.023), `/all` 194.05 → 194.3 (194.281).
- **Attachments as streams.** `db.attachments.put()` takes bytes that come in pieces — a `Blob` or a `File`, a
  `ReadableStream`, a Node.js `Readable`, an async iterable or an iterable of `Uint8Array`s — and writes them into a
  session of the blobs store as they go by: hashed and counted on the way, compressed on the way where the plugin
  compresses, held whole nowhere, as large as the store takes for one blob (`ALX_ERR_BLOB_TOO_LARGE` past it). Bytes
  in hand are put whole as before, 64 MiB at most. `{ onProgress }` is told once a mebibyte at most and at the end,
  `{ signal }` stops a stream at its next chunk, and a put that did not finish keeps nothing and names nothing; a
  put for a record that is not there is refused before a byte is read or stored (it stored the blob first). The
  new `db.attachments.stream(id, name, { fetch, start, end, signal })` reads an attachment a chunk at a time, whole
  or by a range of its own bytes, fetching what this node lacks into its store in pieces (`sync.fetchBlob`) and
  holding the bytes to the register as they go by; `get()` takes a `signal` for its wait on a fetch and refuses an
  attachment past 64 MiB by its register's length (`ALX_ERR_BLOB_TOO_LARGE`: `stream()` reads it). **A register's
  `length` is no cap any more:** one that names more than 64 MiB was `ALX_ERR_ATTACHMENT_INVALID` — and unmarked by
  a sweep. **`prepare()` is `store()`**, which keeps the bytes (in `blobs`, a handle the caller may name) and
  answers `{ entry, field, stored }` — not the stored bytes; a follower tab of `/shared` stores a stream into the
  shared store itself and sends the leader the register alone, and has `stream()` too. A stream put is in flight
  for a sweep from the moment its digest is known, before its blob shows (`keep`'s new `before`), and `sweep()`
  ends by collecting the write sessions nobody finished (`sessions` in `attachments.sweep`). Budgets, by measure:
  `/attachments` 6 → 9.05 KB (9.041; 3 142 B: the checked stream writer and the stream view of a keyspace about
  1.55 KB, SHA-256 of bytes in pieces 0.95 KB, the pieces' side — counted, compressed, inflated, sliced — and the
  API about 0.6 KB); `/sync` (39.039) and `/all` (194.300, at its line) within theirs.
- **`copyEngine` copies a blob as a stream.** Where both engines' blobs stream, a blob's read is written into a
  session of the target a chunk at a time — held whole by neither engine, as large as the target takes — counted
  against the size the read said and committed only if it is that many bytes (`ALX_ERR_BLOB_MISMATCH`, `reason:
  'length'`; the session aborted, the copy taken away). The leases are checked at every chunk. Where either side
  keeps a blob whole it is read and put whole, as before. The bytes are not hashed again. Budgets, by measure:
  `/engines` 12.15 → 12.3 KB (12.288; 179 B), `/encryption` 11.05 → 11.2 (11.169; 160 B) and `/dump` 8 → 8.15
  (8.117; 170 B), which carry the copy, and `/all` 194.3 → 194.5 (194.461; 165 B).
- **The S3 store streams: a blob up to 5 GiB, as a multipart upload and a ranged read.** `s3Blobs()`'s keyspace has
  the stream members. A write session sends a stream a part at a time — `partSize` bytes (8 MiB by default, S3's
  5 MiB at least), `concurrency` parts on their way at once (4): a chunk is taken at once while a slot is free, so a
  hub's reader is not kept waiting for the bucket a part at a time — as a multipart upload that shows nothing until
  it is completed: at the blob's own key where the digest is known (a peer's upload), under
  `<prefix>uploads/<path>/` and copied under its digest where it is known only at the end (a local put of a
  stream). A stream that never fills a part is one `PutObject`. A read is one `GetObject`, ranged where a range
  was asked, its body handed on as it comes and let go of where the reader stops. `collect()` — and so
  `db.attachments.sweep()` — aborts the uploads nobody finished once they are a day old and removes what they left;
  `remove(path)` takes a path's uploads with it. New options `maxBytes` (5 GiB by default and at most), `partSize`
  and `concurrency`. **`sdk` now needs eleven command classes** — the five, and `CreateMultipartUploadCommand`,
  `UploadPartCommand`, `CompleteMultipartUploadCommand`, `AbortMultipartUploadCommand`,
  `ListMultipartUploadsCommand`, `CopyObjectCommand` — and the client's policy `s3:AbortMultipartUpload` on
  `blobs/*` and `uploads/*` and `s3:ListBucketMultipartUploads` on the bucket. Held to a real S3 API through the
  real SDK (the stream contract, a multipart upload both ways, ranges, the upload list, `collect` by the service's
  clock). Budget, by measure: `/s3` 3.25 → 5.8 KB (5.764; 2 578 B).
- **A blob at rest is sealed in segments, and `atRest()` streams.** Under `atRest()` — over an engine, or over a
  blobs store of its own — a blob was one AES-GCM ciphertext of the whole (iv ‖ ciphertext, 28 bytes longer), so
  the wrapper took 64 MiB and held it whole. It is now `segment ‖ … ‖ the last segment ‖ the blob's key, sealed`:
  every blob has a key of its own, each mebibyte is sealed under it with a nonce that says where the segment
  stands and whether it is the last, and the key follows the segments, sealed under the wrapper's key at the
  blob's place — at the end, because a stream's digest is known only once its last byte went. A blob of `n` bytes
  is `n + 16 × max(1, ⌈n / 1 MiB⌉) + 60` bytes at rest (an engine's store takes 1 084 bytes over the 64 MiB of a
  whole blob, where it took 28). Where the keyspace under the wrapper streams, the sealed one does: a session
  seals a stream as it is written, a read asks for the key and for the segments its range lies in and no others,
  a blob cut, reordered or moved is `ALX_ERR_DECRYPT_FAILED` where the read reaches it — so a sealed database
  takes a stream put, serves `stream()` by a range, sends a multipart upload of ciphertext into S3
  (`atRest(s3Blobs(…))`) and rotates its key by a copy that holds no blob whole. A cipher handed to the engine
  wrapper by hand needs `sealBytes`/`openBytes`: one of text alone sealed a blob as base64 text and is refused.
  Budgets, by measure: `/encryption` 11.2 → 12.7 KB (12.680; 1 547 B), `/all` 194.5 → 195.75 (195.715; 1 284 B).
- **The S3 store signs URLs where it is given a presigner.** `s3Blobs({ presigner })` takes `getSignedUrl` of
  `@aws-sdk/s3-request-presigner` — the application's, as the client is — and its keyspace then has `presign`:
  `put(digest, { length, expiresIn })` (a URL for one upload of exactly those bytes, with the headers the uploader
  sends), `get(digest, { expiresIn, type, encoding, disposition })` and `check(digest)` (the size and the SHA-256
  of what was uploaded). The upload is held to its body by signed HEADERS: the presigner moves a checksum into the
  query by default, where a service takes any bytes (a PUT of other bytes answered 200 against a real S3 API), so
  the store tells it not to and refuses a URL that came back signed without the length or the checksum.
  `blobsEngine` hands `presign` on behind its door; `atRest(store)` does not. Nothing uses it yet: the host and
  the dialer follow. devDependency `@aws-sdk/s3-request-presigner`, for the tests and the types alone. Budgets, by
  measure: `/s3` 5.8 → 6.7 KB (6.654; 912 B), `/blobs` 5.45 → 5.55 (5.549; 110 B).
- **A blob comes down by a URL its host signed.** `createDatabase({ sync: { direct } })` — `true`, or `{ get, put,
  fetch, origins, timeout }` — makes a dialer ask `syncom/blob` with `direct: true`, and `unit({ direct })` —
  `true`, or `{ get, put, expires, maxExpires }`, over a blobs store that signs (`s3Blobs({ presigner })`; a
  `TypeError` over one that does not) — makes a host answer `{ digest, size, url, expires }` in place of the
  bytes: the dialer fetches the URL itself, and the bytes pass through no host. Off by default on both sides. The
  host answers through the same door as the bytes and serves them as before to a peer that asked for no URL, or
  where its store cannot sign. The dialer takes a URL only as the answer to a call that asked for one, asks it
  only where it is `https:` or of an origin named, follows it nowhere, sends no cookies, gives up once no byte
  moves, and counts and hashes what comes back like any other download; a URL that does not give the bytes is
  `sync.direct.failed`, the same host is asked for the bytes over the link, and for no URL until its next hello.
  The `transfer` event says `via: 'link' | 'direct'`. An upload by URL follows. Budgets, by measure: `/sync` 39.05
  → 40.95 KB (40.938; 1 945 B), `/all` 195.75 → 197.65 (197.605; 1 936 B).
- **`copyEngine()` hashes every blob it copies.** A blob is committed in the target only where its bytes are its
  digest's — hashed chunk by chunk where both engines stream, whole where one keeps a blob whole — and a blob that
  is not fails the copy (`ALX_ERR_BLOB_MISMATCH`, `reason: 'digest'`), which is taken away: bytes that rotted in the
  source do not become the target's. It was a count of the bytes alone. `rotateAtRest()` and
  `migrateStorage({ mode: 'copy' })` copy the same way. `blobs: 'carry'` (on `copyEngine` and `migrateStorage`)
  copies the bytes as they are, for an engine copied from under its `atRest()` wrapper, whose blobs are ciphertext
  under a plain digest; through the wrapper on both sides nothing needs saying. Budgets, by measure — the price of
  a SHA-256 of bytes in pieces in each bundle that carries the copy: `/engines` 12.3 → 13.35 KB (13.305; 1 039 B),
  `/encryption` 12.7 → 13.7 (13.697; 1 042 B), `/dump` 8.15 → 9.15 (9.143; 1 050 B), `/all` 199.3 → 199.45
  (199.446; 163 B).
- **Docs: public attachments on the S3 page.** "Make an attachment public": `publicUrl` and the mark, the bucket
  policy that opens `public/` alone, a CDN in front, taking a publication back (and why that is close to
  irreversible), the server's own rule; `docs/examples/attachments-s3-public.mjs` runs it against an S3 API where
  `S3_BUCKET` is set and through the SDK in memory otherwise. SECURITY.md names published copies in scope and
  what a public URL is by design out of it.
- **Public attachments.** `db.attachments.put(…, { access: 'public' })`, `publish(id, name)` and
  `unpublish(id, name)` write the mark `access: 'public'` on the register (replicated). Over a store that publishes
  (`s3Blobs({ publicUrl })`) an attachment is public by the store's `publicAccess` — every one, or those marked —
  or by a host's own rule, `unit({ direct: { isPublic } })`, which has the last word; for a public attachment
  `url()` answers `{ url, expires: null, public: true }`, the published copy's URL, on the node that publishes and
  on a node that dials it. The copy is laid at a local put or publish, by a host for what it takes of a peer, and
  at the first link that finds none, so a copy that could not be laid fails no write and no upload
  (`attachments.publish.failed`, `sync.blob.publish.failed`). `sweep()` takes back every copy no live register
  publishes (`unpublished`; `sweep({ isPublic })` for a host with a rule of its own) — until then its URL is read
  by whoever has it. A host whose store publishes and signs nothing answers public links alone. In tabs the three
  go through one `attachment` procedure of the leader (it replaces `blobUrl`, which was not released). Budgets, by
  measure: `/sync` 42.3 → 42.65 KB (42.630; 374 B), `/all` 199 → 199.3 (199.287; 329 B), `/attachments` 9.55 → 10.1
  (10.054; 557 B), `/shared` 9.3 → 9.35 (9.343; 60 B).
- **The S3 store publishes a blob as a copy of its own.** `s3Blobs({ publicUrl })` gives the keyspace
  `publication`: `publish(digest, { type, encoding })` copies the blob to `<prefix>public/<path>/<digest>` — in the
  store's bucket, or in `publicBucket` — with its metadata replaced, so the copy says its type (where a browser may
  show it: a raster image, audio, video, a type of `publicTypes`; bytes to download otherwise), its encoding and a
  year of immutable cache, and `url(digest)` is where a reader fetches it with no signature. The blob's own object
  stays a private octet-stream: the one prefix an operator opens is `public/`, and turning the option on opens
  nothing a database already keeps. `unpublish`, `published` (remembered five minutes) and `list` complete it; a
  blob that is removed takes its copy with it, and so does a path. `publicAccess: 'all' | 'marked'` is the
  keyspace's `publication.access`. `blobsEngine()` hands the member on behind its door. Held to a real S3 API,
  with a policy that opens `public/` alone. Budgets, by measure: `/s3` 6.7 → 7.8 KB (7.771; 1 162 B), `/blobs`
  5.55 → 5.75 (5.740; 196 B).
- **Docs: direct transfers and links on the S3 page.** "Send the bytes straight to the bucket" (the presigner,
  `unit({ direct })`, `sync.direct`, the fallback to the connection, the bucket's CORS rule), "Hand out a link to an
  attachment" (`url()`, what a browser is let show), the permissions a signed URL needs (none of its own) and what
  it does not promise; `docs/examples/attachments-s3-direct.mjs` runs it through the real SDK and presigner
  against an S3 API where `S3_BUCKET` is set, and through the SDK in memory otherwise — whose `fetch` now answers
  the URLs its presigner signs. SECURITY.md names signed URLs in scope, and what one is by design out of it.
- **`db.attachments.url()`: a link to an attachment for a reader.** `{ url, expires, public }`, or null where the
  record names none: a URL to hand to an `<img>`, a player or a download, good for `expires` seconds. It moves no
  byte. The node's own blobs store signs it where it signs URLs and holds the blob (`s3Blobs({ presigner })`, a
  read-only database included: 60 seconds by default, a week at most); otherwise a host this node dials does
  (`sync.blobLink()`, `syncom/blob` with `link: true`) — only for a peer that may read the blob, only under
  `unit({ direct })`, for the time asked within its `direct.maxExpires` (403 `NO_LINKS`, 400 `BAD_EXPIRES`, 503
  `SIGN_FAILED`); in a follower tab the leader gets it (its `attachment` procedure). Nobody signs: the new
  `ALX_ERR_BLOB_URL_UNAVAILABLE`. The response says the register's type and the encoding of a compressed attachment,
  with two things a register does not decide: a type that is no media type is answered as
  `application/octet-stream`, and anything but a raster image, audio or video is a download, never shown in the
  page that links to it. A URL a host answered is handed on only where it is `https:` or of an origin of
  `sync.direct.origins`. Nothing checks the bytes behind a link, and it cannot be taken back before it ends.
  Budgets, by measure: `/sync` 41.5 → 42.3 KB (42.265; 807 B), `/all` 198.15 → 199 (198.966; 848 B), `/attachments`
  9.05 → 9.55 (9.510; 478 B), `/shared` 9.25 → 9.3 (9.284; 45 B).
- **A blob goes up to a URL its host signed, and the host checks that it did.** Under `sync.direct` a dialer's
  `syncom/blobPut` probe says `direct: true`; a host under `unit({ direct })` answers `put: { url, method, headers,
  expires }` — signed by its store for exactly the size said and the digest's bytes, after the door of every
  upload — and the dialer sends the bytes there with the platform's `fetch` and says `done: true`. That word is
  not believed: the host asks its store what lies under the digest. Nothing is 409 `NOT_UPLOADED`, and the bytes
  come over the link; bytes that are not the digest's, by the store's own SHA-256 or read back and hashed, are
  removed and refused (400 `BLOB_MISMATCH`); the digest's are taken (`have: true`) and sent on by a hub. Only bytes
  proven wrong are removed. A URL that does not take the bytes is `sync.direct.failed`: the same pass sends them
  over the link — no upload fails for it — and that host is asked for no URL until its next hello. In Node.js the
  body is a stream with its length said; in a browser a Blob, and a blob past 64 MiB goes as a stream of the
  link's. Held to a real S3 API end to end: an upload and a download through the bucket, over a link that carries
  no bytes. Budgets, by measure: `/sync` 40.95 → 41.5 KB (41.477; 551 B), `/all` 197.65 → 198.15 (198.138; 545 B).
- **A store of its own and a read-only database stream too.** `blobsEngine(engine, store)` hands on the stream
  members of a store whose keyspace has them, behind the same door (a key, a range, a chunk and a session's digest
  checked before the store sees them; the cap is the store's own `maxBytes`), and `memoryBlobs()` streams. A
  database opened `readOnly` reads a blob whole or in pieces and refuses a session and a collect
  (`ALX_ERR_READ_ONLY`). Budgets, by measure: the main entry 81.5 → 81.55 KB (81.547; 73 B, `readonly.js`), `/all`
  191.35 → 191.45 (191.418), `/blobs` 2.65 → 5.45 (5.441: about 950 B the door's stream members, about 1 850 B the
  store in memory over heads and parts).
- **The MongoDB engine's blobs are heads and parts over two collections.** `blobs` `[p, digest]` holds a head and
  the new `blobParts` `[p, id, n]` the bytes, 4 MiB a document (15 before, under the digest). The head is laid with
  `$setOnInsert`, never over another, and two writers laying one digest's head at once are one of them answered
  "it is there", not a lost lease. Measured against a server, 60 MiB a part a round trip: 4 MiB parts write in 506
  ms and read in 179, 15 MiB in 479 and 165, 1 MiB in 604 and 192 — a quarter of the memory in hand for 6% of the
  time. A database made before this is dropped, not migrated.
- **`src/` follows the conventions of alexiskills 1.1, with no change of behaviour.** Strict comparisons only
  (`== null` became `x === undefined || x === null` at its 10 sites; esbuild folds the pair back); a call followed by
  a bare `return` is `return void call()` (31); no array destructuring (164 sites read by index, 81 of them in
  `for…of`); every `let` starts with a value of its kind (88); a template literal where `String()` met no symbol;
  `function` declarations are expressions (5); no nested ternaries (48) and no block deeper than 4 (53), through
  helpers at module level on the hot path; and the `suspicious` lint rules (shadowed names, sorts in a statement of
  their own, functions moved out of their scope). The undo manager's two listeners are closures made at its start,
  no longer arrow fields. `delete` stays only on dictionaries and on data whose missing key means something.
- **`removeCollection(name)` leaves `db.<name>` undefined and unlisted** rather than deleting it from the instance;
  `addCollections()` takes the name again.
- **The bundles grew with it**: the main entry 78.7 → 79.8 KB min+gzip, `/all` 184.6 → 186.6 KB, a block 0.1 to
  0.3 KB; the TypeError family lives in `src/argument-errors.js`, so a subpath that throws nothing else stays small
  (`order`, `store`, the connectors' adapters). Each budget was raised by name in `scripts/size.js`.

- **The shared log relays by log position, and its failures are told (review №7, E2).** The relay's watermark
  (`sync.shared().appended`) is the last position of the hub's log every op at or below which is in the topic —
  moved by whole runs of positions appended or read from the topic, never by `lastEventId`, which ran ahead of ops
  still landing and lost a batch that failed behind one that landed; every op is offered with its position (the
  `change` event's third argument carries `seq`), every start recovers what the log holds above the watermark (a stop
  with ops waiting loses none), a watermark the log compacted past is told once (`lost`) and moved to the floor, and
  `stop()` waits `sharedLog.stopWait` (5 s) for an append in flight, then lets go. A writing hub's snapshot carries
  the vector its reads reflect and its marker is appended behind every op offered (503 `SHARED_LOG` with
  `detail: 'behind'` while the relay recovers); a read-only hub serves no snapshot (403 `READ_ONLY`: a fresh client
  lands on a hub that writes). `mongoSharedLog` tells a hole (`{ id, value: null, headers: { hole: '1' } }`;
  `ALX_ERR_SHARED_LOG_FAILED` `hole` on the hub, `sync.shared().holes`) instead of passing a late appender's number in
  silence — a failed insert leaves a tombstone, an insert slower than `gapTimeout` takes a fresh number — reads the
  head once per page, polls no more under a live change stream, trims the topics `retention.topics` names alone
  (the writer trims the inbox past its cursor through `trimBefore(topic, id)`). Every `changes` feed of a hub is
  served from its consumer's one read of the topic (a ring of the entries passed last). An entry the engine refuses
  is tried again, backed off (`ALX_ERR_SHARED_LOG_FAILED` `apply`, `sync.shared().retrying`); only a rule's refusal — a hook
  that throws — leaves the topic `stuck`.
- **The host's rules close their gaps (review №7, E3).** A refused op's revert brings back the fields the op
  touched — through the kinds' patches, a counter by an inc, a set by a remove, a text by a splice — so what the
  host accepted since stands (`refused[]` carries the op's `actor`, `ALX_ERR_WRITE_REFUSED` says `touched`; a sealed record
  at the host is skipped before the rule is asked). `createDatabase({ sync: { authorizeWrite } })` is every unit's
  rule and the writer's over the shared log's inbox; a follower verifies a push before it forwards it, holds its
  shadow to what the topic shows, and reads the writer's `dropped` entries. `unit({ query })` takes `true` or
  `{ regex: false | 'safe' | true }` — a `$regex` from the wire is 400 `REGEX` unless the unit takes them (`'safe'`:
  no nested quantifier, backreference or lookaround) — and a scoped `query`/`count` walks the cursor until its
  window is full or `limits.rowsPerQuery` rows were read, the answer saying `capped` (`Infinity` is no cap). A
  session goes with its socket (`sync.sessions()` lists them), a read's hello leaves nothing on the client, and
  revocations are kept in `revoked.json` and appended to the shared log for every hub to fold. Under `prove` the
  rooms and the presence wait for the proof (`PRESENCE_UNPROVEN`). `syncom/blob` names the record and the
  attachment, served under `allow.blob: 'named'` (the default) only where a live record in the peer's scopes names
  the digest — `'any'` keeps the digest as a capability — and `fetchBlob(digest, { id, name })` names it; an op
  flagged `scrubbed` with a payload is scrubbed before it is logged; `beforeSend` rules a hosted `changes` page as it
  rules a push.
- **The awaits are told, `forget()` holds under defer (review №7, E8).** `awaitInSync`/`awaitInitialReplication`
  resolve when a dial fails after they began or the host refuses the feed for good (`peers()[i].terminal`);
  `forget(id)` settles the record's deferred slot and scrubs the log in the same turn of the queue, so a flush lays
  nothing back.
- **Several tabs: the election re-armed, a write applied once, the follower's writers (review №7, E6).** The
  election's one-shot `lead` promise is gone: `onLead(listener)`, `yield()`, `request()` — a promotion that cannot
  open yields the lock and asks again (`ALX_ERR_PROMOTE_FAILED`), `openShared` never resolves with `db: null`, `close()`
  closes the database before it releases the election, a fresh path in heartbeat mode waits the election out. A
  forwarded write is `{ id: '<token>:<n>', args, retry }`: the leader keeps its answers and answers a retry from
  them, a retry a new leader never saw is `ALX_ERR_CALL_UNKNOWN` → `ALX_ERR_LEADER_LOST { maybeApplied: true }`. A follower's
  collection, attachments and local writers are forwarded (`SharedCollection`, `shared.attachments`,
  `shared.local`; `insert` answers the id on either role; `PROCEDURES`, `COLLECTION_WRITERS`); `serve()` is
  `'session'` by default; `election: { follower: true }` never leads (the SharedWorker recipe: the worker leads);
  followers run over `shared` engines — never SQLite; the log events are `tabs.*`.
- **Blobs: a digest at every door, bytes as the register says, the stores' promises, `sweep()` (review №7, E7).**
  `src/blobs/door.js` holds the one cap (`MAX_BLOB_BYTES`, `ALX_ERR_BLOB_TOO_LARGE`) and the one check (`isDigest`): every
  engine's blobs store refuses a key that is no digest, a register is believed only as far as it is one
  (`ALX_ERR_ATTACHMENT_INVALID`), the bytes read are what the register says or `ALX_ERR_BLOB_MISMATCH` (an inflating stops at the
  register's length), a fetched blob is kept once (`sync.blob.keep.failed` where the store refuses). SQLite's
  `remove(path)` sweeps the blobs, `copyEngine` refuses a target without blobs while the source holds some
  (`ALX_ERR_BLOBS_UNSUPPORTED`), MongoDB blobs are chunked at 15 MiB, `quota()` asks the engine (`estimate()`),
  `isQuotaError` sees `SQLITE_FULL` and looks through `cause`. At rest a blob is iv ‖ ciphertext bytes — the
  cap is the plain bytes' and a store takes the seal's 28 bytes more (`MAX_STORED_BYTES`), so a blob at the cap is
  stored sealed (the bench found a 64 MiB put refused there);
  `rotateAtRest` takes a backend (`{ fsi, filesEngine }`), fences the source (`moved.json`, `ALX_ERR_MOVED`) and marks a
  copy in flight (`copy.json`). `attachments.sweep({ dryRun, tags })` collects the bytes nothing names; `put` on a
  sealed record is `ALX_ERR_ENCRYPTED`; `ALX_ERR_BLOB_NOT_FOUND`'s field is `attachment`.
- **The sync blocks, the tabs and the blobs are observed (review №7, E9).** With the telemetry plugin the shared
  log counts its ops (`syncom.shared.ops`: relayed, applied, forwarded, dropped), its entries (`syncom.shared.entries`:
  passed, malformed, hole, failed, retried, stuck) and the lag of a topic entry to its apply (`syncom.shared.lag`); a
  host's refusal says why (`syncom.hello.refused` carries `syncom.reason` beside the code), a revoke is counted by
  where it came from (`syncom.revoke`, `syncom.via`) and is an info line (`sync.revoke`), a thin client's reads are
  counted with their rows (`syncom.reads`, `syncom.reads.rows`), every blob put, read, served or fetched with its
  bytes (`syncom.blobs`, `syncom.blob.bytes`), a sweep is a span (`syncom.attachments.sweep`), and the tabs count
  their calls and their changes of role (`syncom.tabs.calls`, `syncom.tabs.failovers`; `tabs.promoted`,
  `tabs.demoted` info lines); a connector counts its documents and rows by direction and result (`syncom.connector.rows`:
  pulled, applied, pushed, probed, refused, parked, conflict, failed; `stats().probed`) and an agent's tools their calls
  by verb (`syncom.mcp.calls`). `shared.stats()` and `db.attachments.stats()` answer the same counts from memory.
- **The hosting side in three files, one of every helper (review №7, E11).** `src/sync/hosting.js` keeps hello, push, snapshot, the
  feeds, the presence and the unit; `src/sync/rules.js` what they stand on; `src/sync/reads.js` the thin client's
  `query`, `count` and `blob`. `proveMessage` is `src/sync/protocol.js`'s (the dialer and the host signed and verified
  two copies of it); an error crosses a wire of this package — the tabs' channel, the remote engine — through one
  `packError`/`unpackError` of `src/wire-error.js` (`{ name, message, code?, fields }`, a data error's own fields alone,
  never one that would swap a prototype); a `SyncomError`'s fields never clobber its `name`, `code`, `message` or
  `stack` — which is why `ALX_ERR_REPLICATION_FAILED` names its connector as `connector` and `ALX_ERR_PIPELINE_FAILED` its pipeline
  as `pipeline` (both rode as `name` and renamed the error; a test had encoded it).
- **Queries plan by cost over sorted indexes on chunked arrays (review №6, E4).** The catalog's sorted indexes
  stand on `SortedIndex` (src/sorted.js — chunks of 512, the ids and the keys flat; 27 bytes an entry, against an
  object each), a put re-keys only the indexes a changed field belongs to, a load or a collection defined after the
  open builds them once. The planner fits every index and takes the one expected to read the fewest records
  (`explain().estimate`; the indexed equalities it leaves `narrow` the scan before a record is read; a `$in` of a
  few ordered values is scanned value by value), the rows are the index's only where the order's keys reach its end,
  an unordered window over a range is the first rows by id, a page after its edge is sought in the index or by id
  (`stream()` reads each row once, and runs once where no index sorts), a one-sided range holds its kind alone, and
  `count()` over a sorted index entered by a prefix or a range reads no record. A plan and a cached result follow
  `addCollections()`/`removeCollection()`; `addCollections()` indexes the records in pages inside the queue.
- **Tombstones are folded whole (review №6, E1).** `cleanup` moves an old, acknowledged tombstone — its data and its
  whole meta — into the `tombstones` kv namespace in ONE write set with its file's removal; the catalog is derived
  from the records and that namespace, a rebuild reads both, a fold changes no row, and a tombstone's row keeps the
  record's collection and its `deleted` stamp. A late op below the stamp stays moot on a folded
  node as on any other; a pipeline and a dump see a plain delete's collection.
- **Writes made safe (review №6, E2).** A write by query and `ifMatch` go by the record's id — a data field named
  `id` names no other record; `drop()` is `ALX_ERR_READ_ONLY` on a follower or after a lost lease and sweeps under the lock;
  `dropDatabase()` refuses a directory that holds no database; a composite id whose field holds the separator, or is
  not a string, a number or a boolean, is `ALX_ERR_INVALID_ID` (`entity`, `field`), and the fields of a composite id are
  immutable (`ALX_ERR_ID_IMMUTABLE`); `$type` is immutable through `unset`, `$unset`, `$rename` and `modify()`; a named
  `insert()` with `encrypted: true` is `ALX_ERR_EXISTS` like any other (`expect: ABSENT`, inside the queue); `populate()` and a
  `Reference` resolve a record of the declared collection alone; a `delete` change reports the data applied.
- **Bounded, and refused out loud (review №6, E5–E6).** One transaction takes 10 000 rows of a bulk write or matches
  of a write by query (`MAX_BATCH`, a `TypeError` before anything lands); two update operators naming one field are a
  `TypeError`, as MongoDB refuses a conflicting update, and `$rename` takes a register; `collection.remove()` takes
  `{ purge, actor }` and nothing else (`remove({ status: 'old' })` is a `TypeError`, not the collection gone) and pages
  over the records as the call began; a bulk write whose `afterWrite` hook fails after the rows landed keeps its
  verdicts (the failure is the `error` event); a purge's ids are scrubbed together (`log.scrub(ids)`: every file
  holding them rewritten once); a transaction's unique keys and the records' in flight are checked through maps, not
  a scan per op; the query cache is current per collection and holds 10 000 rows at most; a live run delivers a row
  that stayed as the copy it was; `nearest()` takes `k` of at most 1000 and a vector of at most 4096 numbers; a query
  nests 32 levels at most; a collection's events fire on a microtask after the landing and the catalog's subscription
  goes with the last listener; a local write after `close()` is `ALX_ERR_CLOSED`; a cold read verifies its chain block parsed
  and hashed once per batch (10 000 records read in 0.1 s, not 19); a pipeline's replay and rebuild are paged by 500
  with the checkpoint after the last page, and live turns join while one is handled.
- **Observable (review №6, E7).** `stats()` answers `collections`, `advisors`, `tombstones` and the query plugin's
  `{ cache: { entries, rows }, live }`; the blocks record their work — `syncom.query.cache`, `syncom.query.live`,
  `syncom.query.plans`, `syncom.bulk.rows`, `syncom.pipeline.turns`, `syncom.pipeline.lag`,
  `syncom.cleanup.tombstones` and the `syncom.cleanup.sweep` span, `syncom.dump.pages`, `syncom.insert.named`; the
  destructive operations are info lines (`database.drop`, `collection.remove`, `collection.removed`,
  `pipeline.rebuild`); a composite id's `ALX_ERR_INVALID_ID` names its `entity` and `field`, a refused bulk row the id its
  data named.
- **Node 24 or later.** `node:sqlite` needs no flag there (22.13/23.4 unflagged it; the engines' tests run it), so
  `engines.node` says `>=24` and CI runs on 24 and 26 (review №5, G-6). The guide page `/guide/storage` became
  `/guide/database` on the rename: the links that still pointed at it (llms.txt, a versions API comment) follow.
- **The names are RxDB's: `createDatabase()`, `Database`, `Collection`, `Document`.** A storage is a
  database — a directory, a node, a log — and a live record a document, so the classes say so:
  `createDatabase(options)` opens one (`src/database.js`), `db.document(id)` and `collection.document(id)`
  hand out a `Document` (`src/document.js`), `Collection` has a module of its own (`src/collection.js`),
  and the types follow (`Database`, `DatabaseConstructor`, `DatabaseOptions`, `Document<R>`,
  `SyncomDocument`, `Collection<R, I>`). The names before the rename — `open()`, `Storage`, `Record`,
  `record()`, `SyncomRecord`, `StorageConstructor` — are gone: nothing is published, so a rename keeps no
  alias; `StorageOptions`, `StorageEvents` and `StorageStats` keep their names. The guide page is
  `/guide/database`. Importing the `Document` type shadows the DOM's inside that module —
  `SyncomDocument` is the same type under a name that does not.

- **The sequence engine is new: a copy-on-write rope.** Lists and texts stand on a copy-on-write
  B+-tree with two measures (`src/text/rope.js`), an id index from (run, offset) to a run
  (`src/text/ids.js`) and hash tries for the registers and the marks (`src/text/cow.js`); a run's
  name is parsed once per lineage, an op reads every bound before it writes and copies each node
  it touches once. The blocks, their JSON, every reading and every refusal are the old engine's,
  op for op. The B4 editing trace through `applyOp` runs at 273 000 edits a second with every
  version kept; a list op is O(log n) — setAt in a 50 000-element list 2 000 → 154 000 a second —
  its reading made when it is read. The text plugin is 3.4 KB larger.
- **A write is made at once where nothing asynchronous is set up** — no write hook, signature,
  validator, unique key, telemetry, actor function or lens, the record files deferred: appended
  before the call returns, landed and announced as its group is written (74 promises a keystroke
  became about 9). The browser makes it too: an op's header is hashed in JavaScript, at once.
- **The editor binding stands on a text handle.** `createTextBinding` no longer sends one delta at
  a time with `expect`, nor rebases a ALX_ERR_STALE one: the editor's edits are made at once over the
  handle's reading, and every other writer's change reaches the editor as a delta in its
  indices. The adapters are unchanged; a binding takes `window`.
- **`applyDelta()` counts the ops logged**, a keystroke folded into the one before it none.

- **A folder of `src/` is a zone, not only a subpath.** A module lives in the
  folder of what it is about even where the core requires it: the telemetry
  writer contract is `src/telemetry/writer.js`; the wire shape, the protocol
  constants, the link check, the outbound selection and the shared-log
  contract are in `src/sync/`; the validator's projection is
  `src/schema/entity.js`; the Quill delta algebra is `src/text/quill.js`; the
  key pairs, PEM and SHA-256 are `src/crypto/` (a zone with no subpath). The
  root of `src/` holds the core alone. No export, entry point or bundle
  changed.
- **A large text is written in pieces, not whole at every flush.** A list
  or text block of 1 024 runs or more keeps its runs in files of 512 beside
  the record file (`<id>~<n>.json`), by the order the node first named them;
  a flush writes the pieces whose runs read otherwise, the record file, and
  removes what it no longer names. A local insert grows a run of the newest
  piece alone, so a keystroke anywhere — at the start, in the middle — writes
  that piece and no other, through a handle too. A text of 25 000 inserts: a keystroke
  under `defer: 0` 33.2 ms and 3 MB written → 1.35 ms and 242 KB (8 000:
  9.1 → 0.7 ms); under the default window, at 8 000, 231 → 146 µs and
  9.7 → 0.9 KB. A read assembles the block
  whole; `file()` (a tag's copy) hands it whole; a piece gone is
  `ALX_ERR_INTEGRITY`. The kind plugin hook is `pieces(block)`.
- **A push reads what the receiver lacks, not the whole log, and a roll
  writes no index.** The log keeps its retained entries by stream; a push on
  a handshake or a recovery, a branch merge and a host's ALX_ERR_REWOUND proof pick
  from it by a binary search per stream (200 000 ops retained over 1 000
  streams: 18.7 → 0.17 ms a handshake). `index.json` names no segment any
  more — they are what the directory lists, a gap among them is
  `log.segment.missing` — and is written where compaction dropped
  something, not at every roll: with one op a group it was rewritten every
  64 ops and grew with the history (272 KB under `retention: 'all'`).
- **An editor's send no longer compares the whole text.** `applyDelta()`
  resolves to `{ ops, revision }` (it was the op count) and takes
  `revision` beside `expect`: while the field is still at that revision —
  a token per engine block, `revision(id, key)` reads it — the text is not
  compared (it was O(n), the rope flattened, on every send). A field that
  moved past it is compared as before, so `ALX_ERR_STALE` and the rebase are what
  they were. The editor binding sends the revision the last answer handed
  back while its shadow has not moved since: typing alone into a 1 MB text
  costs a send 193 µs instead of 376 µs (100 KB: 81 instead of 96).
- **The sequence engine is five modules, not one file of 2 957 lines, and the
  text plugin four.**
  `src/text/sequence.js` keeps the design and the public names; the code is
  `keys.js` (names, anchors, refusals), `state.js` (the block, hydration,
  every reading), `splice.js` (what an op does, the registers), `marks.js`
  (the marks and their index) and `join.js` (a snapshot's block normalized,
  pruned, joined), layered without a cycle. The text plugin likewise:
  `src/text/text.js` is the plugin object over `kind.js` (what the core
  calls), `diffs.js` (the patches), `methods.js` (the storage methods) and
  `deltas.js` (Quill deltas). Nothing a caller reads changed; the names that
  cross a module are not minified, so `/text` is 1.9 KB larger (31.5 →
  33.4 KB).
- **`migrate()` and `check()` are the schema plugin's, and so is
  `schema.json`.** The facade keeps a stub for each (ALX_ERR_PLUGIN_MISSING
  without the plugin, as before); the code, and the reading and writing of
  the version file, moved to `src/schema/api.js` — the core 0.7 KB lighter
  (50.8 → 50.1 KB), `/schema` 4.9 → 5.9 KB. A plugin's `setup(ctx)` gets
  `hash`, the core's SHA-256; the lent core gets `kindOf`.
- **Nothing reads a shape from before the first publication.** The wire,
  the signed header and the files are version 1 as that publication will
  have them (`PROTOCOL` 1, the header's version `1`, `enc1:` bound to its
  file name), and the readers of the shapes before it are gone: a log file
  without a hash is unreadable (`checksum`), an `index.json` with a field
  missing is no index (a new epoch, as for an unreadable one), an unbound
  `enc1:` ciphertext is `ALX_ERR_DECRYPT_FAILED`, and a hello that names no kinds
  holds none (a dialer that runs a kind does not bootstrap from it).

- **A tree move costs one step, not the tree.** Every op of a tree field
  folded every move again (a sort, the cycle walks), rendered both readings
  whole and diffed them: a move cost 2 ms at 2 000 nodes and 52 ms at
  32 000, and an 8 000-node outline built in one transaction took 44 s.
  The fold is kept per block and handed to the block an op derives from
  it: a move newest in the fold is one step, an older one undoes the newer
  moves and does them again (Kleppmann et al.'s undo–do–redo), the reading
  is path-copied and the change report comes from what the move changed —
  the same reading and report, op for op, as the full fold (a seeded
  differential test against it). A local move at 2 000 / 8 000 / 32 000
  nodes: 78 / 96 / 133 µs; the 8 000-node outline 0.25 s. The block's JSON
  is unchanged. Budgets: `/tree` 9 KB, `/all` 113.5 KB.
- **A ProseMirror keystroke costs where it is, not the document.** Every
  local edit read both documents whole and diffed them; typing, a cut or
  inline content pasted inside one textblock is now sent from its steps,
  the field index of a position summed from block sizes kept per node. A
  keystroke in 100 / 1 000 / 5 000 paragraphs: 0.27 / 2.7 / 15 ms →
  0.018 / 0.026 / 0.055 ms. Anything else is still diffed.
- **One delta algebra.** The text plugin's `toDelta` and the editor
  binding each had their own Quill-form `compose` — with different edge
  rules — and both compared a style by its JSON, so `{ bold, italic }` and
  `{ italic, bold }` stayed two ops. Both stand on `src/text/quill.js` now, which
  compares a style whatever its key order; a property test holds the laws.
- **A hub's vector is no longer copied per page.** Applying a peer's page
  copied the whole version vector (a key per client and scope — thousands
  on a hub), so did every log group (for a rollback it rarely needed), the
  host's push answer and the dialer's merge of it. A page now reads seqs
  key by key over what it moved, a group records only the keys it moves,
  and the answers merge in place: one peer's one-op page on a hub holding
  20 000 streams went from 9.6 ms to 153 µs.
- **A snapshot record is normalized once, not three times.** Joining one
  read its meta for the skew check, again for the clock and again for the
  join, hydrating its blocks each time; a peer's merge op twice. A meta its
  holder will not change (`settleMeta`) is now normalized once per object:
  joining 400 records of 2 000-character texts took 840 ms, now 550.
- **A write no longer reads its record for a scope nobody asked for.**
  Every local write merged the record with its data and composed it —
  twice — to ask a scope function, even with no `sync.scope` given; now the
  record is read only where one is, and composed once.
- **A large set no longer slows down every op of its record.** Every op
  copied every set of its record whole, walked it for the newest stamp and
  listed its keys for a kind check, and an add or a remove sorted and parsed
  the whole set again. A set field is now shared between versions until an
  op writes it, the newest stamp is carried from op to op along a record a
  write path reads (a fold no one stamps after carries nothing, so a plain
  register op costs what it did), a set's emptiness is remembered, and an add
  or a remove moves the reading by the elements it names. On a record holding 20 000 elements: a register write 5.4 ms →
  71 µs, an add 20 → 3.6 ms, a remove 19.4 → 3.1 ms (what is left is the one
  copy of the set the op writes).
- **A host refuses a push past 10 000 ops unless told otherwise.** With no
  `limits`, a peer could push a page of any length; `opsPerPush` now
  defaults to 10 000 (twenty pages of a dialer's default size), checked on
  the length before anything is read — `limits: { opsPerPush: Infinity }`
  lifts it. The bytes and the rate stay opt-in.
- **A node without a kind's plugin reports its refusals once per page.**
  A core-only hub relaying a text raised an `ALX_ERR_OP_REFUSED` and a warning per
  keystroke; the metric still counts each op (`reason: 'kind'`), and the
  warning and the error come once per page, with `count` and `kinds`. A
  bootstrap refused for `ALX_ERR_KINDS_MISMATCH` counts in `syncom.bootstraps` as
  `refused`.
- **Lost data is logged at `error`.** `log.segment.unreadable`,
  `log.open.unreadable`, `storage.unpersisted` and `tags.unreadable` were
  warnings, like a peer's refused op; they are errors now, and
  `log.open.torn` — a last line whose append was never acknowledged, so
  nothing answered is lost — is `info`. `storage.unpersisted` names the
  first 32 ids and says how many (`count`), not every id of a batch. The
  telemetry page's level column is checked against the code.
- **Marked texts, long lists, long typed runs and a cold record cost what
  the op touches.** A keystroke into a text read every mark (5 000 marks:
  3.4 ms → 31 µs): the marks' anchors are an index in walk order, kept
  across every op that leaves the marks, and pos/vals/marks live in
  persistent maps. `setAt`, `move` and `push` on a list read it whole
  (50 000 elements: 9.2 / 9.5 / 5.0 ms → 100 / 189 / 128 µs): an element's
  index comes from the rope, the reading is derived from the one before. A
  body grows by `SEG_MAX` (2 048) slots at most, so a read inside a long
  typed run no longer flattens it (200 000 characters: 7.3 → 1.4 MB held).
  A block read from a file is hydrated once (first op on a 1.75 MB record:
  322 → 153 ms). The block's JSON is unchanged. Budgets: `/all` 107 KB,
  `/text` 31.5 KB.
- **More than eight storages in a process no longer reopen their log files.**
  The `node:fs` backend held eight append descriptors for the whole process;
  a ninth log appending made them take turns opening and closing their files
  (about fifteen times the cost of a held write). It holds one per directory
  — a log appends to its newest journal alone — and 64 in all.
- **An undo manager no longer costs the record on every keystroke.** The
  `commit` event copied the record before and after every local write, and
  scanned a text for its embed slots, though an undo step keeps only its
  first `before` and its last `after`. The copies are taken at their first
  read now and the manager keeps the events, copying when it takes a step
  back: 1 027 → 76 µs per keystroke into a 400 KB text with an undo manager
  listening.
- **Marking writes applied no longer walks every open group.** The log kept
  the groups waiting for their records in a map it walked from the oldest on
  every mark, once per written position: a deferred flush of a busy window
  cost positions × groups. They are a sorted array searched by halves now —
  8 192 marks over interleaved records, 49 ms → 2.7 ms.
- **A searchable text is no longer re-indexed on every keystroke.** The
  catalog handed the text index the whole joined text of a record at every
  write; it keeps the last word per record now and hands it over when a
  `$text` query asks — 2.5 ms → 78 µs per keystroke in a 40 KB searchable
  text. A write that leaves a record's catalog row as it was (a field the
  catalog does not hold) posts nothing, saves nothing, and does not run a
  watch the catalog covers.
- **A live `Document` no longer copies the whole record on every write.** It
  took a JSON copy of the record, walked it for references and redefined its
  accessors on every change — a 200 KB text made each keystroke of another
  field cost the text. It lays the fields the write changed over what it
  holds now (a path, a lens or a read hook still take the whole reading):
  275 → 58 µs per write of a record with a 200 KB text, under the default
  window.
- **A delete no longer re-hints the whole text.** The change report of a
  splice read the stretches it cut from the block before it — after the
  splice had made the new block the head of the rope's lineage, so the old
  block was a fork, and the rope re-hinted every item of it, O(n), on every
  delete: two thirds of an editing trace's time. The cut is read while the
  old block is still the head now. The automerge-perf trace replays at
  35 600 keystrokes/s in memory (12 700 before), 25 600 with `/all`
  (11 000).
- **`src/` is written in loops.** No array method that takes a callback
  (`map`, `filter`, `find`, `some`, `every`, `flatMap`, `forEach`, `reduce`…)
  and no `Array.from` is left in the published code; `pnpm lint` refuses them
  in `src/**` (`no-restricted-properties`). Walks that ran twice run once (a
  set's added and removed elements, a transaction's ops, positions and
  signatures, a version's applied entries, purges and merges, a scrub's
  segments), membership tests inside loops are `Set`s, and a few searches
  became indexes: a list block's elements by key, a tree block's members, the
  hydration of a run's children, the cuts and extensions a join collects, a
  rope leaf's item index, the move list of a tree node (a binary search where
  it was a sort). The bundles grow with it: `/all` 98.3 → 100.7 KB min+gzip,
  `/text` 28.1 → 28.7, `/tree` 6.4 → 6.8; their budgets are raised by name.

- **A tag is read at its first use.** An open read every tag's catalog and
  copy listing, so its time grew with the tags times their records; it reads
  `tags.json` and the newest tag alone now (the one the write path copies
  into), and an older tag's catalog and copies once, at its first read.
  `at(name)` stays synchronous; its `has()` and `list()` are promises, and a
  cursor at a tag waits for the catalog. A tag whose catalog cannot be read
  is dropped at that first use, as `untag()` drops it (`tags.dropped` with
  `reason: 'catalog'`), and its reader is told `ALX_ERR_TAG_NOT_FOUND`.
- **The field kinds' API and the versions API are modules.** `storage.js`
  had grown back to 1,821 lines: `src/fields.js` (`inc` … `treeRemove`,
  `spans`, `cursor`, `index`) and `src/versions.js` (`get(id, { at })`,
  `history`, `diff`, `applyPatches`, `restore`, `compact`, `tag`, `untag`,
  `at`) run over the core Database lends its write paths, the facade one
  delegate per method; the run-length content of a run is `src/rle.js`, out
  of `src/sequence.js`; the write API's argument checks are `src/args.js`,
  shared with `realize()` in `src/patch.js` and so with the undo subpath. No
  public name, type or message changed.
- **Browser budget 60.5 → 65 KB, under a ceiling.** The bounds above
  (62 KB), the argument checks and the rehearsal of `applyPatches()`
  (62.5 KB), the two API modules (64.5 KB — the core's property names where
  private fields minified away) and `src/rle.js` (65 KB; 64.6 measured, 65.0
  with the tags read at their first use). 64 KB was set as the v1 ceiling
  with the second review and lifted the same day for the module split; a
  raise still names its feature in `scripts/size.js`, and one of more than a
  kilobyte is a design decision, taken in a plan. `PROTOCOL` 1 is the wire
  as of the first publication: every op type and `packOps` slot added before
  it bumps nothing.
- **Comparison: Jazz at 2.0.** The Jazz column described 0.20 (Jazz Classic);
  it now describes 2.0.0-alpha.59, the version jazz.tools documents — a
  server-merged relational database with queries, lenses, row policies and
  queryable history, and without CoValues, per-change signatures, list or
  text CRDTs or a purge. The method gains the rule for a project whose npm
  `latest` is legacy, and the prose counts follow.

- **Browser budget 41 → 42 KB.** The fixes above — scopes checked on the
  record, own ops kept until delivered, `ALX_ERR_REWOUND`/`ALX_ERR_UNDELIVERABLE`,
  `ALX_ERR_UNPERSISTED`, scoped collections, canonical index keys — add about 1.2 KB
  min+gzip; the browser entry is 41.9 KB.

- **A write no longer costs more as the store grows.** The record catalog is a
  whole file, and it was saved every `catalog.flushEvery` (64) puts whatever
  its size, so every write paid for a sixty-fourth of every row: inserts into
  20,000 records in memory ran at a third of the speed of inserts into 1,000,
  and the save was half of the CPU. `flushEvery` is now the floor: a catalog
  is saved every sixteenth of its size as it grows, never more than half the
  log's `retention.ops` apart (so a node stopped without `close()` still
  catches up from the log rather than rebuilding from a scan). Inserts in
  memory hold their speed at 40,000 records; `OpLog.retainedOps` says what
  the log keeps.

- **The engine is modules, not one class.** `src/storage.js` (1 900 lines)
  is now the facade — the open sequence, the mutation queue, the public API
  — and lends a `core` to its three write paths: `src/commit.js` (a local
  op: prepare, validate, persist, announce), `src/apply.js` (a peer's batch:
  admit, apply, persist, announce) and `src/bootstrap.js` (snapshot pages,
  merge pages, `adoptVector`). Record files, the cache and the catalog rows
  live in `src/entries.js` (`EntryStore`); `Reference`/`Document`/`Collection`
  in `src/record.js`; `createDatabase()`'s option checks in `src/options.js`; the
  entrance checks (ids, stream names, a peer's op shape) in `src/shape.js`;
  the hosting side of replication in `src/sync/hosting.js` (`createUnit`), with
  `src/sync/protocol.js` for what both halves share. No public name, error
  message, event, hook signature or on-disk format changed. The browser budget was raised
  33.5 → 35.5 KB: a class's private names minify to one letter, the property
  names of a seam shared between modules do not (+2.3 KB min+gzip).

### Removed

- `emulation/` — a legacy prototype duplicating `Database` and `SyncManager`.
- The root `example.js` — it required two modules that do not exist.
  `examples/` covers the same ground.

### Fixed

- **A real `WrpcClient` passes for `WrpcClientLike`.** `createWrpcLink(await WrpcClient.connect(url))` did not compile in
  TypeScript: `getStream` was declared to answer an `AsyncIterable<Uint8Array>`, and wrpc types it as either end of a
  stream. The tests of the types shaped the client by hand and never saw it; they take wrpc's own now, from `connect()`,
  `WrpcClient.connect()` and `WrpcClient.start()`. Nothing changes at run time.
- **A database whose log had lost entries could call its past whole.** `copyEngine()` left out what did not read and sealed
  the rest as one whole segment, so the copy answered `history()` with `complete: true` where the source said `false`.
  The copy knows the loss now, and the answer says it (`lost`), as do `migrateStorage({ mode: 'copy' })`, `rotateAtRest()`
  and the line `engines.copy`: a script can look before it drops the source. SQLite and MongoDB said the same of a
  database opened as it is, a torn row of their log counted in `stats().log.lost` alone. And a copy to MongoDB of a log
  with a hole lost the whole group around it, five hundred entries at most: a group is appended without a hole. ENG-23.
  Budgets raised by measure: `/engines` 20.3 (20.272 KB, 291 B of it), `/all` 283.55 (283.514 KB, 284 B), `/encryption`
  20.05 (20.041 KB, 306 B), `/dump` 17.05 (17.022 KB, 299 B).

- **An attachment could stay without its bytes on a host for good.** Where the record that names an upload did not read,
  or the host's scope function threw for it, the host answered as if nothing named the bytes: 404, which a dialer takes
  for final, so the upload was dropped and never sent again. It is 503 `STORE_FAILED` now, the bytes are sent again, and
  the host says why (`sync.blob.failed`, `operation` `'record'` or `'scope'`). ATTACH-45.
- **`db.attachments.sweep()` could take files that only a tag names.** With `tags.json` torn it read no tag and removed
  what the tags alone kept, while the file itself is kept aside to be repaired. It rejects with `ALX_ERR_CORRUPT` and
  removes nothing; `{ tags: false }` sweeps without the tags. ATTACH-46. Budgets raised by measure, for the two: `/all`
  282.2 (282.185 KB, 125 B of it), `/host` 38.5 (38.487 KB, 90 B), `/attachments` 12.45 (12.431 KB, 124 B).

- **A revoke could reach the other hubs of a shared log a minute late.** What a hub has to say to the others is tried
  again after a pause where the topic refuses it, and every word that came in that pause was a try of its own that made
  it twice as long: some revokes in a row while the broker was away for a moment had it at a minute, and the other hubs
  granted what was taken back until then. The pause grows only where it went by and the try after it failed. Found by
  running the suite ten times slower. SYNC-60.

- **A pipeline of several writers could pass over records in silence.** A hub that fell behind what the topic keeps reads
  it again from the oldest entry, and laid that entry behind the last one it had passed: a pipeline that waited there
  went on over the hole, what fell between was never handed to its handler, and nothing said so (a client took the ops
  after it for a gap). Such a feed hears that its position is gone now: the pipeline hands every record over again, a
  client bootstraps. SYNC-61.
- **A pipeline's rebuild could begin again without end.** It read on from where the hub had read to, which a hub behind
  the topic, or one just opened on a position trimmed meanwhile, has no more: gone at once, every record was handed over
  again, and again. It reads on from a marker of its own, appended before the records are read; with the broker away the
  rebuild waits for it. MANY-20.
- **`awaitInSync()` could wait for the next write.** An op that waited behind a push as the link went down stayed
  counted as pending (`peers()[i].pending`) after the next hello had pushed it. SYNC-62. All three found by running the
  suite over a slow link and a slow broker. Budget raised by measure: `/pipeline` 5.9 (5.891 KB, 49 B of it).

- **`get()` could call a record unreadable while its file was being written.** The files engine writes a record's file
  in place, and one that came from a peer is in no cache until it is written: a read in the middle of it found the text
  cut short and was refused with `ALX_ERR_INTEGRITY`, though nothing was lost. It is read again once it is written.
  ENG-19. Budgets raised by measure, for this and the pause above: the main entry 114.95 (114.934 KB, 128 B of it),
  `/all` 281.5 (281.452 KB, 187 B of it).

- **A word that rights changed could be missed by a peer that calls nobody.** `sync.reauthorize()` said a step of the
  loop after an answer of the unit's `scopes` joined the ask that was already over: the peer was asked about at its
  next call or page, so nothing went by the old answer, but a quiet one that might have more was never told, and one
  that might have less stayed in its presence rooms. The word asks again at once now. Found by a walk at random over 2
  400 seeds, which looks at the hubs that join and leave a shared log too. SYNC-45.

- **A feed remembered every refused op it had told of for as long as it was open.** A hundred feeds held 90 MB for 20
  000 refusals of the host a hub dials. The log keeps the order it told of them in, and hands a feed each of them once
  by that. SYNC-54.

- **A scope more had a node fetch everything it may have again.** Ten nodes of 5 000 records each fetched 50 010 for
  one record of a new scope, and all of them at the moment the host said so. A node fetches the records of the scopes
  it was granted alone now, without the global ones (`snapshot({ global: false })`), and its feed goes on for the rest
  from where it was; `unjoined` in `listNodes()` names the scopes still to be fetched (`true`: all of it), and
  `beforeBootstrap` and the `bootstrap` event say `scopes`, null for a whole state. A host with more than 32 nodes
  tells each of them within 5 ms a node, 10 s at most. A node disabled while its hello was answered opened its feed on
  the link it had let go of. SYNC-59. Budgets raised by measure: `/branch` 8.45 (8.414 KB, 37 B of it), `/all` 281.25
  (281.200 KB, 433 B of it), `/sync` 69.3 (69.264 KB, 392 B of it), `/versions` 49.2 (49.152 KB, 37 B of it).

- **A node went on hearing who is in its presence rooms while nobody could tell what its user may have.** With the
  unit's `scopes` failing nothing is taken from such a node and nothing is sent to it, but a room relayed every update
  to it all the same. It is out of its rooms until there is an answer, or once one is a second on its way, with nobody
  told that it left; then it is back in those it may have, and is sent who is there. PRES-3. Budgets raised by
  measure: `/all` 280.8 (280.777 KB, 114 B of it), `/sync` 68.9 (68.881 KB, 163 B of it).

- **`limits.nodesPerUser` held one hello after another alone.** As many as came at once each found the same place
  free: with a limit of 2, 500 hellos bound 500 nodes. The place is taken as it is looked for, and given back where
  the medium did not take the row. The rows are counted as the unit is made, 32 read at a time, and no more one by one
  behind the first hello. SYNC-42. Budgets raised by measure: `/all` 280.7 (280.666 KB, 569 B of it), `/sync` 68.75
  (68.723 KB, 475 B of it), `/telemetry` 6.5 (6.479 KB, 52 B of it).

- **A store of rights that hung kept every hello waiting, and was then asked about whoever had gone.** At most 64
  answers of the unit's `scopes` are waited for at once, and the 30 s of each began with its turn: behind 20 000
  hellos of connections long closed, 135 MB of them, a live one waited for as long as they all took, and each was
  asked about once the store was well again. The 30 s begin with the asking now, the turn included (503 `UNDECIDED`
  past them), and a connection that is gone gives its turn up. `syncom.scopes.waiting` is a gauge of those that wait.
  A user that signed out and in on one connection left a listener on it each time. SYNC-54, SYNC-37.

- **A client whose ops are refused filled the shared log with records.** Beside every refused op of a push a follower
  had forwarded, of a few bytes, the writer put the record as it is into the topic, up to 512 KB each. What was
  refused is one entry four times a second at most now, each record in it once and as it is when it is said. The error
  `word` and its log line say how many words of each kind wait (`words`), a kind is told of once a run of failures of
  its own, and `syncom.shared.asking` is a gauge. A queue whose keys could not be read at the start wrote new words
  over those a run before had left; it reads them before it writes any. SHARED-7.

- **A revoke could stay unknown to the other hubs of a shared log for good.** In two ways. A hub new to the topic
  asked the others what they hold back, and dropped the answer where it came more than 3 s after its start — a topic
  of a few seconds' reading is enough — so it granted what had been taken. It takes an answer whenever it comes now,
  waits 3 s from its own question in the topic on, and reports `ALX_ERR_SHARED_LOG_FAILED` `unanswered` (`hubs`) where
  others wrote there and none told it. And three words the broker takes at no try stood at the head of the hub's queue
  in every round, with everything behind them unsaid: a client made them with three refused ops on records larger than
  the broker's entries. A word that failed goes behind those that did not, what was refused goes last, and without its
  records where the topic takes none of their size (`shared.word.lean`). SHARED-7. Budgets raised by measure: `/all`
  280.15 (280.110 KB, 1158 B of it), `/sync` 68.3 (68.259 KB, 1078 B of it), `/telemetry` 6.45 (6.429 KB, 59 B of it).

- **What was on its way as access was taken back still arrived.** A page of a snapshot, the rows of a query and a
  count that were being read, the records beside a push's refusals, and a blob already going out were handed over
  whole after `sync.revoke()` had said that they were not the node's: of an 8 MB attachment 8 060 928 bytes went after
  it. The host looks at the grant again as the last thing before an answer goes, and refuses with 428 `HELLO_FIRST`
  what is the peer's no more (a read of scopes that are left is answered as before); a blob's stream is let go of as
  its record leaves the peer's scopes, and its answer is 404 where that was before the first byte. SYNC-58. Budgets
  raised by measure: `/all` 279 (278.979 KB, 606 B of it), `/sync` 67.25 (67.206 KB, 545 B of it).

- **A revoke that came as a hello was answered could be lost, its promise resolved.** `sync.revoke()` reached the
  sessions there were, and a hello had read what was taken back before and made its session after: fifty hellos at
  once left 150 of 2 000 nodes reading on. So could `sync.reauthorize()` and a node another hub had bound to somebody
  else. A hello is found by all three until its session stands, with nothing awaited in between, and is met anew; its
  user is asked about again only where rights changed. A read that carries its hello (`query`, `count` over plain
  HTTP) is made again too. SYNC-52. Budgets raised by measure: `/all` 278.4 (278.388 KB, 134 B of it), `/sync` 66.7
  (66.674 KB, 181 B of it).

- **A node that bootstrapped while its host was written to could lack a record for good.** The position a bootstrap goes
  on from, and the vector that says what it has seen, were the log's own as the first page was done: a record logged and
  not landed yet, or landed behind the page, was on no page and before the position. They are those of the last entry
  the records hold now (`OpLog.landed()`), taken before the first page and waiting for no write. A branch forked while
  its parent was written to lost such a record too, a merge that had to join its source as state could, and a dump named
  what it did not hold. SYNC-56.

- **A scope lost or granted again could leave the wrong records at a node.** A page of the old feed that was landing as a
  scope was taken back brought its records after they were forgotten, and one landing as everything was lost was not
  among what went: the feed is cut first, and what had begun to land is waited for. A node dialed again fetched a scope
  it was granted anew while the connection before was still forgetting it: what a host takes and gives runs one at a time
  for a node, whichever connection it came by. A scope granted again whose bootstrap the link did not survive was never
  fetched: the need of it is in the registry now (`unjoined`) until a bootstrap went through. And a user who lost a scope
  during a handshake and had it again by the next hello left its node without what lay between: the host served it the
  rest without a word. A `snapshot` or a `changes` that names a scope the hello granted and the user may have no more is
  428 `HELLO_FIRST` now (it was the rest, or 403 `SCOPES`, which a dialer took for final). SYNC-41, SYNC-52. Found by a
  walk at random over rights, hellos, links and a broker that fails (tests/sync.walk.test.js).
  Budgets raised by measure: the main entry 114.85 (114.809 KB, 208 B of it), `/all` 276.7 (276.666 KB, 641 B of
  it), `/sync` 65.3 (65.295 KB, 440 B of it), `/versions` 49.15 (49.105 KB, 139 B of it).

- **What a user may have more of reaches a node that stays connected.** `sync.reauthorize()`, wrpc's `recheck` and
  `revalidate` took from a session what its user lost, and what the user gained waited for the next hello: a node
  connected for days never heard of it. The host tells it to greet again now, once a hello (`syncom/greet`, an event a
  link of your own has to deliver). SYNC-57.

- **`sync.revoke(node, ['*'])` takes everything back.** From a node granted scopes by their names it took nothing, and
  said it had; a node that had been granted `'*'` was sent no more and yet forgot none of it. Every scope goes now,
  whatever it was granted by, and the node keeps the global records alone. SYNC-52.
  Budgets raised by measure: `/sync` 65.35 (65.310 KB, 15 B of it).

- **SECURITY.md speaks of what the code does.** It told of a `token` in `addNode()` that is gone, and of events that say
  no more of a peer than its node; it says now what access taken back ends and when, what a host that says "refused" is
  trusted with, and that whoever may append to a shared log is one of the hubs. `bench/sync.js` ran no more on a host
  with scopes, and times a push there.

- **A change of rights cost a host the square of its sessions.** Each session narrowed or ended woke every feed there
  was: 2 000 sessions narrowed by one `reauthorize()` read the log 2 million times. A session's end is its own feeds'
  now, and the unit's `scopes` is asked for 64 sessions at once, for 30 s each. While the function failed every call of a
  peer asked it again, 97 000 times a second in a test: a peer is asked about after 1 to 30 s, or at `reauthorize()`. A
  hello was asked about anew at a word about anybody and, on a host that said one often, never answered: at one that
  picks it alone, five times at most. The answers given together run out up to a tenth of `revalidate` apart. And a feed
  went through every refused op of the log at every page — a client whose pushes were refused slowed every other's feed
  tenfold: it looks at what is new to it. SYNC-54.
  Budgets raised by measure: the main entry 114.6 (114.587 KB, 230 B of it), `/all` 275.3 (275.270 KB, 710 B of it),
  `/sync` 64.4 (64.372 KB, 462 B of it), `/versions` 48.95 (48.948 KB, 275 B of it).

- **A refusal handed over records without a bound, and to whom it should not.** A push of 12 KB whose ops a rule refused
  was answered with 20 MB of the records they named: `unit({ pageBytes })` bounds an answer and a page of a feed, and the
  records of the others follow on the feed (`left` names them). A unit that serves neither `snapshot` nor `changes` — a
  write-only sink — handed the records over all the same: it answers `records: null`, and the pusher takes its op back
  by its own log. SYNC-49.

- **A node could keep the records of a scope it lost.** It read each through its own read hooks, and one that hides the
  field the scope is read from hid the record from the revoke: the record as it is held says it now. They are read and
  forgotten 500 at a time, the log's files rewritten once a page and not once a record. SYNC-41.
  Budgets raised by measure: the main entry 114.4 (114.362 KB, 249 B of it), `/all` 274.6 (274.588 KB, 763 B of it),
  `/sync` 63.95 (63.930 KB, 475 B of it), `/versions` 48.7 (48.680 KB, 93 B of it).

- **A host let out more than its peers were to have.** A hub that cannot write put the whole principal of a user — a
  session's own state under wrpc, tokens and all — into the shared log's inbox: it is `{ id }` now, and what
  `unit({ forward })` picks beside it. A `query` or `count` that failed at the host answered 400 with the medium's own
  words, a file's path among them: 500 `READ_FAILED`, and the words in its log (`sync.read.failed`). A session kept
  whatever a hello had in it, of any size. `limits.nodesPerUser` bounds how many nodes one user may have (429
  `NODES_PER_USER`; no default). A `unit({ actor })` that throws is 500 `UNIT_FAILED`, said in the log by its name.
  SYNC-53.
  Budgets raised by measure: `/all` 273.85 (273.843 KB, 596 B of it), `/sync` 63.5 (63.466 KB, 596 B of it).

- **What the hubs of a shared log say to each other could be lost for good.** Scopes taken back, whose a node is and what
  a host refused were appended once: where the broker did not answer, a counter stayed 16 on one hub and 15 on the
  others, a node released on one was refused on another, and a second `release()` said nothing. Each waits on disk now
  until the topic took it, behind the ops and holding up none; a hub whose medium failed takes it again. A hub that joined
  after the topic was trimmed granted what the others had taken back: it asks them now (`sync.shared().asking`, 3 s at
  most). `sync.shared().words` is what waits; `ALX_ERR_SHARED_LOG_FAILED` has the reason `word`. And a refused op a
  medium failed to undo stood at the node for good: its page comes again. SHARED-6, SYNC-49.
  Budgets raised by measure: `/all` 273.3 (273.261 KB, 1619 B of it), `/sync` 62.9 (62.884 KB, 1468 B of it).

- **A feed could outlive the access it was opened under.** A second `hello` of a node on its connection left the feed of
  the first with no session behind it, so `sync.revoke()` and `sync.reauthorize()` never reached it and it went on with
  the scopes taken back; and with `unit({ query: true })` a feed opened while a read that carried its hello was running
  took that hello for its own, with the same end. One hello stands on a connection now: the next ends the feeds of the
  one before (428 `HELLO_FIRST`; a dialer greets again), and a read's hello is the read's alone. A socket that closed
  while its hello was answered left a session in `sync.sessions()` for as long as the database was open. SYNC-51.
  Budgets raised by measure: `/all` 271 (270.961 KB, 71 B of it), `/sync` 60.7 (60.683 KB, 129 B of it).

- **What a host refused stayed at every node that had it from the pusher.** A hub hands a write on to its clients
  before the center it dials says no; the clients kept it, and so did the client that wrote it where the hub had
  relayed it — the hub was told, and nobody else. A client of a hub that cannot write never heard that the writer
  refused its push, and neither did a pusher whose answer was lost with the link. The hub undoes the op now and says
  so on its feeds, to a client that comes back later too, and over a shared log by an entry of the topic; a host tells
  the pusher on its feed as well. Everybody undoes it, and the one who wrote it gets `ALX_ERR_WRITE_REFUSED`, once.
  SYNC-49. Budgets raised by measure: the main entry 113.9 (113.893 KB, 597 B of it), `/all` 270.9 (270.892 KB, 1652
  B), `/sync` 60.6 (60.557 KB, 1043 B), `/versions` 48.45 (48.407 KB, 386 B).

- **A feed could sleep through an op that landed while its idle page went out**, until the next write woke it: it looks
  once more before it waits. SYNC-50.

- **`repair()` and a reader at once could leave the record as it was before in the cache.** The record is written with
  nothing of it cached, and a read that began before the write put its older copy there after it. A write still landing
  was missed by the fold, too; `repair()` waits for it now. LOG-15.


- **A write a host refused parted the nodes for good, and could double a text on all of them.** The dialer took a
  refused op back with ops of its own — an `inc` of the other sign, a cut text typed anew — and the host applied those
  too, to a record that never had what they undid: a counter of 5 read 4 at the host and 5 at the client, a refused
  `set()` left every text and list of the record twice on every node, and what a client pushed to a list after a
  refused `push` never showed at the host. The op is undone now, not answered: the push's answer hands over the record
  as the host holds it (`records`), the client applies over it what it wrote and the host has not seen, and its log
  keeps the refused op as the host's does, the header alone. Every kind of field comes out the same on every node,
  metadata too. `ALX_ERR_WRITE_REFUSED` carries the `op` as it was and whether it was `undone`; `refused[]` names the
  `stream` and carries no `current`, `kinds` or `actor`. SYNC-48. Budgets raised by measure: the main entry 113.35
  (113.310 KB, 943 B of it), `/all` 269.3 (269.278 KB, 1317 B), `/sync` 59.55 (59.538 KB, 297 B), `/versions` 48.05
  (48.030 KB, 470 B).

- **A host that refuses for a while, and a client that retries.** wrpc's `retry` asks a feed again since 4.2, and
  syncom's calls went through it as they were. A push refused with 503 for good was asked for ever and nobody told; a
  write a tab forwarded to its leader went to the next one word for word, and an `inc` counted twice. `push`, `blob`,
  `blobPut` and the calls of `createSharedChannel()` are left out of the client's `retry` now: syncom asks them again
  itself. The hello, the feed and the snapshot are the client's, and every recipe sets `retry: { attempts: Infinity
  }`. Without it a feed refused once stayed closed until a reconnect: `sync.sync(url)` greets the host and opens it. A
  401 the client could not renew leaves the peer `terminal` instead of a line in the log, and a node that only pushes
  greets again once its hello is over (428), where every later push failed. SYNC-46, SYNC-47. Budgets raised by
  measure: `/all` 268 (267.992 KB, 112 B of it), `/sync` 59.25 (59.248 KB, 131 B).

- **A peer leaves a scope's presence room with the scope, and with the user behind it.** `sync.revoke()` narrowed what
  a node may read and left its connection in the room `syncom:<scope>`: it went on hearing who was there, and the
  others went on seeing it. So did a user who had signed out, and after another had signed in on the same connection
  the host still answered by the hello of the first. A host joins the rooms and keeps a hello for as long as the
  identity that said it lasts now (wrpc's `context.join` and `context.watch`), takes a node that may not be in a room
  out of it and says so to the others (`gone` of a presence update, a host's word alone), and a dialer lets go of the
  states of a room it is out of. `MemoryLink` has an identity to test it with: `principal`, `identify()`. PRES-3,
  SYNC-37. Budgets raised by measure: `/presence` 5.1 (5.096 KB, 93 B of it), `/all` 263.3 (263.286 KB, 1027 B),
  `/sync` 53.7 (53.664 KB, 1068 B), `/testing` 11.95 (11.901 KB, 399 B).

- **An upload a full host puts off is sent again, over wrpc too.** A host that takes so many blobs at once
  (`limits.blobsAtOnce`, `blobsPerPeer`) answers 503 `BUSY`, and the dialer goes on one at a time. It told `BUSY` from
  any other 503 by `error.reason`, which no wire carries: over a real wrpc three of six attachments sent to a host
  that takes one at a time were failures, and a download waited on nobody. It reads `details.check` now, and a syncom
  403 no longer makes `bearerAuth` renew a credential that is good. Budgets raised by measure: `/all` 262.3 (262.283
  KB, 41 B of it), `/sync` 52.65 (52.621 KB, 31 B), `/testing` 11.55 (11.512 KB, 161 B).

- **A reconnect leaves one feed at the host, not one more each time.** As its connection closed the dialer forgot the
  subscription without letting go of it, and opened a new one behind the next hello; the link restored the old one as
  well. With wrpc's `retry` for subscriptions a restored feed that was refused (428, a 503) came back however often:
  after three reconnects a host served one dialer four feeds, and sent it every record four times. The feed is let go
  of at `close` and opened once, behind the hello, from the cursor saved. SYNC-6.

- **An op goes to the peers of a scope its record is in, whatever it says.** A host held the RECORD a pushed op wrote to
  the pusher's grant, and sent the op on by the scope the OP declared, which it never compared with the record's: a
  record of `A` written as a global one, or by a peer granted everything as one of `B`, was relayed with its payload to
  peers of neither. The declared scope must be one the record is in (`saysItsScope`, src/apply.js), on a push from any
  peer and in a shared log's inbox; else the op is refused as one outside the grant is, and named with the record as
  the host holds it where the pusher may read it, for the pusher to come back to it. An edit made while somebody else
  moved or deleted the record still lands: the scope the record was in, by the host's log, is taken too. Plain equality
  parted the nodes that heard of the move first from the others, a counter for good. SYNC-35. Budgets raised by
  measure: the main entry 112.2 (112.197 KB, 450 B of it), `/all` 262.25 (262.240 KB, 684 B), `/sync` 52.6 (52.586 KB,
  237 B).

- **A snapshot tells a peer of its own scopes' tombstones alone.** A tombstone's data is empty, so the scope function
  read every one as global: a client of scope `B` was handed the sid, the stamps and the author of every record deleted
  in `A`, and a hub that joined the page said them again as global `merge` ops, to all of its peers. The entry of a
  tombstone keeps the scope of the op that buried it (`keepScope`, src/ops.js; `scope` of the stored record, beside its
  `type`), a page names it, a dump carries it, and a purge of a deleted record goes where the record was. SYNC-34.
  Budgets raised by measure: the main entry 111.8 (111.758 KB, 345 B of it), `/all` 261.6 (261.572 KB, 353 B),
  `/versions` 47.6 (47.553 KB, 262 B).

- **The rate-limit recipe of the server guide counts over plain HTTP too.** It kept its counts by
  `context.client`, and over HTTP every request is a client of its own: of 20 calls under a limit of 5 a WebSocket
  had 15 refused and HTTP none, where the guide said "on every transport". It counts by the session's user now, or by
  the address where nobody signed in, in a window per procedure whose table goes with it (`docs/examples/server.mjs`).

- **A follower of several writers opens with a schema (code review №12, cluster 16, found in a real browser).** Each
  instance of `writers: 'many'` keeps its schema's version file (`schema.json`) under its slot, so a follower — which
  holds no slot and reads the database's root — found none and wrote one, and its open failed with
  `ALX_ERR_READ_ONLY … kv.put refused`: every follower of several writers whose database had a schema. A read-only
  database writes no version file now (src/schema/api.js `loadVersion`); MANY-28's test opens its writers and
  followers with a schema, on every medium.

- **A Web Lock another context takes is a lost lock (code review №12, cluster 15).** In a browser a named lock, and
  the lock of an open database, is a Web Lock, and code in another tab or worker of the origin may take its name with
  `steal: true`: the holder's request rejected after its grant, and that rejection said nothing to anyone — `fn` ran
  on under a `lock.signal` that never aborted, and the database wrote on with its lock gone. The holder hears it now:
  a named lock's signal aborts with `ALX_ERR_LOCK_LOST { reason: 'taken' }` and its request rejects with it, the
  database's lock is `ALX_ERR_LEASE_LOST { reason: 'taken' }` and the database read-only from there (`webLock`'s
  `onLost`, src/lock.js). The browser twin of the locks suite held LOCK-3 with `if (browser) return;`; it steals the
  name through Web Locks now (the mock Web Locks of tests/utils/browser-env.js have `steal`), and BACK-4 names the
  database's case. Budgets raised by measure: the main entry 111.45 (111.421 KB, 35 B of it), `/all` 261.25 (261.208
  KB, 70 B), `/locks` 10.1 (10.076 KB, 57 B), `/encryption` 19.2 (19.182 KB, 40 B).

- **The engine contract, its wrappers and the port (code review №12, cluster 13; the owner's decision 12).** A member
  added to the contract and passed by one wrapper alone was lost under the others in silence: `sweep` under the
  blobs wrapper, the at-rest wrapper and the port (FS-8 undone for `blobsEngine(filesEngine(fsi), store)`), `held`
  over the port (a database several wrote over a served MongoDB could not be dropped nor taken back by one writer),
  a row's `fresh` under the at-rest wrapper — each hands it on, and `tests/package/engine-wrappers.test.js` holds
  every wrapper to a model database with every member, or to the reason it leaves one. The proxy of a port said
  `indexes` and `catalogRows` for a catalog it does not serve: false. An engine of its own lease that writes for
  several instances and has no `held` is refused at its open (it passed in one place and failed in another). A write
  set's removal at a rev (`[sid, rev]`) was refused by the check the files engine and a served engine run, and
  the memory engine took it as written and deleted nothing: the shape is the contract's, and a medium refuses what it
  does not honour — a removal at a rev, a claim, the catalog's rows (`checkHonoured`). At the served side's door a
  group's append took `with` unchecked (a write set landed with the group: refused by name, as anything but `first`,
  `last`, `sealedTo`), and `log.scrub([2 ** 53])` walked the served thread for good (a seq is a positive safe integer,
  and the entries between two are the ones held, here and under the at-rest wrapper); a subscription id used twice
  left the first unheard for good (refused), a port held databases without bound (1 024), an error crossed without
  its cause (one level, `{ name, message, code }`), and the served side said none of its refusals
  (`engines.serve.refused`, warn; `engines.serve.failed`, debug). ENG-12, ENG-17, ENG-18.
  Budgets raised by measure: the main entry 111.35 (111.310 KB, 241 B of it), `/engines` 19.3 (19.256 KB, 773 B),
  `/all` 261.1 (261.097 KB, 410 B), `/memory` 7.2 (7.178 KB, 155 B), `/testing` 11.4 (11.354 KB, 145 B), `/encryption`
  18.95 (18.902 KB, 109 B), `/shared` 10.25 (10.237 KB, 95 B), `/blobs` 7.3 (7.286 KB, 59 B), `/connector` 11.8
  (11.785 KB, 49 B), `/signing` 7.7 (7.691 KB, 45 B), `/local` 3.6 (3.589 KB, 45 B), `/pipeline` 5.65 (5.611 KB, 44
  B), `/query` 19.55 (19.526 KB, 32 B), `/dump` 15.65 (15.628 KB, 31 B).

- **Several writers under load: a hot record holds up nothing else, SQLite lets the timers run, two builds share
  their rows (code review №12, cluster 11; the owner's decisions 6, 7 and 8).** A write that met a conflict was made
  again inside the instance's queue, its pauses with it: while one record two instances fought over waited out its
  tries, every write of the instance waited (49 writes in 6 s where 2 965 went through). One try is a turn of the
  queue now, the reread and the pause outside it, and a write of the same record asked meanwhile waits for it, so the
  two land in the order they were asked. A run of awaited writes over node:sqlite never went back to the event loop
  (20 000 inserts, no timer fired): a slot's beats starved and an opener took a live writer's slot — the lane lets
  the loop run every 8 ms. A catalog row was stamped with the definitions of every collection: an API server that
  defines `Task` and a worker that defines `Task` and `Job` read every record and laid every row again at each
  other's every open — a row is stamped by its collection's definition, a row of a collection an instance defines
  none of is taken as it is, and a row derived anew is laid by the maintenance leader alone. `catalog.rows({ after,
  limit })` lists the rows a page by sid (`next` where it goes on): every row in one answer was 0.9 s at 200 000
  records. The MongoDB guide says what a change stream's lookup costs across paths. MANY-7, MANY-19, MANY-23.
  Budgets raised by measure: the main entry 110.7 (110.679 KB, 851 B of it), `/all` 260.3 (260.299 KB, 893 B),
  `/versions` 47.5 (47.462 KB, 137 B), `/query` 19.5 (19.495 KB, 107 B), `/idb` 11 (10.952 KB, 98 B), `/chain` 4.5
  (4.455 KB, 42 B), `/pipeline` 5.6 (5.568 KB, 39 B), `/blobs` 7.25 (7.229 KB, 35 B), `/memory` 7.05 (7.026 KB, 34 B),
  `/testing` 11.25 (11.213 KB, 32 B), `/locks` 9.85 (9.813 KB, 28 B), `/engines` 18.55 (18.501 KB, 19 B).

- **The names of locks and the slots grow without a cost that grows faster (code review №12, cluster 10).** The counts
  of the named locks were swept every 256th release, a sweep reading every count: 2 048 names asked for once read 7 176
  of them, 100 000 a week 19.5 million an instance — the next sweep comes once as many releases went by as the
  namespace held keys at the last (256 at least), and 2 048 names read fewer than 3 × 2 048. A waiter of a named lock
  read the tickets of every name waited for at every poll (500 others, 501 keys): `kv.list(ns, { prefix })` answers the
  keys a prefix begins — a range of the index over SQLite, MongoDB and IndexedDB, a narrowed answer over the files
  engine, a hint an engine of your own may leave alone — and a waiter asks for its name's. MongoDB's `held(prefix)`
  read every mutex the path ever held and filtered them in the client, at every open and every round of a wait for a
  slot: a range of the `{ p, name }` index. An open read the root's every key and then each slot's node one after
  another, a round trip a slot: their prefix listed, 32 files at a time. A peer's page named origins this instance
  learnt of — a read of the root — before its check: after it, from the ops it passed. SQLite kept a lane for every
  file name a process ever opened: the last engine over a file lets its lane go at its close; and a trim of `changes`
  read every row of a path for its unindexed `at`: by the primary key, through the rows it takes. LOCK-1, LOCK-6,
  ENG-2, MANY-12.
  Budgets raised by measure: the main entry 109.85 (109.847 KB, 194 B of it), `/all` 259.45 (259.427 KB, 286 B),
  `/engines` 18.5 (18.481 KB, 154 B), `/locks` 9.8 (9.784 KB, 136 B), `/memory` 7 (6.994 KB, 135 B), `/testing` 11.2
  (11.181 KB, 130 B), `/idb` 10.9 (10.857 KB, 118 B), `/local` 3.55 (3.503 KB, 96 B), `/encryption` 18.8 (18.771 KB,
  95 B), `/dump` 15.6 (15.574 KB, 92 B), `/blobs` 7.2 (7.191 KB, 89 B), `/connector` 11.75 (11.714 KB, 89 B), `/chain`
  4.45 (4.414 KB, 88 B), `/query` 19.4 (19.391 KB, 88 B), `/pipeline` 5.55 (5.529 KB, 84 B), `/signing` 7.65 (7.610
  KB, 78 B).

- **Who holds a lock, and what the instances count, said where it was dropped (code review №12, cluster 9; the
  owner's decision 11).** MongoDB's lease and its named locks named nobody: their documents carry `pid`, `host`,
  `since` and `ttl` as a lock key's body does (format 1), so `ALX_ERR_LOCKED` names its `holder` there too; a wait
  given up — the database's, a named lock's, a slot an instance named, over a port as well — named none where one at
  once did; a take MongoDB ran out of time on behind a transaction read as a lock held, and is `reason: 'busy'`; a
  takeover was said of one writer's lock key alone, and is said of a slot and of MongoDB's lease, never of one let go
  of (a release lays `pid` null); what the open said of its lock was said before the database's name was read, under
  its path, and is said after it. A backfill that found 1 000 duplicates was 1 000 lines of warn: the first 32, and
  `unsaid` on `uniques.backfill`. The rows an open took and derived, the orphans let go of and the counts of names
  swept were counted and thrown away (`catalog.rows`, `tombstones.orphans`, `uniques.orphans`, `locks.swept`, debug),
  and a whole reading after a loss was missing from `syncom.follow.records`. The adapter's instruments are one table
  made whole or not at all: a meter that threw halfway left the instruments made before it recording, and the reset
  named 20 of 50. `storage.slot.held` says `ms`, as every other duration. LOCK-8, UNIQ-3, TEL-1.
  Budgets raised by measure: the main entry 109.7 (109.657 KB, 261 B of it), `/all` 259.15 (259.147 KB, 277 B),
  `/telemetry` 6.05 (6.034 KB, 94 B), `/locks` 9.7 (9.651 KB, 82 B), `/engines` 18.35 (18.331 KB, 72 B).

- **A slot's lease, the maintenance and the named locks say what happens to them (code review №12, cluster 9).** A
  slot's lease told nothing until it was lost — six beats that failed made no line and no event: it tells `late`,
  `renewed` and the rest as one writer's lock does (the grants' `subscribe`), `stats().lock.late` says a run of late
  renewals is on, and `storage.lease.renewed` says it ended. An instance that lost its slot kept `@maintenance`: the
  cleanup and the pipelines stood still, and no other instance led until it was restarted — it gives the lead up with
  the slot (`Maintenance.giveUp`). `maintenance.ask.failed` was a line a second while the medium was away: once a run,
  and `maintenance.ask.recovered` at its end; `maintenance.leader` of a loss says its `reason` and `err`. A
  named lock the database's close let go of was counted `lost` — an alert on lost locks at every deploy — and a wait
  its caller cut short an `error`: they are `closed` and `aborted`, and the span of a closed hold carries no error
  status. `storage.lease.fenced` is warn. LOCK-3, MANY-24.
  Budgets raised by measure: the main entry 109.45 (109.406 KB, 231 B of it), `/all` 258.9 (258.880 KB, 302 B),
  `/locks` 9.6 (9.571 KB, 77 B).
- **A lease neither hangs nor lies (code review №12, cluster 8).** A beat the medium never answered — a call that
  hangs rather than fails — was never late and never lost: the holder of a named lock went on while another instance
  took the name once the beat was stale, two holders at once. A beat not answered by the fence is `late` now; a lease
  nothing asks is lost there, before anyone may take the name, and a gated one refuses its writes
  (`ALX_ERR_ENGINE_UNREACHABLE`, `reason: 'timeout'`) after `poll` ms of waiting rather than waiting without end;
  a close waits for a hung beat that long. MongoDB's renewals answer within their margin (`maxTimeMS` and a timer) or
  fail — a hung one held `isRenewing`, and every lease of the engine with it — and its `expiresAt` counts from when
  a renewal was asked, as the server's does. A grant that could not read its lock back after its count rejected and
  left the lease beating for good: it lets go. Decision 10: a beat is written atomic, node:fs's `create` is exclusive
  AND whole (a file of its own linked in place), and a lock or a beat that does not parse is judged only after two
  equal reads `poll` apart — a beat read between its truncation and its write took a live holder's lock. A stale lock
  beneath four stale claims could never be taken and `'fail'` never answered: the deepest claim past two leases is
  removed, and `'fail'` answers after one more try. A clock set back spun the grant's count for as long as it went
  back (bounded now), a dead holder's beat from the future kept its lock live until this clock passed it (judged by
  whether it moves), and a beat that answered past the fence was laid as a plain beat (it takes the lock again). An
  open of several writers waited for the unique keys' marker lock with no bound: `lock.timeout` and `lock.signal`
  hold it. LOCK-1, LOCK-3, UNIQ-3.
  Budgets raised by measure: the main entry 109.2 (109.185 KB, 521 B of it), `/all` 258.6 (258.591 KB, 578 B),
  `/encryption` 18.7 (18.663 KB, 560 B), `/locks` 9.5 (9.500 KB, 495 B), `/dump` 15.5 (15.474 KB, 490 B), `/engines`
  18.3 (18.260 KB, 471 B).
- **What a follower heard is read, never taken as read (code review №12, cluster 7).** A follower — or an instance of
  several writers — that lost its change stream read every record again, and a reading that FAILED was taken as done:
  `follow.recovered` said, `stats().follow` counted it, and the instance read the old record and missed the new ones
  for good. `#catchUp` says whether it read whole (`{ isWhole, records }`); one that did not keeps the loss open and
  is made again after a pause that grows, and the loss is said recovered only of a reading that read every record
  over a stream still up. A stream that ended a moment after each subscription was asked for again at once at every
  reading that finished — 162 subscriptions and readings a second: one that ends before it outlived the pause it came
  after is the same run, asked for again after a pause that grows. A page of what was heard whose read failed was
  taken out of the set and never read (and a record that did not read was a log line each, 200 for one transaction):
  it goes back to the set, read again after a pause, said once a page (`follow.failed`, `count`), counted in
  `stats().follow.failed` — `EntryStore.index` tells such a failure to what hears, which it had logged and passed.
  Past `HEARD_MAX` sids waiting every record is read only where the catalog holds fewer than that; what is heard while
  an open runs is bounded the same way. Several writers heard a record with a read and two hashes of its chain block
  (200 block reads for 200 records): it is read without that check now, kept. New: the `follow` event (`{ state:
  'lost' | 'recovered', ms, records }`, the owner's decision 11), and `reason` and `slot` on `ALX_ERR_FOLLOW_LOST` and
  `ALX_ERR_LEASE_LOST`. MANY-22.
  Budgets raised by measure: the main entry 108.7 (108.676 KB, 671 B of it), `/all` 258.05 (258.026 KB, 624 B).
- **A pipeline's rebuild reaches the live turns, and a hub saves its cursor once a second (code review №12, cluster
  6).** A pipeline of several writers that rebuilt — no position, or one the topic no longer had — waited for its
  pages to drain before it read the topic again; a rebuild longer than the hub's ring (1 024 entries) and the
  topic's retention found its position gone and rebuilt again, without end under a steady stream of writes. The topic
  is read on while the pages drain: the sids its turns name are gathered (no record read yet, so the reader keeps pace)
  and handed over as live turns after the last page, read strictly a page at a time. Every entry a hub passed was a
  save of its cursor — a fenced transaction of every instance at every write of any over MongoDB (26 to 82 calls a
  write for one to eight instances): a hub saves its cursors and watermark once a second at most, and at its stop. A
  turn of the shared log carries its newest op's stamp, so `syncom.pipeline.lag` is measured under several writers
  too. The guides say that `mongoSharedLog()` keeps every entry unless its `retention.maxEntries` bounds a topic.
  MANY-20, SHARED-3.
  Budgets raised by measure: `/pipeline` 5.45 (5.447 KB, 368 B of it), `/sync` 52.1 (52.067 KB, 104 B), `/all` 257.45
  (257.417 KB, 79 B).
- **What a slot no instance holds left out of the shared log reaches it, and a pipeline's turn is never passed
  unread (code review №12, cluster 6).** Under several writers a write lands — records and the slot's log in one
  transaction — before its hub appends it to the shared log, and nothing but a start of the SAME slot appended what a
  hub had not: an instance gone between the two (a crash, a broker away until it closed) left its write out of the
  topic, so the clients of every hub and every pipeline missed a confirmed write until a pod came back under that
  slot's name — never, where the pool shrank or the name went. The maintenance leader relays it now: as it comes to
  lead and every `writers.relay` ms (30 000 by default; the owner's decision), each slot no instance holds is held
  for the while (`'fail'`), its log opened read-only, its tail above its watermark appended under the slot's node
  (`SharedHub.relayOf`), its watermark moved, the slot let go of (`shared.relay.stranded`, `shared.relay.failed`). A
  pipeline of several writers read a turn's records through a refresh that swallowed a failed read, took the turn as
  read and moved its position first — a record landed while the medium was away was handed over to nobody, the
  pipeline running on: a turn's records are read strictly (the seam's `refresh` rejects for a record not read) and
  the position moves once the turn is taken, so the turn is read again after the pause. MANY-4, MANY-20.
  Budgets raised by measure: the main entry 108.05 (108.021 KB, 539 B of it), `/all` 257.35 (257.340 KB, 726 B),
  `/sync` 52 (51.966 KB, 209 B).
- **An insert reads its record once, a full cache evicts by one walk, a key pair is one listing (code review №12,
  cluster 5).** The notes of the sids read and found absent — what tells the engine a record is made where none was
  (`fresh`), so it reads no file to keep its `_id` — were let go of all at once at 4 096: a transaction of 10 000
  inserts read 18 192 record files, not 10 000, and a bulk's page read ahead (`tx[WARM]`) noted none. The notes hold
  a whole batch (`MAX_BATCH`), the oldest let go of one at a time, a page read ahead notes its own, and several
  writers — who write no `fresh` — note nothing. A cache at its bound began a walk of its oldest entries at every
  write, passing again every pinned entry and every hole the walks before had left (an insert into a full cache was a
  tenth slower): the walk is one, kept from a write to the next, never taking the newest. An open asked a key pair
  three times whether its halves and the mark of its making were there: one listing of the store now. The read-only
  gate's `append` made a closure a group where the lease holds, and a write's keys were walked twice, by
  `localIdRule` and by `opOf`: once, `_id` dropped from a whole record and refused from a set in that one walk. A
  bench row, `insert — small record, the cache full`. TXN-5, EVT-7.
  Budgets raised by measure: the main entry 107.5 (107.494 KB, 120 B of it), `/all` 256.65 (256.631 KB, 193 B),
  `/signing` 7.55 (7.534 KB, 73 B), `/encryption` 18.15 (18.116 KB, 70 B), `/versions` 47.35 (47.328 KB, 65 B),
  `/dump` 15 (14.995 KB, 58 B), `/engines` 17.8 (17.800 KB, 57 B).
- **A catalog row is counted once, and nothing is kept where nobody saves (code review №12, cluster 5).** The
  catalog kept every sid put since its last save for a rows store to write, and nothing let them go where no rows
  store was there to: a text catalog (`catalog.json`, the files engine and any fsi), and every catalog of several
  writers and of a follower, which is never saved at all — 101 bytes a record put and taken away, for good (400 000
  of them, 40 MB of nothing). A text store keeps nothing of what changed now (it writes every row), and a catalog
  nobody saves counts and keeps nothing: `stats().catalog.dirty` is 0 under several writers and on a follower. Under
  the deferred window — the default — a record's row was counted at its hold and again as its landing gave it its
  `_id`: a catalog saved one and a half times as often, and a rows store (SQLite, MongoDB, IndexedDB, memory) wrote
  1.65 rows an insert, once without the `_id`. A held row is counted at its landing alone (`put(sid, view, true)`),
  and a rows store writes each row once. The catalog is saved as of the newest position every entry up to which is
  applied (`log.appliedEventId`), so what it holds of a record not landed yet is read again at the next open.
  QUERY-2.
  Budgets raised by measure: the main entry 107.4 (107.377 KB, 147 B of it), `/all` 256.45 (256.442 KB, 141 B),
  `/query` 19.35 (19.305 KB, 106 B), `/versions` 47.3 (47.265 KB, 23 B).
- **An `insertMany` of documents that name no sid reads them in one read; one bound, one list (code review №12,
  cluster 4).** Each document an `insertMany()` or a `bulkWrite()` inserted without a `sid` was a point read of its
  own — the sid minted at its insert, read to see it absent: 500 of 2 012 statements of one call. The sids of a page's
  unnamed documents are minted ahead and read with the named ones in the page's one read (a transaction's
  `tx[MINT](count)`, beside `tx[WARM]`). `/mql`'s bound of a value's depth is taken from the core's
  (`MAX_JSON_DEPTH`), and a test holds a pattern's to the cursor's (`MAX_REGEX`) and the methods walked at the door
  (`WALKED`) to the plugin's methods. The guide said `watch()`, `createIndex()`, `listCollections()` and
  `db.collection()` were an `ArgumentError` that names them: they are not on a collection at all, as it says now.
  TXN-5.
  Budgets raised by measure: the main entry 107.25 (107.233 KB, 79 B of it), `/all` 256.35 (256.305 KB, 159 B),
  `/sync` 51.8 (51.762 KB, 17 B), `/query` 19.25 (19.201 KB, 16 B), `/attachments` 12.35 (12.301 KB, 16 B), `/undo`
  9.55 (9.503 KB, 14 B), `/local` 3.45 (3.409 KB, 14 B), `/cleanup` 4.05 (4.006 KB, 14 B).
- **A pattern the database refuses is refused wherever it is, and nothing of a stored value is a prototype (code
  review №12, cluster 4).** `regex: false` and `limits.pattern` went round two ways: the walk for a pattern stopped,
  silent, past 64 levels, and a filter of 32 `$and`s — one the translation takes, two levels each — ran `^(a+)+$` at
  its bottom for two seconds; and `find().project({ tags: { $elemMatch: { $regex } } })` came after the method's door.
  The walk goes as deep as every level a translation takes (a filter's 32, two a level, around a value's 64) and
  refuses a call deeper than that rather than leaving it unwalked; a FindCursor hands a builder's spec to the
  database's check. A refusal by a setting says which: an `ArgumentError` gains `details` (null by default, and
  `{ setting: 'regex' | 'pattern' | 'batch' | 'stages' }` for /mql's). An exclusion projection and an `$unset` stage
  laid a stored value's own `__proto__` key — a peer's record, a JSON body's — on the copy they handed out, which made
  it the copy's prototype (`profile.admin === true`): a projection leaves it out; /shared's `portable` kept it from
  crossing at all, so the leader ran a follower's filter less the condition the follower's own instance refuses — it
  crosses as an own key now. Four bare RangeErrors of the stack are `ArgumentError`s: a `$not` in a `$not` and an
  `$elemMatch` in an `$elemMatch`, nested by the thousand, went round the filter's count of levels, and a path of
  20 001 segments ended an upsert's and a projection's walks — a dotted path has 64 segments at most, as deep as a
  value nests. MQL-8, MQL-9, MQL-10.
  Budgets raised by measure: `/mql` 24.5 (24.453 KB, 313 B of it), `/all` 256.15 (256.149 KB, 268 B), `/blobs` 7.15
  (7.104 KB, 12 B), `/schema` 9.3 (9.259 KB, 11 B), `/testing` 11.1 (11.054 KB, 11 B), `/locks` 9.05 (9.003 KB, 10 B),
  `/connector/gdrive` 2.75 (2.701 KB, 8 B).
- **What a pipeline makes is bounded in every database (code review №12, cluster 4).** `aggregate()` bounded the
  rows a stage holds and nothing it made or handed out, and `limits.stageRows` changed neither: 23 stages of
  `$set … $concat ['$name', '$name']` (1.1 KB) made a field of ten letters 83 886 080 long and the process died of
  its heap on the sixth row, and an `$unwind` after a `$set` of an array made 10 000 rows of one record under
  `stageRows: 10`. Now a value a stage makes holds 16 777 216 letters at most — a text's own, every key's of an array
  or an object and one each other value, measured once an object where it is laid (a value named twice, a stage after
  a stage, doubles without a copy), a text held to it as `$concat`, `$toLower` and `$toUpper` make it, a `$group`'s
  array as it grows, a computed field of a `find()` projection as a `$project`'s; a pipeline has 100 stages at most
  (an `ArgumentError`) and hands out 100 000 rows, the cursor's own included — `ALX_ERR_STAGE_LIMIT` gains `limit`
  (`'stageRows'`, `'text'`, `'rowsOut'`; `stage: null` for the rows handed out). The database lowers each:
  `mql.limits.text`, `limits.stages`, `limits.rowsOut`; a lowered `stageRows` holds the cursor's leading `$sort` too,
  which holds what it sorts. An update's array index was bounded a path, so a ladder — `tags.1000`, `tags.2000`… a
  thousand paths of 16 KB — made an array of a million elements, 5 MB replicated as one op, and 16 000 paths ended a
  process of 512 MiB: the 1 000 nulls are one budget of the update (an upsert's record and the rest run over it
  after its insert spend one). A `$sort` before a `$limit` as large as the bound sorted every row it held again at
  each better row — 20 000 that came worst first took 37 s, 100 000 never finished, the event loop held throughout:
  it keeps the best rows in a heap, the worst on top, sorts once at the end, and reads a row's keys once (each
  comparison split every path again). `maxTimeMS` is said to be taken and not applied. MQL-7, MQL-9, MQL-10.
  Budgets raised by measure: `/all` 255.9 (255.888 KB, 1034 B of it), `/mql` 24.15 (24.147 KB, 917 B).
- **An open and a close in their order, their observers contained (code review №12, cluster 3).** A logger that
  threw was the operation's failure: at `maintenance.leader` it was an unhandled rejection and the live things were
  never made again, at `storage.slot.held` it failed the open; a logger's level is contained now, as a telemetry
  writer's method is, and the maintenance's chain ends in a catch. The temporary files a crash left were swept with
  the directory's whole listing in hand — a chain's directory keeps a file a landed batch for good, and 200 000 of
  them cost every writer's open 76 MB and 180 ms that `close()` then waited for — and the lock was let go of while the
  sweep still ran, so it could unlink the next holder's own temporary files: a sweep reads its directory as it lists
  it (`fsi.sweep(dir, { signal })`, `db.sweep({ signal })`, the wrappers passing the signal on), and a close stops it
  and lets the lock go only after it, and after the count of the reservations and the sweep of the lock names' counts.
  A kv key that ends as a temporary file does (`report.tmp~`) was hidden from its namespace's listing and taken away by
  the next sweep: `isKvKey` refuses it. A mark of a key pair's making that a crash left beside a whole pair stayed, and
  would let a half lost later be made again in silence: it goes at the next load. A second open of a database this
  process was still opening judged it half made — `closeDuplicates` failed with a bare TypeError, or closed the
  first in the middle of its open: it is judged once that open is done (src/registry.js `openingAt`). A pipeline's
  batch that waited at a plain close was told as `ALX_ERR_PIPELINE_FAILED` (`ALX_ERR_CLOSED`): a pipeline stops with its
  database now, through its closers, its queue left for the next start. A step of a close that takes five seconds is
  said while it runs (`close.step.slow`, which step), and a connector that fails to cancel at a close says so
  (`connector.cancel.failed`). SEC-8, BACK-6, TEL-4, PIPE-4.
  Budgets raised by measure: the main entry 107.2 (107.150 KB, 376 B of it), `/all` 254.9 (254.878 KB, 389 B),
  `/pipeline` 5.1 (5.066 KB, 60 B), `/connector` 11.65 (11.606 KB, 31 B), `/signing` 7.5 (7.454 KB, 25 B), `/dump`
  14.95 (14.918 KB, 24 B), `/layered` 1.8 (1.752 KB, 19 B), `/memory` 6.9 (6.854 KB, 17 B).
- **Nothing from outside fences the instances of a database several write (code review №12, cluster 2).** A
  `dropDatabase()` of such a database took the engine's lease before it asked whether a slot was held: it refused
  as it should (`ALX_ERR_LOCKED`), but over MongoDB the lease's generation was one up already, and every instance
  opened before it lost its lease at its next write — read-only until restarted. `copyEngine()` (and so
  `rotateAtRest()`) never asked at all: it copied a live database of several writers, slots and all, behind their
  backs, and fenced them the same way. The slots are asked before any lock now — one helper for an open, a drop and a
  copy (`refuseHeldSlots`) — and a copy of such a database is refused (`ALX_ERR_MANY_WRITERS`, `details.feature:
  'copy'`, `path`). An open of several writers that failed after it marked the database (`writers.json`) left the
  mark, and the next plain open was refused although nobody had written it as several: the mark it made is taken
  off where no slot is held. An encrypted record is one node's — sealed under that node's key — and under several
  writers every instance is a node of its own: what one sealed, the next could not read, nor the same process back
  as another slot, and the error was the cipher's own, with no code (`ERR_OSSL_RSA_OAEP_DECODING_ERROR`).
  `encrypted: true` under `writers: 'many'` is refused (`ALX_ERR_MANY_WRITERS`, `'encrypted'`), and a sealed record
  this node's key does not open is `ALX_ERR_DECRYPT_FAILED` with its `sid` and `reason: 'key'`, under one writer too.
  What is a node's — its local documents, the nodes it dials, its keys — is its slot's: an instance that took the
  first free slot rather than one it names says so once, at the first such write (`storage.slot.unnamed`). MANY-3,
  MANY-11.
  Budgets raised by measure: the main entry 106.8 (106.785 KB, 575 B of it), `/all` 254.5 (254.500 KB, 685 B),
  `/engines` 17.75 (17.713 KB, 380 B), `/encryption` 18.05 (18.020 KB, 365 B), `/versions` 47.25 (47.223 KB, 348 B),
  `/dump` 14.9 (14.895 KB, 341 B), `/idb` 10.75 (10.710 KB, 143 B).
- **What several writers land is what the medium holds (code review №12, cluster 1).** Five ways an instance of
  `writers: 'many'` came to read, or to leave on the medium, something no write made. A group given up after a
  conflict left its staged set to the next group handed its seqs — a peer's page, which stages nothing — and that
  group laid it: the instance read a write that never landed and its slot's chain named a block that never landed
  (`validate()` false, after a reopen too); a staged set is now the group's own. A conflict's reread that failed was
  logged and passed, and a holder this instance had not heard yet had no row here: its reservation went as an
  orphan's, and two records held one unique value; the reread is strict now — a holder is judged only from its
  record as read, and a read that fails is the write's failure. A record read before a write of this instance landed
  was laid over that write when the read answered late: the instance read its own acknowledged write undone until
  the record moved again; a reading now leaves alone what landed here since it began. A record held after a peer's
  page failed to land could not be written by its instance until the next open — its entry kept no rev, and every
  try met the conflict with the medium healthy; the instance now lands the held batch again itself, in the
  background (`storage.held.landed`, `storage.held.failed`), or at once where a local write meets one of its
  records. And a reservation a record let go of was removed by its value alone, another instance's holder's too: it
  goes now only where it names the holder judged. MANY-2, MANY-15, MANY-17, MANY-21.
  Budgets raised by measure: the main entry 106.25 (106.224 KB, 579 B of it), `/all` 253.85 (253.831 KB, 544 B).
- **A temporary file a crash left is removed.** The files engine writes what the log does not replay — its index,
  `node.json`, the catalog, a blob, a reservation — to a temporary file and renames it into place; a process killed
  between the two left that file behind for good: nothing listed it, nothing removed it, and every crash in that
  window added one. The next open that takes the database's lock sweeps them, in the background (`storage.temp.swept`
  says how many; `close()` waits for it): a backend may have `sweep(dir)` — `node:fs` does, and `withSync`,
  `atRest()` and `layered()` pass it on — the files engine's database `sweep()`, over every directory that takes an
  atomic write. A temporary name carries its process's own mark now (its pid and when it began: a pid alone is 1 in
  every container), so a sweep never takes a file that is on its way to its name. Never under `lock: false`: only the
  lock says that no other process writes the directory.
  Budgets raised by measure: the main entry 105.7 (105.658 KB, 212 B of it), `/all` 252.45 (252.417 KB, 250 B),
  `/layered` 1.75 (1.733 KB, 39 B), `/encryption` 17.7 (17.663 KB, 27 B), `/chain` 4.35 (4.301 KB, 14 B); and how
  far the core and every block bundled together may be from `/all`, 0.3 → 0.35 KB — they are 309 B apart where
  they were 256 (the composite carries `/layered`, `/all` does not), now held to `/all`'s measured bytes, not to
  its figure rounded to a tenth.
- **A connector's checkpoint is written before its database's engine closes.** A connector was canceled by the
  database's `close` event, which is told last — after the engine closed — and never waited for: a push that was
  with the backend when `close()` was called ended afterwards, and its checkpoint was saved into nothing
  (`connector.checkpoint.failed`, or no word at all), so the next start pushed the rows again. `close()` cancels
  the connectors first and waits for them — what is in flight ends, the checkpoint is written — and closes the
  engine after. Budgets raised by measure: the main entry 105.5 (105.451 KB, 49 B of it), `/connector` 11.6 (11.576
  KB, 139 B), `/all` 252.2 (252.173 KB, 61 B).
- **A node whose first open was killed between the two files of a key pair opens again (code review №11, 12.7:
  `SIGKILL` after every file the files engine writes).** A new node writes its signing pair and its sealing pair, a
  file a half. A process killed after the public half left a directory that refused every open after
  (`ALX_ERR_KEYS_INCOMPLETE`): half a pair is never replaced, since a private key lost must not be hidden behind a
  new one. A pair being made is marked now (`<public file>.making`, put before the first half and removed after the
  second): under the mark, what is there of the pair was never used — the open that made it did not finish — and
  the pair is made again. Half a pair with no mark is refused as before. Budgets raised by measure: `/all` 250.95
  (250.918 KB, 54 B of it), `/signing` 7.45 (7.430 KB, 51 B), `/engines` 17.35 (17.326 KB, 45 B), `/dump` 14.55
  (14.511 KB, 44 B), `/encryption` 17.65 (17.637 KB, 40 B).
- **A SQLite file held by another connection is said with a code (code review №11, 12.5: three processes over one
  file).** A write that waited `busy_timeout` (5 s) for the file's write lock — another process in a long
  transaction, a backup — rejected with the driver's bare `database is locked`. It rejects with
  `ALX_ERR_ENGINE_UNREACHABLE` (`reason: 'busy'`, `ms`, SQLite's failure as `cause`): nothing of it landed, and the
  instance writes on. A lock held for less is waited out, as before.
- **An opener no longer hangs for a minute behind a holder frozen inside a MongoDB transaction (code review №11,
  12.4: a real `SIGSTOP`).** A slot's holder writes its lease document first in every transaction, which is what
  keeps a takeover from landing beside it. A holder stopped in the middle of one keeps that document locked until
  the server ends the transaction (`transactionLifetimeLimitSeconds`: 58 and 85 s measured against a replica set),
  and the statement that takes a lease waited behind it for as long: an open with `lock: 'fail'` took a minute to
  say the slot was held, and a wait ran past its `timeout`. The statement is given a third of the lease on the
  server (`maxTimeMS`) — less where the wait has less left, a second at least — and one that ran out of it is the lock held: the opener
  is told in 0.6 s. The slot itself is free when the server ends the transaction — said in the guide.
- **An upload over a link no longer spins a timer every millisecond (code review №11, G-16).** The call that
  carries an attachment's bytes up is bounded by no clock of the link's (a default of seconds failed a long upload
  for good), so it asked for the longest a timer takes, 2^31 − 1 ms. wrpc keeps a call's deadline on a timer of its
  own and rounds it up by a thirty-second: past 2^31 − 1 Node.js sets a timer to 1 ms, and it fired — and warned
  (`TimeoutOverflowWarning`, 4 000 of them in one run of the suite) — every millisecond for as long as the upload
  lasted. The call asks for 2^30 ms, twelve days.
- **A follower's `shared.locks` is held by the lease the shared database was asked for, and a write over a dead
  wrpc transport is told as never sent.** Two things of `/shared`. A follower's own database is opened without a
  lock, and `shared.locks` took its lease from that database: `openShared({ lock: { staleAfter, poll } })` was
  ignored on a follower, whose named locks lived 30 s and polled every 100 ms whatever was asked; the lock store
  takes the facade's `lock` now (held to numbers a timer takes). And `createSharedChannel()` never said
  `sent: false`: wrpc answers a call on a dead transport with a 503 and no such word, so a follower's write made
  after the leader's socket had closed — which went nowhere — rejected `ALX_ERR_LEADER_LOST` with
  `maybeApplied: true`. The channel reads wrpc's own mark of a packet its transport refused at once (the 503 whose
  cause is the transport's `ClosedError`) and says `sent: false`, so the write is tried again at the next leader; a
  call cut by a connection that closed under it still says nothing, and is never run twice.
- **A named lock goes to the instance that came first.** Among instances a name had no order: whoever polled first
  after a release took it, so of ten instances waiting for one name the one that had waited longest could wait for
  good (0 of 12 rounds granted in the order asked; every waiter polling the lock, 657 reads in a third of a second
  where ten waited). An instance that waits keeps a TICKET in the medium now — `<name>~<when>~<id>` in a new kv
  namespace `waits`, its body a lock's, written again every third of the waiter's lease, stale as a lock is and
  taken out by whoever meets it so; over MongoDB a document of a new collection `waits` (`since` and `seen` the
  server's clock, a TTL on `seen`) — and the lock is asked for only by the one with no live ticket before its own.
  A newcomer that will not wait passes none: `ifAvailable` answers `fn(null)` while another instance waits for the
  name, free or not. The head of the line polls the lock alone, as a lone waiter did, and the k-th in line looks
  every k polls: 12 of 12 rounds in order, 266 reads. The tickets order, the lock's exclusive create still excludes
  — clocks apart cost a place in line, never two holders. A slot of several writers stands in no line (it is tried,
  the next one tried), nor does a wait over a port (a try a call). `engine.mutex(name, { queue: false })` asks past
  the line. Held against a real MongoDB too (six waiters, five rounds: in order). The `waits` namespace is the
  medium's as `locks` is: a follower writes it, a slot's handle is not asked for it, `copyEngine()` leaves it
  behind, `remove(path)` sweeps it. Budgets raised by measure: the main entry 103.1 (103.088 KB, 521 B of it), `/all`
  248.65 (248.630 KB, 506 B), `/locks` 8.1 (8.083 KB, 492 B), `/engines` 16.95 (16.920 KB, 482 B), `/encryption` 17.45
  (17.443 KB, 482 B), `/dump` 14.35 (14.332 KB, 450 B), `/idb` 10.3 (10.257 KB, 18 B).
- **A named lock leaves nothing behind for good.** Every name ever asked of `db.locks` stayed: in the instance, an
  async context a name (434 B each, measured over 20 000 names), and in the medium its count — a key of the `locks`
  kv namespace, a file of the files engine, a document of MongoDB's `mutexes` — so a lock an order or a tenant grew
  a database without bound. One async context tells every name's `fn` apart now (`taskScope().holds(tag)`), and a
  name's count is kept a week: every instance takes the counts older than that out of the `locks` namespace at its
  first release and every 256th after (a name locked now is skipped; a failure is the `locks.sweep.failed` warning,
  never a release's), and MongoDB's documents go by a TTL index on `expires` — a release lapses its document a
  millisecond back on the server's clock, where it was the epoch. A name asked for again after its count went is
  granted from the clock, above every token it handed out. The database's own lease document is never swept: its
  generation is the fence. Budgets raised by measure: the main entry 102.6 (102.579 KB, 158 B of it), `/locks` 7.65
  (7.603 KB, 223 B), `/all` 248.15 (248.136 KB, 211 B).
- **A fencing token never comes again: the clock is in it.** `lock.token` of a named lock was a count, one up at
  every grant — and over the `locks` kv namespace a count can go BACK: the kv has no compare-and-set, so a holder
  whose write of the count stalled past its lease (a process stopped, a mount that hung) laid its old number over
  the newer ones, and the next holder was handed a token handed out before (6, 7, then 7 again) — the one thing a
  fencing token must not do. A token is now the larger of one above the name's last and the clock in milliseconds,
  the holder's read a tick past the making of its lock (so two grants never count in one millisecond; a millisecond
  at most, at a grant) and over MongoDB the server's own (`$toLong` of `$$NOW`, in the statement that takes the
  document). So a token is a large number whose ORDER alone means something: it is no longer `1` at a name's first
  grant, nor one above the last. The count is kept as `{ gen, at }`. Tokens stay in order while the instances'
  clocks agree to within the time between two grants. MongoDB's lease and its named locks are made, taken and
  waited for in ONE statement now (`findOneAndUpdate` by the key, upserted, its pipeline taking a document that
  lapsed and laying a live one back as it is): it was an `insertOne` that failed and then a second statement — two
  round trips a poll of everyone who waits — and a new lease's first expiry was on the client's clock for a round
  trip; no client clock is trusted now. The database's own generation (the fence) stays a count. Held against a
  real server: it refuses `$expr` in the predicate of an upsert (code 224), which the fake did not say and now
  does. Budgets raised by measure: the main entry 102.45 (102.425 KB, 56 B of it), `/locks` 7.4 (7.385 KB, 49 B).
- **Two containers given one host name no longer take each other's live lock.** A lock key is stale at once where
  its process is known gone — another pid of this host that is dead, or this very pid with another start time, "the
  pid's last incarnation". "This host" was `os.hostname()` alone, and a pid is a pid of one pid namespace: two
  containers with the same `hostname:` over one volume each run as pid 1, started at their own time, so each read
  the other's live `lock.json` as its own pid's earlier incarnation and took it over at the open — two writers of
  one directory, which is what the lock exists to prevent. A lock names the SPACE its pid is a pid of now (`space`:
  on Linux the kernel's boot id and the pid namespace, `/proc/sys/kernel/random/boot_id` and `/proc/self/ns/pid`;
  `null` where the platform tells neither), and a lock of another space is judged as another host's is: by its
  beat alone. The cost is a container that crashed: the next one waits out the lease (`lock.staleAfter`, 30 s)
  where a restart under the same pid was taken over at once — it cannot see whether that process is gone. The same
  for a named lock of the `locks` namespace, a slot and a claim. Budgets raised by measure: `/sync` 51.65 (51.604 KB,
  8 B of it).
- **A stale lock is taken over under a claim on the lock that was read, a store that fails loses no lease, and a
  listener that throws ends no beat.** Three things of the lock key's lease (the database's `lock.json`, a named
  lock of the `locks` namespace, a slot). (1) The takeover's guard was ONE key for every incarnation of the lock,
  and a stale guard — its opener died mid-takeover — was taken by a read, a remove and a create, which two openers
  could each do: both then held the database (20 of 400 seeded orders of three openers' calls, 6 of 400 of two's).
  The right to move a lock is now a CLAIM on the incarnation that was read, `lock.json.takeover.<id>` (a named
  lock's `<name>~takeover~<id>`), made exclusively: two openers that judged one lock stale cannot both make it, one
  made for an incarnation that is gone moves nothing, and a claim an opener died holding is moved the same way,
  under a claim on its own incarnation (three deep at most). `isLockKey` takes the claims by their prefix. A holder
  lets go under the claim on its own id too: `release()` read the lock and removed it in two calls with nothing held
  between, and removed the lock an opener had just taken over (6 of 400 orders). (2) A holder past two thirds of its
  lease takes its lock again, and a STORE that failed there was a lost lease after one call — the database read-only
  for good (`ALX_ERR_READ_ONLY`) with `lock.json` still naming it and nobody else in. A store's failure is no other
  opener: the lease stays `late`, the write that asked is refused with the store's error, the lock is asked for
  again every `lock.poll` ms, and the database writes on once the store answers; `ALX_ERR_LEASE_LOST` is `reason:
  'taken'` alone for the lock key (`'late'` stays the engine's lease's, MongoDB's). A slot's lock, whose holder the
  medium asks at every write, does the same. A named lock of `/locks` does not — nothing asks it before its holder's
  work goes on — and is still told lost there (`ALX_ERR_LOCK_LOST`, `reason: 'late'`), while the lock is its own.
  (3) A listener of the lease was called bare: one that threw ended the kv lease's beats (the lease lapsed unsaid,
  `stats().lock.lost` false), and over MongoDB a `renewed` that threw was read as a renewal that failed — late, then
  lost, with the server holding the lease. Each listener is contained. Nothing is published: a `lock.json.takeover`
  an earlier build left is no key of the lock any more and is removed by hand. Budgets raised by measure: the main
  entry 102.4 (102.366 KB, 296 B of it), `/all` 247.95 (247.913 KB, 340 B), `/locks` 7.35 (7.326 KB, 307 B),
  `/encryption` 17 (16.950 KB, 285 B), `/engines` 16.45 (16.429 KB, 276 B), `/dump` 13.9 (13.868 KB, 273 B).
- **A wait for a named lock that is given up says the time that was asked for.** `ALX_ERR_LOCKED` of a
  `db.locks.request(name, { timeout })` over the `locks` kv namespace said "still held after 39 ms" for a timeout of
  40: the message was made from what was left of the time when the key was asked for, a millisecond or more short.
  It names the timeout its caller gave.
- **A transaction run again after a conflict tells what it did once.** Under several writers a conflict runs a
  transaction's `fn` again over the records as they are now; a bulk's verdicts (`bulkInsert`, `bulkUpsert`,
  `bulkDelete`), the fields `migrate()` laid again and `/mql`'s counts and ids (`matchedCount`, `modifiedCount`,
  `deletedCount`, `insertMany`'s ids) were gathered outside `fn` and counted every try — `updateOne` answered
  `matchedCount: 3`. They are the try's that landed now, and `transact()` says that `fn` may run again. MANY-9. Budgets
  raised by measure: `/all` 242.1 (242.082 KB, 106 B of it), `/mql` 18.45 (18.403 KB, 73 B).
- **An update operator of `/mql` gives one verdict, over a field and over a path into one; a Date in an expression
  is a Date.** The driver syntax ran an operator over a field (`count`) through syncom's own operators and over a
  path into a field (`o.count`) through a second implementation of them, written anew — and the two had parted in
  one `updateOne`: over a path, `$min` and `$max` compared a number with a text, and `$push` took `$sort: "asc"`,
  `$slice: 1.5` and `$position: "x"`, each of which the core refuses over a field. `applyTo` runs `$push` with its
  modifiers and `$min`/`$max` through the core's `pushOf`, `pushedInto` and `better` now (src/operators.js exports
  them); the copies are gone. And the zone had two meanings of "a plain object": the expressions' took a Date for
  one, so `{ $gte: ['$at', new Date(…)] }` compared against an object of no fields — always false — and a Date
  projected as a literal read `{}`. One `isPlainObject`, one `valueOf` and one `refuse` a zone now (src/mql/base.js):
  a Date in an expression is the ISO text it is stored and compared as. Budgets raised by measure: `/mql` 21.7 (21.661
  KB, 2649 B of it).
- **A live thing of the maintenance that throws no longer takes the others, or the process, with it.** With
  several writers, what writes for the whole database follows the named lock `@maintenance` through
  `db.maintenance.live(make)`: at every change of the lock each live thing is stopped and made again. One whose
  `make` threw there ended the walk — every live thing after it was left unmade on the new leader, a pipeline or a
  cleanup among them, with no word in any log — and the throw went up a promise nobody held: an unhandled rejection,
  which ends a Node.js process by default. Each live thing is made and stopped on its own now: a `make` that throws,
  a stop it promised that fails and a stop that throws are said (`maintenance.live.failed`,
  `maintenance.stop.failed`, warn) and the rest are made as ever. The change of the lock is said too
  (`maintenance.leader { leader, token }`, info), and `stats().maintenance` answers `{ leader, changes, live }`.
  Budgets raised by measure: the main entry 101.9 (101.851 KB, 182 B of it), `/all` 247.45 (247.425 KB, 161 B).
- **What another instance wrote is read again in pages, and a change stream that keeps ending is one loss.** A
  follower, and every instance of several writers, read each change it heard with a read of its own, one after
  another: MongoDB's change stream tells of one document a message, so a transaction of a thousand records was a
  thousand reads on every instance that heard it. The records heard wait as a set now — each once — and are read
  a page of 500 a read, from the next turn of the event loop on (the messages of one write set come in one turn);
  past 50 000 waiting, every record is read again instead. And a stream that ENDED was subscribed again at once,
  told (`ALX_ERR_FOLLOW_LOST`) and followed by a reading of every record, each time: over a medium that is down —
  every stream it is asked for ends — that was 720 events, subscriptions and readings in 300 ms. A loss is told
  once now: the stream is asked for again at once, then after a pause (0.25 s doubled at every try, jittered, 30 s
  at most; a timer `close()` clears), one reading of every record is queued at a time, and `follow.recovered`
  (`ms`) says when it follows again — a reading finished over a stream still up. Where no stream is to be had when
  it is asked for, it is asked for again after the pause (it was never asked for again). `stats().follow` counts
  `lost` and `recovered`. Budgets raised by measure: the main entry 100.85 (100.808 KB, 469 B of it), `/all` 245.95
  (245.902 KB, 422 B).
- **An instance of several writers no longer checks every record against the chain at its open.** Such an
  instance builds its catalog from the records at EVERY open (none saves one), and it verified each record against
  its chain block on the way: a block read and two hashes a record — a block a record there — through a cache of
  eight blocks that a walk in sid order over blocks laid in write order missed almost every time. One more instance
  of `writers: 'many'` over SQLite opened in 0.8 s over 10 000 records, 4.4 s over 20 000 and 8.3 s over 30 000; it
  takes 54, 92 and 166 ms now (the same machine, the review's probe). The rebuild of several writers — and their
  reading of every record again after a lost change stream — puts the rows alone and keeps no entry
  (`EntryStore.index(sid, stored, { verify: false })`); a record is held to its block when it is READ, as any cold
  read: one edited under its block is `ALX_ERR_INTEGRITY` there, as before. One writer's rebuild (an open with no
  catalog to read back) checks every record still and leaves out one that fails — over blocks kept by the records
  they name now (16 384 between them, the least lately used let go of first) instead of the last eight whatever
  they held: a block is read once a batch there, not once a record. `bench/engines.js` measures the open of one
  more instance of several writers, chain on, over 10 000 and 50 000 records (24 and 4 opens a second).
  Budgets raised by measure: the main entry 100.35 (100.350 KB, 161 B of it), `/all` 245.5 (245.490 KB, 111 B).
- **A pipeline of several writers handles every instance's writes, and no longer begins anew at a change of
  leader.** Under `db.maintenance` it followed the op log of the instance that led — its own slot's ops alone — so
  the writes of every other instance were never handed to the handler, and each new leader, whose log is another
  epoch, handed every record of the source over again: a handler with effects outside the database repeated them.
  With `writers: 'many'` the turns are now the entries of the SHARED LOG's topic (`sync.sharedLog`): every
  instance's writes in the one order the medium gave them, read by the holder of the maintenance from a checkpoint
  that is a position of the topic and the database's (`{ topic, at }` in the `pipeline` kv namespace), so the next
  leader reads on from it. A batch there is `{ sids, changes: null, … }` — the handler reads the records, which are
  read again from the engine first (the instance that wrote them landed them before it appended the entry; this one
  may not have heard). Without a shared log `createPipeline()` is `ALX_ERR_MANY_WRITERS`
  (`details.feature: 'pipeline'`); a position the topic no longer has (trimmed past it: `pipeline.position.lost`) is
  a rebuild, every record once; a read that fails is read again, backed off (`pipeline.read.failed`).
  `PipelineBatch.eventId` is `string | null`. Budgets raised by measure: the main entry 100.2 (100.192 KB, 59 B of
  it), `/pipeline` 5 (4.955 KB, 866 B), `/all` 245.4 (245.382 KB, 313 B), `/sync` 51.6 (51.597 KB, 224 B).
- **An instance of several writers no longer hosts from its own log.** With `writers: 'many'` an instance's op log
  holds its own slot's ops alone, and `sync.unit()` without `sync.sharedLog` served a feed from it: a client of one
  instance never received a record another instance made, and received an update of such a record without its
  `write` — a partial record, with no error anywhere. Hosting takes the log the instances share now:
  `sync.unit()` without one is `ALX_ERR_MANY_WRITERS` (`details.feature: 'hosting'`). Over a shared log every
  instance hosts as before — MongoDB's `mongoSharedLog()`, or any log of wrpc's BrokerLog shape, over SQLite and
  IndexedDB too (tested there). Budgets raised by measure: `/sync` 51.4 (51.378 KB, 97 B of it), `/all` 245.1 (245.076
  KB, 88 B).
- **An open no longer drops the reservations another instance checks (several writers).** The marker of the keys
  the storage reserves is the database's, and it was derived from each opener's own schema: with `writers: 'many'`
  an instance whose schema lacked a unique key — the old build while a deploy rolls — dropped every reservation of
  it, the next instance that named it backfilled them all again, and between the two the values were guarded by the
  catalogs' pre-checks alone. With several writers an open now only ADDS keys (the marker keeps every key some
  instance checks), a key is dropped by the instance that holds the maintenance alone, at a change of its
  collections, and one instance at a time moves the marker (the named lock `@uniques`, taken only where there is
  something to move, the marker read again under it). Budgets raised by measure: the main entry 99.35 (99.326 KB, 114
  B of it), `/all` 244.1 (244.053 KB, 117 B).
- **What a write set removes says what its writer judged (several writers).** Two removals knew nothing of what
  another instance had done since they were decided. A tombstone's fold removed the record by its sid: the
  maintenance leader judged it from a catalog row the change stream updates later, so a record another instance had
  REVIVED meanwhile went with the tombstone — an acknowledged write gone, both instances reading `null`. And the
  repair of an orphan reservation removed it by its value: one a third instance had claimed between the judgment and
  the removal was deleted, the retry claimed the value again, and two records held one unique value. A removal may
  now be `[sid, rev]` — the record goes only at the rev it was judged at, another rev failing the set with
  `ALX_ERR_WRITE_CONFLICT` (MongoDB, SQLite, IndexedDB; `EntryStore.foldMany` under several writers, a conflict left
  for the next sweep) — and a reservation's removal may name the holder it judged as a fourth cell
  (`[entity, key, value, sid]`: taken only where its row still names that sid, on every engine that keeps
  reservations). Budgets raised by measure: the main entry 99.25 (99.215 KB, 137 B of it), `/idb` 9.95 (9.914 KB, 279
  B), `/all` 243.95 (243.938 KB, 158 B), `/memory` 6.85 (6.808 KB, 18 B).
- **A peer's page whose landing failed is replayed under several writers too.** With `writers: 'many'` a log group
  was marked applied as it was appended — right for a local write, whose records land in the group's transaction,
  wrong for a peer's page and a joined snapshot, whose records land after it: a landing that then failed (a disk
  full, a quota, a conflict past its retries) left the group marked, the next roll sealed it, and no open replayed
  it. The peer had been answered, so it kept the write nowhere: gone from the records while every other node held
  it. A group that staged nothing is now marked applied by the path that landed its records, as with one writer
  (`ALX_ERR_UNPERSISTED`, held in memory, replayed at the next open). The retries of such a landing pause as a local
  write's do (eight rounds took a millisecond and met the same writer eight times), and a change heard from another
  instance no longer drops an entry held for the replay. Budgets raised by measure: the main entry 99.1 (99.081 KB, 46
  B of it), `/all` 243.8 (243.784 KB, 65 B).
- **What one writer alone may do is refused under several, as the code now says it is.** `branch()` and
  `openShared()` opened over `writers: 'many'` — a fork is read off one writer's log and catalog at a point no other
  instance moves, and a leader with its followers is one writer: both are `ALX_ERR_MANY_WRITERS` now
  (`details.feature` `'branch'`, `'shared'`), beside `tag()`, a database with tags, `drop()` and `replicate()`. The
  typings said "the versions plugin, `drop()` and a follower" (the versions plugin's history reads on, a follower is
  a `TypeError`, a connector was missing). A dump is imported as any other write — held by a test — and
  `rotateAtRest()` has nothing to rotate: a database sealed at rest is one writer's. Budgets raised by measure:
  `/shared` 10.15 (10.105 KB, 100 B of it), `/branch` 7.85 (7.817 KB, 84 B).
- **What several writers are asked is checked at the door.** Options that were taken and then not acted on, or acted
  on wrongly: `writers: 'many'` with `lock: false` opened and `db.stats()` threw a bare `TypeError` (a slot is held by
  a lock whatever is asked — refused now, as is `closeDuplicates`, which closed nothing); `{ mode: 'one', slots, … }`
  was returned before its other keys were read (a slot's option with one writer is a `TypeError`); a unique key's own
  `check: 'catalog'` passed under several writers, where each instance has a catalog of its own, so two instances
  took one value (refused at the open and at `addCollections()`); `lock.signal` cut a wait for the lock and not one
  for a slot (`acquireSlot` and MongoDB's lease wait take it now, sleep a jittered `poll`, and read the signal before
  every try; `db.maintenance`'s close waits for its ask). And `lock.staleAfter`, which became a timer's period with
  the lease, took any positive number: `Infinity`, `2 ** 33` or `0.5` beat the lock every millisecond with a
  `TimeoutOverflowWarning` each — `staleAfter` is 30 to 2 147 483 647 ms now and `poll` 1 to 2 147 483 647, and
  MongoDB's lease refuses a length that is no number before the server hears of it (it is an operand of the server's
  clock). Budgets raised by measure: the main entry 99.05 (99.036 KB, 211 B of it), `/all` 243.75 (243.721 KB, 243 B),
  `/locks` 7.05 (7.007 KB, 7 B).
- **A database several instances write is one database: its slots' origins its own, one name.** Each slot is a node,
  and a slot knew its own origin alone: a peer's op that named a SIBLING slot's origin was applied and logged by
  another slot — two different ops under one `(origin, seq)`, which every reader of the feed then refused as an
  equivocation (one writer has always taken its own origin from a peer as a duplicate). A slot now says its node in
  the database's root namespace (`slot.<name>.json`, `{ origin }`) and every instance reads them — again at the first
  page that names an origin it never met, so a slot taken later is known — and `admit` takes any slot's origin as the
  database's own: a duplicate, neither applied nor logged. And the name: `name.json` was read through the slot's
  view, so each slot kept a name of its own and a second instance under another name opened; it is the root's now,
  `ALX_ERR_NAME_MISMATCH` across slots as for one writer. Budgets raised by measure: the main entry 98.85 (98.830 KB,
  368 B of it), `/all` 243.5 (243.483 KB, 360 B).
- **One writer and several never write one database at once.** The lock of one writer and the slots of several were
  two exclusions that never asked each other: a default `createDatabase()` — a script, a tool, an instance left on
  the old option — opened beside live `writers: 'many'` instances. Over SQLite and IndexedDB both wrote, one of them
  at no `rev` (lost updates); over MongoDB the one writer's lease, a generation up, fenced every slot
  (`ALX_ERR_LEASE_LOST` on the whole fleet). The first `'many'` open now MARKS the database (`writers.json` of its
  root namespace, kept) and reads one writer's lock before the mark and again with its slot held
  (`ALX_ERR_LOCKED` while one writer holds the database); an open without `writers: 'many'` is refused while the mark
  is there — `ALX_ERR_MANY_WRITERS` with `details.feature: 'one'`, before it takes the lock or the engine's lease —
  and `writers: 'one'` given by name makes the database one writer's again, refused while any slot is held.
  `dropDatabase()` knows such a database by its mark (it held no identity in its root and read as "no database") and
  drops it while no slot is held. A lock is read, never taken, to look: `peekLock()` and `heldNames()`
  (src/lock.js, src/named-lock.js), Web Locks through `query()`, and an engine that holds leases itself says
  `db.held(prefix)` → `{ lock, names }` (MongoDB, on the server's clock). Budgets raised by measure: the
  main entry 98.5 (98.471 KB, 1004 B of it), `/all` 243.15 (243.132 KB, 978 B), `/locks` 7 (7.000 KB, 452 B),
  `/encryption` 16.7 (16.666 KB, 197 B), `/engines` 16.05 (16.002 KB, 160 B), `/dump` 13.6 (13.574 KB, 139 B),
  `/blobs` 7.1 (7.063 KB, 15 B).
- **A slot is its holder's where a write lands (several writers).** A slot of `writers: 'many'` is held by a named
  lock, and nothing asked that lock before a write: an instance away past its lease — a process stopped, an event
  loop blocked, a laptop asleep — came back and wrote on while the next instance held its slot, under the same
  origin. Both writes were answered, and one op lay over the other in the slot's log (MongoDB wiped the entries at
  and past its first seq, SQLite replaced the row): an acknowledged op gone from the log, the stream's chain broken
  for every peer. The slot's handle is now opened as the HOLDER of its lock — `engine.open(path, { slot, holder })`,
  `holder` what the lock answered (`EngineMutex.holder`, MongoDB's `{ name, owner, gen }`; `{ name, id }` of a lock
  kept in the `locks` kv namespace; none under Web Locks, which are never lost) — and the MEDIUM refuses a write of a
  holder it no longer knows: `ALX_ERR_LEASE_LOST` with `slot`, nothing landed, the instance read-only at once
  instead of at its lease's next renewal. MongoDB writes to the lock's document inside every transaction of the
  handle (a write, so a takeover and the transaction conflict; a read would leave a window between the snapshot and
  the commit) and wipes after a failed group under the same check; SQLite and IndexedDB read the lock's row first in
  every writing transaction, under the transaction's own write lock. A handle opened without a holder — one writer,
  a tool reading a slot's log — is as it was. Budgets raised by measure: the main entry 97.5 (97.490 KB, 94 B of it),
  `/idb` 9.65 (9.642 KB, 261 B), `/locks` 6.6 (6.559 KB, 48 B), `/all` 242.2 (242.177 KB, 97 B).
- **`diffSpans` never pairs a block's slot with an embed.** The diff read a block marker's slot and an embed's as one
  character, so a block that gave way to an image could stay as the image's slot, the marker set over it. The field
  keeps marks on a block's slot that no reading shows; they came to show on the image, and a peer's change to the image
  the diff stood for went with the slot it cut. Two Quill editors bolding an image while the other joined lines parted
  that way. A block's slot is now a character of its own to the diff, and one paired with text is a cut and an insert.
- **An editor's edit that is no delta reloads the editor.** `createTextBinding` checked what the adapter reported
  outside its `try`: an embed in the editor's own shape (Quill's `{ insert: { image } }` where the binding takes
  `{ insert: { embed } }`) threw `ALX_ERR_INVALID_ARGUMENT` into the editor's call, the editor kept a character the
  field lacked, and every edit after it landed one place off on every node. It is now a failure like a refused one:
  `onError` hears it and the editor is read from the field again.
- **Nothing goes to a host that asks for proof of the key before the proof.** The dialer signed the challenge after it
  had taken the host as greeted, so an op that landed in between — a bootstrap's word, a write — was pushed first and
  refused 403 `UNPROVEN`, told as an `error`, the peer behind until it recovered; the bytes owed went the same way. The
  pushes and the uploads to such a host now wait for the proof. Budgets, by measure: `/all` 212.85 → 212.9 KB (212.862
  measured, 47 B of it), `/sync` 51.05 → 51.1 (51.059, 36 B).
- **An op written while a peer is caught up is pushed.** After a failed push the next one goes by the host's vector. An
  op written while that push was under way was neither in it nor queued: the host lacked it until the next `hello`,
  while `awaitInSync()` resolved and `peers()` said nothing was pending. The same held for `sync()` and a handshake.
- **A joined state goes to nobody that has it.** A client that had joined one hub and was handed to another of the same
  shared log pushed it the whole state back, and the hub passed it on to every client: 20 clients with 200 records made
  80 000 `merge` ops of each other's and grew the hub's log twentyfold, at every move. The word a client gives on a
  state went the same way. A push leaves a state out where the receiver's vector covers all its words name, whoever it
  was joined from; a host that lacks any of it is still given the whole.
- **A hub tells a gap again after a restart.** It told one once in its life.
- **The word on a joined state is taken whenever the node that said it is read.** An `advance` granted what it covers
  only as it was first logged. Handed on by another node, or read for fewer scopes, it granted nothing then and was a
  duplicate ever after: a node that began to read its author, or took a scope more, was refused every later op of the
  state's source (`ALX_ERR_GAP`), and a host that named the pusher in `relays` only once it had read the error's advice
  stayed without them. A duplicate grants now, and a pusher says its word again, the same op, once a stream and a hello.
- **A read-only hub holds back no stream its relay does not write.** It took a relay's word for every scope, so the ops
  another client pushed in a scope of its own were counted as duplicates until the hold lapsed.
- **What a node joined as state reaches every node behind it, and so does what comes after.** A node that had
  bootstrapped, or had a dump merged into it, handed its peers one numbered stream with holes in it — another scope's
  records, a peer's own state — and a peer took a hole for a loss and refused the rest: a client of one scope behind
  such a hub got 1 record of 3, or none. And the word that a state covers its source's ops was taken by the next node
  alone: two nodes from a bootstrap, on the second hub of a shared log and for a client that joined that hub's
  snapshot, every later write of the source was dropped for good. The streams are apart, each node gives its own word
  to whoever reads it, the hubs of a log take each other's, and a hub's snapshot carries it in its vector.
- **A branch has the bytes of its attachments, and a merge carries them.** `branch()` joined the records alone: the
  draft listed files it could not read (`ALX_ERR_BLOB_NOT_FOUND`), and a merge back left the parent naming the draft's
  files with no bytes, in silence. The bytes are copied with the records — at the present, at a tag, at a version —
  into the branch's own store, checked by digest and held against a `sweep()` of either side (`attachments: false`
  leaves them), and `merge()` brings those the other side lacks, either way. `merge()` answers `blobs` and `missing`,
  `branchInfo()` `missing`, and `branch.blobs.missing` (warn) says where bytes are nowhere.
  Budgets, by measure: `/branch` 5.2 → 6.55 KB (6.507 measured, 1 404 B of it), `/dump` 11.1 → 11.2 (11.151, 133 B).
- **An attachment of a held record keeps its bytes.** A host under `ahead: 'hold'` refused the upload for good ("no
  record of yours names it") and, once upgraded, named bytes it never had; `sweep()` did not count what is held either.
- **`migrateStorage({ mode: 'merge' })` brings the attachments' bytes.** It moved the records alone, so the new node
  named files it did not hold; it answers `blobs` and `missing` as an import does.
- **`syncom.dump.pages` counts the pages of a merge.** An import was counted under `insert` alone.
- **An insert of a dump writes what each record reads as.** It wrote the stored data: a tree whose nodes have fields and
  a list whose elements do came out as an object of ids, and a dump made with `meta: false` laid every attachment in one
  `_attachments` register — `attachments.remove()` of a name took nothing, and a sync never uploaded the bytes. A record
  with a `meta` that is not syncom's is written by its data.
- **An upload that takes longer than the client's `callTimeout` is no longer failed by it.** The call that names
  an attachment's stream (`syncom/blobPut`) is answered once the host kept the last byte, and over wrpc it was
  bounded like any call — 7 s by default: an upload that took longer failed with 408 (`ALX_ERR_BLOB_UPLOAD_FAILED`,
  `retry: true`) and went up again whole, so a file too large to cross in 7 s never landed without a `callTimeout`
  raised for every call. That call now passes wrpc's per-call `timeout`, the longest a timer holds: it waits as long
  as its bytes move, and wrpc's stream timeouts end a stream that stands still. The link contract's `call` takes
  `options` (`SyncCallOptions`, `{ timeout }`), and `createWrpcLink` hands them to `client.call`. A 256 MiB upload in
  CI that took 8 s under coverage was how it showed.
- **A stream into a store that keeps a blob whole is held to the cap of bytes in hand (code review №8, M-2).** Over
  such a store — the files engine's, a served engine's — a stream put was bound by `MAX_STORED_BYTES` (64 MiB and
  the 1 084 bytes a seal adds) where `put(bytes)`, `get()`, a hub's limit and `fetchBytes` go by `MAX_BLOB_BYTES`:
  a stream of 64 MiB and a byte was stored, `db.attachments.get()` then refused to read it and a hub refused it
  for good. The view over a whole store (`streamed`) takes `MAX_BLOB_BYTES`: whoever asks for it hands it plain
  bytes.
- **An `onProgress` that throws no longer fails the put (code review №8, O-10).** A put's `onProgress` was
  called bare: one that threw — a progress bar gone with its page — rejected the put, for bytes in hand after the
  blob was in the store, leaving it with no register to name it; the `transfer` event's listeners were contained
  all along. It is contained the same way (`listener.error`, `name: 'onProgress'`; a rejected promise too), and
  an `onProgress` that is no function is an `ArgumentError`. A put that did not land was counted nowhere: it is
  `syncom.blobs` `put` / `aborted` where the caller's signal ended it and `put` / `failed` otherwise. Budget, by
  measure: `/attachments` 11.7 → 11.8 KB (11.793 measured, 120 B of it).
- **A blob is counted as served when its last piece went (code review №8, O-9).** A host counted `served` / `ok`
  with the blob's size the moment it announced the stream: a reader that let go at the first piece, a link that
  closed and a read that failed under the pump were all blobs served. It counts when the pump is over — `ok` with
  the size where it went whole, `failed` where it did not.
- **A host's failure to sign, to keep or to publish names the peer and the record, and a failed publication is
  said once (code review №8, O-11).** `sync.blob.sign.failed`, `sync.blobPut.sign.failed`, `sync.blobPut.failed`,
  `sync.blob.publish.failed` and `sync.blob.public.failed` carry `node` and `id` beside the digest. And a bucket
  that was away logged `sync.blob.publish.failed` for every upload a unit took and every link a reader asked: a
  unit says it once a run of failures, and again only after a copy was laid or found.
- **A sweep says what it took, and one that fails halfway says how far it got (code review №8, O-6).**
  `db.attachments.sweep()` removes blobs one by one, and a store that failed on the third left two blobs gone and
  not a line in the log: not how many, not which, not why. It logs `attachments.sweep.failed` (`removed`,
  `unpublished` — what it had taken by then — `dryRun`, `ms`, `err`) and throws the failure as before; every blob
  removed and every copy taken back is a debug line (`attachments.sweep.removed`, `attachments.sweep.unpublished`);
  and the write sessions it collected, which only the info line told, are `sessions` in the result
  (`AttachmentSweep`) and `syncom.attachments.sessions` on the span. Budget, by measure: `/attachments` 11.6 →
  11.7 KB (11.676 measured, 84 B of it).
- **A host's refusal of a blob names the blob, and what a host takes away is said (code review №8, O-3).** The
  log line of a refused `syncom/blob` or `syncom/blobPut` carried a code, a reason and the node: a 404, a 413 or
  a `BLOB_MISMATCH` could be traced to no blob. It carries `digest`, `id`, `name` and `size` as the call said
  them — a peer's words, each null where it is not the shape it should be, a text cut to 256 characters. And the
  one destructive thing a host does on a peer's call — it removes an object behind a `done` that is proven not the
  digest's bytes — left no line of its own: `sync.blobPut.removed` (`digest`, `id`, `name`, `node`, `size`).
  Bytes that are not the digest's are counted `received` / `mismatch` now, over the link too, where they were
  `refused` with every other refusal. Budgets, by measure: `/sync` 48.05 → 48.2 KB (48.188 measured, 180 B of
  it), `/all` 205.6 → 205.75 (205.729, 157 B).
- **A fetch that failed on the way is no blob that is missing (code review №8, O-2).** A peer whose stream broke
  a megabyte into a blob, or that answered 5xx, was passed without a word, and the fetch ended as "no connected
  peer holds" it, counted `missing`; `db.attachments.get()` and `stream()` then made their own error and dropped
  the reason with it. A peer passed for anything but lacking the blob is `sync.blob.fetch.failed` in the log
  (`url`, `node`, `digest`, `outcome`: `failed`, `busy` or `large`, and `err`); `ALX_ERR_BLOB_NOT_FOUND` says
  `failed` beside `asked` and `busy`, its `cause` an `ALX_ERR_BLOB_MISMATCH` where the last peer's bytes were
  wrong (it was `null`), and the plugin's error keeps all of it; the count is `fetched/failed`. The `transfer`
  row of the events page promised an `error` event that a download never had. Budgets, by measure: `/sync` 47.85
  → 48.05 KB (48.012 measured, 187 B of it), `/all` 205.4 → 205.6 (205.576, 199 B), `/attachments` 11.55 → 11.6
  (11.594, 94 B).
- **A blob removed under its reader is `ALX_ERR_BLOB_NOT_FOUND` in a sealed keyspace too, and a blob that does not
  open says why (code review №8, M-4).** A blob a sweep took between the asks of a sealed read was
  `ALX_ERR_DECRYPT_FAILED` with `reason: 'key'` — a wrong key, to whoever read the error — where every other
  keyspace says the blob is gone (`gone(digest)`, src/blobs/bounds.js; the stream suite holds each keyspace to it).
  And a changed segment, a store that answered short and another key were one error with no digest: the failure
  carries `digest` now, and `reason` is `'key'` (the key does not open here: another key, never sealed, moved,
  cut), `'segment'` with `segment` (the key opened, that segment did not), or `'short'`/`'long'` (the store
  answered fewer or more bytes than the range).
- **A node asks one peer for six blobs at a time, and a peer that says to wait is no peer without the blob (code
  review №8, SC-5).** A fetch bounded nothing: an application that read four hundred attachments at once made four
  hundred `syncom/blob` calls together, and past the streams one connection carries (wrpc: 256) the transport's 429
  read as `ALX_ERR_BLOB_NOT_FOUND` — "no connected peer holds" a blob the host held, counted `missing`. The asks of
  one peer take turns now, six at a time, first come first served. A 429 or a 503 is no word on the blob: told so
  while other asks of this node are in flight, the node asks again in its turn (four times at most) and sends that
  peer fewer at once until it is greeted anew; told so when asked alone, it passes the peer, and the error says how
  many told it to wait (`busy`, beside `asked` and `cause`), counted `fetched/busy`. Budgets, by measure: `/sync`
  47.5 → 47.8 KB (47.765 measured, 312 B of it), `/all` 204.4 → 204.7 (204.687, 311 B).
- **A follower tab opens one handle of the engine for its puts (code review №8, R-12).** The handle a follower
  writes its attachments' bytes through was kept only once it was open, so the first two puts of a tab that came
  together each opened their own — and one was never closed: over IndexedDB a connection left open, which holds up
  `deleteDatabase`. The promise of the open is what is kept; an engine without a blobs store has its handle given
  back before the refusal. Budget, by measure: `/shared` 9.45 → 9.5 KB (9.483 measured, 56 B of it).
- **A node that closes ends the transfers of blobs it makes and serves (code review №8, R-9).** `close()` and
  `stop()` neither waited for nor cut a blob's transfer. A peer's upload went on after `await db.close()` had
  resolved: the bytes landed in the store of a closed database (over SQLite the engine opened its file again for
  them), and a request to a signed URL — which goes over no link — ran on until its own timeout. The manager ends
  what it makes at every `stop()` (a fetch under way rejects with `ALX_ERR_CLOSED`; a peer let go of under an
  upload is no failure, and the bytes go at the next start) and what it serves at `close()` (an upload being taken
  and a download being read out are cut, the session aborted and the reading handed back), waits up to five
  seconds for them to let go, and answers a `syncom/blob` or `syncom/blobPut` that comes after with 503 `CLOSING`.
  The signal that ends a stream is one listener for the whole of it (`stoppable`): raced with `Promise.race`
  against one promise of the signal's, as the fix before this one did, every chunk of a stream stayed in memory for
  as long as the signal stood — 256 MiB over a WebSocket were held by the process. Budgets, by measure: `/sync`
  46.95 → 47.5 KB (47.460 measured, 529 B of it), `/all` 203.9 → 204.4 (204.383, 546 B), `/blobs` 6.7 → 6.8 (6.773,
  117 B).
- **A signal ends a put whose source stands still (code review №8, R-7).** `put(…, { signal })` read its signal
  only as a chunk came. A body that stalled — a network that stopped, an upload paused for good — heard neither an
  abort nor `AbortSignal.timeout`: the put stayed pending, the source was not cancelled, and the session stayed
  open (over a bucket, a multipart upload and its parts). The signal is raced with every chunk asked for, in the
  stream that counts a put's bytes and in `keep`, which takes a `signal` of its own: the put rejects with the
  signal's reason at once, the session is aborted first, and the source is told — and not waited for where its
  own answer is what never came. A `ReadableStream` handed to a put is cancelled even while a read of it waits.
  Budgets, by measure: `/attachments` 11.15 → 11.5 KB (11.482 measured, 358 B of it), `/sync` 46.8 → 46.95
  (46.943, 150 B), `/all` 203.75 → 203.9 (203.850, 106 B).
- **A direct upload is given up where no byte moves — not where its one chunk took long (code review №8, R-8).**
  The idle timer of an upload to a signed URL was rearmed when the request PULLED its body, not as bytes moved. A
  blob handed to the request as one chunk — every browser `Blob`; the files engine under Node.js, which reads a
  blob whole — had `timeout` (30 s) for the whole upload: 64 MiB needed a link of 17 Mbit/s or the upload was given
  up as stalled, sent over the link instead, and the host asked for no more URLs until the next hello. Under
  Node.js the body goes 64 KiB at a pull whatever the store's chunks are. In a browser, where a `Blob` goes unseen,
  an upload has `timeout` for every mebibyte it carries. And an upload's progress (`transfer`) is what the request
  took, not what its body was handed: a browser's upload said it was done before a byte left — it tells once now,
  when it went. Budgets, by measure: `/sync` 46.65 → 46.75 KB (46.736 measured, 136 B of it), `/all` 203.55 → 203.7
  (203.691, 198 B).
- **A sweep sees every register that lands while it runs (code review №8, R-3).** The marks that keep a blob
  under a sweep covered a local `put()` alone. A register that landed any other way once the scan had read its
  record — a peer's push (the host answered `have`, so nobody sent the bytes again), a `restore()`, an undo, a
  snapshot's merge — marked nothing, and the sweep took the blob from under it: the host named bytes it no longer
  held, and `get` was `ALX_ERR_BLOB_NOT_FOUND`. While a sweep runs the plugin hears every op the database
  announces and marks what it names; and a sync host holds the digest it is answering a peer for, from the record
  that names it to its answer — a sweep that reaches it leaves it, and one that is already removing it is waited
  for, so the host then asks the peer for the bytes. What stays as documented: a put in flight in ANOTHER process
  (a follower tab) is not the sweeping instance's to see. Budgets, by measure: `/attachments` 11.05 → 11.15 KB
  (11.133 measured, 130 B of it), `/sync` 46.45 → 46.5 (46.486, 56 B).
- **An upload that fails is owed, not sent again at every push — and the node is not in sync while it is (code
  review №8, R-4, R-5, O-11).** Every push ended in a pass over what waits to go up, one pass a push, with no
  backoff: a 4 MiB attachment whose upload failed (a bucket away for a while) went up whole again at each of thirty
  small edits — thirty sessions and 120 MiB on the host, thirty `error` events — and not at all on a device left
  idle. Meanwhile `awaitInSync()` resolved and `peers()` showed nothing pending, since they counted the passes and
  not the debt.
  - One pass waits at most a peer; a failed upload keeps its entry with a wait that doubles from a second to a
    minute (jittered). It is tried again once that time came — at the next sign of life on the link (a page of the
    host's feed, an op to relay) or by `sync()`, and at once after a hello — never on a timer.
  - While any is owed the node is not in sync with that peer: `awaitInSync()` waits, `peers()[i].pending` counts
    it, and `peers()[i].uploads` is `{ queued, waiting, failed }`. Bytes this node lacks itself (`waiting`) are no
    debt it can pay and hold nobody up.
  - `ALX_ERR_BLOB_UPLOAD_FAILED` says `attempt`; the gauge `syncom.uploads.pending` reads what is still to go up.

  **Changed:** an upload that failed is no longer retried by the very next push; call `sync()` to try at once.
  Budgets, by measure: `/sync` 45.8 → 46.15 KB (46.147 measured, 405 B of it), `/telemetry` 5 → 5.05 (5.039, 70 B),
  `/all` 202.7 → 203.15 (203.100, 436 B).
- **A push whose answer is lost still sends its bytes (code review №8, R-2).** What a page named was noted for
  upload from the push's ANSWER. Where the host took the page and the link went before its word came back, the
  hello after found the host's vector covering the ops: nothing was pushed again, nothing noted — the host named
  bytes it would never get, and the dialer was in sync with nothing pending, whatever was written after. A page's
  registers are noted, and on disk, before the page is sent, and settled against the answer (an op the host
  refused names nothing). And the host is asked for the bytes of no entry it has not answered for: a pass that ran
  while the page was on its way got 404 `NOT_NAMED`, which is final, and dropped the upload. Budgets, by measure:
  `/sync` 45.5 → 45.8 KB (45.752 measured, 279 B of it), `/all` 202.45 → 202.7 (202.674, 277 B).
- **Nothing a node owes a host is let go of, however much it is (code review №8, SC-2, SC-3).** What waited to go
  up was one file, `uploads.json`, and 1024 entries a node: past it the oldest was dropped without a word — no
  event, no log line, never noted again. Of 1500 attachments made offline 476 never reached the host (of 3000,
  1976), with `pending: 0`. And the file was written whole at every note and every settle: 53.6 MiB of writes for a
  thousand entries. The queue has no bound now and a key an entry — `uploads/<digest>.<node>` in a kv namespace of
  its own, written once when the entry is noted and removed once when it goes — so n entries are n small writes.
  A follower hub, which remembers 1024 forwarded registers a node, forgets the rest instead of refusing them: such
  a node's misses are 425 `NOT_YET` until they are past their time, where the 404 it answered was final at a dialer.
  `sync.uploads.unreadable` names the `key` of the entry that did not read. Budgets, by measure: `/sync` 45.35 →
  45.5 KB (45.479 measured, 136 B of it), `/all` 202.25 → 202.45 (202.403, 176 B), and the namespace's name in
  every bundle that carries the engine contract: `/engines` 13.35 → 13.4 (13.354, 6 B), `/connector` 11.15 → 11.2
  (11.156, 7 B).
- **A link's time is checked one way, and the tabs' `sweep` is typed as the plugin's (code review №8, M-9, M-3).**
  `expires` was checked in three places with three bounds: `db.attachments.url(id, name, { expires: 700000 })` was
  refused on a node that signs nothing, where `sync.blobLink` passed the same number on to a host that clamps it.
  One check now (`isSeconds`, beside the response rule): whole seconds, 1 or more, everywhere; a week at most only
  where THIS node signs — what a signature may last — and a host clamps what it is asked to its `direct.maxExpires`.
  `SharedAttachments.sweep` was typed `{ dryRun, tags }` while the facade forwards every option: it is
  `AttachmentStore['sweep']`, `isPublic` included. Budgets, by measure: `/blobs` 6.65 → 6.7 KB (6.652 measured,
  43 B of it), `/attachments` 10.95 → 11.05 (11.006, 69 B).
- **A host's own store failing under `syncom/blob` or `syncom/blobPut` is said, counted and answered as what it
  is (code review №8, O-1).** A store that threw where a procedure asked it — the size or the reading of a
  download, whether an upload's bytes are held, the check of a reported direct upload — was thrown raw into the
  transport: an internal error at the peer, no line in the host's log, no count, and a dialer that counted
  `fetched/missing` for a host whose bucket had denied the read. It is `sync.blob.failed` now (`digest`, `id`,
  `node`, `operation`, `err`), `failed` in `syncom.blobs` under `served` or `received`, and 503 `STORE_FAILED` on
  the wire — no refusal: a fetch asks the next peer, an upload is sent again. `sync.blob.stream.failed` names the
  `digest`, the `id` and the `node` too. Budgets, by measure: `/sync` 44.7 → 44.85 KB (44.817 measured, 151 B of
  it), `/all` 201.55 → 201.7 (201.667, 142 B).
- **A blob past one message is no longer read whole to go up over a link without a stream (code review №8,
  P-2).** Where a host announced no stream and signed no URL, the dialer collected the whole blob and sent it as
  base64 in one call: a gibibyte in a store that streams was the node's memory three times over, and past 512 MiB
  no string at all — the upload failed on every push for good. Bytes in a call are bound to 4 MiB in both
  directions now, as a host's inline answer already was: a host refuses a larger `blobPut` text with 413
  `NEEDS_STREAM`, and a dialer reads no such blob — its upload waits, reported once
  (`ALX_ERR_BLOB_UPLOAD_FAILED`, `retry: true`, the cause `ALX_ERR_STREAMS_UNSUPPORTED` with `size` and `max`),
  until the host is greeted over a link that carries a stream. **Changed:** an attachment between 4 MiB and a
  text-only transport's message limit (about 7 MiB over wrpc's SSE) went up as base64 before; it needs a stream or
  a signed URL now. Budgets, by measure: `/sync` 44.5 → 44.7 KB (44.670 measured, 189 B of it), `/all` 201.4 →
  201.55 (201.528, 176 B).
- **Bytes a host holds that nobody reported are sent on all the same (code review №8, R-6).** `landed` — what
  sends a blob on from a hub to its own hosts, tells a follower's writer and lays a public copy — ran only where the
  call itself kept the bytes. A direct upload whose `done` was lost with the link lay in the hub's bucket, the
  dialer's next probe was answered `have`, the dialer settled, and the hub never sent the bytes upstream. A probe
  answered `have` tells now, once a digest; a node that dials asks its store again, at every hello, for what a peer
  waits for and it lacked (only `landed` and a restart did); and a follower tries its word to the writer three times
  before it logs `shared.landed.failed`. Budgets, by measure: `/sync` 44.35 → 44.5 KB (44.485 measured, 178 B of
  it), `/all` 201.2 → 201.4 (201.356, 194 B).
- **A peer's word on a blob's size no longer ends a fetch for every peer (code review №8, S-5).** A host that
  answered `syncom/blob` with a size past what the dialer takes made `fetchBlob` and `fetchBytes` throw
  `ALX_ERR_BLOB_TOO_LARGE` there and then — a regression of this branch: on `main` it was the next peer's turn — so
  a dialer of two hubs read no attachment while the first answered `size: 2**40`, and the honest one was never
  asked. A size is a peer's word again: the next peer is asked, and the fetch says `ALX_ERR_BLOB_TOO_LARGE` only
  where none served the blob.
- **A write session has one door: its digest is a promise, and a commit that fails takes its parts away (code review
  №8: M-5, M-1, R-10, R-11).** The checks of a session — a chunk a `Uint8Array`, the bytes within the cap, a digest
  at the commit, nothing after the end — were written three times and missing in the fourth: over a store that keeps
  a blob whole (the files engine) a session took a text for a chunk, and its `collect({ olderThan: -1 })` answered 0
  where every other keyspace throws. `sessionDoor` (`src/blobs/bounds.js`) is laid over every session now. With it:
  `write({ digest })` is a promise in every keyspace — a commit under another digest is a `TypeError`, as it was
  over S3 alone, where code that passed over `memoryBlobs()` then failed; and a commit that fails aborts its session
  — the sealed keyspace and the store wrapper marked a session over first, the abort that followed did nothing, and
  under `atRest()` a blob's parts lay until a `collect` a day later (5 MiB left by one failed commit, measured). A
  head that failed to lay is asked of the medium: one that names the parts is a commit that stands, none and the
  parts go, a medium that cannot say and they stay for `collect`. `keep()` answers `stalled` for what is no stream
  and for a chunk that is no bytes, where it threw with its session open. Budgets, by measure: `/idb` 7.6 → 7.8 KB
  (7.766 measured, 200 B of it), `/memory` 5.9 → 6.1 (6.085, 201 B), `/blobs` 5.8 → 5.95 (5.911, 125 B),
  `/encryption` 13.75 → 13.85 (13.817, 72 B), `/attachments` 10.1 → 10.35 (10.313, 247 B), `/sync` 43.55 → 43.8
  (43.777, 272 B), `/testing` 9.95 → 10.15 (10.106, 203 B), `/all` 200.55 → 200.65 (200.626, 106 B); `/s3` is 73 B
  lighter.
- **A reading of a blobs store is let go of on every way out, and none is opened to learn a size (code review №8,
  R-1 and P-1).** Over a bucket a reading is a `GetObject` whose body holds a connection of the client's pool until
  it is read to its end or its iterator returns. Three paths opened one and left it: a host's `blob` that refused a
  blob past 4 MiB over a connection without a stream (413 `NEEDS_STREAM`) or whose transport refused the stream
  (429); a dialer's upload whose probe the host answered `have: true`, refused or deferred; and `keep` and
  `copyEngine` where the target opened no session. With the real AWS SDK, fifty such calls — which any peer on a
  text transport could make — left the host's store without an answer. Now the upload probes with the blob's size
  (`size()`) and opens the reading only once the host said it lacks the bytes; a host asks the size before it reads
  over a connection without a stream; every reading is let go of in a `finally` (`letGo`, `src/blobs/stream.js`),
  and the sources of chunks — an S3 body, a link's stream, a direct download — keep one iterator that can be
  returned before its first chunk. Over a store that keeps a blob whole (the files engine) the probe no longer reads
  the blob: ten blobs of 8 MiB the host already held were 80 MiB read to hear "have" ten times.
  **On the wire** a `blobPut` probe may leave `size` out — a store that tells it only by a whole read does — and a
  URL is then asked for in a second probe, once the blob was read. Budgets, by measure: `/sync` 43.1 → 43.55 KB
  (43.512 measured, 447 B of it), `/all` 200 → 200.55 (200.522, 544 B), `/blobs` 5.75 → 5.8 (5.789, 43 B), `/dump`
  9.15 → 9.2 (9.184, 42 B).
- **A refused write of a whole field no longer erases the host's parts of it.** A dialer that wrote
  `update(id, { profile: { city: 'Lviv' } })` over a record whose host keeps `profile/city` and `profile/zip` apart,
  and saw the host's `authorizeWrite` refuse it, reverted the touched field `profile` alone: the host's reading has
  no `profile` key, so the revert unset it — and an unset at a prefix is the floor of every path under it, so the
  revert, pushed and accepted, took `profile/city` and `profile/zip` from the host, and from the dialer. The same
  befell every `_attachments/<name>` entry under a refused `update(id, { _attachments: … })`. A touched field now
  stands for itself and every path under it: the field is the host's, under it lie the host's paths and those the
  dialer wrote after the refused op (a part the host accepted since is kept, not floored), and where the revert
  lays an op at the field — an unset, a register put back, a kind made — every path under it is made again above
  that floor, the field's op first. Where the field gets no op, the paths under it are diffed as they are, so a
  counter under it counts once. Budgets, by measure: the main entry 81.55 → 81.7 KB (81.663; 116 B), `/all` 199.45
  → 199.6 (199.571; 128 B).
- **A sweep no longer removes the bytes of an attachment put while it ran.** `attachments.sweep()` took its marks
  first and listed the store last: a `put()` that began and landed in between — its record read already, in flight
  no more — was listed, named by no mark, and its blob was removed under the register that named it; the next read
  was `ALX_ERR_BLOB_NOT_FOUND`, or a fetch from a peer that still held the bytes. The store is listed first now and
  the records read after it; a put that ends while a sweep runs is kept by that sweep, a put in flight is asked as
  each blob is reached, and a put of bytes the sweep is removing waits for the removal and stores them anew. Within
  one instance: a put on another tab or another hub stays invisible to a sweep, as the guide says. The
  `/attachments` budget is 6 KB (it was 5.95): 5.973 KB measured, 54 bytes of the fix.
- **`durable: true` syncs on Windows.** `fsi.sync` opened the file read-only, and Windows flushes a file only through
  a handle that may write it: every durable write there failed with `EPERM` at the lock's `create` (the first run
  of the suite on `windows-latest` showed it). The file is opened `r+`.
- **`settle()` waits out a bootstrap.** A node joining a host's snapshot adopts the host's vector before it saves its
  cursor and tells `bootstrap`; `settle()` (`@alexify/syncom/testing`) read the vectors as equal in between, and a
  test that counted the event right after it failed (a wrpc test on Node.js 24.0.0 showed it). `peers()` says
  `bootstrapping` while a snapshot is joined, and `settle()` is not quiet while a peer is. The `/all` budget is
  189.7 KB, raised by measure (189.650 KB, a byte past 189.65).
- **Async contracts and timers** (the alexiskills review, E9; js-async-patterns, node-event-loop, error-handling).
  - `lock: { mode: 'wait', signal }` cuts an open's wait short (the file lock, Web Locks, MongoDB's lease), the open
    rejecting with the signal's reason.
  - A connector's `start()` after `cancel()` and `awaitDocumentPushed()` with a wrong id reject instead of throwing.
  - A delay past 2^31 − 1 ms — `cleanup({ runEach })`, a connector's `retryTime`/`maxRetryTime`/`safetyTime`, an
    election's `heartbeat`, `defer`, presence's `timeout` — is refused: Node fired such a timer after 1 ms, so a
    31-day `runEach` swept every millisecond.
  - A transaction signs its ops 64 at a time on the thread pool (a bulk of 10 000 queued every one at once), and the
    backoffs of the relay, the shared hubs, a hosted shared feed, the dialer's recovery and a promotion are jittered.
  - MongoDB's change stream that closes or ends, its lease taken, an IndexedDB transaction aborted without an error
    and a handle's record repaired under it are syncom's errors (`ALX_ERR_FOLLOW_LOST`/`ALX_ERR_LEASE_LOST` with
    `reason`, `ALX_ERR_ABORTED`, `ALX_ERR_REPAIRED`); an error read off the wire is made with its fields, never laid
    on after; the hand-written deferreds are `Promise.withResolvers()`.

- **Crypto and the remote engine** (the alexiskills review, E7 and E8; node-crypto-auth, node-multithreading).
  - `anonymize` hashed with xxHash32 under the salt, and for a string of 14 bytes or fewer the 128-bit salt shrank to
    one 32-bit state: short values (names, cities, phone numbers) were found again without the salt. A stand-in is
    the first 64 bits of a SHA-256 of the salt and the string now (still `~` and 16 hex digits); `src/hash.js` is gone.
  - The node half of a sealed record took a GCM tag down to 4 bytes where Web Crypto takes 16: an envelope opens only
    with a 12-byte IV and a 16-byte tag on both halves (`ALX_ERR_BAD_ENVELOPE` otherwise).
  - A log's epoch, a writer's, an election's, a hub's and a lock's tokens come from `crypto.getRandomValues`
    (`src/random.js`), never `Math.random`.
  - A remote engine's port that errs — a worker's uncaught exception, a message that does not deserialize — fails
    every call as `ALX_ERR_ENGINE_UNREACHABLE` (`reason: 'error'`): unheard, the worker's error crashed the main process
    and a `messageerror` left its call waiting for good. A call times out at 30 seconds by default (0 waits for good),
    and a blob's bytes cross the port moved, not copied.

- **A close lets go of everything, and a second close waits for the first** (the alexiskills review, E6;
  node-graceful-shutdown, node-websocket-realtime).
  - `close()` stopped at its first failure — the sync stop, the seal, the lock's release — and left the directory
    locked for the life of the process (a reopen `ALX_ERR_LOCKED` for good, its own pid alive), the engine open and
    `close` unsaid; and `close()` is the same close when called again, so nothing tried twice. Every step runs now,
    the lock released and `close` said, and what failed is thrown after (several as `ALX_ERR_CLOSE_FAILED`, `errors`).
    An open that fails throws its own error, a release or a close that fails after it logged (`open.release.failed`,
    `open.close.failed`); `copyEngine`'s cleanup, `serveEngine`'s (a `logger` option, `engines.serve.close.failed`)
    and the sync manager's `stop()` run every step the same way.
  - A host that closed left every feed it served parked on its database: a dialer stayed `connected` and
    `caughtUp` and heard nothing more, and the closed database stayed in memory. The database's close calls the sync
    manager's new `close()`, which wakes every hosted feed and ends it; `stop()` alone leaves the hosting as it is.
  - The second `close()` of `/shared`, `cancel()` of a connector, `stop()` of a shared log's hub and `destroy()` of a
    presence returned before the first was done (two presence destroys both announced the leave); each is the same
    promise now. A shared feed lets go of its read (a tail's reader count, a change stream) however it ends, a race
    against a pause lets go of the pause's timer, and MongoDB's lease ticker no longer overlaps itself while the
    server stalls.

- **Events never end the process and never take syncom's own listeners away** (the alexiskills review, E5;
  js-async-patterns, node-events, error-handling).
  - A presence `update` listener that threw (a closed socket's send) rejected `set()` after the state had changed
    and, from the renewal's `setInterval`, was an unhandled rejection that ended Node. `update` is contained like
    `change` (logged, `listener.error`), and a renewal that fails is said (`presence.renew.failed`).
  - The undo manager's `change`, `push` and `pop`, a signature that fails while the group before is written, a
    snapshot page's or a blob's bytes sent over a stream (`sync.snapshot.stream.failed`, `sync.blob.stream.failed`)
    and an editor binding's `ready` leave no unhandled rejection; a text handle's flush nobody awaited that failed
    after its append is logged (`handle.flush.failed`); MCP's `wait_changes` settles once and rejects where the read
    throws.
  - `db.off('change')` without a listener and `db.clear()` took syncom's own listeners too — the replication relay,
    `observe()`, a text handle's, a connector's, a pipeline's, undo's, cleanup's — and replication stopped in
    silence. Those are syncom's (`src/symbols.js` `LISTEN`), left by a bare `off()`/`clear()` and counted against no
    cap: an application may hold its hundred.
  - The Emitter throws an `ArgumentError` for a duplicate listener, a cap passed, an event name missing or a listener
    that is no function (bare `Error`s before), throws an unheard `error` as itself (it threw `Unhandled error` and
    lost it), takes an event with no listener left out of `eventNames()`, and `toPromise(event, { signal })` rejects
    with the signal's reason and lets its listener go.
  - The sync manager's `error` event laid `url` on whatever a peer failed with: a frozen error, a string or
    `undefined` threw inside its catch. Those are wrapped (`ALX_ERR_SYNC_FAILED`, the value as `cause`).
  - A wait's abort listener goes with the wait however it ends (`awaitInSync`, a connector's waits,
    `waitForLeadership`), and `stop()` rejects the sync manager's pending waits with `ALX_ERR_CLOSED`;
    `waitForLeadership` rejects with the signal's reason (a `TimeoutError` too) and, after `close()`, rejects
    instead of throwing.

- **Connectors** (the alexiskills review, E4; node-data-access, error-handling).
  - The MongoDB adapter laid a record's data over its own fields, so a record holding `_rev`, `_updated` or `_deleted`
    wrote them as given — every connector's checkpoint pushed into the future, a live document made a tombstone every
    puller deleted, the compare-and-set broken. The adapter's fields now go last over the data without them.
  - A conflict whose record cannot be read here (a read hook, the lens, the database closing) is parked: read as
    `null`, a `resolve` that answers `null` deleted the record and pushed the deletion.
  - CouchDB's long poll asked again every second for ever and said nothing, a 401 included: it pauses a second doubled
    up to a minute (±25 %), cut short by the stream's stop, and a 4xx that will not change ends the stream (`END`), so
    the connector's backoff and `error` event take over. A drive's probe ends the same way, and neither timer keeps a
    process alive.

- **A peer's query, op and hello are bounded before they are read** (the alexiskills review, E3; node-security).
  - `unit({ query: { regex: 'safe' } })` passed `a*a*a*a*a*b`, `(a|aa)+$` and `.*.*.*x`: eleven characters held the
    host's event loop for minutes. `safeRegex` now also refuses a quantified alternation, a second unbounded
    quantifier (`*`, `+`, `{n,}`, `{n,m}` past 16) and more than eight quantifiers, and the host runs what passes over
    a value's first 1 000 characters (`/a*b/` took four seconds over 100 000); the application's own queries read
    values whole, and the query cache keys the two apart.
  - A claim (`actor`, `from`) nested 200 000 deep made `wellFormed` throw `RangeError` where it never throws: its depth
    is checked before its JSON is measured, and a push too deep to measure is past `bytesPerPush`.
  - A push is counted at its rows before one is unpacked (`opsPerPush`, the rate); `hello`'s `node` must be a stream
    name (an `@`, a control character, past 128 characters or `__proto__` is 400 `BAD_HELLO`); `kinds` is read as 64
    names of 128 characters at most and a schema hash past 128 characters as none.
  - A query's field path reads own keys alone: `{ constructor: { $exists: true } }` matched every record.
  - A vector reads its own keys alone: a peer whose origin was `constructor` or `toString` never applied, and a
    stream named `__proto__` is no stream.
  - A validator's issues are kept to twenty, the rest said as one (`and 980 more`, code `truncated`).
  - The relay's covered positions are a Set: the sorted array's insert and shift were O(n²) over a run held back.
- **Two record ids that differ by case are two files on macOS and Windows** (the alexiskills review, node-fs-buffers).
  Both fold case by default, so `Abc` and `abc` were one file and one record's write was the other's; Windows also
  kept `con`, `nul`, `com1`… for devices and dropped a trailing dot. The files engine lays every id, key, tag and
  namespace part down lowercase with a bitmap of its capitals after a `^` (`Abc` is `data/abc^1.json`), marks a
  device name and a trailing dot or space the same way, doubles `^` and escapes `<>:"|?*`; a plain lowercase name is
  itself, so every file the core names is where it was. A development database whose ids hold capitals is deleted,
  not migrated (nothing published).
- **The files the log does not replay land whole, and durably where asked.** Under `durable: true` an atomic write
  syncs its temporary file before the rename and the directory after it (`options.durable`, which `withSync` adds);
  a blob and a key pair are written atomically (a blob cut short answered `has()` for good; a key pair cut short
  kept the node from opening); a staged write that fails leaves no temporary file; `create` makes its directory again
  when it was removed (the lock's `create` failed with a raw `ENOENT` after a directory was deleted in-process); a
  `stat` that fails other than `ENOENT`/`ENOTDIR` fails the call instead of reading "absent" (the journal once wrote a
  fresh `index.json` over the real one), and the journal reads its index once instead of an `exists` and a read; an
  OPFS write that fails aborts its writable. A closing files database calls the backend's new optional
  `forget(dir)`, which lets go of the descriptors node:fs held open for its journal.
- **A sparse array from the caller works again where an array method read it** (alexiskills 1.1.2). The lean-core
  release made loops of `every`, `some`, `map` and `flatMap` that read a hole as `undefined`, so a list with a hole
  was refused or misread; each skips it again, as the method did, and hands on a dense copy: an entity's `index`
  (and its compound keys), `search` and a compound `unique` key; a validator's `issues` and an issue's `path`; a
  query's `$in`, `$nin`, `$and`, `$or` and `$nor` (the predicate, the planner, the catalog's narrowing and the
  cache key, which keys a hole apart from an `undefined`); `projection()`; `applyPatches()` and a `remove` patch's
  `removals`; `migrate({ entities })`; `sync.addNode({ scopes })`. `tests/holes.test.js` holds each.
- **A copy reads a page at a time; a roll over the port sends seqs, not entries; a follower counts what it hears.**
  `copyEngine` read every record and every piece one call at a time (review №5, P-15): a page goes through
  `records.getMany` and a record's pieces through `pieces.getMany`, a record the medium holds that is no record
  copied as its text. The proxy over a port sent every entry of a roll to the served store, which seals a range by
  its count unless it is the files journal (P-14): the seqs alone cross for a native store. `stats().follow` counts a
  follower's records heard, re-reads failed and catch-ups run (O-6). The chain guide says why blocks are never
  pruned and what a checkpoint block would change (SC-8).
- **One renewal timer per MongoDB engine; the op log builds no journal of its own.** A hub with many databases on one
  MongoDB engine renewed each lease on a timer of its own, a round trip a lease a tick (review №5, SC-9): every lease
  the engine holds is renewed in ONE bulk write a tick, at the shortest margin among them, and a tick that lands short
  — a lease taken over — hands each lease its own renewal, so only the lease taken is lost and the per-lease retry
  (`late`, then lost) stays as it was. `new OpLog(path, { store })` takes the store an engine hands it and builds no
  files journal by default (M-6): the core no longer requires `src/fsi.js` or the files engine's module; the tests
  that open a log on their own do so through `tests/utils/log.js`.
- **A record read as gone while a block of it stood.** `isAlive` compared a block's stamp — a ms alone, no origin — with the
  tombstone's and called the tie older, while the prune (by `(ts, origin)`, the op model's order) had kept the block's
  op stamped in that very ms by an origin above the tombstone's: the delete was reported as the record gone, the block
  stayed, and the next op revived what the change reports said was gone — the seeded mesh test's shadow of a tree
  field, missing under load, once in a few full runs. The tie counts as newer in `isAlive` as it does in the prune.
- **One read a record, not a round trip a piece; the follower and the rebuild read a page at a time; the engine
  measured.** A cold read of a record in pieces made a call per piece, a catalog rebuild and a follower's catch-up read
  one record at a time, and nothing measured the engine (review №5, P-3, P-4, P-13, O-4): `pieces.getMany(id, names)`
  is in the contract (every engine, the proxy, at rest, the follower) and the cold read makes one call; the rebuild,
  the catch-up and what a follower hears go a page of ids and one `records.getMany` at a time; `syncom.engine.write`
  (a histogram by engine) and `stats().engine` count every write set. On MongoDB the tags' copies land before the
  records (the files engine's crash order; R-11), the segments list moves once the medium has it (R-21), a log or
  meta document that does not parse is counted `corrupt` instead of a bare SyntaxError out of the open (R-14), and
  the catalog is a document a record in a `catalog` collection, saved as it changes — never one document (SC-1).
  A lease's life (gen, expiresAt, its events) crosses the port. The errors say `Database` and `Record`, not `Storage` (M-8).
- **At rest, the log was sealed twice and opened one entry at a time; the files engine wrote a set one record at a
  time.** `atRest(engine)` encrypted every entry again at every roll, though a native medium seals a range by its
  count alone, and opened ten thousand entries in ten thousand hops to the crypto thread (review №5, P-6): the roll
  sends the seqs, a seal or an open runs a chunk at a time. The files engine landed the records of a write set one
  after another (P-8): eight at a time now, each in its own crash order.
- **The aliases' types, the engines benchmark, the engines' shared errors.** `DatabaseOptions` — the new name — carried the
  `@deprecated` tag meant for `StorageOptions`, and no alias said when it goes (review №5, M-8): every alias is
  `@deprecated … removed in 1.0`, and the store subpath types take a `Document`. `bench/engines.js` measured Ed25519
  signing (every op signed under `/all`, the write made at once off) and the fake MongoDB driver (a scan per
  operation; G-3): the rows run with signatures off, and MongoDB is measured over the driver alone, under
  `MONGODB_URL`. The engines' `ALX_ERR_INTEGRITY` and `EEXIST` errors are made in one place (src/engine.js `unreadableRecord`,
  `eexist`; M-4), the SQLite tests silence `node:sqlite`'s warning through one helper, and src/CLAUDE.md names the
  journal's members where they are now (G-9); the keys-and-order guarantees are a row of their own, ENG-2 (G-4), and the convergence suite runs over a served files engine and over SQLite at rest too (G-8).
- **The catalog was one document on SQLite and MongoDB; an at-rest ciphertext opened in any database of the engine.**
  Without a rows store of the engine's, the catalog went to `kv` as ONE text — on MongoDB one document, past 16 MiB
  every save fails and every open rebuilds; on SQLite one row rewritten whole every few thousand changes (review №5,
  SC-1/SC-2). SQLite keeps the catalog as a row per record in a `catalog` table now: `Catalog` tracks the ids put since
  the last save and a native rows store takes `{ all, changed, whole }` — a save writes what changed (memory and
  IndexedDB keep the rows as they were; `capabilities.indexes` says so on all three). `atRest(engine)` sealed a value
  to its place alone (`data/<id>.json`), under one key for every path — a ciphertext copied to the same place in
  another database of the engine opened there (S-6); the database's path is in the additional data now (the at-rest
  format over an engine changes; nothing is published). What the place does not bind is the version: an older
  ciphertext of the same place opens — the chain tells a record rolled back, nothing tells a kv text or a log entry
  (S-4, documented).
- **A landing was more than its write set; a failed COMMIT wedged SQLite; a throw inside an IndexedDB write set kept
  half of it.** The pieces a text left behind were removed one call at a time after the write set, and a tag's copy of
  the record put one call before it — neither atomic with the set, two extra transactions per landing on a native
  engine, and every engine's `pieces.remove` in a row was dead code (review №5, R-10/R-11). Both ride in the ONE write
  set now: the copies ahead of the records (the files engine writes them first — a crash between leaves a copy, never a
  changed record without one), the pieces a record drops with its row; `Tags.copyBefore` answers `{ copy, done }` and
  the copy is marked once the set is down. SQLite's `COMMIT` ran outside the try: one that failed (BUSY, FULL, I/O)
  left the transaction open and every set after failed (R-5) — rolled back now; `log.load` reads outside a transaction
  (it took the write lock to read), a connection the caller gave keeps its pragmas (R-22), a log row that does not parse
  is counted `corrupt` and left out instead of a bare `SyntaxError` out of the open (`log.row.unreadable`,
  `log.meta.unreadable`; R-14), the segments list moves once the medium has it (R-21). IndexedDB aborts a write set a
  request threw in (R-20). The files engine's `remove(path)` fails rather than answering done over a directory it could
  not list (R-23). `atRest` raises `ALX_ERR_CORRUPT` for a decrypted row that is no JSON. `ALX_ERR_INTEGRITY` carries `reason` and the
  parse error as `cause` (G-5).
- **A served files engine lost log entries to a purge and to a failed append; a copy skipped records; the served side
  answered any call.** Over `serveEngine(filesEngine(…))` a purge rewrote every segment and journal the purged
  record touched from the scrubbed entries alone — the rest of each file was gone, the segment read as altered — and a
  failed append rewrote the journal's other groups as empty lines (review №5, R-1/R-2). The journal now rebuilds nothing
  from less than it held: a file's own entries with the scrubbed ones swapped, where the log answers less than the whole
  range (`log.journal.unrewritten`, `log.segment.unscrubbed` where neither is whole). The files engine listed ids in the
  backend's order (a hash on ext4, `a-b.json` before `a.json` by name), so `copyEngine` paging by the last id skipped
  records (R-3): ids and a tag's copies are sorted first. The memory engine's `scrub` was a no-op, so under `atRest` or a
  port — which keep copies — a purged payload stayed in the log (R-17). Compaction over the port read the proxy's
  segments once and dropped a dropped segment again (R-9). `serveEngine` trusted every message — any store or method
  (`fsi`, `lock`, an inherited `valueOf`), a path to remove, a key with `..`, an object where MongoDB reads a filter
  (S-3): every call is checked against the contract (`isKvKey`, `isRecordId`, `checkWriteSet` in src/engine.js — the
  files engine checks the same before a name becomes a file), `remove(path)` takes what the port opened or `allow` lists,
  an answer that does not clone crosses as an error, a file system's `path`/`syscall`/`errno` never cross. A port that
  closes or a worker that exits, and a call past `remoteEngine(port, { timeout })`, fail every call waiting and after as
  `ALX_ERR_ENGINE_UNREACHABLE` (`reason`), the served side lets go of what the port held, and `engine.stats()` counts the calls
  (R-8). `copyEngine` lands the identity last, takes a failed copy away (`to.remove(path)`), fails `ALX_ERR_LEASE_LOST` when the
  lease goes, pages the sealed log by `batch`, and keeps the private keys' mode (`KEY_FILE_MODE`; R-18, S-7, R-13).
- **A tag read as the window laid its record could read the record as it is now.** A record changed
  since the tag and not yet on its file reads as the file — still the tag's state — but a deferred
  flush may be laying it at that moment, the tag's copy first and the new file after; a read of the
  file that came back after the new one was written handed the tag the present, so `diff()` against
  the tag was empty and `restore()` wrote nothing. That read is made inside a landing step now, where
  no flush runs, and looks for the copy again first.
- **A delete a field survives reported the record gone.** A concurrent write stamped above a delete
  that landed first keeps the record alive — the reading shows the survivor and the fields that went
  — but the `change` and `transaction` events said `delete`, so a view kept by the changes (an editor's
  handle, `observe()`) lost the record while the storage held it. The report now says what the reading
  shows: the fields that went, `unset` each; `delete` only when nothing survives (EVT-5). The seeded
  mesh fuzz lays and lifts marks and runs a text of `PIECES_MIN` runs now, which is what found it.
- **A text handle's base is the storage's reading.** Every turn hands its handles the entries it left
  the records as, so a handle with nothing of its own on top applies no op again — a peer typing 20
  characters cost 59 re-hints of the rope with a handle open, none now; with an edit on top, the edit
  alone is laid over.
- **A write made at once, and `close()`.** A fire-and-forget write made at once (`inc()`, `splice()`,
  `update()`… not awaited) whose group failed raised no `unhandledRejection`, unlike the same call
  through the queue: the call has a promise of its own. A write made at once that could not be
  announced as its group landed left its record in flight for good and its turn unannounced: the
  entry is settled whatever the slot did, and the `transaction` event leaves whatever a refresh did.
  `close()` called twice in one tick sealed the log twice and emitted `close` twice: a second call is
  the same close.
- **A peer could grow a run past `MAX_RUN` through parked extensions, and replicas diverged.** An
  extension `{ run, from }` ahead of its run's length waited in `ext` with no bound on `from`, landed
  with no check when the run reached it, and cost nothing against the field while it waited: a one-slot
  run came to read as three million characters, its spans written over the next run's keys in the id
  index, the block's own JSON came back without the run (`normalizeSeq` dropped it as past `MAX_RUN`),
  and a node joining from the snapshot read five characters where the holder read millions. An
  extension that would end past `MAX_RUN` is refused as `bound` (`detail: 'run'`) where it arrives,
  left out of a peer's block, dropped rather than landed should one ever settle past the bound, and
  what waits in `ext` counts toward `MAX_FIELD` as landed slots do (SEQ-11).
- **A run of no slots in a peer's snapshot threw out of `applyOp` on the next extension.** A block
  carrying `['>1:4:A', []]` was taken, and the first `{ run, from: 0 }` on that run reached for a last
  span it did not have — a `TypeError` out of `applyOp`, so the peer's page failed on every retry. Such
  a run is left out where a peer's block is normalized, and an extension of one is malformed (OPS-12).
- **A peer's cut was unbounded, and a range named twice was reported twice.** The ranges of a splice's
  `cut` were read one by one before the engine saw the op — two thousand copies of one range made two
  thousand changes — and `[[r, 0, 5], [r, 0, 5], [r, 2, 5]]` on `hello world` cut seven characters and
  reported fifteen. A cut of more than `MAX_CUTS` (65 536) ranges is refused as `bound` (`detail:
  'cuts'`) before any range is read, and the change report merges the ranges of one run: what was cut,
  once (BOUND-5). The coalescing of cuts keeps its own, lower bound on how far one op grows.
- **Counting a block's pending work walked every register and mark.** An op whose element or anchor
  was not here yet — a peer's `setAt` ahead of the splice it names, a cut of a run still on its way —
  read the bound on pending work by walking every `pos` and `vals` register and every mark of the
  block, parsing each: 55 ms an op on a list of 200 000 assigned values, refused or not. The
  registers of elements not here and the marks switched off before they arrived are counted as they
  come and go (a slot that arrives settles the registers that named it), so the count is a sum
  (BOUND-1). On the way, a run waiting for its anchor is hung under the anchor's run as soon as
  that run is here — placed or still waiting itself, as a hydration hangs it — where it stayed
  counted as waiting until the parent was placed.
- **One run anchored below a reset made every later op rebuild the block.** A hydration folded the
  anchor of every run into the stamp `prune` reads, a root's anchor below the base among them, so the
  block never passed the O(1) test again: every keystroke after the reset rebuilt the block from its
  JSON — a fresh lineage, every piece written again. An anchor below the base is a root's and folds
  into nothing; a block is rebuilt once per base, and `stats().rebuilds`, never incremented before,
  counts each rebuild (SEQ-12).
- **A splice's markers were lost when its extension waited.** An extension `{ run, from }` parked
  ahead of its run's length kept its content in `ext` and nothing of its `vals`: the embed slots landed
  bare when the gap was filled, and two nodes that saw the extension and its filler in different orders
  disagreed on the markers. The markers are registers of the slots the extension will lay — their names
  are known — so they wait in `vals`, travel in a snapshot and land with the slots (LIST-6).
- **A move was not bounded by the field.** Its one-slot position run was added past `MAX_FIELD`; a
  move on a full field is a bound refusal (`detail: 'field'`) like an insert (RLE-1).
- **The marks of a text were unbounded.** A text holds at most `MAX_MARKS` (65 536) marks: one more is
  refused as `bound` (`detail: 'marks'`) — a mark switched off, or one filling its placeholder, adds
  none — and a peer's block holding more is not taken (BOUND-6).
- **A peer's splice whose cut was shaped otherwise stopped its page.** A cut of `[null]`, `[5]` or
  `[[null, 0, 1]]` threw out of `applyOp` before the engine could refuse it, so `applyRemote()`
  failed the whole page and the peer's stream stalled there on every retry. It is refused as
  malformed now, a no-op in the log, and the page goes on.
- **Two writers of one node lost characters growing one run.** Two handles on one text, or a
  handle and the storage, could extend one run at one offset from two readings; the engine took
  the second extension for a duplicate and dropped it.
- **The `/all` storage's type lacked `openText()`.**

- **An unreadable `index.json` vouched for the whole log.** With no index
  the floor is the first seq on disk; with one that did not read it stayed
  at 1, so a log compacted past seq 1 claimed to hold what it had dropped
  and `droppedTs` stayed 0. An index that does not read is now no index.
- **A scope function that threw on one record failed every snapshot.**
  `snapshot()` asked every record its scope and let a throw out, so one
  record the scope function could not read stopped every peer's bootstrap
  from this node. A record it throws on is left out of the page
  (`snapshot.skipped`, `reason: 'scope'`), and a page for every scope no
  longer asks any record its scope.
- **An open of the log could delete what it failed to read.** A read error
  of an open group's file (EIO, EMFILE) was taken for a torn write and the
  file removed, and a group file that failed its checksum — whole once, so
  answered — was removed too. A file that is there and cannot be read now
  fails `createDatabase()` with `ALX_ERR_CORRUPT` (its `cause`), and a group file that fails
  its checksum is moved to `log/corrupt/` and counted as lost. A torn one,
  never answered, is still dropped (`log.open.torn`).
- **A transaction of many ops on one large record held a copy of the
  record per op.** Every op kept the record it left, its delta and its hook
  context until the transaction landed: 2 000 moves of one tree held
  926 MB, 8 000 pushes onto one list 348 MB, and an 8 000-node outline built
  in one transaction ran out of memory. An op a later op of its record
  follows now keeps its op and its changes alone (the record it left only
  while a `commit` listener exists, the hook context only with an
  `afterWrite` hook) — 4.8 MB and 10 MB — and the record is in flight,
  deferred and refreshed once, as its last op left it: a live `Document`
  emits one `update` per transaction, with the delta of all its ops.
- **A list that a move and a push touched could show an element twice.**
  A local push after a move extended the move's position run, so every
  pushed slot read as the moved element (duplicate names, wrong values). A
  position run is never extended now; a peer's extension of one is
  malformed, and a longer one in a peer's block is left out.
- **A splice's embed markers could overwrite a newer `setAt`.** When the
  assign to a slot arrived before the splice that laid it, the splice's
  marker won; both settle by stamp now, so either order reads the same.
- **A move that carried a value from an assign not yet here reported no
  value change**; it reports a `setAt` with the move.
- **A field anchored below an `unset` read as missing after a reopen.**
  A block read from a file was hydrated under the record's base rather than
  the field's own floor.
- **A refused presence update was heard by no one, or as a refused
  hello.** The dialing side dropped what a host's relay carried that did
  not verify (`.catch(() => {})`), and a host counted its presence refusals
  under `syncom.hello.refused` and logged them as `sync.op.refused`. A
  presence instance now raises `refused` (`{ from, forged, unsigned,
  refused }`), both sides count `syncom.presence.refused` by reason, a host
  logs `sync.presence.refused`, and a relay that cannot be taken is logged
  (`sync.presence.receive`). A `change` listener that throws is logged
  (`listener.error`) instead of leaving a rejection unheard.
- **An application's plugin had no methods on the storage.** The facade
  carried a stub for every shipped plugin's method and nothing else, so a
  plugin of the application's reached its methods inside a transaction only,
  though the types promised them on `createDatabase()`'s storage. They are installed at
  open now (a name that would shadow a member of the storage is refused).
- **`ALX_ERR_INVALID_VERSION` was typed as a `SyncomError` code it never is.** It is
  a `TypeError`'s (`typed()`), so `error instanceof SyncomError && error.code
  === 'ALX_ERR_INVALID_VERSION'` was never true. The codes of the typed `TypeError`s
  are their own union now, `TypedErrorCode` (`ALX_ERR_PRESENCE_SIZE` among them,
  which had no row in the reference either); a test reads every code `src/`
  raises and holds both unions and the reference table to it.
- **A presence state could be pinned, and a room filled, for good.** An
  entry's stamp had no upper bound, so a state stamped hours ahead outlived
  every timeout; the host stored and relayed entries without the checks a
  receiver makes; a repeated hello refilled the presence rate; the scopes a
  hello asked for were neither checked nor bounded; empty rooms stayed; and a
  state nested thousands deep threw out of the depth check. A stamp more than
  60 s ahead is refused, the host checks every entry as a receiver does
  before it keeps or relays it, the rate bucket survives a hello, a hello asks
  for 256 scopes at most (stream names or `*`, each once), an empty room
  goes, and the depth is checked without recursion.
- **A layered backend's background failure surfaced in an unrelated read.**
  Under `write: 'back'`, a lower layer's failed write was kept and thrown
  from whatever next waited for the queue — a read that missed the top, an
  `exists`, a `list` — and every failure after the first was lost. Each is
  told to the new `onError` and counted (`failed`); only `flush()`, `sync()`
  and `close()` throw it.
- **`drop()` needed the versions plugin, and a failed `branch()` stayed
  open.** Sweeping a branch asked for its tags before closing it — a
  `ALX_ERR_PLUGIN_MISSING` on the lean core, which left the branch open and locked
  (a failed `branch()` sweeps the same way) — and removed `branch.json` first,
  so a sweep cut short left a directory neither `drop()` nor `branch()` would
  take. The branch closes first, its tags are read only where the plugin
  keeps them, and `branch.json` goes last.
- **A crash or a reader could catch a log index, a segment or `node.json`
  half written.** The `node:fs` backend truncated a file and then wrote it:
  a crash in between left a torn file, and a torn `log/index.json` opened as
  a new epoch (every peer re-bootstraps), a torn `node.json` did not open at
  all. `write(dir, name, content, { atomic: true })` stages the content and
  renames it into place — the log's index and its segments (a scrub rewrites
  them), `node.json`, the schema file, `tags.json`, the catalog, the chain's
  index, the sync registry and `branch.json` ask for it; a record file does
  not (the log's replay mends a torn one, and a rename per landing cost a
  third of the disk's write rate). A temporary file is never listed. A read
  of a tag's record that met a file half written by a landing reads again
  once the landings are down (the flake of the patches suite).
- **A field named like an `Object.prototype` member could take its value.**
  A join read a side's data without checking that it owned the field, so a
  clock naming `valueOf` over data that did not hold it copied the inherited
  function into the record; a merge that dropped a field named `toString`
  did not report it gone; a peer's vector with a `__proto__` key
  re-prototyped the copy the sync manager kept. Own keys alone, everywhere.
- **An encrypted file could stand in for another.** `atRest()` sealed every
  file under one key with nothing tying a ciphertext to its file, so one
  record's file copied over another's decrypted as that one. Ciphertexts are
  bound to their file name now (the additional data of AES-GCM); the
  docs say what stays visible (names, sizes) and what a key cannot tell (an
  older copy put back).
- **`anonymize()` left what it promised to hide.** Keys stayed by default —
  a set's elements (an email), the origins of a clock, the streams of a
  vector — the salt was empty by default, and the hash 32 bits wide. Keys are
  hashed by default now (`keys: false` keeps them), a call without a `salt`
  takes a fresh random one, the hash is 64 bits, and the docs say what it is:
  pseudonymization — the shape, lengths and numbers stay, and a guessable
  string is found again by whoever holds the salt.
- **An op could be signed by a key no one holds.** A node id passed as an
  Ed25519 key by its format alone; the all-zero key and the other points of
  small order verify a forged signature for a share of all messages, so ops
  "signed" by such an id — anyone's to write — went through under
  `signatures: 'require'`, and presence states too. The signing plugin
  refuses those keys (and a y past the field's prime, a second name of a key)
  as forged.
- **One peer could stall a node with a deep tree.** Every tree op refolded
  every move of the field, and the cycle check walked each move up to the
  root: a 10 000-node chain made every later op on that field take 4 s inside
  the mutation queue. The walk stops at 512 ancestors (`MAX_WALK`; a move past
  it is moot, like one that would make a cycle — the same on every node), the
  fold walks an index array, and a field holds 65 536 moves at most
  (`MAX_MOVES`: one more is a `bound` refusal, a snapshot block past it is not
  taken, a join keeps the oldest). One op after a 10 000-node chain: ~15 ms.
- **A counter could lose increments, or diverge, across scopes.** A counter
  kept one slot per origin and compared its stream's seqs: once a record
  moved to another scope, its node's `inc`s were silently nothing, and two
  incs of one node in two scopes summed differently by arrival order. The
  slot is per stream (`origin@scope`) now; a slot keyed by a bare origin reads
  as the global stream's.
- **A peer could push this node's clock years ahead.** A `merge` op was checked
  for the skew of its own stamp, not of the stamps its `meta` carried; the
  first local write to that record then observed them, and every op the node
  made afterwards — on any record — was refused as `ALX_ERR_SKEW` everywhere,
  through a restart. A merge op whose meta is stamped beyond `sync.maxSkew` is
  `ALX_ERR_SKEW` now (malformed, never logged or relayed), a stamp must be a positive
  safe integer, and a stamp a record already holds beyond the horizon is
  never observed into the clock (`clock.skew.ignored`, once per record).
- **The host a node dialed could renumber the node's own streams.** A host's
  `advance` and a joined vector were adopted for this node's own keys, and a
  hello's claim that the host held more of them moved them at once: a gap in
  the node's stream forever, or a seq past the safe integers and a node no
  peer would hear. Own keys never move by `advance` or a join now; a hello's
  claim (`ALX_ERR_REWOUND`) is adopted under `/signing` only with proof — the host
  hands this node's own signed op at that seq — and otherwise only with the new
  `sync.rewind: 'adopt'` (`'report'` by default; `ALX_ERR_REWOUND` carries `adopted`).
- **A deeply nested payload stopped every signing dialer.** Verifying a
  page's signatures recursed through each op and overflowed the stack on one
  nested a few thousand levels deep — `ALX_ERR_PAGE_FAILED`, then `ALX_ERR_STUCK`. An op nested
  past 80 levels is malformed before anything reads it, a verify that throws is
  that op `FORGED` alone, and a local write nested past 64 levels is a
  `TypeError`.
- **One unreadable cursor in a room hid every cursor, and the rejection went
  unhandled.** A peer's presence state with a cursor token the field could
  not read made `presenceCursors` throw, and the ProseMirror and CodeMirror
  adapters called it as `void refresh()`. The token is that peer's cursor
  left out now; the adapters' cursor, selection and undo work report through
  `onError` (or warn `editor.cursors` / `editor.undo`).
- **An editor binding could part ways with its editor, or hang.** An editor
  that threw on a peer's change left the binding's shadow ahead of the
  editor, and later edits landed at the wrong indices; a first load the editor
  refused left the binding buffering the field's events for good; `flush()`
  after a stop never answered — and the adapters' undo waits for it. The
  binding reloads the editor when it throws, a first load that fails stops
  it (`ready` rejects), `flush()` answers at once once stopped, and `stopped`
  and `onStop(reason)` say so.
- **ProseMirror dropped what its schema could not hold without a word.** The
  document left out a mark or a node the field held, and the next edit sent
  that loss to every peer. `onUnfit(delta)` hears it now (a warn,
  `editor.unfit`, without one).
- **A log roll the disk refused hung every write for good.** Once a group of
  ops was on disk, the log rolled — sealing a segment, writing its index — and
  only then answered the group's writers; a roll that threw (the disk full as
  the segment was written) answered no one, and every write landing behind
  them in log order waited forever, `flush()` and `close()` with them, even
  after the disk came back. The group is answered whatever follows its append
  now: a failed roll seals nothing, is logged (`log.roll.failed`, at `error`),
  counted (`stats().log.rollFailures`), and the next append rolls again.
- **A telemetry writer of the application's could hang the same way.** The
  core took a writer given to `createDatabase({ telemetry })` as it was, checked for
  `enabled` and `withSpan` alone, and called some twenty methods on it: one
  missing or throwing after an append left the writes waiting. A given writer
  is contained now — a method it lacks records nothing, one that throws is
  swallowed, `withSpan` runs the work exactly once whatever the writer does.
- **A scrub cut short could lose acknowledged groups.** A purge rewrote the
  journal holding the id's ops in place; a crash half way through read back at
  the next open as a torn last line, and every group after the tear was gone —
  the node then handed out its own seqs again, which its peers dropped as
  duplicates. The copy goes under a new name now, which an open reads first,
  and the old journal is removed after it; a copy a scrub left behind is
  removed at the next open, so no payload the scrub took survives it.
- **A failed group could come back in part.** A journal line was taken seq by
  seq: a group whose append failed after its bytes landed, followed by a
  shorter group that took its seqs back, came back at the next open with the
  failed group's tail. A line is a group whole or not at all now.
- **A list run of more than about 130 000 elements threw `RangeError`.** A run
  of a list's elements may hold `MAX_RUN` (1 048 576) of them, but joining two
  pieces of one spread the second into `push(...)`'s arguments, which V8 caps:
  a peer's snapshot with such a run, or an extension of a run whose parent had
  not arrived yet, failed the page. The same spread sat on eight other paths
  (a transaction's changes, a diff's patches, a compaction's mark patches, an
  undo step, a delta of many embeds, a block's spans). None is left.
- **`merge()` threw on a field named like an `Object.prototype` member.**
  `merge({}, { constructor: [2] })` read the inherited `constructor` and threw
  a `TypeError`; it reads the target's own keys only now.

- **Two ProseMirror editors could answer each other without end.** Where
  concurrent edits merged into a structure the schema could not hold, both
  adapters fitted the field at once, the field kept both fits, the doubled
  structure fit no better, and both fitted again, the document growing
  every round. The adapter now never answers a peer's change with an edit:
  every reader builds the same document from the field, and what the field
  lacks of it goes out with the editor's next edit. Opening an editor
  writes nothing.
- **Two CodeMirror editors could make two line breaks of one.** CodeMirror
  reads `\r\n` and a lone `\r` as a line break, and each adapter sent the
  `\n` it showed as soon as a peer's change brought the `\r`: a lone `\r`
  fitted on two nodes at once became two breaks. The fit now goes out with
  the editor's next edit, as ProseMirror's does; until then a peer's change
  shows as the field's text read again, each break where it was.
- **A marker inserted and changed in one turn read as its first value.**
  `toDelta` composed the change onto the insert as an `embed` attribute,
  which a reader takes for a mark: an editor bound to the field kept the
  block it was inserted as. The insert now carries the marker it ends with.
- **A peer's older mark was reported over text a newer one holds.** A mark
  arriving after a newer one of its name was reported over its whole range,
  so an observer, or an editor binding, showed it where the reading shows
  the newer one. It is reported over what the newer ones leave.
- **An editor binding could drift from its field.** `expect` compares
  text, and a peer's change made of the characters it replaced — a letter
  cut and typed again — let a delta land by index over the new characters,
  not as the binding had rebased it: the binding now reads its own event
  against the delta it rebased and reloads where they differ. A send right
  after a failure went out over the delta the failure dropped, and its
  reload never came: sends now wait for it. And what was typed while the
  field was being read again was sent over the contents that replaced it:
  it now goes with them. Each left an editor apart from the field until
  the next reset; under load the two-editor tests failed one run in seven.
- **A deferred window could run its flushes back to back.** A window armed
  while the previous flush was queued or writing fired inside it, so once a
  record's file took longer to write than the window (a text of thousands
  of runs on disk), the flushes ran one after another, each with a
  keystroke or two, each writing the whole record while the writer waited
  behind it: typing at the start of a text fell to about 40 characters a
  second past 12,000 of them. A window is now armed when the flush before
  it is done, and is as long as that flush took when it took longer than
  `defer`; the same typing holds at about 12,000 a second.
- **A list, text or tree field a peer's first op made empty was not
  reported.** An op on a field this node did not hold that left it reading
  as `[]` — a tree move of an unknown node into the trash — made the
  field, but the turn's changes left it out, so an observer's reading
  lacked it. It is reported as a reset to the empty value now.
- **A writer that never yielded slowed down with every write.** Over
  `memory()` an await loop never lets the deferred window's timer fire, so
  every record it wrote stayed held in the cache, and each write walked all
  of them looking for one to evict: inserts fell from about 45,000 a second
  to 2,000 within twenty thousand. The window now also lands by count (1,024
  records or 8,192 positions), a write looks at a bounded few of the oldest
  entries to evict, and the log and the landing take a range's ends with a
  loop rather than a spread an argument list cannot hold. A text insert's
  marks are read at its index alone (`styleAt`, one walk of the marks and
  the rope's measures), never from the whole text's spans.
- **`applyDelta` refused a marker set over two slots.** A delta that sets two
  neighbouring block markers alike composes into one retain over both;
  `applyDelta` sets the marker of every slot of the range now. And an editor
  binding whose sends keep failing no longer retries in a loop that holds
  the event loop: it reloads after a growing pause and stops after five
  failures in a row (`onError`), and a `ALX_ERR_STALE` that no event explains reloads
  instead of waiting forever.
- **A live Record read a path write as a field of its own.** After
  `update(id, { 'profile/city': 'Kyiv' })` a Record held both the old
  `profile` and a `profile/city` property, where `get()` reads
  `{ profile: { city: 'Kyiv' } }`. A Record is now refreshed with the
  composed reading on every path, a repair's included.
- **A cut across a peer's insert reported the insert as cut.** A `splice`
  that cut a range of a run another node had typed inside (unseen by the
  cutter) was reported as one change from the first cut slot to the last —
  the peer's characters between them included — so a view or an editor
  following the changes dropped text the field kept. A cut now reads as one
  splice per stretch of the reading (`spansOf` in the sequence engine), and
  an insert that also brings a waiting op's elements into view reads as a
  `reset` of the field.
- **`toDelta(changes, field)` missed a deleted record.** Asked for one
  field, it skipped the whole-record `delete`/`purge` change (it has no
  field) and a reset of a prefix of the field, and answered an empty delta
  where it must answer `null` — read the field again.
- **A refused handshake push no longer closes the inbound half, and a failed
  dial is retried.** A push the host refused during the handshake (a rate
  limit, a page over `opsPerPush`) stopped the handshake before the
  `changes` subscription: nothing came from the host until a reconnect or
  `enableNode(url, false)` and `true`, and with no pages there was no sign of
  life to push the rest at. The subscription opens anyway now. And a
  `connect(node)` that threw left the node dead until `enableNode()` or
  `removeNode()`: it stays in `peers()` with its error, and the next
  `sync()` dials it again — no timer, as before.
- **The types say what the code does.** `browser.d.ts` re-exports every type
  `index.d.ts` does — the CRDT branch's (`Patch`, `Version`, `Tag`,
  `TextSpan`, the payloads…) never reached the browser condition — and a
  consistency test keeps it so. The storage `error` event is a union with
  `ALX_ERR_UNPERSISTED` (`ids`, no `op`); `sync` events carry `outOfScope`;
  `applyOp` takes its `{ pendingMax }`; `OpLog.pins`, `SyncManager.pendingOps()`,
  `UndoManager.listenerCount()`, the hello's `version` and a write context's
  `removals`/`own` are declared; `Patch` takes `mark`; and the doc comments of
  `skipped`, `pageSize`, `branch()`, `branchInfo()` and `drop()` are right.
- **A malformed register, counter or set payload is reported.** A peer's
  `write` or `set` without a plain object, `inc` of no finite number, or
  `add`/`remove` without an array applied as nothing and said nothing — the
  sequence and tree ops already reported theirs. They are `ALX_ERR_OP_REFUSED` with
  `reason: 'malformed'` now, counted, still logged and relayed as no-ops.
- **A live `Document` reads as `get()` after a change too.** It loaded through
  the lens and the read hooks, but every change it followed — a write here,
  an op from a peer — handed it the record as stored: a redacted field showed
  its raw value after an unrelated `update()`, and a record of an older
  schema version showed its old field names after an `inc()`. The refresh
  now reads through the lens and `beforeRead`/`afterRead`; with either in
  play it runs once the write is done, outside the mutation queue (a read
  hook may write), in the order of the writes.
- **A snapshot block is held to the node's `sync.pendingMax`.** The op
  path took a node's bound, the snapshot path the default 4 096 whatever
  the option said: a node that raised it still dropped blocks a peer's ops
  could have built there. `normalizeMeta` and `normalizeSeq` take the bound
  a `merge` op is applied under.
- **Small edges.** A listener the `maxListeners` cap refuses is no longer
  left registered behind the throw. `diff()` of the CRDT deltas takes a
  `null` side and a non-collection under an array instead of throwing, and
  no longer reads a string as a set of its characters. `$text` at a tag says
  that a tag keeps no text index, not that the entity has no search fields.
  `update()` with an invalid id is `ALX_ERR_INVALID_ID` like every other writer, and
  its `ALX_ERR_NOT_FOUND` (and `swap()`'s) carries the `id`. `applyPatches()` names
  an unknown action as such. `adopt` walks a peer's vector by its own keys.
- **A failed undo never inverts part of a record twice.** When a hook or a
  validator refused a later op of one record's inverse, the earlier ops of
  it had landed but the record stayed on the undo stack as the step left
  it, so the retry took them back again (`views` 2 → 1 → 0). The record now
  waits on the stack from where the landed ops left it — their way back is
  on the redo stack — and the retry takes back the rest.
- **A counter stays a number every node reads alike.** One origin's sum had
  no bound: past `Number.MAX_VALUE` it became `Infinity`, saved as `null`,
  so a node that reloaded the record counted again from 0 while one holding
  it in memory kept `Infinity` — a divergence a peer could cause on purpose.
  Each origin's sum now stays within ±`Number.MAX_SAFE_INTEGER`: an `inc`
  past it is a bound refusal (`detail: 'counter'`; `ALX_ERR_FIELD_KIND` locally,
  `ALX_ERR_OP_REFUSED` from a peer), the same on every node; a snapshot slot past it
  is not taken; and the sums add up in origin order, so a counter of
  fractions no longer reads differently by the order of arrival. A merged
  record this node did not hold is joined like any other rather than copied,
  so data its meta does not back — a slot or block refused, a value with no
  stamp — does not come with it.
- **`compact()` keeps what a record reads as.** It made a text again from its
  string and dropped its marks, dropped a counter at `0`, and refused a text
  or a list longer than one run (`ALX_ERR_FIELD_KIND`, `detail: 'run'`). The marks
  in force are laid again now, in stamp order and with the expand rule their
  anchors had (`marksIn` in src/sequence.js; patches take a `mark` action), a
  counter at `0` is made again with an `inc` of 0, and a long field in runs
  of `MAX_RUN` — `restore()` too. And one `splice()` that a writer's own run
  cannot hold whole anchors a new run instead of overflowing it, as typing
  past a full run already did.
- **`spans()` reads a name that has both plain and stacking marks.** A
  stacking (`many`) mark newer than a plain mark of its name over the same
  characters threw `marks[key].push is not a function` from `spans()` — a
  read any peer could break with two marks — and a plain mark whose value
  was an array took the stack's entries into the block's own value. On one
  name the two now mix in stamp order: a plain mark takes the place of what
  is there, a stack included, and a newer stacking mark starts a stack over
  it.
- **An array spliced into a text, or a string into a list, is refused.**
  `push(id, 'body', [1])` on a text field was let through the local kind
  check; the list it made outranks a text, so the text was dropped — on
  every node the op reached. A splice now names its kind by its content
  and meets the field's before it is stamped (`ALX_ERR_FIELD_KIND`, the field left
  whole), as a string on a list already did inside the engine.
- **A kind clash converges.** Two nodes making one field as different kinds
  at once — a write carrying it as a register, an `inc`, an `add` or a
  `splice` to it — stayed apart for good: each refused the other's op, while
  a snapshot merge of the same two states let the register win. One rule
  now, on the op path as in the merge, by the kinds alone: a register
  outranks a counter, a counter a set, a set a list, a list a text, a text a
  tree. Where the winner's op arrives, the loser's state is dropped; where
  the winner is held, the loser's op is refused for that field
  (`ALX_ERR_OP_REFUSED`). Locally a write of another kind is refused before it is
  stamped (`ALX_ERR_FIELD_KIND`), for `write`, `set`, `inc`, `add` and `remove` as
  for the sequence and tree ops.
- **The edges of branches, patches and tags.** `drop()` wiped any storage
  handed to it; `branch()` opened over an existing storage and merged the
  parent into it; a fork that failed left a half-made directory for the
  retry to reuse; a merge asked only after the source's own streams, so a
  third node's ops the parent had compacted past were skipped as gaps while
  `merge()` reported success. A patch was checked more loosely than the
  method of its name, so `applyPatches()` could mint nothing and answer with
  a count; a `SyncomError` from a second op left the first committed, so a
  `restore()` could land its reset without the rebuild; the `removals` a
  patch named were kept by reference in the log; a `tags.json` line's name
  became a path under `tags/` unchecked (such a line is dropped at load,
  `tags.dropped` with `reason: 'name'`); `createDatabase('path')` opened the default
  directory in silence — `createDatabase()` takes an options object, and anything
  else is a `TypeError`.
- **A failed undo never inverts a record twice.** A throw on the third
  record of a step — a hook refusing its inverse — put the step back whole,
  though the first two were already inverted and their redo was lost; the
  next `undo()` inverted them again. A step keeps its seqs per record: on a
  failure the records taken back leave the step with their way back on the
  redo stack, and the rest wait for another try. The own seqs the manager
  kept are forgotten below its pin instead of growing for its life.
- **An unreadable `tags.json` no longer fails `createDatabase()`.** The tags are
  auxiliary, yet a torn `tags.json` failed the open like `node.json` does.
  The storage now opens without tags, keeps the file aside as
  `tags.corrupt.json` for a repair by hand, warns `tags.unreadable`,
  reports `stats().tags.corrupt` and refuses `tag()` with `ALX_ERR_CORRUPT`; every
  record changed meanwhile has its file kept once under `tags/.pending/`,
  and the next open with a readable file hands those copies to the newest
  tag, so the tags a repair brings back read as they did.
- **A snapshot that carries a purge scrubs the joiner's log.** A node that
  held a record's ops and then bootstrapped from a peer where the record was
  purged kept the payloads in its log and served them to the peers behind
  it. The bootstrap merge now scrubs every id the page purges, as a peer's
  page does.
- **An op on a sealed record is skipped, not accepted.** A peer's op on a
  record this node keeps `encrypted` was logged as applied, so a replay or
  a fold of the log would have applied what the node never did; it is
  flagged `skipped` now. Also: `ahead: 'hold'` accepts `retention.ops: 0`
  (keep everything), and `repair(id)` counts a held op this node has since
  applied.
- **Offline writes past retention reach the host.** A node that wrote more
  ops than `retention.ops` before reaching a host had the oldest compacted,
  and the host took none of them — nor any later one of that stream —
  without a word. A node that dials now keeps its own ops until every
  enabled registered node holds them (`listNodes()` shows `acked`,
  `OpLog.retain(keep)` is the hook), and a host that lacks ones the log no
  longer holds is reported once per hello as `ALX_ERR_UNDELIVERABLE`.
- **A restored directory no longer forks its node in silence.** A node
  restored from an older copy minted again seqs its peers already held, and
  they dropped its new writes as duplicates. At hello it now reports
  `ALX_ERR_REWOUND`, moves its streams past what the host holds, and bootstraps from
  the host to get back what the lost ops wrote.
- **Logged is committed.** A record file (or chain block) that failed after
  the log append rejected the write while its op stayed logged and
  replicated, and the writer read the record as missing until a reopen. The
  write now stands: the entry is held in memory, the batch is replayed onto
  the files at the next open, and the storage reports `ALX_ERR_UNPERSISTED`. A
  peer's batch is held the same way.
- **A torn record file is `ALX_ERR_INTEGRITY`**, not a bare `SyntaxError` from
  `get()`/`has()`; `repair(id)` rebuilds it.
- **A collection answers for its own records.** `collection.get(id)`
  returned a record of another collection, and `update`, `delete` and
  `record` acted on one; `get` is `null` there now, the others reject with
  `ALX_ERR_NOT_FOUND`. An entity named like a storage member (`get`, `close`, `log`…)
  replaced it, or broke `createDatabase()` with a bare `TypeError`; it is refused at
  `createDatabase()`.
- **`cursor.one()` leaves the cursor as it was** instead of a `limit(1)` the
  next `fetch()` kept.
- **Indexed objects match whatever their key order.** `$eq`/`$in` through
  an index, and unique keys, compared JSON text; they compare canonical keys
  now, as the predicate does.
- **`merge()` and `diff()` walk own keys and never take `__proto__`** as a
  field (a JSON-parsed delta set the result's prototype).
- **`import { createDatabase } from '@alexify/syncom'` works in Node.js ESM.** The root
  re-exported through spreads of locals, which Node's CommonJS lexer cannot
  read; both barrels spell their exports out.
- **Docs that disagreed with the code:** failing listeners and watch runs
  log at `warn`, not `debug`; an op that skips ahead is dropped as a gap, not
  set aside; there is no read-only open for a second tab; a host relays an
  op its validator or `beforeApply` skipped; a nested object is one
  register; the event tables list `log`, `refused` and every `error` code.

- **The debt that had no decision attached.** The `Emitter`, the logger
  and `loadKeys` lived twice (once per platform half); they are
  `src/emitter.js`, `src/logger.js` and `src/crypto/keys.js` now, shared, and
  "in scope" is defined once in `src/scope.js`. The directory lock uses an
  exclusive create where the backend has one (`fsi.create`, on `node:fs`
  and the memory backend), so openers racing for a free lock lose
  deterministically; `createDatabase({ lock })` takes an object (`mode`, `staleAfter`,
  `poll`, `timeout` — a `'wait'` that gives up). `createDatabase({ maxListeners })`
  tunes the listener cap, a hundred by default (ten threw at the eleventh
  `change` listener). `$regex` is capped at 1000 characters and
  `projection(['__proto__'])` refused. A torn registry file is reported and
  skipped at open; a torn `node.json`, `schema.json` or `.blockchain.json`
  rejects with `code: 'ALX_ERR_CORRUPT'` and the file's name. The OPFS backend keeps
  its directory handles, the browser crypto its imported keys; the log's
  `latestTs` rides in the index, its open builds the dedup set once.
  `examples/` is linted and closes its
  storage; the wrpc integration test skips only on `MODULE_NOT_FOUND`.
  Removed: `between`, `vectorDominates` (no callers).
- **Docs, types and comments that had drifted from the code.** The API
  reference named two subpaths (there are three; `createIdbFsi` now has a
  line), `migrate()` without its `actor`, `fetch()` returning ids (rows),
  `schemaInfo` without `held`, `remote` without `schema`, the write hooks
  without `purge`; `storage.logger`, `OpLog.latestTs` and the `Collection`
  and `Document` constructor types existed at runtime but not in `index.d.ts`;
  the package consistency test now checks the subpaths' exports against
  their types too. Comments that said the opposite of the code are fixed
  (`packOps` is the wire shape, not the log's; a streamed snapshot page is
  collected whole; a torn open log file is dropped, not bootstrapped; the
  mesh helper waits three polls).
- **What an operator could not read at runtime.** `storage.stats()` (queue,
  cache, catalog, log, chain, lock — from memory), `peers()[i].lastError`,
  `sync.hosted()` (every live `changes` feed on a host) and a `log` event
  when the log seals a segment (`floor` is where a resume still works).
  `via` on `change`, `apply` and the apply hooks is `{ url, node }` of the
  peer, on both sides; before, the dialing side handed out its internal
  peer object — with the registered token on it.
- **What an operator could not see.** Spans for a served snapshot page
  (`syncom.snapshot`), a scrub (`syncom.log.scrub`) and a catalog rebuild
  (`syncom.catalog.rebuild`); histograms for hook durations
  (`syncom.hook.duration{syncom.hook}`) and the lock wait at open
  (`syncom.lock.wait`); a counter for calls a hosted unit refused before the
  handler (`syncom.hello.refused{syncom.code}`); observable gauges for the
  outbox, the mutation queue, the cache, the catalog and the log; `skipped`
  as its own outcome of `syncom.ops.received` (it hid inside `applied`).
  `includeIdentity: false` now also keeps the scope and the exception text
  off a span. A log that changed epoch says so (`log.epoch.new`, a warning
  when a log was there); an event listener or a `watch()` that throws is
  logged at warn, not debug; the OPFS backend swallows only "not there"
  from `exists()`/`remove()` and lets a denied or broken storage surface.
  The log events are documented as a surface in the telemetry guide.
- **Every record inserted through a collection stayed in memory for good.**
  `Collection.insert()` returned a `Document`, and the storage kept every
  `Document` ever made, which also exempted its cache entry from eviction —
  the "bounded" cache was unbounded for collection users. Live Records are
  now held weakly: one the application still references pins its entry and
  follows the record; one it dropped is collected, and the pin with it.
- **A bootstrap paid a full commit per record.** Every snapshot record went
  through `[COMMIT]` on its own: a log append, a chain block, a tail-pointer
  rewrite and a record write each, and one log entry per record towards
  `retention.ops`. A page is now joined as one batch under one turn of the
  queue — one append, one block, one catalog flush — with the same hooks,
  events and `merge` ops as before. A record the dialer keeps sealed no
  longer fails the page; it is left alone and logged.
- **`snapshot()` listed the data directory on every page** and loaded every
  entry to decide what to send — O(N) per page, O(N²/limit) per bootstrap,
  and a decrypt per sealed record just to skip it. The catalog now keeps a
  row for every entry with a file, tombstones included (`gone`), and a page
  is a slice of its sorted ids; a record this node cannot read is left out
  of the page instead of failing it. The persisted catalog changed shape (an
  older file is rebuilt once).
- **The catalog was written on the mutation queue.** Every 64th write paid
  for a full serialization of the catalog before it returned; the save now
  runs off the queue (the rows and the stamp taken as it starts, one save in
  flight at a time, `close()` waits for it).
- `node:fs` writes no longer `mkdir -p` on every call (once per directory;
  a directory removed behind the storage's back is made again); a local
  write mints its seq without copying the whole vector (`OpLog.seqOf`); a
  scrub finds an id's entries through an index instead of a walk over the
  retained log.
- **A failed relay left the peer behind until the link reconnected.** A 429
  or 413 (or any failed push) dropped the outbox and nothing re-pushed until
  the next handshake, which on a stable link never came: silent divergence
  until a manual `sync()`. The peer is now marked `behind`
  (`peers()[i].behind`), queues nothing more, and is caught up from the
  vector — what a handshake does — at the next sign of life on the link (a
  page received, an op to relay) or on `sync()`, backed off by timestamp
  (1 s doubling to a minute) after a failed recovery.
- **Pushes to one peer could overlap.** The handshake push and `sync()`
  bypassed the relay's single flight, so two pushes could carry one op and
  the vector answer was last-writer-wins. Every push now runs on one chain
  per peer (`peers()[i].pending` counts the one in flight).
- **The outbox was unbounded.** `sync.maxOutbox` (default 10 000) drops the
  backlog beyond it, logs `sync.outbox.dropped` and marks the peer behind.
- **A page from the host taught the dialer nothing.** The host's vector was
  known from hello and push answers only, so ops that came down the feed
  could be offered straight back. Every op a page delivers now advances the
  known vector; a push answers with the keys the page touched (merged, not
  replaced) and a snapshot carries the vector on its first page only.
- **A host that kept answering 428 was greeted forever.** Five fresh hellos
  in a row refused with 428 end in one `error` `code: 'ALX_ERR_HANDSHAKE_LOOP'`.
- A repeated hello no longer refills the peer's rate bucket; `bytesPerPush`
  counts UTF-8 bytes rather than UTF-16 units; a feed page carrying only the
  dialer's own echoes moves the cursor without an `applyRemote` or a
  registry write; `close()` refuses writes from the moment it is called.
- **A roll could seal an op before its record was written.** `OpLog.append`
  rolled after writing the new batch, sealing it out of the tail a reopen
  replays — a crash between the log append and the record write left an op
  in the log and the vector that no replay ever applied. The storage now
  opens its log with `sealApplied` and marks each batch `applied` once its
  records are written; a roll stops short of the oldest batch still pending,
  so a crash, or a record write that failed while later writes went through,
  is replayed at the next open. `close()` seals what is applied, so a clean
  reopen replays nothing.
- **A page the dialer could not apply was stepped over.** A `beforeApply`
  that threw, or a record file this node could not read, failed the page and
  the next page moved the cursor past it: its ops were lost to this node for
  good, reported only as `gaps`. Pages now run one after another per peer, a
  failed page closes the subscription and reopens it from the last saved
  cursor (`error` `code: 'ALX_ERR_PAGE_FAILED'`, with `cursor` and `attempt`), and
  the third failure in a row leaves the peer `stuck` (`code: 'ALX_ERR_STUCK'`,
  `peers()[i].stuck`) rather than silently behind. `gaps > 0` on a page is
  logged (`sync.gaps`).
- **A record this node cannot read no longer poisons a page.** An op on a
  record whose file is torn or fails its integrity check is skipped like a
  `beforeApply` `false` — logged, relayed, replay-safe — and reported
  (`error` `code: 'ALX_ERR_OP_UNREADABLE'`, metric reason `unreadable`); before, the
  whole push failed and a host's dialer offered the same page at every hello.
- **`swap()` compared outside the mutation queue**, so two concurrent swaps
  on one expectation could both pass; the comparison now runs inside the
  queue (`expect` on the commit), against the record as it reads.
- **Data was shared by reference across the boundary.** `get()` returned the
  cached object, `set()`/`update()` kept the caller's; editing either changed
  the cache, the in-memory log entry (later written to disk by a roll or a
  scrub) and the base of the next write, without an op. Everything now
  crosses as a JSON copy — `get()`, a cursor's rows, the write payloads.
  `getCachedData()` and `snapshot()` stay raw.
- **A pending read hook blocked every write.** The guard against writes from
  inside a hook counted `beforeRead`/`afterRead` too, so any `set()` that ran
  while a read hook was in flight was refused. Read hooks run outside the
  queue; a write from one simply queues.
- A peer's op refused by the register/counter rule no longer fails the whole
  push when nobody listens for `error`: the emit is guarded, the vector
  advances, and the peer stops offering the same page on every hello.
- `OpLog` now receives the storage `logger`, so an unreadable segment or open
  file is reported rather than silently skipped.

- `Database.saveData()` did not await `encrypt`/`decrypt`, so encryption at
  rest in the browser stored a serialized promise (`{}`) instead of ciphertext.
- `apply()` ignored the data of a `write` record and only understood `delete`
  by `key`; a full write now replaces the state and Database's own
  `{ type: 'delete', id }` shape empties it.
- `Blockchain.validate({ from })` threw on an unknown hash instead of
  answering `false`.
- `loadKeys()` threw `ENOENT` when `public.pem` existed without `private.pem`;
  the pair is regenerated.
- `SyncManager` persisted nodes under `<host>.json`, so two peers on one host,
  or a url without a port, overwrote each other.
- `Database.validate()` threw `Cannot use 'in' operator` when called with no
  arguments, and silently returned `false` for `validate({})`. It discriminated
  on `'last' in idOrOptions`; it now keys off whether the first argument is a
  record id (a string), which is what actually separates the two call shapes.
- `Emitter.emit` dropped every argument after the first, so the `update` event
  a `Document` emits delivered `data` but never `delta` — despite `index.d.ts`
  typing the listener as `(data, delta) => void`.
- `browser.js` was a hand-inlined 810-line duplicate of `src/`, importing a
  `./metautil.js` that did not exist and calling an `fsi` binding that was
  never defined. It is now a two-line shim over `src/index.browser.js`.
- `index.js` did not re-export `SyncManager`, which `index.d.ts` declared.
- `package.json#browser` mapped `./src/runtime/node.js` to
  `./src/runtime/browser.js`; neither path existed.
- The `test` script globbed `tests/*.test.js` while every test file was named
  `tests/<name>.js`, so it matched nothing. Five tests additionally required a
  `../lib/` directory that does not exist in this layout.
- `examples/main.js` required a `globalstorage.js` that does not exist.

### Security

- **What a unit says stays with the peers it greeted.** Every unit named its rooms `syncom:<scope>` and its events
  `syncom/presence`, `syncom/revoke` and `syncom/greet`, whatever it was mounted under. With two databases on one server,
  whoever was greeted by the one with the wider rules heard the presence of the other. Where one client dialed both, a
  scope that one database took back was forgotten by the node of the OTHER, its records with it, and the node that had
  lost the scope kept what it held and was told nothing. The rooms and the events carry the name of the unit now:
  `archive:<scope>`, `archive/presence`. A unit mounted as `syncom` has the names it had. Two units of one database are
  apart too: presence passed between them before. SYNC-69. Budgets raised by measure: `/host` 39 (38.963 KB, 154 B of
  it), `/hubs` 26.15 (26.141 KB, 114 B), `/all` 284.05 (284.044 KB, 117 B).
- **A unit of another name is heard.** `createWrpcLink(client, { unit: 'archive' })` listened for the events of `syncom`:
  a node of a renamed unit got no presence, and heard of a scope taken back at its next hello alone. SYNC-69.
- **A unit serves a caller by what it granted, never by what another unit on the server did.** What a hello left was kept
  once for the connection, so where a server mounted two databases — or one under two sets of rules — a caller greeted by
  the unit with the wider rules read the records of the other by that grant: `scopes: () => ['design']` on one, `'*'` on
  the other, and a snapshot of the first answered every scope. Each unit keeps its own now, and a caller it has not
  greeted is nobody to it (428 `HELLO_FIRST`). A server with one unit was never open to it. SYNC-66. Budgets raised by
  measure: `/host` 38.65 (38.635 KB, 61 B of it), `/all` 283.6 (283.572 KB, 32 B).
- **A served engine takes of a lease's options only what a lease may be asked.** `serveEngine()` handed the
  options of a `lock` and a `mutex` call to its engine as the port sent them. An object as `staleAfter` became an
  expression in MongoDB's lease pipeline: against a real server (7.0) a `{ $function }` there ran the caller's
  JavaScript on the server and set the lease's expiry (86 400 s in the probe). And `mode: 'wait'` was run over
  there: a request that waited took `@slot.0` after its port had closed, with nobody left to release it, and held
  the slot until its lease lapsed. The served side takes `staleAfter` and `poll` — each an integer of ms a timer
  takes — and `queue`, a boolean; anything else is a `TypeError` before the engine is reached (0 statements reached
  the server in the same probe), and it asks its engine to hold or refuse at once whatever the message says. The
  wait is the proxy's for the engine's lease as it was for a named lock: `createDatabase({ lock: 'wait' })` over a
  `remoteEngine` is a try a call, cut by `lock.signal` on its own side. A lease the engine grants after the port
  stopped is let go of at once. (MongoDB's own door, `hold()`, has refused a `staleAfter` that is no number since
  the options' commit.) Budgets raised by measure: `/engines` 17.15 (17.129 KB, 193 B of it), `/locks` 8.25 (8.236 KB,
  76 B), `/all` 248.9 (248.881 KB, 73 B).
- **`_id` is no field of a record, on any path.** A record's `_id` is the storage's own id of it — answered beside
  the data, used by `{ _id }` queries, never replicated — and only `set`, a whole write and `unset` kept it out of
  the data. Locally `inc(sid, '_id', 5)`, `add`, `push`, a list's, a text's and a tree's methods and the update
  operators made a field `_id`, which became an op and replicated; and a PEER's op or a snapshot's record could
  carry one whatever the local rule said: `get()` of such a record answered another record's storage id, the log
  relayed it, and its owner could not take it off (`unset(['_id'])` was refused). One rule now (`isField`,
  src/paths.js: a path that is not `_id` nor under it). Locally every method that writes a field refuses it, the
  kinds' and the patches' too, and a whole record or a tombstone's data that carries it is written without it.
  From a peer a `write` or a `set` lands without the field, an op of another kind on it is `malformed`
  (`ALX_ERR_OP_REFUSED`, logged and relayed: no gap), and a record joined as state loses it from every map of its
  meta, so from its data. An app state's path may not be `_id` either. Budgets raised by measure: the main entry 102.1
  (102.077 KB, 72 B of it), `/text` 45.55 (45.517 KB, 108 B), `/mql` 21.85 (21.809 KB, 92 B), `/undo` 9.45 (9.432 KB,
  79 B), `/versions` 46.5 (46.482 KB, 56 B).
- **A filter, an update, a projection or a pipeline of `/mql` can no longer write `Object.prototype` or end the
  process.** Two ways into `Object.prototype` from a caller's input: a projection that computed a field under
  `__proto__` (`find`, `findOne`, `$project`, a `findOneAnd…` projection — `compute` read `out['__proto__']`, which is
  the prototype of every object, and wrote into it), and an upsert's filter (`{ "__proto__.x": … }`, alone, under
  `$eq`, under `$and`, in a `bulkWrite` — `layAt` walked to it the same way). One `findOne` copied a field of a
  record onto every object of the process. Every name is held to one rule now (src/mql/names.js: a segment of the
  core's — non-empty, no control character, never `__proto__` — and no operator) wherever one is taken: a path of a
  filter, a sort, a projection, an update, `$unset`, `$unwind` and its `includeArrayIndex`, `$group`'s fields,
  `$count`, `$addFields`/`$set`, a key of an expression's object; a key `__proto__` of a document or a value is
  refused; and the walks that make a property on the way read own keys alone. And one update ended the process:
  `{ $set: { "tags.16000000": "x" } }` padded the array with nulls up to the index — and stored and replicated them
  — until the heap ran out; an index more than 1 000 past the array's end is an `ArgumentError` now. A value or an
  expression nested by the thousand ended the recursion that walks it as a bare `RangeError`: a value nests 64
  levels (the bound of every write) and an expression 64, each an `ArgumentError`. Budgets raised by measure: `/mql`
  19.1 (19.074 KB, 661 B of it), `/all` 247.3 (247.268 KB, 481 B), `/versions` 46.4 (46.353 KB, 12 B), `/schema` 9.25
  (9.206 KB, 7 B), `/undo` 9.4 (9.354 KB, 6 B).
- **A peer is told of no scope it was not granted.** `hello` answered the host's whole vector, so a client of one scope
  learned the name of every other, who writes there and how many ops; a host that had joined a state said each of them
  twice. The vector at `hello` and beside a snapshot holds the global streams, those of the scopes granted and the
  caller's own; the caller's `hello` is narrowed the same way. At 4 000 scopes the answer was 646 KB, for a client of one.
- **A word on a joined state is taken on proof.** An `advance` says that the state a node joined covers the ops of other
  nodes up to a seq, and whoever takes it drops those ops as duplicates. It was believed on its speaker's name, and said
  again by everybody who took it: one host that lied, or was restored wrong, silenced a writer at every node behind it,
  with no error anywhere, though a node read that writer's ops from an honest host itself. Now each stream of it comes
  with the header and the signature of an op its origin made at that seq or past it, in the op (`proofs`, slot 21) and
  on a snapshot's first page. Under `sync.signatures: 'require'` a stream without one is refused, under `'verify'` one
  that does not check (`ALX_ERR_WORD_UNPROVEN`, `sync.word.refused`); under `'verify'` a word with no proof is still
  believed, and SECURITY.md says so. `sync.word.taken` and `syncom.word.streams` tell what was taken. The last op of a
  stream the log lets go of leaves its proof in the `proofs` kv namespace. A word is some 775 bytes a scope: 2.9 MB for
  a hub that joins 4 000 scopes. Budgets, by measure: the core 83.1 → 85.15 KB (85.119 measured, 2 106 B of it), `/all`
  209.4 → 211.65 (211.618, 2 310 B), `/versions` 43.65 → 44.9 (44.874, 1 287 B), `/signing` 7.25 → 7.35 (7.312, 104 B),
  `/telemetry` 5.2 → 5.25 (5.243, 77 B), `/sync` 50.3 → 50.35 (50.324, 33 B), `/engines` 13.45 → 13.5 (13.456, 21 B),
  `/undo` 9.25 → 9.3 (9.260, 17 B).
- **An op held for a newer schema version no longer escapes the host's rule.** Under `ahead: 'hold'` an op was held
  before `authorizeWrite` was asked: a peer that claimed a newer version wrote what the rule refuses, and it landed when
  the host was upgraded. It is judged first now, against the record as what is held leaves it, as are its scopes.
- **A purge reaches a node that holds newer versions at once.** It was held with the rest: the record was read on until
  the upgrade, and its payload stayed in the log after it.
- **A sealed blob cut to another length opens nothing (code review №8, S-6).** A read tells a blob's size and
  opens a range without reading its last segment, and the size came from the length at rest, which nothing
  authenticated: somebody who could write the store — not the key — cut a blob to its first segments and laid its
  own key after them, and a read told the shorter size and opened what was left; `16 bytes ‖ the blob's own key`
  read as a true blob of no bytes. A register's length and the digest caught both above the keyspace; a reader of
  the keyspace alone caught neither. The length at rest is in what the key is sealed at now, a blob of no bytes
  has its one segment opened, and `get()` opens every segment.
- **A signed URL no longer reaches the log through a fetch's error (code review №8, O-4, O-5).** A direct
  transfer that failed was logged (`sync.direct.failed`) with the whole error, whose `cause` is what the
  platform's `fetch` threw — and a fetch that names the URL it could not reach (a browser's, many an application's
  wrapper) put the signed URL in the log line. The record carries the `reason`, the `direction`, the status and of
  the cause its `name` and `code` alone. An upload the URL took and the host does not find says `reason:
  'absent'` (it said none). `peers()[i].direct` tells whether URLs are asked of a peer — false from a failed URL to
  its next hello, a state only one log line told of — and a host counts a report of bytes that are nowhere
  (`syncom.blobs`, `received` / `absent`). Budgets, by measure: `/sync` 46.75 → 46.8 KB (46.797 measured, 62 B of
  it), `/all` 203.7 → 203.75 (203.746, 56 B).
- **A direct URL is held to where it may point, and a host cannot learn from a retry whether it answered (code
  review №8, S-3).** A dialer under `sync.direct` asked any `https:` URL a host answered — an address written as
  numbers, a loopback, any port: `GET https://10.0.0.7:6443/…`, `PUT https://169.254.169.254/latest/api/token` with
  a `content-type` of the host's choosing — made from inside the dialer's network. `origins` only added to that,
  and `blob:<a named origin>` passed. And a URL that failed was retried on the same host without `direct`, where
  bytes that came and were wrong went to the next peer: the host learned which.
  - `origins`, where any is named, is the whole list. None named, a URL is `https:` and, under Node.js, to no
    address written as numbers, no loopback and no name of a private network (`localhost`, a single label,
    `.local`, `.internal`, `.lan`, `.corp`, `.home`, `.home.arpa`, `.intranet`). `http:` and `https:` alone.
  - An upload's `content-type` is `application/octet-stream` or the URL is refused.
  - Bytes behind a URL that are not the digest's fail the URL (`ALX_ERR_DIRECT_FAILED`, `reason: 'mismatch'`): the
    same host is asked once more for the bytes themselves, as after any other failure.
  - Not told apart: a public name that resolves to a private address — the `fetch`'s to guard
    (`sync.direct.fetch`); SECURITY.md and the guide say so.

  **Changed:** with `origins` named, an `https:` URL of another origin is refused — name the bucket's (and a CDN's)
  origin, or name none. Budgets, by measure: `/sync` 46.5 → 46.65 KB (46.604 measured, 120 B of it), `/all` 203.4 →
  203.55 (203.498, 112 B).
- **An upload's URL is signed with its type, and a transfer's download URL says bytes (code review №8, S-7).**
  `presign.put` of the S3 store refused a URL signed without the length or the checksum, but not one signed without
  the `content-type`: over a presigner that ignores `signableHeaders` the uploader said its own type, and the
  blob's object was `text/html` for whoever was later handed a URL to it. Such a URL is refused now
  (`ALX_ERR_BLOB_STORE_FAILED`, `reason: 'response'`), and the bytes go over the link. The URL a host signs for a
  peer's download (`syncom/blob` with `direct`) says `application/octet-stream` and `attachment` of its response,
  whatever the object says of itself.
- **A register is believed at a host's door only as far as it is one, and a published copy says its own
  register's words (code review №8, S-4).** A sync host believed a register by its digest alone, where the
  attachments plugin believes one only as its check says. So an `encoding` of a peer's making went into a signed
  link's `response-content-encoding` and onto a published copy's `Content-Encoding` (a probe: `x-evil, br`), a
  register without a `type` was a `TypeError` in the procedure, and — one copy a digest — a published copy said
  whatever the FIRST register that asked for it said: a peer's register decided what a reader of another record
  naming the same bytes was served.
  - One check, `isRegister` (`src/blobs/register.js`), for the plugin and for a host's door: for a register that is
    none a host serves no bytes and no link (404 `BLOB_NOT_FOUND`), takes none (404 `NOT_NAMED`) and publishes
    nothing.
  - What a copy says is decided at the door of `blobsEngine()`, for every store: `publication.publish(digest,
    { type, encoding })` hands a store `{ type, encoding?, disposition?, variant }`. The S3 store resolves nothing
    of a register any more; `publicTypes` only widens what is shown.
  - A copy is named by its blob and by the VARIANT of what it says: `<prefix>public/<path>/<digest>` for bytes to
    download that say nothing else, `…/<digest>.<variant>` otherwise (16 hex digits of the SHA-256 of type,
    encoding and disposition). Two registers of the same bytes as two types read two copies; a sweep takes back a
    copy no live register publishes as what that copy says; a blob that is removed takes its every copy.
  - `publication.access` is `'all'` or `'marked'` or the keyspace is refused when it is opened (S-8): read as
    `'all'`, a store's slip of the word published everything.

  Budgets, by measure: `/blobs` 5.95 → 6.65 KB (6.610 measured, 716 B of it: the door carries the rule of what a
  copy says), `/sync` 44.95 → 45.35 (45.319, 384 B), `/attachments` 10.65 → 10.95 (10.938, 343 B), `/all` 201.85 →
  202.25 (202.205, 369 B); `/s3` is 59 B lighter.
- **What is public is one rule of the node, asked wherever it publishes (code review №8, S-2).** Which
  attachments a store that publishes lays a copy of was decided twice: a unit's `direct.isPublic` for a peer's
  link, and the store's own `publicAccess` for the node's own `db.attachments.url()` — so a host whose unit
  published NOTHING still laid a copy, with a URL that does not end and no signature, the first time its own
  application (or a tab, through the leader) asked for a link, under `'marked'` for whatever a device had marked and
  under `'all'` for everything. It is one rule now (`src/blobs/public.js`), asked in one order by the plugin and by
  a sync host alike: a rule of the call, else the node's, else the store's.
  - `attachments({ isPublic })` is the node's rule: its own `put`, `publish`, `url` and `sweep` go by it, and so
    does every unit that names no `direct.isPublic` of its own. A unit's rule rules that unit's peers alone.
  - `url(id, name, { isPublic })`, `publish(id, name, { isPublic })` and `sweep({ isPublic })` take a rule for one
    call, asked in place of the node's. `sweep()` without one goes by the node's rule, not by the store's alone.
  - A rule that throws publishes nothing and is said (`attachments.public.failed`; once a sweep): a sweep was
    rejected by a rule's bare error.
  - In a follower tab a rule of the call is refused (`ALX_ERR_INVALID_ARGUMENT`): a function crosses no channel,
    and the leader's rule decides.
  - A copy a host answers a peer with while a sweep runs is kept by that sweep: it was taken back under the URL
    the peer had just been told does not end.

  **Changed:** a host that relied on `unit({ direct: { isPublic } })` to keep its own `url()` from publishing has
  to give the rule to the plugin; `publish()` on a node whose rule says no writes the mark and lays no copy.
  Budgets, by measure: `/attachments` 10.35 → 10.65 KB (10.604 measured, 298 B of it), `/sync` 44.85 → 44.95
  (44.944, 130 B), `/shared` 9.35 → 9.45 (9.429, 88 B), `/all` 201.7 → 201.85 (201.845, 182 B).
- **A host checks a report that bytes went to a URL only for a URL it signed, and once (code review №8, S-1).**
  `syncom/blobPut { done: true }` was checked against the store before anything else, for any digest a record of the
  peer named, whether or not a URL had ever been signed: a HEAD and — where the store kept no SHA-256 of the whole
  object, which is every blob that came over the link or by a local put — a read of the whole blob to hash it. Twenty
  calls of 150 bytes had a host read 640 MiB back, as many at once as were made. A session now carries the digests it
  was signed a `PUT` for (64 at most, one report each); a `done` with none behind it is answered as a probe is, by
  what the store holds and with nothing read; one check runs for a digest at a time. The bytes counted as received
  are what the store holds, never the `size` a peer said. Budgets, by measure: `/sync` 43.8 → 44 KB (43.960
  measured, 187 B of it), `/all` 200.65 → 200.85 (200.812, 190 B).
- **A peer’s `actor` and `from` are bounded.** Both are claims, carried as they are — and in the header
  every node hashes, in the browser at once on the main thread, so a peer chose how much a node hashed
  and how large a buffer it kept. An op whose `actor` or `from` is past 256 characters (`MAX_ACTOR`) is
  `malformed`; a local actor past it is a `TypeError`. The browser halves’ scratch buffers (the CRC-32
  table’s, SHA-256’s) are let go of past a megabyte, and a log file or a segment that fails its
  checksum, or is no segment at all, is told by its shape alone — nothing of it is parsed.
- **A host could keep a bootstrapping node paging for ever.** The dialing
  side took the host's snapshot cursor as it came — one that did not move
  on was asked again and again — and read a streamed page to its end,
  however long. A page without records, a cursor that does not pass the
  last one, or a streamed page past `sync.maxPageBytes` (new, 256 MiB by
  default) now stop the bootstrap with `ALX_ERR_BAD_PAGE` (`url`, `reason`).
- **An op on a purged record no longer costs a rewrite of the log, nor
  carries the payload on.** A peer's op that landed on a record purged
  before it was logged with its payload, relayed with it to every peer this
  node relays to, then scrubbed — and the scrub rewrote every log file that
  had ever held the id, so a peer sending op after op for a purged id made
  this node rewrite all those segments each time. Such an op is now
  stripped before the append (the header, digest and signature stay, so it
  still verifies) and logged `scrubbed`; a scrub rewrites only the files
  holding entries it takes.
- **A fork of a stream is refused, never healed in silence.** Two ops of
  one `origin` and `seq` that differ — a restored backup minting seqs again,
  a cloned directory, an equivocating signer — were taken first-come and the
  other dropped as a duplicate, so nodes diverged for good. Every op now
  names the fingerprint of the op before it in its stream (`prev`, the
  SHA-256 of its header, slot 19 of `packOps`, in the signed header; still
  `PROTOCOL` 1, the wire of the first publication), and the log keeps each op's
  fingerprint and every stream's head (`index.json` `heads`, kept past
  compaction). A peer's op at a seq this node holds under another
  fingerprint, or one whose `prev` is not the held predecessor's, is
  refused as `ALX_ERR_EQUIVOCATION` (`reason: 'seq'` / `'chain'`): not logged, not
  relayed, counted (`equivocations` in an apply or push result,
  `syncom.ops.rejected{equivocation|chain}`), an `error` event with both
  fingerprints, `refused` on a host. An unsigned op carries no digest, so
  its fingerprint covers its header alone: two unsigned ops that differ in
  payload only are one op to it. A digest and a fingerprint are 43
  base64url characters. Cost: about 2.5 µs per local op on the unsigned
  path (a keystroke in memory 14.5 → 17 µs; the editing trace 47.8k → 42.1k
  ops/s), 3% on the signed one; on disk within noise. Budgets: `/all`
  108.5 KB, `/versions` 33.5 KB.
- **Lists, texts and trees are bounded against a peer.** A peer's op or
  block could cost a node more than it says, or split the mesh: a `[3e8]`
  gap in a snapshot run was expanded element by element; any origin could
  extend another's run, so the order of arrival decided the text; the
  snapshot path had no bound on pending work, so one hostile block spent it
  for every honest op after it; a 4,000-deep tree chain threw in the render
  on the apply path (`ALX_ERR_PAGE_FAILED`, then `ALX_ERR_STUCK`); a forged place among
  siblings made every local `treeMove()` next to it throw. Now a run holds
  at most 1,048,576 slots and a field 4,194,304, tombstones included; a run
  is extended by its own origin alone; pending work per field — a run whose
  anchor has not arrived, a cut or an extension of a run not here, a
  register of an element not here, a mark switched off before it arrived —
  is bounded by `createDatabase({ sync: { pendingMax } })` (4,096 by default,
  `Infinity` to disable), all of it on the op path and in a snapshot block
  alike (`ALX_ERR_OP_REFUSED`, reason `bound`, with `detail`, `count` and `max`); a
  place is a fractional index of at most 1,024 characters, a tree reads 512
  levels, and `treeMove()` refuses a move past either (`ALX_ERR_OUT_OF_RANGE`, with
  `depth` or `reason: 'fi'`); two moves under one stamp tie by node id. A
  payload the engine does not admit is never silent: a `TypeError` on the
  local path, `ALX_ERR_OP_REFUSED` with `reason: 'malformed'` from a peer — the op
  logged and relayed as a no-op, counted in `syncom.ops.rejected`.
- **Scopes bound what a peer writes, not only what it declares.** An
  `update()` took the scope of its delta, so with a field-based `sync.scope`
  (`data.$type`, as the docs show) it was minted global and reached every
  peer; an op now takes the scope of the record as it leaves it, read after
  validation. And a host took the scope an op declared on trust, so a peer
  granted `Other` could overwrite a `Doc` record by sending an op with no
  scope: a host's `push` now passes the grant to `applyRemote` as `bound`,
  and an op whose record is outside it — before or after the op, as the host
  scopes it — is refused (`outOfScope` in the answer and the apply result,
  `refused` with `reason: 'scope'`). Found while comparing with RxDB.

- **Record ids are checked at every entrance.** An id is
  `[A-Za-z0-9_@-][A-Za-z0-9._@-]{0,127}`: the local writers reject anything
  else with `TypeError` `code: 'ALX_ERR_INVALID_ID'` (naming `getId` when it minted
  the id), a peer's op with another id is `malformed`, a snapshot record is
  skipped. Before, an id became `data/${id}.json` as given — `../x` wrote
  outside the storage on `node:fs`, and an id with `/` left an op in the log
  that no reopen could replay.
- **A peer's op is `wellFormed` before anything reads it** — `origin`, `seq`,
  `ts`, `type`, `scope`, `v` and the id — and a stamp more
  than `sync.maxSkew` (default 24 hours, `Infinity` to disable) ahead of the
  node's clock is refused with an `error` event `code: 'ALX_ERR_SKEW'` instead of
  being observed into the clock. Before, one op stamped far in the future
  (or with a string `ts`) silently froze every later local write to the
  field, on every node that saw it, across restarts.
- **`mergeEntry`/`normalizeMeta` walk own keys only.** A `merge` op (or a
  snapshot record) whose metadata carried a `__proto__` or `constructor`
  counter polluted `Object.prototype` / `Object` on the receiving node;
  non-finite counter sums leaked into records. Peer metadata is now rebuilt
  into the trusted shape — stamps as `[ts, origin]`, counts as
  `[seq, sum, ts]` — and fields named `constructor`/`toString` are ordinary
  fields rather than silently dropped.
- **Scopes are a boundary on the host.** `push` refuses ops outside the
  scopes `hello` granted (counted as `outOfScope`, announced as `refused`,
  metric reason `scope`); `snapshot` and `changes` serve the intersection of
  what is asked and what was granted (403 when nothing is). Before, the
  scopes only selected what a peer was *sent*.
- **An `advance` moves the vector only from the feed host's own ops.**
  Pushed or relayed, it is logged and passed on but adopts nothing
  (`applyRemote({ adoptFrom })`). Before, any peer could mark another
  origin's future ops as already seen.
- **`validate(id, data, block)` checks the block's own hash**, so a file
  planted beside the chain with the right `records` map no longer passes.
- **`loadKeys` refuses half a key pair** (`code: 'ALX_ERR_KEYS_INCOMPLETE'`) instead
  of minting a new one that orphans every sealed record; `private.pem` is
  written `0o600` where the backend has permissions (`fsi.write`'s optional
  `{ mode }` hint).
- A `Document` field named like a member of the class (`save`, `delete`, `data`,
  `on`) no longer shadows the method (`record.shadowed` is logged once).

### Documentation

- **Users, not only nodes.** [syncom server replication](docs/guide/replication-server.md) says whose a node is and
  whose name an op carries, and puts a hub that signs its users in between them and a center that knows the hub alone;
  [Scaling](docs/guide/server-scaling.md) runs a hub in every thread of a process; the
  [wrpc transport](docs/guide/replication-websocket.md) page says what goes on by itself after a server that refuses for
  a while, and how a user signs in again; SECURITY.md, what is still a node's own claim.

- **The README runs as written, and the references say what the code keeps (code review №12, cluster 15; the owner's
  decision 12).** The README's first two examples threw as written — `@alexify/syncom` alone has no chain and no
  schema plugin: `ALX_ERR_NO_CHAIN`, `ALX_ERR_PLUGIN_MISSING`. Every block of the README is a region of a file of
  `docs/examples/` now (`readme.js`, `readme-quickstart.mjs`, `readme-sync.mjs`, `readme-browser.mjs`), run by the
  suite, and `tests/package/readme.test.js` holds each block to its region. The table of wire.md of what each native
  engine keeps showed MongoDB with a JSON `_id`, a log keyed without its slot and nine of eleven SQLite tables: it is
  rewritten, and `tests/package/layouts.test.js` holds it to IndexedDB's `STORES`, SQLite's `CREATE TABLE`s and
  MongoDB's collections. `stats()` answered `commits` and `handles` its type did not name, and api.md left out
  `writers`, `late` and a slot's lock: `tests/package/stats.test.js` holds the keys of the three equal, and api.md
  says what `stats()` tells of the instance and what of the database. The engines' reference names five optional
  members, `held(prefix)`, `sweep(options)` and the `lease` event's `name`; api.md mongoEngine's ten collections and
  `transactionTimeout`, the lock's object form with `signal` and fsi's optional members; the guides which engines
  take several writers (SQLite does, memory does not) and the backoff's first pause (under 8 ms before the second try, not
  4: the MongoDB guide said 4). JSDoc blocks of `index.d.ts`,
  `src/inspect/inspect.d.ts` and `src/sync/sync.d.ts` that sat away from their declarations are back beside them,
  and tsd holds the telemetry writer's four methods of several writers, `EngineWriteRecord.fresh`,
  `WriteConflictInfo.uniques` and `transactionTimeout`. This file said Node.js ≥ 22 where `engines` says `>=24`.
  The matrices have three rows more, each cell of another project decided from its source and its docs (several by
  running two processes): named locks for application code, several processes writing one database and MongoDB's
  driver syntax, in `docs/comparison.json` and `docs/comparison-rxdb.json` (304 rows). RxDB's MongoDB storage drops a
  write another process overtook between its read and its replace while the call resolves — the driver's `ok: 1`
  read as success — and its footnote says so; the `scaleOut` note says FoundationDB has no change stream, and
  syncom's `scaleOut` names hubs that all write. The scaling guide points at several writers.

- **In a browser a path is held once in the origin, and the guide says so.** The lock of an open database is a Web
  Lock named after its `path`, and a Web Lock is the origin's: two IndexedDB engines of different `name`s, or an
  IndexedDB engine and OPFS, cannot hold one `path` at a time — the second open is `ALX_ERR_LOCKED`, where two
  storages elsewhere hold one path each (a lock file lies in its storage). Nothing changes in the code: the
  browser twin of the database-name suite found it, and it is left so by decision. The IndexedDB page and "Open one
  instance per path" tell it: give every database of an origin a `path` of its own.
- **The engine's benchmarks, measured again at the end of this branch (code review №11, 12.9).** The whole
  `pnpm bench` twice on `main` and twice here (Apple M3 Max, Node.js 24.14.1), compared by the best run of a row:
  218 of 235 rows within 10 % — `applyOp`, `OpLog.append` and `packOps` among them. Faster: a transaction of 1 000
  inserts (files +23 %, IndexedDB +22 %, SQLite +38 %: a new record's `_id` from a block reserved once, a row said
  `fresh` read once), a single insert over SQLite (+15 %), a connector's restart (+37 %). Slower, and what it buys:
  `tag()` (−16 to −19 %), a covered `select` (−14 %) and an open of 10 000 records in memory (−12 %) — every row of
  the catalog carries its record's `_id` now, which a tag writes, a covered select answers and an open loads and
  indexes. The rows that moved in the sequence and tree engines (untouched here) stand as far apart between two
  runs of one tree as between the trees. New rows: an open of several writers over SQLite with the chain on —
  10 000 records in 14 ms, 50 000 in 71 ms. Measured once more after the round that followed (the branch before
  it against its end, twice each, by the best run of a row): 225 of 237 rows within 10 %, and the three rows found
  slower above are back — a covered `select` at twelve times what it was (359 000 a second), `tag()` 11 to 19 %
  faster, the open 15 % (under Changed: "A tag, an open and a covered select…"). Two rows say nothing of the code:
  `history(id, { limit: 50 })` and a keystroke's `diff` of a text give one of two numbers each (860 or 1 120, and
  405 000 or 620 000 a second) by the directory one and the same commit is run from — V8 collects the old
  generation 44 times in one and 4 times in the other. The charts and tables of the benchmarks page are from the
  last run.
- **A guide page for several writers, and the pages that were a branch behind (code review №11, G-15).**
  [Several writers](docs/guide/several-writers.md): how to open one database from every process, how to name the
  instances and size the pool of slots, what happens when two instances write one record and the four levers over
  it (`retries`, `retryFor`, `backoff`, `onConflict`), `db.maintenance`, what `stats()` tells and what several
  writers may not do; its example runs in the suite. The README's table has rows for several writers and named
  locks; the install page links the README's size table instead of two numbers that were 26 and 69 KB behind; the
  filesystem page lists `locks/`, `waits/` and `uniques/`; the MongoDB engine's collections are counted as they
  are (ten, the leases, the named locks and their waiters). In the types: `stats().lock.kind` may be `'slot'`, an
  object given for `writers` is several writers', `revs` is said as each engine answers it, the `lease` event and
  `ALX_ERR_LEASE_LOST` are the lock key's and a slot's as well as MongoDB's; the header of `src/engine.js` names
  the members a medium has beyond its stores (`lock`, `mutex`, `held`, `changes`, `catalog`, `blobs`).
- **Three places described a blob's seal as it was before it was sealed in segments (code review №8, G-1).**
  ATTACH-4 of INVARIANTS.md ("the seal's 28 bytes", and a register's `length` "within 64 MiB": it is no cap), the
  title of the test it cites, and the blobs contract of the engines' reference. The seal adds 1 084 bytes to a blob
  at the cap. `tests/package/docs-paths.test.js` now holds every count of bytes that stands beside
  `MAX_STORED_BYTES` in the reference and in INVARIANTS.md to what the constant adds: the guard on INVARIANTS.md
  compares titles, and was green over a row that was wrong.
- **Two guide pages for a store of the attachments' bytes.** [Attachment store](docs/guide/attachments-store.md):
  `blobsEngine(engine, store)`, what reaches the store, a store of your own over a directory, `atRest(store)`, the
  drop — and its limits (64 MiB an attachment, nothing moved by the wrapper, a keyspace by path alone).
  [Attachments in S3](docs/guide/attachments-s3.md): the client, the store, MongoDB beside it, the IAM actions the
  store needs (and why `s3:ListBucket` is one), `prefix` and `input`, an S3-compatible endpoint, the five commands
  alone for a bundler, `ALX_ERR_BLOB_STORE_FAILED`. Every block is a file the suite runs
  (`docs/examples/attachments-store.mjs`, `attachments-s3.mjs` — through the real SDK against the S3 API of
  `S3_BUCKET` where it is set, `tests/utils/real-s3.js`). Attachments, MongoDB, Encryption and Storage link them,
  and the MongoDB page says in words that a document's 16 MiB never bounded an attachment (a blob lies in parts).
- **A recipe for what a server lets its clients attach** (Attachments, "Limit what a server accepts";
  `docs/examples/attachments-rules.mjs`): `authorizeWrite` over the record as the write would leave it — an entry is
  the field `_attachments/<name>` or a value of `_attachments` written whole, so a rule over the op's own keys
  misses one — and `limits.bytesPerBlob` for the bytes.
- **The error codes are `ALX_ERR_*` on every page** (the reference table, the guides, the examples), and the Errors
  page and the reference say what an `ArgumentError` and a `DataError` are.
- **CONTRIBUTING.md** says Node.js ≥ 24 (what `engines` says), how a test is written (`describe`, `it('should …')`,
  `node:assert/strict`, setup in `before`), why `--test-force-exit` stays, and the release steps with `pnpm pack` and
  `pnpm publish`.

### Tooling

- **A test file's report arrives whole.** Under `--test-force-exit` Node.js ends a test file's process with up to 64 KB
  of its report still waiting for the pipe to the runner: the tests ran and the exit code was right, but green runs were
  short of tests (27 and 12 of some 4 150 here, 26 in a job of CI), a red one could leave out the name of what failed,
  and on 24.14.1 a report cut in the middle of a message left the runner spinning for good.
  `tests/utils/whole-report.js`, preloaded by `test`, `test:package` and `test:coverage`, makes the exit wait for the
  pipe; the test hygiene suite holds it, the exit code with it. And four files whose process never ended without the
  flag — a message port or the IndexedDB engine's channel left open by the test — end by themselves
  (`tests/locks.test.js`, `tests/unique-storage.test.js`, both twins of `tests/suites/local-id.js`).
- **The lease's `late` is held on a mock clock.** The test put its listener on after the open, and the first beat goes a
  third of the lease (200 ms) after the lock is taken: a runner that took longer to make the keys told `late` to
  nobody, and the job of Node.js 24.0.0 went red. The clock is the mock's, and the test says each beat: none before the
  third, a retry a poll later, one `late` for the run of failures, the lease's own pace after it.
- **Two tests that a loaded Windows runner told of.** The heartbeat election's test looked at a leader's loss on the
  wall's clock: its rival said `lead` once and went quiet, so an event loop held up for 30 ms — past `misses` beats —
  let the election lead again, as it should, before the test had looked (20 of 20 with such a pause, none with 15 ms).
  The beats are the mock's now, and a `bye` is held to the very next beat. And six tests of several writers over one
  SQLite file opened a second engine nobody closed, which Windows said as `EBUSY` at the removal of their directory:
  every engine is closed, and the last test of the describe holds that no connection is left — a test, since node:test
  tells of an `after` that fails and exits 0.

- **`bench/open.js` (code review №12, cluster 16, P-12).** What an open costs where the review found it grew, and the
  query that once stopped the event loop: an open and a close on disk under the default lock; the same over 100 000
  chain blocks (the sweep walks them in the background, a close stops it: 386 opens a second against 404 without
  them, where an open over 200 000 files once took 180 ms); an open of 20 000 records over one SQLite file two builds
  of several writers share (no record read again, ~85 ms either way); and `aggregate()` with a `$sort` and a `$limit`
  as large as the stage's bound, the rows coming worst first (35 a second of 10 000 rows; a limit of 5 000 at a bound
  of 5 000 took 4.9 s). `bench/catalog.js` and `bench/sealed.js` hand their catalogs a store (`{ store }`): the
  `{ fsi, path }` form went in cluster 14 with the tests moved and the benches not, and `catalog.js` stopped at its
  first save.

- **Tests that hold what their rows say (code review №12, cluster 15).** ENG-16's test asserted nothing of a
  tombstone: it holds now that a delete's data keeps no `_id`. MANY-26 said "swap and insert-if-absent" and only
  swapped, "… and deletes" and deleted nothing: two instances race an insert of one named record (one lands, the other
  is `ALX_ERR_EXISTS`), a delete is read gone by every instance, and incs of a record no whole write reset since hold
  every inc. LOCK-3's browser twin returned at once and steals through Web Locks now (Fixed above); LOCK-4's "never a
  poll late" was `< 1000` ms for a timeout of 40 and is held to a poll of 600 ms; MANY-20's "in one order" compared a
  Set and compares the order the writes landed in. UNIQ-1 names the test of `stats().uniques` counted a minute apart.
  The smoke of Deno and Bun (`tests/smoke/smoke.js`) holds a named lock, writes through MongoDB's driver methods and
  writes one database from two instances, over the driver in memory of the repository's tests. `package.json` and
  the docs carry the keywords `locks`, `mongodb-syntax` and `multi-writer`.

- **The largest modules give up what stands alone (code review №11, M-12).** Moves, no behaviour changed: the
  MongoDB engine's leases — the statement that makes or takes one, the engine's one renewal timer, the line of a
  name's waiters — are `src/mongodb/lease.js` (`src/mongodb/mongodb.js` 1 695 lines to 1 347); the SQLite engine's noting of a
  slot's write set and the hub that polls for the others' are `src/sqlite/changes.js` (`src/sqlite/sqlite.js`
  1 303 to 1 070); the upkeep of the unique keys' reservations — which keys are reserved, the marker moved to
  them, the backfill — is `src/reservations.js`, over what the database hands it (`src/database.js` 4 195 to
  4 071). Budgets raised by measure: the main entry 104.65 (104.610 KB, 304 B of it), `/all` 250.9 (250.865 KB, 318
  B).
- **Every budget of `scripts/size.js` is named in this file, and a guard holds the two together (code review №11,
  G-3, G-4).** The first two commits of this branch raised twelve budgets and said so in their bodies alone; their
  numbers are in their entries now, which moved under the headings they belong to (a database's name and the
  storage's `_id` under "Changed (breaking)", the transaction told once under "Fixed").
  `tests/package/consistency.test.js` holds every budget an entry is held to today to a mention in this section
  beside the entry's name, so a raise without a word here fails. The budgets set before the rule and never said
  here, as they stand (KB, minified and gzipped): `/wrpc` 2, `/contracts` 1.35, `/search` 2, `/order` 1.5,
  `/editor` 6.5, `/codemirror` 8, `/prosemirror` 9.5, `/store` 1.5, `/inspect` 5.75, `/tree` 9.35, `/layered` 1.7,
  `/state` 3.4, `/cleanup` 3.95, and the connectors' — connector/couchdb 2, connector/graphql 2, connector/mongodb
  2, connector/supabase 2, connector/firestore 2.25, connector/appwrite 2.05, connector/gdrive 2.7,
  connector/onedrive 2.3.
- **One spelling of what the engines of several writers share, and of the sid class (code review №11, M-11).**
  `writeConflict`, a slot's name and the meta keys of its log (`index:<slot>`, `segments:<slot>` — a stored format)
  were written three times, in the MongoDB, SQLite and IndexedDB engines; they are `src/concurrent.js`. The class of
  characters that names a record, a slot, an instance and a lock is said in four modules that cannot share one
  require without shipping it to every bundle: `tests/package/sid-class.test.js` holds each copy to the one of
  `src/shape.js`. The comparison's syncom adapter asked `/all` for an `open` that the rename took
  (`bench/compare/adapters/syncom.js`). The SQLite and MongoDB engines no longer bundle `src/shape.js` for
  one expression (1.1 KB less each); the IndexedDB one pays the shared module's wrapper, and `/all` the bound of an
  upload's call (the fix below). Budgets raised by measure: `/idb` 10.55 (10.548 KB, 94 B of it), `/all` 250.6
  (250.555 KB, 5 B).
- **The suite no longer needs port 8222, and says what several writers hold.** The leader-election example of
  the docs listened on 8221–8223, and 8222 is the port a NATS server's monitor answers on: the package gate was red
  on every machine that ran one. It listens on 8231–8233, and `tests/package/docs-ports.test.js` holds the examples
  that run to ports no common service takes by default and to a port each. The several-writers suite gained what it
  lacked — a list and a text edited by two instances at once, a swap raced, a seeded walk of three instances, a
  chain a slot, an attachment between instances — and runs over every medium; the maintenance's failure paths (an
  ask that fails, a lock stolen, a close mid-ask) and the named locks over the lean core (`tests/locks.lean.test.js`)
  have tests of their own; test titles that still said `getId` and `findByIds()` say `getSid` and `findBySids()`.
- **The size tables are measured again, and what an entry may weigh is guarded (code review №8, G-5).** The
  README's table and the one of the entry points' page were a branch behind: `/blobs` at 2.6 KB against 7.0
  measured, `/sync` at 31.5 against 48.7, seventeen rows of fifty-two. Both are pasted from `pnpm size` as of this
  branch's end, and `tests/package/consistency.test.js` holds the README's budget column to `scripts/size.js`: a
  budget raised is a README row.
- **A service suite fails where the services were promised (code review №8, G-6).** The suites over a real MongoDB
  and a real S3 API are skipped where their variable is unset — and a typo in a variable's name in `ci.yml`
  switched one off under a green check. Under `REQUIRE_SERVICES=1`, which CI's test job sets, a missing variable
  fails the file (`tests/utils/services.js`).
- **The smoke loads `/blobs` and `/s3` (code review №8, G-7).** `tests/smoke/smoke.js` — what Deno and Bun run —
  puts an attachment as a stream into a store of its own, in memory and over a bucket (the SDK in memory), reads a
  range of it back and sweeps. The S3 guide and the reference name the SDK release the store is tested against
  (3.1189), and THIRD_PARTY_NOTICES.md says of the AWS SDK what it says of the other Apache-2.0 sources: read as a
  specification, never copied.
- **The S3 service test no longer replaces a bucket's policy unasked, and puts back the one it replaced (code
  review №8, G-2).** With `S3_ENDPOINT` set, `tests/s3.service.test.js` and the example of the public page put a
  bucket policy with `Principal: *` over `*/public/*` — replacing whatever policy the bucket had — and left it
  there. They do so only against an endpoint on this machine or under `S3_TEST_POLICY=1` (which CI sets for its
  own bucket), read the policy that is there first and put it back when they are done (`mayOpen`, `openedTo` in
  `tests/utils/real-s3.js`); otherwise the part that reads with no signature is not run. CONTRIBUTING.md has the
  variables and the hazard.
- **The contract's loose ends (code review №8, M-10, M-12, M-13).** `ALX_ERR_BLOB_TOO_LARGE` of a streamed put and
  of a fetch is `tooLarge` of src/blobs/bounds.js, as in every keyspace (two more wordings went); `fetchBlob()`'s
  `ALX_ERR_BLOBS_UNSUPPORTED` no longer carries `blobs: 1`; the reference names all fourteen `operation`s of
  `ALX_ERR_BLOB_STORE_FAILED`, where it named nine. The S3 store's modules read the service by one `BINARY`, one
  `isNoSuchKey` and one `isNotFound` (src/s3/store.js; they were written two and three times), and two exports
  nobody read are gone (`SESSION` of the S3 session, `STREAM_METHODS`). The store contract's suite runs over
  `atRest(memoryBlobs())` and over the test store that signs URLs, which only the stream's suite and none held;
  `migrateStorage({ blobs })` has its type test.
- **A note that names code no longer there fails a guard (code review №8, M-6).** `tests/package/docs-paths.test.js`
  holds every camelCase name a CLAUDE.md puts in backticks to the words of the sources, the types, the tests'
  helpers and the configs. It found what the review had: `blobEntry` and `blobUrl` in the attachments note (the
  code says `blobHeld` and the `attachment` procedure), and four functions of the core's note that were renamed
  long ago. With it: the door's header no longer calls `fetchBlob` a 64 MiB door, a comment of the S3 store stands
  over its own function again, and `BlobRange` has its JSDoc back.
- **The blobs run over the browser halves (code review №8, G-3).** Two modules of this work are split by
  platform — the hasher that names a stream (`crypto/hasher`) and the body of a direct upload
  (`sync/blobs/direct-body`) — and no browser twin ran a blob, an attachment or a direct transfer.
  `tests/blobs.browser.test.js` holds the store's contract, the stream suite, a stream put with its ranged read and
  the bytes between two nodes to the browser's hasher; `tests/sync.direct.browser.test.js` an upload as a Blob —
  its time by its size, its progress told once, an upload and a download by URL end to end, and a blob past 64 MiB
  over the link. tests/CLAUDE.md also notes a hazard of the runner: a run that ended green with a file cut short.
- **Three guards the attachments branch slipped past (code review №8: O-8, M-8, G-4).** `tests/package/` now holds:
  every refusal reason of the wire — a `NNN, 'REASON'` of `src/sync/` — to a place in `docs/reference/wire.md`, and
  the ones a host counts and logs to `docs/reference/telemetry.md` by the word the code emits (the page listed
  `ALX_ERR_UNPROVEN`, `ALX_ERR_READ_ONLY`, `ALX_ERR_BLOB_NOT_FOUND` and `ALX_ERR_BLOB_MISMATCH` where the reasons are
  `UNPROVEN`, `READ_ONLY`, `BLOB_NOT_FOUND` and `BLOB_MISMATCH`, and lacked `NO_LINKS`, `BAD_EXPIRES`, `NEEDS_STREAM`
  and the hello's own — a filter built from it matched nothing; both rows are corrected, and `wire.md` names
  `QUERY_DISABLED` and says `UNPROVEN` for a read that carries its hello); no array destructured in `src/` (the six
  the branch added read by index now, where `main` had none); every `*.browser.js` of `src/` mapped from its twin
  in `package.json#browser` (the test checked only that the mapped files exist, and `src/CLAUDE.md` said otherwise).
  Reading a range's bounds by index costs `/encryption` 3 B, which is over its budget by a fraction of one: 13.7 →
  13.75 KB (13.700 measured).
- **A 256 MiB attachment is carried across a chain of nodes and over real wrpc 3.1, and no node holds it.**
  `tests/attachments.large.test.js` puts it as a stream on A, lets it go up over two hubs and come down to B, over
  stores that keep no bytes (`tests/utils/hollow-store.js`): every hop reads its source only as fast as its target
  stores — the bytes read and not yet written stay within a block and a few pieces — and no store is asked for a
  blob whole. `tests/wrpc.integration.test.js` does the upload on real wrpc into a store that stores slowly, over a
  WebSocket and over a channel that cannot pause (6 MiB and 4 MiB in flight, measured), and holds a store that
  stands still past the stream's idle timeout to its answer: wrpc ends the stream (408), the host says
  `STREAM_STALLED`, and the bytes arrive with the dialer's next push.
- **The S3 blobs store is tested through the real AWS SDK against a real S3 API.** `tests/s3.service.test.js` runs
  the contract suite of a blobs store, the absences and the refusal, a body in the network's own chunks, a list of
  1001 objects over two pages and a database's attachments end to end — when `S3_BUCKET` is set (`S3_ENDPOINT`,
  `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`). CI starts the Versity S3 Gateway (`versity/versitygw`,
  pinned, over a directory) for it in the `test` job: an S3 API that checks signatures. MinIO was the plan; its
  image was refused by Docker Hub and by Quay. The thresholds are met without the service: the store's own tests
  run over the SDK in memory.
- **The suite and the examples run on wrpc 5.1.** The devDependency is `@alexify/wrpc ^5.1.0` (it was `^4.2.0`). wrpc 5
  changed what a client is made with, nothing of the wire or of a server, so the adapter is as it was: a transport is a
  class of its subpath (`ClientSseTransport`, `ClientRtcTransport`, `ClientEventTransport` over a worker's port) where it
  was a name, an `http:` address picks plain HTTP by itself, and a client's `telemetry` is the value of wrpc's
  `createTelemetry()`. The tests and the examples say so; the guide asks for 5.0 or later on both ends.
- **The suite and the examples ran on wrpc 4.2 before that.** The devDependency was `@alexify/wrpc ^4.2.0`; both wrpc test
  files and every example passed unchanged, and the guide asked for 4.2 or later on both ends: the server's `auth` gate, the rooms
  and the watch that end with the caller's identity, `details` on a refusal and `retry` for subscriptions are what the
  authorization of a user stands on.
- **The suite and the examples ran on wrpc 3.1 before that.** The devDependency is `@alexify/wrpc ^3.1.0` (it was `^2.2.0`): the
  two wrpc test files and every example of `docs/examples/` pass unchanged — the adapter requires nothing of wrpc,
  and nothing here read an error's `name`, a 2.x string code or an async `verifyClient`, which 3.0 changed. What the
  guide and the reference ask of a wrpc install is 3.1 or later on both ends: from it a stream's writer is held back
  on every transport (a WebSocket's client by what its socket holds unsent, a connection that cannot be paused by
  the limit its receiver says), where under 2.x a whole upload sat in the socket's buffer. The WebSocket guide names
  the four wrpc options that bound an attachment's stream (`maxStreamBuffer`, `streamIdleTimeout`,
  `streamHoldTimeout`, `maxOutboundStreams`).
- **Every binding of `src/` is a word** (the alexiskills review, E15; js-conventions, "Naming"). About 600 one-letter
  and abbreviated names took the full one by what they hold — `src/text/` and `src/tree/moves.js` most of them (`s`
  → `state`, `n` → `node`, `m` → `move`, `st` → `state`, `seg` → `segment`, `d` → `drafted`), the module aliases
  (`S` → `sequence`, `R` → `rope`, `I` → `idIndex`, `C` → `cow`, `T` → `moves`, `D` → `quill`, `B` → `blame`,
  `F` → `fieldMethods`, `P` → `patchMethods`), `ctx` → `context`, `idx`, `len`, `msg`, `req`, `err`, `fi`, `rec`,
  `segs`, `vis` → `isVisible`, `desc` → `isDescending` — renamed by scope, no logic touched (a few one-line bodies
  the longer names wrapped took braces). What stays: a key of what is stored, crosses the wire or sits in an
  engine's nodes in memory (a minifier keeps a key: bytes in every bundle), `i`/`j`/`k`, `x`/`y`, a comparator's
  `a`/`b`, a binary search's `lo`/`hi`/`mid`, ProseMirror's `attrs`, SHA-256's `a`…`h` and the CRC table. oxlint's
  `id-length` holds `src/**` to two letters but those (off for `src/crypto/sha256.js` and the CRC halves), and
  `tests/package/naming.test.js` refuses the abbreviations; `no-restricted-properties` lets no module call `find`
  any more (the `T`/`SL` allowance was stale). No budget moved: the minifier mangles every name renamed.
- **Every boolean of `src/` says it is one** (the alexiskills review, E14; js-conventions, "Naming"). About 300 locals
  and private fields and a dozen internal predicates took `is`, `has`, `can` or `should` (`isStopped`, `hasMoved`,
  `#isClosed`, `isWellFormed`, `isInScope`, `isOpInScope`, `isUnder`, `hasInVector`, `isAppliedHere`…), renamed by
  scope, no logic touched; what the API names (`closed`, `leader`, `readOnly`, `durable`, `sized`) and the keys of
  what is stored or crosses the wire (`deleted`, `gone`, `scrubbed`, `withheld`, `skipped`) kept theirs.
  `tests/package/naming.test.js` holds the rule over what a line declares: a `let`/`const` or a private field set
  to `true`/`false`, and a `const` whose value is a comparison. The longer names a minifier keeps (the exported
  predicates, the private fields) raised four budgets by measure: `browser.js` 81.5 KB, `/all` 189.65, `/tree` 9.05,
  `/schema` 8.9.
- **The modules of `src/` in the order js-conventions asks** (the alexiskills review, E12). The requires first, then
  the constants (three files had a constant among their requires), the functions (226 defined after a class in 20
  files moved above it, `src/text/*` most of them), the classes, and `module.exports` last with its names in the
  order the file defines them (95 files). `tests/package/module-order.test.js` holds all three. The banner lines are
  gone, `hasAny` is one (`src/shape.js`), three signatures fit one line with their defaults in the body, and the
  numeric names say their unit (`#timeoutMs`, `#lockWaitMs`, `startedMs`, `deadlineMs`).
- **The package and its documents** (the alexiskills review, E11; node-modules-packages, npm-publish,
  node-observability, js-contracts-schemas). `@alexify/metaschema` ^4.0.0 and `@types/node` ^24 (the floor `engines`
  says) are the devDependencies the schema tests, the docs' examples and the types run on; `"sideEffects": false`
  (no module of `src/` does work at load; the consistency test holds it); the README says Node.js 24 and no longer
  lists the proof of key possession as a limit (`unit({ prove })`); no typing names the removed `open()` any more
  (`tests/package/formats.test.js` refuses `open({` in a `.d.ts`); the release checklist packs with
  `pnpm pack --dry-run` and smokes an ESM import of every subpath and a refused deep import. Without a `logger`, the
  console hears `warn` and `error` alone: `debug` and `info` printed two lines at every open.
- **Tests assert what failed, and CI runs on three desktops** (the alexiskills review, E10; node-tooling-testing).
  246 assertions that checked only `TypeError` — which a crash passes too — assert an `ArgumentError` with its code
  (`tests/utils/errors.js` `INVALID_ARGUMENT`); two of them were `ALX_ERR_TYPE_IMMUTABLE` all along. A deferred
  landing and a two-leader election are waited for (`waitUntil`), never timed with a fixed sleep. CI runs the suite
  on macOS and Windows beside the Linux matrix (record ids are file names there, the lock is stale by pid), and
  `pnpm test:types` compiles `tests/consumer/consumer.mts`, which imports every subpath by the package's name under
  `nodenext` (`tests/package/consumer.test.js` holds it to `exports`). What the first runs there and on Node.js
  24.0.0 found: `.gitattributes` keeps every checkout LF (Windows' CRLF failed the tests that read pages,
  frontmatter, regions and `llms.txt` by line); the ESM test imports by file URL and the formats test names a file
  with forward slashes; a key file's mode and pid 1 are
  POSIX's, asserted off Windows alone; the MongoDB example drops its database over a client of its own (the real
  driver refuses an operation on a closed one, the fake did not); and the three examples that elect through
  `navigator.locks` — which 24.0.0 lacks — say so on their first line (`// docs-examples: web-locks (…)`) and are
  parsed alone where the running Node has no Web Locks.
- **The skills are alexiskills 1.5.0** (`@alexify/metaskills` ^1.5.0, a devDependency), linked into `.claude/skills`
  by the `prepare` script in place of the six metarhia 1.0.5 skills the repository kept; what they said of syncom
  alone is in CLAUDE.md ("Conventions", "Release process"). 1.1.2 allows `for...of` and `for...in` in library `src/`:
  the `Object.keys` loops stay, and the `for...in` of `hasAny` in `src/ops.js` is no longer an exception. Its rule
  that a loop replacing an array method skips the holes of a caller's array as the method did is followed where the
  lean-core release made those loops (see Fixed). 1.2.0 makes every error class `(message, options = {})` (see
  Changed (breaking)). 1.3 to 1.5 are about wrpc 4, Kerberos 5, migronaut 3 and worker threads: the rules `src/` was
  reviewed against did not change, and the rate-limit recipe of the server guide is theirs (see Fixed).
- **The lint is alexiskills' reference**: `correctness` and `suspicious` as errors, `eqeqeq` with `null` included,
  `func-style`, `max-depth` 4, `no-nested-ternary`, `no-console`, the unicorn rules and `max-lines-per-function` in
  `src/`; an unused disable comment is an error. `no-underscore-dangle` and `unicorn/prefer-add-event-listener` are
  off, with the reasons in CLAUDE.md.
- **The tests are `describe` and `it('should …')` over `node:assert/strict`**: every `it` title starts with
  `should`, every `INVARIANTS.md` citation moved with its title, a suite's setup is a `before` (an async describe
  body runs at load, beside the others), and the shared suites are functions that register their `it`s.
- **`prepublishOnly`** runs the gates of a release (`lint`, `format:check`, `test:types`, `size`, `test:package`,
  `test:coverage`); `test:package` runs `tests/package/` alone.
- **CI** reads with `permissions: contents: read`, cancels a superseded run, gives the lint job a timeout, tests on
  Node `24.0.0` (the floor of `engines`) besides 24 and 26, and ends in `ci-success`, which fails on a needed job
  that failed, was cancelled or was skipped.
- **`@alexify/wrpc` ^2.2.0** for the integration tests, in place of the pin to 2.1.0.

[unreleased]: https://github.com/Alexis-Technologies/syncom/compare/ae001848898680b957e835d63f68e5746e95d057...HEAD
