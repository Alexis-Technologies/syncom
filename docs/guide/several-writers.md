---
title: Several writers
description: Let several server processes write one database at once over MongoDB, SQLite or IndexedDB, and choose what happens when two of them write the same record.
---

# Several writers

A syncom database has one writer by default: the first process to open it holds a lock, and a second open is
refused. That is the right default for a laptop or a phone, and for a single server. It stops being enough when
the same database sits behind three API servers, or when a web process and a job worker both need to write it.

`writers: 'many'` lets every process write. No process leads the others and no process forwards its writes
through another; each writes the database directly, and the storage decides when two writes meet.

## Open the database from every process

<<< @/examples/several-writers.mjs#open

Every instance takes a slot, and a slot is a [node](./glossary) of its own: its own origin, its own sequence
numbers and its own part of the [operation log](./operation-log), over records that all the instances share.
That is why two increments made at once both count. They are two operations from two nodes, merged the way
[two devices' writes are merged](./transactions-conflicts), except that here the merge happens in the storage,
in the transaction that lands the write.

Give each process a stable `instance` name, taken from a small fixed set (`api-1`, `api-2`, `worker-1`). The
name becomes the slot, and a slot's origin lives in the database for good, so a name that changes at every
deploy (a container id, a timestamp) leaves a new origin behind each time. If you leave `instance` out, the
process takes the first free slot of `slots` (64 unless you say otherwise).

A name matters more where a process keeps state of its own. What belongs to a node rather than to the database —
its [local documents](./local), the nodes it [dials](./replication), its keys — lives in its slot. A
process without a name takes whichever slot is free, so after a restart it may come back as another slot and find
none of what it kept, while another process reads it in the old one. The first time an unnamed instance writes
such state, it says so once in the log (`storage.slot.unnamed`).

Size the pool for a restart. A process that crashes keeps its slot until its lease runs out, 30 seconds by
default, and a rolling deploy runs old and new processes side by side. Twice as many slots as processes is a
safe number.

This needs a storage that several processes can write at once and that checks a write against what the others
wrote: [MongoDB](./storage-mongodb) with transactions and change streams, [SQLite](./storage-sqlite) over one
file, or [IndexedDB](./storage-indexeddb) across tabs. The [filesystem](./storage-filesystem) and
[memory](./storage-memory) storages have one writer.

## When two instances write the same record

Each write is landed against the version of the record it was made from. If another instance changed the record
in between, the storage refuses the write whole, and syncom reads the record again and makes the write again
from the start. Most of the time you never see it. You decide how hard it tries:

<<< @/examples/several-writers.mjs#conflict

`retries` bounds the tries of one write and `retryFor` bounds their time; whichever comes first ends it.
`backoff` is the pause before the next try, doubled each time and randomized so that two instances do not
retry in step. `onConflict` is your own say: it runs before every retry with what conflicted, and returning
`false` gives the write up there. Every write method also takes `retries` and `retryFor` for that one call,
which is how you say that a [transaction](./transactions-conflicts) whose function sends an email must run
once.

The pause is taken outside the instance's queue of writes. While one record that two instances fight over waits
for its next try, the instance's writes of other records land as they come; a write of the same record that you
make meanwhile waits for the one before it, so the two land in the order you made them.

A write that is given up rejects with `ALX_ERR_WRITE_CONFLICT`. Nothing of it was written, so it is safe to
make it again; `error.reason` says what ended it (`retries`, `time` or `refused`) and `error.attempts` how
many tries it took. A function passed to `transact()` runs once per try, and so do a `beforeWrite`
[hook](./hooks) and a schema validator, which read `ctx.attempt` to tell a retry from a first try.

Conflicts cost time on a record that many instances write constantly: every retry is a read and a pause. A
counter that every request bumps is the worst case, and it has a ceiling. We ran it against a MongoDB 7 replica
set on one machine: every instance a process of its own, all incrementing one field of one record for eight
seconds, with the default settings.

| Instances | Between an instance's writes | Writes landed per second, all instances | Writes given up | Share of the busiest instance |
| --- | --- | --- | --- | --- |
| 2 | nothing | 204 | 1.1 % | 99.9 % |
| 8 | nothing | 158 | 8.8 % | 78 % |
| 16 | nothing | 134 | 18.3 % | 25 % |
| 2 | 0 to 40 ms | 57 | 0 % | 53 % |
| 8 | 0 to 40 ms | 91 | 4.7 % | 16 % |
| 16 | 0 to 40 ms | 91 | 14.7 % | 10 % |

Three things to take from it. One record takes on the order of a hundred to two hundred writes a second in
total, and more instances do not raise that; they lower it. Past that rate writes are given up, and the share
grows with the number of instances. And an instance that writes the record in a tight loop starves the others:
it always holds the newest version, so its next write lands while theirs are still reading. The count itself
was exact in every run: every write that resolved is in it, and no write that was given up is.

Longer retries move the failures, not the ceiling. With `retries: 64`, `retryFor: 5000` and
`backoff: { step: 1, max: 32 }`, eight instances in a tight loop gave up 2.5 % of their writes instead of 8.8 %
and sixteen 5.2 % instead of 18.3 %, at the same rate, and the slowest write took 1.9 s instead of 0.7 s. If
you have such a record, shorten the path instead: give each instance its own record and add them up when you
read, or write the hot field from one instance.

## Work that only one instance should do

Some work writes for the whole database: [cleaning up tombstones](./cleanup), running a
[pipeline](./pipeline). Run it from every instance and let `db.maintenance` pick the one that does it:

<<< @/examples/several-writers.mjs#maintenance

One instance holds the maintenance at a time. When it closes, another takes over within a couple of seconds;
when it crashes, within its lease. For work of your own that one instance at a time should do, use a
[named lock](./locks).

## Read from a process that does not write

A process that only reads — a reporting job, a read replica behind a load balancer — opens the database with
`readOnly: true`. It sees the database is several instances' and follows them: it takes no slot, so it costs the pool
nothing, reads what they wrote, and hears what they land as an instance does.

<<< @/examples/several-writers.mjs#reader

It writes nothing at all, not even a name or a node of its own, and a write rejects with `ALX_ERR_READ_ONLY`. As a
host it serves reads and refuses a push (`READ_ONLY`): with several writers nobody would land what it forwarded.

## See how it is going

<<< @/examples/several-writers.mjs#follow

`db.stats()` says which slot the instance holds (`writers`), how many conflicts its writes met and how many
were given up (`conflicts`), and how many records the others wrote that it has not read yet
(`follow.waiting`). The same numbers are [metrics](../reference/telemetry) when you give the database a
telemetry writer. Its spans and its log records carry the slot (`syncom.slot`, `slot`), so a
trace or a line says which instance made it; the metrics do not — a slot a label would be a series an instance.

## What you can tune

| Setting | Default | What it decides |
| --- | --- | --- |
| `writers.slots` | 64 | How many instances can hold the database at once when they do not name themselves |
| `writers.retries`, `retryFor`, `backoff`, `onConflict` | 8 tries, no time limit, a random pause up to 8 ms before the second try, doubled at each try up to 250 ms | How a write that met another instance's write is made again |
| `lock.staleAfter` | 30 s | How long a crashed instance keeps its slot, how long a crashed maintenance leader keeps the maintenance, and the lease of every [named lock](./locks). One number for all three |
| `lock.poll` | 100 ms | How often an instance waiting for a slot or for the maintenance looks again. A long wait backs off from it by itself |
| `sqliteEngine({ poll })` | 50 ms | How soon an instance hears what another process wrote to the file. An idle instance backs off to ten times that |
| `mongoEngine({ transactionTimeout })` | none | How long one write may retry inside MongoDB before it fails with `ALX_ERR_ENGINE_UNREACHABLE`. Without it a stalled server holds the instance's writes for the driver's 120 s |

Three timings are fixed: a maintenance leader that failed to take its lock asks again after a second, an
instance over SQLite that falls more than a minute behind reads every record again instead of the changes it
missed, and a record read from disk is checked against its [chain](./chain) block once per 16 384 records it
keeps track of.

## Limitations

- **Hosting other nodes needs a shared log.** An instance serves [replication](./replication-server) to
  laptops and phones only with `sync.sharedLog`, so that a client reads what every instance wrote and not one
  slot's part of it. [Scaling](./server-scaling) shows the setup. A write lands before its instance appends it to
  the shared log; where the process goes in between (or the broker is away until it does), the instance that leads
  the maintenance takes that slot for a moment, appends what it left, and lets it go — as it comes to lead and every
  `writers.relay` ms (30 s), so the write reaches the clients within a minute whatever name the pod comes back under.
- **Some things belong to one writer.** [Tags](./versions), `drop()`, [branches](./branches),
  `openShared()`, a [connector](./replication) (`replicate()`), [encrypted records](./encryption) and
  `copyEngine()` (and so rotating an at-rest key) are refused with `ALX_ERR_MANY_WRITERS`. An encrypted record is
  sealed with one node's key, and every instance is a node of its own: what one sealed, the others could never
  read. Do these from a maintenance window with one writer.
- **One mode per database.** A database that several writers have opened refuses a plain open, and the other
  way round, so that a process started with the wrong option cannot write beside the rest.
- **Unique keys are checked by the storage.** With several writers every unique key is reserved in the
  storage, so two instances cannot both take a value. A duplicate that already exists when a key is first
  reserved is reported in the log, since no listener is attached yet while the database opens.
- **Let one instance replicate, or none.** If every instance dials the same hub, every instance receives and
  lands every remote change, and their landings conflict with each other: eight instances turned 100 incoming
  changes into 832 writes to the storage and 481 conflicts in our measurement. It converges, but it wastes the
  storage. Dial from one instance, or host with a shared log and let clients dial you.
- **Over SQLite, one process at a time writes the file.** A write waits up to five seconds for the file while
  another process holds it, then rejects with `ALX_ERR_ENGINE_UNREACHABLE` (`reason: 'busy'`); nothing of it was
  written. SQLite does not hand the file out in turn, so a process that writes in a tight loop keeps it: in a
  ten-second run of three such processes one made 99.9 % of 4 229 writes. No write was lost and no unique value
  was taken twice, but the other two waited.
- **Over MongoDB, a process frozen in the middle of a write keeps its slot for about a minute.** A crashed
  process frees its slot when its lease runs out. One that is frozen while a write is in flight (stopped by a
  debugger, swapped out, cut off from the network) holds a MongoDB transaction open, and the slot is free only
  when the server ends that transaction: after `transactionLifetimeLimitSeconds`, 60 seconds by default, whatever
  `lock.staleAfter` says. Nothing it had in flight lands when it wakes.
- **The instances trust each other.** They share one storage and its credentials. This is how you run your
  own servers, not a way to let untrusted parties write.

The slots, the write set and its conflict are specified in
[Engines and backends](../reference/engines#many-writers).
