# src/CLAUDE.md — The core

Every top-level module of `src/` and the rules that span the core: plugins and the seam of the api plugins, sids, a peer's op, own keys, the op model and its kinds, paths, the three write paths, the log, stamps, the hash chain, purge, the catalog, locks, fsi, hooks and events. A folder below with a CLAUDE.md of its own holds the rules of its modules; what holds for the whole repository is in [CLAUDE.md](../CLAUDE.md).

## Layout

```
src/<name>/<name>.js      every subpath is a folder under src/ with its entry and its .d.ts beside it; package.json#exports points there.
                          A folder is a zone: a module of its zone lives in it even where the core requires it (src/telemetry/writer.js,
                          src/sync/wire.js, src/schema/entity.js), and the root holds the core alone; src/crypto/ is a zone with no subpath
src/all/all.js            @alexify/syncom/all — the core with every shipped plugin registered (text, tree, signing, chain, encryption,
                          sync, schema, telemetry, query, versions, local, locks, mql): the API as it was before the blocks
src/replication/replication.js @alexify/syncom/replication — the replication plugin: applyRemote, mergeSnapshot, adoptVector and outbound (its own CLAUDE.md); `sync` brings it
src/host/host.js          @alexify/syncom/host — the host plugin: what a node that is dialed adds to `db.sync` (its own CLAUDE.md)
src/hubs/hubs.js          @alexify/syncom/hubs — the hubs plugin: several hosts over one shared log (its own CLAUDE.md)
src/chain/chain.js        @alexify/syncom/chain — the chain plugin and Blockchain; SHA-256 through src/crypto/digest.js
src/plugin.js             createPlugins — the registry one createDatabase() builds: kind modules (ranks, block codes, op types, apply/join/prune/render/resolve/diff/realize/migrate/compact/methods) and API modules; ALX_ERR_PLUGIN_MISSING; PENDING_MAX — requires shape.js, errors.js
src/contracts/contracts.js the @alexify/syncom/contracts subpath — never back in the barrel
src/local/local.js        @alexify/syncom/local — the local plugin: db.local over the `local` kv namespace, never an op (its own CLAUDE.md)
src/locks/locks.js        @alexify/syncom/locks — the locks plugin: db.locks over src/named-lock.js, one holder of a name among the instances
                          over a medium, a name's requests queued in one instance (its own CLAUDE.md)
src/mql/mql.js            @alexify/syncom/mql — the mql plugin: MongoDB's driver methods on every collection (the `collection` hook) (its own CLAUDE.md)
src/state/state.js        @alexify/syncom/state — createState(db, name): app state by path over a record or a local document (its own CLAUDE.md)
src/dump/dump.js          @alexify/syncom/dump — exportJSON/exportPages/exportBlobs/importJSON/migrateStorage: a database as JSON and back, its attachments' bytes beside it (its own CLAUDE.md)
src/pipeline/pipeline.js  @alexify/syncom/pipeline — createPipeline(db, { name, source, handler }): a collection's turns handled once, checkpointed (its own CLAUDE.md)
src/cleanup/cleanup.js    @alexify/syncom/cleanup — cleanup(db, options): old, acknowledged tombstones folded whole into the tombstones kv namespace (its own CLAUDE.md)
src/attachments/attachments.js @alexify/syncom/attachments — attachments({ compression }): db.attachments over the engine's blobs store, the record's `_attachments/<name>` register, the bytes fetched from a peer on demand (its own CLAUDE.md)
src/shared/shared.js      @alexify/syncom/shared — openShared({ createDatabase, path, engine, channel, election }): several instances over one database, one leading, the others following and writing through it (its own CLAUDE.md)
src/connector/connector.js @alexify/syncom/connector — replicate(db, { name, collection, pull, push }): a collection kept in step with a backend through two handlers, checkpointed (its own CLAUDE.md)
src/testing/testing.js    @alexify/syncom/testing — MemoryLink, createMesh, settle, waitUntil, withDatabase, memoryEngine: what a test over syncom stands on; the repository's tests run on it through tests/utils (its own CLAUDE.md)
src/mcp/mcp.js            @alexify/syncom/mcp — createTools(db, { collections, readOnly, limit, sealed }): the tools an agent calls over a database in the Model Context Protocol's shape, every argument checked against the tool's inputSchema (its own CLAUDE.md)
src/store/store.js        the @alexify/syncom/store subpath — toStore/fromEvents/toObservable: one store object for Svelte's contract and
                          React's useSyncExternalStore over a cursor, a Record, get(), a presence or an emitter — requires argument-errors.js only
src/inspect/inspect.js    the @alexify/syncom/inspect subpath — a record's anatomy (through the [SOURCE] seam's raw `entry`) and anonymize (64 bits of SHA-256 under the salt); requires compose, shape, symbols, crypto/sha256.js and argument-errors.js only
src/backend.js            the fsi contract (isFsi/checkFsi; sync, create and append optional), withSync — requires argument-errors.js only
src/engine.js             the engine contract (isEngine/checkEngine/checkEngineDb, capabilitiesOf, kvNamespace/fsiNamespace) — requires argument-errors.js only
src/concurrent.js         isSlot, slotKeys, writeConflict — what the engines of several writers say one way: a slot's name, its log's meta keys (`index:<slot>`), ALX_ERR_WRITE_CONFLICT; WRITERS_FILE, isMarkedMany, sidOfRemoval — the root's `writers.json` mark, read where the slots' module would weigh (a copy), and a removal's sid — requires errors.js, sid.js only
src/local-id.js           isCountedId, isLocalId, withoutLocalId — a record's `_id` as a medium names it (a positive integer, or an ObjectId's 24 hex digits): the engines' and the write set's, apart from engine.js, which every block bundles; keepRev, the `_id` and `rev` an entry made from another keeps — no requires
src/blobs/blobs.js        @alexify/syncom/blobs — blobsEngine(engine, store): a database's blobs in a store of their own; the door of every blobs store, door.js (its own CLAUDE.md)
src/write-set.js          checkWriteSet — a write set as the contract shapes it: every name a key, every sid admitted, a row's `_id` a local id,
                          a reservation's entity and key non-empty texts and its value a text, a removal a sid or `[sid, rev]`; checkHonoured, what a medium does not honour refused by its capabilities — requires engine.js, local-id.js and argument-errors.js only
src/layout.js             DIRS, tagDirs — every directory a database keeps under its path (the kv namespaces, the files engine's, a tag's two): what engine.remove sweeps, tests/package/layout.test.js holds every module to — requires engine.js only
src/readonly.js           readOnlyDb — an engine's database that refuses every write (`keepKeys`: the key pairs a follower of several writers makes, in memory): what `createDatabase({ readOnly })` opens over; leasedDb — one whose every write asks the lock key's lease first; one shape, gatedDb — no requires
src/layered/layered.js    @alexify/syncom/layered — layered([top, …, bottom], { write, fill, queue }): one fsi over several, a multi-level
                          cache; 'back' drains its queue before any lower layer is consulted; create is exclusive across layers
src/emitter.js            the Emitter both halves extend; LISTEN, syncom's own listeners a bare `off()` leaves — requires argument-errors.js only
src/logger.js             createLogger, the duck-typed logger writer, one rule at every door (none given: the console, `warn` and `error`); withFields, a logger whose every record carries `{ db }` — no requires
src/crypto/digest.js      sha256, hashOf — SHA-256 of a value's JSON as hex: the chain's, the schema hash's, an op's digest and fingerprint;
                          node:crypto here, src/crypto/digest.browser.js in the browser; `sha256` async on both, `hashText` (what the write path names every op by) at once on both, `hashOf` at once but a promise in the browser past 64 KiB
src/crypto/sha256.js      sha256Now — SHA-256 in JavaScript, at once: the browser half's `hashText` (Web Crypto answers with a promise only) — no requires
src/crypto/hasher.js      createHasher — SHA-256 of bytes that come in pieces, as hex: a blob named as its stream goes by; node:crypto here, src/crypto/hasher.browser.js
                          (JavaScript, rounds of its own — sha256.js is the op path's — the event loop let run every 8 ms, by `scheduler.yield()` or a message and never a timer: `update` awaited in shared code) in the browser
src/crypto/keys.js        loadKeyPair — the on-disk key pairs (RSA for sealing, Ed25519 for signing), generator injected by each crypto half; the signing and encryption subpaths share it; KEY_FILE_MODE — requires errors.js only
src/crypto/pem.js         base64/PEM helpers over btoa/atob (Buffer where there is one) for the browser crypto halves of signing and encryption, and the one base64 of a blob's bytes (the files engine, the at-rest wrapper, the host's `blob` answer) — no requires
src/sid.js                isRecordSid, leastOf — a record sid's class, the one expression of it (a slot's, a lock's, an instance's name too), and the least of some sids — no requires
src/many-writers.js       manyWritersSaying, manyWriters — the one ALX_ERR_MANY_WRITERS, made by every module that refuses one — requires argument-errors.js only
src/sleep.js              sleep, idle, MAX_TIMER, isPeriod — a pause a signal cuts short (`idle`: it keeps no process alive) and the period a timer takes, one rule — no requires
src/scope.js              GLOBAL_SCOPE, isInScope, isOpInScope — the one definition of "in scope", `['*', '@a']` (everything but `a`) among it — no requires
src/grants.js             isEverything, isException, exceptionsOf, lessOf — a list of scopes as a grant, taken apart — requires scope.js only
src/runtime.js            processInfo — the host, the process's start, the thread and the pid space (`spaceFrom`: Linux's boot and pid namespace) a lock key names; taskScope — a task's async
                          context (`holds(tag)`: one scope for many names); src/runtime.browser.js answers nulls and none (a tab locks through Web Locks) — requires
                          node:fs, node:os, node:worker_threads and node:async_hooks only
src/random.js             randomText — base 36 of crypto.getRandomValues: the ids an instance draws (an epoch, a token, a lock's owner) — no requires
src/blame.js              lastEditorOf, editorsOf — who wrote what, from a record's meta (registers' clocks, counters' sums, sets' slots, the plugins' `editors` hook); never the log
src/crc32.js              CRC-32 of a string's UTF-8, 8 hex digits — the checksum every log file carries; zlib's in Node.js, the table of src/crc32.browser.js where it is absent and in the browser (package.json#browser)
src/header.js             what names an op, the core's: the header (v1, `prev` last), payloadOf, the salted digest every node mints
                          (`digest`), the fingerprint (SHA-256 of the header) — requires digest.js and shape.js only (the signing subpath
                          ships it); `link` in src/commit.js sets an op's `prev` from the op before it in its stream
src/shape.js              isPlainObject, own, asJson, isRecordSid, isStreamName, isWellFormed — what enters is checked here
src/paths.js              field paths: isSegment, isPath, ancestorsOf, isUnder, valueAt, MAX_PATHS — no requires
src/compose.js            compose (the paths nested for a reader), decompose (a reading back to the fields) — requires paths.js
src/args.js               spliceArgs, treeArgs, markArgs, setElements, jsonValue, isNodeId — the write API’s argument checks, shared by Database and realize() in patch.js; triesIn, what a write method hands on of its options — requires paths.js and argument-errors.js only
src/order/order.js        the @alexify/syncom/order subpath — fractional indexes over a 62-letter alphabet (Loro's rule, MIT), as strings, for ordering records — requires argument-errors.js only; the tree plugin uses it for a node's place
src/patch.js              patches — the one vocabulary of diff()/applyPatches()/restore(): diffViews by kind, realize() to an op — requires shape.js, args.js, paths.js, plugin.js and argument-errors.js only
src/symbols.js            COMMIT / REFRESH / SOURCE — the module-private seams between Database and what it hands out — no requires
src/lazy.js               lazyField, putLazy, copyData, assignData — a field read when it is read (a list's, `mod.lazy`): an accessor the data and the delta share, copied as it is — no requires
src/options.js            normalizeStorageOptions — createDatabase()'s plain options checked and defaulted (lock, cache, chain, skew…)
src/registry.js           openAt, openingAt, hold, forget — the writers of this process by their medium (the engine given, else the files engine's
                          backend) and path: a duplicate met before its engine opens — judged once the open it meets is done (`openingAt`) —, `closeDuplicates` — no requires
src/lock.js               exclusive open: Web Locks or the root namespace's lock.json, a lease beaten under lock.<id>.beat, stale by process
                          (pid, host, start) or by its beat; acquireKey, the lease over any key, its waiters in a line of tickets (`Line`, the `waits` namespace); peekLock/peekKey, a lock read and never taken; isLockKey — requires errors.js, engine.js, random.js, runtime.js, sleep.js only
src/slot.js               slotView, acquireSlot — several writers: a slot (`@slot.<name>`, a named lock) an instance's node, its kv namespaces of a node under `~<slot>` (the chain's index too, its blocks shared); heldSlots, refuseHeldSlots — the slots held now, read, and the refusal of a database several write taken as one writer's while one is (asked BEFORE any lock: an open, a drop); slotFile, readOrigins, slotNames — a slot's node said in the root (`slot.<name>.json`) — requires named-lock.js, lock.js, concurrent.js, errors.js, sleep.js only
src/maintenance.js        Maintenance — `db.maintenance`: where what writes for the whole database runs (the `@maintenance` lock with several writers, the writer with one), a leader's shape (`db`, `isLeader`, `live`) — no requires
src/named-lock.js         acquireNamed, isLockName — one named lock of a database: Web Locks, the engine's `mutex`, or acquireKey over the
                          `locks` kv namespace, a fencing token at every grant; heldNames, the names held now, read; sweepCounts, the counts of names long unused taken out — requires lock.js, engine.js, errors.js, sleep.js and sid.js only
src/reservations.js       reservedKeys, syncReservations — the unique keys the storage checks and the marker of the keys reserved (`uniques/keys.json`) moved to them: a new key backfilled from the catalog, one named no longer dropped; over what Database hands in — requires engine.js, named-lock.js, errors.js and sid.js only
src/catalog.js            the record catalog: live sids, collections, indexed values, the sorted indexes; catalog.json through a kv store, or the rows a native engine keeps — requires sorted.js only
src/sorted.js             SortedIndex — a sorted (keys, sid) index over chunked sorted arrays: seek, insert, remove, build, iterate (forward, or backward by group of equal keys), ordinal; compare/rankOf, the one order of values — requires argument-errors.js only
src/database.js           Database — the facade: open sequence, the mutation queue, the public API, the `core` it lends; `createDatabase()`
src/writes.js             the facade's write helpers: checkOrm (an entity's methods/statics against what a Document and a Collection answer to), withCollectionMethods (a plugin's `collection` hook checked into the table), tombstone (a delete's payload), operate (an operator delta as the calls over a transaction's api), modifyIn (`modify(sid, fn)` as the difference) — requires document.js, collection.js, operators.js, plugin.js, shape.js, errors.js only
src/default-engine.js     defaultEngine — the engine of a call that names none: the files engine (src/fs/over.js); src/default-engine.browser.js refuses; ENGINE_OVER (src/engine-over.js), /all's own — requires fs/over.js, engine-over.js only
src/drop.js               dropDatabase(path, { engine | fsi }) — a closed database taken away under its lock (several instances': while no slot is held); a directory holding no database refused — requires engine.js, default-engine.js, lock.js, slot.js, concurrent.js, logger.js and argument-errors.js only
src/defer.js              DeferredWindow — `createDatabase({ defer })`'s slots, timer and landing step — no requires
src/identity.js           loadIdentity — which node a directory is (the signing key, node.json, getSid); a rotated source's moved.json refused (ALX_ERR_MOVED) — requires errors.js, shape.js only
src/observe.js            Observers — `observe()`'s registry over the `transaction` event — requires paths.js only
src/operators.js          the update operators ($set/$unset/$inc/$mul/$addToSet/$pull/$push and its modifiers/$pop/$min/$max/$rename) as a pure expansion onto the write API by the kind of each field (isOperators, expand; Database runs it inside the queue, `operate`; better, pushOf, pushedInto are /mql's too, for a path into a field) — requires args.js, shape.js, paths.js, sorted.js and argument-errors.js only
src/fields.js             the API of the core's kinds beyond registers — inc/add/remove — over the lent core; a plugin's methods come with it; Database keeps a delegate per method
src/patches.js           reading, applyPatches, compact — the present and its patches, the core's (the undo subpath stands on applyPatches); isAppliedHere lives in log.js
src/entries.js            EntryStore — record files under data/ (a large block's runs in pieces beside them: `<sid>~<n>.json`), the bounded cache, the catalog row each change leaves, the folded tombstones in the tombstones kv namespace
src/document.js           Reference, Document — what the application holds of one record; public API + the symbols only
src/collection.js         Collection — an entity's records, `db.<Entity>`; public API + SOURCE/CURSOR only
src/commit.js             the one local write path: prepare → validate → issue (in the queue) → land → announce (outside it, in log order) (`storage[COMMIT]`); `commitAtOnce`, the same write made at once on an idle queue (LOG-9), and `transact`
src/hold.js               what is of a newer schema version and held (`ahead: 'hold'`, the rule in src/schema/CLAUDE.md): versionOf an op, isNewer, isHeld, isWaiting, heldOver (a record as it will be), heldSids — requires ops.js, log.js and shape.js only
src/snapshot.js           snapshotPage — this node's state a page at a time, for a peer, a dump, a branch, a view of the past; readingOf, a record of one, or of a dump, as it would read here — requires ops.js, hold.js, scope.js, grants.js, shape.js, paths.js, telemetry/writer.js only
src/refold.js             foldedFromLog — a record as the log makes it (`repair`'s, and what a refused op is undone by); refOf, an op by its stream and seq — requires ops.js, log.js, vector.js only
src/errors.js             SyncomError (`(message, { code, cause, ...fields })`: a field never its own name, code or stack, never `__proto__`), ValidationError and describeIssues (its message), isQuotaError, the TypeError family re-exported — requires argument-errors.js only
src/argument-errors.js    ArgumentError, ArgumentRangeError (ALX_ERR_INVALID_ARGUMENT), DataError (`(message, { code, details })`, a DataErrorCode): what a module that throws nothing else requires — no requires
src/wire-error.js         packError/unpackError — an error as JSON between two sides of this package (the tabs' channel, the remote engine) — requires errors.js only
src/ops.js                the record-level model: applyOp / mergeEntry / isAlive; keepScope, the scope a tombstone was buried in
src/vector.js             clocks, version vectors, event ids
src/proofs.js             ProofStore — the proofs of the streams the log holds no op of, sharded in the `proofs` kv namespace — requires crc32.js only
src/log.js                OpLog — the persisted operation log over the store an engine hands it (a journal, rows; it builds none): seqs reserved at append
src/                      ships as-is — no build step, CommonJS, 'use strict'; the CLAUDE.md files are left out of the package
```

