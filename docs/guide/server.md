---
title: Hosting a node
description: Turn any syncom database into the node other nodes dial, then decide who may connect, what they may write, how fast, and what thin clients may read.
---

# Hosting a node

syncom has no separate server product. Any database with the `sync` and `host` plugins can host: it mounts a set of
procedures (the sync unit) on a [wrpc](./replication-websocket) router, and other nodes dial it. A host
holds a full replica, so it answers from its own data, keeps working when it has no peers, and relays
what one client writes to every other. Choose this page when you want a node in the middle: a server
every laptop and phone syncs through, a gateway that enforces your rules, or a source of reads for
scripts that keep no database. The steps below build a host for the task board and lock it down.

<div class="sc-steps">

### Open the database

The host is an ordinary database. `@alexify/syncom/all` includes both plugins; over the core you register
`plugins: [sync, host]`, from `@alexify/syncom/sync` and `@alexify/syncom/host`. The host should also
run every plugin its peers write with (see [Limitations](#limitations)).

<<< @/examples/server.mjs#open

### Know who connects

Who a caller is, and whether it may call at all, is wrpc's to decide. Give its server your session store and
how a request carries its token; your sign-in writes a session per device.

<<< @/examples/server.mjs#sessions

If your tokens are JWTs, wrpc judges them with a function of yours instead of a store (its
[authentication guide](https://wrpc.vercel.app/guide/auth) shows both). When a session ends, because the user
signed out or the token ran out, the node's feed ends with it.

Every signed-in user of this host may have every record. To give each user only some of them, scope the
records and pass `scopes` to the unit: [Partial sync](./partial-sync) shows how.

### Decide what a peer may write

`authorizeWrite` sees every op a peer pushes, with the record as the host holds it (`current`) and as
the op would leave it (`after`). Return `false` to refuse that op. A host that
[holds newer versions](./migration-schema) asks the rule too, with the record as it will read after the upgrade. This rule keeps deletes for the
server alone.

<<< @/examples/server.mjs#rules

A refused op is not thrown away in silence: the host logs it as an empty no-op, so the writer's
stream has no hole, and names it in the answer to the push. The writer then puts its own copy back to
what the host holds (see [What a refused write looks like](#what-a-refused-write-looks-like)). You can
also set the rule once for every unit with `createDatabase({ sync: { authorizeWrite } })`.

### Bound what a peer can push

`limits` are checked in the push itself, whatever transport carried it. A page over `opsPerPush` or
`bytesPerPush` is refused with 413, and a peer that sends more than
`opsPerSecond` ops a second gets 429.

<<< @/examples/server.mjs#limits

A refusal is a code, not a hang-up: the dialer reports it, marks the host as behind, and pushes what is
missing at the next sign of life on the link. A dialer pushes pages of `sync.pageSize` ops (500 by
default), so keep `opsPerPush` at or above it, or no page ever gets through.

### Mount the unit and listen

`sync.unit()` returns a plain object of procedures shaped for wrpc's `defineRouter`. Mount it under
`syncom`, the name dialers call.

<<< @/examples/server.mjs#mount

`auth: true` has wrpc check every call against the caller's session. `query: true` adds the reads of the
last section.

### Dial it

A client registers the host once. The registry is kept on disk, so the next start dials it again by itself.
The token goes with the wrpc client, and `retry` has the client ask again while the host cannot answer.

<<< @/examples/server.mjs#dial

</div>

## Watch who is connected

The host's manager reports the hosting side through events and two views: `hello` when a peer was
greeted, `refused` when a push carried ops it would not take (`reason` is `'scope'`, `'rule'`,
`'forged'`, `'unsigned'` or `'equivocation'`).

<<< @/examples/server.mjs#observe

`server.sync.hosted()` lists every peer with a live feed, with its scopes and cursor, and
`server.sync.sessions()` every greeted peer and how many connections it holds. To take scopes back from
a peer that is connected, call `server.sync.revoke(node, scopes)`, and `unrevoke()` to give them back:
[Partial sync](./partial-sync) shows the whole flow.

## What a refused write looks like

On the client, a write the host refuses arrives as a `ALX_ERR_WRITE_REFUSED` error on the manager, and the
record goes back to what the host holds. Here the laptop deletes a task, the server's rule refuses the
delete, and the task returns on the laptop.

<<< @/examples/server.mjs#refused

The refused write is undone as if it had never been made. The server hands the client the record as it holds it, and
the client puts back on top only what it wrote and the server has not seen yet. So everything the server accepted
from others in the meantime stays, and so do the client's own later writes, whatever kind of field they touch. The
write leaves no trace on the server or on any other node.

That holds along a chain, too. A hub may have passed the write on to its other clients before the server refused it.
The hub undoes it as a client would, and tells the nodes that follow it, at once or when they come back. If the
write was made by one of the hub's clients, that client gets the same error as if it had dialed the server itself.

The error carries `sid`, `op` (the refused write as it was, so your app can show the user what was lost), `current`
(the record as the host holds it), `touched` (the fields the write changed, or `null` for the whole record) and
`undone`. The last one is `false` in the rare case where the client cannot undo: a refused `purge()`, whose data is
gone, or a record outside its scopes. The write then stands on the client alone.

## Serve reads to thin clients

A client that keeps no database, such as a report script, a server-rendered page or a service in
another language, can read the host through `syncom/query` and `syncom/count` once the unit serves
them (`query: true`). Over plain HTTP every request is its own wrpc client, so no hello can come
first: the call carries it, and the host checks it as it checks any hello, with the user's
scopes, and keeps nothing of it.

<<< @/examples/server.mjs#thin

The rows are those of a [query](./query): a MongoDB-style selector over a collection, sort keys and a
window, limited to the caller's scopes and to `limits.rowsPerQuery` rows (500 unless you set it). For a
scoped caller the budget counts the rows the host reads, and the answer says `capped: true` when the
budget ran out before the window was full. Records stored [encrypted](./encryption) are never served.
A `$regex` from the wire is refused with 400 unless you allow it: `query: { regex: 'safe' }` takes
patterns without nested quantifiers, quantified alternations, backreferences or lookarounds and with one
unbounded quantifier at most, matched over the first 1 000 characters of a value, and `query: { regex: true }` takes
any, which you should reserve for peers you trust, since a pattern runs on the host's event loop. For
live results, dial over Server-Sent Events instead and keep a replica ([WebSocket](./replication-websocket)
covers the transports).

## Serve only some procedures

`allow` decides which procedures a unit serves. A read-only mirror takes no pushes, a write-only sink
serves no feed, and each can be a unit of its own on the same router. A unit keeps to itself what it grants and who
is there: a peer of the mirror sees no [presence](./presence) of the peers of the main unit.

<<< @/examples/server.mjs#mirror

A push to a unit without `push` is refused with 403 `READ_ONLY`, and a feed or a snapshot from a unit
without them with 403 `NOT_SERVED`. `allow.blob` controls how [attachments](./attachments) are served:
by default only to a peer that names a live record in its scopes holding the bytes.

## Apply a policy to every procedure

Some rules belong to the whole router, not to sync: a rate limit per session across every unit, an
audit of who called what. Write them as a wrpc `onRequest` hook, and give the unit a `meta` object the
hook reads as `context.procedure.meta`.

<<< @/examples/server.mjs#hook

The hook runs before access checks and the handler, on every transport the router serves, with a
window per procedure, so `hello` and `changes` keep their own budgets. Count by the user, or by the
address where nobody signed in, and never by `context.client`: over plain HTTP every request is a client
of its own, and a socket empties its count by reconnecting. Behind a proxy the address is the proxy's.
The counts are one process's. A push refused with 429 reaches the dialer as an error with that code; it
keeps its cursor and pushes the rest later. The `Server`'s
own options (`maxCalls`, `maxSubscriptions`, `maxBatch`, `maxMessage`) bound the wire below all of this.

## Ask peers to prove their key

With the [signing plugin](./signing), a node's id is its public key. `unit({ prove: true })` (the
default when the host runs `sync: { signatures: 'require' }`) hands every peer a random challenge at
hello and refuses everything else with 403 `UNPROVEN` until the peer signs it. A dialing syncom node
answers the challenge by itself; you only turn it on. Without it a node id is what the node says it is, held to the
user who first greeted as it ([Know the user behind a node](./replication-server#know-the-user-behind-a-node)).

## Host from a browser

Nothing in hosting is Node.js-only. A browser tab can host its unit on a wrpc `PeerHost` over a WebRTC
data channel, and the other tabs or devices dial it as they would dial a server. [WebRTC
P2P](./replication-webrtc) shows the setup.

## Limitations

- **The host should run your peers' plugins.** An op of a kind the host has no plugin for (a text
  field on a core-only host) is still logged and relayed, so the host carries it between peers, but
  its own copy of that field stays empty, and a dialer that runs more kinds than the host will not
  bootstrap from it (`ALX_ERR_KINDS_MISMATCH`).
- **A refusal is one server's.** If a client dials two servers and one refuses what the other accepted, the client
  undoes the write and the second server keeps it. Give both the same rule.
- **Rules are per op and per record, not per field of a query.** There is no field that exists only
  on the server. Keep server-only data in records of a scope that clients are not granted, or in
  [local documents](./local), which never replicate.
- **Writes come in as ops.** There is no REST endpoint that writes: a client that wants to write keeps
  a database and syncs. Thin clients read.
- **CORS, TLS and sessions are wrpc's.** Configure them on the wrpc `Server`; use `wss://` in
  production so tokens do not travel in clear.

[`SyncManager` and `unit()`](../reference/api#syncmanager) list every option; the procedures and their
refusal codes are in [Wire format](../reference/wire#the-procedures).

## Coming from RxDB

RxServer adds an endpoint per collection to a server you start separately; syncom mounts one unit per
database on a router you already have, and the same unit serves replication, thin-client reads and
attachments. RxDB's auth handler maps to wrpc's `auth`, its query modifier to [scopes](./partial-sync),
its change validator to `authorizeWrite`, and its REST query endpoint to `syncom/query`. Both refuse
`$regex` from clients by default. RxServer can hide server-only fields from clients; syncom has no
field-level equivalent. The syncom server code is part of the MIT package.

<FromRxdb page="rx-server" :rows="['serverProduct', 'serverRuntime', 'endpoints', 'remoteQuery', 'authn', 'writeRules', 'limits']" />
