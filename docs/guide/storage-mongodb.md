---
title: MongoDB
description: Store databases in MongoDB with mongoEngine(), the driver yours; a lease keeps one writer per database and other instances follow it by change streams.
---

# MongoDB

The MongoDB engine stores databases in a MongoDB database you already run. Pick it for a server, and in
particular for several instances of one service: a lease on the server's clock lets one instance write each
database, and the others open it read-only and follow the writer through change streams. The driver is your
application's; syncom never connects, configures or closes it.

<div class="sc-steps">

### Connect the driver

Install `mongodb` (6.0 or later) and connect as you always do.

<<< @/examples/storage-mongodb-connect.mjs#connect

### Create the engine and open a database

`mongoEngine()` comes from `@alexify/syncom/mongodb`. `name` is the MongoDB database; every syncom database
opened through the engine lives in its collections, its documents keyed by its `path`. Each document keeps the
`_id` MongoDB gives it: syncom never sets one, and finds its documents by their own fields (a record by `p` and
`sid`) over a unique index.

<<< @/examples/storage-mongodb.mjs#engine

### Close it

<<< @/examples/storage-mongodb.mjs#close

</div>

`transactions: true` lands every write as one session transaction, which needs a replica set. Without it the
engine writes in a fixed order and every write is an upsert, so a write cut short is landed again whole when
the database next opens. The driver runs a transaction again while it conflicts or the server is away, for up to
two minutes, and the writes behind it wait; `transactionTimeout` (in milliseconds) gives up sooner, with
`ALX_ERR_ENGINE_UNREACHABLE` and nothing landed. On a standalone server, turn off what it lacks:

<<< @/examples/storage-mongodb.mjs#standalone

## One writer per database

<<< @/examples/storage-mongodb.mjs#locked

The first instance takes a lease on the database: a document in the `locks` collection, renewed every third of
its length on the server's clock, so the instances' own clocks never matter. Another instance gets `ALX_ERR_LOCKED`
until the lease is released or lapses, and with `lock: 'wait'` it waits and takes over. `lock: { staleAfter }`
sets the lease's length, 30 seconds by default.

<FigMongoLease />

A writer that loses its lease (a network partition, a pause longer than the lease) is told, and stops:

<<< @/examples/storage-mongodb.mjs#lease

Every document carries the generation of the lease that wrote it, and a write of an older generation is
refused, so a writer that lost its lease cannot write over the new one's documents even before it notices. It
hears `ALX_ERR_LEASE_LOST` once on its `error` event, becomes read-only, and leaves what it had logged but not stored
to the next holder, which replays it.

## Follow the writer from another instance

<<< @/examples/storage-mongodb.mjs#follower

A follower opens with `readOnly: true`, holds no lease, and writes nothing (a write rejects with `ALX_ERR_READ_ONLY`).
It hears every record the writer lands through a change stream on the `records` collection and wakes its
queries. A removed record is told by the document's pre-image, which the engine has `records` keep
(`changeStreamPreAndPostImages`), so change streams need MongoDB 6.0 or later. When the stream ends it reports
`ALX_ERR_FOLLOW_LOST`, subscribes again and reads every record again. A follower can also
[host other nodes](./server-scaling) when the instances share a log:
`mongoSharedLog()` from the same subpath is that log, kept in two more collections — every entry for good, unless
its `retention: { maxEntries }` says how many a topic keeps ([Scaling](./server-scaling)).

## Write from several instances

<<< @/examples/storage-mongodb.mjs#many

