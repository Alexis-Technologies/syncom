---
title: Engines and backends
description: The storage contract as a specification, from engines, stores and write sets to capabilities, the five-function fsi, durability and locking.
---

# Engines and backends

This page is the specification of the storage contract: what an engine is, the stores of the database it
opens, the write set, the capabilities, the op log's medium, the fsi a files engine runs over, durability, the
lock, and every engine and backend the package ships. The guide's [Storage overview](../guide/storage) says
which one to choose; this page says what each one does.

Everything a database persists (records, the op log, the chain, the keys, the peer registry, the catalog, the
tags, local documents, checkpoints, attachments' bytes) goes through its **engine**. `createDatabase({ engine })`
takes one. Without it a database opens in Node.js through the **files engine** over a backend, an **fsi**: the
platform's own (`node:fs/promises`), or the one `createDatabase({ fsi })` names. In a browser the core has no engine of its
own and refuses a database without one (`ArgumentError`): `filesEngine()` of `@alexify/syncom/fs` is the files engine over
OPFS, or over a backend given, and what `@alexify/syncom/all` opens with there.

## Engine

An engine is a factory of databases: one object shared by every database that opens through it, a database
per `path`.

| Member | Meaning |
| --- | --- |
| `name` | A non-empty string: `'files'`, `'memory'`, `'idb'`, `'sqlite'`, `'mongodb'`, or yours |
| `capabilities` | What the medium can do (see [Capabilities](#capabilities)) |
| `open(path, { logger, durable })` | Resolves to the database at `path` (an [EngineDb](#the-database-an-engine-opens)), made when absent |
| `remove(path)` | Every store of the database at `path`, gone; the database must be closed |
| `fsi` | The files engine's backend; absent on a native engine |
| `close()`, `destroy()` | A native engine's own: its connection closed, its medium deleted (see each engine below) |

`isEngine(value)` is true for an object with `open()`, `remove()`, a non-empty `name` and a `capabilities`
object. `createDatabase({ engine })` checks the same and throws a `TypeError` naming the first member
missing; `createDatabase({ engine, fsi })` is a `TypeError` (the files engine is how a backend becomes an
engine). The database answers `db.engine` (the engine) and `db.fsi` (the files engine's backend, `null`
under a native engine). A database never closes the engine it was handed.

`open()` is called before the lock is taken, with the database's `logger` and its `durable` setting. The
files engine and the SQLite engine read `durable` there, the files engine however it was built: by the
database from `fsi`, or by hand and handed in as `engine` (see [Durability](#durability)).

## Capabilities

`capabilities` is a frozen object with every key below; an engine spreads its own over the defaults, and the
database asks nothing a medium lacks.

| Capability | Default | Meaning |
| --- | --- | --- |
| `atomicBatch` | `false` | Every write set lands whole or not at all |
| `indexes` | `false` | The engine keeps the catalog's rows (`db.catalog`); the core saves the catalog to `kv` otherwise |
| `changeStream` | `false` | Another instance over the same database hears its writes (`db.changes`) |
| `exclusiveCreate` | `false` | `kv.create` makes a key exclusively (`EEXIST` when it is there) |
| `lock` | `'kv'` | How one instance holds a database: `'kv'` through the lock key, `'native'` through the engine's own lease (`db.lock`) |
| `shared` | `false` | Several instances may open one database at once: what a read-only follower needs |
| `blobs` | `false` | A `blobs` store for attachments |
| `append` | `false` | The log's medium appends a line to a journal (a file per group otherwise) |
| `localId` | `false` | A record read answers its `_id`, the medium's own name of the record, and `write()` the ones it made (see [records](#records)) |
| `uniques` | `false` | A `uniques` store keeps a unique key's reservations, and a write set's `uniques` member lands with the rest (see [uniques](#uniques)) |
| `concurrent` | `false` | Several instances write the database at once, each through a slot of its own (see [Many writers](#many-writers)) |
| `catalogRows` | `false` | The catalog's rows ride in a write set (`catalog`) and `catalog.rows({ after, limit })` lists them a page by sid: several writers keep them in step with the records and open from them (see [Many writers](#many-writers)) |

What the shipped engines declare:

| Engine | `atomicBatch` | `indexes` | `changeStream` | `exclusiveCreate` | `lock` | `shared` | `blobs` | `append` | `localId` | `uniques` | `concurrent` | `catalogRows` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `filesEngine(fsi)` | false | false | false | where `fsi.create` | `'kv'` | false | true | where `fsi.append` | true | true | false | false |
| `memoryEngine()` | true | true | true | true | `'kv'` | true | true | false | true | true | false | false |
| `idbEngine()` | true | true | where a `BroadcastChannel` | true | `'kv'` | true | true | false | true | true | where a `BroadcastChannel` | where a `BroadcastChannel` |
| `sqliteEngine()` | true | true | false | true | `'kv'` | false | true | false | true | true | true | true |
| `mongoEngine()` | `transactions` | true | `changes` | true | `'native'` | true | true | false | true | true | `transactions` and `changes` | `transactions` and `changes` |

The wrappers (`atRest()`, `blobsEngine()`, an engine over a port) answer the capabilities of the engine they wrap,
`localId` included; `atRest()` answers `indexes`, `uniques` and `concurrent` false, and an engine over a port
`concurrent` false (a slot and a log group's write set do not cross the port).

## The database an engine opens

`engine.open(path)` answers an **EngineDb**, a set of stores over one `path`. `createDatabase()` throws a
`TypeError` naming the first required member missing.

| Member | Required | Meaning |
| --- | --- | --- |
| `path`, `capabilities` | yes | The path it was opened at, the engine's capabilities |
| `kv` | yes | Small named texts by namespace and key |
| `records` | yes | The records by sid |
| `pieces` | yes | The runs of a large list or text beside its record |
| `copies` | yes | A tag's copies of records |
| `log` | yes | The op log's medium |
| `write(batch)` | yes | One [write set](#the-write-set) |
| `close()` | yes | Lets the database go (the engine stays open) |
| `blobs` | where `capabilities.blobs` | Attachments' bytes by digest |
| `catalog` | where `capabilities.indexes` | The catalog's rows, kept by the engine |
| `changes` | where `capabilities.changeStream` | What another instance over the database wrote |
| `lock(options)` | where `capabilities.lock` is `'native'` | The engine's lease on the database |
| `mutex(name, options)` | no | A [named lock](#named-locks) the engine holds itself (MongoDB); without it a named lock is kept in the `locks` kv namespace |
| `uniques` | where `capabilities.uniques` | A unique key's reservations (see [uniques](#uniques)) |
| `estimate()` | no | `{ usage, quota }` in bytes, what the medium can say of the room |
| `fsi` | no | The files engine's backend |
| `held(prefix)` | where `capabilities.lock` is `'native'` and `concurrent` (refused at the open without it) | What is leased now, read on the medium's clock and never taken: `{ lock, names }` — whether the database's lease is a live holder's, and the live named locks whose name begins with `prefix` |
| `sweep(options)` | no | Takes out the temporary files a crash left of the medium's own writes (`options.signal` cuts it short), how many: asked once by a writer's open under its lock, never by a reader — the files engine over a backend that stages its writes |

### kv

Small texts by namespace (`''` is the root) and key: `get(ns, key)` → text or `null`, `has`, `list(ns)` →
the keys, sorted (an absent namespace is empty) — `list(ns, { prefix })` those that begin with `prefix`, a range of
the medium's index where it has one (SQLite, MongoDB, IndexedDB; the files engine lists its directory and narrows
the answer): a hint, so a caller filters as well, and an engine of your own may answer every key —
`put(ns, key, value, { atomic, mode })`, `remove` (a no-op
when absent), and `create(ns, key, value)` where `capabilities.exclusiveCreate` (rejects with
`code: 'EEXIST'` when the key is there). `put`'s options are hints for the files engine's backend: `atomic`
asks for the text to land whole or not at all, `mode` for file permissions (the private keys ask `0o600`).

A key is a text of 1 to 255 characters with no `/`, no `\`, no control character, and neither `.` nor `..`
(`isKvKey`); a namespace is `''` or keys joined by `/` (`tags/<tag>/index`). The files engine and a served
engine refuse anything else with a `TypeError` before a store sees it. The namespaces a database writes
(`KV_NAMESPACES` in `src/engine.js`, what `copyEngine` copies, `locks` and `uniques` excepted, and the files engine
sweeps):

| Namespace | Keys |
| --- | --- |
| `''` | `node.json`, `name.json`, `writers.json`, `slot.<name>.json`, `schema.json`, `tags.json` (and `tags.corrupt.json`), `branch.json`, `lock.json` (and its holder's `lock.<id>.beat`), `moved.json`, `copy.json` |
| `keys` | `public.pem`, `private.pem` (RSA, the encryption plugin), `sign-public.pem`, `sign-private.pem` (Ed25519, the signing plugin) |
| `blockchain` | `<hash>.json` per block, `.blockchain.json` the tail |
| `index` | `catalog.json` |
| `remote` | `<url, URI-encoded>.json` per registered node |
| `local` | `<key>` per local document |
| `pipeline` | `<name>` per pipeline checkpoint |
| `tombstones` | `<sid>` per folded tombstone |
| `shared` | `cursor.json`, a hub's cursor in a shared log; `word.<16 digits>`, an entry it has to say there beside its ops, removed once the topic took it |
| `connector` | `<name>` per connector checkpoint |
| `uniques` | `keys.json`, the core's marker of the unique keys the storage reserves (`[entity, key]` pairs); under the files engine a key's [reservations](#uniques) too, a file each named by 64 hex digits, which `kv.list('uniques')` lists beside it. Never copied: the target of a copy reserves again at its open |
| `locks` | the [named locks](#named-locks) held here, a lock its holder's and never copied: `<name>` the lock, `<name>~takeover~<id>` the claim on one incarnation of it while one opener takes it over, `<name>~<id>~beat` its holder's beat, `<name>~gen` the count of its grants |
| `waits` | the tickets of those who wait for a [named lock](#named-locks), a ticket its waiter's and never copied: `<name>~<when, base 36>~<id>`, a body as a lock's, written again every third of the waiter's lease and taken out when it leaves the line |
| `nodes` | `<hash>` per node a host bound to a user (`unit({ nodes: 'bind' })`): `{ v: 1, node, principal, at, released }` (`principal` null for one released, `released` the binding it ended), under the SHA-256 of the node's id as base64url; the database's, one for every instance |
| `revoked` | `<hash>` per node a host took scopes back from (`sync.revoke`): `{ v: 1, node, marks }`, a mark `[scope, hub, taken, given]`, under the same hash; the database's, one for every instance |
| `uploads` | `<digest>.<node>` per attachment a dialed node still waits for the bytes of: `{ v: 1, url, sid, name, at }` — `<node>` 20 characters of the SHA-256 of the node's url, `at` its place in the order noted; written once, removed once the bytes went up (see [`blobPut`](./wire#blobput)) |
| `tags/<tag>/index` | `catalog.json`, a tag's catalog |

What the root namespace's keys hold:

| Key | Content |
| --- | --- |
| `node.json` | `{ id, plugins }`: this node's identity — its signing key, or what `getSid` minted without the `signing` plugin — and the kind plugins the directory ran with (a reopen without one of them is `ALX_ERR_PLUGIN_MISSING`) |
| `schema.json` | `{ version, migrated, hash }`: the schema version and snapshot hash this directory last ran, and when that version first ran here (see [Versions and the lens](./api#versions-and-the-lens)) |
| `tags.json` | `{ format: 1, tags: [{ name, eventId, seq, ts, vector, createdAt }] }`, oldest first; `tags.corrupt.json` once it could not be read (see [Tags](./versions#tags)) |
| `branch.json` | `{ format: 1, parent, forkedAt, createdAt }`, in a branch only (see [Branches](./versions#branches)) |
| `name.json` | `{ name }`: what the database is called, written by its first writer (see the [`name` option](./api#createdatabase-options)) |
| `slot.<name>.json` | `{ origin }`: the node of slot `<name>` of a database several instances write, written by the slot's holder once its identity is read. Every instance reads them: an op naming a sibling slot's origin is the database's own, whatever peer brought it |
| `writers.json` | `{ mode: 'many' }`: the database is several instances' (`writers: 'many'`), written before its first slot is taken and kept. An open without `writers: 'many'` is refused while it is there (`ALX_ERR_MANY_WRITERS`); `writers: 'one'` given by name takes it off once no slot is held |
| `lock.json` | `{ id, pid, threadId, host, started, space, since, ttl }` while an instance holds the database through the lock key outside a browser, never written again; its holder beats under `lock.<id>.beat` (`{ at }`) (see [One instance per database](#one-instance-per-database)) |
| `moved.json` | `{ to: { path, engine }, at }`: where `rotateAtRest()` copied the database; the directory opens nowhere until `dropDatabase()` (`ALX_ERR_MOVED`) |
| `copy.json` | `{ from, started }` while `copyEngine()` writes a target; a target that holds it without an identity is a copy cut short |

Every record names the chain block that committed it (`block`), which is what makes `validate()` possible, and
its `meta` is the replication bookkeeping — per-field clocks, the reset watermarks, the tombstone, the counters,
the sets, a list's or a text's block, a tree's moves — what lets two nodes' copies merge. A deleted record keeps
its file as a tombstone until a cleanup folds an old one into the `tombstones` namespace.

### records

`get(sid)` → the stored record (`{ data, meta, encrypted, timestamp, block, gen?, type? }`, `type` the
collection of a tombstone whose data is empty) with its `_id` beside — and its `rev` where the engine counts a
record's writes (MongoDB, SQLite, IndexedDB; see [Many writers](#many-writers)) — or `null`; a record the medium holds that is no
record rejects with `ALX_ERR_INTEGRITY` (`reason: 'unreadable'`, the parse error as `cause`). `raw(sid)` → its text as
it was handed in (a native engine stringifies on demand), no `_id` or `rev` in it. `has(sid)`. `getMany(sids)` → a
`Map` of the sids found, in the order asked, each with its `_id` (and `rev`). `sids({ after, limit })` → every sid the medium holds,
tombstones included, in sid order, after `after`, at most `limit`. Records are written only through `write(batch)`.

A record's `_id` is the medium's own, local name of the record: never replicated, never in an op, a meta, the log,
a dump or a snapshot, so another node holds the same sid under another `_id`. One database answers one kind:

| Engine | `_id` |
| --- | --- |
| `filesEngine(fsi)` | A positive integer, a counter of the database: the last member of the record's file (`,"_id":7}`), the counter `^ids.json` in the root |
| `memoryEngine()` | A positive integer, a counter of the database from 1, kept with the record |
| `idbEngine()` | A positive integer, a counter of the database in `meta` (`ids`), moved in the write set's transaction — a block of 256 at a time by a handle without a slot, which hands them out from memory — kept on the record's row |
| `sqliteEngine()` | The row's rowid (`AUTOINCREMENT`) |
| `mongoEngine()` | The document's ObjectId, as its 24 hex digits |

It is stable while the record lives in the medium: a write of the record keeps it (from the medium's own row where
the engine has it at hand, else from the write set's row, which names the `_id` the core read), and a record
removed and made again gets a new one, never one handed out before. Two databases of one engine count each on its
own (SQLite's rowids count across the file). A stored object's own `_id`, if it has one, is never the medium's:
a read answers the engine's. `isLocalId(value)` in `src/local-id.js` is the test, a positive safe integer or 24
lowercase hex digits.

### pieces

A list or a text of 1 024 runs or more keeps its runs in pieces of 512 beside its record, by the names the
record's meta holds: `get(sid, name)` → text or `null`, `getMany(sid, names)` → a `Map`, the absent left out,
`remove(sid, name)`. Pieces are made and dropped by the write set that carries their record.

### copies

A tag's copies of records as they were before their first change after the tag: `get(tag, sid)`, `has`,
`sids(tag)` (in sid order), `put(tag, sid, text)`, `remove(tag, sid)`, `drop(tag)` (every copy of the tag).

### uniques

Where `capabilities.uniques`, a unique key's reservations: for a key the storage checks (the core's `unique` option,
or a key's own `check`), one row per value a live record holds, `(entity, key, value)` → the sid that holds it.
`entity` is a collection's name, `key` the key's fields joined by `,`, `value` the catalog's key of the value (a text
of any length). `get(entity, key, value)` → the holder's sid or `null`; `list(entity, key, { after, limit })` →
`[[value, sid]…]` of the key, after `after` (exclusive), at most `limit`, in the medium's order of the values: their
code units in memory, the files engine and IndexedDB, their UTF-8 bytes in SQLite and MongoDB — the same order
except where one value holds a character past U+FFFF and the other one of U+E000 to U+FFFF at the same place.
`count()` → how many reservations the database holds, of every key: what `db.stats().uniques.reservations` is
counted by, at most once a minute. Reservations are written only through `write(batch)`, kept by the core in the write set that lands the records
they name; `copyEngine` never copies them.

| Engine | A reservation |
| --- | --- |
| `filesEngine(fsi)` | `<path>/uniques/<hex>`: the 64 hex digits of the SHA-256 of `[entity, key, value]`'s JSON, its text `{ entity, key, value, sid }`, written whole; a file that does not read is `ALX_ERR_CORRUPT` (`key`). `list` and a drop read the namespace whole; `count` lists its names and reads no file |
| `memoryEngine()` | A `Map` of a key's values, sorted once per change |
| `idbEngine()` | A row of the `uniques` store, `[p, entity, key, value]` → `{ sid }` |
| `sqliteEngine()` | A row of the `uniques` table, `(p, entity, key, value)` → `sid` |
| `mongoEngine()` | A document of the `uniques` collection, unique by `{ p, entity, key, value }`, fenced by the lease's generation |

### blobs

Attachments' bytes by their SHA-256: `get(digest)` → a `Uint8Array` or `null`, `has`, `list()` (sorted),
`put(digest, bytes)`, `remove`. A copy goes in and a copy comes out. Every store checks the key at its door
(`checkDigest`: 64 lowercase hex characters, a `TypeError` otherwise) and takes a `Uint8Array` of at most
`MAX_STORED_BYTES`: `MAX_BLOB_BYTES` (64 MiB, the cap on plain bytes at every door that takes them) plus the
1 084 bytes the [at-rest seal](#a-blob-at-rest) adds to a blob at the cap; past it, `ALX_ERR_BLOB_TOO_LARGE`. Blobs are outside the write set: a blob is written
before the record names it, and the same bytes are the same blob. A store need not write a digest it holds again:
a `put` of one may leave the stored bytes as they are, so that a reader of a blob never has it rewritten under it.
To replace what a digest holds, remove it first.

The memory, IndexedDB, SQLite and MongoDB engines keep a blob as a head and its bytes in parts (a mebibyte; four
in MongoDB), and have the stream members below. The files engine's store, and a served engine's, hold a blob
whole.

#### The stream members

A store may also pass a blob on in pieces. It then has all of these members, or none of them:

| Member | Contract |
| --- | --- |
| `maxBytes` | How large one blob may be through `write`: a positive safe integer |
| `size(digest)` | The blob's bytes, or `null` where it is not there |
| `read(digest, { start, end }?)` | `{ size, chunks }`, or `null` where the blob is not there. `size` is the whole blob's; `chunks` is an async iterable of `Uint8Array`s, each the reader's own, over `[start, end)`. The bounds are a slice's: `start` is 0 and `end` the size by default, an end past the size is the size, a start past it reads nothing. Bounds that are no whole bytes, or an end before the start, are a `TypeError` |
| `write({ digest, length }?)` | A session: `write(chunk)`, `commit(digest)`, `abort()`. `length` is a hint of what is coming. `digest`, where it is said, is a promise: the session commits under it or not at all, so a store may lay the bytes at that digest's place at once |
| `collect({ olderThan }?)` | Takes away the sessions nobody finished that began more than `olderThan` milliseconds ago (a day by default) and resolves to how many |

Nothing a session wrote is seen by `has`, `list`, `size`, `read` or `get` until `commit(digest)` names it, whole.
`abort()` leaves no trace. A chunk is the caller's again when `write` resolved; a `write` or a `commit` on a session
that was committed or aborted is a `TypeError`, and so is a commit under another digest than the session was opened
for; `abort()` resolves however often it is called. A commit that fails takes what it wrote away: a store behind
`blobsEngine()` is asked to — its session's `abort()` is called once after a `commit()` that rejected — and need
not clean up in `commit` itself. Two sessions may commit the same digest: neither fails and the blob is there
once. A session past `maxBytes` rejects with `ALX_ERR_BLOB_TOO_LARGE`.

A store never hashes what it is given: under encryption at rest it holds ciphertext, and a digest names the plain
bytes. Whoever writes a stream counts and hashes it on the way and commits only what matches. A store with the
whole members alone is read and written whole, one blob in memory at a time: a stream into it is within
`MAX_BLOB_BYTES` (64 MiB), the cap of a `put` of bytes in hand, so what a stream left there a whole read reads.

#### A store of their own

`blobsEngine(engine, store)` from `@alexify/syncom/blobs` answers the engine contract with `blobs` kept in `store`
and every other store where `engine` keeps it. `capabilities.blobs` is true whatever the engine's own, the engine's
own blobs store is left unread, and the wrapped engine keeps the engine's `name`. A store is three members:

| Member | Contract |
| --- | --- |
| `name` | A non-empty string |
| `open(path, { logger }?)` | Resolves to the blobs of the database at `path`: the five functions above, and a `close()` if the store needs one. It makes no round trip. A keyspace may also have `removeMany(digests)` — the blobs gone in as few asks as the store has for it, which is what `db.attachments.sweep()` calls where it is there (a bucket: a thousand keys a request, where a sweep was a request a blob). It removes the blobs alone: a keyspace that keeps published copies takes a blob's copies with it in `remove`, and never here, since a sweep takes back the copies it listed before it removes a blob |
| `remove(path)` | Removes every blob of the database at `path`, and no other path's |

A store has no `capabilities`; that member is what tells it from an engine. Each path is a keyspace of its own:
what one path put, no other lists, reads or removes. The wrapper checks every key and every blob before the store
sees them, and answers `list()` as the digests alone, sorted, so a store checks nothing of that itself; handing a
copy in and a copy out stays the store's. `remove(path)` on the wrapped engine removes the store's blobs first and
the engine's database after. `memoryBlobs()` is the store in memory, with `paths` and `size(path)`.

A store's keyspace may have the [stream members](#the-stream-members), all of them or none; a part of them is a
`TypeError` at `open`. The wrapper hands them on behind the same door: a key and a range are checked before the
store is asked, a session's chunk is a `Uint8Array`, its bytes are counted against the store's own `maxBytes`, its
commit names a digest, and nothing reaches the store's session once it is over — so a store's session checks none
of that itself, and an abort reaches it once and never after a commit: a commit that fails cleans up after itself.
`memoryBlobs()` has them, in parts of a mebibyte, and [`s3Blobs()`](./api#s3-subpath) as multipart uploads. A
keyspace may also have `presign` — `put`, `get` and `check`, all three, as `s3Blobs({ presigner })` does: URLs for
a peer's own upload and download. The wrapper hands it on with every digest checked before anything is signed for
it; `atRest(store)` does not, since a peer could not read what it seals. And it may have `publication` — `url`,
`publish`, `unpublish`, `published` and `list`, all five, with `access` (`'all'` or `'marked'`), as
`s3Blobs({ publicUrl })` does: a copy of a blob that a reader fetches with no signature. The wrapper hands it on
the same way, the list filtered to digests; `atRest(store)` does not. A read-only database (`readOnly: true`) reads a blob whole or in pieces and refuses `put`, `remove`,
`write` and `collect` with `ALX_ERR_READ_ONLY`.

### catalog, changes, lock, estimate

`catalog.load()` → `{ indexes, stamp, rows }` or `null`; `catalog.save(indexes, stamp, { all, changed, whole })`
writes what changed (`changed`: the sids put since the last save, `null` for a row removed; `whole` when the
store holds none of this catalog's rows and `all()` is every row). Where `capabilities.catalogRows`,
`catalog.rows({ after, limit })` → `{ indexes, rows: [[sid, row]…], next }` lists the rows the store holds by sid —
`limit` of them after `after`, every one without a limit — whatever its head says (`indexes`: the head's, or
`null`), `next` the sid the next page goes on after (null at the end: a row that does not parse is left out of a
page, never out of its count): what an instance of several writers opens from, 5 000 rows a listing — the rows landed
with the records, by their write sets, and no save. Every row in one answer was 0.9 s and every row in memory at
once at 200 000 records.

`changes.subscribe(listener)` → the unsubscribe. The listener hears `{ p, records: sids }` per write set of
another instance (IndexedDB also `{ p, log: [first, last] }` per log group, and tells two handles of one engine
apart; SQLite one message per poll, the sids of every set landed since, on a slot's handle alone), never this
instance's own, and
`{ error }` once when the stream ends; the subscription is then over. A follower subscribes before it loads,
subscribes again after an end and reads every record again (`ALX_ERR_FOLLOW_LOST`).

`lock({ mode, staleAfter, poll, timeout, onLost })` → a lease `{ release(), gen?, expiresAt?, subscribe? }`;
see [One instance per database](#one-instance-per-database). `mutex(name, { mode, staleAfter, poll, timeout, signal,
onLost })` → `{ token, expiresAt?, subscribe?, release() }`, a named lock the engine holds itself; see
[Named locks](#named-locks).

`estimate()` → `{ usage, quota }` in bytes, `null` where the medium cannot say; `db.quota()` asks it, or, under
the files engine, the volume (`statfs` of the path in Node, `usage` null; the Storage API in a browser).

### The log medium

`log` is what `OpLog` writes its groups, segments and index through; the core owns the log itself. The files
engine's is the journal store of `src/fs/journal.js`; the memory engine's `logStore` in
`src/memory/engine.js` is the smallest model of the same contract.

| Member | Meaning |
| --- | --- |
| `load()` | The saved index, every retained entry sorted and unique, the open groups with the seqs no segment holds yet, the floor, and whether the medium held entries that did not read (`lost`: the log then says its past is not whole, `droppedTs`) |
| `append(entries, headers, { first, last, sealedTo, onFail, entriesBetween, with })` | One group, durable; answers whether it landed. A group that did not calls `onFail(error)` before anything else is awaited. `with`, where `capabilities.concurrent`: a [write set](#the-write-set) landed in the group's transaction — the two whole or neither — and the answer is the set's `{ assigned, revs }` where it is given (see [Many writers](#many-writers)) |
| `seal(entries, from, to)` | A segment of the seqs `from`..`to`, whole or not at all |
| `sealed(to)` | The open groups up to `to` let go once their segment holds them |
| `drop(segment)` | The oldest segment removed (compaction) |
| `saveIndex(index)` | The log's index (epoch, floor, next, vector, heads, stamps) |
| `scrub(seqs, { sid, sids, sealedTo, entriesBetween })` | The entries at `seqs` written again as the log holds them now (a purge of the records `sids`, `sid` the one where it is one alone) |
| `journaled`, `segments`, `sealedTo`, `open`, `corrupt`, `health` | What the medium holds: whether it appends lines, the sealed segments, the last sealed seq, the open groups, the files that failed their checksum, a summary |

## The write set

`write(batch)` lands one write set: a transaction of many records is one, a single write another, and the
chain's block and tail ride in it as kv puts.

```ts
{
  records?: { sid, stored?, text?, _id?, rev?, pieces?: { put?: [name, text][], remove?: name[] } }[],
  remove?: (sid | [sid, rev])[],               // records removed (a tombstone folded, a record forgotten);
                                               // [sid, rev] where capabilities.concurrent: only at that rev
  kv?: { put?: [ns, key, value, options?][], remove?: [ns, key][] },
  copies?: { put?: [tag, sid, text][], remove?: [tag, sid][] },
  uniques?: {
    drop?: [entity, key][], put?: [entity, key, value, sid][],
    remove?: ([entity, key, value] | [entity, key, value, sid])[],  // with a sid: only where it still holds the value
    claim?: [entity, key, value, sid][],       // where capabilities.concurrent: a put only where no other sid holds it
  },
  catalog?: {                                  // where capabilities.catalogRows: the catalog's rows, with the records
    put?: ([sid, row] | [sid, row, rev])[],    // with a rev: only where the record is at that rev now
    remove?: sid[],
  },
}
```

A record row carries `stored` (the object) or `text` (its JSON as given), exactly one, and MAY carry `_id`, the
record's `_id` the core read (`isLocalId`: a positive integer or 24 hex digits), and `rev`, the rev the row was based
on where `capabilities.concurrent` (a non-negative safe integer; see [Many writers](#many-writers)). Every namespace,
key, tag and piece's name is a kv key, every sid a record sid, every value a text; a reservation's `entity` and `key`
are non-empty texts and its `value` a text; anything else is a `TypeError` naming the member (`checkWriteSet` in
`src/write-set.js`). Two members say what their writer JUDGED, so that what another instance did since is not taken
with it: a removal `[sid, rev]` (several writers) removes the record only at that rev — another rev, or no record
where one was judged, fails the set with `ALX_ERR_WRITE_CONFLICT` naming the sid — and a reservation's removal with
a fourth cell, `[entity, key, value, sid]`, takes the value only where its row still names that sid (on every engine
that keeps reservations; a row another sid holds by now is left, without an error).

`uniques` is for an engine that keeps [reservations](#uniques) alone (`atRest()` refuses a set that carries it). It
lands in its order, unconditionally: `drop` deletes every row of `[entity, key]`, `remove` the row of a value (an
absent one is nothing), `put` makes the sid the value's holder, over whatever held it.

`write(batch)` resolves `{ assigned }`: a `Map` of sid → `_id` of every record the set made new — a record the
medium did not hold, or one written by hand without an `_id` — and an empty `Map` where it made none (a set of kv
texts, copies or removals alone). Where `capabilities.concurrent` it resolves `revs` beside it, a `Map` of sid → the
rev each record it wrote holds now (see [Many writers](#many-writers)). A record written again keeps its `_id` and is not in it. A removal takes the
`_id` with the record. The engines that have the record's `_id` at hand (memory, SQLite, MongoDB) keep their own and
need no row's word; the files and IndexedDB engines take the row's at its word, with no read, and read the record
they overwrite only where the row names none.

Where `capabilities.atomicBatch` the set lands whole or not at all. Elsewhere it lands in the order a crash is
safest in: the reservations (the core's marker of the keys reserved is a kv put of the rows it names), then the kv
puts (a chain block before the records it names), then the tags' copies (a record as it was,
before its file changes), then each record with the pieces it makes first and the pieces it drops last, then
the removals, the copies removed and the kv removals. The MongoDB engine without transactions keeps the same
order and makes every put an upsert, so a set that failed midway is landed again whole by the replay.

## Many writers

Where `capabilities.concurrent` (MongoDB under `transactions` with change streams; SQLite over one file; IndexedDB with a channel), several
instances write one database at once (`createDatabase({ writers: 'many' })`), each through a slot of its own:

- **`engine.open(path, { slot })`.** The slot is a text of a record sid's class (an `ArgumentError` otherwise). The
  handle's `log` store is the slot's own — its entries, its index and its segments, apart from every other slot's
  and from the log of a handle opened without one — and every other store (`kv`, `records`, `pieces`, `copies`,
  `uniques`, `catalog`, `blobs`) is the path's, shared. `remove(path)` takes every slot's log. Above the engine the
  core lays a NODE's kv namespaces under the slot (`~<slot>`, `~<slot>/<ns>`: its identity and name, its keys, the
  proofs of its log, its shared log's cursor, its local documents, the nodes it dials, its chain's index): what is a
  node's is its slot's, whichever process holds it — an instance that takes the first free slot rather than one it
  names is told so once at the first such write (`storage.slot.unnamed`), and an encrypted record, sealed under
  one node's key, is refused under several writers (`ALX_ERR_MANY_WRITERS` `encrypted`).
- **`engine.open(path, { slot, holder })`.** A slot is held by a named lock (`@slot.<name>`), and its handle is
  opened as that lock's holder: `holder` is what the lock answered — `EngineMutex.holder` where the engine holds
  named locks itself (MongoDB: `{ name, owner, gen }`), `{ name, id }` where the lock is a key of the `locks` kv
  namespace (SQLite, IndexedDB without Web Locks), none under Web Locks, which never lapse. Every writing
  transaction of the handle — a log group, a write set, a seal, the index, a kv put outside the `locks` namespace —
  asks the medium first whether the lock is still that holder's (MongoDB: a write to the lock's document inside the
  transaction, so a takeover and the transaction conflict; SQLite and IndexedDB: the lock's row read under the
  transaction's own write lock) and lands nothing where it is not: `ALX_ERR_LEASE_LOST` with `slot`. A holder that
  was away past its lease — a process stopped, an event loop blocked — would otherwise write on under the origin
  the next holder has, one op over the other in the slot's log.
- **`db.held(prefix)`**, where the engine holds leases itself (`lock`, `mutex`): `{ lock, names }` — whether the
  database's lease is a live holder's now, and the live named locks whose name begins with `prefix` — read on the
  server's clock, nothing taken. The core asks it where it must not take a lease to look: several writers of one
  writer's lease before they mark the database and take a slot, one writer of the slots before it takes its lease
  (which would fence every slot). Without it the core reads the lock keys of the kv; an engine that has `mutex` and
  no `held` cannot be made one writer's again (`ALX_ERR_LOCK_UNSUPPORTED`).
- **A record counts its writes.** A stored record answers `rev` beside `_id`: a positive integer, 1 at its insert,
  one up at every write; a record removed and made again counts from 1. It is never in the record's text.
- **A row is based on a rev.** A record row of a write set MAY carry `rev`, the rev it was prepared against — `0`
  for "the record must not exist". Where any row carries one, the set lands only if every such record still holds
  that rev; otherwise nothing of the set is written and it fails with `ALX_ERR_WRITE_CONFLICT`, `sids` the records
  that moved (every one), `uniques` `[]`.
- **A value is claimed.** `uniques.claim` `[entity, key, value, sid]` is a put that lands only where the value is
  not reserved or is reserved by the same sid; a value another sid holds fails the set the same way, `uniques` the
  claims refused as `[entity, key, value, holder]`. A claim is checked against the reservations as the set found
  them, before its own `drop`, `remove` and `put`.
- **A log group carries the rest of its landing.** `log.append(entries, headers, { …, with })` lands the write set
  `with` (records with their pieces, kv puts, reservations, copies) in the same transaction as the group's entries:
  the two whole or neither. It answers the set's `{ assigned, revs }` where it answered `true`; a conflict, as any
  failure, reaches `onFail(error)` — the group failed — and it answers `false`.
- **A set answers the revs it made.** `{ assigned, revs }`: `revs` a `Map` of sid → the rev each record the set
  wrote (not removed) holds now — MongoDB's for a set where any row is based on a rev, empty for one where none is
  (no rev is read for nobody's comparison); SQLite's for every set, its statements answering the rev they wrote.
- **The catalog's rows ride with the records**, where `capabilities.catalogRows`. A write set's `catalog` member is
  landed in the set's transaction, after its records: `remove` (a sid) first, then `put` — `[sid, row]`, a row an
  object stored as the engine stores a catalog row. A row put for a record the SAME set makes is stored with the
  `_id` the engine gave the record (`row._id`); `[sid, row, rev]` lands only where the record is at `rev` as the
  transaction reads it, and is skipped otherwise — never a conflict: it is how an instance lays the row of a record
  it read, without taking over one another instance wrote since. The core stamps every such row with what it was
  derived under (`row.h`: the collections' definitions and the schema version) and writes the head `'~rows'` once
  (`catalog.save('~rows', '', …)`), which is no index key of any build: one writer that opens over such a store
  rebuilds its catalog. At its open an instance of several writers takes the rows of its own build, LISTS the
  records' sids, reads the records that have no such row and lays theirs at the rev read, and drops a row whose
  record is gone (a folded tombstone keeps its row).

A rev, a claim or `with` needs the engine's transactions: without them each is an `ArgumentError`.

## The files engine

`filesEngine(fsi)` (a root export) is the engine every fsi becomes, and what `createDatabase({ fsi })` builds.
A kv namespace is a directory under the path and a key a file in it:

| Store | Where |
| --- | --- |
| `kv` | `<path>/<ns>/<key>` (`<path>/<key>` for the root) |
| `records` | `<path>/data/<sid>.json` |
| `pieces` | `<path>/data/<sid>~<n>.json` |
| `copies` | `<path>/tags/<tag>/data/<sid>.json` |
| `blobs` | `<path>/blobs/<digest>`, the bytes as base64 text |
| `uniques` | `<path>/uniques/<64 hex digits>`, a [reservation](#uniques) a file |
| `log` | `<path>/log/`: `index.json`, `seg-<from>.json` per sealed segment, `open/<first>-<session><n>.jsonl` journals where the fsi appends (`open/<first>.json` per group where it does not), `corrupt/` for files that failed their checksum |

A record's `_id` is the last member of its file, `"_id":7` laid in before the closing brace, and taken out again by
`raw(sid)`. The counter is `<path>/^ids.json`, `{ "to": n }` — a name no key lays down, so `kv.list('')` never lists
it, and `remove(path)` sweeps it with the root — written ahead of the record files whose `_id`s it covers, 256 past
what a set needs: every `_id` a file carries is at most `n`, so a crash or another process counts on from `n + 1` (a
gap, never a repeat). Where it is not there or does not read, the highest `_id` of the record files is the count.

The [guide](../guide/storage-filesystem#see-what-is-on-disk) lists what each file holds. A name reaches the
backend only as `isKvKey` admits it, and as a file of its own on every file system: macOS and Windows fold case by
default, so `Abc` and `abc` would be one file there. A key, a sid, a tag or a namespace's part is laid down lowercase,
`^` doubled and `<>:"|?*` as `^%` with two hex digits; where it holds a capital, names a Windows device (`con`, `nul`,
`com1`… with any extension) or ends in a dot or a space, `^` follows with the capitals' places as a bitmap in base 32
(`0`–`9`, `a`–`v`): `Abc` is `abc^1.json`, `con` is `con^.json`, a key `a:b` is `a^%3ab`. A plain name, lowercase and
none of the above, is itself, so `catalog.json` and `index.json` are where they always were. A record sid's file stays
within 155 characters; a kv key long enough to pass the file system's 255 once marked fails as that file system
fails. Past ASCII a name is as given. The backend lists in its own order, so `records.sids` and `copies.sids`
collect every name, sort, and page after. A write set is never atomic: the log append stays the commit point
and a landing that fails is `ALX_ERR_UNPERSISTED`. `remove(path)` empties every directory of the layout (`DIRS` in
`src/layout.js`, the tags' two each) and `branch.json` last, so a removal cut short leaves a directory
`drop()` still takes; the empty directories stay (an fsi has no `rmdir`). The files engine has no `estimate`.

## The fsi

An fsi is five functions over "a directory and a file name", plus five optional ones.

| Function | Meaning |
| --- | --- |
| `read(dir, name)` | `Promise<string>`; a missing file rejects with `code: 'ENOENT'` or `name: 'NotFoundError'` |
| `write(dir, name, content, options?)` | Creates the directory; the whole file. `options.mode` is a permissions hint. `options.atomic` asks for the file to land whole or not at all: on `node:fs` a temporary file renamed into place (never listed, removed when the write fails); OPFS, IndexedDB and memory write whole already. The engine asks it for the files the log does not replay (its index, its segments, `node.json`, `tags.json`, the catalog, the registry, checkpoints, a blob, a key pair). `options.durable`, which `durable: true` adds to an atomic write, fsyncs the temporary file before the rename and the directory after it |
| `exists(dir, name)` | `Promise<boolean>` |
| `remove(dir, name)` | A no-op when the file is absent |
| `list(dir)` | File names only, sorted; an absent directory is `[]` |
| `sync(dir, name)` *(optional)* | fsync: what `durable: true` calls after every write |
| `create(dir, name, content)` *(optional)* | Exclusive create, rejects with `code: 'EEXIST'` when the file is there — and WHOLE: the name never names a file half written (node:fs writes a file of its own and links it in place); what the lock needs where there are no Web Locks (a backend without it opens only under `lock: false`, `ALX_ERR_LOCK_UNSUPPORTED` otherwise) |
| `append(dir, name, content)` *(optional)* | Adds `content` at the end of the file, making the file and its directory when absent; what the log's journal writes with (a line per group into one journal instead of a file per group) |
| `forget(dir)` *(optional)* | Lets go of what the process holds for `dir` and every directory under it: on `node:fs` the descriptors held open for appends and the note that the directory was made. A files engine's database calls it when it closes |
| `sweep(dir)` *(optional)* | Takes the temporary files out of `dir` that an atomic write left when its process died between the write and the rename — never this process's own — and answers how many. `node:fs` has it (its `write` with `{ atomic: true }` stages a file beside the target); a backend that stages none needs none. Its caller says that no other process writes the directory: a files engine's database asks for every directory that takes an atomic write (`db.sweep()`), and `createDatabase()` calls that once it holds the lock |

`isFsi(value)` tells whether an object has the five. `createDatabase()` checks them and throws a `TypeError`
naming the method missing. The engine relies on two things: `write` is whole-file and visible to the next
`read` once it resolves, and `list` names files only, sorted. The database never closes a backend it was
handed: two databases may share one. `tests/suites/fsi.js` is the contract as a test.

### Backends that ship

| Backend | Where | Notes |
| --- | --- | --- |
| `node:fs/promises` | Node.js, the default | All three optional functions. `append` writes through a descriptor held open, one per directory and 64 at most in the process, the least recently used closed first; `remove` closes its own. The root of the package exports its five functions by name (`read`, `write`, `exists`, `remove`, `list`) and the whole backend, frozen, as `defaultFsi` — with the three optional ones, so a backend built from it (`{ ...defaultFsi, sync: spy }`, `atRest(defaultFsi, …)`, `layered([…, defaultFsi])`) keeps the exclusive `create` for the lock, `sync` for `durable` and `append` for the journal; an object of the five functions alone has none of them (a file per log group, no fsync) |
| OPFS (`src/fsi.browser.js`) | A browser bundle: `filesEngine()` of `@alexify/syncom/fs`, the default of `/all` | Paths resolve against `navigator.storage.getDirectory()`; directory handles are cached and resolved again when stale. Writes go through `createWritable()`, durable when the writable closes. No `sync`, `create` or `append`; the browser root's `defaultFsi` is the five functions |
| `createIdbFsi({ name, store, indexedDB })` (`/idb`) | A browser | One IndexedDB database (`'syncom'`), one object store (`'files'`) keyed `[dir, name]` with an index on `dir`, version 1. A transaction per call; a write resolves on the transaction's `complete`. Opened on the first call, reopened after another tab deletes or upgrades it; `close()` is its own |
| `memory()` (`/memory`) | Anywhere | A `Map` of `dir/name` to text; `create` and `append`; `size` and `dump()`. Nothing survives the process |
| `layered(layers, options)` (`/layered`) | Anywhere | One backend over several (see [Layers](#layers)) |
| `atRest(fsi, options)` (`/encryption`) | Anywhere | Every file a ciphertext (see [Encrypted at rest](#encrypted-at-rest)) |

## Engines that ship

### Memory engine

`memoryEngine()` from `@alexify/syncom/memory`.

Maps: a record kept as the object the write set handed in (no JSON text made or parsed) with its `_id` beside it,
a counter of the database from 1, the log as rows (a
sealed range is a segment; nothing is written), the catalog's rows as they are. One engine object answers the
same database for the same path until `remove(path)`, so a reopen through the same engine reads what the last
instance wrote; `engine.paths` lists the paths, sorted. `db.changes` hears `{ records }` per write set on a
microtask after it (the log's groups are not announced). Blobs are copied in and out. A unique key's reservations
are a `Map` of its values, applied after every other step of a set (a set that throws keeps none). `estimate()` adds up the
kv texts, the records as JSON, the pieces, the copies and the blobs' bytes; `quota` is `null`. Nothing
survives the process.

### IndexedDB engine

`idbEngine({ name, indexedDB, IDBKeyRange, durability, channel })` from `@alexify/syncom/idb`.

| Option | Default | Meaning |
| --- | --- | --- |
| `name` | `'syncom'` | The IndexedDB database every path of the engine lives in |
| `indexedDB`, `IDBKeyRange` | the globals | The factory and the key-range constructor (a `TypeError` when absent) |
| `durability` | `'default'` | The transactions' durability hint: `'default'`, `'relaxed'` or `'strict'` |
| `channel` | `globalThis.BroadcastChannel` | The constructor another instance's writes are heard through; `null` for none (`changeStream` and `concurrent` false) |

Ten object stores made at once in the one upgrade a new database gets, at version 1: `kv` `[p, ns, key]`,
`records` `[p, sid]` (the structured clone of the object handed in, `id` its `_id` and `rev` its count of writes
beside it; a text that is no record kept as `{ text }`, read as `ALX_ERR_INTEGRITY`), `pieces` `[p, sid, name]`,
`copies` `[p, tag, sid]`, `log` `[p, s, seq]` (the entry of a slot's log and its group's first seq), `meta` `[p, key]`
(the log's index and segments, the catalog's
rows, `ids` how far the `_id`s were counted, read and moved in the transaction of a set that makes a record — a block of 256 ahead by a handle without a slot, so its next records cost no read and no write of it; a block's rest is skipped, never handed out twice), `blobs`
`[p, digest]` (a blob's head: the id of its parts, its size, how many parts), `blobParts` `[p, id, n]` (its
bytes, a mebibyte a row), `uniques` `[p, entity, key, value]` (a [reservation](#uniques): its sid) and `catalog`
`[p, sid]` (a record's catalog row as [several writers](#many-writers) land it with the record; one writer's catalog
is the one value of `meta`). A database
made before a store joined the list is deleted, not upgraded: nothing is published. The blobs store has the [stream members](#the-stream-members): a blob passes the engine
a part at a time, each part a transaction of its own. Every key begins with the database's path, so a listing is one key range and `remove(path)` a
range delete per store, in one transaction. A write set is one readwrite transaction over the stores it
touches, every request queued before the first `await` and aborted whole when one throws; a log group is one
transaction over `log`. Another instance hears every write set through a `BroadcastChannel` named
`syncom:<name>`, its own writes left out by a token of its handle (two databases over one engine in one tab hear
each other). `estimate()` is the Storage API's for the origin.
`engine.close()` closes the connection (the next call opens it again), `engine.destroy()` deletes the
IndexedDB database with every path in it. The database is reopened after another tab deletes it.

With a channel the engine is `concurrent` ([Many writers](#many-writers)): the channel is how an instance hears
what the others wrote, so without one (`channel: null`, or a platform without `BroadcastChannel`) several writers
are refused. A slot's log rows are keyed `[p, s, seq]`, `s` the slot (`''` without one), and its index and segments
are the `meta` keys `index:<slot>` and `segments:<slot>` (`index` and `segments` without one). A record's row
carries `rev`, counted from the row the set reads in its own transaction: a slot's handle reads every row it writes,
so its count is one up at every write. A handle without a slot (one writer) reads only what it read before (a row
that names no `_id`, a row based on a rev) and puts a rewrite that names its `_id` uncounted, read back as rev 1:
nobody compares against one writer, and its writes keep costing no read. A set based on revs reads them and the
holders of its claims in one round before any write, so a conflict writes nothing and names everything that moved;
IndexedDB runs two readwrite transactions over one store one at a time, across connections and tabs, which makes the
read and the write one step. `append(…, { with })` lands the set and the group in one readwrite transaction. A
message over the channel is not durable: an instance that misses one keeps the record as it last read it until it
reads it again — a write of it that meets the conflict always does — so a read may be stale, and no write is lost.
Slots are [named locks](#named-locks): Web Locks in a browser.

### SQLite engine

`sqliteEngine({ file, database, driver, durable, poll })` from `@alexify/syncom/sqlite`.

| Option | Default | Meaning |
| --- | --- | --- |
| `file` | `':memory:'` | The SQLite file every database opened through the engine lives in |
| `driver` | `node:sqlite` | `{ open(file) }` answering a database with `exec(sql)` and `prepare(sql)` → `{ run, get, all }`, and an optional `close()`; every answer may be a promise |
| `database` | none | An open connection the caller owns: used as it is, never closed, no pragma set on it but `durable` |
| `durable` | `false` | `PRAGMA synchronous = FULL` from the start |
| `poll` | `50` | [Many writers](#many-writers): how often, in ms, a slot's handle asks whether another connection wrote the file while there is news; an idle one asks twice as far apart after every poll that found nothing, up to ten polls (half a second), and every `poll` again from the first news |

Node only. `node:sqlite` is required inside the factory, and only when neither `driver` nor `database` is
given; Node prints an `ExperimentalWarning` at that require (`node --no-warnings=ExperimentalWarning` quiets
it). A driver's "no row" is `undefined` or `null`; a parameter is a text, a number or `null`; a blob is bound
and answered as a `Uint8Array`. A library with another API (expo-sqlite's async calls, say) fits through a
driver of a few lines over it ([Expo](../guide/storage-expo)). `node:fs/promises` (and `node:path`) are
required inside `estimate()` and `destroy()`, so a bundler that resolves every `require` ahead of time must
leave them out.

Eleven tables, every key starting with the database's path `p`: `kv (p, ns, key)`, `records (p, sid)` (the
record's JSON and `rev`, its count of writes; unique, the rowid `id` its `_id`, `AUTOINCREMENT` so that none is
handed out twice, and a record written by an `UPDATE` where it is there, an `INSERT` where it is not — never
`INSERT OR REPLACE`, which would give it another), `pieces (p, sid, name)`, `copies (p, tag, sid)`, `log (p, s,
seq)` (the entry of slot `s`, `''` without one, and its group's first seq), `meta (p, key)` (the log's index and
segments, `index:<slot>` and `segments:<slot>` with a slot, the catalog's indexes and stamp), `catalog (p, sid)`
(a row per record), `blobs (p, digest)` (a blob's head: the id of its parts, its size, how many parts) and
`blob_parts (p, id, n)` (its bytes, a mebibyte a row; with rowids, as `records`) and `uniques (p, entity, key,
value)` (a [reservation](#uniques): its sid; a key's listing one statement in BINARY order) and `changes (p, n)` (a
slot's write set, for the other instances to hear). The blobs store has the
[stream members](#the-stream-members): a blob passes the engine a part at a time, a statement each. A write set and a log group are one `BEGIN IMMEDIATE`
transaction each, rolled back whole when a statement or the `COMMIT` fails. Every statement of every database
of the engine goes through one lane on one connection: a database that must not wait on the others gets an
engine of its own. Two engines of one process over one file (named the same) share the file's lane, each on its
own connection, so a transaction of one never waits on the other's on the same thread. A connection the engine
opens gets `busy_timeout = 5000`, then `journal_mode = WAL` for a file and `synchronous = NORMAL` (`FULL` once a
database opens `durable` or the engine was made `durable`).
`remove(path)` deletes the path's rows in every table in one transaction. `estimate()` is `page_count ×
page_size` (the whole file) and the free space of the file's volume (none for `:memory:` or a connection
given). `engine.close()` closes a connection the engine opened (the next call opens the file again; a
`:memory:` database starts over); `engine.destroy()` closes, then deletes the file with its `-wal`, `-shm` and
`-journal`.

The engine is `concurrent` ([Many writers](#many-writers)): the instances of a database are the handles of this
engine and of every other connection to the file — another engine, another process on the host (WAL) — and, for
`:memory:`, this engine's handles alone. A slot's log rows are keyed `(p, s, seq)` and its index and segments are the
`meta` keys `index:<slot>` and `segments:<slot>`. A record's `rev` is 1 at its `INSERT` and one up at every
`UPDATE`, each statement answering it, so a set answers `revs` for every record it wrote. A set based on revs reads
them and the holders of its claims as the first statements of its `BEGIN IMMEDIATE` transaction, which holds the
file's one write lock until its `COMMIT`: a conflict writes nothing and names everything that moved, and
`append(…, { with })` lands the set ahead of the group's rows in one transaction. A slot's handle notes every set that
writes or removes a record as a row of `changes` in the set's transaction (its writer's token, the sids; `n` one up
from the path's last), and its `db.changes` reads the rows past its cursor where `PRAGMA data_version` moved
(another connection committed) — asked every `poll` ms while there is news, further and further apart while there
is none, up to ten polls — or at once after a set of another handle of this engine; another
token's rows are heard as one `{ p, records }`. A row missing past the cursor — trimmed: a handle keeps a minute of
rows, the path's last always — ends the subscription with `ALX_ERR_FOLLOW_LOST` (`reason: 'trimmed'`), and the
instance reads every record again. A handle without a slot notes nothing — one writer pays no row — and hears
every slot's rows (a follower of several writers: no token of its own to leave out). `engine.close()` ends every subscription.

### MongoDB engine

`mongoEngine({ client, db, name, transactions, changes })` from `@alexify/syncom/mongodb`.

| Option | Default | Meaning |
| --- | --- | --- |
| `client` | none | The driver's connected `MongoClient` (driver 6.0 or later) |
| `db` | none | A `Db` in place of `client` and `name` (no transactions then) |
| `name` | `'syncom'` | The MongoDB database every path lives in |
| `transactions` | `false` | A write set in one session transaction (a replica set): `atomicBatch` |
| `changes` | `true` | The deployment has change streams (a replica set of MongoDB 6.0 or later): `db.changes`; `false` for a standalone server |

Node only; the driver is the application's, which connects and closes it (`engine.close()` does nothing,
`engine.destroy()` drops the MongoDB database). Ten collections, `kv`, `records` (the record's JSON),
`pieces`, `copies`, `log` (a document per entry with its group's first and last seq), `meta`, `catalog` (a
document per record's row), `blobs`, `blobParts` and `uniques` (a [reservation](#uniques) a document, unique by
`{ p, entity, key, value }`), plus `locks` (a lease document per path), `mutexes` (a
[named lock](#named-locks)'s lease document, unique by `{ p, name }`) and `waits` (the ticket of one who waits for
a named lock, unique by `{ p, name, id }`). A document's `_id` is
MongoDB's own ObjectId, made by the server at the insert and never set by syncom; syncom's key is the flat fields
over a unique compound index per collection (`{ p, sid }` for `records`, `{ p, ns, key }` for `kv`, `{ p }` for
`locks`…), and every read and filter names those fields. A record read answers its document's `_id` as 24 hex
digits (`records.get`, `getMany`), and `write()` answers the `_id`s of the records its upserts inserted
(`assigned`); an upsert keeps the `_id` of a document it writes over. A write set is a bulk write per
collection, in one session transaction under `transactions: true` (run again by the driver while it conflicts or the server is away — for two minutes unless `transactionTimeout` says less: past it the transaction is not begun again and the set rejects `ALX_ERR_ENGINE_UNREACHABLE`, `reason: 'timeout'`, nothing landed), in the files engine's order otherwise with
every put an upsert (the reservations first, one ordered bulk: a key's drop, a value's removal, a holder's upsert); a log group is one ordered bulk write that first wipes every document at or past its
first seq. A blob is a head in `blobs` (`{ p, digest }`: the id of its parts, its size, how many parts) and its
bytes in `blobParts` (`{ p, id, n }`), 4 MiB a document, so a document's 16 MiB never bounds a blob. The head is
laid with `$setOnInsert`, never over another, and last: a put cut short leaves no blob. The blobs store has the
[stream members](#the-stream-members): a blob passes the engine a part a round trip. `db.changes` watches `records` alone, matched to the path on the
server, under `fullDocument: 'updateLookup'`; a document carries its writer's token, and what carries this
instance's is dropped. A deletion's event names only the document's `_id`, so it is matched and read by its
pre-image (`fullDocumentBeforeChange: 'whenAvailable'`): the engine makes `records` with
`changeStreamPreAndPostImages` enabled, or enables it with `collMod` where the collection is there without it (a
`dbAdmin` privilege, asked only then: the `readWrite` role opens over a collection already made so), which takes
MongoDB 6.0. With `changes` on, the first open asks the server's version and refuses an older one with an
`ArgumentError` that names `changes: false`. There is no `estimate()`: `db.quota()` answers nulls. `remove(path)` deletes the path's
documents, its lease document and its named locks' documents. The lease is described under
[One instance per database](#one-instance-per-database).

Under `transactions` with change streams the engine is `concurrent` ([Many writers](#many-writers)): a slot's log
documents carry `s`, the slot (`''` without one), under the unique index `{ p, s, seq }`, and its index and segments
are the `meta` keys `index:<slot>` and `segments:<slot>` (`index` and `segments` without one); a record document
carries `rev`, set to 1 at its insert and counted up by `$inc` at every write. A set based on revs reads the revs of
its records and the holders of its claims inside its transaction before any statement, so a conflict writes nothing
and names everything that moved; a row's own statement carries its condition too (`rev`, or `rev: { $exists: false }`
for 0), so a record made since the read collides with `{ p, sid }` (a conflict), while a row whose rev was found but
whose document a newer lease wrote is refused by the fence (`ALX_ERR_LEASE_LOST`). A slot's handle never takes the
database's lease: it writes with the generation the lease document held at its open, as every handle that never
locked does. Without `transactions` a row's `rev`, a claim and `with` are an `ArgumentError`.

The subpath also exports `mongoSharedLog({ client, db, name, collection, changes, poll, gapTimeout, retention,
logger })`, a shared log over two collections of the same MongoDB for the hubs of a mesh (an entry unique by
`{ topic, n }`, a topic's head by `topic`, each under MongoDB's own `_id`; see
[Scaling](../guide/server-scaling) and the [API reference](./api#engines-and-backends)).

## Durability

The op log append is the commit point. A local write resolves once its group of ops is durable; the record and
its chain block are landed after it, in log order, up to `defer` ms later (16 by default; `0` lands every
write at once; `flush()`, `tag()` and `close()` land them first). A crash before the landing is replayed at the
next open: the log keeps the batch unapplied until its records land. A torn open group file, or a journal's
torn last line, is dropped before anyone was told of it; a record file torn the same way reads as `ALX_ERR_INTEGRITY`
until `repair(sid)` rebuilds it.

A landing that fails after the append (a full disk, a browser's `QuotaExceededError`) does not undo the write:
it resolves, the op replicates, the record is held in memory so reads see it, and the database's `error` event
carries `code: 'ALX_ERR_UNPERSISTED'` with the `sids` (and `quota: true` when the medium is full). The next open replays
it; `tag()` rejects with `ALX_ERR_UNPERSISTED` while such a record is held.

`createDatabase({ durable: true })` asks the medium to wait for the disk:

| Medium | What `durable: true` does |
| --- | --- |
| The files engine over an fsi with `sync` (`node:fs`) | Every `write`, `create` and `append` followed by `sync` (an fsync per file: the log group, the chain block, the record) |
| The files engine over an fsi without `sync` (OPFS, IndexedDB, memory) | Nothing; `durable.noop` logged at debug |
| SQLite | `PRAGMA synchronous = FULL` for the connection |
| memory, IndexedDB, MongoDB | Nothing more than the medium does (IndexedDB has its own `durability` option) |

The files engine wraps its backend for `durable` at `open(path, { durable })` (`withSync`: every write, `create`
and `append` followed by `sync`, once; the database's `fsi` is the wrapped backend, `engine.fsi` the one given),
however it was built: by the database from `fsi` (or the platform's default), or by hand and handed in as
`engine` — `createDatabase({ engine: filesEngine(fsi), durable: true })`, `filesEngine(atRest(fsi, …))`, the
engine served over a port, which forwards `durable` to the engine it serves.

## One instance per database

Two instances writing one database would both read the log's vector and mint the same next sequence number
for two different ops, which every peer drops as a duplicate. So `createDatabase()` holds the database, before
it reads anything, with one of two mechanisms:

- **The lock key** (`capabilities.lock: 'kv'`). In a browser context (`window` or `self` defined) with Web
  Locks, a Web Lock named `syncom:<path>`, released when the tab or worker dies (Node.js's `navigator.locks` is one
  thread's, so it is not used there). Elsewhere, `lock.json` in the database's root namespace, made once with
  `kv.create` and never written again: `{ id, pid, threadId, host, started, space, since, ttl }`, `ttl` the holder's
  `staleAfter` and `space` the space its pid is a pid of — on Linux the kernel's boot id and the pid namespace
  (`/proc/sys/kernel/random/boot_id`, `/proc/self/ns/pid`), `null` where the platform tells neither. The lock is a lease: its holder beats under a key of its own, `lock.<id>.beat` (`{ at }`), every
  third of `ttl` — a key nobody else writes, so a beat never lands over a lock another opener took, with no
  compare-and-set in the kv. It is stale once its process is known gone (another pid of this host and space, dead;
  this very pid with another `started`, the pid's earlier incarnation), or once it was not beaten for `ttl` (a
  worker thread that died or was terminated, a pid another process took, another host, whose pids say nothing here
  — and another space under one host name: two containers given the same `hostname` over one volume each have a
  pid 1 of their own, started at their own time, so a lock of another space is judged by its beat alone, as a
  machine's own lock is after its reboot). A beat is the holder's clock read by the opener's: machines that share a
  volume keep their clocks within a third of the lease of each other. Two openers racing for a free lock lose deterministically; a stale one
  is taken over by one opener at a time, under a claim on the incarnation it read — `lock.json.takeover.<id>`, the
  id that lock named, made by `kv.create` — and only if the lock and its beat are still the ones it judged. A claim
  is the right to move ONE incarnation: two openers that judged one lock stale cannot both make it, and one made for
  an incarnation that is gone moves nothing. A claim an opener died holding is stale like a lock, and is moved the
  same way under a claim on its own incarnation (`…takeover.<id>.takeover.<id>`, three deep at most) — never by a
  read, a remove and a create, which two openers could each do. The holder fences itself: a beat that failed is `late` and tried again every `poll` ms, and two
  thirds of `ttl` without one that landed — a blocked event loop, a laptop that slept, a clock that jumped, which
  every write asks before it reaches the medium — is a beat no longer safe to lay plainly, so the holder takes its
  lock again under the claim on its own incarnation, the exclusive step a taker needs too, while the writes wait:
  the lock still its own, it beats there and writes on; the claim or the lock another opener's, the lock is lost
  (`ALX_ERR_LEASE_LOST`, `reason: 'taken'`), and the database is read-only from there. A medium that fails meanwhile
  is no lost lease — nobody else is in: the write that asked is refused with the medium's error, the lease is `late`
  and asks for its lock again every `poll`, and the database writes on once it answers. `close()` releases the lock
  under the same claim (one an opener took over meanwhile is never removed); a crash leaves
  a lock the next open takes over once it is stale. Clocks are compared only on one machine: on a shared network
  filesystem, coordinate yourself and pass `lock: false`.
- **The engine's lease** (`capabilities.lock: 'native'`, MongoDB). A document per path in `locks`,
  `{ p, owner, gen, expires }` (unique by `p`), on the server's clock (`$$NOW`, never the client's): made, or taken once it
  lapsed with its generation `gen` one up. It names its holder as a lock key does — `pid`, `host`, `since` (the
  server's clock at the take) and `ttl` — which `ALX_ERR_LOCKED` carries as `holder`; a take keeps the holder of a
  document that lapsed with its `pid` on (`priorPid`, `priorHost`, `priorSince`, `priorTtl`: a takeover, the lease's
  `replaced`), and a release lays `pid` null (let go of, no takeover). A take that ran out of its `maxTimeMS` behind a
  transaction is `ALX_ERR_LOCKED` with `reason: 'busy'`. Every lease the engine holds is renewed every third of `staleAfter`
  in one bulk write a tick; a renewal that fails is tried again every `poll` ms until two thirds of
  `staleAfter` have passed since the last one that landed, then the lease is lost. A release leaves the
  document lapsed, so the generation counts on. Every document a holder writes carries its `gen`, and every
  put, removal and log group is fenced to documents of its generation or older: a holder whose lease was taken
  cannot write over what the new holder wrote (the statement fails as `ALX_ERR_LEASE_LOST`; under `transactions: true`
  the lease is checked inside the transaction first). The database then hears `ALX_ERR_LEASE_LOST` once on its `error`
  event, becomes read-only (`ALX_ERR_READ_ONLY` for every write after) and holds what it logged but did not land
  (`ALX_ERR_UNPERSISTED`) for the next holder's replay. The `lease` event says `{ state: 'renewed' | 'late' | 'lost',
  path, name }` — a slot's lease (several writers) the same.

| `createDatabase({ lock })` | Meaning |
| --- | --- |
| `'fail'` (default) | A second open rejects with `ALX_ERR_LOCKED` |
| `'wait'` | Polls until the database is free (or stale, or lapsed) |
| `false` | No lock: coordinating instances is yours |
| `{ mode, staleAfter, poll, timeout }` | `mode` `'fail'` or `'wait'`; `staleAfter` (30 000 ms: the lease's length, the lock key's or the engine's); `poll` (100 ms); `timeout` turns a `'wait'` that never ends into `ALX_ERR_LOCKED` |

`db.stats().lock` is `{ kind: 'kv' | 'native', mode, expiresAt, lost }` (`expiresAt` when the lease lapses unless
renewed, on this clock; `null` once lost) or `null` under `lock: false`. `dropDatabase(path, { engine | fsi })` holds the
same lock while it removes a closed database; an open instance's is `ALX_ERR_LOCKED`.

A second instance that only reads is a **follower**, `createDatabase({ readOnly: true })`, over an engine whose
`capabilities.shared` is true (memory, IndexedDB, MongoDB); the files engine and SQLite refuse it with a
`TypeError`, since the files engine's journal and SQLite's connection are one instance's. A follower holds no
lock, writes nothing (`ALX_ERR_READ_ONLY`) but the keys of the [named locks](#named-locks) it takes, never dials, and hears what the writer lands through `db.changes` where the
engine has one; it hosts only over a shared log.

## Named locks

`db.locks` ([`@alexify/syncom/locks`](./api#locks-subpath)) holds a name for one instance at a time among every
instance over the medium, and hands a fencing token out at every grant. Its medium, the first that applies:

- **Web Locks**, in a browser context (`window` or `self` defined) with `navigator.locks`: a Web Lock named
  `syncom:lock:` followed by `[path, name]` as JSON, released by the browser when its tab or worker goes, lost only
  to a `steal` of another context (the holder's request rejects after its grant: `ALX_ERR_LOCK_LOST`, `taken`).
  The token is the count `<name>~gen` of the `locks` kv namespace, `{ gen, at }`, which the holder moves once it
  holds the lock: one up, or the clock in ms where that is more.
- **The engine's own** (`db.mutex`, MongoDB). A document of `mutexes` per name, `{ p, name, owner, gen, expires }`
  and its holder's `pid`, `host`, `since`, `ttl` (and the `prior*` of a takeover), unique by `{ p, name }`: the code of the database's lease over another key — made, or taken once `$$NOW` passed
  `expires`, by the one statement, with `gen` the larger of one up and the server's clock in ms (`$toLong` of
  `$$NOW`: a name whose document is gone is never granted from 1 again), renewed on the server's clock in the engine's one renewal tick, lost
  where a renewal finds it another owner's (`reason: 'taken'`) or renewals failed for two thirds of `staleAfter`
  (`'late'`), and left lapsed by a release (`expires` a millisecond back on the server's clock) so the count goes
  on. A TTL index on `expires` (`expireAfterSeconds`: a week) takes the document of a name nobody asked for since —
  a lock an order or a tenant once left a document each for good — and a name asked for again after it is granted
  from the server's clock, above every token it handed out. The token is `gen`. Nothing is fenced by it: a
  named lock guards the application's work, not the engine's documents. `ALX_ERR_LOCKED` with `path` and `lock` while
  another holds it (at once under `mode: 'fail'`, past `timeout` under `'wait'`); `onLost` hears `ALX_ERR_LOCK_LOST`
  once. A name is a text; `remove(path)` deletes the path's mutexes. Those who WAIT for a name stand in line, a
  document of `waits` each, `{ p, name, id, since, seen }`, unique by `{ p, name, id }`: `since` the server's clock
  when the waiter came, `seen` when it last said so (every third of `staleAfter`), live while `seen` is within the
  waiter's lease, taken out when it leaves and by a TTL index on `seen` within the hour where it could not. The lock
  is asked for only by the one with no live ticket before its own (`since`, then `id`) — a newcomer that will not
  wait passes none — so the head costs one round trip a poll, as a lone waiter does, and the k-th in line counts the
  tickets ahead of it every k polls. An acquire that meets nobody costs that count and the take: two round trips.
- **The `locks` kv namespace**, everywhere else: the [lock key's lease](#one-instance-per-database) over the
  name's own keys. `<name>` is the lock, `{ id, pid, threadId, host, started, space, since, ttl }`, made once by `kv.create`;
  `<name>~<id>~beat` its holder's beat, `{ at }`, every third of `ttl`; `<name>~takeover~<id>` the claim on the
  incarnation `<id>` of the lock, made by the one opener that takes that stale lock over, or by its holder while it
  takes its own again past two thirds of `ttl` or lets it go; `<name>~gen`
  the token last handed out and when, `{ gen, at }`, moved by the holder once it holds the lock — to the larger of
  one up and its clock in ms, read a tick past the lock's making, so two grants never count in one millisecond —
  and the lock read again after it, so an opener that lost the lock meanwhile hands out no token. The kv has no
  compare-and-set: a holder whose write of the count stalled past its lease lays an old number over newer ones,
  and the clock is what keeps the next token above them. A count is all a name leaves once it is let go of, and
  one nobody asked for in a week is taken out (`{ at }` says when it was last counted): every instance sweeps the
  namespace at its first release and again once as many releases went by as the namespace held keys then (256 at
  least: a sweep reads every count, so a fixed pace read G² / 256 of them for G names), skipping a name that is locked now. A count taken out the
  moment it was laid costs nothing: the next grant is the clock's. Those who WAIT for a name stand
  in line in the `waits` namespace: a ticket a waiter, `<name>~<when, base 36>~<id>`, its body a lock's
  (`{ id, pid, host, started, space, since, ttl }`), written again every third of the waiter's lease, stale as a
  lock is and taken out by whoever meets it so. The keys sort as they were made, and the lock is asked for only by
  the one with no live ticket before its own; a newcomer without a ticket passes none, `ifAvailable` neither. A
  waiter reads its name's keys (`kv.list('waits', { prefix: '<name>~' })`) and the body of the nearest ticket ahead of it, the k-th in line every k polls;
  the head, whose place nobody takes, polls the lock alone. The tickets order and the lock's exclusive create
  excludes: clocks apart cost a place in line, never two holders. Stale and taken as the database's lock is, and lost
  where the lock or the claim is another opener's (`reason: 'taken'`) — or `'late'` where the medium failed the
  reclaim: nothing asks a named lock before its holder's work goes on, so it is told lost while the lock is still its
  own, before another opener may take it (a slot's lock is the exception: the medium asks its holder at every write,
  so it stays, late, and asks again). A kv without `create` holds none:
  `ALX_ERR_LOCK_UNSUPPORTED` with `details: { path, lock }`.

A name is a sid's class (letters, digits, `_ @ - .`, 128 at most, no leading `.`), a kv key and a file name on every
platform; `~` is in no name, so the derived keys never meet one. The lease's length and the poll of a wait are the
database's `lock.staleAfter` and `lock.poll`. The `locks` namespace is the medium's, not the database's: the
read-only view a follower opens over (`readOnly: true`) and the leased view of a writer let a kv write in it through,
and both hand `mutex` through, so a follower takes named locks and a writer's are not held up while its own lease
is taken again. The
files engine sweeps the namespace with the database, `dropDatabase()` takes it, and `copyEngine()` never copies it
nor the `waits` namespace (nor MongoDB's `mutexes` and `waits`): a lock is its holder's and a ticket its waiter's,
and a copy's tokens are the clock's. `atRest()` and
`blobsEngine()` hand `mutex` through as they hand `lock`.

Over a port (`serveEngine`/`remoteEngine`, below) a mutex crosses as `{ h, mutex: { name, options } }` answered
`{ id, token, expiresAt }`, its loss and its life pushed back as a lease's are; the engine's own lease crosses the
same way (`{ h, lock: options }`). The wait is the calling side's, for both: each try is one call that holds or
refuses at once, so a `signal` cuts the wait short on the calling side, a wait longer than the port's `timeout` is
no `ALX_ERR_ENGINE_UNREACHABLE`, and a waiter over a port stands in no line. The served side takes of the options
only what a lease may be asked — `staleAfter` and `poll`, each an integer of ms from 1 to 2 147 483 647, and `queue`
(a boolean) — and asks its engine `mode: 'fail'` whatever the message says: anything else is a `TypeError` before
the engine is reached (an object as `staleAfter` was an expression in MongoDB's pipeline, run by the server), and a
lease its engine grants after the port stopped is let go of at once.

## Layers

`layered([top, …, bottom], { write, fill, queue, onError })` from `@alexify/syncom/layered` is one fsi over
several (a memory layer over the disk, the disk over a remote store) that reads as a multi-level cache and
writes to every layer in list order.

| Option | Default | Meaning |
| --- | --- | --- |
| `write` | `'through'` | `'through'`: a write resolves when the last layer has it (durability is the bottom's). `'back'`: it resolves when the top has it, and the lower layers are written from a queue, one call at a time |
| `fill` | `true` | A read that hits a lower layer copies the content into every layer above it |
| `queue` | `1024` | Calls the `'back'` queue holds; the next write waits for room |
| `onError` | none | Told every queued call that failed |

A read is the first layer that has the file, top down; `exists` the first hit; `list` the union of the
layers' names, sorted. A write or a removal lands on every layer, top to bottom. Under `'back'`, an operation
that would consult a lower layer (a read that misses the top, `exists`, `list`, `create`, `sync`) first drains
the queue, so nothing stale is read from below; a read that hits the top never waits. `flush()` awaits the
queue and rejects with the first failure since the last flush, as do `sync()` and `close()`; a read that
waited for the queue never throws one. `failed` counts the failures, `pending` what the queue holds. What the
queue holds is lost with the process. `create` is refused when any layer has the file (a `lock.json` on the
disk is a lock whatever the memory holds); `sync` reaches every layer that has one; `append` exists when every
layer has one, and a file only a lower layer holds is copied up first. `close()` flushes and closes every
layer that has a `close()`. A database opened over the bottom layer alone reads what the stack wrote.

## Encrypted at rest

`atRest(fsi | engine, { key } | { password, salt, iterations })` from `@alexify/syncom/encryption` makes every
value the medium holds AES-256-GCM ciphertext under one key: 32 bytes or a Web Crypto AES-GCM `CryptoKey`, or a
key derived by PBKDF2-SHA-256 from a password and a salt the application keeps (8 characters or more), 600 000
rounds by default. The key is never written.

Over an fsi every file is sealed (records, log, catalog, tags, `node.json`, the lock, the keys), bound to its
file name: a file copied over another does not decrypt. `exists`, `remove`, `list`, `sync` and `create` pass
through; there is no `append` (a file is one ciphertext), so the log writes a file per group. Over an engine
(memory, IndexedDB, SQLite, MongoDB) every value is sealed (a record as one text, held as `{ sealed }`, its pieces,
a tag's copies, the kv texts, each log entry and the log's index) and the keys stay in the clear (sids, seqs, tag
names, kv keys, the index's `floor`, a record's `_id` — the medium's own, handed through both ways); each value is bound to its place and to the database's path, so a ciphertext
moved to another path of the engine does not open. A blob is sealed as bytes, in segments ([below](#a-blob-at-rest)),
its digest a name. The wrapped engine keeps no index of its own (`indexes` false) and no [reservation](#uniques) of a
unique key (`uniques` false: a value would lie in the clear, so the core's catalog checks such a key, and a write set
that carries reservations is a `TypeError`). The files engine is wrapped at its
backend, `filesEngine(atRest(fsi, options))`, never as an engine.

What it does not hide or prevent: the names of files and keys and their sizes, and an older ciphertext put
back in its place. A value that is not the key's is `ALX_ERR_DECRYPT_FAILED` with a `reason`: `'key'` (another key, a
torn ciphertext, a blob never sealed or moved), `'plain'` (a text never encrypted), `'torn'` (not base64); the
first such file fails `createDatabase()`. The key is rotated by a copy (`rotateAtRest`), which fences the
source with `moved.json` (`ALX_ERR_MOVED`). See [Encryption](../guide/encryption).

## An engine over a port

`serveEngine(engine, port, { allow, logger })` from `@alexify/syncom/engines` answers the engine contract over a
message port (a worker thread, a Web Worker, a SharedWorker; what a closed port held is let go of one by one, a
failure said to `logger`, and so is what the served engine says of its files, such as a segment of the log that does
not read: a logger does not cross the port. Without one the console of the serving side hears `warn` and `error`,
`false` silences it); `connectEngine(port, { timeout })` is that
engine on the other side, asked what it is first, and `remoteEngine(port, { name, capabilities, timeout })` the
same without the question. Every call is one message and its answer, so the I/O runs off the database's thread;
the database stays where it is opened (its seqs are minted there) and only bytes cross.

A port is anything with `postMessage(message)` and one of two ways to listen: a Node.js port's
`on('message', listener)` that hands the listener the data itself (and `close` or `exit` when it goes), or a
web `MessagePort`'s `addEventListener('message', listener)` that hands it an event whose `data` is the message,
started with `start()` where the port has one (and `close` when it goes). Electron's `MessagePortMain` is
neither — its `on('message')` hands an event and it waits for `start()` — so it is served through a few lines
that shape it as a web port; [Electron](../guide/electron) shows them.

An error crosses with its code and fields (`EEXIST`, `ALX_ERR_INTEGRITY`, `ALX_ERR_LOCKED`…), never a file system's `path`,
`syscall` or `errno`; a change stream, a lease's life and its loss are pushed back; a group the served store
cannot write fails the append on the calling side. The served side trusts the port as it trusts the process,
no further: a call names a store and a method of the contract and nothing else, every key, sid, tag, piece's
name and path is checked before a store sees it, and `remove(path)` takes only what that port opened, or the
paths `allow` lists, which also limits what the port may open. A port that closes or a worker that exits fails
every call waiting and every call after with `ALX_ERR_ENGINE_UNREACHABLE` (`reason: 'closed'`), a worker's uncaught
exception or a message that does not deserialize the same with `reason: 'error'` (heard, never this process's
crash), and the served side lets go of what the port held (its leases, subscriptions, databases); a call past
`timeout` ms (30 000 by default, 0 waits for good) fails the same with `reason: 'timeout'`. A blob's bytes cross
moved (the transfer list), not copied. A reservation's entity, key and value are checked as every key is, and the
proxy has a `uniques` store where its capabilities say so. A record's `_id` crosses as the medium answered it, and `write()`'s
`{ assigned }` as the Map's entries, a `Map` again on the calling side. `engine.stats()` is `{ inflight, oldestMs, calls, failures,
closed }`. See [Worker](../guide/storage-worker) and [Remote engine](../guide/storage-remote).

### A blob at rest

Under `atRest()` — over an engine, or over a [store of its own](#a-store-of-their-own) — a blob is stored as

```
segment 0 ‖ segment 1 ‖ … ‖ the last segment ‖ the blob's key, sealed
```

Every blob has a key of its own, 32 random bytes. A segment is a mebibyte of the blob, the last what is left (a blob
of no bytes has one segment of none), encrypted with AES-256-GCM under that key: 16 bytes of tag longer. Its nonce
is seven zero bytes, the segment's index as 32 bits, and one byte that is 1 for the last segment and 0 for any
other, so a segment that was moved, repeated, left out or cut off the end does not open. The blob's key follows the
segments, sealed under the wrapper's key with the blob's place and its length at rest
(`<n>:<path>/blobs/<digest>#<bytes at rest>`) as the additional data, in 60 bytes (a 12-byte iv, the key, a 16-byte
tag). It lies at the end because a stream's digest and length are known only once its last byte went. A blob of `n`
bytes is therefore `n + 16 × max(1, ⌈n / 1 MiB⌉) + 60` bytes at rest, and a blob at the 64 MiB cap of a whole blob
1 084 bytes more, which is what an engine's store takes (`MAX_STORED_BYTES`).

A blob that does not open is `ALX_ERR_DECRYPT_FAILED` with the blob's `digest` and a `reason`:

| `reason` | What happened |
| --- | --- |
| `'key'` | The blob's key does not open here: another key, a blob never sealed, moved to another digest or path, or cut to another length. The length is in what the key is sealed at, so a blob cut to its first segments — a length a sealed blob may have — opens no range and tells no size through a read |
| `'segment'` | The key opened and segment `segment` does not: its bytes were changed, or it stands where another did. A range that keeps clear of it reads |
| `'short'`, `'long'` | The keyspace under the wrapper answered fewer bytes than the range asked of it, or more |

A blob that was removed between two asks of a read is `ALX_ERR_BLOB_NOT_FOUND`, as in every keyspace, never a
failure to decrypt. Where the keyspace under the wrapper has the [stream members](#the-stream-members), the sealed
one has them too. A write session seals a segment once the next byte shows it is not the last and lays the key at
the commit; its `maxBytes` is the keyspace's less what sealing adds. A read asks the keyspace twice: for the
segments its range lies in with the 60 bytes after them — the answer says how long the blob is at rest — and then
for the key off the end. Where the range lies in the blob's last segment those 60 bytes are the key, and the read
is one ask: every blob of up to a mebibyte, read whole. `size()` is one ask and opens nothing: it tells the length
the keyspace says, and fails only for a length no sealed blob has. A cipher handed to the engine wrapper by hand has
`sealBytes` and `openBytes` beside `seal` and `open`; one of text alone is a `TypeError`.

## Copying a database between engines

`copyEngine(from, to, { path, targetPath, batch, blobs, logger })` from `@alexify/syncom/engines` copies the database at `path`
(to `targetPath` on the target, `path` by default; the same engine and path is a `TypeError`): every record
with its pieces, every tag's copies, every kv text of `KV_NAMESPACES` and the tags' namespaces (never
`lock.json`, `copy.json` or `moved.json`, nor the `locks` and `uniques` namespaces: a named lock is its holder's, and
a unique key's [reservations](#uniques) are made again by the target's open), the attachments' blobs, and the op log with its index (the sealed
entries as one segment; `batch`, 500 by default, records or log entries per write set). The node opens on the target as itself: the
same identity, epoch, vector and heads, so a peer resumes its cursor without a bootstrap. A record's `_id` is not
copied: the target names every record its own way.

A copy takes what its source still reads. What does not — a segment of the log that fails its checksum, a row of it
that does not parse — is not in the copy, and is said as an open would say it (`log.segment.unreadable`, at `error`;
`log.row.unreadable`, at `warn`): to the console without a `logger`, to the one given, to nobody under `false`. The
answer says it too, `lost: true`, and so does the copy itself, as the source does of itself: its log's `droppedTs` is the
newest stamp there is, so `history()` answers `complete: false` and no version from before the loss is called exact. The
records are not the log's and are copied whole. The damaged medium is the one evidence of what is gone: look at `lost`
before the source is dropped.

Both databases are held as `createDatabase()` holds them (a lease lost on the way fails the copy with
`ALX_ERR_LEASE_LOST`). A target that holds `node.json` or a record is `ALX_ERR_TARGET_NOT_EMPTY`; a target without a blobs
store while the source holds blobs is `ALX_ERR_BLOBS_UNSUPPORTED`. The copy marks its target first (`copy.json`,
removed last), lands the identity (the keys, then `node.json`) last, and removes what it wrote when it fails;
a target marked without an identity is a copy cut short, taken away by the next copy before it begins. It
answers `{ records, pieces, copies, kv, entries, blobs }`.

A blob is copied as a stream where both engines' blobs [stream](#the-stream-members): the source's `read` is
written into a session of the target a chunk at a time, so neither engine holds the blob whole and a blob may be as
large as the target takes. The bytes are counted against the size the read said and hashed as they go by, and the
blob is committed only if they are that many and their SHA-256 is its digest (`ALX_ERR_BLOB_MISMATCH`, `reason:
'length'` or `'digest'`, otherwise: the copy fails and what it wrote is taken away). A copy is the last time
anybody reads every byte, and where bytes that rotted in the source would become the target's for good. Where
either side keeps a blob whole (the files engine, the at-rest wrapper) the blob is read, hashed and put whole, and
one past 64 MiB fails the copy with `ALX_ERR_BLOB_TOO_LARGE`. `blobs: 'carry'` copies the bytes as they are,
counted alone: an engine copied from UNDER its `atRest()` wrapper holds ciphertext under a plain blob's digest, so
such a copy says so, or goes through `atRest()` on both sides, where the bytes a copy reads are the blob's own
(`rotateAtRest()` does). Two copies of one node are two writers of one
stream: once the copy is done, open the database through the new engine only, and remove it from the old one.
See [Storage migration](../guide/migration-storage).

## Testing an engine

`tests/suites/engine.js` is the engine contract as a test, run over the files engine on every backend that
ships and over every native engine; `tests/suites/fsi.js` is the fsi contract. Both live in the repository,
not in the published package: copy them, or run them from a clone, against an engine or a backend of your
own. An engine that does not pass the suite is not one.
