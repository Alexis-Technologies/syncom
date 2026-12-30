---
title: API reference
description: Every export of syncom and its subpaths with its signature, options, events and error codes, the specification the guide links into.
---

# API reference

Everything below is exported from the package root — the core: records with
registers, counters and sets, the log, the write paths, queries, versions and
sync — except the subpaths. The kinds beyond those are plugins:
[`@alexify/syncom/text`](#text-subpath) (lists and texts) and
[`@alexify/syncom/tree`](#tree-subpath), registered with `createDatabase({ plugins })`;
[`@alexify/syncom/all`](#all-subpath) is the core with every shipped plugin
registered — the API as one import (see [Entry points](./entry-points)).
The other subpaths: the
wrpc adapter, [`@alexify/syncom/wrpc`](#wrpc-adapter), the smart contracts,
[`@alexify/syncom/contracts`](#contracts-subpath), the IndexedDB backend,
[`@alexify/syncom/idb`](#engines-and-backends) (`createIdbFsi`, `idbEngine`), the SQLite engine,
[`@alexify/syncom/sqlite`](#engines-and-backends) (`sqliteEngine`, Node only), the MongoDB engine,
[`@alexify/syncom/mongodb`](#engines-and-backends) (`mongoEngine`, Node only), the text index,
[`@alexify/syncom/search`](#search-subpath) (`createSearch`), fractional indexes,
[`@alexify/syncom/order`](#order-subpath), the undo stack,
[`@alexify/syncom/undo`](#undo-subpath) (`createUndo`), and branches,
[`@alexify/syncom/branch`](#branch-subpath). The browser build exports
the same names — see [Entry points](./entry-points#the-browser-build) for the five signatures that
differ.

```js
const syncom = require('@alexify/syncom');
```

## Database

### `createDatabase(options?)`

Returns `Promise<Database>` — typed by the options: a collection per entity
of `schema`, its records typed by the entity's Standard Schema or by
`Schema<Shapes>` (see [TypeScript](../guide/typescript)), and the methods of
every plugin in `plugins`, all inferred. Takes an options object only — `createDatabase('./dir')` is a
`TypeError`, as is any option of the wrong shape, thrown by `createDatabase()` itself before anything is
opened. The guide is [Database](../guide/database).

#### `createDatabase()` options

| Option | Default | Meaning |
| --- | --- | --- |
| `path` | `'syncom'` | Directory (or OPFS path) holding the identity, keys, chain, data, log and peers; under another engine, the name the engine keys the database by |
| `name` | its `path` | What the database is called: in every log record (`db`), the `lease` event and the shared facade's events, the spans and metrics (`syncom.db`), the messages of its errors and `stats().name`; 1 to 128 characters, no control character. Kept with the database at its first open (`name.json` of its root namespace): an open that names another is `ALX_ERR_NAME_MISMATCH`, one that names none takes it, a follower reads its writer's. The `path` when that is absent. A branch is `<parent's name>:<path>` unless named |
| `closeDuplicates` | `false` | A writer of this process already open at the same `path` over the same engine (or backend) is closed before this one opens — a module a dev server reloads. Without it a second writer is `ALX_ERR_LOCKED` at once under `lock: 'fail'`, before its engine opens, and waits for the first under `'wait'`; a follower and `lock: false` are never counted |
| `engine` | the files engine over `fsi`; none in a browser, where the core asks for one (`/all` opens over OPFS) | The storage engine every byte goes through — `isEngine`; `filesEngine(fsi)` is what `fsi` builds; an engine and a backend together are a `TypeError` (see [Engines and backends](#engines-and-backends)) |
| `fsi` | `node:fs` / OPFS | The backend of the files engine — any object with `read`, `write`, `exists`, `remove`, `list` (see [Engines and backends](#engines-and-backends)) |
| `durable` | `false` | fsync after every write, where the backend can (`node:fs`); a backend without `sync` logs at debug and is as durable as it is; OPFS and memory are as durable as they are |
| `defer` | `16` | Record files may lag the log by this many ms (a non-negative integer; `0` lands every write at once) — the writes of one record within the window coalesce into one file and one block, what typing into a text or a list wants; a flush that took longer than the window makes the next window as long as it took; `flush()`, `tag()` and `close()` land them first, and a crash replays the batch at the next open |
| `lock` | `'fail'` | One instance per path: `'fail'` rejects a second `createDatabase()` (`code: 'ALX_ERR_LOCKED'`), `'wait'` waits, `false` leaves it to you. Web Locks in the browser, `<path>/lock.json` elsewhere — a lease its holder beats under a key of its own (`lock.<id>.beat`) every third of `staleAfter`, stale once its process is known gone (another pid of the host, dead; this pid of an earlier start) or once it was not beaten for its holder's `staleAfter` (a terminated worker thread, a pid another process took, another host — or another container under the same host name, whose pids are its own: Linux's boot id and pid namespace are in the lock); a holder that could not beat within two thirds of it (a blocked event loop, a sleep, a clock that jumped) takes its lock again under an exclusive claim on its own incarnation (`lock.json.takeover.<id>`) while its writes wait, and loses it (`ALX_ERR_LEASE_LOST`) only where the lock or that claim is another opener's — a store that fails there is no loss: the write is refused with the store's error, the lease is `late` and asks for its lock again every `poll`. The object form is `{ mode, staleAfter, poll, timeout, signal }` (`signal` cuts a wait short: the open rejects with its reason): `staleAfter` 30 s, the lease's length (the lock key's, or an engine's — MongoDB's), `poll` 100 ms, `timeout` (how long `'wait'` waits before `ALX_ERR_LOCKED`, Web Locks included) 60 seconds, `Infinity` for good. `staleAfter` and `poll` are timers' periods — the lease beats every third of the one, a waiter asks again every other — so each is a number a timer takes: `staleAfter` 30 to 2 147 483 647 ms, `poll` 1 to 2 147 483 647 (a `TypeError` otherwise: `Infinity` or half a millisecond once beat the lock every millisecond). A lock file needs a backend with an exclusive `create`: one without (the IndexedDB file store outside a browser, an fsi of your own) is `ALX_ERR_LOCK_UNSUPPORTED` — two openers could each write the lock and both hold it — and `lock: false` opens it without one. A stale lock is taken over by one opener at a time, under the claim on the incarnation it read |
| `readOnly` | `false` | A follower: reads what another instance writes through the same engine (`engine`) and writes nothing — no lock, no replay, no catalog save; every write rejects with `code: 'ALX_ERR_READ_ONLY'` (a [named lock](#locks-subpath) it takes is the medium's, not a write). Only an engine several instances may open at once takes one (`capabilities.shared`: memory, IndexedDB, MongoDB); the files engine and SQLite refuse it with a `TypeError`. Its log and vector are as of its open: it never dials (`sync.connect` is a `TypeError`) and hosts over a shared log alone — its hello answers the vector as the log moved it, its feed comes from the log, a push is forwarded to the log's inbox for the writer to land — without one `sync.unit()` rejects with `ALX_ERR_READ_ONLY`, `reason: 'hosting'`. Over an engine with a change stream (IndexedDB, MongoDB) a record the writer lands is read again, a live `Document` of it refreshed, its watchers woken — subscribed before the load, so nothing landed while it opens is missed; a stream that ends is `error` `ALX_ERR_FOLLOW_LOST` once, then subscribed again and every record read again. Over a database several instances write (`writers: 'many'` given, or the database's mark) it is their follower — over any engine they share (`capabilities.concurrent`: SQLite too): it holds no slot and takes no place in the pool, reads the catalog's rows the engine keeps (or every record), hears what each slot lands, writes nothing — no node, no name, no keys (a pair a plugin needs is made in memory), no chain (`validate()` is `ALX_ERR_NO_CHAIN`) — and refuses a push as a hub (`READ_ONLY`: no instance of several reads the inbox); `stats().writers` is `{ mode: 'many', slot: null, origin: null }` |
| `unique` | `'catalog'` | Who keeps a unique key's values: the catalog's map in memory, which refuses a local write of a held value (`ValidationError`, issue `code: 'unique'`) — or `'storage'`, which keeps besides it a reservation per value in the engine (`EngineDb.uniques`, [engines](./engines)): the value and the smallest sid among the records that hold it, moved at every landing in the same write set as the records (atomic where the engine has transactions). A key that comes to be checked by the storage is backfilled from the catalog at the open (or at `addCollections()`), every other holder of a value told as `conflict` with `op: null`; one that no longer is has its reservations dropped. With several writers (`writers: 'many'`) every instance has a schema of its own while a deploy rolls, so an open only ADDS keys — the reservations of a key another instance checks are kept by an instance whose schema does not name it, one instance at a time backfills — and a key is dropped by the instance that holds the maintenance alone, at a change of its collections; an instance that was open before a key was added reserves nothing for it until it opens again, so a unique key is added with the fleet restarted on the new schema. A key's own `{ fields, check }` says otherwise for that key. A key checked by the storage over an engine without `capabilities.uniques` (`atRest()`) is a `TypeError` at the open |
| `writers` | `'one'` | Who writes the database: one instance (the lock, or the engine's lease) — or `'many'`, every instance, each through a SLOT of its own (`{ mode: 'many', instance, slots = 64, retries = 8, backoff = { step: 4, max: 250 }, retryFor = Infinity, onConflict, relay = 30000 }`: `instance`'s slot, else the first free of `slots`, held by the named lock `@slot.<name>` — every slot held is `ALX_ERR_LOCKED`, waited for under `lock: 'wait'`): its own node (identity, origin, op log, chain index) over the records every instance shares. A local write lands with its log group in ONE transaction, each record at the `rev` it was read at; where another instance moved one first the transaction lands nothing, the records are read again and the write is made again from its prepare (`expect`, `swap`, an insert's absence, the validator and the unique keys decided again), with a growing pause, `retries` times, then `ALX_ERR_WRITE_CONFLICT` (`sid`, `attempts`); a transaction's `fn` runs again the same way. One try a turn of the instance's queue: the reread and the pause are outside it, so the writes of other records land meanwhile, and a write of the same record asked after one that conflicted waits for it (a transaction's records once a try of it conflicted; a transaction waits for none). How it is made again is the application's to say: `retries` the tries of one write, the first included (a positive integer; `1` never again); `backoff` the pause before a try, a random wait of up to `step` ms doubled at every try and `max` ms at most (each 0 to 2³¹ − 1, `step` no more than `max`; `{ step: 0, max: 0 }` no pause); `retryFor` a time in ms no try starts past (positive, `Infinity` no bound) — whichever of the tries and the time comes first gives the write up; `onConflict({ kind, sid, sids, uniques, attempt, elapsed })` asked before each new try of a local write (`kind: 'write'`) or transaction (`'transact'`), never past the tries or the time: `false` gives the write up there, anything else lets it go on; it runs as a hook, inside the operation — a throw is the write's `ALX_ERR_HOOK_FAILED` (`hook: 'onConflict'`), a write to the database from it is `ALX_ERR_IN_HOOK`. A call says its own `retries` and `retryFor` over the database's: every write method in its options, `transact()` for its `fn` (a write made through `tx` is the transaction's), the driver syntax's methods in theirs; a wrong one is a `TypeError` before the first try. A peer's page is landed again by `retries`, `backoff` and `retryFor` alone. A peer's page lands after its log entries, its records applied again over what another instance moved. The others' writes are heard through the engine's change stream. Needs an engine with `capabilities.concurrent` (MongoDB with `transactions` and `changes`, SQLite, IndexedDB with a `channel`; a `TypeError` otherwise); every write lands at once (`defer` other than 0 is a `TypeError`), every unique key is checked by the storage (`unique: 'catalog'` is a `TypeError`, and so is a key's own `check: 'catalog'`, at the open and at `addCollections()`: each instance has a catalog of its own), a slot is held by a lock whatever is asked (`lock: false` and `closeDuplicates` are `TypeError`s; `lock.signal` cuts a wait for a slot short as it cuts one for the lock), `{ mode: 'one' }` takes no option of several writers (`instance`, `slots`, `retries`, `backoff`, `retryFor`, `onConflict`: a `TypeError`), a follower holds no slot (the `readOnly` row), and refused are `tag()`, a database with tags, `drop()`, `branch()`, `openShared()`, `replicate()`, and `sync.unit()` and `createPipeline()` without a `sync.sharedLog` (`ALX_ERR_MANY_WRITERS`: an instance's own log holds its slot's ops alone, so every instance hosts over the log they share and a pipeline reads its turns from it); a dump is imported as any other write, and `rotateAtRest()` has nothing to rotate (a database sealed at rest is one writer's: `capabilities.concurrent` is false over the at-rest engine). Each instance builds its catalog from the records at its open and saves none — over an engine that lands the catalog's rows with a set (`capabilities.catalogRows`), from the rows of the collections it defines as the rows say they were derived (a row is stamped by its collection's definition and the schema version) and of those it defines none of; a row of another definition is read again from its record, and laid in the engine by the maintenance leader alone. One writer and several never write one database at once: the first `'many'` open marks it (`writers.json` of its root namespace) and is refused while one writer holds it (`ALX_ERR_LOCKED`); from then on an open without `writers: 'many'` is refused (`ALX_ERR_MANY_WRITERS`, `details.feature: 'one'`) before it takes the lock or the engine's lease, and `writers: 'one'` given by name makes the database one writer's again — refused while any slot is held (`ALX_ERR_LOCKED`). `stats().writers` says `{ mode, slot, origin }` |
| `mql` | — | What the driver syntax ([`@alexify/syncom/mql`](./mql#names-and-bounds), a plugin) lets a caller hand its methods: `{ regex, limits: { stageRows, pattern, batch } }`. `regex: false` refuses a pattern (a `RegExp`, a `$regex`) anywhere in a filter, an update, a projection or a pipeline; a limit lowers a bound of the zone's — the rows of a pipeline's stage (100 000), a pattern's length (1 000), the documents of one `insertMany()` or `bulkWrite()` (none). Nothing narrowed by default; a setting that widens, or of another shape, is an `ArgumentError` at the open |
| `cache` | `{ max: 5000 }` | How many entries stay in memory, the oldest evicted first; a live `Document` pins its own |
| `integrity` | `'verify'` | `'lazy'` trusts a record file on the cold read instead of re-verifying it against its block — the choice for a browser rebuilding a large catalog |
| `chain` | `true` | `false` keeps no [chain](../guide/chain) — a hub that only replicates has nothing to audit; two file writes less per record, reads lazy, `validate()` rejects with `code: 'ALX_ERR_NO_CHAIN'`; `true` without the `chain` plugin is `ALX_ERR_PLUGIN_MISSING` |
| `catalog` | `{ flushEvery: 64 }` | The fewest changes between two saves of the record catalog; a large catalog is saved every sixteenth of its size, never more than half the log's retention apart, and the log catches up the rest |
| `actor` | — | Who writes — stamped on every op as `actor`: a string, or a function asked per write (see [The operation log](../guide/operation-log#what-an-op-is)) |
| `schema` | — | Entity definitions: collections, their validators, indexes and sids; `version`, `snapshot`, `migrations`, `ahead`, `lens` — the `schema` plugin's (see [Schema (subpath)](#schema-subpath)) |
| `validator` | — | Compiles entity schemas that are plain objects without `~standard`: `{ compile(schema, { entity }) }`, an Ajv instance as it is |
| `search` | — | The text index behind `$text`, asked once per entity with `search` fields — `createSearch()` from `@alexify/syncom/search` (see [Full-text search](../guide/fulltext-search)) |
| `getSid` | `crypto.randomUUID()` | Sid generator for `insert()`; sync or async, no arguments; must mint a valid sid — letters, digits, `.`, `_`, `-`, `@`, not starting with a dot, 128 characters at most — or `insert()` rejects with `ALX_ERR_INVALID_SID`; not a function is a `TypeError` |
| `logger` | the console, `warn` and `error` alone | A Console- or pino-shaped logger, which hears every level it has, or `false` (`null` too) for silence. One rule wherever syncom takes a logger: `serveEngine()`, `copyEngine()`, `rotateAtRest()`, `dropDatabase()`, `migrateStorage({ mode: 'copy' })`, `mongoSharedLog()` and an `OpLog` opened by hand |
| `encrypted` | `false` | Encrypt every record at rest by default (the records then stay local); a per-call `{ encrypted }` still overrides; without the `encryption` plugin `ALX_ERR_PLUGIN_MISSING` |
| `sync` | — | Replication: `connect`, `scope`, `retention`, `pendingMax`, `signatures`, `maxSkew`, … — see [Sync options](#sync-options) |
| `hooks` | — | `beforeWrite`, `afterWrite`, `beforeRead`, `afterRead`, `beforeApply`, `afterApply` — see [Database hooks](./events#database-hooks) |
| `telemetry` | — | Injected OpenTelemetry: `{ api }` or `{ tracer, meter }`, bare or as wrpc’s `createTelemetry()` answers them — see [Telemetry](../guide/telemetry) and the [telemetry reference](./telemetry) |
| `maxListeners` | `100` | Listeners per event on the storage and its sync manager; one more throws |
| `plugins` | `[]` | The plugins this database runs with, registered for it alone — `text`, `tree`, `signing`, `chain`, `encryption`, `sync`, `schema`, `telemetry`, `query`, `versions`, `local`, `locks`, `mql`, `attachments(…)` from their subpaths, or your own; `/all` puts every shipped one ahead of them (see [Plugins](#plugins) and [Entry points](./entry-points)) |

### `Database`

`await new Database(options)` — `createDatabase()` is the shorthand. Extends `Emitter`.
The list, text and tree methods below (`splice` … `treeRemove`, `spans`,
`cursor`, `index`) are the `text` and `tree` plugins' — on a storage opened
without the plugin they reject with a `TypeError` `code: 'ALX_ERR_PLUGIN_MISSING'`
naming the subpath; `@alexify/syncom/all` has both.

| Method | Returns | Notes |
| --- | --- | --- |
| `insert(data, options?)` | `Promise<string>` | Generates a sid via `getSid` (a UUID by default) and writes; rejects with `code: 'ALX_ERR_INVALID_SID'` when the generator mints one that is not a [valid sid](../guide/database#use-your-own-ids) |
| `collections` | `Readonly<Record<string, Collection>>` | The collections by name, one frozen object — another after `addCollections()`/`removeCollection()`; `db.<Name>` is the same collection |
| `addCollections(definitions)` | `Promise<void>` | Defines collections after the open — each as an entity of `createDatabase({ schema })` would be: its validator (the `schema` plugin's), indexes, unique keys and search fields in force at once; the records of its type the catalog holds are indexed from the records, 500 a page inside the queue, behind the landings. Nothing of it is persisted: a reopen under fewer definitions rebuilds the catalog. A name the database answers to, or a definition the schema refuses, is a `TypeError` before anything is applied |
| `removeCollection(name)` | `void` | Forgets the definition and `db.<name>`; the records stay (`collection.remove()` deletes them) |
| `locks` | `Locks` | The named locks of this database over its medium: `request(name, [options], fn)` holds a name among every instance over the medium while `fn` runs, `query()` says what this instance holds and waits for — the `locks` plugin's (`ALX_ERR_PLUGIN_MISSING` without it); see [Locks (subpath)](#locks-subpath). `close()` refuses what waits and lets go of what is held (`ALX_ERR_CLOSED`) before the engine closes |
| `maintenance` | `Maintenance` | Where what writes for the database as a whole runs — `{ db, isLeader(), live(make) }`, the shape of a shared database's leader, given as the `leader` of `cleanup()` and `createPipeline()`: this instance with one writer; with `writers: 'many'` the holder of the named lock `@maintenance`, asked for in the background from the first `live()` on (a failed ask is `maintenance.ask.failed` and tried again a second later; while another instance leads, asked twice as far apart each time up to twenty `lock.poll`s — 2 s by default — so the maintenance changes hands within that of a leader's close, and within the lease, `lock.staleAfter`, of its crash), every live thing made again at every change of it. Under several writers `cleanup()` and `createPipeline()` without a `leader` are a `TypeError`, `replicate()` is `ALX_ERR_MANY_WRITERS` |
| `localIdOf(sid)` | `string \| number \| undefined` | The record's `_id`: its storage's own id of the record's document — MongoDB's ObjectId as 24 hex, another engine's positive integer (SQLite's rowid, a counter) — never replicated, never in an op, a snapshot or a dump; `undefined` where the engine keeps none or the record has not landed yet (a row read or watched before the landing keeps none until the record changes). A cursor's rows carry it as `_id` (queryable, sortable: `select({ _id })`, `order('_id')`, `index: ['_id']`), and so does a `Document` (`doc._id`); `get()` does not. Read-only: a whole record written (`set`, `insert`, `upsert`) leaves an `_id` key out, a field write, an operator or an unset naming it (or a path under it) is an `ArgumentError` |
| `get(sid, { at }?)` | `Promise<R \| null>` (`get<Post>(sid)`; `RecordData` by default) | `null` when absent or deleted; verifies against the chain; a copy — editing it changes nothing. With `at` (the `versions` plugin's) — an event id, a stamp (a number or a `Date`), `{ vector }` or `{ tag }` — the record at that version, folded from the log, or a tag's copy (see [Versions and history](../guide/versions)); rejects with `ALX_ERR_HISTORY_GONE` when the log cannot give it exactly, `ALX_ERR_INVALID_VERSION` for a malformed `at` or a seq not reached, `ALX_ERR_TAG_NOT_FOUND` for a tag this node has not, `ALX_ERR_ENCRYPTED` for an encrypted record (at a tag one reads as its data) |
| `tag(name)` | `Promise<Tag>` | Names the storage as it is now — `{ name, eventId, seq, ts, vector, createdAt }`, kept on this node as the catalog of the moment plus a copy of each record's file taken before its first change after the tag (see [Tags](./versions#tags)); `name` is of the sid form (a `TypeError` otherwise); deferred files land first. Rejects with `ALX_ERR_TAG_EXISTS`, `ALX_ERR_UNPERSISTED` while a record's file lags the log after a failed write, `ALX_ERR_CORRUPT` while `tags.json` is unreadable; the `versions` plugin's (`ALX_ERR_PLUGIN_MISSING` without it) |
| `untag(name)` | `Promise<void>` | Drops a tag; the copies the next older tag needs move there; rejects with `ALX_ERR_TAG_NOT_FOUND`; the `versions` plugin's (`ALX_ERR_PLUGIN_MISSING` without it) |
| `tags()` | `Tag[]` | The tags, oldest first — from memory; the `versions` plugin's (`ALX_ERR_PLUGIN_MISSING` without it) |
| `at(name)` | `TagView` | The storage at a tag: its fields plus `get(sid)` (the record as it was, through the lens and the read hooks with `at: { tag }`; `null` when it was not there), `has(sid)` and `list()` (every live sid then; promises — the tag's catalog is read at the view's first read), `collection(entity)` (`name`, `select()`, `count()`, `get()` as it was — `watch()` throws, no `$text`; an entity the schema has not is a `TypeError`) and `snapshot(options)` (pages like `snapshot()`, at the tag's position); throws `ALX_ERR_TAG_NOT_FOUND`; the `versions` plugin's (`ALX_ERR_PLUGIN_MISSING` without it) |
| `atVersion(at)` | `VersionView \| TagView` | The storage at any version the log can still give exactly — an event id, a stamp, `{ vector }` (or `{ tag }`: the tag's view): `eventId`, `vector` (the ops within it, per stream), `ts`, `get(sid)`, `has(sid)`, `list()` and `snapshot(options)` — the pages another storage joins to stand there, what `branch(parent, { from: { at } })` forks from; a record compacted past the version, or a stream cut by compaction with nothing of it inside, is `ALX_ERR_HISTORY_GONE` (never under `retention: 'all'`); the `versions` plugin's |
| `diff(sid, from?, to?)` | `Promise<Patch[]>` | The patches that turn the record at `from` into the record at `to` (the present when omitted), per field by kind — see [Patches](./versions#patches); raw, through the lens, no read hooks; a text's marks are not diffed; rejects as `get(sid, { at })` would, `ALX_ERR_ENCRYPTED` for an encrypted record; the `versions` plugin's (`ALX_ERR_PLUGIN_MISSING` without it) |
| `applyPatches(sid, patches, { actor, source, message }?)` | `Promise<number>` | Realizes patches as ops of this node's own, as one [transaction](../guide/database#make-several-writes-atomic) (`put`, `unset`, `write`, `inc`, `add`, `remove` with `elements` — `own: true` for this node's adds alone — or exact `removals`, `splice` (with `vals`), `setAt`, `mark`, `treeMove`, `treeRemove`, `delete`, `purge`); `source` rides on the `commit` events, `message` on every op; resolves to how many ops. A patch is checked as the method of its name checks its arguments — the wrong shape is a `TypeError` with nothing minted — and every patch is first resolved and applied over a scratch record, so an index out of range, a kind clash, a cycle or a type change refuses the whole batch with nothing written; a hook or a validator that throws on a later op leaves nothing written either |
| `transact(fn, { actor, source, message, retries, retryFor }?)` | `Promise<T>` | Runs `fn(tx)` as one transaction: every write made through `tx` — the write API less `purge()`, the plugins' methods included, plus `get(sid)`/`has(sid)` reading the records as the transaction left them (through the lens, without the read hooks) — is one op, prepared in one turn of the mutation queue with the hooks, the validator and the unique keys of each, and appended with the others as one group once `fn` returns: all durable or none, one chain block, each record's file written once, the `commit` events after, in order. `message` (at most 1 024 characters) rides on every op — signed, logged, relayed, listed by `history()` — and `source` on their `commit` events. A throw from `fn`, or a write refused (`ALX_ERR_OUT_OF_RANGE`, `ALX_ERR_FIELD_KIND`, a validator…), leaves nothing appended and rejects with the error; an encrypted write inside is `ALX_ERR_ENCRYPTED`, `tx.purge()` a `TypeError`. Under several writers (`writers: 'many'`) another instance's write to one of its records makes the transaction land nothing and runs `fn` again over the records as they are now, up to `retries` times and for `retryFor` ms at most — the call's own where it names them, the database's (`writers`) otherwise; `retries: 1` runs `fn` once and rejects with `ALX_ERR_WRITE_CONFLICT` at a conflict: what `fn` counts or collects is kept inside it, or a try that did not land counts too (`modify()`'s `fn` the same). Resolves to what `fn` returned once the transaction has landed |
| `restore(sid, at, { actor, source, message }?)` | `Promise<number>` | Makes the record read as it did at `at` (required) with new ops that lead back — `diff(sid, undefined, at)` applied; rejects as `diff()` would; lands whole or not at all (see `applyPatches`); the `versions` plugin's (`ALX_ERR_PLUGIN_MISSING` without it) |
| `compact(sid, { actor, source, message }?)` | `Promise<number>` | Rewrites the record as the ops its reading takes today — a `write` of the registers, then one op per field of another kind: an `inc`, an `add`, one `splice` (a text or a list becomes one run), one `tree` move per node — so what lies under it goes by the reset rule here and on every peer, and `get()` and `spans()` read the same: a text's marks are laid again in the order they were made, with their expand rules, and a list or text over 1 048 576 elements is made again in several runs. It names every element anew, so the cursors into its lists and texts read `null` after, and a stacking mark has a new id; a list, text, set or tree that reads empty is left out. A peer's op stamped before the rewrite and arriving after it is dropped, as with any whole-record write. Resolves to how many ops; `0` for a record that is not there; `ALX_ERR_ENCRYPTED` for an encrypted one |
| `history(sid, { limit = 50, before }?)` | `Promise<{ versions, complete, exact }>` | The record's past, newest first: `{ eventId, seq, ts, origin, actor, message, type, fields, data, scrubbed? }` per op this node applied, `data` the record after it through the lens and `afterRead` — run for the versions handed out alone; `limit` a positive integer or `Infinity`; `before` (an event id of this log — `ALX_ERR_HISTORY_GONE` `epoch` for another incarnation's) pages back to the versions older than it; `complete` when the page reaches the first op the node applied and nothing was dropped, `exact` when the versions are what the node held; rejects with `ALX_ERR_ENCRYPTED` for an encrypted record; the `versions` plugin's (`ALX_ERR_PLUGIN_MISSING` without it) |
| `lastEditorOf(sid, field)` | `Promise<{ origin, ts } \| null>` | Who last wrote `field` — the node and the stamp of a register's value, a counter's newest increment, a list's, text's or tree's newest run, mark or move — from the record's metadata; `null` for a set (its slots carry counts, no stamps), a field the record has not, a record that is not there. `origin` is a node id, not a user: `actor` on the ops is the application's word |
| `editorsOf(sid)` | `Promise<string[]>` | Every node that wrote something the record still carries — its registers' writers, its counters' contributors, the adders of its sets' live elements, the writers of every run, mark and value of its lists and texts, the movers of its trees — sorted; `[]` for a record that is not there |
| `has(sid)` | `Promise<boolean>` | `false` for a tombstone |
| `list()` | `Promise<string[]>` | Every live sid, sorted — from the catalog, no I/O |
| `check(entity, data)` | `Promise<unknown>` | Runs the entity's validator as a write would and returns its value; rejects with `ValidationError`; writes nothing. The `schema` plugin's: `ALX_ERR_PLUGIN_MISSING` without it, as is `migrate()` |
| `migrate({ entities, batch = 100, actor }?)` | `Promise<{ migrated, counters, sets, lists, texts, trees }>` | Moves records of an older schema version to this one through the lens, each in a transaction of its own: one `version` op carrying what the lens changed — the names it removed, the registers it wrote — and nothing of what it left as it read (a text keeps its runs and marks, a counter its slots); a counter, a set, a list, a text or a tree the lens renamed or rewrote is laid again after it — what a local write of a field to such a record does to it first. Resolves to the records migrated and, per kind, the fields laid again; idempotent; `actor` rides on the ops it writes; a `TypeError` without `createDatabase({ schema })` (see [Versions and the lens](#versions-and-the-lens) and [Schema migration](../guide/migration-schema)) |
| `set(sid, data, options?)` | `Promise<void>` | Replaces the record (a `write` op); keeps `$type` — data naming another is a `TypeError` with `code: 'ALX_ERR_TYPE_IMMUTABLE'`; rejects with `ALX_ERR_FIELD_KIND` for a field held by another kind than a register. Every writer rejects an invalid sid with `TypeError` `code: 'ALX_ERR_INVALID_SID'` |
| `update(sid, delta, { actor, ifMatch }?)` | `Promise<void>` (`Promise<boolean>` with `ifMatch`) | Sets the listed fields (a `set` op) — a key may be a path (`'profile/city'`, see [Paths](../guide/fields#edit-part-of-an-object)) — or, written in operators (`$set`, `$unset`, `$inc`, `$addToSet`, `$pull`, `$push`, `$pop`, `$min`, `$max`, `$rename`; every key one, or none: mixed is a `TypeError`), the ops each one means by the kind of its field, decided inside the queue and written as one transaction (see [Update operators](../guide/fields#update-operators-pick-the-kind-for-you)); with `ifMatch` (a Mango query, the `query` plugin's — `ALX_ERR_PLUGIN_MISSING` without it) the write is made only where the record matches it, inside the queue, and resolves to whether it was. Rejects with `ALX_ERR_NOT_FOUND` when absent, `ALX_ERR_FIELD_KIND` on a counter, set, list, text or tree field, or under a prefix one holds — an operator on a field of another kind the same (`$inc` on a register, `$addToSet` on a counter), nothing of the update written |
| `unset(sid, fields, { actor }?)` | `Promise<void>` | Removes fields of any kind — one name or an array of them (an `unset` op: the fields' own reset, which an older concurrent write of them loses to and a newer one makes them again); a field the record does not hold is no op, so an absent record is too, and a deleted one is `ALX_ERR_NOT_FOUND`; also on a collection and a `Document` |
| `inc(sid, key, value = 1, { actor }?)` | `Promise<void>` | Adds to a counter field (an `inc` op); creates the field and the record when absent; `ALX_ERR_NOT_FOUND` on a deleted record (a field op never brings one back: delete wins), `ALX_ERR_FIELD_KIND` on a field of any other kind |
| `add(sid, key, elements, { actor }?)` | `Promise<void>` | Adds JSON values to a set field (an `add` op); creates the field and the record when absent; `ALX_ERR_NOT_FOUND` on a deleted record, `ALX_ERR_FIELD_KIND` on a field of any other kind |
| `remove(sid, key, elements, { actor }?)` | `Promise<void>` | Removes from a set field the elements this node has seen added (a `remove` op; none seen: no op); `ALX_ERR_NOT_FOUND` on a deleted record, `ALX_ERR_FIELD_KIND` on a field of any other kind |
| `elementAt(sid, key, index)` | `Promise<string \| null>` | The name of the element at `index` of list field `key` — what a path under it is spelled with (`items/<name>/body`, see [Children of elements and nodes](./text#children-of-elements-and-nodes)); `null` out of range or when the field is not a list; the `text` plugin's |
| `elements(sid, key)` | `Promise<string[]>` | The names of the elements of list field `key`, in order; `[]` when the field is not a list; the `text` plugin's |
| `splice(sid, key, index, count = 0, content?, { actor }?)` | `Promise<void>` | Removes `count` elements at `index` of a list or text field and inserts `content` there (a `splice` op) — an array for a list, a string for a text; the first write decides the kind (see [Lists, text and trees](../guide/lists)). Creates the field and the record when absent, `ALX_ERR_NOT_FOUND` on a deleted one — as every list, text and tree method is (delete wins); rejects with `ALX_ERR_OUT_OF_RANGE` past the length, `ALX_ERR_FIELD_KIND` on a register, counter, set or tree field, for a string on a list or an array on a text, or past a bound of the field |
| `push(sid, key, content, { actor }?)` | `Promise<void>` | Appends to a list or text field — a `splice` at the end |
| `updateText(sid, key, text, { actor }?)` | `Promise<number>` | Makes a text field read as `text`: diffed against the field inside the mutation queue (Myers, UTF-16 units), one `splice` per hunk, last first, in one turn of the queue; resolves to the number of ops. A difference deeper than a thousand edit steps is one op replacing the middle |
| `setAt(sid, key, index, value, { actor }?)` | `Promise<void>` | Replaces the element at `index` of a list field (an `assign` op) — a register per element that follows it through a concurrent move; on a text, the marker of the embed slot at `index` (`{ type, parents, attrs, isEmbed }`, or `null`; `ALX_ERR_NOT_FOUND` for a slot that is no embed); rejects with `ALX_ERR_OUT_OF_RANGE`, `ALX_ERR_FIELD_KIND` on the other kinds |
| `move(sid, key, from, to, { actor }?)` | `Promise<void>` | Moves the element at `from` of a list field to `to`, its index once out (a `move` op); concurrent moves of one element leave it once, at the newer one's place; `from === to` is nothing; rejects with `ALX_ERR_OUT_OF_RANGE`, `ALX_ERR_FIELD_KIND` on a text and on the other kinds |
| `treeMove(sid, key, node, parent = null, { after, before, actor }?)` | `Promise<void>` | Puts `node` of a tree field under `parent` (`null`: a root) — after sibling `after`, before sibling `before`, or last (a `tree` op); creates the node, the field and the record when absent. Two nodes moving concurrently so that each would hang under the other: the older move stands, the newer is kept without effect, on every node. `parent === node` is a `TypeError`; rejects with `ALX_ERR_CYCLE` for a parent under the node, `ALX_ERR_NOT_FOUND` for a sibling not under `parent`, `ALX_ERR_OUT_OF_RANGE` for a move that would reach below the 512 levels a tree reads or a place with no room left among its neighbours; a move to where the node already is makes no op; `ALX_ERR_FIELD_KIND` on the other kinds |
| `treeRemove(sid, key, node, { actor }?)` | `Promise<void>` | Removes `node` of a tree field with everything under it — a `tree` op moving it under `$trash`; a node not known here is created there, so a concurrent creation lands removed; twice is nothing |
| `mark(sid, key, start, end, name, value, { expand, many, actor }?)` | `Promise<string \| null>` | Marks visible range `[start, end)` of a text field with `name: value` (a `mark` op); `expand` (`'after'` by default, `'before'`, `'both'`, `'none'`) says whether text typed at the edges takes the style; per name the newest mark wins; `many: true` stacks with every other of its name. Resolves to the mark's id; rejects with `ALX_ERR_OUT_OF_RANGE`, `ALX_ERR_FIELD_KIND` on a list and on the other kinds |
| `unmark(sid, key, start, end, name, { expand, actor }?)` | `Promise<void>` | Removes a style over a range: a null mark under the reversed expand rule, so the removal grows where the style would not |
| `unmarkById(sid, key, markId, { actor }?)` | `Promise<void>` | Switches one mark off by its id (what `mark()` resolved to) — the only way for a `many` mark |
| `revision(sid, key)` | `Promise<number>` | What list or text field `key` reads as now, as a token — the same token, the same reading (a new one may read the same: a record read again from its file); `0` for no such field; what `applyDelta({ expect, revision })` takes to skip comparing the text; the `text` plugin's |
| `spans(sid, key)` | `Promise<TextSpan[] \| null>` | The text field as runs of equal style, `[{ type: 'text', text, marks }]`, its embed slots told apart — `{ type: 'embed', value, marks }` for an inline embed (`value` its marker, `null` for a slot without one), `{ type: 'block', value }` for a block marker (see [Embeds and blocks](./text#embeds-and-blocks)); raw — no lens, no read hooks; `null` unless the field is a text |
| `insertEmbed(sid, key, index, { type, attrs }, { actor }?)` | `Promise<void>` | Inserts an inline embed — an image, a mention — at `index` of a text field: one slot (U+FFFC, a character wide) whose marker `{ type, parents: [], attrs, isEmbed: true }` lands with it (a `splice` op carrying `vals`); rejects with `ALX_ERR_OUT_OF_RANGE`, `ALX_ERR_FIELD_KIND` on a list and on the other kinds; the `text` plugin's |
| `splitBlock(sid, key, index, { type, parents, attrs }, { actor }?)` | `Promise<void>` | Starts a block at `index` of a text field — a paragraph, a heading, a list item under its `parents` (block types, outermost first): a block marker in one slot, the text after it up to the next marker its content (a `splice` op carrying `vals`); rejects with `ALX_ERR_OUT_OF_RANGE`, `ALX_ERR_FIELD_KIND` on a list and on the other kinds; the `text` plugin's |
| `joinBlock(sid, key, index, { actor }?)` | `Promise<void>` | Removes the block marker at `index`, joining its content to the block before (a `splice` cutting the slot); rejects with `ALX_ERR_NOT_FOUND` when the slot is no marker, `ALX_ERR_OUT_OF_RANGE`; the `text` plugin's |
| `updateBlock(sid, key, index, { type, parents, attrs, isEmbed }, { actor }?)` | `Promise<void>` | Replaces the marker at `index` (an `assign` op: last writer wins; `isEmbed` false unless given); rejects with `ALX_ERR_NOT_FOUND` when the slot is no marker, `ALX_ERR_OUT_OF_RANGE`; the `text` plugin's |
| `block(sid, key, index)` | `Promise<BlockMarker \| null>` | The marker at `index` of a text field, `{ type, parents, attrs, isEmbed }`; `null` when the slot there is no block marker and no embed, or the field is not a text; the `text` plugin's |
| `blocks(sid, key)` | `Promise<TextBlock[] \| null>` | The text field by block: per marker, in order, `{ index, type, parents, attrs, spans }` — the spans up to the next marker; text before the first marker as a block with `index` and `type` null; `null` unless the field is a text; the `text` plugin's |
| `editorOf(sid, key, index)` | `Promise<{ origin, ts } \| null>` | Who inserted the element at `index` of a list or text field — the node and the stamp of its run; `null` out of range or when the field is not a list or a text; the `text` plugin's |
| `cursor(sid, key, index, { side }?)` | `Promise<string \| null>` | A cursor into a list or text field — a place that survives edits around it, before the element at `index` (`'before'`, the default) or after the one before it; `null` out of range or when the field is not a sequence |
| `index(sid, key, cursor)` | `Promise<number \| null>` | Where a cursor is now; `null` once its place is gone (a reset) |
| `position(sid, key, cursor)` | `Promise<{ index, side } \| null>` | Where a cursor is now and which side it keeps to (`'before'`, `'after'`) — what a selection is restored from; `null` once its place is gone; the `text` plugin's |
| `positions(sid, key, cursors)` | `Promise<({ index, side } \| null)[]>` | `position()` of several cursors in one read of the field; the `text` plugin's |
| `toDelta(changes, field?)` | `DeltaOp[] \| null` | The [changes](./events#changes) of text field `field` (every text change when not given) composed into one delta in Quill's form — `[{ retain, attributes? }, { insert, attributes? }, { delete }]` — over the reading before them: a splice's cut and insert, a mark as attributes over its range (`null` removes), an embed slot as `{ insert: { embed: marker } }`, a marker changed as `{ retain: 1, attributes: { embed } }`; `null` when a change is no edit a delta can say (a reset, an unset): read the field again then; the `text` plugin's |
| `applyDelta(sid, key, delta, { actor, message, expect, revision }?)` | `Promise<{ ops, revision }>` | Makes `delta` the edits of text field `key`, as one [transaction](../guide/database#make-several-writes-atomic): a `retain` moves on (with `attributes`, a mark — or an unmark, for a null — over what it retains; `{ embed }` sets the slot's marker), an `insert` splices text in (`{ embed: marker }` a slot with it) and marks it with its attributes, a `delete` cuts; every mark it lays has `expand: 'none'` — a delta says each insert's attributes itself; resolves to how many ops it took and the field's revision after them; `expect` is the field's text the delta was made over (another reading inside the mutation queue is `ALX_ERR_STALE`, before any op), and `revision` — what this call or `revision()` handed back with that text — spares comparing it while the field is still at that revision; a delta of the wrong shape is a `TypeError` with nothing written; the `text` plugin's |
| `openText(sid, key, { window, actor, source }?)` | `Promise<TextHandle>` | A synchronous editor's [handle](./text#the-text-handle) on text field `key`: `insert(index, text, attributes?)`, `insertEmbed(index, marker, attributes?)`, `delete(index, count)`, `format(index, count, attributes)` and `applyDelta(delta)` (`applyDelta()`'s, embeds and markers included, checked whole first: a delta refused leaves nothing of itself) edit at once over the handle's reading (the field as announced, its edits on top) or throw and change nothing (`ALX_ERR_NOT_FOUND` once the record is deleted or purged: delete wins, so only a whole-record write through the storage brings it back); `toString()`, `length`, `slice()`, `spans()` read it (empty once the record is gone); several writers of one node never grow one run from two readings; `pending`, `flushed`, `flush()`; `observe(listener)` hears every change as a delta in the handle's indices (`{ local, reset?, source }`); `close()` (an edit after it is `ALX_ERR_CLOSED`). The edits are logged `window` ms later (the storage's `defer` by default, 0 for the end of the turn) as one transaction, keystrokes that continue each other as one op and one change; a flush that cannot be logged rejects `flushed` with `ALX_ERR_UNLOGGED`; a hook sees an edit resolved (`ctx.resolved`, see [Hooks](../guide/hooks)). The storage's `flush()`, `tag()`, `close()`, and `compact()`, `restore()` and `applyPatches()` of the record, log what a handle holds first; `repair(sid)` drops what a handle on the record holds unflushed (`ALX_ERR_UNLOGGED`) and it reads the record again. The `text` plugin's; never inside a transaction |
| `swap(sid, changes, prev, { actor }?)` | `Promise<boolean>` | CAS, compared inside the mutation queue — `false`, and no write, on mismatch; rejects with `ALX_ERR_NOT_FOUND` when absent |
| `modify(sid, fn, { actor, message, source }?)` | `Promise<R \| null>` | Changes the record by a function: `fn(copy)` runs inside the mutation queue over a copy of the record as it reads, and what it leaves — what it returns, or the copy when it returns nothing — is written as the ops that take the record there (a field changed a `set`, a field gone an `unset`; `null` deletes), as one transaction; two calls on one record compose, each reading what the one before it left. Resolves to the record as it reads after. Rejects with `ALX_ERR_NOT_FOUND` when absent, `ALX_ERR_FIELD_KIND` for a counter, set, list, text or tree field changed by the function, `ALX_ERR_IN_TRANSACTION` for a write through the database from inside `fn`; a function returning anything but an object, `null` or nothing is a `TypeError`. On `tx` too, over what the transaction left |
| `repair(sid)` | `Promise<{ ops, alive }>` | Rebuilds a record whose file fails its integrity check from the log's entries of it (see [Repair](../guide/health#repair-a-record-that-fails-its-check)); rejects with `code: 'ALX_ERR_UNRECOVERABLE'` when the log holds no whole-record op for it |
| `delete(sid, { actor, data }?)` | `Promise<void>` | Leaves a tombstone; with `data` (a plain object), its fields lie on the tombstone at its stamp — the record is as dead as without them, `get()` answers `null`, and whoever reads the tombstone reads them: the `delete` change carries `data`, a peer's `beforeApply` sees the op's, a snapshot page the tombstone's |
| `drop()` | `Promise<void>` | Drops the database: closed, and every store of it removed from the engine (`engine.remove(path)`) — the identity, the records, the log, the tags, the chain — under the lock, before it is let go of. Rejects with `ALX_ERR_READ_ONLY` on a follower or a writer whose lease was lost. A node opened at the path again is a new node. `dropDatabase(path, { engine, fsi, logger }?)`, a root export, does the same for a closed database: held by the lock while it is taken — another instance's open database is `ALX_ERR_LOCKED`, never emptied under it; a path that holds nothing is nothing to do, and a directory that holds no database (no identity) is a `TypeError` |
| `forget(sid)` | `Promise<void>` | Forgets the record HERE, with no op: its file, pieces and catalog row removed, every entry of it in this node's log scrubbed and flagged skipped — a replay applies none again, the stream keeps its headers so no peer sees a gap. Nothing reaches a peer: what a node does with the records of a scope a host took back (`ALX_ERR_REVOKED`), where a `delete` would be an op the host refuses. A later op of the record from a peer makes it again. `ALX_ERR_INVALID_SID` for a value that is no record sid |
| `purge(sid, { actor }?)` | `Promise<void>` | Forgets the record for good: a `purge` op and a scrub of its log entries, here and on every peer (see [Purge](../guide/purge)) |
| `document(sid)` | `Promise<Record>` | Cached per sid |
| `saveData(sid, data, options?)` | `Promise<void>` | `{ encrypted: true }` seals the record for this node only; `{ actor }` names the writer |
| `loadData(sid)` | `Promise<unknown>` | Alias of `get()`; throws if the record no longer matches its block |
| `validate(options?)` | `Promise<boolean>` | `{ last, from }`; no argument walks the whole chain; rejects with `code: 'ALX_ERR_NO_CHAIN'` under `createDatabase({ chain: false })` or without the `chain` plugin (the message says which) |
| `validate(sid, data, blockHash)` | `Promise<boolean>` | One record against its block |
| `getCachedData(sid)` | `unknown \| null` | Synchronous cache peek, raw (no lens) |
| `hasRecord(sid)` | `boolean` | Whether the sid is a live record — from the catalog, no I/O |
| `stats()` | `{ name, closed, writers: { mode, slot, origin }, plugins, queue, cache: { size, max, pinned }, catalog: { entries, dirty }, tags: { count, corrupt }, held, deferred, inflight, commits: { fast, queued, coalesced }, handles: { open, pending, extents }, defer: { window, flushCost, positions }, observers, collections, advisors, tombstones, query: { cache: { entries, rows }, live } \| null, log: { length, floor, next, epoch, segments, latestTs, droppedTs, corrupt, rollFailures, pins, journaled, open, unapplied, torn, lost, appendFailures }, chain: { tail } \| null, lock: { kind, mode, expiresAt, lost, late } \| null, readOnly, follow: { heard, failed, caughtUp, lost, recovered, waiting } \| null, conflicts: { retried, exhausted } \| null, maintenance: { leader, changes, live } \| null, locks: { held, pending } \| null, uniques: { storage, catalog, duplicates, reservations, countedAt }, engine: { name, capabilities, writes, failures, ms } }` | The node's health, from memory — no I/O of its own (`uniques.reservations` alone is counted by the engine, in the background). Every member is THIS instance's — what it holds, heard and did since it opened: with several writers each instance answers its own and nothing adds them up — but `uniques.reservations` and `uniques.storage`, the database's; `writers` one writer (`{ mode: 'one' }`) or several, this instance's slot and its node (`null` for a follower of them); `follow` what a follower — and an instance of several writers — heard of the others through the engine's change stream: the records heard, the re-reads that failed, the catch-ups run, how often the stream ended (`lost`), how many losses were made good (`recovered`) and the records heard and not read again yet (`waiting`: how far behind it is) (`null` on one writer); `conflicts` several writers' conflicts met by this instance's writes, made again (`retried`) and given up (`exhausted`) (`null` otherwise); `maintenance` where what writes for the whole database runs — whether here, how often the lock changed hands here, how many live things follow it; `engine` the engine the database stores through and what its write sets cost so far (how many, how many failed, their time in ms); `lock` how the database is held — `kind` `'kv'` (a lock key), `'native'` (the engine's lease) or `'slot'` (several writers), `expiresAt` when the lease lapses unless renewed (`null` under Web Locks, or once lost), `lost` whether it was, `late` whether its renewals fail now — `null` for a follower or `lock: false`; `plugins` by name; `defer` the deferred window, what its last landing took and the positions waiting; `observers` the `observe()` listeners; `tags.corrupt` while `tags.json` could not be read; `commits` the local writes so far — made at once (the fast path), through the queue, folded into the write before them (`coalesced`); `handles` the text handles open (`openText()`), how many hold edits not logged yet, and the run offsets reserved for them over every field; `log.corrupt` the log files that did not read whole at this open — a checksum that did not match, a segment or a line cut short (a segment lost, an open file kept under `log/corrupt/`); `log.open`/`log.unapplied` the groups not sealed / not applied to the records yet (a reopen replays those), `log.torn` the journal lines this open left out as torn, `log.lost` whether it lost entries it could not read, `log.appendFailures` the groups whose write failed since; `log.rollFailures` the rolls that failed since the open — what they would have sealed stays open, durable, and the next append rolls again; `held` records whose files lag the log — after a failed write, or waiting under `createDatabase({ defer })` — and `deferred` the latter alone; `inflight` local writes appended but not on disk yet; `log.pins` readers holding segments past retention; `locks` how many names `db.locks` holds and how many requests wait (`null` without the plugin; the names are `db.locks.query()`'s); `uniques` the unique keys by who checks them — `storage` the keys whose reservations the storage keeps, `catalog` the ones the catalog alone checks — the `duplicates` a backfill found since the open, and the `reservations` the storage held at `countedAt`: counted by the engine (`uniques.count()`) in the background when `stats()` is asked and the number is a minute old, so `null` (both) until the first count is in and where the engine keeps none, and with several writers what the medium held then, the other instances' writes included |
| `quota()` | `Promise<{ usage, quota }>` | The room the medium has, in bytes — the engine's own estimate where it has one (`estimate()`: memory what it holds, SQLite `page_count × page_size` and the file's volume, IndexedDB the browser's Storage API), the files engine's volume under the path (`usage` null; over OPFS the Storage API); null where the medium says nothing (MongoDB, an engine over a port) |
| `persist()` | `Promise<boolean>` | Asks the browser to keep this origin's storage out of eviction (`navigator.storage.persist()`); true where nothing need be asked |
| `flush()` | `Promise<void>` | Lands what waits: the writes in flight, then the record files deferred under `createDatabase({ defer })` — one block, every file — so what was written is on disk when it resolves |
| `applyRemote(ops, { via, scopes, peer, adoptFrom, bound, author }?)` | `Promise<{ applied, skipped, duplicates, gaps, malformed, unsigned, forged, outOfScope, equivocations }>` | Applies a peer's ops, in order per origin; `peer` is `{ url, node }` for the hooks; `malformed` ops (shape, sid, a field nested deeper than 80 levels, a stamp beyond `sync.maxSkew` — the op's own or one its merge meta holds) and ops refused for their signature (`forged`; `unsigned` under `sync.signatures: 'require'`) are counted and dropped; so are `equivocations` — another op than the one this node holds at its seq of its stream, or one whose `prev` is not the fingerprint held at the seq before it (see [Equivocation](../guide/operation-log#who-wrote-it-and-nothing-else-the-hash-chain)); an `advance` is adopted only when its origin is `adoptFrom` — one held already too — and said again as this node's own, the streams it moved named in `adopted`; `gaps` come with `gapped`, the first of each stream (key → `{ held, offered }`); under `bound` (a host's push passes the peer's granted scopes) an op whose record is outside them, before or after it, is counted `outOfScope` and dropped; under `author: { origin, actor }` an op of that origin that names another `actor` is refused as a rule refuses one |
| `snapshot({ cursor, limit, scopes, global }?)` | `Promise<{ records, cursor, eventId, vector }>` | One page of state, tombstones included (each with the `scope` its record was in, and only on a page for that scope), the global records left out with `global: false`, and what is held for a newer schema version (`ahead: 'hold'`): such a record as it will be once that lands, since the `vector` counts it |
| `mergeSnapshot(records, { via, from }?)` | `Promise<void>` | Joins a page (as `merge` ops of this node) |
| `adoptVector(vector, { via, from, proofs }?)` | `Promise<{ ops, vector } \| null>` | Records what a joined snapshot covers: an `advance` op a scope (`ops`), and the streams that moved (`vector`); `null` where none did. The keys of this node's own streams, and a seq that is no positive safe integer, are left out. The vector is the caller's word and stands; `proofs` (a snapshot page's) are kept for the nodes that read this one |
| `observe(sid, path?, listener)` | `() => void` | Watches record `sid`: `listener(changes, event)` after every turn that changed it — a local write, a transaction, a peer's page, a joined snapshot — with the record's [changes](./events#changes) of that turn, tagged by `sid`, and the `transaction` event they came in; under `path` (a field or a [path](../guide/fields#edit-part-of-an-object)), the changes of that field, of what hangs under it and of a prefix of it (a reset above), and the whole record's (a delete, a purge). A listener is contained like an event listener; a throw or a rejection is logged (`listener.error`). Returns the function that stops watching |
| `close()` | `Promise<void>` | Logs what the open text handles hold (`edits.unlogged` where some could not be), then stops sync — ending what it transfers and serves of blobs: an upload being taken and a download being read out are cut, their sessions aborted and their readings handed back before it answers, and a `syncom/blob` or `syncom/blobPut` that comes after is 503 `CLOSING` — lands what is in flight and the deferred files, and seals the log; further writes are refused (`ALX_ERR_CLOSED`). Called again, while it runs or after, it is the same close |

Properties: `fsi` (the files engine's backend: the one given to `createDatabase()` or to
`filesEngine()`, or the platform's — wrapped when `durable` — and `null` under a native engine), `schema`, `schemaInfo` (`{ version, hash, previous, held }`,
`null` without a schema — see [Versions and the lens](#versions-and-the-lens)),
`sync`, `nodeId` (this node's Ed25519 public key, base64url — what its ops are
verified against), `signatures` (`'verify'`, `'require'` or `false`), `path`, `name` (what the database is called:
the name given, the one it was first opened with, else its path),
`log`, `vector`, `readOnly` (opened with `readOnly: true`, or a writer whose
lease was lost: every write is `ALX_ERR_READ_ONLY`), `logger` (the writer built from
`createDatabase({ logger })` — `debug`/`info`/`warn`/`error`), `telemetry` (the writer
the engine records through — the `telemetry` plugin's from `{ api }` or
`{ tracer, meter }`, one given contained — a missing or throwing method records nothing —, or the disabled one).
Statics: `Database.Collection`, `Database.Document`, `Database.generateSid()` — the
default `getSid`, synchronous in both halves.

Events — listeners are contained, a throwing one is logged and never fails
the operation (see [How events are delivered](./events#how-events-are-delivered); every payload in
[Database events](./events#database-events)):

| Event | Payload | When |
| --- | --- | --- |
| `change` | `(op, via)` | Every op applied here; `via` is `null` for a local write, otherwise `{ url, node }` of the peer it came from (`url` null on the hosting side) |
| `commit` | `({ op, seq, txn, source, before, after, kinds, changes, embeds? })` | A local op is durable — never a peer's, a snapshot's merge or an encrypted write; `txn` the seq of the first op of its transaction (its own for a single write), `before`/`after` the record around it as copies (`null` when absent or deleted), `kinds` every field's kind, `changes` its [changes](./events#changes), `embeds` a text's markers on each side, `source` the Record whose `save()` it was or what `transact()`/`applyPatches()` was given, else `null`; built only while someone listens (see [The commit event](./versions#the-commit-event)) |
| `apply` | `({ via, peer, ops, applied, skipped, duplicates, gaps, malformed, unsigned, forged, outOfScope, equivocations })` | A peer's batch is durable |
| `error` | `(error)` with `error.code` and `error.op`, plus `error.rejected` (`ALX_ERR_OP_REFUSED`: `[{ field, reason }]`, `reason` a kind, `'bound'` — with `detail`, `count`, `max` — or `'malformed'`) or `error.entity` + `error.issues` (`ALX_ERR_OP_INVALID`); `error.count` for `ALX_ERR_BAD_SIGNATURE`, `ALX_ERR_UNSIGNED`, `ALX_ERR_EQUIVOCATION` and an `ALX_ERR_OP_REFUSED` of a kind this node runs no plugin for (`reason: 'kind'`, one per page, with `kinds`), and `reason`, `origin`, `scope`, `seq`, `held`, `received` for the last; `error.sids` for `ALX_ERR_UNPERSISTED`; `error.path`, `error.cause` for `ALX_ERR_LEASE_LOST` and `ALX_ERR_FOLLOW_LOST` | A peer's op of a kind the field's holder outranks (register, counter, set, list, text, tree, in that order), past a bound of a list, text or tree field, or carrying a payload the engine does not admit; skipped as invalid under this node's schema, skipped because this node cannot read the record's file (`ALX_ERR_OP_UNREADABLE`), or refused for a stamp beyond `sync.maxSkew` (`ALX_ERR_SKEW`); signatures refused (`ALX_ERR_BAD_SIGNATURE`, `ALX_ERR_UNSIGNED`); a fork of a writer's stream (`ALX_ERR_EQUIVOCATION`); logged ops whose record files could not be written (`ALX_ERR_UNPERSISTED`); the engine's lease gone to another instance (`ALX_ERR_LEASE_LOST`); a follower's change stream ended (`ALX_ERR_FOLLOW_LOST`) |
| `conflict` | `({ kind: 'unique', entity, fields, sid, other, op })` — `op` null where a key came to be checked by the storage over two records of one value, `other` the one that holds the reservation / `({ kind: 'register', sid, field, op, winner: { ts, origin, value }, loser: { ts, origin, value } })` | A peer's op left a unique key shared by two records; both are kept / a peer's register write (a field of a `set` or a `write`) was stamped below the value this node holds — the two made without seeing each other; the newer stamp won on every node, the op applied for its other fields; `winner` what the field reads as here, `loser` what the op carried. A local write never loses: it is stamped above everything the node holds |
| `schema` | `({ kind: 'drift', peer, version, hash, local })` / `({ kind: 'ahead', op, held })` | A peer runs this schema version with another snapshot hash (see [Schemas](./wire#hello)) / a peer's op is from a newer version, applied or held |
| `log` | `({ kind: 'roll', sealed, dropped, floor, segments })` | The log sealed a segment and maybe dropped old ones; `floor` is where a resume is still possible |
| `lease` | `({ state: 'renewed' \| 'late' \| 'lost', path, name })` | The lease on the database — the lock key's, or the engine's (MongoDB) — was renewed; a renewal failed and is being retried every `lock.poll` ms (`late`, once per run of failures; the log event `storage.lease.late`) — the engine's while two thirds of `lock.staleAfter` are left, the lock key's for as long as its store fails, its writes refused with the store's error past two thirds; it went to another instance or was given up (`lost`, with the `error` event `ALX_ERR_LEASE_LOST`) |
| `close` | — | After `close()` sealed the log |

What the storage writes to its logger — every `event:` name, its level and its fields — is the
table under [Telemetry → Log events](./telemetry#log-events); the events above are what a
listener hears, those lines what an operator reads.

Hooks (`createDatabase({ hooks })`): `beforeWrite`, `afterWrite`, `beforeRead`,
`afterRead`, `beforeApply`, `afterApply` — see
[Database hooks](./events#database-hooks).

#### Field kinds and paths

A field written with `insert()`, `set()` or `update()` is a register (last writer wins); one created with
`inc()` a counter; with `add()` a set (it reads sorted by element text); with `splice()` or `push()` a list
or a text; with `treeMove()` a tree (see [Fields that merge](../guide/fields)). A field is one kind only: a
local write of another kind throws a `SyncomError` with `code: 'ALX_ERR_FIELD_KIND'`, `field`, and `kind` the kind
that holds it, before anything is stamped. A `set()` that leaves such a field out drops it, as it drops
every field it does not name; `unset(sid, fields)` removes named fields of any kind — the fields' own reset,
which an older concurrent write of them loses to and a newer one makes them again, as whatever kind that
write is. From a peer the kinds' precedence decides instead: a register outranks a counter, a counter a set,
then a list, a text, a tree (see [A kind clash](./wire#guarantees-and-limits)).

What each kind keeps is the same on every node. A register holds the newest write by `(ts, origin)`. A
counter is one running sum per stream (the origin, or `origin@scope`: a record moved to another scope keeps
counting there), each within ±`Number.MAX_SAFE_INTEGER`, added up in the order of their keys. A set is an
observed-remove set of JSON values: a remove names the adds its node had seen, so an element another node
re-added meanwhile survives, and a remove of an element this node never saw added makes no op. Elements are
told apart by their JSON text — `1` and `'1'` are two, and so are `{ a: 1, b: 2 }` and `{ b: 2, a: 1 }` —
and a set reads sorted by element text: it has no insertion order. Lists, texts and trees are in
[Lists, text and trees](./text). A counter, a set, a list, a text or a tree is made by its own op alone:
`insert({ views: 0 })`, `{ tags: [] }` or `{ body: '' }` make registers, and so does a validator's default
for the field, folded into the write that creates the record — leave such fields out of `insert()` and of
the defaults, and let `inc()`, `add()`, `splice()`, `push()` or `treeMove()` create them.

A field name may be a path of stable segments joined by `/` — `profile/city`, `stats/views` — at most 16
segments and 512 characters, none empty or `__proto__`; `/` is reserved for it (a dot is a plain character:
`update({ 'a.b': 1 })` writes a field named `a.b`). Every path is a field like any other, with its own
clock, merged on its own; a read composes the paths into nested objects, children laid over the register
at their prefix. The rules, the same on every node whatever the order the writes arrive in:

- A register written at a prefix (`update(sid, { profile: { zip: 2 } })`) is a reset of what hangs under
  it: children stamped below the write go, a child written later survives and is read over the object.
  `unset(sid, 'profile')` takes the subtree the same way.
- A counter, a set, a list, a text or a tree holds its prefix alone: a write under it is refused before
  anything is stamped (`ALX_ERR_FIELD_KIND`, with `prefix` naming it), and where one lands from a peer, what hung
  under the prefix goes.
- A record holds at most 4 096 fields; a write that would add one past that is refused (`ALX_ERR_FIELD_KIND`,
  `kind: 'bound'`, `detail: 'paths'`), and a peer's picture of a record keeps the first 4 096 in sorted
  order.

The ops, the log, a `snapshot()` and `getCachedData()` keep the paths apart; `get()`, a `Document`, a query
(`'profile.city'` as a dotted path), a hook's `current` and a validator see them composed. A list's element
and a tree's node can carry fields too — `items/<name>/body`, `outline/<node>/title` (see
[Children of elements and nodes](./text#children-of-elements-and-nodes)). `ALX_ERR_FIELD_KIND` also refuses a list or text write past a bound (a single insert over
1 048 576 elements, say): `kind` is then `'bound'` and `detail`, `count` and `max` say which. An index past a
list's or a text's length rejects with `ALX_ERR_OUT_OF_RANGE`, a tree move under the node's own subtree with
`ALX_ERR_CYCLE`.

#### Update operators

`update(sid, delta)` takes a delta in operators — every key one of them, or none (a delta that mixes a field
and an operator is a `TypeError`). Each operator is expanded, inside the mutation queue, into the ops the
kind of its field means, and the ops are written as one transaction: `$set` a `set`, `$unset` an `unset`,
`$inc` an `inc` on a counter, `$addToSet` an `add` (`{ $each: [...] }` for several) and `$pull` a `remove`
(`{ $in: [...] }` for several) on a set, `$push` a `push` and `$pop` a `splice` at the end (`-1` at the
start) of a list, `$min`/`$max` a register written only where the value is lower / higher, `$rename` an
`unset` and a `set`. `$inc` on a register, `$addToSet` on a counter or `$push` on a set is `ALX_ERR_FIELD_KIND`, as
the typed method would be. A `$push`, `$pop`, `$addToSet` or `$pull` on a field that is a register holding
an array rewrites the register; an absent field given `$inc` becomes a counter, given `$addToSet` a set,
given `$push` a register holding an array. One operator per field: two that name one field (`$addToSet`
and `$pop` of one array, `$set` and `$inc` of one number, a `$rename` into a field another operator names)
are a `TypeError`, as MongoDB refuses a conflicting update. `$rename` takes a register: a counter, a set, a
list, a text or a tree is a `TypeError`. `{ ifMatch: query }` makes the write conditional — the record is
matched against the query inside the queue, and `update()` resolves to whether it was written (the `query`
plugin's).

#### The catalog and the cache

`list()` and `hasRecord()` answer from the **catalog**: every live record's sid, collection and indexed
field values (and, for an entity with `search` fields, the text `$text` searches), in memory, kept up to
date by every write — local or a peer's. `snapshot()` pages over it too: it keeps a row for every entry with
a file, tombstones included, so a bootstrap never lists the data directory. It is persisted as
`index/catalog.json` stamped with the log position it reflects: at `close()`, and in between every
`catalog.flushEvery` changes while it is small and every sixteenth of its size as it grows, never more than
half the log's `retention.ops` apart, so a node stopped without `close()` finds its stamp still in the log.
A reopen reads it back and re-reads only the records the log changed since the stamp; when the log cannot
say — a first open, a stamp from another epoch or below the retention floor, other indexes — the catalog is
rebuilt from one scan of the records. It is derived state: delete the file and the next open rebuilds it.

The **cache** holds the last `cache.max` entries read or written, evicting the oldest; a record with a
live `Document` is never evicted. What leaves the database leaves as a **copy**, as JSON — the value
`get()` returns, a cursor's rows — and what comes in (`set()`, `update()`) is copied the same way.
`getCachedData()` and `snapshot()` hand out the raw objects, for callers that know not to touch them. A
cold read re-verifies the record against the chain block that committed it — the block read, parsed and
hashed once for the records of its batch (the blocks verified are kept, the least lately used let go of past
16 384 records named between them), one hash of the record's data each; `integrity: 'lazy'` trusts the file
instead. One writer's rebuild of the catalog (an open with no catalog to read back) checks every record so, and
leaves out one that fails. An instance of several writers builds its catalog at every open, and after a lost
change stream: it reads the records for their rows alone and verifies none there — a record is held to its block
when it is read.

#### When a record file lags the log

A local write is durable once its op is in the log; the record file and its chain block come after. Two
things put that file behind the log, and in both the cache holds the record — every read sees the write —
and the log keeps the batch unapplied until the file lands, so a crash in between is replayed onto the file
at the next open:

- **`createDatabase({ defer })`**, 16 ms by default: the writes of one record within the window land as one
  file and one block; a flush that took longer than `defer` makes the next window as long as it took;
  `flush()`, `tag()` and `close()` land them first, and a peer's write of the record lands it whole.
  `stats().deferred` counts the records waiting.
- **A file write that failed** (a full disk, a quota): the write is not undone (it replicates from the log
  already); the record is held in memory until the next open, and the `error` event fires with
  `code: 'ALX_ERR_UNPERSISTED'` and the `sids` (`quota: true` when the medium was full). `tag()` rejects with
  `ALX_ERR_UNPERSISTED` while such a record is held.

The log itself is written in groups: a write's seq is reserved the moment its op is built, the mutation
queue moves on to the next write at once, and every op appended while the previous group is being written
goes to disk with the others. What the caller awaits is the landing: the disk, then the file (or the
deferred slot), the `afterWrite` hook and the events, in log order. The next write of a record builds on
the one in flight before it; a read sees a write once it is durable. `stats().inflight` counts the writes
between the append and the disk. A log append refused for want of room is `ALX_ERR_QUOTA`.

### `Document`

Extends `Emitter`. Emits `update` with `(data, delta)` — on a staged
assignment, and when the record changes in storage (`null` data once deleted).

`sid`, `data()`, `delta()`, `save({ actor }?)`, `populate(field)`, `unset(fields, { actor }?)`,
`inc(key, value?, { actor }?)`, `add(key, elements, { actor }?)`, `remove(key, elements, { actor }?)`,
`elementAt(key, index)`, `elements(key)`,
`splice(key, index, count?, content?, { actor }?)`, `push(key, content, { actor }?)`,
`updateText(key, text, { actor }?)`, `setAt(key, index, value, { actor }?)`,
`move(key, from, to, { actor }?)`, `mark(key, start, end, name, value, options?)`,
`unmark(key, start, end, name, options?)`, `unmarkById(key, markId, { actor }?)`, `spans(key)`,
`insertEmbed(key, index, embed, { actor }?)`, `splitBlock(key, index, block, { actor }?)`,
`joinBlock(key, index, { actor }?)`, `updateBlock(key, index, block, { actor }?)`, `block(key, index)`,
`blocks(key)`, `cursor(key, index, options?)`, `index(key, cursor)`, `position(key, cursor)`,
`observe(path?, listener)`, `lastEditorOf(field)`, `editorsOf()`, `editorOf(key, index)`,
`treeMove(key, node, parent?, { after, before, actor }?)`, `treeRemove(key, node, { actor }?)`,
`delete({ actor }?)`, plus a
live property per field of the loaded object. `SyncomDocument<R>` types
`data()` as `R | null`, `delta()` as `Partial<R>` and the live properties by
`R` — a typed collection's `document()` and `storage.record<R>(sid)` give it;
`RecordData` otherwise (see [TypeScript](../guide/typescript)).

`storage.document(sid)` is cached per sid: two calls for one record return the same object, and so the same
listeners. The live properties are the keys the record had when it was loaded; `sid` is reserved and never a
settable property. An assignment stages a change (`delta()`, an `update` event) and `save()` writes what was
staged as a `set` of the assigned fields alone, then clears the delta; a field of any kind but a register
changes through its own method — assigning it and saving is `ALX_ERR_FIELD_KIND`. The record follows changes made
elsewhere — a write through the storage, an op from a peer: its properties are refreshed, `update` fires
with the delta, and what is staged and not saved stays on top; a record deleted elsewhere reports `update`
with `null` data. It reads through `get()` — the lens and `afterRead` applied — as it loads and as it
follows a change; with a lens or a read hook in play the change reaches it once the write is done, in order
(see [Reads stay raw where it matters](./events#reads-stay-raw-where-it-matters)).

A field the record's collection declares a reference (`refs`, or a metaschema relation — see
[Schema options](#schema-options)) reads as a **`Reference`**, an array of them for a reference to many:
`sid` the string it holds, `document()` the target's live `Document` (`null` where the record is not there,
or is not of the declared collection), `toJSON()` the sid again. `populate(field)` resolves the field at
once: a `Document` or `null`, or an array of them for many; a field that is no declared reference is a
`TypeError`. A string that is not declared a reference is a string, whatever it happens to equal. A
cursor's `populate(fields)` resolves references on every row of a page instead (see [`Cursor`](#cursor)).

### `Collection`

Created per schema entity and exposed as `storage.<EntityName>`; a name the
storage already answers to (`get`, `close`, `log`, `sync`…) is refused at
`createDatabase()` with a `TypeError`.

`SyncomCollection<R, I>` — `R` the record as it reads, `I` what a write
takes; both from the entity's Standard Schema or the schema's `Shapes`,
`RecordData` otherwise (see [TypeScript](../guide/typescript)).
`name`, `local` (the collection's [local documents](../guide/local)), and:

| Member | Notes |
| --- | --- |
| `insert(data, options?)` | A new record — under the sid its data names (the entity's composite sid or its sid field: a live one there is `ALX_ERR_EXISTS`), else a minted one; resolves to its `Document` |
| `upsert(data, options?)`, `insertIfAbsent(data, options?)` | Written whole under the named sid, new or not; or only where no live record holds it (decided inside the queue), the `Document` either way. Data that names no sid is a `TypeError` |
| `bulkInsert(rows, options?)`, `bulkUpsert(rows, options?)`, `bulkRemove(sids, options?)` | ONE transaction with a verdict per row — `{ success: sids, error: [{ index, sid, data, error }] }`: a row refused on its own account (its validator, a unique key, its sid, its collection) stays out, the rest land, a batch that cannot reach the disk lands nothing; 10 000 rows at most (a `TypeError` before anything lands). An `afterWrite` hook that fails after the rows landed leaves the verdicts to the caller and goes to the `error` event |
| `get(sid, { at }?)`, `findBySids(sids)`, `document(sid)` | `null` for a record of another collection; a `Map` of the live records of this collection among `sids`, one read of the engine for the ones not cached (to follow a set, `select({ sid: { $in: sids } }).watch()`); the live `Document` |
| `set(sid, data, options?)` | Written whole, stamped as the collection's |
| `update(sid, delta, { actor, ifMatch }?)` | Fields, or the [update operators](../guide/fields#update-operators-pick-the-kind-for-you) (one operator per field; `$rename` takes a register); a delta naming `$type` is a `TypeError`; with `ifMatch` (the `query` plugin's) written only where the record matches, inside the queue — `true`, else `false`, nothing written |
| `modify(sid, fn, options?)` | `fn` over a copy of the record inside the queue; what it leaves is written as the difference (`null` deletes) |
| `delete(sid, { actor, data }?)` | A tombstone; `data` written into the record as it dies (one op) |
| `remove({ purge, actor, retries, retryFor }?)` | Every record of the collection as it was when the call began — tombstones, or purges scrubbed from the log — 500 a page, a page a turn of the queue; `{ removed }`. Takes `{ purge, actor, retries, retryFor }` and nothing else: `remove({ status: 'old' })` is a `TypeError`, the matches of a query go through `select(query).delete()` |
| `select(query?, { sealed }?)`, `count(query?, { sealed }?)`, `distinct(field, query?)`, `countBy(field, query?)` | The `query` plugin's (`ALX_ERR_PLUGIN_MISSING` without it): a cursor, below; the collection's [sealed records](../guide/encryption#why-sealed-records-never-sync) read at the key holder unless `sealed: false` |
| `on(event, fn)`, `once`, `off`, `clear` | The collection's events, told on a microtask after the landing of a record of its own — `change` `({ sid, action })` and `insert`, `update`, `remove` `({ sid })`, `action` what the catalog decided (a record joining the collection an `insert`, one leaving it — deleted, purged, encrypted, of another collection now — a `remove`, several ops of one turn one `update`); the catalog's subscription goes with the last listener |
| `methods` / `statics` (the definition's) | Bound, non-enumerable: `methods` on every `Document` of the collection, `statics` on the collection (`db.Post.recent()`); a static named like a collection member is a `TypeError` at the definition |

`update`, `delete`, `modify` and `document` reject with `ALX_ERR_NOT_FOUND` (`entity`) for a record of another
collection. Writes through a collection with a `schema` are validated — see
[Validation](../guide/schema); `unique` keys are refused with a `ValidationError` whose issue has
`code: 'unique'` and `conflict`.

What `remove` means where — the one name, four things:

| Call | Meaning |
| --- | --- |
| `db.remove(sid, field, elements)`, `document.remove(field, elements)` | Elements out of a set field (a `remove` op) |
| `collection.remove({ purge })` | Every record of the collection, 500 a page |
| `collection.bulkRemove(sids)` | The sids given, one transaction with a verdict per row |
| `db.removeCollection(name)` | The definition alone; the records stay |

#### `Cursor`

`collection.select(query)` — the `query` plugin's (see
[Queries](../guide/query) and [Query](#query-subpath)); `$text` in the
query searches the entity's `search` fields, best first unless ordered.

| Member | Notes |
| --- | --- |
| `matches(doc)` | Whether a document (its data, with or without `sid`) matches the cursor's query, the filter aside — `matches(query)` of `@alexify/syncom/query` is the same predicate without a cursor |
| `explain()` | How the cursor is answered, as a copy (`uses` says what the query asks of its fields: the equalities, the ranges, the sort): `{ scan, index, prefix, in, range, desc, sortedByIndex, covered, residual, narrow, estimate, sealed }` — the scan (`text`: the text index's ranking; `index`: a sorted key the catalog keeps, entered by `prefix` (the equality values of its first fields) and `range` (the bounds on the field after); `postings`: the posting lists of the equalities on indexed fields; `collection`: every record), whether the rows come sorted by the index (`sortedByIndex` — the order's keys reach the index's end, or a whole key matched with no order: a window is then read as far as `offset + limit` and no further), whether only the catalog is read, whether the predicate still runs, `in` a `$in` scanned value by value on the field after the prefix, `narrow` the indexed equalities the index left to the posting lists (tested before a record is read), `estimate` how many records the plan expects to read (the index chosen is the one with the smallest), `sealed` how many [sealed records](../guide/encryption#why-sealed-records-never-sync) of the collection are read whole beside the plan. See [The plan](../guide/query-optimizer) |
| `order(field)`, `desc(field)` | Sort keys, in order; nothing first, then booleans, numbers, strings; stable. Every builder hands back a NEW cursor and leaves the one it was called on as it was |
| `limit(n)`, `offset(n)` | Applied after the sort |
| `filter(fn)` | A predicate over the loaded row |
| `projection(fields)` | The fields each row carries, plus `sid` |
| `populate(fields)` | The declared [references](../guide/population) of `fields` resolved on every row of the page: the record as `{ …data, sid }` (`null` where it is not there, or not of the declared collection), an array of them where the reference is to many — one read of the targets per field per page; a field that is no declared reference is a `TypeError` |
| `fetch()` | `Promise<QueryRow<R>[]>` — `{ ...data, sid }` as the record reads |
| `count()` | `Promise<number>`; over a sorted index entered by a prefix or a range, with every conjunct decided by it and no filter, the count is the index's and no record is read |
| `one()` | `Promise<QueryRow<R> \| null>` |
| `watch(listener, { onError }?)` | `listener(rows)` now and whenever the rows change — the result is kept as the collection changes without running the cursor again (the record that changed is read once, matched and placed; a full window that lost a row, or a `$text` query, runs the cursor again) and emitted only when a sid came, went or moved or a row reads as another; every `watch()` of one query (the same entity, query, order, window, projection, populated fields) shares one run, and a `fetch()` of it reads nothing while the run lasts. Returns the stop function |
| `watchCount(listener, { onError }?)` | `listener(count)` now and whenever the number of matches moves — the matching sids kept, one in or out per change, never counted again; the window (`limit`, `offset`) does not apply to a count. Returns the stop function |
| `page()` | `Promise<{ rows, next }>` — `limit` rows at most and the token of the page after (`null` at the last: fewer rows than the limit); `after(next).page()` is the next page. A `$text` query without an order has no edge to page by (a `TypeError`) |
| `after(next)` | The cursor from after the row `next` names (a page's `next`): keyset paging in the result's one order — the keys, then the sid — so a row is never read twice and one that came meanwhile is taken where it sorts; `offset` does not apply from here. `for await (const row of cursor)` walks the pages of a limited cursor |
| `distinct(field)` | `Promise<unknown[]>` — the distinct values of `field` among the matches, in the sort order, each once (an array field by the whole array; a record without the field under `null`); from the catalog alone where the field is indexed and the query covered. A collection's `distinct(field, query?)` is the same |
| `countBy(field)` | `Promise<[{ value, count }]>` — the distinct values with how many matches hold each, in the sort order. A collection's `countBy(field, query?)` is the same |
| `nearest(field, vector, k, { distance }?)` | `Promise<[{ distance, row }]>` — the `k` matches nearest to `vector` by `field` (an array of numbers of the vector's length; a row without one is skipped), nearest first, by `'cosine'` (the default), `'euclidean'`, `'manhattan'`, `'dot'` (the negated product) or a function of two vectors — the distances of `@alexify/syncom/search`. A scan over the matches with the `k` best kept as they are read — `k` at most 1000, a vector of at most 4096 numbers (a `TypeError` past either): no index |
| `update(delta, { actor, message, source }?)` | Every match updated — fields, or the [operators](../guide/fields#update-operators-pick-the-kind-for-you) — as ONE transaction over the matches when it started, each matched again inside the queue: `Promise<{ matched, written }>` (a record gone or no longer a match meanwhile is skipped). A cursor at a tag is read-only (a `TypeError`) |
| `modify(fn, options?)` | Every match changed by `fn`, as `modify()` does, as ONE transaction: `{ matched, written }` |
| `delete({ actor, data }?)` | Every match deleted as ONE transaction, `data` on each tombstone: `{ matched, written }` |
| `stream({ batch }?)` | The rows `fetch()` would give — the window applied — read lazily, `batch` (100) at a time by keyset (each page sought in the index, or by sid), so a result of any size is walked in bounded memory where the order is the index's or there is none; an order no index sorts (or a `$text` query without one) is one run handed out in batches — `indexAdvisor` names the key; `for await (const row of cursor)` is `stream()` |
| `[Symbol.asyncIterator]` | `for await (const row of cursor)` — `stream()` |

The shapes on the wire and on disk — the op's slots, the payloads, the
signed header, the log and record files, the procedures — are in
[Wire format](./wire).

## Sync (subpath)

```js
const { sync, SyncManager, isSyncLink } = require('@alexify/syncom/sync');
```

`sync` is the plugin: `createDatabase({ plugins: [sync] })` gives the storage its
manager at `storage.sync`, built once the log is open; without it
`storage.sync` is `ALX_ERR_PLUGIN_MISSING`. It is the dialing side: the methods marked *`/host`* below are the
[`host` plugin](#host-subpath)'s and `shared()` the [`hubs`](#hubs-subpath) one's, each `ALX_ERR_PLUGIN_MISSING` without it.
The plugin brings what [`/replication`](#replication-subpath) does. The options
(`createDatabase({ sync })`), the hooks, the link contract and the apply path are the
core's.

### `SyncManager`

`storage.sync`; `await new SyncManager(storage, options)` builds one by hand.
Extends `Emitter`. See [Sync](../guide/sync-protocol).

| Method | Returns | Notes |
| --- | --- | --- |
| `addNode({ url, scopes?, direction? })` | `Promise<void>` | Registers a peer to dial; dials it at once when started. A credential is the link's (`sync.connect`): none is taken here, sent at hello or kept on disk. `direction` `'both'` (default), `'pull'` (subscribe alone: nothing of this node goes to the peer, retention does not wait for it) or `'push'` (push alone: no feed, no bootstrap) |
| `removeNode(url)` | `Promise<void>` | Hangs up too |
| `enableNode(url, enabled = true)` | `Promise<void>` | Keep a node without dialing it |
| `listNodes()` | `Node[]` | `{ url, scopes, granted, direction, enabled, lastSync, cursor, remote, acked }`; `scopes` is what the node asks for and `granted` the less its last hello was granted, absent where it has them all; `remote` is `{ id, epoch, schema }` after a hello; `acked` is how far the node holds this node's own streams (vector keys → seq), what the log keeps them for |
| `start()` | `Promise<void>` | Dials every enabled node; needs `sync.connect` |
| `stop()` | `Promise<void>` | Closes every link, and ends the transfers of blobs this node is making — the passes that send bytes up, the fetches, a request to a signed URL among them (a fetch under way rejects with `ALX_ERR_CLOSED`) — waiting up to five seconds for them to let go. What was owed stays owed, on disk, for the next `start()`. A unit this node hosts goes on serving until the database closes |
| `sync(url?)` | `Promise<Array<{ url, pushed }>>` | Pushes what the peers lack now. A peer on a link that stands whose hello did not go through, or whose feed is closed — refused for a while, or `terminal` — is greeted first and its feed opened from the saved cursor; one whose dial failed is dialed again. Rejects with the first refusal |
| `peers()` | `Array<{ url, node, connected, subscribed, cursor, lastSync, pending, uploads, direct, behind, stuck, terminal, lastError, gaps, direction, granted, caughtUp, bootstrapping }>` | Live view; `granted` is the scopes the last hello granted where they are less than the node asks for, else null; `gaps` is `{ pull, push }`, the streams whose ops were not taken since earlier ones are missing (key → `{ held, offered }`; `ALX_ERR_GAP`), until they go on: `awaitInSync()` does not wait for them; `direct` is whether URLs are asked of the peer for a blob's bytes (`sync.direct`) — false from a URL of its that failed until its next hello; `uploads` is `{ queued, waiting, failed }` — the attachments still owed the peer, those whose bytes this node lacks itself, those whose upload failed (owed: not in sync until they went); `behind` after a failed push until the next recovery, `stuck` once a page failed three times in a row (see [Protocol](../guide/sync-protocol#when-a-page-does-not-land)), `lastError` `{ code, message, at }` or null, `caughtUp` once the host's feed was read to its end (its idle page) and until the next page with ops, `bootstrapping` while a snapshot is joined from it (the vector may be adopted before the `bootstrap` event) |
| `awaitInSync({ signal? }?)` | `Promise<void>` | Resolves once every enabled node is in sync with this one: its link up and greeted, nothing left to push to it (no outbox, no push in flight, not behind, no attachment's bytes going up) and — where it subscribes — its feed read to its end; a node disabled or whose dial failed is not waited for; `signal` cuts the wait short (rejects with its reason) |
| `awaitInitialReplication({ signal? }?)` | `Promise<void>` | Resolves once every enabled node has been in sync at least once since it was dialed — the first handshake and the first lull of its feed (or its push, for a push-only node) |
| `awaitDocumentPushed(sid, { signal? }?)` | `Promise<void>` | Resolves once the newest op this node made for the record is acknowledged by every enabled node it goes to (of the op's scope, taking pushes); at once when this node made none |
| `hosted()` | `Array<{ node, scopes, since, cursor }>` | *`/host`*: every peer with a live `changes` feed here (`scopes` null means every scope) |
| `transfers()` | `Array<{ direction, url, digest, sid, attachment, via, bytes, size }>` | The transfers of a blob's bytes under way, to and from the peers this node dials — an upload, a `fetchBlob`, a `fetchBytes` — each as the [`transfer`](./events) event tells it, with how far it is now; a copy. Empty where none is in flight |
| `sessions()` | `Array<{ node, connections, principals?, undecided? }>` | *`/host`*: every peer greeted here with a live session, how many connections hold one — what a `revoke` reaches — and the ids of the users behind them where the transport knows its callers; a session goes with its socket, and a read that carried its hello leaves none; `undecided` how many of the connections nobody can tell the rights of now |
| `revoke(node, scopes)` | `Promise<void>` | *`/host`*: takes `scopes` back from the peer `node` on every unit of this manager — its live feeds end, it is told at once (`syncom/revoke`), its grant is narrower from here on and its next hello says so (`revoked`); the `revoke` event. `['*']` takes every scope, by whatever name it was granted, and leaves the global records; of a grant of everything the rest is left: `['*', '@a']` is every scope but `a`. It stands until `unrevoke()`. All of that at the call; it resolves once the row of the node (`revoked/<hash>` of the kv) is on the medium, so a restart grants the scopes no more, and rejects with `ALX_ERR_UNPERSISTED` where the medium refused it: the scopes are held back for as long as the process lasts, and are to be said again. `ALX_ERR_READ_ONLY` on a hub that cannot write. Over a shared log the revocation is appended to the topic for every hub to take back (their `revoke` event says `via: 'shared'`) |
| `unrevoke(node, scopes)` | `Promise<string[]>` | *`/host`*: gives `scopes` back to the node that `revoke()` took, every one it lacks for `['*']`; the `unrevoke` event. What its user may have of them it is granted again: a node that is connected is told to greet again (`syncom/greet`) and fetches their records anew, one that is away is granted them at its next hello. Resolves to the scopes the node lacks no more — none for a scope by its name while `'*'` is held back, or where nothing was — once that is on the medium; `ALX_ERR_UNPERSISTED` where it is not, or where the row of the node does not read (but for `['*']`, which writes it anew): nothing was given back. `ALX_ERR_READ_ONLY` on a hub that cannot write. Over a shared log every hub gives them back, but for a revocation another hub made that this one has not heard of yet: that one stands |
| `reauthorize(where?)` | `number` | *`/host`*: what users may have changed — a role taken, a team left: the unit's `scopes` is asked again now for the sessions `where({ node, principal })` answers `true` for (every session without it), and nothing more goes by the answer before. What a user may have no more is over at once, as after a `revoke` but for as long as the answer says so (`syncom/revoke` with `durable: false`); of what it may have more, its nodes are told to greet again (`syncom/greet`). Answers how many sessions were asked. On this hub alone: every server of an application hears of a user by wrpc's `server.rpc.recheck({ subject })`, and one that heard nothing asks after `unit({ revalidate })` |
| `release(node)` | `Promise<boolean>` | *`/host`*: the node nobody's again (`unit({ nodes: 'bind' })`): the next user that greets as it has it — a device handed on, a database moved to another account. Resolves to whether it was somebody's; told to the other hubs of a shared log; `ALX_ERR_READ_ONLY` on one that cannot write |
| `shared()` | `SharedStats \| null` | *`/hubs`*: the [shared log](../guide/server-scaling#serve-every-hub-from-one-log) as this hub stands to it: `topic`, `inbox`, `running`, `cursor` (the consumer's, per topic), `appended` (this node's own log position appended through), `behind`, `words` (what it has to say to the others beside its ops and the topic did not take yet), `asking` (new to the topic, it asked the others what they keep of the nodes and has no answer yet), `stuck`, `shadow` (a read-only hub keeps the vector as the log moved it) and the counts `relayed`, `entries`, `applied`, `forwarded`, `malformed`, `appendFailures`; null without one |
| `unit({ access, scopes, revalidate, nodes, actor, forward, authorizeWrite, prove, relays, query, tracked, pageSize, pageBytes, limits, meta, presence, allow }?)` | router unit | *`/host`*: the procedures a host mounts: `hello`, `push`, `snapshot`, `changes`, `prove` (the key's proof), `bye` (a node leaves a connection that stays open), `blob` (an attachment's bytes, as `allow.blob` serves them), `query` and `count` under `{ query }`, and the inbound event `on.presence` — a peer's [presence](../guide/presence) update, checked (its own node, a scope it asked for, `presence.rate` per second — 20 — signed under `'require'`) and relayed to the scope's room but the sender; the host keeps the newest state per node (`presence.max` per scope, 1 024; for `presence.timeout` ms, 30 000) and hands them to a newcomer at hello — see [Hosting](#unit-options) |
| `presence(instance)` | `() => void` | Carries a [presence](../guide/presence) instance: its updates go to every connected host as the `syncom/presence` event, a host's come back to it, a host hands its room's at hello; returns the function that stops carrying it |

Properties: `storage`, `started`.

Events (contained, like the storage's): `peer` `({ url, connected, node?,
reconnected?, schema? })`, `sync` `({ url, pushed })` after a push and `({ url,
received, applied, skipped, duplicates, gaps, malformed, unsigned, forged,
outOfScope, equivocations })` after a received page, `bootstrap` `({ url, records })`, `error`
(with `.url`; `code: 'ALX_ERR_PAGE_FAILED'` / `'ALX_ERR_STUCK'`
with `cursor` and `attempt` for a page of the feed that could not be applied,
`'ALX_ERR_HANDSHAKE_LOOP'` for a host that keeps answering 428), `start`, `stop`,
`node` `({ url, action: 'add' | 'remove' | 'enable' | 'disable' })`, `connect`
`({ url })` once a link is accepted (before hello), and on the hosting side
`hello` `({ node, scopes, schema, principal? })` once a peer is greeted and `refused`
`({ node, reason, count, principal? })` when a push carried ops it would not take: `reason`
`'scope'` for ops outside the scopes that hello granted — the scope an op
declares, or the scope of the record it writes, before or after it (see
[Scopes](../guide/partial-sync)) — `'forged'` and `'unsigned'` for signatures
refused (see [Signatures](../guide/signing)), `'equivocation'` for
ops that fork their writer's stream (see [Equivocation](../guide/operation-log#who-wrote-it-and-nothing-else-the-hash-chain)).
The dialer's `error`
event also carries `'ALX_ERR_REWOUND'` and `'ALX_ERR_UNDELIVERABLE'` (see the codes below).

Hooks (`createDatabase({ sync: { hooks } })`): `beforeConnect`, `beforeBootstrap`, `beforeSend`, `onRevoke` — see
[Sync hooks](./events#sync-hooks).

### Sync options

`createDatabase({ sync })` — the manager's options (`SyncOptions` in `index.d.ts`). The `telemetry`
option sits beside `sync` on `createDatabase()`, not inside it.

| `sync.…` | Default | Meaning |
| --- | --- | --- |
| `connect(node)` | — | Returns a link (or a promise of one) for a registry node. Required to dial; a read-only database refuses it |
| `autoStart` | `true` when `connect` is given | Dial on open |
| `scope(sid, data)` | `() => '*'` | The scope of a record (see [Scopes](./wire#scopes)) |
| `retention.ops` | `10000` | Ops kept in the log before the oldest sealed segment is dropped; `0` bounds nothing by count |
| `retention.days` | — | Age after which a sealed segment is dropped, by this node's wall clock |
| `retention: 'all'` | — | Keep everything: no segment is ever dropped, so every version stays exact (`history()`, `get(sid, { at })`, a fork at any version) |
| `maxSkew` | `86400000` | How far ahead of this node's clock a peer's stamp may be, in ms — an op's own, every stamp a merge op's meta holds; beyond it the op is `malformed` (`ALX_ERR_SKEW`), and a snapshot record is left out of the join. A stamp a record already holds past it is not observed by a local write either (`clock.skew.ignored`). `Infinity` disables |
| `pendingMax` | `4096` | How much pending work a list or text field takes from a peer's ops that ran ahead of what they depend on — runs waiting for their anchor, cuts and extensions for their run, registers and switched-off marks for elements not here — before an op is refused (`ALX_ERR_OP_REFUSED`, reason `bound`, with `detail`, `count` and `max`). A refusal is final on this node, so a mesh with several hosts raises it rather than lowers it. `Infinity` disables. A snapshot block past it is not taken as state |
| `signatures` | `'verify'` | `'verify'`, `'require'` or `false` — see [Modes](./wire#modes) |
| `rewind` | `'report'` | A host that holds more of this node's own streams than its log (`ALX_ERR_REWOUND`): `'report'` moves them past the host's only on proof — this node's own op at the seq, signed by its key — `'adopt'` on the host's word. See [The dialer](./wire#the-dialer) |
| `maxOutbox` | `10000` | Ops queued for one peer beyond this are dropped and the peer is `behind`; the recovery pushes what it lacks from the vector |
| `maxPageBytes` | `268435456` (256 MiB) | The bytes one streamed snapshot page may carry while bootstrapping (`Infinity` for no bound); past it — or a page without its records, or a cursor that does not move on — the bootstrap stops with `ALX_ERR_BAD_PAGE` |
| `log.rollAfter` | `64` | Groups of appends per sealed segment |
| `pageSize` | `500` | Ops per push. What a host serves per page — snapshot records, `changes` ops — is its own `unit({ pageSize })` |
| `authorizeWrite({ op, peer, current, after })` | — | The host's rule on what a peer may write: every unit's unless the unit names its own, and the writer's over a shared log's inbox (see [`unit()` options](#unit-options)) |
| `hooks` | — | `beforeConnect`, `beforeBootstrap`, `beforeSend`, `onRevoke` — see [Sync hooks](./events#sync-hooks) |
| `sharedLog` | — | A log shared by the hubs of a mesh — a broker's log (wrpc's `BrokerLog`) or `mongoSharedLog()` — alone or as `{ log, topic, inbox, stopWait }` (`topic` `'syncom'`, `inbox` `<topic>.inbox` or `false`, `stopWait` 5000 ms): every op this node accepts goes to the topic, the other hubs' are applied from it, `changes` is served from it, a read-only hub hosts over it — see [The shared log](./wire#the-shared-log) |
| `direct` | `false` | Ask the hosts this node dials for URLs to a blob's bytes in place of the bytes (`syncom/blob`, `syncom/blobPut` with `direct: true`): a host that answers them (`unit({ direct })`) signs one, and the bytes go between this node and the host's store with the platform's `fetch`, never over the link. `true` is `{ get: true, put: true }`; `get` and `put` turn a direction off (both off is `false`); `fetch` the function used (`globalThis.fetch`); `origins` the origins a URL may have — the WHOLE list where any is named (`'http://127.0.0.1:9000'`: a store served over plain http); none named, a URL is `https:` and, under Node.js, to no address written as numbers, no loopback and no name of a private network (a name that resolves to one is the `fetch`'s to guard); `timeout` how long no byte may move before a transfer is given up, in ms (`30000`) — in a browser, where an upload's body is a `Blob` that goes unseen, how long the upload has for every mebibyte of it. A URL is held to that policy, followed through no redirect and sent no credentials; one that does not give or take the bytes is `sync.direct.failed`, the same transfer goes over the link, and that host is asked for no URL until its next hello ([wire](./wire#blob)). A download is hashed as it is kept, like any other. In a browser a blob past 64 MiB is uploaded over the link |

### `unit()` options

`db.sync.unit(options)` — what a host mounts on a wrpc router as `syncom` (`SyncUnitOptions` in
`src/sync/sync.d.ts`). The procedures and their refusal codes are in [The procedures](./wire#the-procedures).

| Option | Default | Meaning |
| --- | --- | --- |
| `access` | `'session'` | wrpc's access level, applied to every procedure |
| `scopes(principal, hello)` | none; required where the database has a `sync.scope` | What the user behind a peer may have here: an array of scopes, `'*'` among them for every one, `[]` for the global records alone — or a promise of it. `principal` is wrpc's `context.principal` (who calls, under the server's `auth`; `null` where nobody signs in), `hello` what the node said of itself, its vector left out (`node`, `scopes`, `schema`, `kinds`, `scoped`, `direction`). The peer is granted what it asked for of the list, all of it where it asked for everything, and hello says so where that is less (`granted`). Asked again while the session lasts (`revalidate`). No list (`undefined`, `null`, `false`) is 403 `UNAUTHORIZED`; a function that throws takes nothing away and lets nothing through: a call is 503 `UNDECIDED`, a feed waits and loses nothing, and the function is asked again for that peer after 1 to 30 s, however often it calls, or at `reauthorize()`; an error with a `code` of 400 to 599 is the function's own answer. `'*'` in place of the function: everybody may have everything. At most 64 answers are waited for at once, each for 30 s, past which nobody can tell |
| `revalidate` | `60000` | How long an answer of `scopes` stands at most, in ms (up to a tenth less, at random, so that the peers greeted together are not all asked about together): past it the function is asked again before the next thing is taken from the peer or sent to it (a feed at rest costs nothing); `0` for at hello alone. wrpc's `recheck()` asks at once. A scope the user lost is left as a revoke leaves it, but not for good: the rooms, the feed, and `syncom/revoke` with `durable: false`, at which the dialer greets again; for one the user has more it is told `syncom/greet`, once a hello |
| `nodes` | `'bind'` | Whose a node is, where the transport knows its callers (a `principal`; without one nobody is asked). `'bind'`: the first user a node greets as has it, by the principal's `id` (a string; none is the host's own fault, 500 `PRINCIPAL_ID`), kept in the database for every instance and, over a shared log, every hub; another user greeting as it is 403 `NODE_CLAIMED` until `sync.release(node)`; a hub that cannot write gives none away (403 `READ_ONLY`). With `prove: true` a node is bound once its key is shown. `'prove'`: the holder's of its key, which turns `prove` on. `'app'`: the application's to say. Whatever it is, a user's node pushes its own ops alone — another node's is refused as `'forged'`, neither logged nor relayed — unless `relays` names it |
| `actor(principal)` | `principal.id` | The only name an op of a user's node may carry as its author (`op.actor`); an op that names nobody passes. Any other is refused as `authorizeWrite` refuses one (`reason: 'actor'`), asked after it. `false` holds it to nobody. The ops a relay hands on carry the names their writers gave |
| `forward(principal)` | none | On a hub that cannot write: what of the user goes with a push to the hub that lands it, beside its `id` — the fields that hub's `authorizeWrite` reads of `peer.principal`, such as `({ roles }) => ({ roles })`. They are written to the shared log's inbox as they are, for as long as the broker keeps it: never a token. Without it the id alone goes |
| `authorizeWrite({ op, peer, current, after })` | `sync.authorizeWrite` | (`peer` is `{ url, node, principal? }`: the node, and who is behind it where the transport knows.) Asked of every pushed op before it is applied or held, with the record as it is here and as the op would leave it — for an op held for a newer schema version, and a record nothing of which is applied here, as it will be once what is held of it lands: `false` refuses the op — logged as a withheld scrub (skipped, scrubbed, `withheld`), relayed as a no-op that applies nowhere, a purge included, no gap — and the push's answer names it (`refused`, `reason: 'rule'`, with the record as the host holds it and the op's `actor`), so the pusher sets itself straight (`ALX_ERR_WRITE_REFUSED`). A sealed record at the host is skipped before the rule is asked. A throw fails the page |
| `limits` | `{ opsPerPush: 10000, rowsPerQuery: 500 }` | Per-peer limits checked in `push`: a page over `opsPerPush` or `bytesPerPush` (the JSON length of its ops) is 413 (`OPS_PER_PUSH` / `BYTES_PER_PUSH`); a peer over `opsPerSecond` (a token bucket per peer, refilled at that rate, holding one second's worth) is 429 (`OPS_PER_SECOND`); `rowsPerQuery` bounds a thin client's read; `bytesPerBlob` the bytes one `syncom/blobPut` carries (413 `BYTES_PER_BLOB`; 64 MiB where the unit says nothing, and never more than the host's blobs store takes for one blob — `Infinity` leaves that cap alone); `blobsAtOnce` and `blobsPerPeer` how many transfers of a blob's bytes the unit carries at once, in all and for one node (503 `BUSY` past either, which a dialer asks again; whole numbers, and NO default: a unit that names neither takes as many as are asked of it — see [what a server holds](../guide/attachments-s3#bound-what-the-server-holds-at-once)). `Infinity` lifts a limit. The `syncom.ops.limited` metric counts refusals by reason (`ops`, `bytes`, `rate`); `nodesPerUser` how many nodes one user may have under `nodes: 'bind'` (429 `NODES_PER_USER` for the next, until `sync.release(node)`; no default) |
| `pageSize` | `500` | Records per snapshot page, ops per `changes` page |
| `pageBytes` | `4 MiB` | Above this a snapshot page is sent inline rather than streamed |
| `tracked` | built in | wrpc's `tracked()`; the built-in produces the same shape |
| `meta` | — | Copied onto every procedure, for a wrpc `onRequest` hook to read as `context.procedure.meta` |
| `prove` | `true` under `signatures: 'require'` | Ask every peer to prove it holds the key that is its node id: hello answers a `challenge`, the peer signs it (`syncom/prove`, the dialer does so by itself), and until then push, snapshot, changes, query, count and blob are 403 `UNPROVEN` (a bad signature 403 `BAD_PROOF`). Needs the signing plugin |
| `relays` | none | The node ids whose word this host takes, from a push, of what the state they push covers. A node that reads one host and pushes to another hands over the first one's state, and then its later ops, which the second takes only if it knows what came before them: without its word they are a gap there (`ALX_ERR_GAP` at the pusher). Name your own servers alone — a node named here can have a third node's ops dropped — and it needs `prove: true`, since a node id is a claim until its key is proved (an `ArgumentError` otherwise) |
| `query` | `false` | Serve `query` and `count`: a thin client's read of this host's records through the query plugin, in its scopes, within `limits.rowsPerQuery`; never a sealed record. `true` is `{ regex: false }` (a `$regex` from the wire is 400 `REGEX`); `{ regex: 'safe' }` takes a pattern with no nested quantifier, no quantified alternation, one unbounded quantifier (and eight in all) at most, no backreference or lookaround, run over a value's first 1 000 characters; `{ regex: true }` any. A call may carry its hello (`hello: { node, scopes }`) for a stateless transport |
| `allow` | `{ push: true, changes: true, snapshot: true, blob: 'named' }` | Which procedures this unit serves: `push` off is 403 `READ_ONLY`, `snapshot`, `changes` or `blob` off 403 `NOT_SERVED`. `blob` `'named'` (`true`) serves a digest only to a peer that names a live record in its scopes holding it; `'any'` by digest alone |
| `direct` | `false` | Answer a peer that asks for one a URL its store signed in place of a blob's bytes — a GET for `syncom/blob`, a PUT for `syncom/blobPut` — and a link for a reader (`link: true`, what `db.attachments.url()` asks). `true` is `{ get: true, put: true, expires: 60, maxExpires: 3600 }`; `get` and `put` turn a direction off (links go with `get`); `isPublic({ sid, name, entry, data, node })` → `true` says an attachment is public over a store that publishes — the last word for this unit's peers, whatever its register says; without it the node's rule decides (`attachments({ isPublic })`), and without that the store's `publicAccess`; it rules this unit alone, never the node's own `url()`, `publish()` or `sweep()` — and then its link is its published copy's URL (`expires: null`, `public: true`), and what this unit takes of it is published at once; `expires` is how many seconds a transfer's URL and a link asked without a time are good for, `maxExpires` the most a link may ask — whole seconds, 1 to 604800, `expires` within `maxExpires`. An `ArgumentError` where the database's blobs store neither signs URLs (`s3Blobs({ presigner })`) nor publishes copies (`{ publicUrl }`). A URL is signed only after the door of the bytes themselves, a PUT for exactly the size and the SHA-256 of the blob; that an upload went is never believed — the store is asked ([wire](./wire#blobput)) |
| `presence` | `{ timeout: 30000, rate: 20, max: 1024 }` | The unit's inbound event `on.presence`: a peer's [presence](../guide/presence) update — its own node's, of a scope it asked for, at most `rate` a second, signed under `'require'` — relayed to the scope's room; the host keeps the newest state per node (`max` per scope, for `timeout` ms) and hands them to a newcomer at hello |

### `SyncomError`

What syncom rejects with when an operation cannot be done: `name`
`'SyncomError'`, a `code` from the table below, the fields the code lists,
and `cause` when an underlying error exists. Every code starts with
`ALX_ERR_`, as every Alexis library's does. `HookError` and `ValidationError`
are `SyncomError`s; the union of their codes is the `SyncomErrorCode` type.

The two other kinds are `TypeError`s, so `instanceof TypeError` holds for
both:

- an **`ArgumentError`** is a wrong argument, option, definition or hook
  result — a bug in the calling code: `name` `'ArgumentError'`, `code`
  `ALX_ERR_INVALID_ARGUMENT` whatever the argument. Every "a `TypeError`" of
  this reference without a code is one. `@alexify/syncom/order` throws its
  `RangeError` twin, an `ArgumentRangeError`, with the same code;
- a **`DataError`** is a value that came from data or configuration rather
  than from the calling code — a sid typed by a user, a `$type`, a version, a
  blob past the cap, the chain or a plugin missing: `name` `'DataError'`, a
  code from `DataErrorCode` (the rows below that say "a `TypeError`"), and
  `details`, the fields the row lists or `null`.

All four classes are exported from the package root; `ErrorCode` is the
union of every code. Each takes `(message, options = {})`, as `Error` does:
the code and the fields go in `options` beside the standard `cause`, which is
set only when it is not `undefined` —
`new SyncomError('Record x not found', { code: 'ALX_ERR_NOT_FOUND', sid: 'x' })`
lays `sid` on the error beside its `code`, `new DataError(message, { code,
details })` keeps `details` whole, and `new ArgumentError(message, { cause })`
has its one code already. `HookError` and `ValidationError` set their code
themselves.

| Code | Raised by | Fields |
| --- | --- | --- |
| `ALX_ERR_CLOSED` | any write, `applyPatches()`, `tag()`/`untag()`, `repair()`, `applyRemote()`, `mergeSnapshot()` or `adoptVector()` after `close()`; a text handle's edit (`openText()`) once its `close()` was called; `sync.fetchBlob()`, `sync.fetchBytes()` and an attachment's read under way when replication stopped (`stop()`, `close()`); `db.locks.request()` after `close()`, a request still waiting at `close()`, and one whose lock `close()` let go of while its `fn` ran (`lock.signal` aborted with it), whatever `fn` answered; `shared.locks.request()` after the facade's `close()` | — |
| `ALX_ERR_CLOSE_FAILED` | `close()`: more than one of its steps failed — the sync stop, the seal (the landings, the catalog, the log), the lock's release, the engine's close; every step ran all the same, the lock released and `close` said (one failure is thrown as it is) | `errors`, `cause` (the first) |
| `ALX_ERR_ABORTED` | the IndexedDB engine: a transaction the browser aborted without naming an error (a `versionchange`, the tab going); a write set, a log group | — |
| `ALX_ERR_REPAIRED` | the `cause` of a text handle's `ALX_ERR_UNLOGGED` when its record was made again from the log (`repair`) under it: what it held is dropped | `sid` |
| `ALX_ERR_IN_HOOK` | a write issued from inside a write or apply hook (the `cause` of the `HookError` the operation rejects with) | — |
| `ALX_ERR_IN_TRANSACTION` | a write issued through the database from inside `transact()`'s or `modify()`'s function, which holds the mutation queue the write would wait for — write through `tx`, or return the record. Told by the function's async context (Node); in the browser such a write is not told from one made meanwhile and waits for the queue the function holds | — |
| `ALX_ERR_EXISTS` | `insert()` (the database's, a collection's, `tx.insert()`, an encrypted one too) and `bulkInsert()` of a record whose data names the sid of a live record — the entity's composite sid, or the sid field's value; decided inside the queue | `sid`, `entity` |
| `ALX_ERR_NOT_FOUND` | a write under a list element or a tree node that is not there (`items/<name>/body` with no element `name`: `sid`, `field` the list or tree, `elem` the name); `update()`, `swap()`, `modify()` on a record that is absent, deleted or purged — a collection's `update()` and `modify()` too, which hand the write to the database; a collection's `update()`, `delete()`, `modify()`, `document()` on a record of another collection, and its `bulkRemove()` on a sid absent or of another collection (that row's verdict); `treeMove()` with an `after`/`before` sibling not under the parent; `joinBlock()`, `updateBlock()`, `setAt()` on a text at a slot that is no block marker and no embed; `attachments.put()` on a record that is not there | `sid` alone for a record absent, deleted or purged (from the database's `update()`/`swap()`/`modify()`, and a collection's `update()`/`modify()` of one); `sid`, `entity` (the collection's) where a collection refused the record as another collection's — `update`, `delete`, `modify`, `document` — and from `bulkRemove` for an absent one too; `sid`, `field`, `elem` under an element or node; `sid`, `field`, `node` (the sibling) for a tree; `sid`, `field`, `index` for a text's slot |
| `ALX_ERR_FIELD_KIND` | `openText()` on a field that is not a text, `update()`/`set()` on a counter, set, list, text or tree field, `inc()` on a register, set, list, text or tree field, `add()`/`remove()` on a register, counter, list, text or tree field, `splice()`/`push()`/`updateText()` on a register, counter, set or tree field (and a string on a list, an array on a text), `move()` on anything but a list, `setAt()` on anything but a list or a text, `mark()`/`unmark()`/`unmarkById()`/`insertEmbed()`/`splitBlock()`/`joinBlock()`/`updateBlock()` on anything but a text, `treeMove()`/`treeRemove()` on anything but a tree — the patches of `applyPatches()` alike; a list or text op past a bound of the field — pending work (`sync.pendingMax`, 4 096), a run (1 048 576 slots), the field as a whole (4 194 304 slots; see [Costs and limits](./text#costs-and-limits)), a splice whose cut names more than 65 536 ranges (one per run a deleted stretch crosses: delete in parts, or `compact()` first) or a `mark()` on a text that holds 65 536 marks already (a `move()` counts its position run against the field); a `treeMove()`/`treeRemove()` on a tree field that holds 65 536 moves already; an `inc()` that would take this node's sum of the counter past ±`Number.MAX_SAFE_INTEGER` | `field`, `kind` (`'register'`, `'counter'`, `'set'`, `'list'`, `'text'`, `'tree'` — or `'bound'`, with `detail` (`'pending'`, `'run'`, `'field'`, `'cuts'`, `'marks'`, `'moves'`, `'counter'` or `'paths'`), `count` and `max`); `prefix` when the field lies under a prefix a counter, a set, a list, a text or a tree holds |
| `ALX_ERR_OUT_OF_RANGE` | `splice()` past the length of a list or text field — the index, or the index plus the count; `setAt()`/`move()` at an index the list has not; `mark()`/`unmark()` over a range the text has not; `treeMove()` to a place that would read below the 512 levels a tree shows, or between neighbours with no room left for another fractional index | `sid`, `field`, `index`, `count`, `length`; for a tree `node` and `depth`, `max`, or `reason: 'fi'`, `length`, `max` |
| `ALX_ERR_STALE` | `applyDelta()` with `expect` on a text field that reads otherwise inside the mutation queue — a peer's edit landed between the reading the delta was made over and the delta; nothing written | `sid`, `field` |
| `ALX_ERR_SURROGATE` | `splice()`, `mark()`, `unmark()` or `cursor()` on a text at an index between the two halves of a surrogate pair (a character outside the BMP) — decided inside the mutation queue, against the text as it is; `updateText()` never makes one, its diff keeps a pair whole, and a string with a lone half is a `TypeError` | `sid`, `field`, `index` |
| `ALX_ERR_CYCLE` | `treeMove()` to a parent that hangs under the node — decided inside the mutation queue, against the tree as it is (the node itself as its parent is a `TypeError`) | `sid`, `field`, `node`, `parent` |
| `ALX_ERR_HISTORY_GONE` | `get(sid, { at })`, `diff()`, `restore()` for a version the log cannot give exactly, `history({ before })` with an event id of another incarnation: `reason` `'compacted'` (dropped entries the version depends on, or a cut before anything retained), `'scrubbed'` (a cut before a purge), `'merge'` (a stamp below a joined snapshot), `'epoch'` (an event id of another incarnation) | `sid`, `reason` |
| `ALX_ERR_INVALID_VERSION` | `get(sid, { at })`, `diff()`, `restore()` with a version of the wrong shape, or an event id this log has not reached; `history({ before })` with a malformed event id (a `TypeError`) | — |
| `ALX_ERR_TAG_EXISTS` | `tag()` of a name in use | `tag` |
| `ALX_ERR_TAG_NOT_FOUND` | `untag()`, `at()`, `get(sid, { at: { tag } })`, `diff()`/`restore()` at `{ tag }` of a tag this node has not — or of one whose catalog could not be read when first used, which a tag view's reads (`has()`, `list()`, a collection's `get()`/`select()`/`count()`, `snapshot()`) find too (the tag is dropped then, with a `tags.dropped` warning) | `tag` |
| `ALX_ERR_BRANCH_EXISTS` | `branch()` (`@alexify/syncom/branch`) at a path that holds a `branch.json`, or any file — another storage, say — already: a branch opens in a new directory | `path` |
| `ALX_ERR_ENCRYPTED` | `openText()` on an encrypted record; any op beyond a whole-record write — `inc()`, `add()`, `remove()`, `splice()`, `push()`, `updateText()`, `setAt()`, `move()`, `mark()`, `unmark()`, `unmarkById()`, `insertEmbed()`, `splitBlock()`, `joinBlock()`, `updateBlock()`, `treeMove()`, `treeRemove()` — on an encrypted record; `get(sid, { at })` (not at a tag), `history()`, `diff()`, `restore()`, `compact()` of one: it has no past in the log; `{ encrypted: true }` on a replicated record; `db.attachments.put()` on a sealed record (`sid`): the blobs store holds bytes in the clear, which the record's key does not cover | `sid` (from `attachments.put()`) |
| `ALX_ERR_INTEGRITY` | a read (`get()`, `has()`, a cursor) or a write (it loads the record first) of a record whose file fails its chain block check, under `integrity: 'verify'`, or cannot be parsed at all (a file torn by a crash; `repair(sid)` rebuilds it) | `sid`, `cause` (the parse error, where there is one), `reason` (`'unreadable'` for a record the medium holds as no record) |
| `ALX_ERR_CORRUPT` | `createDatabase()` when `node.json`, `schema.json` or `.blockchain.json` cannot be read, or a log file that is there fails to read (an I/O error, its `cause`; `file`); `tag()` while `tags.json` cannot be read — the open went on without tags, kept the file as `tags.corrupt.json` and keeps the copies the tags would need under `tags/.pending/` until the file is repaired; `db.attachments.sweep()` meanwhile, which cannot tell what the tags name and takes nothing (`{ tags: false }` sweeps without them); `branchInfo()` and `drop()` (`@alexify/syncom/branch`) when `branch.json` cannot be read or is no branch file; `db.local.get()` (`@alexify/syncom/local`) of a document that does not parse (`key`); the files engine's `db.uniques` reading a reservation file that does not parse | `cause`; `file` from `tag()` and `sweep()`; `key` from `db.local`; `key` (the reservation's file) from `db.uniques` |
| `ALX_ERR_DOWNGRADE` | `createDatabase()` with `ahead: 'hold'` and a schema version below the one the directory ran | — |
| `ALX_ERR_LOCKED` | `createDatabase()` while another instance holds the directory — at once under `lock: 'fail'` (before the engine opens where that instance is a writer of this process: `is open in this process already`, unless `closeDuplicates`), after `lock.timeout` ms under `'wait'`; over an engine with a lease of its own (MongoDB), while another instance holds the lease; `db.locks.request()` (`@alexify/syncom/locks`) whose name another instance, or an earlier request of this one, still holds after `timeout` ms (60 000 by default: `Lock <name> of <path> is still held after <timeout> ms`) — never under `ifAvailable`, which runs `fn(null)` instead | `path`; `lock`, the name, for a named lock; `holder` (`{ pid, host, since, ttl }`) where the medium says who holds it — the database's `lock.json`, MongoDB's lease, a named lock (its lock key or MongoDB's document; Web Locks name nobody), the slot an instance named — at once and after a wait alike; `reason: 'busy'` where MongoDB's last take ran out of its time behind a transaction that keeps the document (no holder read: a frozen holder's, or one that writes on) |
| `ALX_ERR_READ_ONLY` | any write, `applyRemote()`, `mergeSnapshot()`, `transact()`, `tag()`, `repair()` on a database opened with `readOnly: true`, or on a writer whose lease was lost (`lease: true`); `sync.unit()` on either without a shared log (`reason: 'hosting'`): its log and vector are as of its open, so it hosts a feed from a [shared log](../guide/server-scaling#serve-every-hub-from-one-log) alone | `path`, `lease`; `reason` from `sync.unit()` |
| `ALX_ERR_REVOKED` | the manager's `error` event: this node has scopes of a host no more — the host took them back from the node (`syncom/revoke`, or hello's `revoked`: `durable: true`) or its user may have them no more for now (hello's `granted`: `durable: false`); the registry entry asks for them still (`granted` is what it has), and they come back whole once a hello grants them again; `onRevoke` ran or the records of those scopes were forgotten, and the feed is opened again | `scopes`, `node`, `durable` |
| `ALX_ERR_UNPROVEN` | the manager's `error` event: a host asked for a proof of this node's key (`challenge`) and this node has no signing key (the signing plugin); nothing is pushed to or taken from it | `url`, `node` |
| `ALX_ERR_WRITE_REFUSED` | the manager's `error` event: a host refused an op this node pushed, and took it as a withheld scrub — its `authorizeWrite` said no (`reason: 'rule'`), the op names another author than the user behind this node (`'actor'`), the record's scope there is not this node's to write or not the one the op says (`'scope'`), or the op's schema version is too far ahead (`'ahead'`). One of its own, `own: true`, whose record the host handed over is undone here (`undone`): the record as the host holds it with what this node wrote since, the op withheld in this node's log as in theirs, no op made of it. It stands (`undone: false`) where the host hands over no record — one outside this node's scopes, a version —, where it is a `purge`, where the host holds fewer kinds and this node's log does not reach back to the record's beginning. One of another node this one relayed is undone and reported the same way (`own: false`), and whoever had it from this node undoes it as its feed says so: its writer with this error, the others with none | `origin`, `seq`, `sid`, `op` (as it was; null once the log let go of it), `current` (the record as the host holds it, null for none or for one it hands not over), `own`, `undone`, `touched` (the fields, or null for the whole record), `reason` |
| `ALX_ERR_SHARED_LOG_FAILED` | the manager's `error` event, on a hub over a shared log (`sync.sharedLog`): an append failed (`reason: 'append'`, once per run — what the log holds since the watermark is appended again once the log answers), it did not take what the hub says to the others beside its ops (`'word'`, once per run of a kind: said again until it does; `words` says how many of each kind wait — a `revoked` among them is one the other hubs do not go by yet), nobody told a hub with no place in the topic what the others hold back from the nodes, though others wrote there (`'unanswered'`: `hubs`, the silent ones; this hub may grant what one of them took back), the watermark is below what the log retains (`'lost'`), the consumer's cursor names a position the log no longer has — trimmed past, or another log's (`'gone'`: read from the oldest entry; `cursor`), an entry failed to apply three times (`'stuck'`: nothing past it is taken until `sync.stop()` and `start()`; `cursor` its id), the topic holds ops past what this hub has of their streams (`'gap'`, once a stream: `streams`, `{ [key]: { held, offered } }`; they are not taken), a snapshot's marker was not reached in time (`'marker'`), the log was stopped under a waiting snapshot (`'stopped'`) | `reason`, `topic`, `cursor`, `appended`, `streams`, `words`, `hubs`, `cause` |
| `ALX_ERR_TARGET_NOT_EMPTY` | `copyEngine()` (`@alexify/syncom/engines`) when the target engine already holds a database at `path` (`node.json`, or a record) | `path` |
| `ALX_ERR_MOVED` | `createDatabase()` of a directory whose database `rotateAtRest()` copied elsewhere: `moved.json` in its root namespace names where (`to: { path, engine }`), and the directory opens nowhere until `dropDatabase()` takes it — the same node never writes in two places; `copyEngine()`/`rotateAtRest()` of such a source the same (`path`, `to`) | `path`, `to` |
| `ALX_ERR_BLOBS_UNSUPPORTED` | `copyEngine()` (and `rotateAtRest()`) when the target engine has no blobs store while the source holds blobs — refused before anything is written, never a copy whose registers name bytes nowhere; `sync.fetchBlob()` on a node whose engine keeps no blobs: there is nowhere to fetch a blob into (`fetchBytes()` answers the bytes) | `engine`, `blobs` — `copyEngine()`'s: the target engine's name and how many blobs the source holds; none from `fetchBlob()` |
| `ALX_ERR_BLOB_STORE_FAILED` | a blobs store over a service (`s3Blobs()`, `@alexify/syncom/s3`) — so `db.attachments.put()`, `get()`, `has()`, `sweep()`, a hub's `syncom/blobPut` and `syncom/blob`, `copyEngine()` and `dropDatabase()` over it: the service refused what was asked, or did not answer. `reason` is the service's own word (an AWS SDK error's `name`: `AccessDenied`, `NoSuchBucket`, `SlowDown`…), `'response'` for an answer that was wrong (a list page that says there is more and not where), `'unknown'` for an error of no name; `operation` is what was asked — of the blobs `get`, `has`, `list`, `put`, `remove`, `size`, `read`, `write` (a session's upload, its commit) or `abort`; of a signed URL `presign` or `check`; of a published copy `publish`, `published` or `unpublish` — `key` the object's key (the prefix asked under, for a list and a request that removes many); `retry` says whether asking again may help — no answer at all, a 5xx, a 429, what the client marks retryable. A blob that is not there is no failure (`null`, `false`) | `statusCode`, `reason`, `operation`, `key`, `retry`, `attempts`, `cause` |
| `ALX_ERR_BLOB_SESSION_EXPIRED` | `commit(digest)` of a blob's write session (an engine's `blobs.write()`, the S3 store's) more than 12 hours after the session began: from then on `collect()` may take its parts away, so nothing is committed and what it wrote is removed. Whoever was writing the stream starts again | `age`, `max` |
| `ALX_ERR_SCHEMA_MISMATCH` | `importJSON()` (`@alexify/syncom/dump`), before anything lands: a live record of a newer schema version than this database runs, inserted (`reason: 'version'`; `force` does not take it), or a dump of this version made under another schema hash, without `force` (`'hash'`) | `reason`, `expected`, `given` — the versions, or the hashes |
| `ALX_ERR_PIPELINE_FAILED` | the database's `error` event when a pipeline's handler threw (`@alexify/syncom/pipeline`): the pipeline stopped before the turn, its checkpoint stays, `start()` hands the turn over again | `pipeline`, `eventId`, `cause` |
| `ALX_ERR_REPLICATION_FAILED` | a connector's `error` event (`@alexify/syncom/connector`): a pull or push handler threw, or the landing of what it answered failed (`direction`), tried again after `retryIn` ms (`retryTime` doubled per failure in a row up to `maxRetryTime`, with jitter); `start()` on a canceled connector, `reSync()` on one not active (`direction` null) | `direction`, `connector`, `cause`, `retryIn` |
| `ALX_ERR_SYNC_FAILED` | the sync manager's `error` event, for a failure on the way to a peer that is no `Error` the link or `connect()` could hand on as it is (a string, `undefined`, a frozen error): wrapped, the value as the `cause` | `url`, `cause` |
| `ALX_ERR_ENGINE_UNREACHABLE` | `remoteEngine()`/`connectEngine()` (`/syncom/engines`): the served side is gone — its port closed or its worker exited (`reason: 'closed'`), or a call waited past `timeout` ms (`reason: 'timeout'`, `ms`) — every call waiting fails so, and every call after. Also `mongoEngine({ transactionTimeout })`: a transaction the driver kept running again — a conflict that does not end, a server that is away — given up at the bound, nothing landed (`reason: 'timeout'`, `tries`, the last failure as `cause`). And `sqliteEngine()`: the file's write lock was not had within `busy_timeout` (5 s) — another connection held it, a process in a long transaction or a backup (`reason: 'busy'`, `ms`, SQLite's own failure as `cause`): nothing of the write landed, the instance writes on | `reason`, `ms` |
| `ALX_ERR_NOT_LEADER` | `shared.sync`, `shared.serve()` or a write without a channel on a follower of `@alexify/syncom/shared`: replication, the served writers and a write of its own are the leader's | `path`, `what` |
| `ALX_ERR_LEADER_LOST` | a follower's write (`@alexify/syncom/shared`) that reached no leader within `failover` ms — the leader gone and none elected in time, or a channel answering nothing readable (`method`, `id`, `attempts`, `cause`; `maybeApplied` true where a call that may have reached a leader was never answered) — or one tried again at a leader that never saw it (`ALX_ERR_CALL_UNKNOWN` as the `cause`: the leader changed between the call and its retry, `maybeApplied: true` — read the record before writing again); `openShared()` on a fresh path whose elected instance wrote no identity within `failover` ms (`reason: 'fresh'`) | `path`, `method`, `id`, `attempts`, `maybeApplied`, `reason`, `cause` |
| `ALX_ERR_CALL_UNKNOWN` | the leader's `serve()` answer to a forwarded call flagged `retry` whose id this leader never saw (it keeps the answers of the last 256 calls per follower, 64 followers, for this `serve()`): the call is never run; the follower turns it into `ALX_ERR_LEADER_LOST` with `maybeApplied` | `id`, `method` |
| `ALX_ERR_PROMOTE_FAILED` | the shared facade's `error` event: the instance elected could not open the database as the leader — `ALX_ERR_LOCKED` past the retries, the engine's error — so it yielded the election (the next in line leads), and asks again after a backoff (`attempt`, counted up per failure in a row) | `path`, `attempt`, `cause` |
| `ALX_ERR_QUOTA` | a log append refused for want of room: the medium is full (node:fs's ENOSPC, the browser's QuotaExceededError, SQLite's SQLITE_FULL, better-sqlite3's or node:sqlite's — on the error or a `cause` under it), the platform's error as `cause`; the write is refused whole, its seqs taken back, and the next append goes once there is room (`db.quota()`, `db.persist()`) | `cause` |
| `ALX_ERR_BLOB_UPLOAD_FAILED` | the manager's `error` event: a host did not take the bytes of an attachment this node pushed the entry of (`syncom/blobPut`) — it refused them (400, 403, 404, 413: final, `retry: false`, never asked again — a hub whose lease was lost among them, 403 `READ_ONLY`) or the call failed on the way (`retry: true`: owed — tried again once it has waited, a second doubling to a minute, at the next sign of life on the link or by `sync()`, and at a reconnect's or a restart's hello — a stream the transport broke and a host whose store failed among them, 503 `STREAM_STALLED` and `STORE_FAILED`, and a failure of this node's own store under the upload, the store's error as the `cause`); never fails the push. A follower hub's "not yet" (425) is not reported: the entry waits for the hub's next idle page | `digest`, `sid`, `attachment`, `cause`, `retry`, `attempt` (how many uploads of it failed) |
| `ALX_ERR_DIRECT_FAILED` | a direct transfer (`sync.direct`): the URL a host answered was not asked, or the request to it failed — `reason` `'url'` (of no origin of `origins` where any is named; else not `https:`, or under Node.js an address written as numbers, a loopback or a private name; a user or a password in it, an upload that is no PUT, a header that is neither the store's own nor a type of `application/octet-stream`), `'status'` (`statusCode`: the store's answer), `'stalled'` (no byte moved for `timeout` ms), `'network'` (the platform's `fetch` failed: `cause`) or `'mismatch'` (a download came, and was not the digest's bytes). Never thrown to a caller: logged as `sync.direct.failed`, and the bytes go over the link instead | `reason`, `statusCode`, `cause` |
| `ALX_ERR_BLOB_URL_UNAVAILABLE` | `db.attachments.url()` and `sync.blobLink()`: nobody signs a URL to the blob — this node's blobs store signs none or lacks the bytes, and no connected peer answered one (`asked` of them; `cause` the last one's refusal — 403 `NO_LINKS` from a host that hands out none, 404 where it may not or cannot serve the blob, 503 `SIGN_FAILED`, or `ALX_ERR_DIRECT_FAILED` `url` for an answer that is no URL to hand on); `asked: 0` with no peer connected or without the sync plugin | `digest`, `asked`, `cause`; `sid`, `attachment` without the sync plugin |
| `ALX_ERR_BLOB_NOT_FOUND` | `db.attachments.get()` and `stream()`: the record names bytes this node lacks and no connected peer served (`sid`, `attachment`, `digest`, and what the fetch said: `asked`, `busy`, `failed`, `cause`), or `fetch: false`; `sync.fetchBlob(digest)` and `sync.fetchBytes(digest)`: no connected peer holds the blob, or none served it now (`digest`, `asked` — the peers asked — `busy` — how many of them said to wait: a transport's 429, a host's 503, which is no word on the blob — `failed` — how many failed on the way: a stream that broke, a link's failure, bytes that were wrong — `cause`, the last peer's reason); an engine's `blobs.read()` and its chunks: the blob was removed while it was read — under its chunks, or between the two asks of a read sealed at rest (`digest`) | `sid`, `attachment`, `digest`, `asked`, `busy`, `failed`, `cause` |
| `ALX_ERR_BLOB_MISMATCH` | `db.attachments.get()`, and `stream()` or the iteration of its `bytes`: the bytes under the register's digest are not what the register says — a plain blob of another `length` (`reason: 'length'`), a compressed one that inflates past `length` (`'inflated'`: the inflating stops there, nothing is inflated whole on a register's word) or to another length; `copyEngine()`: a blob of the source whose read gave other than the bytes it said (`digest`, `reason: 'length'`) or whose bytes are not its digest's (`reason: 'digest'`: bytes that rotted, or an engine sealed at rest copied from under its wrapper without `blobs: 'carry'`), the copy taken away; `importJSON({ blobs })`: the bytes given for a digest are not its own (`digest`, `reason: 'digest'`), no record landed; `branch()`, `merge()` and `migrateStorage({ mode: 'merge' })`: bytes that rotted at the source, the fork taken away or the page not landed | `sid`, `attachment`, `digest`, `reason` |
| `ALX_ERR_ATTACHMENT_INVALID` | `db.attachments.get()`/`has()` of a name whose register is no register — a `digest` that is not SHA-256 as hex, a `type` that is no text, a `length` that is no count of bytes (a safe integer, zero or more — no cap: a register may name more than this node holds), an `encoding` the plugin does not know (a peer writes registers too: one is believed only as far as it is one; `list()` leaves it out and warns `attachments.register.invalid` once) | `sid`, `attachment` |
| `ALX_ERR_LEASE_LOST` | the storage's `error` event: the lease on the database — the lock key's (`reason: 'taken'`: the lock or the claim of its reclaim another opener's; a medium that fails the reclaim loses nothing), the Web Lock's (`'taken'`: another context's `steal`) or the engine's (`'late'`: its renewals failed for two thirds of `lock.staleAfter`) — went to another instance (not renewed in time, or taken) — the database is read-only from here on and writes nothing more; what was logged but not landed is held (`ALX_ERR_UNPERSISTED`) for the next holder's replay. Also what an engine's write set, log group, seal, index, kv or copies put answers when a newer lease's document sits where it would write (MongoDB's fence), and what a write of a slot's handle answers once the slot is another instance's (`writers: 'many'`: the medium knows the slot's holder, `slot` names it; the instance is read-only at once) ; MongoDB's `lock({ onLost })` hears it with `reason: 'taken'` where another instance took the lease | `path`, `cause`, `reason`, `slot` |
| `ALX_ERR_LOCK_LOST` | a named lock (`@alexify/syncom/locks`) gone while its `fn` ran: `reason: 'taken'` — another instance holds it now (the lock or the claim of its reclaim another opener's in the `locks` namespace; MongoDB's mutex document taken once it lapsed); `'late'` — the medium failed while the lease was being taken again (the `locks` namespace), or its renewals failed for two thirds of `lock.staleAfter` (MongoDB). The reason `lock.signal` aborts with, and what `request()` rejects with once `fn` settled, whatever it answered; an engine's `mutex({ onLost })` hears it once. A Web Lock is lost only to another context's `steal` (`'taken'`) | `path`, `lock` (the name), `reason`, `cause` (the medium's failure under `'late'`) |
| `ALX_ERR_WRITE_CONFLICT` | several writers over one database (`writers: 'many'`, an engine with `capabilities.concurrent`: MongoDB under `transactions`, SQLite, IndexedDB with a `channel`): a write set based on what another writer moved since it was made lands nothing — a record whose `rev` is not the one its row was based on (based on 0: the record exists), a value of a `uniques.claim` another sid holds. The engine's `write()` rejects with it, and a log group that carried the set (`log.append(…, { with })`) failed with it (`onFail`): the write that made it is tried again from its prepare, the records read again, and rejects with it once it is given up — its tries spent, its time past, or `writers.onConflict` answering `false`. Nothing of the write landed: the call can be made again | `sids` (the records whose rev moved) and `uniques` (the claims refused, `[entity, key, value, holder]`), `[]` where none, the engine's; where a write was given up, `sid` (the record; of a transaction the first whose rev moved, `null` where none did), `attempts` (the tries made), `elapsed` (ms since the first) and `reason` — `'retries'`, `'time'` (`retryFor`) or `'refused'` (`onConflict`) |
| `ALX_ERR_MANY_WRITERS` | `writers: 'many'`: what one writer alone may do — `tag()` and opening a database that has tags (a tag's copies are kept in step by one writer), `drop()` (the database is every instance's), `replicate()` (a connector's checkpoint is one instance's), `branch()` (a fork is read off one writer's log), `openShared()` (a leader with its followers is one writer), `sync.unit()` and `createPipeline()` without `sync.sharedLog` (a feed, or a pipeline's turns, from one slot's log are one instance's writes), an encrypted record — written with `encrypted: true` or written again (`'encrypted'`: a sealed record is one node's, under its key, and every instance is a node of its own), `copyEngine()` and so `rotateAtRest()` of such a database (`'copy'`, `path`: its nodes are its slots', and the lease taken to copy it fenced every instance over MongoDB) — and the other way round, an open without `writers: 'many'` of a database several instances write (`feature: 'one'`, `path`: it would write beside them; `writers: 'one'` by name makes it one writer's again once no slot is held) — a `DataError` | `details.feature` (`'tags'`, `'drop'`, `'connector'`, `'branch'`, `'shared'`, `'hosting'`, `'pipeline'`, `'encrypted'`, `'copy'`, `'one'`), `details.path` with `'one'` and `'copy'` |
| `ALX_ERR_FOLLOW_LOST` | the storage's `error` event, on a follower (`readOnly: true`) or an instance of several writers (`writers: 'many'`): the engine's change stream ended — an error, a close — so what the writer landed meanwhile was not heard; the follower subscribes again first and then reads every record again (a record removed meanwhile loses its row). Told ONCE a loss: a stream that ends again before that reading is done over a stream still up — a medium that is down ends every stream it is asked for — is asked for again after a pause (0.25 s doubled at every try, jittered, 30 s at most) — and so is one that ends before it outlived the pause it came after, a run of losses however each reading went — with no second event and no second reading queued; `follow.recovered` (a log record, `ms`) says when it follows again, and a stream that ends after that is another loss; MongoDB's `db.changes` subscription hears it as `{ error }` with `reason: 'closed'` or `'ended'`; SQLite's with `reason: 'trimmed'` (the changes table trimmed past a reader); a reading that does not finish ends no loss — it is made again after a pause — and `follow.recovered` and the `follow` event (`recovered`) come only of one that read every record. `reason` is the cause's own where it says one (`'read'` for a reading made again that did not finish), `slot` the instance's under several writers | `path`, `cause`, `reason`, `slot` |
| `ALX_ERR_KEYS_INCOMPLETE` | `createDatabase()` with the `encryption` or `signing` plugin, `loadKeys()` (`@alexify/syncom/encryption`), `loadSigningKeys()` (`@alexify/syncom/signing`) when one file of a pair (RSA or signing) is missing — a key that was lost. A pair whose MAKING was cut short (a process killed between the two files at a node's first open: `<public file>.making` is there) is no such thing: nothing used it, and it is made again | — |
| `ALX_ERR_IDENTITY_MISMATCH` | `createDatabase()` with the `signing` plugin when `node.json` names another signing key than `keys/sign-public.pem` — a key pair replaced or restored under a signed identity | `id` (what `node.json` names), `key` (the pair on disk) |
| `ALX_ERR_BAD_SIGNATURE` | the storage's `error` event, once per page: a peer's op whose signature does not verify against its origin, or whose payload its digest does not match (`sync.signatures` `'verify'` or `'require'`) | `op` (the first refused), `count` |
| `ALX_ERR_UNSIGNED` | the storage's `error` event, once per page, under `sync.signatures: 'require'`: a peer's op with no signature, or whose origin is no signing key | `op`, `count` |
| `ALX_ERR_EQUIVOCATION` | the storage's `error` event, once per page: a writer made two ops at one seq of one stream — a directory restored from an older copy, a second instance under one identity, a key holder that lies. `reason` `'seq'`: a peer's op at a seq this node holds another op at; `'chain'`: the next op of a stream whose `prev` is not the fingerprint of the op this node holds at the seq before it (or names none, signed). Refused like a forged op — not logged, not relayed, a gap for its stream — and counted `equivocations` (see [Equivocation](../guide/operation-log#who-wrote-it-and-nothing-else-the-hash-chain)) | `op` (the first refused), `origin`, `scope` (`null` for the global one), `seq`, `held` (the fingerprint this node holds — at the op's seq, or at the one before it), `received` (the op's fingerprint, or the `prev` it names; `null` for none), `count` |
| `ALX_ERR_BAD_ENVELOPE` | `decrypt()` (`@alexify/syncom/encryption`) of a ciphertext this version does not read | — |
| `ALX_ERR_DECRYPT_FAILED` | a sealed record (`encrypted: true`) this node's key does not open — another node sealed it (a slot of several writers, a process back as another slot), or its ciphertext is torn: `sid`, `reason` `'key'`, the cipher's error its `cause`; a read through `atRest()` (`@alexify/syncom/encryption`) of a file that is not the key's: `reason` `'key'` (another key, or a torn ciphertext; a blob never sealed, moved to another place or cut to another length too — a blob is [sealed bytes](./engines#a-blob-at-rest) with nothing to tell plain from sealed), `'plain'` (a text not encrypted), `'torn'` (not base64); of a blob alone, with its `digest`: `'segment'` (the blob's key opened and segment `segment` does not: its bytes were changed or it stands where another did — it fails where the read reaches it), `'short'` and `'long'` (the keyspace under the wrapper answered fewer bytes than the range asked of it, or more); through a storage the first such file fails `createDatabase()` — as `ALX_ERR_CORRUPT` with this as its `cause` when it is `node.json`, as is otherwise | `sid`, `path`, `reason`, `digest`, `segment`, `cause` |
| `ALX_ERR_BLOCK_NOT_FOUND` | `Blockchain.readBlock()` (`@alexify/syncom/chain`), `SmartContract.load()` | `hash` |
| `ALX_ERR_NOT_CONTRACT` | `SmartContract.load()` of a block that is not a contract | `hash` |
| `ALX_ERR_NODE_EXISTS` | `addNode()` of a registered url | `url` |
| `ALX_ERR_NODE_NOT_FOUND` | `removeNode()`, `enableNode()` of an unknown url | `url` |
| `ALX_ERR_BAD_HELLO` | the sync `error` event: the host's hello answer has no node id | `url` |
| `ALX_ERR_BAD_PAGE` | the sync `error` event, bootstrapping: the host's snapshot page is no object or has no records (`reason: 'shape'`), its cursor does not move past the last one (`'cursor'` — it would page for ever), or a streamed page passed `sync.maxPageBytes` (`'bytes'`); nothing more is joined from that page on | `url`, `reason` |
| `ALX_ERR_HANDSHAKE_LOOP` | the sync `error` event: five fresh hellos answered 428 in a row | `url`, `cause` |
| `ALX_ERR_PAGE_FAILED`, `ALX_ERR_STUCK` | the sync `error` event: a page of the feed could not be applied; the third in a row | `url`, `cursor`, `attempt`, `cause` |
| `ALX_ERR_STREAMS_UNSUPPORTED` | the sync `error` event: the host streamed a snapshot and the link cannot read streams; the `cause` of an `ALX_ERR_BLOB_UPLOAD_FAILED` where a blob past 4 MiB has neither a stream nor a URL to go up by — it waits for the next hello | `url`; `reason` (`'NEEDS_STREAM'`), `size`, `max` |
| `ALX_ERR_UNRECOVERABLE` | `repair()` when the log holds no whole-record op for the sid | `sid` |
| `ALX_ERR_UNPERSISTED` | the storage's `error` event: ops were logged — the write stands, and replicates — but their record files (or chain block, or a tag's copy) could not be written; the records are held in memory and the next open replays the batch onto the files. Also `tag()` while a record is held: no file to copy from until it lands. And `sync.revoke()`: the scopes are held back by this process, and not on the medium for the next; and `sync.unrevoke()`: nothing was given back. A medium that is full says so: `quota: true` (ENOSPC, QuotaExceededError) | `sids`, `cause` (the event's), `quota`; `node`, `scopes`, `cause` (`sync.revoke()`, `sync.unrevoke()`) |
| `ALX_ERR_REWOUND` | the sync `error` event, at a hello: the host holds more of this node's own ops than its log does — a directory restored from an older copy, another instance with this identity, or a host that says so. On proof — the host's `proof`, this node's own op at the seq it claims, signed by its key — or under `sync.rewind: 'adopt'`, the node moves those streams past the host's and bootstraps from it (writes made since the restore and before this hello are lost to the host); without, they stay where its log has them and go to that host no more until the next hello | `url`, `local`, `remote` (vector keys of this node → seq), `adopted` (the keys moved → seq; `{}` when none) |
| `ALX_ERR_UNDELIVERABLE` | the sync `error` event, once per hello: the host lacks ops of this node's own that its log no longer retains (written before any node was registered, and compacted since); they are not sent | `url`, `missing` (key → `{ host, retained }`) |
| `ALX_ERR_GAP` | the sync `error` event, once a stream and a hello: ops came past what their receiver holds of their stream, which takes none of them and none after them. `direction` `'pull'`: the host's feed sent them to this node — an op before them was refused here, or the host's log lacks it. `'push'`: the host lacks ops this log cannot give it — this node holds what came before them as a state it joined, and the host does not take its word for that: it has to read this node or their source itself, or name this node in `unit({ relays })`, and takes what it missed at the next hello | `url`, `direction`, `streams` (key → `{ held, offered }`) |
| `ALX_ERR_NOT_RELAYED` | the manager's `error` event, once a hello: a host that knows its users takes from this node its own ops alone (hello's `relays: false`), and this node holds ops of other nodes the host lacks; they stay here. Name this node in the host's `unit({ relays })` where it is a hub of yours | `count`, `node` |
| `ALX_ERR_WORD_UNPROVEN` | the storage's `error` event: the host a feed or a snapshot is read from (`from`) said a state it joined covers streams it gave no proof for, or one that does not check, and those are not taken: their later ops are a gap here (`ALX_ERR_GAP`). Without a proof only under `sync.signatures: 'require'`: the streams' writers do not sign, or a node between here and them took the state without proofs | `from`, `missing`, `forged` (counts), `streams` (the first 32 keys) |
| `ALX_ERR_UNLOGGED` | a text handle's flush (`openText()`): its edits could not be logged — the append failed, or a hook or a validator refused one; the handle drops what was not logged (the batch, the flushes taken behind it, what still waits) and reads the field as announced again, its observers told to read it again (`reset`), `flushed` rejects with it (the handle's `error` event too) and `handle.unlogged` is logged. The storage's `flush()` and `tag()` flush every open handle and reject with one `ALX_ERR_UNLOGGED` for all that could not be (`close()` logs `edits.unlogged` instead and closes). A step that fails after the append — an `afterWrite` hook — is that error, not `ALX_ERR_UNLOGGED`: the edits are logged and the handle keeps them | `sid`, `field`, `edits` (how many were dropped), `cause`; from the storage: `handles`, `edits`, `cause` |
| `ALX_ERR_KINDS_MISMATCH` | the sync `error` event, when a bootstrap would start: the host's `hello` named fewer kinds than this node runs with (a text node joining a core-only host), so its snapshot would lack those fields and the adopted vector would hide the ops behind them; nothing is joined, the feed is left to resume | `url`, `node`, `missing` (the kind names) |
| `ALX_ERR_SKEW`, `ALX_ERR_OP_UNREADABLE`, `ALX_ERR_OP_REFUSED`, `ALX_ERR_OP_INVALID` | the storage `error` event — see [Database events](./events#database-events) and, for `ALX_ERR_OP_REFUSED`, [When a peer's op is refused](./text#when-a-peer-s-op-is-refused) | `op`, plus `rejected` / `entity` + `issues`; `cause` for `ALX_ERR_OP_UNREADABLE` |
| `ALX_ERR_INVALID_SID` | every writer, `repair()`, `diff()`, `applyPatches()`, `compact()`, `spans()`, `cursor()`, `index()`, `forget()` given a sid that is not a [valid sid](../guide/database#use-your-own-ids) — and `insert()` when `getSid` mints one; a composite sid (`sid: { fields }`) whose field is missing, holds the separator, or is not a string, a number or a boolean; `upsert()`/`insertIfAbsent()`/`bulkUpsert()` of data that names no sid (a `TypeError`); `get()`, `has()` and `history()` answer as for an absent record | `entity`, `field` on a sid the data of a collection should have named (the composite sid's field, the sid field) |
| `ALX_ERR_TYPE_IMMUTABLE` | a local `set()`, `update()`, `swap()`, `record.save()`, `modify()` or patch whose data names another `$type` than the record's, and an `unset()` (or `$unset`/`$rename`) of `$type` (a `TypeError`) | — |
| `ALX_ERR_SID_IMMUTABLE` | a local `set()`, `update()` (fields or operators), `modify()`, `unset()` or patch that changes or unsets a field the record's composite sid is derived from (a `TypeError`) | — |
| `ALX_ERR_NO_CHAIN` | `validate()` under `createDatabase({ chain: false })` or without the `chain` plugin (a `TypeError`; the message says which) | — |
| `ALX_ERR_PLUGIN_MISSING` | a method, a patch action or a local op of a kind the storage was not opened with — `splice()` without the `text` plugin — and `createDatabase()` of a directory that ran with a kind the call lacks; `createDatabase()` asking for what no registered plugin provides — `sync.signatures: 'require'` without `signing`, `chain: true` without `chain`, `encrypted: true` without `encryption` — and a per-call `{ encrypted: true }` without it; a collection's `select()`/`count()`, `update(sid, delta, { ifMatch })` and `watch()` without `query`, `db.local` without `local`, `db.locks` (and `shared.locks`) without `locks`, `db.attachments`, `exportBlobs()` and `importJSON({ blobs })` of a dump that names attachments without `attachments`, `addCollections()` with a validator without `schema` (a `TypeError`; the message names the subpath) | — |
| `ALX_ERR_NAME_MISMATCH` | `createDatabase({ name })` over a database whose `name.json` names another (`DataError`) | `details`: `{ name, stored, path }` |
| `ALX_ERR_LOCK_UNSUPPORTED` | `createDatabase()` with a lock (`'fail'` or `'wait'`) over a backend with no exclusive `create` and no Web Locks — the IndexedDB file store outside a browser, an fsi of your own; `lock: false` opens it; `db.locks.request()` over an engine whose kv has no exclusive `create`, outside a browser and without a lock of the engine's own (a `TypeError`) | in `details`: `{ path }`, `{ path, lock }` for a named lock |
| `ALX_ERR_BLOB_TOO_LARGE` | `db.attachments.put()` of bytes in hand, an engine's `blobs.put()`, `serveEngine()`'s served store: a blob past `MAX_BLOB_BYTES` (the cap on bytes held whole; an engine's store takes what the at-rest seal adds to a blob at the cap, 1 084 bytes more, `MAX_STORED_BYTES`; 64 MiB, `src/blobs/door.js`; what a peer may be asked for whole over `syncom/blob` is bounded the same); `db.attachments.put()` of a stream past what the store takes for one blob (`length` the bytes that had come); `db.attachments.get()` of an attachment whose register says more than 64 MiB (`stream()` reads it); a whole read, from a blobs store over a service, of an object past it under a digest's key (`length` null where the service announced none); a write session of a blobs store past the store's `maxBytes`, and a whole `get` of a blob a session made larger than a whole blob may be; `sync.fetchBlob()` and `sync.fetchBytes()` for a blob a peer says is larger than this node takes — its store's `maxBytes`, 64 MiB for the bytes whole (a `TypeError`) | `length`, `max` |
| `ALX_ERR_PRESENCE_SIZE` | a presence `set()` whose state is past its bounds — 16 KiB, 64 keys, 8 deep (a `TypeError`) | — |
| `ALX_ERR_INVALID_ARGUMENT` | an `ArgumentError` (a `TypeError`) or an `ArgumentRangeError` (a `RangeError`): a wrong argument, option, definition or hook result of any call | an `ArgumentError`'s `details`: null, but `{ setting }` where a setting of the database's `mql` refused the call (`'regex'`, `'pattern'`, `'batch'`, `'stages'`) |
| `ALX_ERR_HOOK_FAILED` | a `HookError` | `hook`, `cause` |
| `ALX_ERR_VALIDATION_FAILED` | a `ValidationError` | `entity`, `issues`, `cause` |
| `ALX_ERR_BULK_WRITE` | `insertMany()` and `bulkWrite()` of `@alexify/syncom/mql` where a write was refused on its own account (a sid there, a validator, a unique key, a kind of field, a hook, an `ArgumentError` of its data): once the writes ran — to the first refusal when `ordered` (the default), all of them under `ordered: false` — every refusal in `writeErrors` and what the others did in `result`; a failure of the batch (the engine, the log) is thrown as it is | `writeErrors` (`[{ index, code, message, sid? }]`, JSON), `result` (`insertedCount`, `matchedCount`, `modifiedCount`, `deletedCount`, `upsertedCount`, `insertedIds`, `insertedSids`, `upsertedIds`, `upsertedSids`, by index), `cause` (the first refusal) |
| `ALX_ERR_STAGE_LIMIT` | `aggregate()` of `@alexify/syncom/mql` past a bound of a pipeline, the zone's or the database's lower `mql.limits`: a stage run in memory that would hold more than `stageRows` (100 000) rows — a `$sort` (all its rows, or the `$limit` after it; the cursor's own leading `$sort` where the database lowers the bound), a `$group` (its groups and the values its `$push`/`$addToSet` keep); a value a stage makes — or a computed field of a `find()` projection, `stage: '$project'` — of more than `text` (16 777 216) letters; more rows handed out than `rowsOut` (100 000), `stage: null` | `stage`, `max`, `limit` (`'stageRows'`, `'text'` or `'rowsOut'`) |

A refusal the host answers on the wire is not a `SyncomError`: it is a plain
error with the numeric `code` wrpc transports (`400` `BAD_HELLO` or
`PROTOCOL`, `403` `UNAUTHORIZED`, `SCOPES` or `UNSIGNED` (a `sync.signatures: 'require'`
host greeted by a node id that is no signing key), `409` `SELF`, `413`
`OPS_PER_PUSH` or `BYTES_PER_PUSH`, `428` `HELLO_FIRST`, `429`
`OPS_PER_SECOND`) and that constant in its `details.check`: wrpc carries the
code, the message and the `details`, and the dialer reads all three through its
`error` event. A 403 has wrpc's own word beside it, `details.reason:
'forbidden'`: the caller lacks a right, and a client that renews its credential
on a refusal leaves a good one alone. The host's log line (`sync.hello.refused`)
and its counter name the constant as `reason`. What a host's own code throws —
a hook, a rule — reaches the caller as a 500 without its words.

### `HookError`

What an operation rejects with when one of its hooks threw: `name`
`'HookError'`, `code` `'ALX_ERR_HOOK_FAILED'`, `hook` (the hook's name), `cause` (the
original error). A `SyncomError`; exported from the package root.

### `ValidationError`

What a write rejects with when the record would not pass its entity's
validator — nothing was stamped, logged or written: `name`
`'ValidationError'`, `code` `'ALX_ERR_VALIDATION_FAILED'`, `entity` (the collection),
`issues` (`[{ path, message, code? }]`), and `cause` when the validator threw
something of its own. A `SyncomError`; exported from the package root. A
validator may throw one of its own — `new ValidationError(message, { entity,
issues })` — and the write rejects with it as it is.

### `isSyncLink(value)`

The structural check for the [link contract](./wire#the-link-contract).

### `isSharedLog(value)`

Structural check for the `SharedLog` contract (`append`, `read`, `parseId` —
the shape of wrpc's `BrokerLog`, so a broker's `.log` fits with no adapter, and
so does `mongoSharedLog()` of `@alexify/syncom/mongodb`): what
`createDatabase({ sync: { sharedLog } })` takes — the log alone, or `{ log, topic,
inbox }` — for the hubs of a mesh to serve `changes` from one log, so a client
resumes on any of them; see [Scaling](../guide/server-scaling#serve-every-hub-from-one-log).

## Host (subpath)

```js
const { host } = require('@alexify/syncom/host');
```

What a node that is dialed adds to `storage.sync`: `createDatabase({ plugins: [sync, host] })`. The methods marked
*`/host`* above — `unit()`, `hosted()`, `sessions()`, `revoke()`, `unrevoke()`, `reauthorize()`, `release()` — and the option
`sync.authorizeWrite`. Without the plugin the methods throw `ALX_ERR_PLUGIN_MISSING` (the ones that answer a promise reject
with it), and `createDatabase()` refuses the option. It needs `sync` registered before it. A client that only dials leaves
it out; a node in a browser that hosts for its peers over WebRTC registers it like a server.

## Hubs (subpath)

```js
const { hubs, isSharedLog } = require('@alexify/syncom/hubs');
```

Several hosts over one [shared log](../guide/server-scaling#serve-every-hub-from-one-log): `createDatabase({ plugins: [sync,
host, hubs], sync: { sharedLog } })`, and `sync.shared()`, the log as this hub stands to it — null for a database opened
without one. Without the plugin both are `ALX_ERR_PLUGIN_MISSING`. It needs `host` registered before it. Several writers
(`writers: 'many'`) host, and run a [pipeline](../guide/pipeline), over a shared log alone, so they register it.

## Replication (subpath)

```js
const { replication, outbound } = require('@alexify/syncom/replication');
```

What takes another node's state, as a plugin: `storage.applyRemote()`, `mergeSnapshot()` and `adoptVector()`, which reject
with `ALX_ERR_PLUGIN_MISSING` without it. The `sync` plugin brings the same, so a database that syncs does not name it;
a database that merges a branch (`/branch`) or a dump (`importJSON({ mode: 'merge' })`, `migrateStorage({ mode: 'merge' })`)
or carries ops over a transport of its own registers `plugins: [replication]`. `storage.snapshot()` is the core's.

### `outbound(log, { exclude, vector, scopes, own, allStreams })`

`outbound` is the selection a push and a branch merge make, as a function:
what `log` (`storage.log`) has that a receiver (`exclude`, its node id)
lacks by its version `vector`, in `scopes` (`null`: every scope), as `{ ops,
first }` — `first` the first seq the log retains per stream of the sender
(`own`), or of every origin with `allStreams`. With `applyRemote()` on the
receiving side it is the updates API of a transport of the application's
own, no `sync` plugin needed (see [Without the plugin](../guide/sync-protocol#sync-without-the-plugin)).

## Operation log and model

### `OpLog`

`await new OpLog(basePath, { rollAfter, retention, logger, telemetry, fsi, sealApplied, onRoll })` —
`storage.log` is the one you want; `telemetry` here is a writer
(`createTelemetry()` from `@alexify/syncom/telemetry`). With `sealApplied` (what the storage asks
for) a roll seals only the batches marked `applied`; `onRoll` is told
`{ sealed, dropped, floor, segments }` after every seal (the storage's `log`
event).

| Member | Notes |
| --- | --- |
| `epoch`, `floor`, `next`, `vector`, `length`, `lastEventId` | See [The log](../guide/operation-log) |
| `formatId(seq)`, `seqOf(key)` | The event id of a seq of this log; one key of the vector (`origin` or `origin@scope`) without copying it |
| `segments`, `retainedOps`, `latestTs`, `pins`, `corrupt` | Sealed segments on disk; how many ops retention keeps at least (`Infinity` when no count bounds it, as under `retention: 'all'`); the newest stamp held since the open (what the clock is seeded from); how many `pin()` readers there are; how many files failed their checksum at this open |
| `append(ops, { skipped, held }?)` | `Promise<LogEntry[]>` — entries with their seqs, once on disk; `skipped` ops are flagged, `held` ones with the version they wait for |
| `held()` | `LogEntry[]` — the entries held for a newer schema version |
| `droppedTs` | The newest stamp among the ops the log no longer holds — compacted, or unreadable at open; `0` while nothing was ever dropped. A record's past is whole from a reset (`write`, `delete`, `purge`) stamped above it |
| `retain(keep)` | Entries `keep(entry)` answers true for stay, with their segment and everything after it, whatever the retention; `null` clears it. One slot — the sync manager's, which keeps a dialing node's own ops until every node it syncs with has them |
| `pin(keep)` → `unpin()` | Like `retain`, for a reader of the past: the entries `keep(entry)` answers true for stay, with their segment and everything after it, until `unpin()`; pins add up, `retain` stays the sync manager's |
| `scrub(sids)` | `Promise<number>` — strips the payload of every entry of a sid, or of each of an array of sids, and the nonce that salted its digest (`scrubbed: true`), in memory and on disk — a file holding entries of several of them rewritten once; the signature and the digest stay, so the header still verifies |
| `read(eventId, { scopes, limit }?)` | `{ entries, last }` — the entries in `scopes` after the id, and the seq of the last entry examined (in scope or not; where a feed's cursor may move), or `null` when it cannot be resumed |
| `since(eventId, { scopes, limit }?)` | `read(...).entries`, or `null` when it cannot be resumed |
| `entriesOf(sid)` | Every retained entry of the record, oldest first — what `repair()` replays and `history()` folds |
| `advance(vector)` | Adopts a vector (after a snapshot) |
| `tail()` | The unsealed entries a reopen replays |
| `applied(from, to?)` | The batches within `from..to` are reflected in the records; under `sealApplied` a roll stops short of the oldest batch not yet applied |
| `flush()` | Seals the open files now (what `applied` allows) |
| `close()` | Seals what can be sealed and writes the index |

### `applyOp(entry, op, { pendingMax, plugins }?)` / `mergeEntry(a, b, { plugins }?)` / `isAlive(entry)`

The record-level model: apply one op to an entry (`{ entry, changed, delta,
rejected }`, `rejected` the refused fields as the `error` event carries them;
`pendingMax` the bound `sync.pendingMax` sets, 4 096 by default), join two
entries, and whether an entry is a live record or a tombstone. Pure functions;
`entry` may be `null`.

## CRDT

| Function | Returns |
| --- | --- |
| `diff(source, target)` | The delta turning `source` into `target` |
| `merge(source, delta)` | A new object with the delta applied |
| `apply(source, history)` | The state after replaying an operation log |

See [CRDT deltas](../guide/crdt) for the merge rules — numbers add rather than
replace. These are plain-object deltas, not how a storage replicates (its
op model is), and this `diff` is neither `storage.diff(sid, from, to)` — the
versions plugin's [patches](#versions-subpath) — nor the editor's
`diffSpans`/`diffBlocks`, a delta between two readings of a text.

## Chain (subpath)

```js
const { chain, Blockchain } = require('@alexify/syncom/chain');
```

`chain` is the plugin: `createDatabase({ plugins: [chain] })` writes a block per applied
batch, checks a record file against its block on a cold read and gives
`validate()` something to walk (see [Blockchain log](../guide/chain)); without
it no block is written, `stats().chain` is `null` and `validate()` rejects
with `ALX_ERR_NO_CHAIN` naming the plugin, `createDatabase({ chain: true })` is `ALX_ERR_PLUGIN_MISSING`.
`createDatabase({ chain: false })` keeps the plugin registered and the chain off.
Blocks are SHA-256 of their JSON through Web Crypto on both platforms.

### `Blockchain`

`await new Blockchain(basePath, { fsi }?)` — the chain on its own (`{ kv }` opens it over an engine's kv store, as the plugin does).

| Method | Returns |
| --- | --- |
| `addBlock(data)` | `Promise<string>` — the new tail hash, written at once |
| `block(data)` | `Promise<{ hash, puts }>` — the next block and its tail as the kv puts of a write set; the storage lands them with the records they name, then `committed(hash)` |
| `committed(hash)` | `void` — the tail moves here once the puts are down |
| `readBlock(hash)` | `Promise<Block>` — throws if unknown |
| `writeBlock(block)` | `Promise<string>` |
| `writeChain()` | `Promise<void>` — persists the tail pointer |
| `validate(options?)` | `Promise<boolean>` — `{ last, from }`; an unknown `from` is `false` |

Properties: `path`, `tailHash`. A block is `{ prev, timestamp, data }`; its hash is the SHA-256 of that
object, and it is kept as `<hash>.json` (the `blockchain` kv namespace) with the tail's hash in
`.blockchain.json`, so a chain reopens without a listing. The genesis block has `prev: '0'`. `readBlock()`
rejects an unknown hash with `ALX_ERR_BLOCK_NOT_FOUND`; `validate()` answers `false` for one instead. Validation
re-hashes each block against the hash it is filed under, walking back to the genesis or the `last` limit: a
read per block visited, linear in the chain — bound it with `last` on a hot path.

What a storage commits: a local write `{ sid, hash, from }` — the record, the SHA-256 of its data, its
event id in the log; an encrypted write, which makes no op, `{ sid, hash }`; a batch `{ records: { [sid]:
hash }, from, to }` for every record it touched — a peer's page, a snapshot page, the tail a reopen
replays, a `repair(sid)`, the local writes `createDatabase({ defer })` held back. `validate(sid, data,
block)` takes either shape, and a tag's copy of a record file keeps the block it named and is checked like
the file. Each node's chain is its own record of what it applied, in its order: two nodes that hold the same
records hold different chains, and the chain is no consensus. No block is ever dropped — `validate()` walks
from the genesis, so a block taken away would leave the records above it unverifiable: a block per landing,
a file on the files engine, a row or a document on SQLite and MongoDB, for as long as the database is
written. A hub that only replicates runs with `chain: false`.

## Contracts (subpath)

```js
const { SmartContract, DataReader } = require('@alexify/syncom/contracts');
```

Off the package root on purpose: `SmartContract.load` runs code from the
chain, and a process that never imports the subpath never does.

### `SmartContract`

`new SmartContract(name, proc, { storage, chain })`.

- `execute(args)` — runs `proc(reader, args)`, saves the result under
  `args.sid`, records failures as chain blocks and re-throws.
- `SmartContract.save(name, chain, proc)` — `Promise<string>` (the block hash).
- `SmartContract.load(hash, { storage, chain })` — `Promise<SmartContract>`.

### `DataReader`

`new DataReader(storage)`; `get(sid)` returns `Promise<unknown>`. The only
storage access a contract has.

## Signing (subpath)

```js
const { signing, calculateHash, generateSigningKeys, loadSigningKeys, sign, verify } = require('@alexify/syncom/signing');
```

`signing` is the plugin: `createDatabase({ plugins: [signing] })` makes the node id its
Ed25519 public key (`keys/sign-public.pem`, made at the first open), signs
every op the node makes and verifies a peer's against its origin under
`sync.signatures` (see [Signatures](../guide/signing)). Without it
the node id is what `getSid` mints (a UUID by default), nothing is signed and
nothing is checked — the semantics of an unsigned op under `'verify'`, now for
every op — and `sync.signatures: 'require'` is `ALX_ERR_PLUGIN_MISSING` at `createDatabase()`.
A directory that ran with the plugin keeps the key as its id without it; one
born without it is rekeyed once, with an `identity.rekeyed` warning, when the
plugin arrives.

| Function | Node.js | Browser |
| --- | --- | --- |
| `calculateHash(data)` | `string` | `Promise<string>` |
| `generateSigningKeys()` | `Promise<SigningKeyPair>` | `Promise<SigningKeyPair>` |
| `loadSigningKeys(basePath, { fsi }?)` | `Promise<SigningKeyPair>` | `Promise<SigningKeyPair>` |
| `sign(message, privateKey)` | `string` | `Promise<string>` |
| `verify(message, signature, publicKey)` | `boolean` | `Promise<boolean>` |

`calculateHash` is SHA-256 over `JSON.stringify(data)`, hex-encoded.
`SigningKeyPair` is `{ publicKey, privateKey, id }`: a PEM-encoded Ed25519 pair
and `id`, the raw public key in base64url (43 characters) — the node id of a
storage that loaded it. `loadSigningKeys` reads `sign-public.pem` /
`sign-private.pem` from `basePath`, generating and writing them when neither
exists, and rejecting with `code: 'ALX_ERR_KEYS_INCOMPLETE'` when only one does.
`sign` takes a string (UTF-8) and gives the 64-byte signature in base64url;
`verify` takes the message, that signature and an `id`, and answers `false` —
never a throw — for an id that is no key or a signature of the wrong shape.

## Encryption (subpath)

```js
const { encryption, atRest, generateKeys, loadKeys, encrypt, decrypt } = require('@alexify/syncom/encryption');
```

`encryption` is the plugin behind `{ encrypted: true }` — a record sealed for
this node's RSA pair (`keys/public.pem`, `keys/private.pem`), written outside
the op log, never replicated (see [Encryption at rest](../guide/encryption));
without it `createDatabase({ encrypted: true })` and a per-call `{ encrypted: true }` are
`ALX_ERR_PLUGIN_MISSING`.

`atRest(fsi, { key | password, salt, iterations })` wraps a backend so that
every file a storage writes through it — the records, the log, the catalog,
the tags, `node.json`, the lock, the keys — is AES-256-GCM ciphertext under one
key (`enc1:` and base64 of iv ‖ ciphertext ‖ tag), decrypted on the way back;
`exists`, `remove`, `list`, `sync` and `create` pass through. `key` is 32
bytes (a `Uint8Array`) or a Web Crypto AES-GCM `CryptoKey`; `password` with a
`salt` of 8 characters or more derives one by PBKDF2-SHA-256 (`iterations`
600 000 by default, 1 000 at least). The key is never written. A file that
is not the key's is `ALX_ERR_DECRYPT_FAILED` (`reason` `'key'`, `'plain'`, `'torn'`; of a blob `'segment'`, `'short'`, `'long'` too);
through a storage the first such file fails `createDatabase()`. The options are
checked when the wrapper is made (a `TypeError`). See
[Encrypted at rest](./engines#encrypted-at-rest).

| Function | Node.js | Browser |
| --- | --- | --- |
| `generateKeys()` | `Promise<KeyPair>` | `Promise<KeyPair>` |
| `loadKeys(basePath, { fsi }?)` | `Promise<KeyPair>` | `Promise<KeyPair>` |
| `encrypt(data, publicKey)` | `string` | `Promise<string>` |
| `decrypt(data, privateKey)` | `unknown` | `Promise<unknown>` |

`KeyPair` is `{ publicKey, privateKey }`, PEM-encoded RSA-2048. `encrypt`
returns a JSON envelope — AES-256-GCM under a fresh key, that key wrapped with
RSA-OAEP (SHA-256) — identical on both platforms. `loadKeys` reads
`public.pem` / `private.pem` from `basePath`, generating and writing them
(`private.pem` owner-only where the backend has permissions) when neither
exists, and rejecting with `code: 'ALX_ERR_KEYS_INCOMPLETE'` when only one does.

A field sealed end to end — for the readers of a scope, not this node alone — is the application's: wrpc's
`createSealer`/`createOpener` (`@alexify/wrpc/encryption`) seal in `beforeWrite` and open in `afterRead`,
nothing of this package involved. What the op model makes of it: a register holding ciphertext converges
like any register; a counter cannot be sealed (its sum needs the number); an index, a unique key, a query or
a `$text` search over a sealed field sees ciphertext and cannot work; and a peer that cannot open it reads the
ciphertext.

## Schema (subpath)

```js
const { schema, ValidationError } = require('@alexify/syncom/schema');
```

`schema` is the plugin: `createDatabase({ plugins: [schema], schema, validator })` reads
the entity definitions once — the validators adapted (Standard Schema, a
function, what `validator.compile` gives), the sid fields, the indexes and
search fields, the migrations and the lens — and the core applies them:
collections on the storage, validation on the write path, the catalog's
indexes, `schemaInfo` for hello, `migrate()` and `check()` (see
[Schema and validation](../guide/schema)). Without the plugin `createDatabase({ schema })`
and `createDatabase({ validator })` are `ALX_ERR_PLUGIN_MISSING`, as are `migrate()` and
`check()`, and records are untyped — `$type` a field like any other.
`ValidationError` is the root's, re-exported, and so are the types a schema
carries for TypeScript: `Shapes`, `SchemaOutput<S>`, `SchemaInput<S>`,
`RecordData` (see [TypeScript](../guide/typescript)).

### Schema options

| Option | Where | Meaning |
| --- | --- | --- |
| `schema.version` | `createDatabase({ schema })` | A positive integer, default 1; on every op as `v`, on a record as `meta.v` — what its newest whole-record write or migration said |
| `schema.snapshot` | `createDatabase({ schema })` | Any JSON describing the schema (`model.toJSON()`); hashed into `schemaInfo.hash`, kept in `schema.json`, exchanged in hello — the same version with another hash on a peer is a `schema` event `{ kind: 'drift' }` |
| `schema.entities[name]` | `createDatabase({ schema })`, `addCollections()` | `{ schema?, sidField?, validate?, index?, unique?, fields?, search?, sid?, refs?, methods?, statics? }`; `{}` is a bare collection; a plain object or a `Map`; any other key is a `TypeError` naming the keys it takes |
| `schema.entities[name].schema` | | A Standard Schema (`~standard`: metaschema, zod, valibot, arktype), a function (returns the value, `true` or nothing for "as given", throws, or returns `false` with `fn.errors` as ajv does), or a plain object `validator.compile(schema, { entity })` turns into such a function; anything else is a `TypeError` |
| `schema.entities[name].sidField` | | The key the record sid is handed to the validator under, dropped from its output again; `false` passes none. Default: `sid` when the schema's field map (`fields`, zod's `shape`, valibot's `entries`) has it, metaschema's `<entityName>Id` when it has that, `false` when it shows fields and has neither, `sid` when it shows none (a function, a JSON Schema). Without `sid` below, a string under it in the data names the record (and leaves the data) |
| `schema.entities[name].validate` | | `false`: read the schema's indexes and fields, validate nothing (`@alexify/metaschema/definition`) |
| `schema.entities[name].index` | | Fields and compound keys — `['orgId', ['orgId', 'createdAt']]` — each a sorted index the catalog keeps; read off a metaschema schema's `indexes` (a compound one stays a key) and `index: true` fields when absent. See [Query optimizer](../guide/query-optimizer) |
| `schema.entities[name].unique` | | Unique keys, single fields or composites, or `{ fields, check }` with a check of its own (`'storage'` or `'catalog'`, else the database's `unique`); read off a metaschema schema's `indexes` (`{ unique: [...], check? }`) and `unique: true` fields when absent. A local write that would take a key another live record holds is a `ValidationError`, issue `{ code: 'unique', path: fields, conflict }`, after validation and before anything is logged; across peers both records are kept and the `conflict` event `{ kind: 'unique', entity, fields, sid, other, op }` names them. A unique key over an array compares the whole array |
| `schema.entities[name].sid` | | A composite sid: `{ fields, separator? }` — the record sid is the fields' values (strings, numbers or booleans, every one present, none holding the separator) joined by `separator` (`'.'` unless given; of the sid class), derived on `insert()`, `upsert()`, `insertIfAbsent()` and the bulk writes; the fields stay in the record and are immutable; a field missing, of another type or holding the separator is `ALX_ERR_INVALID_SID` with `entity` and `field` |
| `schema.entities[name].refs` | | `{ author: 'Author', tags: ['Tag'] }` — the records a field names; a `Document` reads it as a `Reference`, `populate()` resolves it; read off a metaschema relation (`author: 'Author'`, `{ many: 'Tag' }`) when absent. See [Population](../guide/population) |
| `schema.entities[name].methods`, `.statics` | | Functions on every `Document` of the collection (bound, non-enumerable), and on the collection; a name a Document or a Collection answers to already is a `TypeError`. See [ORM methods](../guide/orm) |
| `schema.entities[name].search` | | Field paths `$text` searches; explicit for every validator, never read off a schema; needs `createDatabase({ search })` — see [Full-text search](../guide/fulltext-search) |
| `schema.entities[name].fields` | | Free-form field notes, kept as given |
| `schema.migrations` | `createDatabase({ schema })` | `{ [toVersion]: { up } \| { [entity]: { up } } }` — see [Schema migration](../guide/migration-schema) |
| `schema.ahead` | `createDatabase({ schema })` | `'apply'` (default) or `'hold'` |
| `schema.aheadMax` | `createDatabase({ schema })` | With `'hold'`: how many versions ahead of this node's a peer's push may be held for, `10` by default, `Infinity` for any; one further ahead is refused (`reason: 'ahead'`) |
| `schema.lens` | `createDatabase({ schema })` | `'both'` (default), `'migrations'`, `'validate'` (refused together with `migrations`) |
| `validator` | `createDatabase({ validator })` | `{ compile(schema, { entity }) }` for plain-object schemas; must return a function |
| `db.check(entity, data)` | — | The validator's value, nothing written |
| `db.schemaInfo` | — | `{ version, hash, previous, held, waiting }`; `null` without a schema — `previous` `{ version, hash }` of what the directory ran when it differs, `held` `{ replayed }` and `waiting` `{ ops, records, versions, since }` under `ahead: 'hold'` (see [Versions and the lens](#versions-and-the-lens)) |
| `db.migrate(options?)` | — | `{ migrated, counters, sets, lists, texts, trees }` — how many records, then how many fields of each kind were laid again (none where the lens changed registers alone) |

### What a metaschema entity brings

An entity whose `schema` is a metaschema `Schema` is read whole:

| From the metaschema `Schema` | What syncom does |
| --- | --- |
| `~standard.validate` | Validates every write of the collection; its value — defaults, decoders, aliases resolved — is what is written and replicated |
| The kind's id field (`projectId` of a `Registry` entity `Project`) | The record sid is handed to the validator under it; a `Struct` without an id-like field is handed none |
| `indexes` (`{ index: [...] }`, `{ unique: [...] }`) and `unique: true` / `index: true` fields | The catalog's sorted indexes and unique keys; a `many` relation is left alone |
| A relation (`author: 'Author'`, `{ many: 'Tag' }`) | The entity's `refs`, when it names none |
| `model.toJSON()` given as `schema.snapshot` | Hashed into `schemaInfo.hash`, exchanged in hello, drift reported |
| `unknown: 'reject'` (metaschema's default) | A key the schema does not know is a `ValidationError` with `code: 'unexpected'`; `unknown: 'ignore'` lets peers on a newer schema add fields |

zod's `shape` and valibot's `entries` are read for `sidField` the way `fields` is; their indexes are explicit
(`{ schema, index, unique }`), since such a schema has none to read.

### Versions and the lens

`schema.version` is stamped on every op this node makes as `v`, and a record remembers the version it is of as
`meta.v`, which tells a node on another version which shape the record is in: the `v` of its newest whole-record
`write` or `version` op (a migration), last writer wins by the op's stamp (`meta.vs`), so every node agrees on it
whatever order the ops arrived in — a whole-record write of an older version stamped after a migration makes the
record that version again.
`schema.json` (the root kv namespace, `{ version, migrated, hash }`) remembers the version and the snapshot
hash this directory last ran: when either differs at open, `schemaInfo.previous` is `{ version, hash }` of
what it was — an upgrade to run `migrate()` after, a snapshot change of the same version (`schema.changed`,
info), or a downgrade (`schema.upgrade` at warn; refused as `ALX_ERR_DOWNGRADE` under `ahead: 'hold'`) — and `null`
otherwise. `migrated` is when this version first ran here, kept across a snapshot change.

A record of an older version is read through the **lens**, nothing rewritten, the view computed once per
cached entry: first the migrations from its version up to this one — `migrations` keyed by the version each
migrates *to*, storage-wide `{ up }` or per entity `{ Post: { up } }`, `up(data, { entity, sid, from, to })`
given the record without `$type` and returning it as it is under `to` (anything but an object is a
`TypeError`) — then the entity's Standard Schema validator, whose aliases and defaults are a rename and a
fill for free. A validator that refuses the record leaves the migrations' result (`schema.lens.issues` at
debug). `lens` picks the steps: `'both'`, `'migrations'`, `'validate'`.

What reads through the lens: `get()` and everything over it, `swap()`'s comparison, a cursor, the catalog's
indexed values, a `Document` as it loads, `diff()`. What reads raw: `snapshot()`, `getCachedData()`,
`spans()`, the `commit` event's `before`/`after`, the ops and replication — a peer on the older version sees the record exactly
as it was written. A write validates the record as it reads and carries only the keys it changed (see
[How a write is validated](#how-a-write-is-validated)).

A local op of a field — `set` (an `update()`, a `swap()`, `modify()`'s difference), `unset`, `inc`, `add`,
`remove`, a list, text or tree op, in a transaction or alone — on a live record whose `meta.v` is below this
version first migrates the record as `migrate()` would, then the op — one transaction, one turn, so nothing reads
the record in between (the lens, run over the record and the op's fields at once, would read them over). The
migration is not validated alone: the op after it is, over the record as they leave it. An op made alone that
makes nothing (a `swap()` mismatch, an `unset` of nothing) throws the transaction away, the migration with it; a
whole-record write needs none; an editor's handle (`openText()`) edits the record as it is.

The migration of one record is one `version` op and, rarely, the ops that lay a field again. The record is
compared as it reads, name by name (a top-level name with everything under it), stored against lensed:

- A name the lens left as it read is not written, whatever its kind: a text keeps its runs, their authors and its
  marks, a counter its slots, a set its tags, a list and a tree their elements and moves, every stamp as it was.
  A peer's op on such a field — made before or after it heard of the migration — lands as on any record.
- A name the lens removed is unset, and a register it wrote or added is set, both by the `version` op itself, at
  its stamp.
- A counter, a set, a list, a text or a tree the lens rewrote is unset by the `version` op and laid again after
  it from what it reads as now — one `inc`, one `add`, one `splice` per list or text, one move per tree node —
  where the new value is still one of that kind; a new name that reads exactly as a removed counter, set, list,
  text or tree did is that field renamed, laid the same way under the new name — a renamed text with its marks
  and the values of its embeds, a rewritten one without. Its earlier state is gone with the unset: who wrote
  what, the cursors into it, a peer's op on the old field stamped below the migration. Two migrations of one record leave such a field laid once, the later one's — unless their stamps
  interleave (two nodes migrating within the same milliseconds), where both lay it.
- A value of another type than the kind reads as, and a name with paths (or a list's or a tree's members' fields)
  under it that the lens changed, are written as registers. A set, a list, a text or a tree that reads empty after
  the lens is left out — no op makes an empty one — so the record holds no such field until the kind's next op.

`migrate({ entities, batch, actor })` migrates what the lens only reads: every live record of an older version,
each in a transaction of its own, read again inside the queue (one a local write or a peer migrated meanwhile is
left alone). It resolves to `{ migrated, counters, sets, lists, texts, trees }` — the records, then the fields of
each kind laid again. Run it on one node after an upgrade; the peers receive ordinary ops. It is idempotent, and
`entities` keeps it to those collections.

What carries data of a **newer** version is `ahead`: an op its writer stamped so, and a `merge` — a snapshot's record
joined here, or one a relay joined — whose record is of one. `'apply'` applies it as it is, unvalidated (registers are
forward-tolerant; the validator does not know its shape), with the `schema` event `{ kind: 'ahead', op, held: false }`;
`'hold'` keeps it in the log, skipped and flagged with its version, relays it, and applies it at the first open that
runs that version, or that opens with `'apply'` — `schemaInfo.held` is then `{ replayed }`, the records that changed. A
held entry stays in the log past any retention, the entries after it with it: `schemaInfo.waiting` says what waits —
how many `ops`, of how many `records`, the count of each of the `versions`, and `since`, the stamp of the oldest — and
`log.pinned` (warn) that the log is at twice its retention for it. A version is the peer's word, and one nobody will
run would keep the log for good: a pushed op, or a `merge` by its record's version, more than `schema.aheadMax` ahead is
refused, logged and relayed as its header alone (`ALX_ERR_WRITE_REFUSED` at the pusher, `reason: 'ahead'`); what a host
this node reads sends is not bounded. A `delete`, a `purge` and a merge of a
record that is gone carry no data and are applied at once. A host's scopes and its `authorizeWrite` rule an op before
it is held, a `snapshot()` serves a record with what is held of it, and an attachment a held record names is taken,
served and kept by `sweep()` like any other.

### How a write is validated

The validator sees the record **as the op leaves it**, under its sid field and without `$type`: for a
`write` the whole new record, for a `set` the whole record after the delta, for an `inc`, `add`, `remove`
or a list, text or tree op (`splice`, `assign`, `move`, `mark`, `tree`) the record with that field as it
reads after the op. A counter, set, list, text or tree op carries no record data, so for it the verdict
alone counts — and a field the schema does not name is an unknown key there too. What the validator
returns is folded back into a `write` or a `set`, taken as JSON:

- a `write` becomes the validated record — defaults filled, aliases renamed, unknown keys stripped if the
  validator strips;
- a `set` keeps only the keys it named (in their validated form, read by path) and the top-level keys whose
  validated value differs from how the record read before — a default on a record that lacked it, an alias
  target. A delta key the validator dropped drops out of the op. A `set` is never promoted to a `write`:
  that would reset the record and erase concurrent sets and counters from other peers. So a field is
  written by its own name, not an alias: a delta under an alias of a field the record already has changes
  nothing, and the alias key an older record holds stays until a whole-record write replaces it.

A failed write rejects with a `ValidationError` — `code: 'ALX_ERR_VALIDATION_FAILED'`, `entity`, `issues` as
`[{ path, message, code? }]` (ajv's `instancePath` and `keyword` map onto `path` and `code`), `cause` when
the validator threw something of its own — and nothing was stamped, logged or written. A peer's op is
validated against this node's schema and never rewritten — a default this node's validator would fill is not
filled into a peer's write — and one that would leave the record invalid is skipped exactly like a
`beforeApply` returning `false` (logged, relayed, replay-safe), reported through the
`error` event (`ALX_ERR_OP_INVALID`, `error.entity`, `error.issues`) and the `syncom.ops.rejected` metric with
reason `validation`. The writer's record and this node's then differ in those fields until a newer write of
them. The verdict is this node's, over the record as it holds it when the op arrives: a validator whose
verdict for a field depends on other fields can pass two concurrent ops where each was made and fail them
together, each node then skips the one it applies second, and the nodes hold different records — such a rule
is the host's (`authorizeWrite`, asked once and told to the writer), see
[Schema validation](../guide/schema-validation#check-a-rule-that-spans-two-fields). `merge`, `delete` and
`purge` are not validated. `delete()` and `purge()` are never validated locally
either.

## Query (subpath)

```js
const { query } = require('@alexify/syncom/query');
```

`query` is the plugin: `createDatabase({ plugins: [query] })` gives every collection
its `select(query)` cursor, `count(query)` and `watch()`, and a view at a tag
its `select()`/`count()` (see [Queries](../guide/query)). The catalog, its
indexes and the text index behind `$text` (`createDatabase({ search })`) are the
core's, kept whether or not anything queries them; without the plugin
`select()` and `count()` throw `ALX_ERR_PLUGIN_MISSING`.

### The query

| Form | Matches when |
| --- | --- |
| `{ field: value }` | The field equals the value (deep); an **array** field holds the value as an element (indexed or not — a set, a list, or any array); an array value matches an array field whole, in order |
| `{ 'a.b': value }` | A dotted path reaches into the record; a number reaches into an array by position (`'items.0.n'`) |
| `{ sid: … }` | The record sid; a data field named `sid` is not it, in a query, a write by query or an `ifMatch` |
| `$eq`, `$ne` | Equality, as above, and its negation (a record without the field matches `$ne`) |
| `$in`, `$nin` | Any of the values matches (the array rule applies), or none does |
| `$gt`, `$gte`, `$lt`, `$lte` | Ordered comparison between values of **one kind** — number with number, string with string, boolean with boolean; anything else is false. An array field: any element |
| `$exists` | `true`: the field is present (`null` counts); `false`: absent |
| `$type` | What the value is, in JSON's terms: `'null'`, `'boolean'`, `'number'`, `'string'`, `'array'`, `'object'` |
| `$regex`, `$options` | A `RegExp` or a source string, with flags; strings only (an array field: any element); the `g` and `y` flags are dropped; a `RegExp` given as a plain value is compared for equality |
| `$size` | An array of exactly that many elements |
| `$mod: [divisor, remainder]` | A number with that remainder |
| `$all: [...]` | An array holding every one of the values |
| `$elemMatch: {...}` | An array with an element matching the query — an object element by a query of its fields, a scalar one by the operators (`{ $elemMatch: { $gt: 3 } }`) |
| `$and: [...]`, `$or: [...]`, `$nor: [...]`, `$not: {...}` | Nest freely |
| `$text: 'words'` | Full-text, over the entity's `search` fields through the injected index; top level only, once — see [Full-text search](../guide/fulltext-search) |

A query sees a record as it reads (the lens applied, the paths composed): a list field is its array, a text
its string, a tree its array of `{ id, children }`. A malformed query — an unknown operator, `$in` without an
array, an invalid regex, a `$text` that is not a string, is over 1000 characters or sits inside
`$and`/`$or`/`$not`, a `$text` on a collection with no search fields — is a `TypeError` at `select()`, not at
`fetch()`. A query nests 32 levels at most (`$and`, `$or`, `$nor`, `$not`, `$elemMatch` within one another):
deeper is a `TypeError`. A field name is not checked: a name no record has matches nothing. A `$regex` is
the application's: a pattern runs on this node's event loop, and a pathological one (`^(a+)+$` over a long
string) runs for minutes — so a host serving queries to peers (`unit({ query })`, see
[`unit()` options](#unit-options)) refuses a `$regex` from the wire unless told to take them, `'safe'`
letting through what `safeRegex` passes (no nested quantifier, no quantified alternation, at most one
unbounded quantifier and eight in all, no backreference, no lookaround — the shape, not a proof) and running
it over a value's first 1 000 characters: what passes is at worst quadratic in what it reads, and `/a*b/` took
four seconds over 100 000 characters.

The sort order of `order()`/`desc()` is one order for every value: nothing (`null`, absent) first, then
booleans, numbers, strings; arrays and objects stay where they were. A result has one order — the keys,
then the sid — so an unordered cursor hands its rows out by sid (a `$text` query without keys keeps the
index's ranking). A cursor reads the records themselves — like `snapshot()` and `swap()`, not through
`get()`, so `beforeRead`/`afterRead` do not run. Records outside the collection, deleted ones and, unless
the collection's `select()` reads them at the key holder, encrypted ones are never rows. A cursor at a tag
(`db.at(name).collection(entity).select(query)`) reads the records as they were then, over the tag's
catalog: `watch()` on it throws, and a `$text` query there is a `TypeError`.

### The plan

The entity's `index` (fields and compound keys) and its `unique` keys are what the
[catalog](#the-catalog-and-the-cache) keeps per record, in memory on every engine: a posting list per indexed
field for equality, and a sorted index per declared key (the rows in key order, then sid). A cursor is
planned over them once — and again where the collection is defined anew (`addCollections()`,
`removeCollection()`) — and `explain()` shows the plan:

- **An index** serves a query by its longest prefix of fields the query holds an equality on (`field: value`,
  `$eq`), then a `$in` of up to 16 values on the next field (`in`: one sub-scan per value, in key order),
  then one field more for a range (`$gt`/`$gte`/`$lt`/`$lte`) or the sort. The scan is bounded — a binary
  search to each edge — and comes sorted by the index where the order's keys are the index's next fields in
  one direction, reaching its end (`desc` scans backwards); an ordered, limited cursor then reads
  `offset + limit` records and no more. A sort the index cannot serve reads by the prefix and sorts after.
  Of several indexes the one expected to read the fewest records wins (`estimate`: the scan's entries, no
  more than the narrowest posting list of the indexed equalities it leaves to the catalog — those `narrow`
  the scan before a record is read — no more than the window where sorted); a tie goes to the sorted one,
  then the longer prefix. An index that serves the sort alone is taken only for a finite window where no
  indexed equality could narrow instead. An array-valued key is entered once per element and never trusted
  for a sort.
- **The posting lists** narrow a query no index serves but which holds an equality (or `$in`) on an indexed
  field, before any record is read. The narrowing follows every `$and` branch, and an `$or` whose branches
  all name an indexed equality; a `$not`, a `$nor` or a branch without one is left to the predicate. An
  indexed array field — a set, a list or any array — is posted under each of its elements as well.
- **Covered**: a query whose fields, order and projection are all indexed, with no `filter`, is answered
  from the catalog alone, not one record read.
- **The collection**: everything else reads the candidates — from the cache for the recent ones, from the
  engine otherwise, sixteen at a time — and evaluates the predicate on each. An unordered cursor with a
  `limit` stops at enough matches (its candidates in sid order, the result's order); an ordered one keeps
  only the best `offset + limit` rows as the candidates go by.

A `$text` query is the text index's ranking, best first, every equality narrowing that order rather than
replacing it; it plans no index. A record's text is the strings of its `search` fields as it reads (the lens
applied) — a string, the strings of an array, and those of objects down to four levels (a list's elements that
carry fields) — joined by a space. The text index follows the rows lazily: a put or a removal waits, the last per
sid, until a `$text` query asks. The text is kept in the catalog's rows and saved with `index/catalog.json`, so a reopen rebuilds the text index with no record read — and the file grows
with it, rewritten whole on OPFS. Changing an entity's `search` fields rebuilds the catalog once, from the
records; an index that throws is logged (`catalog.search`) and the write lands all the same.

### The query cache

Every `watch()` of one query — the same entity, query, order, window, projection and populated fields,
whatever the key order — shares one live run, and a `fetch()` of it reads nothing while the run lasts. After
the run stops its last result stays, as do up to 100 unobserved results holding 10 000 rows between them (a
larger result alone is not kept), the least recently used let go of first, each as current as its collection
was when it was read: a `fetch()` of a query whose collection has not changed since — no record of it
written, folded or purged, the collection not defined again, the catalog not loaded again — reads nothing,
whatever the other collections did meanwhile. A cursor with a `filter(fn)` has no key and runs every time; a
cursor at a tag is never cached. `syncom.query.cache` counts the hits and the misses.

## Versions (subpath)

```js
const { versions } = require('@alexify/syncom/versions');
```

`versions` is the plugin: `createDatabase({ plugins: [versions] })` gives the storage
its past — `get(sid, { at })` and `history()` folded from the log, `diff()`
between two versions and `restore()` the way back — and the tags (`tag`,
`untag`, `tags`, `at`), named versions kept on this node, copy-on-write at
the record-file seam (see [Versions and history](../guide/versions)). The
present and its patches — `applyPatches()`, `compact()` — are the core's,
and so is the `commit` event the undo subpath stands on. Without the plugin
those methods throw `ALX_ERR_PLUGIN_MISSING`, `stats().tags` is `null`, and a
directory that holds tags is refused at `createDatabase()`: its copies would not be
kept. The rules — what a version is, when the log can vouch for one, the tags on disk, the patches, the
`commit` event, undo and branches — are in [Versions and tags](./versions).

## Local (subpath)

`@alexify/syncom/local` — local documents: `createDatabase({ plugins: [local] })` hands the core `db.local`, JSON
values kept in the `local` kv namespace beside the records that never become an op (not logged, not in the
catalog or a snapshot, never at a peer). A key is a kv key (no `/`).

| Member | Notes |
| --- | --- |
| `db.local` | `get(key)` → the value or null (`ALX_ERR_CORRUPT` for a document that does not parse); `set(key, value)` (JSON; resolves to it) or `set(key, fn)` (what `fn` answers over the value as it is — null for none; `undefined` back leaves it) — the changes of one key go one at a time, so read-modify-writes made at once compose; `delete(key)`; `list()` (the keys, sorted); `observe(key, listener)` → `listener(value)` after every `set`/`delete` of the key in this instance (null once deleted; a listener that throws is contained, `listener.error`), returns the stop; `scoped(prefix)` → the same store under `<prefix>.`. `ALX_ERR_PLUGIN_MISSING` without the plugin |
| `collection.local` | `db.local.scoped(name)`: keys `<name>.<key>` |
| `local` event | On the database: `({ key, value })` after every write or removal, the full key |
| `toStore(db.local, key)` | A store of the value (`@alexify/syncom/store`) |

## Locks (subpath)

`@alexify/syncom/locks` — named locks: `createDatabase({ plugins: [locks] })` hands the core `db.locks`, one holder of
a name at a time among every instance over the database's medium, Web Locks' shape. `/all` registers it. See
[Named locks](../guide/locks).

| Member | Notes |
| --- | --- |
| `db.locks.request(name, fn)`, `request(name, options, fn)` | Waits until this instance holds `name`, runs `fn(lock)` and resolves to what `fn` answers; the lock is let go of once `fn`'s promise settles. `lock` is `{ name, token, signal }`, frozen — `null` under `ifAvailable` where the name is held. A name is a sid's class: letters, digits, `_ @ - .`, 1 to 128 characters, not starting with `.` nor with `@` (syncom's own: `@slot.<name>`, `@maintenance`); another name, an `fn` that is no function, options of another shape or an unknown option are an `ArgumentError` (a rejection). A request of a name from inside `fn` of the same name would wait for itself: an `ArgumentError` where there is an async context (Node.js); in a browser it waits for good, as Web Locks would. The lock lost before `fn` settled: rejects with the loss (`ALX_ERR_LOCK_LOST`, or `ALX_ERR_CLOSED`) whatever `fn` answered. After `close()`: `ALX_ERR_CLOSED` |
| `options.ifAvailable` | `false`. `true`: `fn(null)` at once where the name is held or asked for by this instance, or held by another, instead of waiting |
| `options.timeout` | `60000` ms; `0` tries once, `Infinity` waits for good. Past it, `ALX_ERR_LOCKED` (`path`, `lock`): the wait in this instance's queue and on the medium counted together |
| `options.signal` | An `AbortSignal` that cuts the wait short: the request rejects with `signal.reason`, `fn` never runs. Once the lock is held it is `fn`'s to let go of |
| `lock.token` | The fencing token: a positive integer above every one granted of the name before, among every instance over the medium — the larger of one above the name's last and the clock in ms, so a large number whose order alone means something. MongoDB's: the generation of the name's document in `mutexes`, worked out on the server's clock (`$$NOW`) in the statement that takes it; else the count `<name>~gen` of the `locks` kv namespace, moved by the holder once it holds the lock and a tick of its clock past the lock's making, the lock read again after it (one that lost its lease meanwhile hands out nothing). The clock is what a count laid back late — by a holder whose write stalled past its lease — cannot take back. Hand it to what the lock guards: a write that carries a token below the newest seen is a stale holder's. A database dropped, or moved to another engine (`copyEngine()` leaves the `locks` namespace behind), keeps handing out tokens above the earlier ones — never below the clock — unless its clock was set back |
| `lock.signal` | Aborts when the lock is lost while `fn` runs (`reason` the `ALX_ERR_LOCK_LOST` error) or the database closes (`ALX_ERR_CLOSED`) |
| `db.locks.query()` | `{ held: [{ name, token, since, expiresAt }], pending: [{ name, since }] }`: this instance's, `held` in the order the locks were granted — `since` when (ms), `expiresAt` when the lease lapses unless renewed, `null` where a lock has no lease (Web Locks) — `pending` in the order they were asked, `since` when. `db.stats().locks` is the two counts, `{ held, pending }`, and never a name |
| `shared.locks` | `request()` and `query()` of `@alexify/syncom/shared`'s facade, over a handle of the engine it opens for them (once, at the first request; closed with the facade before its database): a lock outlives a promotion or a demotion of the instance, and either role takes one. An `ArgumentError` without `openShared({ engine })`; `query()` empty until the first request |

The medium, in this order: in a browser context (`window` or `self` defined) with Web Locks, a Web Lock named
`syncom:lock:` and `[path, name]` as JSON, lost only to another context's `steal` (the token is counted in the `locks`
namespace all the same);
an engine with a lock of its own (`db.mutex`, MongoDB's `mutexes`, see [Engines and backends](./engines#named-locks));
else the `locks` kv namespace, held as the database's lock key is — a lease beaten every third of `lock.staleAfter`,
stale by its process or by its beat, taken again under its guard past two thirds, lost only where the lock or the
guard is another opener's — which needs an exclusive `kv.create` (`ALX_ERR_LOCK_UNSUPPORTED`, `details: { path, lock }`,
otherwise). The lease's length and the poll of a wait are the database's `lock.staleAfter` (30 000 ms) and
`lock.poll` (100 ms). Within one instance the requests of a name queue, first come first served, and a name is
held by one of them at a time. Among instances the name goes to the one that came first as well: an instance that
waits keeps a ticket in the medium (the `waits` kv namespace, MongoDB's `waits` collection; Web Locks queue by
themselves), the lock is asked for only by the one with no live ticket before its own, and `ifAvailable` passes
none — it answers `fn(null)` while another instance waits for the name, free or not. The instance at the head of the
line polls every `lock.poll` ms, the k-th every k polls; a ticket whose waiter is gone counts for nothing once its
lease went by. Over a port (`remoteEngine`) a wait is a try a call and stands in no line. `close()` (the database's, before its engine closes) rejects every waiting
request with `ALX_ERR_CLOSED`, aborts the signal of every lock held with it, and lets the lock go at once; a lock
that could not be let go of is the `locks.release.failed` warning, stale once its beats stop or its lease lapses.
A named lock is the instances' of one medium, never a lock between nodes that replicate.

## MongoDB syntax (subpath)

`@alexify/syncom/mql` — the MongoDB driver's methods on every collection: `createDatabase({ plugins: [query, mql] })`
puts `find()` (a cursor), `findOne()`, `countDocuments()`, `estimatedDocumentCount()`, `aggregate()`,
`insertOne()`, `insertMany()`, `updateOne()`, `updateMany()`, `replaceOne()`, `deleteOne()`, `deleteMany()`,
`findOneAndUpdate()`, `findOneAndReplace()`, `findOneAndDelete()` and `bulkWrite()` beside the collection's own
methods, a document `{ _id, sid, ...data }`. Every method, option, operator, stage and refusal is in
[MongoDB syntax](./mql); the guide is [MongoDB syntax](../guide/mongodb-syntax).

## State (subpath)

`@alexify/syncom/state` — persistent app state: `createState(db, name, { local }?)`, one object a node keeps by
name, read and written by path. Over the record `state.<name>` by default — every path a register of its own, so
two nodes that write different paths both keep theirs, and the record replicates like any other — or, with
`{ local: true }`, over the local document `state.<name>` (the `local` plugin's; this node's alone, written whole).

| Member | Notes |
| --- | --- |
| `get(path?)` | The value at the path (`undefined` for none), or the whole object |
| `set(path?, value \| fn)` | Writes the value at the path — or what `fn(current)` answers, run inside a transaction over the record as it is — and resolves to it; `set(object)` replaces the whole state (a `write`). A path set while the record does not exist yet makes it with that one path (a `set`, never a whole-record write), so two nodes making one state at once, or a device writing before its first sync, keep every path either side set; on a record deleted through the database, the path is a `write`, which brings it back |
| `delete(path?)` | Removes the path (an `unset`), or empties the whole state: the record written empty (a `write` of `{}`), no tombstone, so a path set afterwards on any node lands |
| `observe(path?, listener)` | `listener(value)` with the value at the path after every change of it; returns the stop |
| `toStore(state, path?)` | A store of the value at the path, or of the whole object |

## Dump (subpath)

`@alexify/syncom/dump` — a database as JSON and back; a backup, an import from another database, a move between
engines.

| Member | Notes |
| --- | --- |
| `exportJSON(db, { collections, scopes, meta, limit }?)` | `Promise<Dump>` — `{ format: 1, node, schema: { version, hash }, kinds, eventId, vector, meta, records }`: every record a snapshot would hand a peer, live ones and tombstones, each with its meta (`meta: false`: the live records as they read, data alone); `collections` keeps to those, `scopes` to the records in them |
| `exportPages(db, options?)` | The same a page at a time (`limit` records, 500), an async iterator; each record `{ sid, data, meta, deleted }` — `deleted` whether its meta reads as dead |
| `exportBlobs(db, dump, { skip }?)` | The bytes of the attachments that the live records of `dump` name (a dump, or a page as `{ records }`), an async iterator of `{ digest, size, chunks }`: each digest once, as the store holds it (compressed where the register says so; in the clear from an engine sealed at rest), and no other blob of the store. `size` and `chunks` are null where this node does not hold the blob: no peer is asked. `skip(digest)` (sync or async) leaves out what the caller has. `chunks` is read while its turn of the loop runs and let go of after. `ALX_ERR_PLUGIN_MISSING` without the attachments plugin, where the dump names any |
| `importJSON(db, dump, { mode, force, batch, blobs, signal, onProgress }?)` | `signal` stops it between two pages or amid a blob (what landed stays, the same again goes on), `onProgress({ blobs, digest, size })` hears of each blob brought; a `blobs` function is asked for up to four at once where the store streams. `merge` (the default) joins the records with their meta as a bootstrap does — one op per record, this node's own; `insert` writes each record as it reads here — its paths composed, through the lens from the version it is of (its meta's; `dump.schema.version` for a record without a meta, this database's where that is not given either) — under its sid as a plain write (new ops; a record dead by its meta — or `deleted: true` without one — is deleted, one a whole-record write revived above its tombstone is written alive), an attachment's register as a field of its own, and takes a foreign `{ records: [{ sid, data }] }` the same way; a dump of another `format` is a `TypeError`. A dump of an older schema version comes in either way; a newer one by `merge` alone, held under `schema.ahead: 'hold'`; one of this version under another schema hash with `force` alone: `ALX_ERR_SCHEMA_MISMATCH` otherwise. `blobs` is where the attachments' bytes come from — `(digest) => bytes`, asked only for what the store lacks, its answer what `attachments.put()` takes or null, or an iterable of `{ digest, chunks }` (`exportBlobs()`), read until nothing is lacked: each blob checked by digest (`ALX_ERR_BLOB_MISMATCH`) and stored ahead of the records, and held against a `sweep()` until they land; a failure lands no record and keeps the blobs taken. `{ mode, records, blobs, missing }` — the blobs brought, and the digests named whose bytes are nowhere here (`dump.blobs.missing` at warn) |
| `migrateStorage({ from, to, path, mode, batch, blobs, signal, onProgress, logger }?)` | `copy` (the default; `from`, `to` engines): `copyEngine` (`blobs`, `'verify'` or `'carry'`, and `logger` its own) — the same node on the new engine, its identity, log and vector; `merge` (`from`, `to` open databases): `from` exported and merged into `to`, the attachments' bytes ahead of each page where both run the plugin — a new node that holds what the old one held; `{ mode, records, blobs, missing }` |

A backup is `JSON.stringify(await exportJSON(db))` to a file and `importJSON(db, JSON.parse(text))` back; a live backup
follows the `transaction` event and exports the records it names. A dump carries no log, no chain and no identity:
a node restored from one by `merge` is a new node holding the same records, which its peers receive as its own
ops. To move a node whole — the same identity, log and vector, so no peer bootstraps — move the engine
(`migrateStorage({ mode: 'copy' })`, `copyEngine`).

## Pipeline (subpath)

`@alexify/syncom/pipeline` — `createPipeline(db, { name, source, handler, leader })`: a handler run over every
change of the `source` collection, once, in order — a derived collection, a counter, an index kept elsewhere.

| Member | Notes |
| --- | --- |
| `handler(batch, tx)` | Per turn of the database that changed a record of the source: `batch` is `{ sids, changes, replay, rebuilt, eventId }` — the records that changed (each once), their changes (null on a replay), the turn's log position — and `tx` the one transaction the handler writes through (the derived writes land whole, or not at all); a throw keeps the error (`errors`, the `error` event) and moves the checkpoint nothing past the turn |
| `start()` | Reads the checkpoint from the `pipeline` kv namespace, replays the turns the log holds since it (their sids, `replay: true`), or — where the log cannot resume from it, or there is none, or it does not parse (`pipeline.checkpoint.unreadable`) — hands every record of the source over once (`rebuilt: true`), then follows the `transaction` events. A replay or a rebuild goes 500 sids a batch, one transaction each, the checkpoint written after the last batch alone (a failure in the middle starts it over); `start()` resolves once those batches are queued, before they are handled — `awaitIdle()` waits for them. A live turn that comes while one is handled joins the one batch waiting (the sids each once, the changes in order, the newer `eventId`) while it holds fewer than 500 sids |
| `stop()`, `idle()`, `awaitIdle()` | Stops following (what is queued waits for the next start); whether nothing is queued or running; a promise of that |
| `checkpoint`, `rebuilt`, `stopped`, `errors` | The log position handled last; whether the last start rebuilt; whether the pipeline follows nothing now (not started, stopped, or a handler that threw — under `leader`, a started pipeline on an instance that follows waits, not stopped); the handler's errors, the newest twenty |
| `leader` (option) | What `openShared()` answers, `db` its instance (`leader.db`; another database, or a handle without `live`/`isLeader`, is a `TypeError`): the pipeline runs on the instance that leads, through `live()` — at `start()` and at every change of instance it follows the leading instance's database from the checkpoint in the shared engine's `pipeline` kv (the next leader resumes where the last left), and lets go of the instance that loses the lead (a batch in flight there may be handed over again by the next; its failure is not `ALX_ERR_PIPELINE_FAILED`). Without it, on `db` |
| several writers | With `writers: 'many'` the pipeline takes `leader: db.maintenance` (without it a `TypeError`) and a shared log (`sync.sharedLog`; without one `ALX_ERR_MANY_WRITERS`, `details.feature: 'pipeline'`): no instance's own log holds every instance's ops, so the turns are the ENTRIES OF THE TOPIC — every instance's writes in the one order the medium gave them — read by the holder of the maintenance. A batch is `{ sids, changes: null, replay: false, rebuilt: false, eventId }`, `eventId` the entry's position in the topic: the records of the source the entry's ops name, each read again from the engine before the handler runs (the instance that appended it landed them first; a record this instance knew as the source's is handed over even where that reading finds it purged, one it never read and that is purged already is not). The checkpoint is `{ topic, at }` in the `pipeline` kv namespace, the database's: the next leader reads on from it, with no rebuild. Entries that name no record of the source move the position alone, saved every 64 of them. No position (none saved, one of another topic or of one writer's log), or one the topic no longer has (`pipeline.position.lost`: trimmed past it), is a rebuild: every record read again from the engine and handed over once (`rebuilt: true`), from a position made for it before that reading, a marker the instance appends to the topic — what was appended after it is handed over as it comes, some of it again; with the broker away the rebuild waits for it. A read of the topic that fails is read again, backed off from 0.5 s to 30 s (`pipeline.read.failed`, once a run of failures) |

A handler that throws stops the pipeline before the turn: the checkpoint stays, the database's `error` event carries
`ALX_ERR_PIPELINE_FAILED` (`pipeline` — the pipeline's name — `eventId`, `cause`), nothing is handed over meanwhile, and `start()` hands the turn over
again — a turn is handled at least once, never skipped.

The `transaction` event carries `eventId`, the log position of the turn's last op, which is what a pipeline keeps.
A handler's write to the source is another turn, handed over again: derive into another collection.

## Connector (subpath)

`@alexify/syncom/connector` — `replicate(db, { name, collection, pull, push, live, retryTime, maxRetryTime,
safetyTime, batchSize, modifier, resolve, autoStart })`: one collection kept in step with a backend of its own
through two handlers — see the guide's [Connectors](../guide/connectors) page; the options and the rules are
specified in [Connectors](./connectors).

| Member | Notes |
| --- | --- |
| `pull.handler(checkpoint, batchSize)` → `{ documents, checkpoint, reread? }` | The backend's documents since the checkpoint (`[{ sid, data, deleted }]`) and the position after them; landed as one transaction per page of this node's writes (`source: 'connector:<name>'`), each judged against the backend's state as known: an echo makes no op (over an unpushed edit too), another state over an unpushed edit is a conflict (`resolve`, the `conflict` event), another state otherwise lands; a document the database refuses is not learned: a later edit of it is a conflict, `reSync()` asks for it again. `reread` (a non-negative integer) is a handler's that [looks back](./connectors#looking-back): how many of the documents, the first ones, it read again from at or behind the checkpoint — one whose state is known, or that is refused as it was reported, is passed over and not counted |
| `pull.stream(emit, { checkpoint })` → stop | The backend's live changes from the checkpoint: `emit({ documents })` (landed; the checkpoint moves with the pulls alone), `emit('RESYNC')` (pull again), `emit('END')` (followed again after the backoff, pulled); a pull from the checkpoint every `safetyTime` anyway; without a stream a live connector pulls every `retryTime` |
| `push.handler(rows)` → conflicts | The collection's records as the turns change them, `[{ sid, data, deleted, assumed }]` — `assumed` the backend's state as this node last knew it (`undefined`: a probe, "tell me what you hold" — answered among the refused as the backend holds it, nothing written); a row that reads as the backend is known to hold it is not pushed; answers the rows refused, each as the backend holds it (a conflict), or `{ sid, error }` for one refused by name (parked until a turn of the record or `reSync()`) |
| `resolve({ sid, local, remote, deleted })` | What a refused row's record should be: the data to keep (pushed back, the backend's state assumed), `null` to delete; the backend's state otherwise, and when `resolve` throws |
| `start()`, `cancel()`, `reSync()` | Reads the checkpoint, pulls from it, pushes what the log holds since `pushed` (every record once where it cannot resume), then follows; stops for good (the database's `close` does the same); asks the backend again about the documents the database refused, then pulls and pushes again, the parked rows too |
| `awaitInitialReplication({ signal }?)`, `awaitInSync({ signal }?)` | The first pull and push succeeded (a failure keeps it waiting for the retry); nothing waiting to go out and nothing in flight either way |
| `checkpoint`, `active`, `canceled`, `errors`, `parked`, `stats()` | `{ pull, pushed }` (the kv text `connector/<name>` holds them with `known`, the digest of the backend's state per record, `refused`, the sids whose state the database refused to land, `parked`, the rows set aside with why, and `pulledAt` / `pushedAt`, when the backend last answered); whether it follows now; stopped for good; the handlers' failures, the newest twenty; the rows set aside as `[{ sid, reason }]` — kept across a restart, pushed again by a change to the record or `reSync()`; the counts (`pulled`, `applied`, `pushed`, `probed`, `conflicts`, `refused`, `pulls`, `pushes`, `pending`, `parked`) with `lastPull` and `lastPush` — when the backend last answered a pull (a page, or a page of its stream) and a push, in ms, `null` before the first, kept with the checkpoint so a restart says them before it asks again. The database's `close()` cancels its connectors first and waits for them: a push that is with the backend ends and the checkpoint is written before the engine closes |

Events (contained): `received` `({ documents, applied })`, `sent` `({ rows })`, `conflict` `({ sid, local, remote,
deleted, resolved })`, `refused` `({ direction, sid, reason, cause })` — a document or a row left out by name: on pull
`collection`, `sealed`, `value` (no JSON), `modifier`, or the code of the write the engine refused; on push the
backend's code for a row refused by name (`backend` without one), `modifier`, `answer`, `conflict` (a backend
refusing a row that assumed exactly what it holds, twice), or the code of a resolution the engine refused — `error`
(`ALX_ERR_REPLICATION_FAILED` with `direction` and `retryIn`), `active` `(boolean)`.

## Shared (subpath)

`@alexify/syncom/shared` — `openShared({ createDatabase, path, engine, …, channel, election, grace, failover })`:
several instances over one database, one leading and the others following and writing through it — see
[Leader election](../guide/leader-election#let-the-leader-own-the-database) and
[SharedWorker](../guide/storage-shared-worker).

| Option | Default | Meaning |
| --- | --- | --- |
| `createDatabase` | — | The constructor of the flavour in use (the core's, `/all`'s): the subpath bundles nothing of the core |
| `path`, `engine`, … | — | What `createDatabase()` takes; the engine must be one several instances may open (`capabilities.shared`: memory, IndexedDB, MongoDB) — the files engine and SQLite refuse a follower with a `TypeError` |
| `election` | `{}` | `{ locks }` — Web Locks: `syncom:leader:<path>` requested exclusive, granted when free, let go with its holder; `{ channel, heartbeat, misses }` — a `BroadcastChannel`-shaped heartbeat: a candidate claims with its token and waits one beat, a leader says `lead` every `heartbeat` ms (1 000), a candidate that hears no leader for `misses` beats (3) and no smaller claim in its round leads, two leaders settle by token (the smaller stays); `{ follower: true }` — never leads (`mode: 'follower'`); none of them — leads as soon as `elect()` returns (`mode: 'alone'`) |
| `channel` | — | `async ({ path, generation }) => ({ call(method, payload), close? })` — a follower's way to the leader, called at the first forwarded write and again for a fresh channel after every failure, so it dials the leader of now: across machines the leader's address is the application's to keep and find (a service registry, a headless service, a record of its own — syncom gives none), read again at every call of it ([Lead across several servers](../guide/leader-election#lead-across-several-servers)); without it a follower's write is `ALX_ERR_NOT_LEADER` |
| `grace` | `50` | Milliseconds `openShared()` waits for the grant before it opens as a follower: the first instance leads at once, the next follows without a pause |
| `failover` | `10000` | Milliseconds a follower's write is tried again while no leader answers, then `ALX_ERR_LEADER_LOST`; on a fresh path, how long a follower waits for the elected instance to write the identity (`ALX_ERR_LEADER_LOST`, `reason: 'fresh'`) |

The database's own lock is the last word whatever the election: an instance granted leadership opens the
database as the leader and tries `ALX_ERR_LOCKED` again, 40 times 50 ms apart, while the old holder lets go. Elected
but unable to open — `ALX_ERR_LOCKED` past those tries, the engine's error — it reports `ALX_ERR_PROMOTE_FAILED` (`attempt`
counted up per failure in a row, `cause`), yields the election so the next in line leads, and asks again after
50 ms · 2^`attempt`, 5 s at most. Across machines the leader is so whoever holds the database's lock or the engine's
lease (MongoDB), the election's medium (`locks` shaped like Web Locks, `channel` like a `BroadcastChannel`) is the
application's, and so is the leader's address. A promotion is the same node — the same `nodeId`, log, vector and registry —
so peers see a reconnect; `generation` counts up, and `rebind` and `leader` say so. `close()` closes the
database first and lets the election go last. `openShared()` never resolves with `db` null: a first open that
fails rejects and lets the election go.

A follower's write is a **call** `{ id, args, retry? }`, `id` `'<token>:<n>'` (the follower's election token
and a count, 128 characters at most); the leader answers every call as a value, `{ ok: true, value }` or
`{ ok: false, error }` (the error made again on the follower with its code and fields), so a refusal
round-trips whatever the wire does with a thrown error. A call whose answer was lost goes again under the same
id with `retry: true` and is answered from what the leader kept — in flight or done, never run twice; the
leader keeps the answers of the last 256 calls per follower token and 64 tokens, in memory, per `serve()`. A
transport that knows a request never left says so with `sent: false` on the error it throws: the retry then
goes without the flag. A dial that reached nobody, or a `ALX_ERR_NOT_LEADER` or `ALX_ERR_CLOSED` answer from an instance that
follows again or is going, marks nothing sent, so the next try is a new call; concurrent writes waiting on a
channel share one dial. A follower raises no `transaction` event and runs no `observe()`; it reads the engine
beside the leader and hears its writes through the engine's change stream.

The lists are exported: `MUTATORS`, the database's writers a follower forwards — `insert`, `saveData`, `set`,
`update`, `swap`, `unset`, `delete`, `purge`, `forget`, `inc`, `add`, `remove`, `splice`, `push`, `setAt`,
`move`, `mark`, `unmark`, `unmarkById`, `updateText`, `insertEmbed`, `updateBlock`, `treeMove`, `treeRemove`,
`applyPatches`, `restore`, `compact`; `TX_WRITERS`, what a recorded transaction may call (the writers a
transaction's api has, `insert` excepted); `READERS`; `COLLECTION_WRITERS`; and `PROCEDURES`, what `serve()`
mounts — one per entry of `MUTATORS`, then `transact`, `collection`, `local`, `fetchBlob` and `attachment`.

| Member | Notes |
| --- | --- |
| `db` | The current instance: the leader's `Database`, or a follower's read-only one (`ALX_ERR_CLOSED` after `close()`) |
| `leader`, `isLeader()`, `mode`, `generation`, `token` | Whether this instance leads; how leadership is decided (`'locks'`, `'heartbeat'`, `'follower'` — never this instance — or `'alone'`); how many times the instance changed; the election's token |
| `waitForLeadership({ signal }?)`, `onLeader(fn)` | Resolves when this instance leads (rejects `ALX_ERR_CLOSED`, or aborted); the `leader` event's listener, with its off |
| `stats()` | `{ leader, generation, mode, forwarded, retried, lost, answered, dials, promotions, demotions, yields }` — the calls carried to a leader and answered, tried again, lost (`ALX_ERR_LEADER_LOST`); on a leader the retries answered from what it kept; the channels dialed; the changes of role (promoted at a failover, demoted, yielded under `ALX_ERR_PROMOTE_FAILED`) |
| `get`, `has`, `hasRecord`, `list`, `getCachedData` | The current instance's readers; everything else is `db`'s |
| `collection(name)` → `SharedCollection` | Its readers (`get`, `select`, `count`, `findBySids`, `distinct`, `countBy`, `document`) the current instance's collection's; its writers (`insert`, `upsert`, `insertIfAbsent` → the sid on either role; `set`, `update`, `unset`, `delete`; `bulkInsert`/`bulkUpsert`/`bulkRemove` → `{ success, error }` with the errors made again) the leader's, forwarded from a follower; `modify()` and `remove()` are `ALX_ERR_NOT_LEADER` (with a `hint`) on a follower; `collection` the instance's own |
| `attachments` | `put(sid, name, bytes, { type, signal, onProgress })` from either role — the blob into the shared store by the instance that has the bytes (content-addressed, outside the write set; in pieces where they come in pieces, never over the channel), the register through the leader; `get(sid, name, { fetch })` and `stream(sid, name, { fetch, start, end })` read this instance's store and ask the leader to fetch what it lacks (`fetchBlob`, the bytes landing in the shared store); `url(sid, name, { expires })`, `publish(sid, name)` and `unpublish(sid, name)` the leader's (`attachment`: a URL signed or published by its store or by a host it dials, the mark a write; what is public is the LEADER's rule — `isPublic` in the call is taken on the leader and `ALX_ERR_INVALID_ARGUMENT` on a follower, a function crossing no channel); `has`, `list`; `remove` a forwarded `unset`; `sweep()` the leader's (`ALX_ERR_READ_ONLY` on a follower); `ALX_ERR_PLUGIN_MISSING` without the plugin |
| `local` | `get`, `list`, `scoped(prefix)` this instance's; `set(key, value)` and `delete(key)` the leader's, forwarded as the full key; `set(key, fn)` is a `TypeError` on either role; no `observe` |
| `locks` | `request()` and `query()` of the [named locks](#locks-subpath) over a handle of the engine the facade opens for them (once, closed with it before the database): either role takes a lock, and it outlives a promotion or a demotion; an `ArgumentError` without `openShared({ engine })`, `ALX_ERR_PLUGIN_MISSING` without the `locks` plugin |
| `insert`, `set`, `update`, `delete`, … every writer of the database's API | The leader's own writes; a follower's carried over the channel as a call `{ id: '<token>:<n>', args, retry }` and answered as the leader answers them (an error made again with its code and fields), tried again — the same id, `retry` once it may have reached a leader — while a leader comes within `failover` ms, then `ALX_ERR_LEADER_LOST` (`maybeApplied`); the leader answers a retry from the answer it kept, never running a call twice, and one it never saw is `ALX_ERR_LEADER_LOST` with `maybeApplied: true`; `ALX_ERR_NOT_LEADER` on a follower without a channel |
| `transact(fn, options?)` | The leader's transaction; on a follower a recorded one — the writers noted and carried whole (no `insert`, no read of its own writes); typed as `SharedTransaction`, the api both roles have |
| `live(make)` | `make(db)` subscribes over the current instance and answers what stops it; run again over the next; answers the stop for good |
| `document(sid)` | A `SharedDocument`: `data()`, `document` (the instance's), the `update` event — and once after a failover (delta `null`); `close()` |
| `sync` | The leader's `SyncManager`; `ALX_ERR_NOT_LEADER` on a follower |
| `serve({ access }?)` | The procedures a leader mounts for its followers (`defineRouter({ 'syncom-db': shared.serve() })`) — `PROCEDURES`: every writer, `transact`, `collection` (`[name, method, args]`), `local` (`[method, args]`), `fetchBlob` (`[digest, sid, name]`) and `attachment` (`[method, sid, name, options]`, `method` one of `url`, `publish`, `unpublish`) — each taking a call `{ id, args, retry? }` and answering `{ ok, value }` or `{ ok, error }` — a call tried again from the answer kept (256 per follower, 64 followers), one never seen `ALX_ERR_CALL_UNKNOWN`; `access` is wrpc's, `'session'` by default; `ALX_ERR_NOT_LEADER` on a follower |
| `close()` | The live things stopped, the leadership waiters rejected, the channel closed, a promotion in flight waited for, the instance closed — and the election let go of last |

Events (contained): `leader`, `follower`, `rebind` `({ path, generation })`, `error` (the instance's, and `ALX_ERR_PROMOTE_FAILED` when the
elected instance could not open as the leader: it yields and asks again). `elect({ name, locks, channel, follower, heartbeat, misses })`
is the election on its own, re-armable: `{ leader, token, mode, onLead(fn) → off, onLost(fn) → off, yield(), request(), release() }` —
`onLead` at every grant, the first included: the lock is asked for a microtask after `elect()` returns (`alone` leads then too), so
`leader` is `false` on return and a listener attached in the same tick hears the first grant; a `yield()` or `release()` in that tick asks nothing.
`createSharedChannel(client, { unit, keepOpen = false }?)` of `@alexify/syncom/wrpc` is the follower's channel over a `WrpcClient`,
over anything wrpc dials: a worker's port with `connect(url, { transport: ClientEventTransport, worker: port })`, a WebSocket.
A follower closes its channel after every call that failed and dials again, and the client goes with it unless `keepOpen` is
`true`: set it where the client carries your application's own calls too, and answer the same client from `channel()`. You
close that client; the shared database never does.

## Attachments (subpath)

`@alexify/syncom/attachments` — `attachments({ compression, isPublic })`, a plugin: `db.attachments`, bytes beside a record
in the engine's blobs store, named on it as the register `_attachments/<name>` — see [Attachments](../guide/attachments).
`compression` (`'gzip'`, `'deflate'` or null) stores the bytes compressed; `isPublic` (a function, or null) is the
node's rule of which attachments are public over a store that publishes — see `publish` below.

| Member | Notes |
| --- | --- |
| `put(sid, name, bytes, { type, access, signal, onProgress }?)` → `{ digest, type, length, encoding?, access? }` | The bytes kept under their SHA-256 — compressed where the plugin was told to — and named on the record (an `update`); `ALX_ERR_NOT_FOUND` for a record that is not there; a name is up to 128 letters, digits, `.`, `_`, `@`, `-`. Bytes in hand (a `Uint8Array`, an `ArrayBuffer`, a view, a string as UTF-8) are put whole, 64 MiB at most. Bytes that come in pieces (a `Blob` or a `File`, a `ReadableStream`, an async iterable or an iterable of `Uint8Array`s — a Node.js `Readable`, an upload's body) are hashed, counted and written into a session of the store as they go by, held whole nowhere, as many as the store takes for one blob (its `maxBytes`; 64 MiB over a store that keeps a blob whole) — `ALX_ERR_BLOB_TOO_LARGE` past it. `onProgress({ bytes, size })` is told once a mebibyte at most and once more at the end (`size` null where the source does not know it), and is contained like any listener: one that throws, or whose promise rejects, is a `listener.error` warning and the put goes on; `signal` stops a stream the moment it aborts — whether or not a chunk comes: a body that stands still is ended by an abort or a timeout all the same — the put rejecting with the signal's reason. A put that did not finish — the signal, a source that threw (thrown on as it came), a chunk that is no `Uint8Array` — keeps nothing and names nothing; one refused before its bytes (the name, a sid that is none, a record that is not there, a sealed record, a signal aborted already) reads none of its source and stores nothing |
| `get(sid, name, { fetch, signal }?)` → `{ bytes, type, length, digest, encoding? }` or null | The attachment named, its bytes whole; bytes this node lacks are asked of the connected peers (`syncom/blob`), checked by digest and kept once (by `sync.fetchBytes`; a store that refuses them is a `sync.blob.keep.failed` warning, the bytes answered all the same) — `fetch: false` asks nobody; none has them, `ALX_ERR_BLOB_NOT_FOUND`; bytes that are not what the register says, `ALX_ERR_BLOB_MISMATCH` (a length, or an inflating past `length`, stopped there); an attachment past 64 MiB is `ALX_ERR_BLOB_TOO_LARGE` by its register's `length` alone — `stream()` reads it; `signal` ends the wait for a fetch with its reason (the fetch goes on, and its bytes are kept) |
| `stream(sid, name, { fetch, start, end, signal }?)` → `{ bytes, type, length, digest, encoding? }` or null | The attachment named with `bytes` an async iterable of `Uint8Array`s, read from the store a part at a time and held whole nowhere, whatever its size; `start` and `end` a slice of the attachment's own bytes, compressed or not (`length` stays the whole's; a range that is none is an `ArgumentError`). Bytes this node lacks are fetched into its store first, in pieces (`sync.fetchBlob`) — `fetch: false` asks nobody. Held to the register as they go by: a plain blob of another size is `ALX_ERR_BLOB_MISMATCH` before a byte is handed out, a compressed one the moment it inflates past `length` (`'inflated'`) and, for a read that reaches the end, where it ends short of it (`'length'`) — thrown by the iteration. `signal` ends the stream the moment it aborts, a chunk on its way or not; a reader that stops lets go of the store's read |
| `url(sid, name, { expires, isPublic }?)` → `{ url, expires, public }` or null | A URL to the attachment's bytes for a reader without this database (an `<img>`, a player, a download), or null where the record names none. Signed by this node's own blobs store where it signs URLs and holds the bytes (`s3Blobs({ presigner })`; a read-only database signs too), else by a host this node dials that answers them (`sync.blobLink`, `syncom/blob` with `link: true`); in a follower tab, by the leader. `expires` is how many seconds it is good for — 60 by default and 604800 (a week) at most on the node that signs; the host's `direct.expires` by default and its `direct.maxExpires` at most there — and the answer's `expires` the time it ends, in milliseconds (null for a URL that does not end); `public` is whether anyone may read it without a signature. The response says the register's type and encoding, is a download (`attachment`) for any type but a raster image, audio or video, and an `application/octet-stream` where the type is no media type ([wire](./wire#blob)). Nothing checks the bytes behind a URL, and it cannot be taken back before it ends. `ALX_ERR_BLOB_URL_UNAVAILABLE` where nobody signs. `isPublic` is a rule of this call for the published copy (the next row); in a follower tab a function is refused (`ALX_ERR_INVALID_ARGUMENT`): it crosses no channel, and the leader's rule decides |
| `publish(sid, name, { isPublic }?)`, `unpublish(sid, name)` → the register, or null | The mark that makes an attachment public and its taking back: `access: 'public'` written on the register or taken off it (an `update`, replicated; nothing is written where the register says so already). `put(…, { access: 'public' })` marks at the put. Over a store that publishes (`s3Blobs({ publicUrl })`) `publish` and such a put lay the published copy at once — a copy that cannot be laid is `attachments.publish.failed` and never the write's failure: the first `url()` lays it. What the mark MEANS is the publishing node's, by ONE rule asked in one order wherever that node lays or answers a copy — its own `put`, `publish`, `url` and `sweep`, a peer's link, a peer's upload: a rule of the call (`isPublic` of `url`, `publish`, `sweep`; a unit's `direct.isPublic` for that unit's peers), else the node's (`attachments({ isPublic })`), else its store's `publicAccess` (`'all'`: every attachment is public, the mark changes nothing; `'marked'`: those marked). A rule is asked with `{ sid, name, entry, data, node }` (`node` the peer that asks, null for the node's own call), only `true` publishes, and one that throws publishes nothing (`attachments.public.failed`; `sync.blob.public.failed` on a host) — so a node whose rule says no writes the mark at `publish` and lays no copy. For a public attachment `url()` answers `{ url, expires: null, public: true }` — the copy's URL, which does not end — on the node whose store publishes and holds the blob, and on a node that dials a host that does. After `unpublish` the copy stays, and is read by whoever has its URL, until a `sweep()`: it takes back every copy no live register publishes — by the same order: `sweep({ isPublic })`, else the node's rule, else the store's; a host whose UNIT alone names a rule passes that function here — and counts them as `unpublished` (only over a store that publishes; a dry run counts alone). A register whose `access` is anything but `'public'` is no register (`ALX_ERR_ATTACHMENT_INVALID`) |
| `has(sid, name)`, `list(sid)` | Whether this node holds the bytes; the record's attachments by name — a register that is no register (a peer's) is `ALX_ERR_ATTACHMENT_INVALID` from `get`/`has`, left out of `list` with a warning |
| `store(name, bytes, { type, signal, onProgress, blobs, before }?)` → `{ entry, field, stored }`, `field(name)` | The first half of a `put`: the bytes kept in the blobs store (`blobs`, this database's by default) and the register that names them answered, not written — `stored` the bytes the store holds of them; what a follower of `@alexify/syncom/shared` does through its own handle of the shared store before it forwards the register. `before(digest)` is awaited once the digest is known and before the blob shows. The register's field name |
| `remove(sid, name)` | The name off the record (an `unset`, replicated); the bytes stay in the store until a `sweep()` |
| `sweep({ dryRun, tags, isPublic }?)` → `{ blobs, marked, removed, pending, unpublished?, sessions }` | Mark-and-sweep over the blobs store: every digest a live record's register names, a tag's copy names (`tags`, on by default; the pending copies among them) or a put of this instance holds — in flight, or ended while the sweep ran — is kept, every other blob the store held as the sweep began removed — and so is what any op names that the database lands while the sweep runs (a peer's page, a snapshot's merge, `restore()`), and what a sync host is answering a peer for — `dryRun` counts alone; the log is not marked (a register restored after its bytes were swept names bytes a peer may hold, fetched on the read); `ALX_ERR_READ_ONLY` on a follower, `ALX_ERR_CLOSED` after close, `ALX_ERR_CORRUPT` with nothing removed while `tags.json` does not read (unless `tags: false`); the write sessions nobody finished are collected with it once they are too old to commit (the store's `collect()`, never in a dry run: `sessions` says how many); one `attachments.sweep` info line, a debug line a blob removed (`attachments.sweep.removed`) and a copy taken back (`attachments.sweep.unpublished`), and — where it fails halfway, what it removed being removed — `attachments.sweep.failed` with how far it got, the failure thrown as it came |
| `stats()` | `{ puts, gets, fetched, mismatches, missing, sweeps, pending }` — the puts, the gets whose bytes read whole, the gets that fetched from a peer, the mismatches (`ALX_ERR_BLOB_MISMATCH`), the misses (`ALX_ERR_BLOB_NOT_FOUND`), the sweeps, the puts in flight |

A node that pushes a register uploads the bytes it holds to the host that took the push (`syncom/blobPut`), and a hub uploads on what it receives, so a node behind a hub reads them there; a host that does not take them is `ALX_ERR_BLOB_UPLOAD_FAILED` on the manager's `error` event, never a failed push. What still has to go up is saved with the database (`uploads.json`, 1 024 attachments a host) and uploaded at the next hello, a restart's included. Both ways the bytes cross as a stream of the transport's in 64 KiB chunks where the link carries one ([`blobPut`](./wire#blobput), [`blob`](./wire#blob)), and as base64 in one call over a text-only link. `FIELD` is `'_attachments'`. The engine must have a blobs store (`capabilities.blobs`); the plugin is refused at
`createDatabase()` otherwise. `db.sync.fetchBytes(digest, { sid, name })` is the same fetch by hand, answering the bytes whole (64 MiB at most): the record and the name the host serves the digest for (by digest alone only from a host with `allow.blob: 'any'`). `db.sync.blobLink(digest, { sid, name, expires })` asks the connected peers for a URL to hand to a reader instead of the bytes and resolves to `{ url, expires, public, size, type, via }` (what `db.attachments.url()` asks where this node's store signs nothing; `ALX_ERR_BLOB_URL_UNAVAILABLE` where no peer signs). `db.sync.fetchBlob(digest, { sid, name })` fetches the blob INTO this node's blobs store instead and resolves to `{ size, via }` — its bytes and the url of the peer they came from: over a binary stream the pieces are counted, hashed and written into a session of the store as they come, so neither end holds the blob, and a blob may be as large as the store takes (`ALX_ERR_BLOB_TOO_LARGE` past it). Whoever asks for a digest while it is being fetched waits for that one transfer. One peer is asked for six blobs at a time, however many are fetched together: the rest wait their turn, first come first served. A peer that says to wait (429, 503) while other asks of this node are in flight to it is asked again in its turn — four times at most — and sent fewer at once until it is greeted anew; one that says so when asked alone is passed, and where no peer served the blob `ALX_ERR_BLOB_NOT_FOUND` says how many told this node to wait (`busy`). A stream that broke on its way is no mismatch: the next peer is asked. On a node whose engine keeps no blobs `fetchBlob` is `ALX_ERR_BLOBS_UNSUPPORTED`.

## Blobs (subpath)

`@alexify/syncom/blobs` — a store of their own for the attachments' bytes. The store's contract is in
[Engines and backends](./engines#a-store-of-their-own).

| Export | Notes |
| --- | --- |
| `blobsEngine(engine, store)` → an engine with `blobStore` | `engine` with the blobs of its every database kept in `store` and every other byte where the engine keeps it: `capabilities.blobs` true whatever the engine's own, the engine's `name` kept, the engine's own blobs store left unread. Every reader of a blob goes through `db.blobs`, so the attachments plugin, a sync host, a follower, the at-rest and read-only wrappers, a served engine and `copyEngine` reach the store unchanged. A key that is no digest or a blob that is no `Uint8Array` within the cap never reaches the store; `list()` is the digests alone, sorted. `remove(path)` removes the store's blobs first, then the engine's database; `close()` and `destroy()` reach both. What is no engine, no store, an engine where the store goes or an engine wrapped already is a `TypeError` |
| `memoryBlobs()` → a store | The store in memory: a keyspace for every path, a copy in and a copy out, the [stream members](./engines#the-stream-members) in parts of a mebibyte, nothing kept past the process; `paths` (in order) and `size(path)` say what it holds |
| `isBlobStore(value)` | Whether `value` has a `name`, `open(path)` and `remove(path)` — and no `capabilities`, which an engine has |

## S3 (subpath)

`@alexify/syncom/s3` — `s3Blobs(options)`, a [blobs store of its own](./engines#a-store-of-their-own) over a bucket:
give it to `blobsEngine(engine, store)`. The service is asked through an AWS SDK v3 client the application made;
syncom requires nothing of the SDK and keeps no credential.

| Option | Notes |
| --- | --- |
| `client` | An `S3Client` of `@aws-sdk/client-s3` — anything with `send(command)`. Its region, endpoint (an S3-compatible service is an endpoint), credentials, retries, timeouts and request handler are its own: the store has no option for any of them and never retries |
| `sdk` | The `@aws-sdk/client-s3` module (v3; the store is tested against 3.1189), or an object with the twelve command classes the store makes — `PutObjectCommand`, `GetObjectCommand`, `HeadObjectCommand`, `DeleteObjectCommand`, `DeleteObjectsCommand`, `ListObjectsV2Command`, `CreateMultipartUploadCommand`, `UploadPartCommand`, `CompleteMultipartUploadCommand`, `AbortMultipartUploadCommand`, `ListMultipartUploadsCommand` and `CopyObjectCommand` — each checked when the store is made |
| `bucket` | The bucket's name |
| `prefix` | What every key begins with: segments of letters, digits, `.`, `_` and `-`, with or without a closing `/`; none by default |
| `input` | Fields added to the command that makes an object — a `PutObject`, the beginning of a multipart upload, the copy of a finished stream: `ServerSideEncryption`, `SSEKMSKeyId`, `StorageClass`… The store's own (the bucket, the key, the body, its length, its type) are laid over them |
| `maxBytes` | What one blob may be as a stream: 5 GiB (5 368 709 120) by default, and at most — what one `CopyObject` copies. The keyspace's `maxBytes` |
| `partSize` | The bytes of a part of a multipart upload: 8 MiB by default, 5 MiB at least (S3's floor for every part but the last) |
| `presigner` | `getSignedUrl` of `@aws-sdk/s3-request-presigner`, the application's as the client is: with it the keyspace has `presign`, without it the store signs nothing |
| `publicUrl` | Where published copies are read with no signature — the address of the bucket, or of what serves it (`'https://cdn.example.com'`; `https:` or `http:`, no query, no fragment, no user): with it the keyspace has `publication`, without it nothing is published and the three options below are refused |
| `publicAccess` | Which attachments are public where no rule of a host says: `'all'` (the default) — every one — or `'marked'`, those whose register says `access: 'public'`. The keyspace's `publication.access` |
| `publicBucket` | A bucket of their own for the published copies; the store's bucket by default |
| `publicTypes` | Media types a browser may show under the public URL beside the default (raster images, `audio/*`, `video/*`): a list of `type/subtype`. A copy of any other type is published as `application/octet-stream` with `Content-Disposition: attachment` |
| `concurrency` | How many parts of one stream are on their way at once: 4 by default, 1 to 64. A session's `write` resolves at once while a slot is free and waits for one when none is; a session holds `(concurrency + 1) × partSize` bytes at most |

A database's blobs lie under `<prefix>blobs/<path>/<digest>`, the path as one segment: its letters, digits and `-`
as they are, every other byte of its UTF-8 as `_XX` (`./data/app` is `_2E_2Fdata_2Fapp`), so no path's keys begin
with another's. A key is 1024 bytes at most, and a path that leaves no room for a digest is a `TypeError` at `open`.
Each object is `application/octet-stream`, the stored bytes and no `Content-Encoding`. `open(path)` makes no round
trip; `remove(path)` removes every object under the path's keys, eight at a time, and what its streams left: the
objects under `<prefix>uploads/<path>/` and every multipart upload still on its way to either. A blob that is not
there is `null` to a read and `false` to `has` — where a bucket that is not there reads the same, a HEAD having no
body to say why. Whatever else the service refuses is `ALX_ERR_BLOB_STORE_FAILED`, and a whole read of an object past
the cap of a blob is `ALX_ERR_BLOB_TOO_LARGE`; a wrong option is a `TypeError`.

The keyspace has the [stream members](./engines#the-stream-members). A write session copies its chunks into a
buffer. A stream that never fills a part is one `PutObject` at the commit; one that does is a multipart upload — a
part sent the moment it is full, the rest at the commit, then completed — which shows nothing to a read, a HEAD or a
list until then. Where the digest was said when the session began (`write({ digest })`: a peer's upload, a copy
between engines) the upload is at the blob's own key. Where it is known only at the commit, the upload is at
`<prefix>uploads/<path>/<session id>` and its object is copied under the digest (`CopyObject`) and removed; a
session's id is `<its time, base 36>-<ten random characters>`. An abort, and a commit that fails, wait for the parts
on their way and abort the upload: nothing of the session is left. A commit under another digest than the session
was opened for is a `TypeError` — in this store as in every other — and one later than 12 hours after the session
began is `ALX_ERR_BLOB_SESSION_EXPIRED`. `size(digest)` is a HEAD. `read(digest, { start, end })` is one `GetObject` —
with `Range: bytes=<start>-<end − 1>` where a range was asked — whose body is handed on as it comes and let go of
where the reader stops; the size is the answer's (`ContentLength`, or the total of `ContentRange`), and a HEAD asks
for it apart only for a range of no bytes, for a range that begins at the blob's end or past it (the service's
`InvalidRange`), and where the answer does not say it (a header a browser was not shown — the body is then believed
to be the range only if its length is the range's, `ALX_ERR_BLOB_STORE_FAILED` `reason: 'response'` otherwise).
`collect({ olderThan })` aborts the multipart uploads under both prefixes that the service says began more than
`olderThan` ago (a day by default, never less than the 12 hours a session may commit in) and removes the objects
left under `uploads/` by sessions of that age; it answers how many.

With a `publicUrl` the keyspace has `publication`: a blob a reader fetches with no signature, as a COPY of its own
under `<prefix>public/<path>/` — in the store's bucket, or in `publicBucket` — so the one prefix an operator opens
to the world is `public/`, and turning the option on opens no blob a database already keeps: a blob's own object
stays a private `application/octet-stream`. A copy is named by its blob AND by the variant of what it says:
`<digest>` for bytes to download that say nothing else, `<digest>.<variant>` otherwise — the variant 16 hex digits
of the SHA-256 of the copy's type, encoding and disposition — so two registers that name the same bytes as two
types read two copies, each its own. What a copy says is decided at the door of `blobsEngine()`, for every store:
`publication.publish(digest, { type, encoding })` → `{ url }` takes a register's words (a `type` that is no text
or an `encoding` other than `'gzip'` and `'deflate'` is `ALX_ERR_INVALID_ARGUMENT`) and hands the store
`{ type, encoding?, disposition?, variant }` — the type where it is a media type, an octet-stream otherwise, and
`disposition: 'attachment'` for whatever a browser may not show (anything but a raster image, audio and video). The
S3 store writes one `CopyObject` with `MetadataDirective: 'REPLACE'` (without it a copy keeps its source's
metadata): `Content-Type` — the type where it is shown, or is one of `publicTypes`, else `application/octet-stream`
with `Content-Disposition: attachment` — `Content-Encoding` where there is one, and `Cache-Control: public,
max-age=31536000, immutable`, a digest naming its bytes for good; it answers `null` where the keyspace holds no
such blob, and publishing again writes that copy again. `publication.url(digest, variant)` is `publicUrl`, a slash
and the copy's key, with no request and no word on whether the copy is there; `published(digest, variant)` says
whether it is (a HEAD, remembered for five minutes once the copy was seen or made, ten thousand copies at most);
`unpublish(digest, variant)` removes that copy and leaves the blob and its other copies; `list()` answers the
copies, `{ digest, variant }` each. `variant` is `''` where none is given, and anything that is no variant is
`ALX_ERR_INVALID_ARGUMENT` at the door. `publication.access` is `'all'` or `'marked'` and no other word: a store
that says anything else is refused when its keyspace is opened. The keyspace's `remove(digest)` takes every copy
of the blob first, and the store's `remove(path)` every copy of the path. A copy is one `CopyObject`, so 5 GiB at
most. `atRest(store)` hands on no `publication`: there is nothing to read in a sealed
blob.

With a `presigner` the keyspace has `presign`: URLs a peer may upload a blob to and download one from, signed with
the client's credentials, the bytes never passing through the node that signed. `presign.put(digest, { length,
expiresIn })` → `{ url, method: 'PUT', headers }` is one `PutObject` of exactly `length` bytes whose SHA-256 is the
digest. The length and the checksum are signed as HEADERS: the presigner is told to keep `x-amz-checksum-sha256`
out of the query (`unhoistableHeaders`), where a service takes any body, and to sign the type; a URL that comes
back signed without the length, the checksum or the type is refused (`ALX_ERR_BLOB_STORE_FAILED`, `operation:
'presign'`, `reason: 'response'`) and never handed out. Another body is the service's `BadDigest` (400), another length,
checksum or type no signature (403). `headers` is what the uploader sends as it was signed: `content-type`,
`x-amz-checksum-sha256`, and what the store's `input` adds that the service takes as a header alone (the
`x-amz-server-side-encryption*` headers) — so those fields of `input` are told to whoever uploads.
`presign.get(digest, { expiresIn, type, encoding, disposition })` → `{ url }` is one `GetObject`, the response's
type, encoding and disposition said by the URL where they are given. `presign.check(digest, { fresh }?)` → `{ size,
sha256 }` or `null` is a HEAD that asks for the checksum: `sha256` as hex where the service kept one of the whole
object (an upload through `presign.put` has one), `null` where it did not (a multipart upload). What it found is
remembered for five minutes and answered without a request meanwhile — a link costs no HEAD every time it is asked
— and forgotten when the keyspace removes the blob; nothing is remembered of a blob that is not there, and `fresh:
true` asks the service whatever is remembered (a host does, for a peer's word that its bytes went to a URL). A blob
another process removed is taken to be there until the five minutes are up: a link to it is then the bucket's own
404. `expiresIn` is seconds, a week (604 800) at most. A store wrapped in `atRest()` has no `presign`: what lies in the bucket is ciphertext.

## Testing (subpath)

`@alexify/syncom/testing` — what a test over syncom stands on, and what this repository's suite runs on — see
[Testing](../guide/testing).

| Member | Notes |
| --- | --- |
| `memoryEngine()` | The memory engine of `@alexify/syncom/memory`: one engine, a database per path, nothing on disk |
| `createMesh(names, edges, { createStorage, link, sync, nodes, unit, scopes })` → `Promise<Mesh>` | A database per name through `createStorage(name, options)` (`options` carries `sync.connect` to the mesh's links and `autoStart: false`), each hosting `sync.unit(unit)` (public by default), every edge `['A', 'B']` an `addNode('mem://B')` of A with `scopes[A]`, every manager started; `link` is every link's hazards |
| `Mesh` — `storages`, `links`, `units`, `servers`, `connect(node)`, `get(name)`, `close()` | The databases by name; the links by the url dialed (two dialers of one host: the last one — the host's `servers.get(name).links` has every one); the units; every database closed |
| `MemoryLink(unit, { latency, drop, duplicate, streams, maxMessage, failStream, server, principal })` | An in-process `SyncLink` over a host's unit: JSON across the boundary, an error as wrpc hands it on (its numeric `code`, `message` and `details`; 500 and no words for a host's own failure), `changes` driven as an async generator, `disconnect()` (calls fail, feeds stop, `close` announced) and `reconnect({ freshClient })` (every subscription re-opened from the last event id it delivered, `reconnect` announced — wrpc's restore); `principal` whose connection it is, what the host reads as `context.principal`, and `identify(principal \| null, { reason })` whose it is from then on: another's, or nobody's, ends the rooms, the feeds and the hello of the one before, as a server that authenticates does; `drop(page)` answering true takes the link down with that page, as a socket that died (`disconnect()`: nothing after it is delivered until `reconnect()`, which hands it over again), `duplicate(page)` delivers it twice; `streams: true` makes it a binary transport — `link.createStream`/`link.stream` and the host's `client.createStream`/`client.getStream`, wrpc's binary streams in process (a writer paced by `drain`, `writeAll`, a reader's `terminate()` that stops its writer, every stream closed with the socket; a stream fails as wrpc fails one, the reader's iteration throwing the code: 400 past its announced size or ended short of it, 499 let go of by its sender, 503 its socket gone, and whatever code `failStream({ id, received, size })` answers at a chunk — 408, 413), so a snapshot page and an attachment's bytes cross as chunks instead of inline and as base64; `maxMessage` (bytes) takes the link down for a call or a chunk past it, as a socket closed for a message too big; a call the socket went under fails (503) whatever the host answered; `calls` and `sent` record what crossed |
| `settle(storages, { timeout, step })` | Resolves once every vector is equal and nothing is in flight (no queue holds a turn, no peer has a page pending), three polls in a row; rejects past `timeout` (5000 ms) |
| `waitUntil(predicate, { timeout, step })`, `sameVectors(storages)`, `prng(seed)` | A poll until `predicate()` is true; whether every vector is the same; deterministic numbers in [0, 1) for a seeded run |
| `withDatabase(open, fn)` | A database — or what opens one — for `fn`, closed after it whatever `fn` does; `fn`'s answer |

A timeout of `settle()` or `waitUntil()` is a plain `Error` (a test's failure, not a condition a program handles).

## Agent tools (subpath)

`@alexify/syncom/mcp` — `createTools(db, { collections, tools, readOnly, limit, sealed, regex })`: the tools an agent calls
over a database, in the Model Context Protocol's shape — see [Agent tools](../guide/mcp).

| Member | Notes |
| --- | --- |
| `createTools(db, options?)` → `AgentTool[]` | A set per collection (every one of `db.collections`, or `collections` by name): `<Collection>_query`, `_count`, `_get`, `_changes`, `_wait_changes`, and `_insert`, `_upsert`, `_delete` unless `readOnly` (`tools` names the verbs to make); `limit` caps a query's window and a `changes` page (1000 by default and at most); the collections' sealed records left out of `_query`, `_count` and `_get` unless `sealed`; `$regex` refused unless `regex`; a TypeError for a name that is no collection or a verb that is none |
| `tool.name`, `tool.description`, `tool.inputSchema`, `tool.annotations` | The definition as `tools/list` answers it — `inputSchema` is JSON Schema, every object closed (`additionalProperties: false`); `annotations` the protocol's hints: `title`, `readOnlyHint` and `idempotentHint` (the readers), `destructiveHint` (`upsert`, `delete`), `openWorldHint` false |
| `tool.execute(args?)` → `Promise<json>` | `checkArgs(inputSchema, args)` first — a wrong type, a member not named as the schema's own (`constructor`, `__proto__` are none), a required one missing, a window past the cap is a `TypeError` naming the member; a `$regex` in a query the same unless `regex` — then the collection's call; its own refusals (`ALX_ERR_NOT_FOUND`, a validator's, `ALX_ERR_PLUGIN_MISSING` without the query plugin) come through as they are |
| `_query { query, order, limit, offset }` → `{ rows }` | A Mango query over the collection, `order` the fields (`'-field'` descending), `limit` (100 by default) and `offset` |
| `_count { query }` → `{ count }`; `_get { sid }` → `{ record }` | How many match; one record by sid, or null |
| `_changes { since?, limit? }` → `{ eventId, changes, more }` | Without `since`: the `eventId` to start from. With one: the collection's records the log touched since, a sid once with `deleted`, at most `limit` of them, the `eventId` to ask from next and `more` while the log holds more; `changes: null` where the log cannot resume there (another epoch, a position compacted away) — list again then |
| `_wait_changes { since, limit?, timeout? }` → the same | What `_changes` answers once there is a change after `since`, or at `timeout` ms (30 000 by default, 120 000 at most) with none |
| `_insert { data }` → `{ sid }`; `_upsert { sid?, data }` → `{ sid }`; `_delete { sid }` → `{ sid, deleted }` | A new record; a record written whole under `sid` or the sid its data names; a delete — `deleted: false` where there is none (no tombstone written), `ALX_ERR_NOT_FOUND` for a record of another collection |
| `checkArgs(schema, args)`, `MAX_LIMIT` | The check on its own; 1000 |

## Cleanup (subpath)

`@alexify/syncom/cleanup` — `cleanup(db, { minimumDeletedTime, runEach, awaitSync, leader, now }?)`: a deleted record
keeps a tombstone (its file, with the stamps that keep it dead); a sweep folds an old one whole — its collection, the
data the delete carried, its meta — into the `tombstones` kv namespace and removes the file and its pieces in ONE
write set. The catalog row stays (a tombstone's row keeps its collection and its `deleted` stamp); a read of the sid
finds the tombstone in the namespace.

| Member | Notes |
| --- | --- |
| `run({ drop }?)` | One sweep: every tombstone deleted `minimumDeletedTime` (31 days) ago or more by its row's stamp — and, with `awaitSync` (true), one whose delete this node made only once every enabled registered node acknowledged it (a peer's delete is theirs to deliver; an own delete the log no longer retains folds but is never dropped) — folded, a hundred a turn of the queue; `drop: true` takes the kv entries and the rows too (a late op then makes a new record, a peer that never saw the deletion keeps its copy). `Promise<{ folded, dropped, skipped }>` |
| `start()`, `stop()` | A sweep every `runEach` ms (5 minutes) until `stop()` or the database closes; a failed sweep is logged (`cleanup.failed`) |
| `stats` | The counts over every run |
| `leader` (option) | What `openShared()` answers, `db` its instance (`leader.db`; another database, or a handle without `live`/`isLeader`, is a `TypeError`): `run()` sweeps the leading instance's database where this instance leads and nothing elsewhere (`{ folded: 0, dropped: 0, skipped: 0 }`, no run counted); `start()`'s timer runs while this instance leads, armed again through `live()` on the instance a failover makes the leader. Without it, on `db` |

A folded tombstone still wins: a peer's op stamped below it is moot (below an unset or a set removal above the delete
too; one of a field above it lands unseen), a revival by a whole-record write above it writes a file again and takes the kv entry away in the same write set, a snapshot page hands
the tombstone on whole, and a rebuild of the catalog reads the namespace beside the records.

## Telemetry (subpath)

```js
const { telemetry, createTelemetry } = require('@alexify/syncom/telemetry');
```

`telemetry` is the plugin: `createDatabase({ plugins: [telemetry], telemetry })` adapts
`{ api }` (the `@opentelemetry/api` module) or `{ tracer, meter }` into the
writer the engine records through (see [OpenTelemetry](../guide/telemetry)). Both also take
what `createTelemetry()` of `@alexify/wrpc/telemetry` answers, `{ options, client() }`, known by
its shape: the options inside are read, `includeIdentity` among them.
`createTelemetry(options, { logger }?)` builds that writer by hand — for an `OpLog` opened
on its own, or to give `createDatabase({ telemetry })` as it is, which the core takes
without the plugin (duck-typed: `enabled`, `withSpan`); nothing usable is the
frozen disabled writer, whose `withSpan` still runs its callback, and is said to `logger` (`telemetry.unusable`). Without the
plugin an api or a tracer given to `createDatabase()` is `ALX_ERR_PLUGIN_MISSING`.

## Engines and backends

An **engine** (`Engine`) is a factory of databases: `name`, `capabilities`
(`EngineCapabilities`: `atomicBatch`, `indexes`, `changeStream`,
`exclusiveCreate`, `lock`, `shared`, `blobs`, `append`), `open(path, { logger,
durable }?)` → `EngineDb` and `remove(path)`. An `EngineDb` is a set of stores —
`kv` (`get/has/list/put/remove`, `create?` by namespace and key), `records`
(`get/raw/has/getMany/sids`), `pieces` (`get/remove`), `copies`
(`get/has/sids/put/remove/drop`), `log` (the op log's medium), `write(batch)` one
write set (`EngineWriteSet`: records with their `row` and pieces, kv puts and
removals, copies) and `close()`. `isEngine(value)` is the contract check;
`filesEngine(fsi)` the engine every backend becomes — what `createDatabase({ fsi })`
builds, today's layout byte for byte. `createDatabase({ engine })` opens through an
engine; with `fsi` as well it is a `TypeError`. `storage.engine` is the engine,
`storage.fsi` the files engine's backend (`null` under a native engine). The
contract as a test is `tests/suites/engine.js`.

A backend — an **fsi** — is five functions over "a directory and a file name":
`read(dir, file)` → `Promise<string>`, `write(dir, file, content, options?)`
(`options.mode` is a permissions hint the `node:fs` adapter honours),
`exists(dir, file)` → `Promise<boolean>`, `remove(dir, file)`,
`list(dir)` → `Promise<string[]>` (file names, sorted; an absent directory is
empty). `write` creates the directory; `remove` is a no-op when the file is
absent. An optional `sync(dir, file)` is fsync.

`@alexify/syncom/fs` exports the platform's own — `node:fs/promises` on the
server, OPFS in the browser — as those five functions, with `filesEngine(fsi?)`, over that backend where none is given.
The package root exports them in Node.js too, and in a browser has neither: `createDatabase()` and `dropDatabase()` ask for
an `engine` there, `ArgumentError` without one (`@alexify/syncom/all` keeps OPFS by default). And:

| Export | Notes |
| --- | --- |
| `defaultFsi` | The platform's backend whole, frozen: on the server the five functions and the optional ones (`sync`, `create`, `append`, `forget`, `sweep`), in the browser OPFS's five — what a backend built by hand starts from (`{ ...defaultFsi, sync: spy }`, `atRest(defaultFsi, …)`, `layered([…, defaultFsi])`) without losing fsync, the exclusive create or the journal's append. Not the three by name: `sync` is the replication plugin's name in `/all` and `/sync` |
| `createDatabase({ fsi })` | Any object with the five functions, as `filesEngine(fsi)`; the storage, its log, chain, keys and registry all go through it. `storage.fsi` is what was given (wrapped when `durable`) |
| `createDatabase({ durable: true })` | Every write is followed by the backend's `sync`, by the files engine at `open()` — the one the database builds and one built by hand (`engine: filesEngine(fsi)`) alike; a backend without one (OPFS, memory, the five functions alone) logs `durable.noop` at debug |
| `create(dir, file, content)` *(optional)* | Exclusive create (`EEXIST` when the file is there) — `node:fs` and the memory backend have it; the directory lock uses it to make a race deterministic |
| `isFsi(value)` | Whether `value` has the five functions |
| `memory()` (`@alexify/syncom/memory`) | A backend in memory: `size`, `dump()`, the exclusive `create`; two storages opened over one share it |
| `memoryEngine()` (`@alexify/syncom/memory`) | The engine in memory (`MemoryEngine`): records as the objects given, the log as rows, the catalog's rows as they are; `paths`; a path outlives its instance until `remove(path)` — see [Memory engine](./engines#memory-engine) |
| `sqliteEngine({ file, database, driver, durable, poll }?)` (`@alexify/syncom/sqlite`) | The engine over SQLite (`SqliteEngine`: `file`, `close()`, `destroy()`), Node only, `capabilities.concurrent` (`poll` the ms a slot's handle reads the changes table at, 50): eleven tables keyed by the database's path in one file (`:memory:` by default), `node:sqlite` required inside the factory or a driver with `exec` and `prepare` → `{ run, get, all }` (`SqliteDriver`, `SqliteDatabase`, `SqliteStatement`; answers may be promises); one transaction per write set and per log group — see [SQLite engine](./engines#sqlite-engine) |
| `mongoSharedLog({ client, db, name, collection, changes, poll, gapTimeout, retention: { maxEntries, topics }, logger })` (`@alexify/syncom/mongodb`) | A [shared log](../guide/server-scaling#serve-every-hub-from-one-log) over MongoDB (`MongoSharedLog`: `append`, `read`, `parseId`, `trim(topic, keep)`, `trimBefore(topic, id)`, `head(topic)`, `close()`), Node only, the driver's client injected: a topic's entries in `collection` (`'shared'`), numbered by its head document in `<collection>_heads` with one `findOneAndUpdate`, ids `<epoch>.<n>`; a read is a range by number (the head read once a page) then a tail woken by a change stream (`changes`; no poll then) or polled every `poll` ms; a number handed out whose entry never comes is waited for `gapTimeout` ms, read once more, then yielded as a hole (`value: null`) the hub tells — never skipped in silence; an insert that failed or took longer than `gapTimeout` leaves a tombstone readers pass (the slow one appended again under a fresh number); `retention.maxEntries` trims the topics `topics` names (every one without the list) on every 64th append |
| `mongoEngine({ client, db, name, transactions, changes, transactionTimeout })` (`@alexify/syncom/mongodb`) | The engine over MongoDB (`MongoEngine`: `database`, `close()`, `destroy()`), Node only, the driver's client injected (`MongoLikeClient`, `MongoLikeDb`): ten collections keyed by the database's path, and `locks` (a lease document per path), `mutexes` and `waits` (the named locks and their waiters), a bulk write per collection per write set — one session transaction under `transactions: true` — and change streams as `db.changes` — see [MongoDB engine](./engines#mongodb-engine) |
| `serveEngine(engine, port, { allow, logger })`, `remoteEngine(port, { name, capabilities, timeout })`, `connectEngine(port, { timeout })` (`@alexify/syncom/engines`) | An engine answered over a message port (a worker thread, a Web Worker, a SharedWorker) and the same engine on the other side — every call a message, errors with their codes, a change stream and a lease's loss pushed back; `connectEngine` asks the served side what it is. A port is a web `MessagePort` (`addEventListener`, `start()`) or a Node.js one (`on('message')` handing the data); Electron's `MessagePortMain` hands its listeners an event and is neither, so it goes through a few-line adapter (see [Electron](../guide/electron)) — see [An engine over a port](./engines#an-engine-over-a-port) |
| `copyEngine(from, to, { path, targetPath, batch, blobs, logger })` (`@alexify/syncom/engines`) | The database at `path` copied between engines (to `targetPath` there, `path` by default; never onto itself) — records with their pieces, a tag's copies, every kv text (not `lock.json`, `copy.json` or `moved.json`), the attachments' blobs (a blob's read piped into a session of the target where both engines stream, held whole by neither; whole where one keeps a blob whole; each hashed as it is copied and kept only where its bytes are its digest's — `blobs: 'carry'` copies them as they are, for an engine whose blobs are sealed below it), the op log with its index — so the node opens on the new engine as itself and no peer bootstraps; both databases closed and held for the copy, the target empty (`ALX_ERR_TARGET_NOT_EMPTY`; one marked `copy.json` without an identity is a copy cut short, taken away first) and keeping blobs where the source holds some (`ALX_ERR_BLOBS_UNSUPPORTED`); the target carries `copy.json` while the copy runs; answers `{ records, pieces, copies, kv, entries, blobs, lost }`, `lost` whether the source's log held entries that did not read (not in the copy, which knows it: `history()` is not `complete` there) — see [Copying a database between engines](./engines#copying-a-database-between-engines) |
| `layered(layers, { write, fill, queue }?)` (`@alexify/syncom/layered`) | One backend over several: a read is the first hit top down, filled upward; a write lands on every layer in order — `'through'` (default) or `'back'` from a queue the top answers ahead of; `flush()`, `close()`, `pending`, `layers`; `create` is exclusive across the layers — see [Layers](./engines#layers) |
| `new OpLog(base, { fsi \| store })`, `loadKeys(base, { fsi \| kv })` (`/encryption`), `loadSigningKeys(base, { fsi \| kv })` (`/signing`), `new Blockchain(base, { fsi \| kv })` (`/chain`) | The pieces take the backend too — or a store of an engine's database: the log's `store` (`db.log`), a `kv` (the `keys` and `blockchain` namespaces) |
| `atRest(fsi \| engine \| store, options)` (`/encryption`) | A wrapper: every file of a backend — or every value of an engine's stores (records, pieces, copies, kv, the log's entries and index; `indexes` off), or every blob of a [blobs store of its own](./engines#a-store-of-their-own) — is ciphertext under one key, bound to its place — see [Encryption](#encryption-subpath). A store's blobs are sealed at the place the engine wrapper seals an engine's own, so `atRest(blobsEngine(engine, store))` and `blobsEngine(engine, atRest(store))` keep the same bytes; the files engine is sealed at its backend, which a store beside it is not part of, so its store is sealed with `atRest(store)` |
| `rotateAtRest(engine \| { fsi, filesEngine }, { path, from, to, into, batch, wrap, logger })` (`/encryption`) | The at-rest key rotated by a copy: the database at `path` sealed under `from` copied whole into `into` (`{ path }`, `{ engine }`, `{ fsi }`, or a path with either) sealed under `to` — the same node; over a backend (the files engine, wrapped at its backend) with the files engine's factory given; never in place (a TypeError); the source is then fenced — `moved.json`, `ALX_ERR_MOVED` at `createDatabase()` until `dropDatabase()`; a copy cut short marks its target (`copy.json`) and the next copy takes it away first; `wrap(engine, side)` (`side` `'from'` or `'to'`) answers the engine the copy reads or writes through, laid over the sealed one — a database whose blobs lie in a store of their own names the store there, and without it the copy carries none of them; answers what `copyEngine` answers — see [Encryption at rest](../guide/encryption) |

`@alexify/syncom/idb` is IndexedDB as a backend and as an engine: `createIdbFsi({ name, store,
indexedDB }?)` returns an fsi over one object store, with a `close()` of its
own; `idbEngine({ name, indexedDB, IDBKeyRange, durability, channel }?)` the engine over
eight object stores (`IdbEngine`: `close()`, `destroy()`), one transaction per write set, a
`BroadcastChannel` for another tab's writes (see [IndexedDB engine](./engines#indexeddb-engine)).
The contract, every store and every shipped engine are specified in [Engines and backends](./engines).

## Plugins

### `createPlugins(modules)`

The registry one `createDatabase({ plugins })` builds, frozen: `names`, `rank` (every
kind's place in the precedence — register 0, counter 1, set 2, then the
plugins' kinds) and what the core calls per module. A module that gets
something wrong — a rank below 3 or taken, a block code or an op type claimed
twice, a type the protocol has not, a `requires` not registered before it —
is a `TypeError` naming it. `storage.plugins` lists the names a storage runs
with, `storage.kinds` the kind plugins among them (what `hello` carries).

A kind the storage was not opened with: a method, a patch action or a local
op of it is a `TypeError` with `code: 'ALX_ERR_PLUGIN_MISSING'` naming the subpath; a
peer's op of it is refused as `reason: 'kind'` — logged and relayed, so a hub
without the plugin still carries it; a snapshot block of it is left out
(`sync.record.kind`); a reopen of a directory that ran with it is refused the
same way (`node.json` names the kinds); and the node does not bootstrap from a
host that lacks one of its own (`ALX_ERR_KINDS_MISMATCH`).

A plugin that is not a kind sets the core up before the log opens — the
identity (`signing`), the sealing of records (`encryption`), the chain
(`chain`), the definitions of `schema`, the writer of `telemetry`, the
cursor of `query`, the tags of `versions`, the stores of `local`, `attachments` and `locks`, the methods of every
collection (`collection: { methods, writers }`, `mql`'s) — through `setup(ctx)`, where `ctx`
carries `db` (the engine's database: its `kv` namespaces, `copies`), `fsi`
(the files engine's backend, `null` under a native engine), `path`, `logger`,
`options`, `settings`, `storage`, `hash` and `catalogOf(name)` — or once it is
open (the manager of `sync`, whose `open(ctx)` has `db` too), and what the options ask for and no plugin provides is refused at
`createDatabase()` the same way: `sync.signatures: 'require'` without `signing`,
`chain: true` without `chain`, `encrypted: true` without `encryption` (and a
per-call `{ encrypted: true }` at the call), `schema` or `validator` without
`schema`, an OpenTelemetry api or tracer without `telemetry`, a directory
that holds tags without `versions`. Without them the node id is what
`getSid` mints, ops go unsigned and unchecked, no block is written,
`validate()` is `ALX_ERR_NO_CHAIN` and `storage.sync` is `ALX_ERR_PLUGIN_MISSING`.
`storage.plugins` lists them all.

A plugin's `methods` (`{ name: (core, …args) }`) are the storage's: the
shipped ones through the facade's own methods, an application's plugin's
installed at `createDatabase()` — `storage.greet(sid, word)` calls `greet(core, sid,
word)` — and a transaction's alike (`tx.greet(…)`, inside it). A method named
like a member of the storage, or `then`, is a `TypeError` at `createDatabase()`.

A plugin's `collection` hook (`{ methods: { name: function }, writers: [name…] }`, from `setup(ctx)`) puts its
methods on every collection — bound to it, not enumerable, a collection that `addCollections()` makes too — and on a
collection of `@alexify/syncom/shared` (`shared.collection(name)`): a reader runs over that instance's collection, a
writer named in `writers` is forwarded to the leader as the collection's writers are (its arguments as JSON: a RegExp
as `{ $regex, $options }`). A name a collection answers to already (`distinct`, `select`…), `then`, one another
plugin claimed, or a writer that names none of its methods is a `TypeError` at `createDatabase()`; so is an entity's
`statics` named like one.

## All (subpath)

```js
const { createDatabase, Database, applyOp, mergeEntry, text, tree, signing, chain, encryption, sync, schema, telemetry, query, versions, local, locks, mql, PLUGINS } = require('@alexify/syncom/all');
```

Everything the root and the `/signing`, `/chain`, `/encryption` and `/sync` subpaths export, `memory` and
`memoryEngine` (`/memory`), `layered` (`/layered`), `createTelemetry` (`/telemetry`), plus
`createDatabase()`/`Database` with the thirteen shipped plugins registered ahead of the caller's (`text`,
`tree`, `signing`, `chain`, `encryption`, `sync`, `schema`, `telemetry`, `query`, `versions`, `local`, `locks`,
`mql`, in that order; a plugin given twice is given once), `applyOp`/`mergeEntry` folding under the same registry, the
plugins themselves and `PLUGINS`, the list. `matches` stays on `/query`, and `attachments` — a plugin made
with its options, refused over an engine without blobs — is not among them. The API of the package before it
was taken apart into blocks: what the tests and the examples open.

## Text (subpath)

```js
const { text } = require('@alexify/syncom/text');
const storage = await createDatabase({ plugins: [text] });
```

The `list` and `text` kinds: the sequence engine (Fugue runs, run-length
content, marks, cursors) and the methods it adds — `splice`, `push`,
`updateText`, `mark`, `unmark`, `unmarkById`, `spans`, `cursor`, `index`,
`setAt`, `move`, the embeds and blocks, `openText()`, `toDelta()`/`applyDelta()`
(see [Lists](../guide/lists) and [Text](../guide/text)). Patches of `splice` and `mark`, `migrate()` of the
two kinds and `compact()`'s marks are its too. The merge rules, the bounds and what travels are in
[Lists, text and trees](./text).

## Tree (subpath)

```js
const { tree } = require('@alexify/syncom/tree');
const storage = await createDatabase({ plugins: [tree] });
```

The `tree` kind: a movable tree per field and `treeMove`, `treeRemove`; the
`treeMove`/`treeRemove` patches and `migrate()` of trees (see [Trees](../guide/trees); the rules in
[Trees](./text#trees)).

## Order (subpath)

```js
import { between, spread, compare, isKey } from '@alexify/syncom/order';
```

Fractional indexes: strings that sort with `<`, with room between any two.
Keep one in a register field (`position`) and `order('position')` the
records — tasks in a column, blocks of a document. Adapted from Loro's
fractional index (see THIRD_PARTY_NOTICES.md); off the main entry, about 1 KB
min+gzip. The core uses the same module for a tree's places.

| Function | Returns | Notes |
| --- | --- | --- |
| `between(lower?, upper?, { jitter }?)` | `string` | A key between the two; `null`/`undefined` leaves a side open; `jitter` appends that many random digits so two nodes inserting between the same keys at once rarely mint the same one; `RangeError` for bounds out of order |
| `spread(lower, upper, n, options?)` | `string[]` | `n` increasing keys between the bounds |
| `compare(a, b)` | `-1 \| 0 \| 1` | What `a < b` says |
| `isKey(key)` | `boolean` | A well-formed key |

## Undo (subpath)

```js
import { createUndo, UndoManager } from '@alexify/syncom/undo';
```

An undo stack over one node's own writes, fed by the storage's `commit`
event and applied through `applyPatches()` — see [Undo and redo](../guide/undo); the rules in
[Undo](./versions#undo). Off the main entry; its patch
vocabulary, Myers and Emitter are the core's. `UndoManager` is the class
`createUndo()` builds, exported too.

| Member | Notes |
| --- | --- |
| `createUndo(storage, { mergeInterval = 500, limit = 100, scope, exclude, actor, trackedSources, records, paths, onPush, onPop }?)` | `UndoManager` — commits within `mergeInterval` ms of a step's first make one step (a [transaction](../guide/database#make-several-writes-atomic)'s commits one whatever the interval), `limit` steps are kept, `scope` keeps to one scope's ops (`'*'` the global one), `exclude(op)` leaves ops out, `actor` is who the undo's ops say made them; `trackedSources` keeps to commits whose `source` (a transaction's, a `Document`'s save) is one of them, `records` to these sids (or a predicate on the sid), `paths` to these fields and what hangs under them (a step's inverse keeps to them; a whole-record change is then not tracked); `onPush`/`onPop` are the `push`/`pop` listeners; holds the log from its oldest step (`log.pins`); stops itself on `close()`; a wrong option is a `TypeError` |
| `undo({ force }?)`, `redo({ force }?)` | `Promise<{ applied, skipped }>` — the newest step taken back (done again) as new ops; a field anyone else changed since is left alone and counted in `skipped`, a whole-record step with such a conflict is skipped whole, unless `force` |
| `canUndo`, `canRedo`, `size` | `boolean`, `boolean`, `{ undo, redo }` |
| `mark()` | Closes the current step: the next commit starts a new one |
| `group(fn)`, `groupStart()`, `groupEnd()` | Everything committed while `fn` runs — or between `groupStart()` and the outermost `groupEnd()` — is one step, whatever the interval; `group()` resolves to what `fn` returned |
| `steps` | `{ undo, redo }` — the steps each way, newest last, `{ id, meta, records, at, source, message, txn }` each: `meta` the application's object, the same on every event of the step, carried to its redo step and back (a selection kept as cursor tokens, restored through `position()`) |
| `clear()`, `stop()` | Drops the stacks; `stop()` also stops listening and lets the log compact |
| `on('push' \| 'pop' \| 'change', fn)` | An `Emitter`: `push` `({ direction: 'undo', records, step })` a step began or grew; `pop` `({ direction, applied, skipped, step })` a step was undone or redone (`step` the one taken back or done again, its `meta` to read); `change` `()` after anything that moved the stacks — those two, `clear()`, a purge forgetting its record |

## Presence (subpath)

`@alexify/syncom/presence` — who is here and what they are doing, per node, never logged. See [Presence](../guide/presence).

| Member | Notes |
| --- | --- |
| `createPresence(storage, { scope = '*', timeout = 30000 }?)` | `Presence` — an `Emitter` holding this node's state and the states it heard of, for one sync `scope`; a state lives `timeout` ms without a renewal (this node's renews itself); signed with the node's key when the [signing](#signing-subpath) plugin is registered; a wrong option is a `TypeError` |
| `set(state)`, `delete()` | `Promise<PresenceUpdate>` — this node's state (a JSON object of at most 64 keys, 8 deep, 16 KiB as JSON; `ALX_ERR_PRESENCE_SIZE` otherwise), newer by this node's clock, announced as an `update` event; `delete()` leaves (a null state) |
| `local`, `get(node)`, `states()`, `nodes()` | This node's state or null; a node's state or undefined; every state by node (`Map`); the nodes with a state |
| `encode(nodes?)` | `PresenceUpdate` — `{ p: 1, scope, s: [[node, clock, ts, state, sig?]] }` of every state known here, for a newcomer; `nodes` narrows it |
| `apply(update, { from }?)` | `Promise<{ applied, stale, forged, unsigned, refused }>` — takes what a transport brought: per node the newest by clock, a state older than the timeout is stale, a signature that does not verify is forged, an unsigned state under `sync.signatures: 'require'` is refused, a malformed or oversized entry too; with `from`, every entry must be that node's; another scope's update and this node's own entries are ignored |
| `destroy()` | `Promise<void>` — leaves (a last `update` with a null state), clears the timers, forgets every state |
| `on('change' \| 'update' \| 'refused', fn)` | `change` `({ added, updated, removed })` the nodes whose state came, changed, went (an expiry included); `update` `(update)` this node's state to send — what `storage.sync.presence(instance)` carries; `refused` `({ from, forged, unsigned, refused })` an update `apply()` refused entries of (a listener that throws is logged as `listener.error`) |

## Inspect (subpath)

`@alexify/syncom/inspect` — a record's anatomy and an anonymized copy. See [Devtools](../guide/devtools).

| Member | Notes |
| --- | --- |
| `inspect(storage, sid)` | `Promise<Inspection>` — `{ sid, present, encrypted, alive, data, reading, base, deleted, purged, v, fields, log }`: the data in the op model's terms and the composed reading (lens and hooks aside), the reset stamps, every field with its `kind`, whether it is `reachable` in the reading and the kind's counts and stamps (a register's `stamp`, a counter's `sums`, a set's `elements`/`live`, a block's `runs`/`cuts`/`ext`/`pos`/`vals`/`marks` or `nodes`/`moves`), and the record's retained log entries (`seq`, `eventId`, `type`, `origin`, `stream`, `ts`, `scope`, `field`, `actor`, `message`, `signed`, `skipped`, `scrubbed`); nothing written; `ALX_ERR_INVALID_SID` for a sid that is none |
| `indexAdvisor(db)` | `{ suggest(), stop() }` — watches every plan the database's cursors make from here on; `suggest()` is `[{ entity, index, queries }]`, most asked for first: the key — the query's equalities, a range field, the sort's fields — that would serve the queries no index served (`scan` other than `index`) or sorted (`sortedByIndex` false), as a copy; a plan well served asks for nothing; `stop()` takes the watch off |
| `anonymize(value, { salt, keys = true }?)` | A copy of any JSON value with every string — and every key unless `keys: false` — replaced by a stable hash of it under `salt` (`~` and sixteen hex digits, two xxHash32; the same string reads the same throughout; a fresh random salt when none is given); numbers, booleans and nulls as they are. Pseudonymous, not anonymous: the shape, lengths and numbers stay, and a guessable string is found again by whoever holds the salt. A value JSON cannot carry is a `TypeError` |

## Editor (subpath)

`@alexify/syncom/editor` — the editor-agnostic binding every editor adapter
builds on. See [Editors](../guide/editors).

| Member | Notes |
| --- | --- |
| `createTextBinding(storage, sid, path, adapter, { source, window, onReset, onError, onStop }?)` | Binds an editor, through an adapter (`setContents(ops)`, `updateContents(delta)`, `onChange(listener, fail)`: `fail(error)` for an edit the adapter could not read), to text field `path` of record `sid` over a [text handle](./text#the-text-handle) (`openText()`): the editor's edits are made at once over the handle's reading and logged `window` ms later (the storage's `defer` by default) as one transaction, keystrokes that continue each other as one op; every other writer's change reaches the editor as a delta in its indices. `{ sid, field, source, ready, shadow, pending, flush(), stop() }`; a reset, the record gone or a flush not logged (`ALX_ERR_UNLOGGED`) reloads the editor and drops what was not logged (`onReset`); five failures in a row stop it (`onStop`) |
| `compose(a, b)`, `transform(a, b, priority?)`, `transformIndex(index, delta, priority?)`, `applyToText(text, delta)` | Deltas (Quill's form): the two as one; `b` rewritten to apply after `a` (with `priority`, `a`'s insert first at a tie); where an index is once a delta has applied; a text once a delta has applied (an embed slot as U+FFFC) |
| `spansToDelta(spans)`, `deltaToSpans(ops)`, `spansToBlocks(spans)`, `blocksToSpans(blocks)` | A reading as a document delta and back; typed spans cut at the block markers (what `blocks()` reads) and back |
| `diffSpans(before, after)`, `diffBlocks(before, after)` | The delta that takes one reading to another — cuts and inserts, a marker changed as `{ retain: 1, attributes: { embed } }`, marks changed over what stays — for `applyDelta()` |
| `selectionToTokens(storage, sid, path, { anchor, head? })`, `tokensToSelection(storage, tokens)` | A selection as cursor tokens `{ sid, field, anchor, head }` that survive the edits around it, and back to indices (`null` once a place is gone) |
| `presenceCursors(presence, storage, sid, path, { key }?)` | The cursors a presence room holds on the field — each state's `key` (`cursor`) as tokens — resolved: `[{ node, state, anchor, head }]` |
| `createFit(read, diff)` | For an adapter: what its document differs from the field by, held for the editor's next edit — `{ unfit, base, hold(base, unfit?, back?), send(local, base), toDoc(index), toField(index) }` |
| `unfitReporter(storage, sid, path, name, onUnfit?)` | For an adapter: `(unfit) => void`, what its document leaves out of the field to `onUnfit` each time, or a warn `editor.unfit` once; a delta that only adds is not told |
| `followCursors({ presence, storage, sid, path, key, binding, selection, draw, report })` | For an adapter: a presence room followed until `stop()` — the other nodes' cursors on the field to `draw(cursors)` as the room changes and on `show()`, the editor's `selection()` published on `share()` once its edits are logged. Each runs one at a time and once more for what came meanwhile, so a burst of keystrokes is two lookups of the whole room and the last selection is the one published |
| `undoSteps(manager, binding, report)` | For an adapter's commands: `{ undo(run), redo(run) }` over an undo manager — whether there is a step and, with `run`, the step taken once the binding's edits are logged; a failure to `report` |
| `failureReporter(storage, sid, path)` | `(event, onError?) => (error) => void`: a failure of an adapter's own work to `onError`, or a warn `event` |

## ProseMirror (subpath)

`@alexify/syncom/prosemirror` — a ProseMirror editor bound to a text field. See [Editors](../guide/editors#bind-prosemirror).

| Member | Notes |
| --- | --- |
| `createProseMirror(storage, sid, path, { model, state, transform, view? }, options?)` | The prosemirror-* modules are the caller's, injected. `{ key, plugin, source, binding, attach(view), cursorPlugin(presence, { field, render, className }?), commands(undoManager), stop() }`; `options` as `createTextBinding`'s |
| `docToSpans(doc)`, `spansToDoc(spans, schema)` | A document as typed spans — a marker `{ type, parents, attrs }` per block-level node in document order, a textblock's text and inline nodes after it — and back; what the schema cannot hold is left out |
| `indexOfPos(doc, pos)`, `posOfIndex(doc, index)` | A document position as a text index of the field, and back |

## CodeMirror (subpath)

`@alexify/syncom/codemirror` — a CodeMirror 6 editor bound to a text field. See [Editors](../guide/editors#bind-codemirror).

| Member | Notes |
| --- | --- |
| `createCodeMirror(storage, sid, path, { state, view? }, options?)` | The @codemirror modules are the caller's, injected. `{ extension, source, binding, attach(view), cursors(presence, { field, className, render }?) → { extension, stop() }, commands(undoManager) → { undo, redo, keys }, stop() }`; `options` as `createTextBinding`'s |
| `deltaOfChanges(changeSet)`, `changesOfDelta(delta)` | A ChangeSet as a delta over the document before it, and a delta as change specs |

## Quill (subpath)

`@alexify/syncom/quill` — a Quill 2 editor bound to a text field. See [Editors](../guide/editors#bind-quill).

| Member | Notes |
| --- | --- |
| `createQuill(storage, sid, path, { Quill }, options?)` | Quill's class is the caller's, injected. `{ source, binding, attach(quill), cursors(presence, { field, label, color, onError }?) → { stop() }, commands(undoManager, { onError }?) → { undo, redo, bindings }, indexOf(index), posOf(index), stop() }`; `options` as `createTextBinding`'s, `formats` (`{ lines, marks, embeds }`) over `DEFAULT_FORMATS`, a `null` taking one out, and `onUnfit(delta)` for the structure Quill cannot hold. `attach` reads the editor's own registry, puts the placeholders in it and sets Quill's `history.options.userOnly`; `bindings` go into `modules.keyboard.bindings`; `cursors` needs the editor's quill-cursors module (`modules/cursors`) |
| `quillToSpans(ops, { formats }?)`, `spansToQuill(spans, { formats }?)` | A Quill document (inserts alone) as typed spans with ProseMirror's block markers, and back; a marker Quill has no blot for is a `syncom-embed` or `syncom-block` placeholder holding it. A list is read 64 levels deep |
| `DEFAULT_FORMATS` | What the document maps by default, in the table below |

| Quill | The field |
| --- | --- |
| a line | `paragraph`; its formats other than the ones below are the marker's `attrs` (`align`, `direction`, `indent`) |
| `header: n` | `heading { level: n }` |
| `code-block` (a run of lines) | one `code_block`, its lines joined by `\n`; a language other than `plain` as `attrs.language` |
| `blockquote` (a run of lines) | a `blockquote` container, a `paragraph` with `parents: ['blockquote']` per line |
| `list: bullet` / `ordered` (a run of lines) | a `bullet_list {}` / `ordered_list { order: 1 }` container, a `list_item` and a `paragraph` per line; `indent` nests a list in the item before |
| `list: checked` / `unchecked` | as `bullet`, the item `{ checked: true }` / `{ checked: false }` |
| `bold`, `italic`, `code`, `link` | the marks `strong`, `em`, `code`, `link { href, title: null }`; any other inline format a mark of its own name |
| `{ image: src }` (its `alt`, `title`) | an embed `image { src, alt, title }` |
| `{ video: src }` | a leaf block `video { src }`, its formats (`width`, `height`, `align`) the marker's `attrs`, as any block embed's |
| a block format the editor's registry has (`table`) | an attribute of the line's textblock |
| `{ formula: value }`, another embed `{ name: value }` | an embed `{ type: name, attrs: { value } }` |

## Store (subpath)

`@alexify/syncom/store` — a source of syncom's as a framework store. See [Frameworks](../guide/frameworks).

| Member | Notes |
| --- | --- |
| `toStore(cursor, options?)` | A query's rows, as `watch()` gives them; `undefined` until the first fetch |
| `toStore(record, options?)` | A live `Document`'s data — a copy per change; `null` once deleted |
| `toStore(presence, options?)` | A presence room's states, a `Map` by node |
| `toObservable(store)` | An interop Observable over a store — `subscribe(observer \| next)` → `{ closed, unsubscribe() }`, itself at `Symbol.observable` — for Angular's `async` pipe and `toSignal()`, RxJS's `from()`; never errors or completes, `unsubscribe()` lets the store go |
| `toStore(storage, sid, { path }?)` | The record as `get()` reads it — or the field at `path` (`'profile/city'`) — read again after every turn that changed it; the newest read wins |
| `toStore(db.local, key, options?)` | A [local document](../guide/local)'s value by key (`db.local`, `collection.local`); `null` once deleted |
| `toStore(state, path?, options?)` | [App state](../guide/state): the value at `path`, or the whole object; the options come third, after a `null` path for the whole object |
| `fromEvents(emitter, events, read, options?)` | `read()` (a value or a promise of one) at the start and after each of `events` — the sync manager's `peers()` on `peer` and `sync`, say |

A store is `{ subscribe(run), getSnapshot(), value, error, ready }`: `subscribe` calls `run(value)` at once and on every change and returns the stop function (Svelte's contract); `getSnapshot()` keeps its identity until a change (React's `useSyncExternalStore`). The source is watched from the first subscriber to the last; without one the store answers the last value it saw. `options`: `initial` (what the store holds before the source gave anything), `onError` (a failure of the source; `error` holds it until the next value).

## Branch (subpath)

```js
import { branch, merge, branchInfo, drop } from '@alexify/syncom/branch';
```

A storage forked from another and merged back — see
[Branches](../guide/branches); the rules in [Branches](./versions#branches). Off the main entry; opens the branch
through the parent's own constructor, so it bundles no engine.

| Function | Returns | Notes |
| --- | --- | --- |
| `branch(parent, { path, from?: { tag } \| { at }, attachments?, signal?, onProgress?, ...options })` | `Promise<Database>` | A storage at `path` — a new identity — standing at the parent's state, or at the tag; opened with `options` (`fsi` the parent's unless given; `sync` gets `retention: { ops: 0 }` and `autoStart: false`); the bytes of the attachments its records name are copied into the branch's blobs store unless `attachments: false`; writes `branch.json`; rejects with `ALX_ERR_BRANCH_EXISTS` for a path that holds a `branch.json` or any other file (another storage is never taken over), `ALX_ERR_TAG_NOT_FOUND` for a tag the parent has not, `ALX_ERR_HISTORY_GONE` for a `from.at` version its log no longer gives exactly (`branchInfo().forkedAt.at` keeps the version as given); a fork that fails leaves nothing behind |
| `merge(source, { into, signal?, onProgress? })` | `Promise<{ ops, pages, joined, blobs, missing }>` | Hands `into` the ops it lacks through `applyRemote`, in pages — of every stream the source holds; `joined: true` when the source's log no longer held what `into` needs of any of them (a third node's included) and its state was joined instead, never a gap; `blobs` the attachments' blobs brought along, those `into` lacked, and `missing` the digests it names whose bytes neither holds (`branch.blobs.missing` at warn). Either way round; a storage into itself is a `TypeError` |
| `branchInfo(storage)` | `Promise<BranchInfo \| null>` | `{ parent, forkedAt: { eventId, vector, ts, tag }, createdAt, missing }` from the directory's `branch.json` (`missing`: the attachments it was made without, `{ count, sample }`, the first hundred digests), or `null`; rejects with `ALX_ERR_CORRUPT` when the file cannot be read |
| `drop(storage)` | `Promise<void>` | Closes the branch and removes its files (the directories stay); a storage with no `branch.json` is refused with a `TypeError`, an unreadable one with `ALX_ERR_CORRUPT` — this is the one call that deletes data, and it takes only what `branch()` made |

## Search (subpath)

```js
const { createSearch, normalize, trigrams, cosine, euclidean, manhattan, dot, isVector } = require('@alexify/syncom/search');
```

| Export | Notes |
| --- | --- |
| `createSearch({ minOverlap }?)` | For `createDatabase({ search })`: a function that makes a fresh trigram index per searchable entity. `minOverlap` (0 to 1, default 0.3) is the share of a query's distinct trigrams a record must hold to match; anything else is a `TypeError` |
| `normalize(text)` | What the index sees: decomposed, combining marks stripped, lower case, letters and digits only, one space between words |
| `trigrams(text)` | The per-word, space-padded trigrams of the normalized text |
| `cosine(a, b)`, `euclidean(a, b)`, `manhattan(a, b)`, `dot(a, b)` | The distances a cursor's `nearest(field, vector, k, { distance })` takes by name or as a function — over two arrays of numbers of one length, smaller is nearer: 1 − the cosine of the angle (1 for a zero vector), the Euclidean length, the sum of absolute differences, and the negated dot product (a larger product is nearer) |
| `isVector(value)` | Whether `value` is a non-empty array of finite numbers — what a row's field must be for `nearest()` to measure it |

An index is a `TextIndex` — `put(sid, text)`, `remove(sid)`, `query(text)` →
`[{ sid, score }]`, every match, best first, ties by sid — plus `size`, the
records it holds. Any object with the three methods can stand in for it. The
ranking and the costs are in [Full-text search](../guide/fulltext-search).

## wrpc adapter

```js
const { createWrpcLink, isSyncLink, SYNC_INTROSPECTION } = require('@alexify/syncom/wrpc');
```

`createWrpcLink(client, { unit = 'syncom', keepOpen = false }?)` wraps a `WrpcClient` into a
[link](./wire#the-link-contract); see [wrpc transport](../guide/replication-websocket). The link's `stream(id)`
and `createStream(name, size)` are the client's `getStream` and `createStream`: wrpc's binary streams, which
snapshot pages and attachments' bytes cross as, written with the writable's `writeAll` — wrpc 3.1 or later.

The client is the link's: `enableNode(url, false)`, `removeNode(url)` and the database's `close()` close it. With
`keepOpen: true` it stays open, for a client your application calls its server through as well and closes itself. The
node then says goodbye to the host ([`syncom/bye`](./wire#bye)) as it goes, so another node may take its place on the
connection; a connection holds one node at a time (409 `CONNECTION_TAKEN` for a second). The database's `close()`
waits for that goodbye, five seconds at most.

`SYNC_INTROSPECTION` is what the adapter feeds `client.use()` (under `unit`), so
the procedures exist on `client.api` without a `load()`. `push`, `blob`,
`blobPut` and `bye` are called with wrpc's `{ retry: false }`: the engine asks them again
itself, and hears a refusal at once whatever the client's `retry`; a hello, a
feed and a snapshot are the client's to ask again. `createSharedChannel` calls
so too: a follower tries its write again by the call's id.
