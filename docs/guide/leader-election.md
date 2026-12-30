---
title: Leader election
description: Pick one tab or process to lead among several over one database, hand leadership on when it goes away, and run work only where it leads.
---

# Leader election

A user opens your task board in three browser tabs. Each tab would like to sync with the server, send
reminders and clean up old tasks, but doing that three times wastes battery and bandwidth, and three
instances writing the same database would mint the same sequence numbers for their ops. syncom's answer
is an election: the tabs agree on one leader, the leader does the work that must happen once, and when
the leader's tab closes another tab takes over.

<LiveElection />

## How a leader is chosen

In a browser the election is a [Web Lock](https://developer.mozilla.org/docs/Web/API/Web_Locks_API):
every tab asks for the same exclusive lock, the browser grants it to one of them, and the others wait in
line. A lock outlives nothing but its holder, so a tab that closes or crashes lets go of it and the next
tab in line is granted it. No timer guesses whether the leader is still alive. Web Locks are scoped to an
origin, so there is one leader per lock name per origin: the tabs of `app.example.com` elect among
themselves, and two databases with different names elect two leaders.

Node.js has Web Locks too (`navigator.locks`; Node.js 24.0.0 does not yet), which is how the examples on this
page run. A Node.js lock is one thread's, though: a worker thread does not see the lock another thread holds, so
instances in worker threads of one process elect through the heartbeat, over a `BroadcastChannel` of
`node:worker_threads`. Where a platform has no locks but has a `BroadcastChannel`, the election falls back to a
heartbeat.

## Elect a leader for your own work

`elect()` from `@alexify/syncom/shared` runs an election without a database, for work only one tab
should do. Each "tab" below joins the same election:

<<< @/examples/leader-election.mjs#elect

`onLead` fires at every grant, the first one included: `elect()` asks for the lock only after it returns,
so a listener you attach right away hears the first grant, and `election.leader` is `false` until then. If
you attach the listener later, after an `await`, the lock may already be yours: check `election.leader` as
well, as the example does, and the work runs once either way. When the leader goes away, the next tab in
line leads:

<<< @/examples/leader-election.mjs#release

`release()` leaves the election for good, which is what closing the tab does by itself. `yield()` steps
aside for now and `request()` asks again later, and `onLost` tells you when the lead was taken from you.
`election.mode` says how the election runs: `'locks'`, `'heartbeat'`, `'follower'` for an instance created
with `follower: true` that never leads, or `'alone'` when neither locks nor a channel were given and the
instance leads as soon as `elect()` returns.

A leader is for work that one instance should keep doing: holding the connection to the server, sending the
reminders. For a job that any instance may run as long as only one runs it at a time, such as a nightly report, a
[named lock](./locks) over the database is simpler: the instance that takes the name runs the job, and it lets go
when the job is done.

## Elect without Web Locks

Pass a `BroadcastChannel` instead of `locks`:

<<< @/examples/leader-election.mjs#heartbeat

A candidate claims the lead with a random token and waits. The leader repeats that it leads every
`heartbeat` milliseconds (1000 by default), and a candidate that hears no leader for `misses` beats (3 by
default) takes over. If two instances end up leading at once, the one with the smaller token stays and
the other steps down. The heartbeat is slower to notice a crash than a lock, so pass `locks` wherever the
platform has them.

## Let the leader own the database

When several tabs share one database, the election decides who opens it for writing. `openShared()` takes
what `createDatabase()` takes, plus the `createDatabase` function itself and an `election`:

<<< @/examples/leader-election.mjs#shared

The leader is a full database: it writes, and it is the only instance that runs [replication](./replication),
so there is one connection to the server however many tabs are open. Every follower is a read-only database
over the same engine. It reads what the leader writes and hears about it through the engine's change
stream, so queries and live documents work in every tab. On a follower, `shared.sync` throws `ALX_ERR_NOT_LEADER`,
and a write is forwarded to the leader over a `channel` you give `openShared()`; without one, as here, a
follower's write is refused with `ALX_ERR_NOT_LEADER`. [SharedWorker storage](./storage-shared-worker) shows the
channel, over a plain port and over wrpc, where a SharedWorker holds the election and every tab follows.

`isLeader()` tells you the role now, `waitForLeadership()` resolves when this instance leads, and
`onLeader(listener)` calls you at every promotion. A [named lock](./locks#locks-of-a-shared-database) taken through
`shared.locks` stays held while the instance changes role. A [pipeline](./pipeline#run-it-in-one-tab-of-several) and
[cleanup](./cleanup#sweep-from-one-tab-of-several) take the handle as `leader` and run in the leading tab alone. The `leader` and `follower` events say the same on
`shared.on()`. The engine must be one that several instances may open at once: [IndexedDB](./storage-indexeddb),
[memory](./storage-memory) or [MongoDB](./storage-mongodb), never the filesystem or SQLite, whose files and
connections belong to one instance.

## Hand leadership on

When the leading tab closes, the next tab in line is granted the lock and promotes itself:

<<< @/examples/leader-election.mjs#failover

<FigFailover />

The new leader opens the database beside its follower, moves everything it handed out to the new
instance, and only then closes the follower, so `shared.db` is never empty. It is the same node as
before: the same node id, the same log, the same list of peers. The server sees a reconnect, not a new
node, and the new leader dials where the old one did. `generation` counts up at every change of instance,
and the `rebind` event fires once everything was moved. A live `shared.document(sid)` keeps working across
the change and reads the record again once from the new instance.

A follower's write that reached no leader (the old one was already gone) waits for the new leader and runs
there, for up to `failover` milliseconds (10 seconds by default); past that it rejects with `ALX_ERR_LEADER_LOST`. A
write that may have reached the old leader is never run twice: the new leader does not know it, so it rejects
at once with `ALX_ERR_LEADER_LOST` and `maybeApplied: true`, which means the write may have landed. Read the record
before writing again.
An instance granted the lead that cannot open the database reports `ALX_ERR_PROMOTE_FAILED` on its `error` event,
steps aside so the next instance can lead, and asks again later; it never holds a lock it cannot use.

## Lead across several servers

Several servers over one MongoDB database can share it the same way: one leads and writes, the others follow
over the same engine and forward their writes. Across machines the leader is whoever holds the database's lock,
which over MongoDB is the engine's lease: an instance elected while another holds it cannot open the database as
the leader, reports `ALX_ERR_PROMOTE_FAILED` and steps aside. The election still needs a medium every server
reaches. `election.channel` takes any object shaped like a `BroadcastChannel` (`postMessage` and a `message`
event), so a pub/sub your servers share can carry the heartbeat, and `election.locks` takes any object shaped like
Web Locks.

What syncom does not give is the leader's address. Where it is, and how the others find it, is your
application's: a service registry, the DNS name of a headless service, a record of your own. The example below runs
three servers in one Node.js process over a memory engine, with a `BroadcastChannel` standing in for the pub/sub
and a `Map` for the registry:

<<< @/examples/leader-election-servers.mjs#registry

The leader serves its writers with `shared.serve()` behind a wrpc server, and says where once it leads. Every
server runs the same code; the `leader` and `follower` events start and stop the serving:

<<< @/examples/leader-election-servers.mjs#serve

A follower reaches the leader through the `channel` function you give `openShared()`. The facade calls it with
`{ path, generation }` at the first forwarded write and again after every failure, so it must dial the leader of
now, read from where the address is kept each time, never one remembered from an earlier call:

<<< @/examples/leader-election-servers.mjs#dial

A dial that fails, a call that fails and an `ALX_ERR_NOT_LEADER` answer (from an instance that stepped down) all
drop the channel, and the facade dials again within `failover` milliseconds. When a write rejects with
`ALX_ERR_LEADER_LOST`, no leader answered at the address in time: read the address again, which the next write
does. The channel above says `sent: false` for a call on a connection that has already closed, so the next leader
runs that call. A call that was on its way when the connection dropped may have reached the old leader, so it is
never run twice: it rejects with `ALX_ERR_LEADER_LOST` and `maybeApplied: true`.

Every server opens the database the same way, and the first one leads:

<<< @/examples/leader-election-servers.mjs#open

A write on server C is carried to A, which writes it, and the followers read it from the engine:

<<< @/examples/leader-election-servers.mjs#write

When the leader goes away, another server is elected, opens the database as the leader once the lease is free,
and registers its own address. A follower's write waits for it, for up to `failover` milliseconds. A write that
was on its way to the old leader is repeated here only because setting `done` twice is harmless; for a write that
is not, read the record before you write again:

<<< @/examples/leader-election-servers.mjs#failover

## Trade-offs

A follower is a second database over the same storage, with its own cache and catalog, so every tab pays
for its reads. A forwarded write costs one round trip to the leader, and the follower reads its own write
once the change reaches it through the engine. The election itself is one lock request per tab. If you only need
the tabs to see each other's writes and do not mind several connections to the server, the engine's change
stream already gives you that; the election is for the work that must happen once. Across servers, a follower's
write crosses your network to the leader, and a write made during a failover waits for the election, the lease and
the new address; work that only needs to run once at a time, on whichever server, is cheaper as a
[named lock](./locks).

## Coming from RxDB

RxDB's leader election plugin elects among tabs that each open the same database, and you start work with
`waitForLeadership()`, typically replication. syncom's election goes further down: it decides which tab
opens the database for writing at all, the followers forward their writes, and replication runs only in
the leader without you starting it there. For work of your own, `elect()` is the equivalent of
`waitForLeadership()`.

::: code-group

<<< @/examples/leader-election.mjs#elect [syncom]

<<< @/examples/rxdb/leader-election.mjs#elect [RxDB]

:::

<FromRxdb page="leader-election" :rows="['leader', 'multiTab', 'replMultiTab']" />

The options of `openShared()` and `elect()` and the error codes they raise: [API reference](../reference/api#shared-subpath).