## Rules that bite

- **A kind is a plugin, registered per storage.** `createDatabase({ plugins })` builds one registry
  (`src/plugin.js`) — nothing is global to the process. The core keeps registers, counters and sets
  and one slot `meta.blocks[field] = { k, ts, … }` for every other kind; `k` names the plugin's block
  code, `ts` the newest stamp it holds, and a block is never mutated in place. The op types and their
  codes stay the protocol's (`OP_TYPES`, `TYPE_CODES`): a node without the plugin admits, logs and
  relays the op and refuses it as `reason: 'kind'` (`ALX_ERR_OP_REFUSED`, a dirk, never a gap), drops a
  snapshot block of that kind with `sync.record.kind`, refuses a local call or patch with
  `ALX_ERR_PLUGIN_MISSING` (typed, like `ALX_ERR_NO_CHAIN`) naming the subpath, refuses a reopen of a directory that
  ran with a kind it lacks, and never bootstraps from a host whose `hello.kinds` lack one of its own
  (`ALX_ERR_KINDS_MISMATCH`). Precedence is the registry's ranks (register 0, counter 1, set 2, a plugin's ≥ 3,
  unique), read alone. A plugin's methods are stubs on the facade (`Database#api`); `applyOp`,
  `mergeEntry`, `normalizeMeta`, `latestClock(meta, false, limits)`, `diffViews` and `realize` take
  the registry through `limits.plugins` / `plugins`, and `/all` pre-binds them. Tests that need the
  kinds open through `src/all/all.js` (`tests/sync.engine.lean.test.js` proves the explicit route).
  The other blocks are api plugins over the seam of the next rule: `signing`, `chain`, `encryption`,
  `schema`, `telemetry`, `query`, `versions` (`setup(ctx)`, before the log), `sync` (`open(ctx)`,
  after the replay); `memory` and `layered` are backends, not plugins. Every suite of a block runs
  twice — over `/all` and over the lean core with the plugins given by hand
  (`tests/*.lean.test.js`) — but `/mql`'s, whose suite stands on `schema`, `query`, the text search and /shared at once:
  its lean run is the plugins by hand read and written through (`tests/mql.lean.test.js`) — and `scripts/size.js`
  checks that the core and every block bundled together weigh what `/all` weighs (nothing bundled twice).
