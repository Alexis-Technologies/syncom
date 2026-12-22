---
title: Named locks
description: Run a job in one instance at a time with db.locks, hand the fencing token to what it writes, and handle a wait that times out or a lock that is lost.
---

# Named locks

Three servers run your task board over one MongoDB database, and each one has a timer that sends the nightly
report at two in the morning. The report must go out once, not three times. A migration of your own data, a
scheduled cleanup, an import from another system: each is work that one instance at a time should do, wherever
it happens to run. A named lock gives that work a name, and only one instance over the database holds the name at
a time.

<!-- figure: named-lock — two instances over one medium, the second waiting while the first holds the name, the token higher at the next grant -->

## Run work in one instance at a time

<<< @/examples/locks.mjs#request

`db.locks.request(name, fn)` waits until this instance holds the name, runs `fn` with the lock, and lets go of
the lock once the promise `fn` returns settles, whether it resolves or rejects. It resolves to what `fn` returned.
The shape is the one of the browser's [Web Locks](https://developer.mozilla.org/docs/Web/API/Web_Locks_API)
`navigator.locks.request()`, over the database instead of the browser.

A name is letters, digits, `_`, `@`, `-` and `.`, from 1 to 128 characters, not starting with a dot: the same characters
as a [sid](./glossary#sid). A name that starts with `@` is syncom's own, the slots and the maintenance of [several
writers](./storage-mongodb#write-from-several-instances). Another name is an `ArgumentError`.

The `locks` plugin provides `db.locks`. `@alexify/syncom/all` includes it; with the core alone, add it:

<<< @/examples/locks.mjs#plugin

## Wait for another instance

Every instance over the same database sees the same locks. The second server below is a
[follower](./glossary#follower), a read-only instance over the same engine, and it can take named locks as the
writer does:

<<< @/examples/locks.mjs#instances

The second request waits while the first instance holds the name, and runs once the first lets go. Which
instances count as "over the same database" depends on where the lock is kept:

| Where the database is                                                          | The lock is                                                                                                    | Lost when                                                                                                                                      |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| A browser tab or worker with Web Locks                                         | A Web Lock named after the database's `path` and the lock's name, shared by every tab and worker of the origin | Never: the browser lets go of it when the tab or worker goes away                                                                              |
| MongoDB                                                                        | A document of the `mutexes` collection, a lease on the server's clock renewed with the database's own          | Its renewals fail for two thirds of its length, or another instance takes it once it lapsed                                                    |
| Any other engine (memory, IndexedDB outside a browser, SQLite, the filesystem) | Keys of the database's `locks` namespace, a lease its holder renews, as the database's own lock is             | Another instance judged it stale and took it (its process gone, or unrenewed for its length), or the medium failed while its holder renewed it |

The lease's length and how often a waiter looks again are the database's own `lock.staleAfter` (30 seconds) and
`lock.poll` (100 ms), the [lock option](../reference/api#createdatabase-options) of `createDatabase()`. Over the
filesystem a database has one instance at a time, so there a named lock orders the work of that instance alone;
it coordinates instances where several open one database — a writer and its followers over
[memory](./storage-memory), [IndexedDB](./storage-indexeddb) and [MongoDB](./storage-mongodb), and
[several writers](./several-writers) over [SQLite](./storage-sqlite), IndexedDB and MongoDB. An engine whose
store cannot create a key exclusively cannot hold one, and `request()` rejects with `ALX_ERR_LOCK_UNSUPPORTED`.

## Guard what the lock protects with its token

A lock held as a lease can be lost while its holder still believes it holds it. A server that pauses for longer
than the lease (a long garbage collection, a virtual machine paused, a network that drops) comes back to find that
another server took the name meanwhile. If it then writes the report, two holders have written. The lock cannot
stop that write, because it does not see it; what receives the write can:

<<< @/examples/locks.mjs#fencing

`lock.token` is a fencing token: a positive integer that goes up at every grant of the name, across every
instance over the database. Hand it to whatever the lock guards (a row of your own, a file, a request to another
service), and have that refuse a token below the newest it has seen. A holder that lost its lock without knowing
it carries an older token than the one that took it, so its late write is refused.

A token is the larger of two numbers: one above the name's last token, and the clock in milliseconds (MongoDB's
own clock over MongoDB, the holder's elsewhere). So it is a large number, and only its order means anything: never
count on the next one being one higher. The clock is there because a count alone can be set back, by a holder whose
write of it stalled until after its lease ran out, and because the count of a name nobody asked for in a week is
removed. Tokens stay in order as long as the clocks of the instances agree to within the time between two grants;
servers that share a database run a time service anyway.

## Queue the requests of one instance

<<< @/examples/locks.mjs#queue

Within one instance, the requests of a name queue: the second runs once the first has let go, in the order they
were made, as Web Locks queue in a tab. `db.locks.query()` says what this instance holds, in the order the locks
were granted, and what it waits for, in the order it asked. A held lock says when it was granted (`since`) and
when its lease lapses unless it is renewed (`expiresAt`, `null` in a browser, where a lock has no lease to lapse); a waiting
request says when it was made. It knows nothing of the other instances. `db.stats().locks` is the two counts alone,
`{ held, pending }`: what `stats()` says is often logged, and a lock's name may carry an identifier. With
[telemetry](./telemetry), a lock held is a span, `syncom.lock`, from its grant to its release, and what `fn` writes
are its children; the lock's name is on it unless `includeIdentity` is `false`.

Across instances the name is granted in the order the instances came for it, too. An instance that has to wait
leaves a ticket in the database, and the name goes to the oldest ticket whose instance is still there; a server
that crashed while it waited loses its place within the lease. So the instance that waited longest is the next to
run, whatever the others do, and a request made with `ifAvailable` never takes the name past one that waits. The
order is by each instance's own clock when it arrived (MongoDB's clock over MongoDB), so two that arrive within
the difference of their clocks may swap places.

A request from inside the `fn` of the same name would wait for itself, so in Node.js it is refused with an
`ArgumentError`. A browser has no way to tell such a request from one made beside it: there it waits for good, as
Web Locks would. The locks are exclusive; there is no shared mode.

## Skip the work when the name is held

<<< @/examples/locks.mjs#ifAvailable

With `ifAvailable: true`, `fn` runs at once with `null` when the name is held, by another instance or by this one,
instead of waiting. Use it for work where one run is enough and the run that lost the race has nothing to add,
such as a scheduled job every server starts at the same time.

## Stop waiting

<<< @/examples/locks.mjs#timeout

A request waits 60 seconds by default and then rejects with `ALX_ERR_LOCKED`, its `lock` field the name and `path` the
database's. `timeout` sets the wait in milliseconds, `0` tries once without waiting, and `Infinity` waits for good. A
`signal` cuts the wait short: the request rejects with the signal's reason, and `fn` never runs. The signal only governs
the wait; once the lock is held, it is held until `fn` settles.

## When a lock is lost

<<< @/examples/locks.mjs#lost

`lock.signal` aborts when the lock is lost while `fn` runs. Its reason is an `ALX_ERR_LOCK_LOST` error, with
`reason: 'taken'` when another instance holds the name now, or `'late'` when the lease could not be renewed in
time because the medium failed. Check the signal between steps of long work, or hand it to what you call (`fetch()` takes
one). Whatever `fn` returns after that, `request()` rejects with the loss: what `fn` did after it, it did without
the lock. A Web Lock has no lease to lapse; it is lost only when code in another tab or worker of the origin takes
its name with `steal: true`, and then the signal aborts with `reason: 'taken'`.

A lock is called lost before another instance may take the name, on purpose. Its holder renews the lease every
third of it; once two thirds have gone by without a renewal that got through — the medium is down, or the process
was frozen — the holder tries to take the lock again, and where the medium still does not answer the lock is
given up there (`reason: 'late'`), with a third of the lease left: 10 seconds of the default 30. syncom does not
guard what your lock guards, so it cannot refuse your `fn`'s work as it refuses the writes of a database whose own
lock is in doubt; what it can do is tell `fn` while the name is still its own. A holder that kept trying to the
end of its lease would learn of the loss at the moment another instance may already hold the name. So a short
failure of the medium can end a lock that nobody else took: stop on the signal, and run the job again.

Closing the database ends the locks too. Every request still waiting rejects with `ALX_ERR_CLOSED`, the signal of
every lock held aborts with that error and the lock is let go of at once, and a request after `close()` rejects
the same way.

## Locks of a shared database

When several tabs or processes run one database through [`openShared()`](./leader-election), the instance behind
the facade changes when leadership does: a follower is promoted, a leader steps down. `shared.locks` has the same
`request()` and `query()` over a handle of the engine that the facade opens for its locks alone, so a lock
outlives a change of role:

<<< @/examples/locks.mjs#shared

The facade opens that handle at the first request and closes it with itself, which is why `shared.locks` needs
the `engine` option. A leader and a follower take locks alike. `shared.locks.query()` is empty until the first
request.

## What a named lock is not

A named lock is shared by the instances over one medium: one MongoDB database at one path, the tabs of one browser
origin, one engine in memory. It is not a lock between [nodes](./glossary#node) that
[replicate](./replication): a laptop and a server each keep their own database, and a lock taken on one is not seen
on the other. Replication itself needs no lock, since concurrent writes merge (see
[Transactions and conflicts](./transactions-conflicts)).

It does not guard syncom's own writes either. The database's [own lock](./database#open-one-instance-per-path)
does that, and the MongoDB lease fences every document the writer stores. A named lock guards your work, and its token is how what
that work writes tells a current holder from a stale one.

## Limitations

- **A lease is not a guarantee.** Outside a browser a lock is a lease: a holder that cannot renew it for its length
  loses it, possibly before it notices. The token is what keeps such a holder's late writes out; a lock without it
  only makes the overlap unlikely.
- **A wait polls.** Outside a browser, the instance at the head of the line looks again every `lock.poll` ms, so it
  takes the name up to that long after the holder let go, and the ones behind it look less often the further back
  they stand. Within one instance the queue hands the name on at once.
- **One machine's clock, outside MongoDB.** A lock kept in the `locks` namespace is judged stale by the age of its
  holder's last renewal, as the database's lock is: machines that share a filesystem keep their clocks within a
  third of the lease of each other, or you coordinate them yourself.
- **Tokens follow the clock.** A database that was dropped and made again, or moved to another engine
  ([`migrateStorage()`](./migration-storage) leaves the locks behind: a lock is its holder's), still hands out
  tokens above the earlier ones, because a token is never below the clock. A clock set back by more than the time
  since the last grant is what breaks the order: what remembers the newest token then refuses holders until the
  clock has caught up.
- **A grant takes a millisecond, outside a browser and MongoDB.** A lock kept in the `locks` namespace counts its
  token one tick of the clock after it was taken, so that two grants never share a millisecond; that is what keeps
  the tokens in order. Give a name to a job, not to every row of a hot loop.
- **A name is remembered for a week.** A name leaves one small entry behind (its last token) once it is let go of,
  and syncom removes the entries of names nobody asked for in a week. A lock per order or per tenant is fine; the
  database holds a week of them.
- **Exclusive only.** No shared mode, no stealing a lock, no request of a name from inside its own `fn`.

## Coming from RxDB

RxDB has no named locks. Its leader election plugin picks one tab per database to run work such as replication,
which covers a job that the leader should run; for work that any instance may run once, you reach for the
browser's Web Locks, which stop at the browser. syncom's `db.locks.request()` has the Web Locks shape and works
wherever the database does, servers over one MongoDB database included, with a fencing token at every grant.

The signatures, the options and the errors are in the [API reference](../reference/api#locks-subpath).
