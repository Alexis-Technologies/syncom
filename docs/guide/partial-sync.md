---
title: Partial sync
description: Give each node only the records it may see with scopes, let the host decide what a node may claim, sync one way, and take access back with revoke and give it back with unrevoke.
---

# Partial sync

The task board now serves a whole company. The design team should not carry the mobile team's tasks on
their laptops, a reporting job should read every board but write nothing back, and when Ada leaves the
design team her laptop should stop receiving design tasks and drop the ones it already has. A server that
sends every record to every [node](./glossary#node) cannot do any of that.

syncom solves it with **scopes**. Every record belongs to one scope, a node asks for the scopes it wants
when it registers a host, and the host decides whether the node may have them. From then on the node
receives only those scopes and may write only records in them.

<FigScopes />

<LiveScopes />

## Give every record a scope

A record's scope comes from its data, through a function you pass as `sync.scope`. Use the same function
on every node, so that a record has the same scope wherever it is read. A host that has one refuses a
node that has none (400, `UNSCOPED`), because everything such a node wrote would go to everybody:

<<< @/examples/partial-sync.mjs#scope

Here a task's `board` is its scope. A record the function gives no scope (it returns `'*'`, the default)
is global: it reaches every node, whatever scopes the node asked for. The function runs on the record as
a write leaves it, after validation, so an `update()` that does not touch `board` keeps the task in its
board, and an `update()` that changes `board` moves it.

## Let the host decide what a user may have

A node asks for scopes in its [hello](./sync-protocol#say-hello), the greeting that opens every connection. What
it gets depends on the user behind it: the host's `scopes` function is asked with the signed-in user, as wrpc
knows them, and answers with the scopes that user may have:

<<< @/examples/partial-sync.mjs#authorize

The node is granted what it asked for of that list, and the whole list when it asked for everything. A list with
`'*'` in it allows every scope, an empty one only the global records, and an answer that is no list refuses the
node with 403. A database that has `sync.scope` cannot be hosted without this function; if everybody may really
have everything, say so with `scopes: '*'`.

If the function throws, because the database it asks is down, the host cannot tell what the user may have. It
then sends the node nothing and takes nothing from it, asks again until it has an answer, and goes on from where it
stopped. Nothing is lost, and nothing goes to someone who may have lost access meanwhile. The node also hears nothing of
who is in its [presence](./presence) rooms until the host has an answer, and nobody there is told that it left. An
answer that takes longer than a second counts as none until it comes.

The host asks again before it takes or sends anything once an answer is a minute old (`revalidate`), and at once when wrpc
looks at the user again. A transport without wrpc's `auth` never looks: there, a node that sends nothing is not asked
about, and goes on hearing its presence rooms. Call `db.sync.reauthorize()` when rights change on such a server.

Once a node is greeted, the scopes it was granted are a boundary, not a hint. The host serves it
[ops](./glossary#op) and [snapshots](./glossary#snapshot) of those scopes alone, and refuses any op it
pushes for a record outside them. The host checks the record itself, before and after the op, with its
own `sync.scope`, so a node cannot write a record into or out of a scope by claiming another one in the
op, nor have an op sent to the peers of a scope its record is not in. A refused op goes on as a header
that applies nowhere, so the node's later writes still land, and the
node reports `ALX_ERR_WRITE_REFUSED` with `reason: 'scope'`; the host hands it nothing of a record it may not see.

Somebody may move a record to another scope while an offline node edits it. The edit still lands: the
host knows, from its log, that the record was in the scope the edit names. If the host's log no longer
goes back that far, the edit is refused, and the node brings its copy back to what the host holds.

## Register a host with scopes

The examples run the server and four nodes in one process over a real wrpc server on `127.0.0.1`, the
wiring an app uses ([Quickstart](./quickstart#sync-with-another-node) walks through it). The server mounts
its [unit](./glossary#unit) with the `scopes` above, and every node opens with `sync: { scope }` and signs in
as its user:

<<< @/examples/partial-sync.mjs#nodes

Each node then registers the server. It may name the scopes it should carry, or leave them out and take whatever
its user may have:

<<< @/examples/partial-sync.mjs#dial

Now write a task on each board, and one that belongs to no board:

<<< @/examples/partial-sync.mjs#boards

<<< @/examples/partial-sync.mjs#read

Each node holds its boards and the global task, nothing else. A node that asks for a scope its user may not have
is granted the rest, and `peers()` says what that is:

<<< @/examples/partial-sync.mjs#refused

## Take more scopes later

Bob joins a second board. The server's `scopes` has to allow it first. The phone asked for one board by name, so it
registers the server again with the longer list:

<<< @/examples/partial-sync.mjs#widen

`awaitInSync()` comes first because a removed node takes its unsent work with it. The phone keeps the records and
the log it has. It reads the server's feed from the start, skips what it holds, and receives what the new scope
adds.

A node that asked for everything needs none of this: the next time it says hello it is granted the longer list,
and it fetches what the new scope holds.

## Why a scope is more than a filter

A node that carries only some scopes still resumes its [feed](./sync-protocol#follow-the-host-s-feed)
exactly where it stopped after a reconnect, and pays nothing for the scopes it does not carry: the host
moves its feed past their ops without sending anything. A filter over documents could not promise that,
because a skipped op would look like a missing one. How the ops are numbered to make that work, and how a
wrpc server tells you who carries which scope, is in the [wire reference](../reference/wire#scopes).

## Sync in one direction

A node that should read but never write back registers its host with `direction: 'pull'`:

<<< @/examples/partial-sync.mjs#pull

A pull-only link subscribes to the feed and pushes nothing, so whatever the reporting node writes stays
there, and its log does not wait for the host to acknowledge its own ops. The opposite,
`direction: 'push'`, only pushes: no feed and no snapshot, so what the host holds never comes back. That
fits a device that only reports, such as a kiosk or a sensor.

The host can make the same choice for everyone who dials a unit with `unit({ allow })`:
`{ push: false }` serves a read-only mirror that answers pushes with 403 (`READ_ONLY`), and
`{ changes: false, snapshot: false }` a write-only sink, which hands no record over, not even beside a write it
refuses. Mount several units with different rules if
different callers need different ones.

## Take access back

When Ada leaves the design team, your app changes what `scopes` answers for her. The host asks again on its own, at
most a minute later (`unit({ revalidate })`) and always before it sends or takes anything more. To have every
server ask now, use wrpc's `recheck`:

<<< @/examples/partial-sync.mjs#revoke

If you run one server, or the change is known to one server alone, say it to syncom itself. `reauthorize()` takes a
function that picks the sessions, and from then on nothing goes to them by the old answer:

<<< @/examples/replication-server-users.mjs#reauthorize

The laptop's live feed ends at once, it leaves the scope's [presence](./presence) room and the others see it go,
and the laptop is told. It reports `ALX_ERR_REVOKED` on its `error` event and opens its feed again under the
narrower grant. If Ada comes back to the team, say so the same way: the laptop is told to greet the server again, is
granted the scope and fetches that scope's records, while everything else goes on from where it was. When a
change concerns many devices, the server tells them over a few seconds, so they do not all fetch at once. A laptop that
is away hears of it at its next hello.

## What a node forgets

Without a hook, the laptop forgets every record of the scopes it lost:

<<< @/examples/partial-sync.mjs#forgotten

Forgetting is not a delete. The record leaves this node's storage and log, and no op is made, so nothing
reaches the server or any other node: the task is still on the board for everyone who may see it. Global
records and the scopes the node keeps stay. If a peer later sends an op of a forgotten record, the record
is made again from that op.

To decide yourself, pass `sync: { hooks: { onRevoke({ url, node, scopes, durable }) { … } } }`. The laptop then
forgets nothing, and the hook can archive, encrypt or delete the records as your app requires; the feed
is reopened under the new grant after it.

## Lock a device out

What a user may have is one thing, which device it goes to another. When Bob's phone is stolen, Bob keeps his
boards and the phone must lose them, whoever holds it. Take the scopes back from the node itself:

<<< @/examples/partial-sync.mjs#last

`['*']` takes every scope, and a list takes the ones it names. The phone's access ends at the call, and the promise
resolves once the server has saved it, so the phone's next hello, even after a restart, is granted no board, and over a
[shared log](./replication-nats) every hub takes them back. The phone forgets the tasks and is left with no grant. It
stays connected, and its feed carries the global records alone; end the user's session as well, with wrpc's
`revoke({ subject })`, if the phone should receive nothing at all.

A revoke stands until you lift it, whoever signs in on the device and whatever `scopes()` answers. It names a device, not
a person: a device whose local database was deleted is a new node, and nothing was taken from that one. To limit the
person, change what `scopes()` answers.

A node that was granted everything keeps the rest: after `revoke(node, ['mobile'])` it has every board but that one,
and `sync.peers()` on it shows the grant as `['*', '@mobile']`. If the promise rejects (`ALX_ERR_UNPERSISTED`), the
server could not write it down: the access is gone until the server restarts, so call `revoke()` again.

### Let it in again

When the phone turns up, or goes to somebody else, lift the revoke:

<<< @/examples/partial-sync.mjs#found

`unrevoke()` answers the scopes the node lacks no more. It grants nothing by itself: what the phone has from here on is
what the user on it may have, so hand a device on with `release()` for whose it is and `unrevoke()` for what was taken
from it. A phone that is connected hears of it at once, and fetches the records of those scopes again.

- **`['*']` lifts everything** that was ever taken from the node. While a revoke of `'*'` stands, a scope by its name is
  not given back, and the answer is an empty list.
- **An empty list means nothing was held back** as far as this server knows. With several servers over a shared log, a
  revoke made a moment ago on another one may not have arrived: it then stands, so a scope is never handed out against
  a revoke nobody lifted. Call `unrevoke()` again.
- **If the promise rejects, nothing was given back.** `ALX_ERR_UNPERSISTED` says that the server could not read or write
  what it keeps of the node.

## Trade-offs

- **One scope per record.** A record cannot be in two scopes. Share a record between two teams by giving
  it a scope both carry, or make it global.
- **A node writes what it carries.** A node pushes only the ops of its scopes. A record it creates in a
  scope it does not carry, or moves into one, stays on that node, and the host keeps its last version of
  the record.
- **A node relays only what it carries.** A node that carries one scope can pass on that scope alone, so
  a node that needs more must dial a node that holds more.
- **Scopes are the read filter.** A per-op rule cannot hide an op from a peer without leaving a hole in
  its stream. `beforeSend` (see [hooks](./hooks)) sends such an op as a header with no payload, and the
  host's `authorizeWrite` refuses writes the same way ([syncom server replication](./replication-server)).
  Decide what each node may read with scopes.
- **A node with no scope left still reads the global records.** A revoke takes scopes, never the
  connection: a node whose last scope was revoked, or that asked for none, keeps the global records in
  step. Remove the node, or answer no list for its user, to stop that too.
- **256 scopes per hello at most.** A node that needs more should get a coarser scope, such as the team
  instead of every project.

## Coming from RxDB

In RxDB, partial sync is one replication per scope, each with its own checkpoint, and your backend filters
what each pull returns; the RxDB server narrows reads with a query modifier. In syncom one link carries
every scope a node holds, the host enforces the scopes on writes as well as reads, and a revoke reaches
the node at once and makes it forget what it may no longer see, where RxDB leaves the client its copy.

<FromRxdb page="partial-sync" :rows="['partial', 'partialLive', 'revoke', 'oneWay', 'access']" />
