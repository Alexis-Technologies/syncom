---
title: WebSocket
description: Replicate over wrpc on a WebSocket. Dial with createWrpcLink, let wrpc reconnect and resume, fall back to Server-Sent Events, and read from scripts over HTTP.
---

# WebSocket

[wrpc](https://wrpc.vercel.app) is the transport syncom is built to run on: WebSocket RPC with
subscriptions that resume, reconnection with backoff, rooms and binary streams, everything the sync
protocol leaves to the link. Use it for every node that dials a server, in Node.js and in the browser.
syncom never imports wrpc: the adapter in `@alexify/syncom/wrpc` takes a `WrpcClient` you create, so
syncom keeps zero dependencies and you choose the wrpc version.

<div class="sc-steps">

### Install both packages

```bash
npm install @alexify/syncom @alexify/wrpc
```

### Mount the unit on a wrpc server

The server is a syncom node with its unit on a wrpc router ([syncom server replication](./replication-server)
covers authorization and write rules). One wrpc `Server` serves the WebSocket, Server-Sent Events and plain
HTTP on the same port:

<<< @/examples/replication-websocket.mjs#host

### Dial it with a wrpc client

Give the database a `connect` function that opens a `WrpcClient` for the node's url and wraps it with
`createWrpcLink()`:

<<< @/examples/replication-websocket.mjs#link

`connect` is called once per registered node, and again whenever the node is enabled after being
disabled, so every dial gets a fresh client. When the link closes (`removeNode()`, `enableNode(url, false)`
or `sync.stop()`), the client is closed with it.

If your app calls its own procedures through the same client, keep the client yours: hand `connect` that one client
with `createWrpcLink(client, { keepOpen: true })`, and close it when the app is done. A connection carries one node, so a
second database needs a client of its own; over a shared one its hello is refused with 409 `CONNECTION_TAKEN`. To give
every tab of a page the connection of one worker, see [SharedWorker](./storage-shared-worker#share-one-connection-with-the-tabs).

</div>

## Let wrpc reconnect and resume

Reconnecting is the client's job, not syncom's. When the connection drops, the wrpc client dials again with
backoff. Once it is back, syncom does what a transport cannot know: it says hello again, pushes what the node
wrote meanwhile, and opens the feed from the position it saved. Here the server restarts for a deploy while the laptop keeps writing:

<<< @/examples/replication-websocket.mjs#restart

The laptop's offline write reached the server, and its feed resumed from its saved position without a
snapshot. Keep wrpc's `reconnect` and `heartbeat` on (they are by default) for every client you hand to
syncom; tune `reconnect: { minDelay, maxDelay }` for how fast clients come back, and `callTimeout` for how
long one call may take. An attachment's upload is the exception: its call lasts as long as its bytes move, however
long that is, and wrpc's `streamIdleTimeout` ends a stream that stands still.

## Go on after a server that refuses for a while

A connection that drops is one kind of outage. The other is a server that stands and answers `503`: its session
store is down for a minute, or it cannot tell what your user may sync. wrpc asks such a call again only if you
tell it to, so give every client you hand to syncom `retry: { attempts: Infinity }`, as the example above does. The
hello, the feed and the snapshot are then asked again with a growing pause until the server answers.

Without `retry` the first `503` ends the feed. The `error` event tells you, `sync.peers()` shows the peer with
`subscribed: false`, and nothing opens the feed again until the next reconnect. Open it yourself with
`sync.sync(url)`: it says hello, pushes, and subscribes from the saved position.

You need no care for the calls syncom repeats on its own. A push goes out again from the log, and an attachment's
bytes from their queue, so `createWrpcLink()` keeps both out of the client's `retry`. A server that takes no push
is reported at once, not asked for ever.

## Sign in again

A credential belongs to the client: `headers` or `bearerAuth` of wrpc, never `addNode()`. When the server ends the
user's session, wrpc renews the credential if it can, and syncom greets the server again as the same user. If it
cannot, the `401` reaches the `error` event, the peer is `terminal` in `sync.peers()`, and `awaitInSync()` stops
waiting for it. Your node keeps working and keeps its writes. Once the user has signed in on the client again, call
`sync.sync(url)` to go on where it stopped.

## Fall back to Server-Sent Events

Some proxies and networks block WebSockets. Give the client a list of transports, and wrpc tries them in order until
one connects. Server-Sent Events are the one to put after the WebSocket: they read the server's events over a plain
HTTP stream and send calls as POST requests, and syncom works over them unchanged:

<<< @/examples/replication-websocket.mjs#sse

There is nothing to configure on the server: its `/events` endpoint is on by default (`sse: false` on the
`Server` turns it off). SSE carries text only, so a snapshot that would arrive as a binary stream over a
WebSocket arrives as JSON pages instead; reconnects resume the same way.

wrpc goes through the list for the first connection only. Once a client was connected, it retries the transport it is
on for as long as it takes, because `reconnect.retries` is unlimited by default. A laptop that moves from an open
network to one that blocks WebSockets therefore needs a new dial: `enableNode(url, false)` and then
`enableNode(url, true)` make a fresh client, which starts at the top of the list. With a finite `retries` wrpc moves on
by itself, but behind the last transport it gives up and says `reconnect-failed`, and only the browser's `online` event
or `client.open()` starts it again. Keep the default unless your app handles that.

## Read from a script over HTTP

A script, a server-rendered page or a cron job may need to read the board without keeping a database of
its own. Turn on `query` in the server's unit (the host step above does) and call `syncom/query` and
`syncom/count` over plain HTTP:

<<< @/examples/replication-websocket.mjs#thin

Over plain HTTP each request is a client of its own, so the call carries its hello, and the server admits
the caller as it would admit a node (its user, scopes, revocations) and keeps nothing of it. The query
is a [Mango query](./query) over one collection, with `order` and `limit`, and returns at most
`limits.rowsPerQuery` rows (500 by default). A `$regex` from the wire is refused unless the unit allows it
with `query: { regex: 'safe' }`. A thin client has no live results: ask again, or dial over SSE and read
from a real database.

## Use it in the browser

The adapter has no Node.js code, so the same imports work in a bundle; dial `wss://` from the page and
let the database store its data in [OPFS](./storage-opfs) or [IndexedDB](./storage-indexeddb). A browser
node can host as well, over a WebRTC link to another browser ([WebRTC](./replication-webrtc)).

Your page downloads what it imports. wrpc's main entry is a client over a WebSocket or plain HTTP, and the rest are
imports of their own: `/sse` for the fallback above, `/webrtc` for links between browsers, `/worker` for a shared
connection, `/telemetry` for spans and metrics. A transport is a class you hand to `transport`, so one you never
import is not in the bundle. wrpc's guide lists [what each adds](https://wrpc.vercel.app/guide/browser#what-a-page-adds).

## Send large attachments over it

An [attachment](./attachments)'s bytes cross as a wrpc binary stream, and wrpc paces it: the sender writes a chunk
only when the transport has taken the one before. From wrpc 3.1 that holds on every transport. A WebSocket client
waits while its socket holds more than `ws.highWaterMark` unsent (1 MiB), and on a connection that cannot be paused,
such as uWebSockets.js, a WebRTC data channel or a worker port, the receiver tells the sender how far it may go.
Both ends need 3.1 for it. A peer on an older wrpc is not held back: its upload waits whole in its own socket's
buffer, or a server that cannot pause the connection refuses it with `413`.

Four options of the wrpc `Server` bound these streams, and syncom sets none of them:

| wrpc option | Default | What it bounds |
| --- | --- | --- |
| `maxStreamBuffer` | 64 MiB | The unread bytes of every stream on one connection |
| `streamIdleTimeout` | 30 s | How long a stream may go unread, or its reader take nothing of what waits, before it fails with `408` |
| `streamHoldTimeout` | 5 min | How long a stream may stand at one limit before its sender stops it with `408` |
| `maxOutboundStreams` | 256 | The streams one end may have open towards the other; one more is `429` |

A server reads an upload only as fast as it stores it, so a slow store slows the device down instead of filling
the server's memory. If the store stands still while the device is held back, for longer than `streamIdleTimeout`,
wrpc ends the stream with `408`. That is no refusal of the file: the server answers that the stream stalled, the
device reports `ALX_ERR_BLOB_UPLOAD_FAILED` with `retry: true`, and it sends the bytes again with its next push.
Raise `streamIdleTimeout` on a server whose store may stand for longer than 30 seconds.

## What the adapter does

`createWrpcLink(client)` maps the [link contract](./sync-protocol) onto the client: calls go to
`client.call('syncom/…')`, the feed is a wrpc subscription that wrpc resumes from its last event id, a
streamed snapshot page is read from `client.getStream()`, and the link's `open`, `close` and `reconnect`
events are the client's own. On the server, every greeted node joins the wrpc room `syncom:<scope>` for each of
its scopes, so `server.rooms.count('syncom:*')` counts the nodes that take every scope.

A server can mount several databases, each as a unit of its own name. Dial one with
`createWrpcLink(client, { unit: 'archive' })`. Its rooms are then `archive:<scope>`, and its nodes see the presence
of its own nodes and nobody else's.

Two wrpc features need nothing from syncom. Make one value with `createTelemetry()` from `@alexify/wrpc/telemetry`,
give it to the wrpc `Server`, the `WrpcClient` and `createDatabase()` as `telemetry`, and a write, its push and the
apply on the server become one [trace](./telemetry). Turn on wrpc's per-message compression to shrink replication traffic. syncom does
not need a wrpc codec: ops already travel as compact positional arrays.

## Limitations

- **wrpc is a separate install.** syncom does not pull it in; keep it at 5.0 or later on both ends. An
  attachment's bytes are written with wrpc's `writeAll`, which paces the sender, and a host that refuses an upload
  stops the sender through it.
- **Plain HTTP cannot replicate.** A client dialed with an `http://` url and no `transport` speaks plain HTTP, which has
  no subscriptions, so it serves only the thin client's reads. For a node that replicates, use a `ws://` url, or name
  `ClientSseTransport`.
- **Timeouts are wrpc's.** syncom adds no timer of its own around a call; set `callTimeout` on the client. The
  call an attachment's bytes go up with passes a deadline of its own, the longest a timer holds: it is answered
  once the host kept the last byte, and a large file takes longer than 7 s.

## Coming from RxDB

RxDB's WebSocket plugin starts a server from an RxDB database and replicates with it collection by
collection, with no authentication, as a server-to-server tool. In syncom the WebSocket is wrpc's: one
connection carries every collection, reconnecting and resuming are the transport's, the same server also
answers SSE and plain HTTP and knows who its users are, and the node behind it holds each of them to
scopes and write rules, so it is meant for clients as much as for servers.

<FromRxdb page="replication-websocket" :rows="['websocket', 'http', 'reconnect', 'resume', 'remoteQuery', 'customTransport']" />