- **The security blocks are api plugins over one seam.** A plugin that is not a kind has
  `setup(ctx)` — `{ fsi, db, path, logger, options, settings, storage, slot, hash, catalogOf }`, run in `#open` before the
  log opens, in registration order — and hands back hooks the core takes: `identity` (`{ id,
sign, verify, signMessage }`, the signing plugin), `seal` (`{ encrypt, decrypt }`, the
  encryption plugin), `replication` (the paths another node's state comes by, frozen functions over the lent `core`: the
  replication plugin's, and the sync one's), `chain` (a Blockchain, the chain plugin), `local`, `attachments` and `locks` (the stores the facade hands out as `db.local`, `db.attachments` and `db.locks`), `collection` (`{ methods, writers }`: bound on every Collection at its making, laid on a SharedCollection through `[COLLECTION_METHODS]`; a name a Collection answers to refused — `withCollectionMethods` in src/writes.js; /mql's) — and `open(ctx)` — `{ storage,
options, settings, logger }`, run after the replay — hands back `sync` (the SyncManager, the
  sync plugin: `storage.sync` is ALX_ERR_PLUGIN_MISSING without it). The core reads them as
  `core.sign`/`core.verify`, `core.seal`, `core.chain`, and `core.hash` is
  `sha256` from `src/crypto/digest.js` (async on both platforms; its one crypto half is the hash —
  signing and sealing are the plugins'). Without a hook: the node id is what `getSid` mints (checked by `isStreamName`), ops are
  neither signed nor verified (`checkPage` answers OK for every op), `block: null`, and an
  encrypted write is `ALX_ERR_PLUGIN_MISSING`. What the options ask for and no plugin provides is
  refused in `#open` with `missing()` — `signatures: 'require'`, `chain: true`, `encrypted` —
  never silently downgraded. A new api plugin adds a hook name here and a line in
  `docs/reference/api.md` Plugins; it never reaches the storage's state except through `ctx` and the hooks.
