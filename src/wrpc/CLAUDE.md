# src/wrpc/CLAUDE.md — The wrpc adapter

WebRTC and wrpc are wrpc's, injected. The rules of the core — the op model, the write paths, own keys, the log — are in [src/CLAUDE.md](../CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/wrpc/wrpc.js          the @alexify/syncom/wrpc subpath
```

## Rules

- **WebRTC is wrpc's.** There is no transport code in `src/` and must not
  be: a `PeerLink.remote` is a `WrpcClient`, `createWrpcLink(link.remote)`
  takes it, and `unit()` mounts on a `PeerHost`. The integration test runs
  over `tests/utils/fake-channel.js` (a fake data-channel pair) at the
  raw-channel level; a full `WrpcPeer` needs an RTC adapter and is checked
  by hand. Anything WebRTC-shaped that seems missing belongs in wrpc.
- **Which transport is the caller's to say.** The adapter takes a client however it was dialed: over a WebSocket, SSE, a
  data channel, a worker's port, or whichever of a list connected. Since wrpc 5 a transport is a class the caller
  imports (`ClientSseTransport` of `/sse`), so nothing here names one, and no page pays for one it does not use.
- **The engine knows one name of a unit, `syncom`; the adapter knows the other.** A host says its events and names its
  rooms under the name it is mounted by, so `on('syncom/revoke')` listens to `client.api[unit]`, and `rooms-left` — the
  client's word, of every unit it reached — is told with this unit's rooms alone, under `syncom:` (`roomsOf`). Listened
  for under the engine's name, a renamed unit was deaf: no presence, no scope taken back.
- **Streams are wrpc's.** The link's `stream(id)` and `createStream(name, size)` are the client's `getStream` and
  `createStream`, handed over as they are: a WrpcReadable the engine iterates (a snapshot page, a blob), a
  WrpcWritable it writes a blob's bytes into with the writable's own `writeAll` (src/sync/chunks.js `sendAll`:
  `writeAll`, `end`, `closed`), which takes wrpc 3.1 or later. Chunking, pacing, the frames and the stop are wrpc's:
  `writeAll` writes 64 KiB at a time as the transport takes it (its WebRTC framing splits a chunk further by itself;
  3.1 holds a writer back on every carrier — a WebSocket's client by what the socket holds unsent, one that cannot
  be paused by the limit its receiver says — where 2.x let a whole upload sit in a socket's buffer),
  and a reader that lets go — `readable.terminate()` — stops its writer across the wire. Nothing here buffers,
  encodes, re-frames or keeps a stop of its own, and bytes never go as base64 where wrpc carries a stream.
- **A call's options go to wrpc as they are.** The link's `call(method, args, options)` hands `options` to
  `client.call`: the call that names an upload's stream passes `{ timeout }` the longest a timer holds
  (src/sync/blobs/transfers.js `#streamUp`), since it is answered only once the host kept the last byte and the
  client's `callTimeout` (7 s) once failed every upload longer than that. Dropping the third argument brings it back.
- **What syncom asks again itself is never the client's to retry** (`retry: false`: `push`, `blob`, `blobPut`, `bye`, and every
  call of `createSharedChannel`). Under `retry: { attempts: Infinity }`, which every recipe sets, a push refused 503 was
  asked for ever with nobody told, and a follower's write went to the next leader word for word — without the `retry`
  flag that makes it refuse one its predecessor may have landed — and an `inc` counted twice. A hello, a feed and a
  snapshot are the client's: syncom asks none of them again by itself.
- **A client the application owns is closed by the application** (`keepOpen`, of the link and of the channel). A link's
  `close()` is an `enableNode(url, false)`, a channel's is every call that failed (`#dropChannel`, src/shared/shared.js):
  over a client shared with the application's own calls, one write past its timeout ended all of them. What the end of
  the connection told the host, the engine says instead: `syncom/bye` (`#sayBye`, src/sync/manager.js), never in
  `close()` here — the link does not know the node, and the goodbye waits for a hello on its way.
- **A call that never left is told so.** `createSharedChannel`'s `call` reads wrpc's own word for it — the 503
  whose `cause` is the transport's `ClosedError` (`isUnsent`: the packet refused at once; wrpc 3.1) — and hands the
  error on with `sent: false`, which a shared database's follower reads as "nothing reached the leader": a write made
  after the leader's socket had closed was otherwise ALX_ERR_LEADER_LOST with `maybeApplied`. A 503 without that
  cause (a call cut by a connection that closed under it) says nothing, and may have landed.
- **wrpc is injected, never required.** Nothing under `src/` may
  `require('@alexify/wrpc')`; `scripts/size.js` fails on any bare import in a
  browser bundle anyway. `src/wrpc/wrpc.js` duck-types the client it is handed, and
  `unit()` (`src/host/unit.js`) builds plain `{ access, handler }` objects that
  `defineRouter` accepts without wrpc's `procedure()`. The `tracked` shape it emits is
  `Symbol.for('wrpc.tracked')` — part of wrpc's frozen wire protocol.