With `writers: 'many'` every instance writes, none leads. Each one holds a slot, the first free of a pool of 64
or the one its `writers: { instance }` names, through a [named lock](./locks), and a slot is a node of its own:
its identity and origin, its op log and its chain live under the slot, while the records, the catalog's
reservations and the attachments are the database's. A write lands with its log entries in one transaction, its
records at the `rev` it read them at. If another instance wrote one of them first, the transaction lands nothing,
the records are read again and the write is made again from the start: `expect`, `swap`, an insert's absence, the
validator and the unique keys are decided again over what the records are now. A [transaction](./transactions-conflicts)'s
function runs again too, so keep what it counts inside it. After `retries` tries, 8 by default, it rejects with
`ALX_ERR_WRITE_CONFLICT`; [how often and how long](#decide-how-a-write-is-made-again-after-a-conflict) is yours
to say. A peer's ops land the same way, applied again over the records
another instance moved. Each instance hears the others' writes through the change stream, as a follower does.

This needs `transactions: true` and change streams (a replica set). Every write lands at once (`defer: 0`), every
unique key is checked by the storage (a value is claimed in the same transaction), and what one writer alone may
do is refused: a tag (`ALX_ERR_MANY_WRITERS`), `drop()` and a [connector](./connectors). Each instance builds its
catalog from the records when it opens.

Every instance can host other nodes when they share a log, `mongoSharedLog()` given as `sync.sharedLog`; without
one `sync.unit()` is refused (`ALX_ERR_MANY_WRITERS`), since an instance's own log holds its own writes alone. Each
instance appends what it accepts, serves every feed from the log, and reads the others' entries without applying them, since
they are in the records already. A client resumes on any instance from the same position. What writes for the
database as a whole runs on one instance, the holder of the named lock `@maintenance`: give `db.maintenance` as
the `leader` of a [tombstone cleanup](./cleanup) or a [pipeline](./pipeline), as you would a shared database's
leader. Without it either one is refused. A pipeline reads its turns from the shared log, so it takes one too:
[Run it over several writers](./pipeline#run-it-over-several-writers).

### Decide how a write is made again after a conflict

A write that loses to another instance is made again by default: up to 8 tries, with a random pause before each
try after the first, under 8 ms before the second and doubled at each try up to 250 ms. That suits records several
instances seldom write at once. When
many instances write one record, or when a transaction's function must not run twice, say otherwise:

<<< @/examples/storage-mongodb.mjs#retries

`retries` counts the tries of one write, the first included, so `retries: 1` never tries again. `backoff` sets the
pause, and `{ step: 0, max: 0 }` removes it. `retryFor` is a budget of time in milliseconds: no try starts after
it, whatever `retries` leaves, which keeps a write inside a request's deadline. `onConflict` is asked before each
new try with what met the conflict (`kind`, `sid`, `sids`, `uniques`, `attempt`, `elapsed`); answer `false` and
the write is given up there. It runs inside the write like a [hook](./hooks), so it cannot write to the database.

Every write method takes `retries` and `retryFor` for its own call, over the database's values, and a
transaction takes them for its function. A write that is given up rejects with `ALX_ERR_WRITE_CONFLICT`, and its
`reason` says what stopped it: `'retries'`, `'time'` or `'refused'`. Nothing of it was written, so the caller can
make it again or report it. The same options work over [SQLite](./storage-sqlite#write-from-several-instances)
and [IndexedDB](./storage-indexeddb#write-from-several-tabs).

## Where attachments go

The bytes of [attachments](./attachments) go to the `blobParts` collection in parts of 4 MiB, under a head in
`blobs`, so the 16 MiB limit of a MongoDB document does not bound an attachment; the bound is 64 MiB, as on every
engine. They are then part of the database's volume, its backups and its replication. To keep them out of
MongoDB, give them an [attachment store](./attachments-store) such as an [S3 bucket](./attachments-s3): the
records stay here and the two collections stay empty.

## Limitations

- **Node.js only**, with the official driver 6.0 or later.
- **Change streams and transactions need a replica set.** A standalone server has neither: no followers, and
  writes that land in order rather than whole.
- **Change streams need MongoDB 6.0 or later.** With `changes` on, the engine refuses an older server at its first
  open (an `ArgumentError`); pass `changes: false` there.
- **One MongoDB database per engine.** Every syncom database of the engine shares its ten collections (plus
  `locks`, the leases, `mutexes`, the [named locks](./locks), and `waits`, those who wait for one), separated by path; `uniques` holds the reservations
  of the [unique keys](../reference/engines#uniques) the storage checks. `engine.destroy()` drops the MongoDB database
  with all of them.
- **A change stream wakes for every path of the engine.** The server looks each updated record up
  (`fullDocument: 'updateLookup'`) before it filters the events by path, so every instance pays a lookup for a write
  to any syncom database of the same MongoDB database. Give an application with many busy databases an engine (a
  MongoDB database) per group of them that one instance follows, rather than one engine for all.
- **No size report.** `db.quota()` answers nulls: the server's disk is the server's.

## Coming from RxDB

RxDB's MongoDB storage asks you to keep one process per MongoDB database, and nothing enforces it. syncom's
lease enforces one writer per database, and the other instances follow it instead of being shut out. RxDB runs
a query as a MongoDB query; syncom runs it over its own catalog and uses MongoDB to keep the bytes. To sync
with documents that other programs write to MongoDB, use the [MongoDB connector](./replication-mongodb) rather
than this engine.

<FromRxdb page="rx-storage-mongodb" :rows="['mongodbStorage', 'serverStorage', 'exclusiveOpen']" />
