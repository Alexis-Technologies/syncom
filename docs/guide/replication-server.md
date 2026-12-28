---
title: syncom server replication
description: Replicate with another syncom node acting as the server. Mount its sync unit on a wrpc router, sign its users in, set write rules, and let any node host.
---

# syncom server replication

Choose this when the other end of your replication is a syncom node you run: a server in the cloud, a
desktop app on the office network, or a process next to your API. The server is an ordinary syncom
database that also mounts its sync unit on a [wrpc](https://wrpc.vercel.app) router. There is no separate
server product and no replication endpoint to write: the unit already speaks the protocol, holds every
record, enforces [scopes](./partial-sync) and write rules, and relays between the nodes that dial it.
[The sync engine](./replication) explains what travels between the nodes; this page sets it up.

<div class="sc-steps">

### Install wrpc next to syncom

syncom has no network code of its own. Both the server and the clients use wrpc, version 4.2 or later:

```bash
npm install @alexify/syncom @alexify/wrpc
```

### Host the server node

Open a database, mount `db.sync.unit()` under `syncom` on a wrpc router, and listen. `/all` has the plugins a server
needs; over the core they are `sync` and `host`, and a client registers `sync` alone:

<<< @/examples/replication-server.mjs#host

`sessions` and `auth` are wrpc's: each device presents the token of a session, and a call without one is refused.
`authorizeWrite` is the server's rule on what a node may write. Both are covered below.

### Dial it from a client

A client opens its database with a `connect` function that turns a registry entry into a link, and
registers the server once:

<<< @/examples/replication-server.mjs#dial

The registry is saved with the database, so the check before `addNode()` keeps a restart from registering
the server twice (that would reject with `ALX_ERR_NODE_EXISTS`). After a restart the client dials the server
again by itself and resumes from where it stopped.

### Write on either side

<<< @/examples/replication-server.mjs#both-ways

Writes flow both ways: the client pushes its own, and the server's feed brings everything that lands on
the server, whoever wrote it.

</div>

## Decide who may connect

Two questions come before any record moves, and each has its place. Who is calling, and may they call at all,
is wrpc's: its [authentication](https://wrpc.vercel.app/guide/auth) reads the session or the JWT a device
presents and checks it at every call, not only at the first. A caller it does not know gets a `401` on its
`error` event and receives nothing:

<<< @/examples/replication-server.mjs#refused

When the user signs out, or the token runs out and is not renewed, the node's feed ends and nothing written
afterwards reaches it. Use `wss://` in production, so tokens and data are encrypted on the way.

Which records the user may have is syncom's: the unit's `scopes(principal, hello)` answers with a list, and is
asked again while the node stays connected. [Partial sync](./partial-sync#let-the-host-decide-what-a-user-may-have)
shows it. A server whose records have no scopes, like this one, gives every signed-in user everything.

If your wrpc server already has an `auth: { authorize }` function that reads a call's arguments, take the sync unit
out of it. It would judge a whole hello by one scope, and a user who lost one team of three would lose the
connection. Leave "may this user sync at all" to `preAuthorize`, and the rest to `scopes`:

```js
const router = defineRouter({ syncom: { ...db.sync.unit({ scopes }), auth: { authorize: false } } });
```

## Know the user behind a node

A node's id is only what the node says it is. On a server that signs its users in, syncom holds it to the user: the
first user a node greets the server as has that node, and another user who greets as it is refused with
`NODE_CLAIMED`. Nobody can write in the name of a colleague's phone, nor lock its owner out.

<<< @/examples/replication-server-users.mjs#users

Two more things follow from it, with nothing to configure. A user's node pushes its own ops alone, so it cannot hand
the server something "another node wrote". And an op that names its author (`actor`) has to name the signed-in user;
any other is refused, and the writer is told with `reason: 'actor'`. The server compares it with the principal's `id`.
Pass `unit({ actor: (principal) => principal.email })` if your ops name something else, or `actor: false` to leave
authors alone.

The same check speaks up when a second user signs in on a device that holds the first one's database:

<<< @/examples/replication-server-users.mjs#claimed

Open one database, and one connection, per account, as wrpc's
[Accounts and tenants](https://wrpc.vercel.app/guide/accounts) describes; two people on one laptop then never meet in
one database. If the device really changes hands, database included, release the node:

<<< @/examples/replication-server-users.mjs#release

`unit({ nodes })` chooses how the server decides whose a node is:

| `nodes` | Whose a node is |
| --- | --- |
| `'bind'` (default) | The first user's who greets as it. Every server over the database sees the same answer, and so does every hub of a [shared log](./server-scaling#serve-every-hub-from-one-log) |
| `'prove'` | Whoever holds its key. With the [signing](./signing) plugin a node's id is its public key, and each node signs a challenge with it before the server takes or hands it anything |
| `'app'` | Yours to decide, in `scopes(principal, hello)`: `hello.node` is the id |

A user has as many nodes as they greet as: a browser whose data was cleared is a new one. To stop one account from
filling your database, say how many with `unit({ limits: { nodesPerUser: 256 } })`; the next hello is refused with 429
until you release one.

`prove: true` adds the key to `'bind'` as well, and is on by itself under `sync: { signatures: 'require' }`. None of
this applies where nobody signs in: a server with no `auth` knows no user, and takes a node at its word.

## Put a hub between your users and the center

An office, a region or a shop can have a hub of its own: the browsers sign in to the hub, and the hub dials the
center. Each server checks what it knows. The hub knows the users, so it decides what each may read and write. The
center knows the hub alone, which signs in as a service:

<<< @/examples/replication-server-users.mjs#center

`relays` is what lets the hub pass on what its users wrote. A node the center does not name there may push its own
ops only; a hub left out of the list keeps its users' work and reports `ALX_ERR_NOT_RELAYED`. The center trusts a
relay with what it says of others, the names in `actor` among them, so name only hubs you run, and turn on `prove`:
an id alone would let anyone claim to be one.

## Decide what a node may write

`authorizeWrite({ op, peer, current, after })` is asked about every op a node pushes, with the record as
the server holds it (`current`) and as the op would leave it (`after`). Return `false` and the server
refuses the op without leaving a hole in the node's stream: it logs and relays the op with no payload, and
names it in its answer. The client reports `ALX_ERR_WRITE_REFUSED` and brings the record back to what the server
holds:

<<< @/examples/replication-server.mjs#write-rule

Pass the rule as `createDatabase({ sync: { authorizeWrite } })` to apply it to every unit of the database.
A rule that throws fails the whole push, and the client offers it again. `peer.principal` is the signed-in user
behind the node, as wrpc knows it, and `op.actor` the author the op names, which the server has held to that user.

## Let any node host

Hosting is not reserved for servers. A node can dial one host and serve others at the same time: here an
office desktop dials the cloud server and hosts the phones on the local network, which never reach the
server themselves:

<<< @/examples/replication-server-relay.mjs#relay

<<< @/examples/replication-server-relay.mjs#relayed

A node passes on what it receives to its other links, so ops travel across any chain or mesh of nodes. A
node that already has an op drops it, so an op reaches each node once per link at most, and never loops.
Several servers that dial each other form a mesh the same way; [Scaling](./server-scaling) covers that and
the shared log that lets clients move between servers.

## Watch the host

<<< @/examples/replication-server.mjs#hello-event

On the hosting side, `hello` fires when a node is admitted, `refused` when a push carried ops the server
would not take (out of the node's scopes, refused by `authorizeWrite`, or with a bad signature), and
`hosted()` lists the nodes with a live feed. The events of the dialing side, such as `peer` and `sync`, are
the client's ([Sync engine](./replication#watch-replication)).

## Survive a restart

<<< @/examples/replication-server.mjs#restart

Both sides resume after a restart. The client's registry, its position in the server's feed and what the
server has acknowledged are saved with its database. The server's log keeps the identity of its history,
so a returning client continues from its saved position instead of starting over, as long as the server's
log still covers it; past that it gets a snapshot ([Sync engine](./replication#add-a-node-later-or-come-back-after-a-long-time)).

## Options that matter

The unit takes the rest of its options as `db.sync.unit({ … })`:

| Option | What it is for |
| --- | --- |
| `limits` | Per-node push limits: `opsPerPush` (10 000 by default), `bytesPerPush` and `opsPerSecond`. A page over a limit is refused with 413 or 429; the client marks the server `behind` and pushes the rest later |
| `allow` | Which procedures this unit serves: `{ push: false }` makes a read-only mirror, `{ changes: false, snapshot: false }` a write-only sink |
| `nodes`, `actor`, `relays`, `prove` | Whose a node is, whose name an op may carry, and who may hand over the ops of others ([above](#know-the-user-behind-a-node)) |
| `revalidate` | How old an answer of `scopes` may be before it is asked again (60 000 ms) |
| `query` | Serve one-off queries to [thin clients over HTTP](./replication-websocket#read-from-a-script-over-http) |
| `pageSize`, `pageBytes` | Records per snapshot page and ops per feed page (500), and the size above which a snapshot page is sent inline instead of streamed (4 MiB) |
| `presence` | How the unit relays [presence](./presence) |
| `meta` | Copied onto every procedure, for a wrpc `onRequest` hook (a rate limit per session, an audit) |

Every option, default and refusal code is in the [API reference](../reference/api#syncmanager), and the
procedures themselves in the [wire format](../reference/wire#the-procedures).

## Limitations

- **Run the server with the plugins the clients use.** A server opened without a field kind (such as
  text) still relays those ops, but its snapshots lack those fields, so a client that uses the kind does
  not bootstrap from it. Open the server from `@alexify/syncom/all`, or with the same `plugins` as the
  clients.
- **The server holds every record it serves.** It is a full node, with its own storage and log; choose
  its [storage](./storage) for the size of the whole data set.
- **One position per server.** A client's position in the feed belongs to one server's log. Behind a load
  balancer, keep each client on one server, or give the servers a shared log
  ([NATS and brokers](./replication-nats)).

## Coming from RxDB

RxDB's server replication talks to an RxServer, a separate server that exposes a collection's
replication endpoints, and reports problems on streams such as `unauthorized$` and `outdatedClient$`. In
syncom the server is another syncom node, the same code as the client, and the same refusals arrive as
codes on the client's `error` event: 401 for a caller nobody knows, 403 for one who may have nothing, 400 for a client of another
protocol version. RxServer's change validator corresponds to `authorizeWrite`, and its query modifier to
[scopes](./partial-sync).

<FromRxdb page="replication-server" :rows="['serverProduct', 'topology', 'relay', 'authn', 'writeRules', 'limits']" />