- **Browser halves are `*.browser.js`** (dot, not dash): `fsi`, `default-engine`, `utils`, `runtime`, `crc32`, `crypto/digest` and `crypto/hasher`
  in the core, `signing/ed25519`, `encryption/rsa` and `sync/blobs/direct-body` in their subpaths. Everything else
  (storage, log, ops, the rest of sync, chain, wrpc adapter, and the require-free `emitter`, `logger`, `scope`,
  `crypto/keys`, `crypto/pem`) is shared; the two `utils` halves only re-export `Emitter`/`createLogger`
  and add the platform's own bits. Adding a split means the file and `package.json#browser` (and `src/index.browser.js`
  for the barrel's own): `tests/package/consistency.test.js` holds every `*.browser.js` of `src/` to a line of the
  map from its twin. To run shared code against the browser halves under Node, load
  it through `tests/utils/browser-env.js` — requiring `src/index.browser.js`
  alone does NOT redirect the nested requires; a browser twin calls its `prime()` right after requiring it and before its
  suite (a suite's mesh loads `src/utils.js`), and the priming throws if a shared module was loaded before it.
- **A sid is checked where it enters, nowhere else.** `isRecordSid` in `src/shape.js`
  (`[A-Za-z0-9_@-][A-Za-z0-9._@-]{0,127}`) guards `[COMMIT]` (every local writer), `insert` (what `getSid` minted),
  `admit` in `src/replication/apply.js` (the malformed check) and `mergeOne` in `src/replication/join.js`; `EntryStore.load` answers
  `null` for anything else. A sid is a file name on three platforms — do not widen the class, and do not add a writer
  that reaches `EntryStore.write` without passing one of those.
- **A peer's op is `isWellFormed` or it is nothing.** `admit` (`src/replication/apply.js`) checks
  `origin`/`scope` (no `@`, no control characters), `seq`/`ts` (positive safe
  integers), `type`, `v` and the sid before reading anything else (`actor`
  and `from` are claims, carried as they are), and how deep every field
  nests (`MAX_WIRE_DEPTH`, `nestsWithin` — iterative: the readers after it
  recurse; `checkPage` runs after `isWellFormed` and never throws, a throwing
  check is that op's FORGED); a stamp beyond `sync.maxSkew` ahead of
  `Date.now()` — the op's `ts` or any stamp a `merge`'s meta holds
  (`latestClock`) — is refused the same way (`ALX_ERR_SKEW`), never observed into
  the clock, and a stamp a record already holds past it is not observed by a
  write either (`core.observe`, `clock.skew.ignored`). `malformed` ops are
  counted, not logged, not relayed. A local write deeper than
  `MAX_JSON_DEPTH` is a TypeError (`copyPayload` in src/commit.js); the 16
  levels between the bounds are what an op and a meta wrap around a value —
  keep them apart. Payload shape is `applyOp`'s business.
- **`ops.js` walks own keys only.** `Object.keys` + `isKey` (`__proto__` is never a field) + `own()` for every lookup
  into `meta.clock`/`meta.counters`; `normalizeMeta` deep-copies a peer's meta into the trusted shape (under the
  node's `pendingMax`), and `mergeEntry` joins a side alone with an empty entry rather than copy it, so data its meta
  does not back never comes along. A `for...in` or a bare `obj[key]` over peer-shaped data is a bug.
- **The chain is optional, the log is not.** Without the `chain` plugin, or under `createDatabase({ chain: false })`
  with it, `core.chain` is null: `land`/`seal` in `src/commit.js` and `#persistBatch` write `block: null`,
  `verify` is forced off, `validate()` throws `ALX_ERR_NO_CHAIN` (the message says which of the two). A new place that reads
  the chain must take null. A cold read is verified against its block (`validate(sid, data, block)` through
  `EntryStore`'s `verify`): the block read, parsed and hashed once and kept (`#blockOf`: least lately used out past `VERIFIED_RECORDS` records named), so the N
  records of a batch cost one hash each, never N parses of a block N long. Several writers' REBUILD of the catalog (every open, `#catchUp`) puts rows without that check and keeps no entry (`index(sid, stored, { verify: false })`): the check a record was most of an open, the record is verified when read; one writer's rebuild checks, and leaves out a record that fails.
- **Live Records are weak.** `#records` holds `WeakRef`s (a `FinalizationRegistry` clears the slot); go through
  `#live(sid)`, never `#records.get`. A Record the application still holds pins its cache entry; one it dropped is
  collected with its pin. A write path hands `core.refresh` the entry: with a lens or a read hook in play the Record is
  refreshed as `get()` reads, after the write and outside the queue (`#emitUpdate`, in order) — never await a read hook
  inside the queue.
- **A purge is a scrub, not a delete.** `purge` wins at any stamp and a purged entry takes nothing but another purge or
  a merge (`applyOp` returns early). The payload leaves the log through `OpLog.scrub(sids)` — one sid or the sids of a
  batch together — which rewrites the files holding what it takes, each once (every file of a sid only after a failed
  rewrite); `persist` in `src/replication/apply.js` and `mergeBatch` in `src/replication/join.js` scrub every sid of the batch whose entry
  the batch purged, after the batch is durable and before the relay, and an op that lands on a record purged BEFORE it
  is stripped (`scrubOp`, src/header.js) and appended `scrubbed` — never logged or relayed with its payload. Never log a
  payload for a purged sid through another path.
- **`packOps` is 21 positional slots, both halves together.** `v` (13), `actor` (14), `sig`, `digest` and `nonce`
  (15–17), `msg` (18, a transaction's message, ≤ `MAX_MESSAGE` in `src/shape.js`, in the signed header), `prev` (19,
  the fingerprint of the op before it in its stream, in the signed header), `scrubbed` (20: `1` on an op whose
  payload was taken — `scrubOp` in src/header.js sets it; `applyOne` logs and relays such an op skipped and scrubbed,
  applies nothing, a `purge` excepted — never malformed, so a withheld or refused op travels as a header and leaves
  no gap; `2` on a rule's scrub — `withholdOp`: `withheld: true` beside `scrubbed`, kept in the log line's rest —
  which applies nowhere, a purge included: `beforeSend`, `authorizeWrite`, a record outside the pusher's scopes),
  `proofs` (21, an `advance`'s: src/replication/word.js; outside the header and the digest) were appended; a reader of fewer slots ignores the rest, a reader of more takes an absent slot as null. Append,
  never reorder — the shape is on the wire between every pair of peers (the log itself stores keyed
  `{ seq, op, fp }` JSON; `packOps` — src/sync/wire.js — is for `push` and `changes` only). An op type is one
  character in `TYPE_CODES`/`CODE_TYPES` (`+`/`-` are the set ops, `v` the `version` op). Once the
  package is published, an older reader counts an unknown type as malformed and its stream stalls there — a new
  type, or a slot an older reader cannot take as null, is then a `PROTOCOL` bump (`src/sync/protocol.js`).
- **A field may be a path; the op model keeps every path apart.** `profile/city`
  is a field of its own in every map of the meta (src/paths.js `isPath`:
  segments by `/`, at most MAX_PATH_DEPTH 16 and MAX_PATH 512, never
  `__proto__`; a record holds MAX_PATHS 4096 of them — `pathsFull` refuses a
  new one as `bound`/`paths`, `normalizeMeta` keeps the first in sorted
  order). `floorOf(meta, field)` reaches up the path: a register's clock or
  an unset at a prefix is the floor of everything under it (`pruneUnder` on
  a register write and on an unset of the prefix). A counter, a set or a
  block holds its prefix alone: `roomFor` (`holderAbove`) refuses an op
  under it with `rejected.prefix` — locally `kindClash` does, before the
  stamp, as `ALX_ERR_FIELD_KIND { prefix }` — and `dropUnder` takes the subtree
  where one lands (the mergeEntry tail does the same) — unless the kind
  NESTS (`mod.nests[kind]`: a list's elements, a tree's nodes carry fields;
  `members`/`holds`/`pick`/`nest` are the plugin's seam for src/compose.js;
  a text does not): under it the next segment is a member, no field, and
  `kindClash` refuses a member that is not there as `ALX_ERR_NOT_FOUND { field,
elem }` while a peer's lands unreachable — not composed, not in a diff
  (`readAt`), dropped by `compact`). The reader's view
  is `compose(entry, plugins)` (`Database#view`, cached as `entry.composed`; the lens
  runs over it; `#scope`, a hook's `current` and the commit event's
  read it; `foldSet` folds a validator's output back by path; a diff, a
  compaction and an undo take a reading back to the fields (`decompose`;
  the `commit` event's `before`/`after` are flat already); `snapshot()`,
  `getCachedData()`, the ops and the log keep the paths apart.
- **Every write is an op, and a field is a register, a counter, a set, a list, a text OR a tree.**
  `insert`/`set` → `write`, `update`/`swap`/`record.save` → `set`, `unset` →
  `unset` (code `u`, `value` the field names: each field's own reset
  watermark `meta.gone[field]` — what the field held below it is pruned
  like under `base`, `pruneField`; an op on the field stamped below it is
  moot, one above it makes the field again as whatever kind it is;
  `floorOf(meta, field)` in src/vector.js is the floor every op path and
  every plugin reads, never `meta.base` alone), `inc` →
  `inc`, `add`/`remove` → `add`/`remove`, `splice`/`push`/`updateText` →
  `splice`, `setAt` → `assign`, `move` → `move`, `mark`/`unmark`/`unmarkById`
  → `mark`, `treeMove`/`treeRemove` → `tree`, `delete` → tombstone — DELETE WINS: a field op above it lands in the
  meta unseen (`isAlive` reads `meta.deleted` alone; no change reported, a peer's validated nowhere), only a `write`
  revives; locally a field op on a deleted record is `ALX_ERR_NOT_FOUND` (`prepareOp`), on an absent one makes it. Registers
  are last-writer-wins by `(ts, origin)`; counters are per-stream sums — a slot per vector key, `origin` or
  `origin@scope` (`opKey`: seqs run per stream, so a seq is only ever compared within its stream; a bare-origin
  slot is the global stream's) — each within ±`MAX_COUNT` and added up in slot-key order; a set
  is `meta.sets[field][elementKey][origin] = [added, removed]`, live while
  `added > removed`, read sorted by element text — a field's elements map shared between an entry
  and the one an op derives from it until the op writes it (`writableSet` in src/ops.js: every
  in-place write of a set goes through it), the reading moved by the elements the op names; a list or a text is
  `meta.blocks[field]` with `k: 'l'`/`'t'`, a block of `src/text/sequence.js`; a tree is
  `meta.blocks[field]` with `k: 'tree'`, a block of `src/tree/moves.js` — how a block merges (Fugue,
  the run-length content, the pending ops, the movable list, the marks; the
  move log and its fold) is the header of its module, not repeated here.
  What crosses modules: a `remove` carries the tags this node observed
  (`observedTags`, built in `prepareOp` INSIDE the queue — outside it a
  concurrent apply could add between the two); `applyBase` drops a slot below
  `base` and clamps a surviving component below it, `applyBlock` prunes a block
  at once (`prune`, the same on either side of a reset) and a block's `ts` is
  derived from what it holds, so a cut never bumps it — which is what makes
  meta, not only data, order-free. Mixing two kinds on one field throws
  locally (`ALX_ERR_FIELD_KIND`, `kindClash` in `src/commit.js`, before the stamp);
  from a peer the kinds' PRECEDENCE decides, on the op path (`yieldTo` in
  `src/ops.js`) as in the snapshot merge: a register, then a counter, wins
  over a set, a set over a list, a list over a text, a text over a tree —
  where the winner arrives the loser's state is dropped, where the winner is
  held the loser's op is `ALX_ERR_OP_REFUSED`. The rule reads kinds alone, never
  stamps, which is what makes it commute; do not add a path that decides a
  clash another way. The wire: `splice` is code `/` with `{ cut, at |
run/from, content }` (`content` naming the kind even when empty), `assign`
  `=` `{ elem, value, k? }` (`k: 't'` on a text's embed slot), `move` `^` `{ elem, cut, at, value }`, `mark` `*`
  `{ start, end, key, value, many? } | { off }`, `tree` `~` `{ node, parent,
fi }` — what is the op's own origin's named short (a run by its stamp, an element `ts:offset`;
  src/text/kind.js `fullRefs` lays the origin back where an op enters the engine). An index, a sibling or a range is resolved in `prepareOp` INSIDE the
  queue (`resolveSplice`/`resolveMove`/`resolveMark` of src/text/kind.js and the tree plugin's `resolve`, from
  `src/commit.js`: `ALX_ERR_OUT_OF_RANGE`, `ALX_ERR_CYCLE`, `ALX_ERR_NOT_FOUND`, and `ALX_ERR_SURROGATE` for an
  index of a text between the halves of a pair — `wholeCharacters` in
  src/text/kind.js, over the rendered text; `spliceArgs` refuses content with
  a lone half; src/text/myers.js diffs by code points where a surrogate is
  about, so `updateText` never makes one; the tree plugin's `resolve` reads
  the fold the block keeps and hands back `null` for a move to where the node is, and
  `commitLocal` returns before `applyOp` on it). `sync.pendingMax`
  (`PENDING_MAX`), `MAX_RUN` (`src/text/rle.js`; a parked extension counted against it and
  against `MAX_FIELD` before it is kept), `MAX_FIELD`, `MAX_CUTS` and `MAX_MARKS` (`src/text/keys.js`:
  a splice's ranges, a text's marks), `MAX_FI`, `MAX_DEPTH`,
  `MAX_MOVES` (a tree field's moves; a join keeps the oldest), `MAX_COUNT` and `MAX_ACTOR`
  (`src/shape.js`: an op's `actor` and `from`, in the header every node hashes) bound
  what a peer can make a node hold or read — and `MAX_WALK` what a fold walks: a
  move under a parent deeper than it is moot, like a cycle — on the op path
  and in `normalizeMeta` alike — a snapshot buys nothing an op could not. The
  fuzz in `tests/suites/sync-engine.js` compares the blocks and the move logs
  across nodes, not only what they read as. `compact(sid)` (`src/patches.js`)
  = `applyPatches(sid, diffViews(null, {}, reading, kinds))` laid in runs of
  `MAX_RUN`, then a text's marks as `mark` patches (`marksIn` in
  src/text/sequence.js): a reset plus one op per field, one move per node —
  convergent through the reset rule.
- **A record's schema version is a register of its own: `meta.v`, decided by the stamp `meta.vs`.** Last writer
  wins by stamp alone, whatever the base, among a whole-record `write` and a `version` op; a field op says none.
  The rule is `moveVersion` and the header of src/ops.js; what a `version` op carries, src/schema/CLAUDE.md.
- **`applyOp` reports what the reading shows.** `changes` (src/ops.js) are in the write API's terms and the reading's
  indices: the path that applied the op pushes its own — `put`, `inc`, `add`/`remove` (the elements that came in and
  went out), a plugin's `change` from `apply` (a splice's cuts in the indices before, last first, and its insert in the
  indices after, both read from the rope by `sequence.spanOf` in O(log n); a tree's moves from the fold as the op found
  it and as it leaves it — the nodes that moved, the siblings next to them, the levels that cross a cut — the node with
  its parent and the sibling before it, in the order the two readings diffed would list them; a mark over its anchors'
  range less what a newer mark of its key holds, `sequence.newerRanges` — a peer's older mark changes no character a
  newer one decides) — and marks the field `covered`; `changesOf` completes the rest from `delta` as a `reset` with a
  copy of the value, or an `unset`; `delete` and `purge` are one change each. Never diff two readings on the op path.
  Every announce hands them on: `change(op, via, { changes, seq })` (`seq` the op's log position — a relay's watermark
  is kept by it, src/hubs/shared.js), `commit.changes` and `commit.txn`, and ONE `transaction` event per turn (a commit,
  a transaction, a peer's page, a joined snapshot) with the changes tagged by sid — built only while something listens.
- **`observe` is a registry over the `transaction` event, not listeners.** `Observers` (src/observe.js; per sid, `{
path, listener }`) is fed by ONE `transaction` listener attached at the first `observe()` (the event is built only
  with a listener, so observers cost nothing before); `touches` decides a path's share (the field, under it, a prefix
  of it, the whole record); a listener is contained like an event listener. `toDelta` in src/text/deltas.js composes
  changes with a small Quill `compose` (retain / insert / delete, attributes; an embed slot as `{ insert: { embed } }`,
  and an `embed` attribute over a slot the turn inserted replaces its marker — never an attribute on the insert, which
  a reader takes for a mark); `applyDelta` is ONE transaction through `core.transact` (lent for the plugins' methods: a
  transaction from outside the queue) — never a commit per op.
- **A payload the engine does not admit is never silent.** `applyOp` reports `reason: 'malformed'` in `rejected`
  (`malformed()` in `src/ops.js`): on the local path `refuse()` in `src/commit.js` throws a `TypeError` — the arguments
  were checked, so this is a bug — and from a peer it is `ALX_ERR_OP_REFUSED{reason:'malformed'}`, counted in
  `syncom.ops.rejected`, the op still logged and relayed as a no-op (a dirk, never a gap). A `bound` refusal carries
  `detail` (`pending`/`run`/`field`/`cuts`/`marks`/`moves`/`counter`/`paths`), `count` and `max`.
- **Ops from one origin apply in seq order; seqs run per origin AND scope** (`origin@scope` vector keys), and ops born
  from a joined state (`merge`, `advance`) by source AND scope (`origin@~@from@scope`, src/sync/CLAUDE.md).
  `applyRemote` skips duplicates and gaps; resume from the last event id fills the gaps.
- **Log first, then data — and the queue is free at the append.** `OpLog.append`
  reserves the seqs and moves the vector AT ONCE (synchronously; the next op
  of a stream is numbered after it before it is on disk) and returns a ticket
  (`ticket.entries` from the start) that resolves once the GROUP is on disk:
  every append that comes while a group is being written joins the next one,
  written as one LINE of a journal where the backend has `append` (below) or
  as one `open/<firstSeq>.json` where it has not; a failed group write takes its seqs
  and the vector back (`#fail`, `onFail(error, from)` to the storage) and
  rejects its tickets and the group behind it. `src/commit.js` splits at the
  append: `issue` (in the queue: sign — on the thread pool when `core.pipelined()`,
  the group's file waiting for `ready` — append, `core.inflight(sid, entry,
position)`) and `land` (outside the queue, through `core.landing`, in log
  order: `await ticket`, then the block and the file or the deferred slot,
  `core.settled`, then `announce`). The write paths read a record through
  `core.current(sid)` — the newest in-flight entry, else the cache — never
  `entries.load` directly; a read (`get`, a cursor) sees a write once it is
  durable (`EntryStore.hold`/`write` at the landing). `core.persist` (a page,
  a merge) goes through the same `#landing` chain, so files are written in
  log order; unique keys are checked against the in-flight entries too
  (`#conflicts`); `applyPatches`/`updateText` await their landings before
  returning — and before rethrowing. `commit()` returns `{ op, done }`;
  `storage[COMMIT]` awaits `done`. A write is made AT ONCE, outside the queue
  (`Database#fastCommit` → `commitAtOnce` in src/commit.js, LOG-9), where a turn of the queue
  of its own would change nothing: the storage set up with nothing asynchronous on the write
  path (`#canIssueFast`: no beforeWrite/afterWrite hook, no signing, no telemetry, no actor
  function, no lens, `defer > 0`), the queue idle, no hook
  running, no landing step pending (`#slowSteps`), the record live and held here (in flight or
  cached — `#currentNow`), its entity without a validator or unique keys, nothing encrypted or
  expected; anything else goes through the queue. It shares `opOf`/`applyLocal`/`prepared` with
  `prepare`, chains at once and appends with `log.enqueue(…, { onDurable })`: the landing
  (`landNow` — the deferred slot, `settled`, the announce) runs as its group is written, before
  the group's promise settles, and `core.landed(done)` makes every landing step after it wait
  for that group. A keystroke made at once that continues the one before it — the last op of the
  group still gathering (`log.lastGathered()`), of its record and stream, unsigned, the same field,
  actor, version and message — is folded into it (`coalesced`, the plugin's `coalesce`: a text typed
  on at its run's end, or a chain of cuts; LOG-11): the first op's header stays, its value grows, its
  landing takes the newer entry (`core.inflight` at the same position replaces it), the deltas
  and the changes of both. The method delegates (`splice`, `push`, `setAt`, `move`, `inc`, `add`,
  `remove`, `unset`, `update`) have no async frame: an argument they refuse is a rejection,
  never a throw. `close()`, `flush()` and `tag()` drain the
  landings first; `stats().inflight` counts them. The log resolves a group
  only after the roll its file triggered (`#roll` is O(1) when nothing can
  be sealed: `#unappliedFrom`, the oldest open group not applied whole).
  A reopen replays the unsealed tail.
  A node's own seq must never repeat — it is recovered from the log's vector.
  The storage opens its log with `sealApplied: true` and every write path
  calls `log.applied(from, to)` after `EntryStore.write`/`#persistBatch`; a roll then
  seals nothing from the oldest batch not yet applied onwards. A new path
  that appends must mark what it applied, or the tail grows forever. Under
  `createDatabase({ defer })` — 16 ms BY DEFAULT (`DEFAULT_DEFER` in src/options.js;
  the tests that read files open with `defer: 0`) — a local write stops at
  the append: `land` hands the entry to the `DeferredWindow` (src/defer.js, `write`) — `EntryStore.hold`
  (cache, catalog, held), a slot per record with its positions, one timer —
  and its `flush()` is a STEP of the landing chain (the
  slots taken when the step runs, after every landing before it, so the
  cache never goes back to an older entry and `#persistBatch` never runs
  twice at once) that lands every slot through `#land` (one block, the files)
  and marks the positions applied — `settle(sid, toSeq)` settles a
  slot only when the landing covered its positions. While a deferred landing
  is queued or running a write arms no timer — the landing arms
  the next window when it is done, `max(defer, cost)` long — or the
  flushes of a large record run back to back, a keystroke or two each, with
  the writer waiting behind them (it was measured: 139 ops/s at 13 000 runs).
  `flush()`, `tag()` and `close()` flush first, and
  `#land` on any other path (a peer's page, a replay) settles a slot of a
  record it wrote, so an older deferred entry is never laid over a newer
  file. Never write a record file from a deferred slot outside `#land`.
  `droppedTs` is the newest stamp among what `#compact` dropped or an open
  could not read (an unreadable segment, an index without the field and a
  floor above 1, no index and a floor above 1 — all `latestTs`): a reader of
  the past is exact only from a reset stamped above it. `pin(keep)` holds
  segments for such a reader and adds up; `retain` is one slot and the
  SyncManager's. The
  append is the commit point: a chain block or record file that fails after
  it is never thrown through — `core.persist` (`Database#land`) and `land` in
  src/commit.js hold the entries in memory (`EntryStore.hold`, never
  evicted), leave the batch unapplied for the next open to replay, and
  report `ALX_ERR_UNPERSISTED`. A node that dials keeps its own ops past retention
  until every enabled registered node in their scope holds them
  (`OpLog.retain(keep)`, `node.acked` — the own keys of a peer's vector,
  replaced at hello, raised by push answers); a host behind what the log
  retains is `ALX_ERR_UNDELIVERABLE`, and a host ahead of the node's own stream at
  hello is `ALX_ERR_REWOUND`. A node's own streams move by its own writes alone: a
  feed's `advance` and `adoptVector` leave their keys out (and any seq that is
  no positive safe integer); `#rewind` in src/sync/manager.js moves them past
  the host's (`storage[REWIND]`, up to `MAX_SAFE_INTEGER − 2^32`, then
  bootstrap) only on PROOF — the hello answer's `proof`, the host's newest op
  of the stream, this node's own at the claimed seq and verified under its
  key (`storage[SIGNER]`) — or under `sync.rewind: 'adopt'`; unproven, the
  stream stays, `ALX_ERR_REWOUND` says `adopted: {}` and `peer.rewound` keeps it from
  that host until the next hello. Never adopt a host's word on own keys.
- **A log file is whole or it is nothing**: its text has one writer and one reader, both the files engine's
  ([src/fs/CLAUDE.md](./files/CLAUDE.md), the rule of the same name). Here: `retention: 'all'` is `{ ops: Infinity }`
  (`retainedOps` Infinity), normalized in the OpLog constructor and nowhere else.
- **Data crosses the boundary as JSON copies.** `src/commit.js` copies `payload.data` and `src/replication/join.js` a record's
  `data`/`meta` (`asJson`) before anything keeps a reference; `#read` and `Cursor.fetch()` hand out copies.
  `getCachedData()` and `snapshot()` are the raw objects on purpose. Do not return `entry.data` from a public method.
- **Stamps come from `#clock.now()` after the clock has observed everything
  the node holds for the record.** `prepareOp` in `src/commit.js` does that
  (`latestClock` over the entry's meta), `mergeOne` in `src/replication/join.js`
  does it over the entry's meta AND the joined meta, and `Database.#open`
  seeds the clock from `log.latestTs`; `src/replication/apply.js` observes every peer op.
  A stamp taken any other way can sort below state the node already has, and
  `applyOp` then drops the write silently (`changed` false, `COMMIT` returns
  null). There are exactly three write paths — `src/commit.js` (a local op,
  through `[COMMIT]`), `src/replication/apply.js` (a peer's page, through `applyRemote`),
  `src/replication/join.js` (a snapshot page, through `mergeSnapshot`) — all inside
  `#run` (or, a local op alone, made at once on an idle queue where a turn of its own would
  change nothing: `commitAtOnce`, LOG-9), all over the `core` Database lends them (`#lend`: frozen, its members listed by
  `tests/package/core-surface.test.js` — a new one changes that list on purpose), all ending in
  `#persistBatch` or `EntryStore.write`. Do not add a fourth, and do not
  reach the storage's state from a path module except through `core`. A
  transaction (`transact` in src/commit.js, what `storage.transact()`,
  `applyPatches`/`restore`/`compact` run) is the first path over a core
  whose `current` and `seqOf` see the ops made before — `prepare` per op (a unique key checked against a map of the
  keys its own records hold, `conflictsIn`, as `#conflicts` keeps one of the records' in flight — never a scan of them per op),
  ONE `log.append` of them all, one `core.land` (a chain block, the files),
  the announces after; a throw from `fn` leaves nothing appended. An op that continues the one made
  just before it — of its record, stream, field, actor and message — is that op, grown, where the
  kind's `coalesce` says so and no `afterWrite` hook is set (`grows`, TXN-3; the ops are signed after
  `fn`, so a signing node folds too). An op its
  record's later op follows keeps its op and changes alone (`release`): the entry only while a
  `commit` listener exists, the hook ctx only with an `afterWrite` hook — N copies of a large
  record were N² memory — and a record is in flight, deferred and refreshed ONCE, as its last op
  left it (the live Record with the deltas laid over each other). A plugin
  method takes the transaction's core as its `core`, so it needs no
  transaction-aware code: it must only go through `core.commit`/`commitNow`
  and `core.current`, never `core.log` or `core.entries` for a write.
- **A stream is a hash chain; a fork is refused, never healed.** An op's fingerprint is the SHA-256 of its header
  (`fingerprintOf`, src/header.js) — the same on every node, whole after a scrub — and it names the one before it in its
  stream (`opKey`, the `@~` stream too) as `prev`. The log keeps `fp` on every entry it is handed one for (`append({ fps
})` — every write path hands them), an index stream → seq → fp of what it retains and reserves, and a head per stream
  (`[seq, fp]`, in index.json beside the vector, kept past compaction); both move at the append and go back with the
  vector in `#fail`. `admit` (src/replication/apply.js) holds a peer's op to them: a duplicate with another fingerprint, and a next
  op whose `prev` is not the one held at seq − 1 (or none, signed), are `ALX_ERR_EQUIVOCATION` (`reason`
  `'seq'`/`'chain'`) — not logged, not relayed, a gap, reported once per page, never a throw. Where nothing is held at
  seq − 1 (a stream joined by snapshot, a ALX_ERR_REWOUND stream without its proof op) the op is taken and the chain
  held from it; an unsigned op without `prev` is a hand-made one, taken. A ALX_ERR_REWOUND proof's op becomes the
  stream's head (`log.adoptHeads`). A new path that mints an op of this node's own goes through `link` before it signs,
  or its next op names the wrong predecessor.
- **A tombstone's scope is on its entry, never read from its data** (empty: a scope function reads `'*'` off it, and every tenant's tombstones went to all). `scope` — beside `type` in the stored record, on a snapshot's record, in a dump — is the op's that buried it: every place that makes an entry of an op calls `keepScope(core, entry, base, op)` right behind `keepRev`, and never `core.scopeOf(sid, entry.data)` of an entry that may be dead.
- **`merge` adds numbers.** `merge({ hits: 10 }, { hits: 1 })` is `11`. This is the counter CRDT and it is deliberate —
  but it means a `diff` of numeric fields is not a plain patch. Do not "correct" it, and do not write docs or examples
  that assume replacement. Database does NOT replicate through `merge`; the op model in `src/ops.js` is what converges.
- **Arguments are checked once, in `src/args.js`.** `spliceArgs`, `treeArgs`, `markArgs`, `setElements`, `jsonValue`
  and `isNodeId` serve the public methods of `Database` AND `realize()` in `src/patch.js` (no requires — the undo
  subpath ships with it; `tree.js` takes `isNodeId` from it), so a patch never reaches the engine with a shape a call
  could not have. `prepareOp` refuses a sequence or tree op on a field of another kind (`kindClash`) before a stamp is
  minted or an index read — no placeholder payloads for `applyOp` to refuse later — and `applyPatches` rehearses every
  op over a scratch record (`rehearse` in `src/commit.js`) before the first append: a restore lands whole or not at
  all. `copyPayload` copies `data`, `value`, `content` AND `removals` — nothing of a caller's is kept by reference.
- **`repair(sid)` replays the log, it does not guess.** `Database.#repair` starts at the first whole-record op the log
  retains for the sid (`WHOLE`: `write`/`merge`/`delete`, or a `purge` even scrubbed), folds the rest with `applyOp`,
  and writes through `#persistBatch` like a replay — one chain block, the catalog put by `EntryStore.write`. No such op
  is `ALX_ERR_UNRECOVERABLE`; an integrity failure is never repaired implicitly on read — it is evidence first.
- **A snapshot's position is a cut, not the log's end.** `lastEventId` and `vector` run ahead of the records (a seq is
  reserved before its record lands): `OpLog.landed()` is both as of the last entry applied, taken before the first page is read and waiting for nothing (a turn of the queue behind the landings stood as long as the medium did); a branch's and a dump's too.
- **The catalog is derived state, kept at one seam.** `EntryStore`
  (`src/entries.js`) is the only place that `catalog.put`: `write` (every
  write path goes through it), `writeSealed`, `remove` and `index`; it
  indexes the lensed view and never fails a write (a throwing lens is logged
  and the raw data indexed). `#flushCatalog` (`core.saveCatalog`) saves it OFF the
  mutation queue — `Catalog.save` takes the rows and the stamp before its
  first await, one save in flight at a time, `close()` awaits it — so a write
  never waits for the catalog file. Do not `await` a save inside a write path. A row is counted for a save ONCE a
  change: a held record's (`hold`, `put(sid, view, true)`) at its landing, never at the hold too (it was, and a rows
  store wrote it twice, once without its `_id`); a catalog nobody saves (`saved: false`: a follower's, several
  writers') counts and keeps nothing; a text store keeps nothing of what changed (it writes every row; it kept
  every sid put, for good). The stamp a save is made as of is `log.appliedEventId` — the newest position every entry
  up to which is applied — so what a save holds of a record not landed yet is read again at the next open.
  `list()`/`hasRecord()` read it, and so does `snapshot()`: a tombstone is a
  row flagged `gone` (there, not listed; it keeps the record's `type` and its `deleted` stamp), so a page is a slice of
  `catalog.all()` and never a directory listing. The catalog is derived from the records AND the `tombstones` kv
  namespace (a folded tombstone's whole entry, `EntryStore.foldMany`; a fold changes no row; `#loadCatalog` rebuilds
  from both). A new way of changing a
  record's file must put too, or the catalog lies until the next rebuild. A unique key the storage checks (`unique: 'storage'`, a key's
  `check`) keeps a RESERVATION per value in the engine, written by EntryStore in the landing's write set
  (`#reserve`: the values the row held and holds, the ones a `hold` noted, the smallest sid of the catalog's holders);
  a rebuild writes none, and `syncReservations` (src/reservations.js) backfills or drops a key against the `uniques/keys.json` marker — with several writers an open only adds (the marker keeps what any instance checks; a drop is the maintenance leader's, at a change of its collections) and one instance at a time moves it (`@uniques`).
- **A collection is a definition over the one write path, never a path of its own.** `Collection` (src/collection.js)
  derives the sid its data names through `namedSid` (src/schema/entity.js: the composite sid's fields or the sid field,
  a value with the separator or not a string/number/boolean ALX_ERR_INVALID_SID with `entity`/`field`) and writes through the
  core — `insert` as a `write` with `expect: ABSENT` (ALX_ERR_EXISTS decided inside the queue, an encrypted write too),
  `upsert`/`set` as a `write`, the operators expanded in the queue (`operate`), `modify` as the difference, a bulk as
  ONE `transact` with a verdict per row (`ROW_CODES`: a row's own refusal is its verdict, anything else fails the
  batch) — MAX_BATCH (10 000) rows a transaction; the fields of a composite sid and `$type` are immutable
  (`immutables` in src/commit.js). `addCollections`/`removeCollection` are `Catalog.define` (the postings, unique keys
  and sorted indexes of the type dropped and built once; the records re-indexed in pages inside the queue behind the
  landings) — nothing persisted, a reopen rebuilds. A write from inside a hook or a transaction's `fn` through the
  database is ALX_ERR_IN_TRANSACTION (`taskScope`, src/utils.js: the frame inactive once `fn` settled). The `[SOURCE]` seam is
  write-capable for the blocks — `foldMany`/`forgetMany` (cleanup), `purgeMany` (a collection's purge), `transact`
  (a cursor's writes), `guard` (a local write), `undo` (the sync manager's: a record without the ops of it a host
  refused, src/replication/remake.js) — every member a `#run` of the queue or a refusal of it; a new member goes through the queue the
  same way. `refresh(sids)` reads records again behind what was heard (`#heard`), `topic()` hands the sync plugin's hub (several writers' pipeline). `closing(fn)` is what `close()` awaits AHEAD of the links, the seal and the engine (a connector's cancel: its checkpoint written while there is an engine) — never the `close` event, told last and never waited for. One member is outside it, as a blob is outside every write set: `blobStore()`, the engine's own blobs
  store a sync host keeps a peer's upload in (src/host/blobs.js `blobPut`) — a follower's too, past the read-only
  wrapper, since its engine is `shared` and the store is its writer's; undefined where the engine keeps none, NULL
  once this instance lost its lease, which writes nothing more. `[CURSOR](entity, query, { source, sealed })` leaves sealed records out unless `sealed`: the facade's
  collections ask, a host's query, an agent's tools and a connector read the seam as it is (SEC-7). The seam is held to a list (`tests/package/core-surface.test.js`), as the core is. A transaction's `tx` carries four seams of symbols (src/symbols.js) — `tx[WARM](sids)` (a page's records in one read), `tx[MINT](count)` (sids minted ahead), an update's `{ [VIEW]: reading }` (the record as its caller just read it), `tx[CHANGED](sid)` (what the transaction changed of it) — /mql's, never on the facade's api; a cursor's row view is `ROW_VIEW`, another symbol.
- **`createDatabase()` is exclusive by default (`lock: 'fail'`).** A test that opens the same directory twice must
  `close()` the first storage or pass `lock: false`; `bench/storage.js` does the latter. Never weaken the default to
  make a test pass — two instances minting the same seq is the bug the lock exists for. `acquireLock` takes Web Locks
  in a browser (`syncom:<path>`, the ORIGIN's: one path is one database whatever the medium, where a lock key is its medium's — left so by the owner, 2026-12-21; never Node's `navigator.locks`: it is one thread's) and otherwise needs the store's exclusive `create`:
  a backend without it is `ALX_ERR_LOCK_UNSUPPORTED` (it once wrote the lock and read it back, and two openers each read
  their own); a stale lock is taken over under a CLAIM on the incarnation read (`takeClaim`: `lock.json.takeover.<id>`, exclusive; a stale claim moved the same way, under its own — never a read, a remove and a create), and only if
  the lock and its holder's beat are still the ones judged; `'wait'` gives up after `timeout` (60 s by default; Web
  Locks through the request's signal). `createDatabase({ lock: { ... } })` is the object form (`normalizeLock`). The lock
  key is a LEASE: `lock.json` is made once and never written again; its holder beats under `lock.<id>.beat` (nobody
  else writes it: the kv has no compare-and-set) every third of its `ttl` (30 s); a lock is stale by its process (another
  pid of the host dead, this pid of another `started` — within one `space` of pids alone: another host's or space's lock by its beat) or by a beat older than the HOLDER's `ttl`. `leasedDb` asks
  `check()` before every write; past two thirds of `ttl` a plain beat is the two-writers bug, so the lease takes its lock
  again under the claim on its own id (writes wait), and is lost (`#lostLease`) only where the lock or the claim is another
  opener's: a STORE that fails is no loss where writes are gated (`isGated`: this lock, a slot) — late, the write refused with the store's error, asked again every `poll`; a named lock nothing asks is lost there, `late`. `release()` lets go under the same claim; `#tell` contains a listener. A medium that HANGS is no live holder either: a beat not answered by the fence is `late` (`#watch`), a lease nothing asks is lost there, a gated one's writes are refused `ALX_ERR_ENGINE_UNREACHABLE` (`timeout`) after `poll` ms of waiting (`#answered`), and a close waits for a hung beat that long, no longer; MongoDB's renewals answer within their margin (`answeredWithin`). A lock or a beat that does not parse is judged only after two equal reads `poll` apart (`readSettled`); a beat is written atomic; a stale lock under more stale claims than `MAX_CLAIM_DEPTH` is taken where the deepest is past two leases; a beat from the future is judged by whether its text moves (`isStill`). `close()` halts the beats before a sweep. A NAMED lock (src/named-lock.js, `/locks`) is the same lease over
  a key of the `locks` namespace (or Web Locks, or the engine's `mutex`): the medium's, not a write of the database —
  `readOnlyDb`/`leasedDb` let it through, `copyEngine` never copies it.
- **Several writers (`writers: 'many'`) are slots over shared records.** `#initMany` holds a slot (src/slot.js), opens
  the engine per slot as the lock's `holder` (`open(path, { slot, holder })`: its own op log, written only while the MEDIUM knows that holder — its ALX_ERR_LEASE_LOST is `#lostLease` at once, `#groupFailed`) and hears the others through `db.changes` as a follower
  does (the sids heard wait as a set, read a page a read from the next turn on — `#rereadWaiting`; a stream that ends is one loss until a reading finished WHOLE over a stream still up: `#followLost` tells once — the `error` and the `follow` event — `#followLater` asks again after a pause, and after a pause that grows where the stream ended before it outlived the last, `#readAllAgain` queues one reading, `#readLater` makes one that did not finish again — `#catchUp` answers `{ isWhole, records }`; a page heard that did not read goes back to the set, `#rereadLater`; heard records are read without their chain block, kept). A local write is landed WITH its log group, one transaction (src/log.js `land` → `#stageLanding`: the
  in-flight entries, each row at the `rev` its entry was made from — `keepRev`, never a later read's), awaited in the
  queue; ALX_ERR_WRITE_CONFLICT fails the group (`#fail`) and the write is made again from `prepare`, ONE TRY A TURN
  (`#again` hands src/commit.js a `turn`: `judgeConflict` in it, `againAfter` — reread, pause — outside), behind the
  writes asked before it of its records (`#lanes`; a transaction waits for none) — a transaction's `fn` runs again, so a caller of `transact` keeps what it counts inside `fn`
  (`Collection#bulk`, `migrate()`, src/mql/writes.js). How often is the application's (`triesOf`, `settleConflict`): the call's `retries`/`retryFor` over `writers`', `backoff` the pause, `onConflict` a hook (`core.hook`) — a write method hands its options on through `triesIn` (src/args.js), never `{ actor }` alone. A peer's page lands after its group (`#persistBatch` → `#refold`, a `conflictPause` between rounds) and is marked applied by the path that landed it, never by `#landed` (a group that staged nothing); a group's staged set is keyed by the group's own entries (`#staging`, a WeakMap), so the next group at the seqs a failed one gave back never takes its set; `#reread` leaves an entry `held`, and a batch whose landing failed is landed again by the instance itself (`#heldBatches`: in the background after a pause that grows, or at once where a local write's conflict names one of its records — `#rereadConflict`). A conflict's reread is STRICT (`#rereadStrictly`: one read that fails with the medium, a holder judged an orphan only from its record as read); a reading of what the others wrote is held to the landings of this instance since it began (`EntryStore.readMark`/`landedSince`: a record read before its own write landed is never laid over it). What is REMOVED says what was judged: `foldMany` removes a tombstone's record at its `rev` (`[sid, rev]`: one another instance revived since is a conflict, left for the next sweep), `#rereadConflict` an orphan reservation from the holder it judged (`[entity, key, value, sid]`). No catalog saved — but where the engine lands the catalog's rows with a set (`capabilities.catalogRows`: `#isCarryingRows`) every set EntryStore builds carries its records' rows (`Catalog.staged`, stamped `h` by the row's COLLECTION: its definition and the schema version) and an open takes them a page at a time (`#loadShared`: `catalog.rows({ after, limit })`, `adoptShared` — a row of a collection this build defines none of taken as it is, its fields and text left out — the sids listed, a record with no row of this definition read, and its row laid at its rev by the maintenance leader alone: `#saveDerivedRows`); tags, `drop()` refused. One writer and several never share a database: `#markMany` leaves `writers.json` in the ROOT (through `#slotHandle`, not the slot's view) and `#refuseBesideOne` reads one writer's lock before the mark and again with the slot held; `#init` asks `#refuseBesideMany` BEFORE its lock (an engine's lease taken is what fences every slot) and again under it — a default open is ALX_ERR_MANY_WRITERS, `writers: 'one'` by name (`isGiven`) takes the mark off while `heldSlots` is empty. What is the DATABASE's lives in the root through `#rootDb()` — the name, the mark, each slot's origin (`#joinSlots`: `slot.<name>.json`) — and a sibling slot's origin is OWN in `admit` (`core.siblings`, read again by `core.learnOrigins` for a page naming an origin never met): a duplicate, never applied or logged by another slot. Over a shared log the maintenance leader relays what a slot no instance holds wrote and never appended (`#relayStranded`: as it comes to lead and every `writers.relay` ms, each such slot held `'fail'` for the while, its log opened read-only, `SharedHub.relayOf` appending its tail under the slot's node and moving that slot's watermark): its own hub was the only way there, and a process gone before it appended left the tail out until a pod came back under the SAME name. A follower of them holds no slot (`#isManyFollower`: `readOnly` beside `writers: 'many'`, or the mark `#init` finds; `#readsShared` reads as they do), keeps no chain and writes nothing.
- **A database is called by its name, and held in its process.** `#loadName` reads the root's `name.json` BEFORE
  the api plugins set up (`syncom.db`, a log record's `db`), refuses another (`ALX_ERR_NAME_MISMATCH`); coordination
  stays by `path`. `#checkDuplicate` (src/registry.js) meets a second writer of this process before its engine opens:
  refused under `'fail'`, waited for under `'wait'`, closed under `closeDuplicates`.
- **`_id` is the medium's, local and read-only.** Engines answer it on a read and `write()`'s `{ assigned }`
  (src/engine.js); `EntryStore.localIdOf` (entry, cache, catalog row) feeds a write row and the row, and a record `load` read and found absent is said `fresh` on its row (`#absent`, one writer's: the engine looks for no `_id` to keep); the cursor lays it
  after `sid`, the catalog answers `{ _id }`/`$in` by `sidOf`. It is no FIELD, by one rule (`isField`, src/paths.js: a path that is not `_id` nor under it): locally `localIdRule` (src/commit.js) drops it from a whole record and a tombstone and refuses every other op that names it — a set's fields, an unset's names, the `key` of any kind's op — as `fieldName` (src/args.js) does at the method's door; from a peer src/ops.js admits a field by `isField` alone (a write lands without it, a kind's op on it is malformed, `normalizeMeta` drops it from every map, so a joined record's data never carries it);
  `get()` leaves it out (connectors and attachments read it).
- **The engine is injected.** `createDatabase({ engine })` is the medium of every byte (src/engine.js: stores `kv`, `records`,
  `pieces`, `copies`, `log`, `write(batch)`, `uniques` where `capabilities.uniques`); `createDatabase({ fsi })` is `filesEngine(fsi)` (never in a browser, where the core has no engine of its own: src/fs/CLAUDE.md). `#init` opens the engine BEFORE
  the lock — a key of the root namespace, or the engine's own lease where `capabilities.lock` is `'native'` (lost, the
  database is read-only: `ALX_ERR_LEASE_LOST` once, `ALX_ERR_READ_ONLY` after); `#open` hands plugins `ctx.db` beside `ctx.fsi` (`null` under
  a native engine), the log its `store`, `EntryStore` the database, a catalog a `kvNamespace`; the registry and a branch
  reach it through `storage[DB]`. A new `fsi.`/`engine.` call on a module-level default is a bug. A batch of records is
  ONE write set (`EntryStore.writeMany`), atomic where the engine has transactions — the chain's block and tail ride in
  it as kv puts, the pieces a record drops with its row, the tags' copies ahead of the records; a lost lease swaps the stores and the log's medium for the read-only ones
  (`OpLog.readOnly`) and every landing after it is held; a follower opens only over a `shared` engine, never dials and hosts over a shared log alone (`sync.sharedLog`, src/hubs/shared.js: its feed from the log, its pushes forwarded to the inbox, a peer's upload kept in the engine's blobs store) (`chain.block(data)` → `{ hash, puts }`, then `chain.committed(hash)`); `addBlock` is for a chain of its own.
- **Hooks run inside the operation; events never do.** `src/hooks.js` (it
  requires errors.js only — it ships to the browser) is the whole mechanism. Database hooks
  go through `#hook()` inside the mutation queue, and `#run` refuses a write
  while one is running — a write from a hook would wait for the hook that
  waits for it. Hook calls live in `src/commit.js`, `src/replication/join.js`
  (`core.hook`), `get`, `src/replication/apply.js`, `#connect`, `#bootstrap` and `#outgoing` only; the hook on the ops that
  leave for a peer (`beforeSend`, src/sync/manager.js) never withholds one — a missing op is a gap that stops that
  stream — it sends a withheld copy (slot 20 `2`), and the host's `authorizeWrite` refuses the same way; scopes are
  the per-peer filter. Only the hooks that run inside the
  mutation queue go through `#hook` (`core.hook`) and its `#inHook` guard;
  `beforeRead`/`afterRead` call `runHook` directly — a write from a read hook
  queues. A collection's events (`Collection#hear`, fed by `Catalog.subscribe` inside the landing) are queued
  there and told on a microtask after it — the row in the catalog, the landing never held by a listener. A
  plugin's own write (a local document) asks the seam's `guard(what)` first: ALX_ERR_CLOSED, or ALX_ERR_READ_ONLY as `#run` refuses
  one. Every event leaves through `notify()` (a path module's through `core.emit`, which is it):
  never `await this.emit(...)`, never emit `error` any other way (the Emitter
  throws on an unheard `error`, and that throw used to fail a push before the
  vector moved). A remote op a `beforeApply` skipped is still appended, with
  `skipped: true` on its log entry — that flag is what keeps `#replayTail`
  from applying it on reopen; do not strip it.
