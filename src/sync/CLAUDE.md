# src/sync/CLAUDE.md — Replication

The dialing side, and what it agrees on with the hosting one: the feed's cursor, failed pages, reconnects, the registry. The hosting side is a plugin of its own, [src/host/CLAUDE.md](../host/CLAUDE.md), and the hubs of a shared log another, [src/hubs/CLAUDE.md](../hubs/CLAUDE.md). The rules of the core — the op model, the write paths, own keys, the log — are in [src/CLAUDE.md](../CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/sync/sync.js          @alexify/syncom/sync — the sync plugin: `open(ctx)` after the replay hands the core its SyncManager, made with the halves the modules registered beside it bring (`host[HOST]`, `hubs[HUBS]`)
src/sync/manager.js       SyncManager — the dialing side; `unit()`, `revoke()` and the rest of a host delegate to what the host plugin made of it (`manager[HOST]`, src/host/hosting.js), a blob's bytes to blobs/transfers.js
src/sync/halves.js        HOST, HUBS — how the hosting side and the hubs, plugins that require nothing of each other, are found — no requires
src/sync/undoing.js       Undoing — what a host refused of this node's log taken back, one at a time; writeRefused, its error — requires shape.js, symbols.js and errors.js only
src/sync/registry.js      NodeRegistry — the dialed nodes on disk (remote/<url>.json), saves coalesced per node — no requires
src/sync/chunks.js        bytes over a link's stream — a snapshot page's, a blob's: streams (a host's client that carries binary streams); pump (a read written a chunk at a time, each when the
                          transport took the one before; pumpLater, a tick on) and drain (a stream handed on as it comes) for a blob neither end holds; sendAll and collect for bytes held whole — no
                          requires
src/sync/blobs/           a blob's bytes between two nodes — named.js, transfers.js, uploads.js, direct.js: a zone, its own CLAUDE.md
src/sync/protocol.js      PROTOCOL, DEFAULT_PAGE_SIZE, scopedVector, schemaOf, kindsOf, proveMessage, untoldOf, refusedFor — what both halves of the sync protocol agree on — requires scope.js,
                          grants.js, vector.js only
src/sync/wire.js          packOps / unpackOps and the type codes — the ops as they cross between peers — no requires
src/sync/link.js          isSyncLink — the link contract check; the root barrel and the wrpc adapter take it from here — no requires
src/sync/outbound.js      outbound(log, { exclude, vector, scopes, own }) — the ops a receiver lacks, the first retained seq per own stream; a push and a branch merge both pick with it — requires
                          scope.js, vector.js only
```

## Rules

- **A dialer requires nothing of a host.** `/sync` weighs what a client that dials carries: the hosting side
  (src/host/) and the hubs (src/hubs/) are plugins of their own, found by `HOST` and `HUBS` (src/sync/halves.js) among the
  storage's modules as the manager is made, never required from here — tests/package/blocks.test.js walks the requires
  and names the way by which one got back in. What both halves need is a module of this folder (protocol.js, wire.js,
  chunks.js, blobs/named.js), never the host's. A method of a host on a manager made without it is ALX_ERR_PLUGIN_MISSING
  (`#hosting`), and an option only a host reads (`sync.authorizeWrite`, `sync.sharedLog`) is refused at the open.
- **A peer is told of its own scopes alone.** The vector at `hello`, both ways, and beside a snapshot goes through
  `scopedVector` (src/sync/protocol.js): the global streams, the scopes granted, and the caller's own streams of EVERY
  scope — `#rewind` and `proofOf` stand on those. Whole, it named every tenant of a hub to a client of one, and was 646
  KB at 4 000 scopes. Never answer `storage.vector` as it is.
- **What a node joined as state is numbered by source and scope, and its word for it is its own.** `opKey`
  (src/vector.js) gives a `merge` the stream `origin@~@from@scope`: a peer is never sent its own state back nor a scope
  it does not take, and in ONE stream for them all every such op was a hole — a client of one scope behind a hub that
  had bootstrapped, or had a dump merged into it, refused what followed as gaps and was left with next to nothing. So a
  stream is withheld whole or sent whole (`outbound`); never filter ops INSIDE one. The `advance` grants only where
  `op.origin === adoptFrom` (never loosen it: a peer whose word moved a vector could have any node's later ops dropped
  as duplicates), by ONE rule, `takenOf` (src/word.js: a page's, a snapshot's, a forwarding hub's, a shadow's — the copy
  that forgot the scopes held another client's ops back), and `vouch` (src/apply.js) says it again as this node's own,
  of what it took, RIGHT BEHIND the host's in the log — the source's next op may be the next of the same page. Relayed
  as it came it said nothing to the node after, and two nodes from a bootstrap every later op was lost. A word is an op
  A SCOPE (`sayingOf`), in the stream of that scope's merges: whoever holds it holds the state it speaks of. It grants
  WHENEVER its origin is the one read, a DUPLICATE too (`admit`): relayed by another node first, or read for fewer
  scopes, it was logged granting nothing, and never granted again. A host that names a pusher only now has the pusher's
  word in its vector and is never offered it, so `#sayAgain` (the manager) sends the same op once a stream and a hello —
  never a new one, which would cover ops this log let go of and the host never had. A word is taken on PROOF, a stream
  at a time: the header and signature of an op of it at the seq named or past it (`proofOf`, src/header.js), in the op's
  `proofs` and on a snapshot's first page; one that does not check refuses its stream, none does under `'require'`
  (`ALX_ERR_WORD_UNPROVEN`). Said again by everybody who took it, an unproven word silenced a writer at every node
  behind one host that lied. The proofs stay with the speaker (`hear` takes them off a word handed on), and
  src/proofs.js keeps those of the streams the log holds no op of. `adoptFrom` is the host a feed is read from; over a
  shared log the hub that appended the entry (`#apply`, a page's `by`: the hubs are one host between them, and
  `#relayed`, a snapshot's vector, moves with a hub's own word); on a push only a session the unit names in `relays` and
  that proved its key (`isRelay`; an inbox entry's `relay` carries it to the writer).
- **A joined state never goes to a receiver that has it** (`coveredBy`, src/sync/outbound.js): every stream of it in the
  peer's scopes ends in a word the receiver's vector covers. Told by the VECTOR alone, never by who the state came from:
  a client that joined one hub of a shared log and reconnected to another handed it the whole state, and the hub handed
  that to every client — 80 000 merges for 20 clients of 200 records. A list of the hubs' ids would not do: a shared
  log's `epoch` is its topic's name, the same in two clusters, and the second would never be given the state. Such a
  stream is as good as acked (this log's retention waits for none of it), and one the receiver was sent a part of is
  sent to its end. `#fanOut` keeps silent on it until a word says more than the host has; the push then is by the
  vector, the stream from its start.
- **A gap is an `error`, never a log line.** Its ops are gone for the receiver — the cursor moves on — so `#gapped`
  tells `ALX_ERR_GAP` once a stream and a hello: the dialer of its feed, and of a push only for a stream this log cannot
  give the host the next op of (`#beyond`; the rest the next push by the vector carries). A hub tells its topic's
  (`ALX_ERR_SHARED_LOG_FAILED` `gap`), once a stream and a start.
- **`via` is a descriptor, never the link.** `peer.ref` (`{ url, node }`, `node` filled by hello) is what `change`,
  `apply` and the apply hooks get on the dialing side; the host's is `state.ref` (`url` null). `#fanOut` compares
  `peer.ref === via`. Never hand the peer object, the link or the wrpc client out of `SyncManager`: they carry the
  credential and the socket.
- **What a node lost goes once nothing of it can come, and what it has to fetch is remembered until it is fetched.**
  `#lose` runs behind a cut feed (`#cutFeed`: the pages waiting are of the grant before) and behind what had begun to
  land (`#hasLanded`: `peer.inbound`, a bootstrap): it brought the records back after they were forgotten. What a
  hello's answer or a revoke changes runs one at a time for a NODE (`#inTurn`), never for a peer: the connection before
  was still forgetting what this one had fetched. A bootstrap a hello asks for (a scope granted again, a rewound node)
  is `node.unjoined` in the registry until `#join` went through: the grant is saved at the hello, so a link that dropped
  before left the next one nothing to tell by. Scopes alone (a list, `#joinedBy`) are fetched alone, without the global
  records, and the cursor stays: ten nodes of 5 000 records fetched 50 010 for one record of a scope more. What the feed
  brings of them from there on is a duplicate as far as the pages went, since their streams' vector is adopted with them;
  the global streams' never is, their records being on no page. The host never serves less than a dialer names in silence: a scope its
  hello granted and its user may have no more is 428 (`scopesFor`), or a right lost and had again within a handshake
  left a hole no hello tells of. tests/sync.walk.test.js finds such things: extend it with whatever new may happen to a
  session.
- **A failed page is a break in the stream.** `#receive` runs pages one after another per peer (`peer.inbound`),
  numbered by `peer.feed`; a rejection goes to `#pageFailed`, which closes the feed (pages of the old feed are dropped),
  reports `ALX_ERR_PAGE_FAILED` with the saved cursor, and resubscribes from it — `ALX_ERR_STUCK` after
  `MAX_PAGE_RETRIES`. Never move `node.cursor` past a page that did not land, and never catch inside `#receive` to "keep
  going". A peer the host refused for good — a 403 on the feed or the bootstrap, a handshake loop, a stuck feed, a kinds
  mismatch — is `terminal` (`#terminal`): not waited for by the awaits (`#peerOf` answers null, as for a failed dial,
  and `#settle()` runs so a waiter is told) until a hello succeeds again; a dial that fails settles the waiters too.
- **The hubs of a shared log are a zone of their own.** The relay, the consumer, the read-only hub and what they say to
  each other: src/hubs/, the rules in [src/hubs/CLAUDE.md](../hubs/CLAUDE.md) — never repeated here.
- **A rule never withholds an op; it scrubs it.** `beforeSend` on the dialer (`#outgoing`, a copy of the op) and
  `authorizeWrite` on the host (`refused` in src/apply.js, before `beforeApply`; the manager's rule —
  `sync.authorizeWrite` — is every unit's unless it names its own, and the writer's over the inbox) both end in
  `withholdOp` (src/header.js): the header with `scrubbed: true` and `withheld: true` (slot 20 `2`) goes on — logged
  skipped and scrubbed, relayed, applied nowhere, a PURGE INCLUDED, where a purge's own scrub (slot 20 `1`) still purges
  where it lands — so no stream has a gap and a refused purge purges nothing behind the host. The host names what it
  refused in the push's answer (`refused`) and hands over the records (`records`, within `pageBytes`, the rest by the
  feed; none of a unit that serves no reads; `recordsOf` in src/bootstrap.js: as the page left them, never one outside
  the grant), and the dialer UNDOES its own (`#refused` → the seam's `undo`, src/remake.js): the op withheld in its log,
  the record the host's with what this log has past the host's vector over it. Never by an op: an `inc` of the other
  sign, text typed anew are applied at the host too, over a record that never had what they take back — 26 of 50 cases
  parted for good, and after a refused `set()` every text stood twice on every node. A purge refused stands: what it
  took is gone. EVERY feed is told (`refusedUpTo`; over a shared log an entry of the topic, `tellRefused`, a writer's of
  an inbox page among them): the log's entry says when it was undone (`undone: [at, reason]`, with whose push it was
  where this node refused it: an answer is lost with its link), and the word goes with the page that passes the op,
  never behind anything past `at`. A node that had the header alone makes the record again too: one handed to it before
  may have held the op. A record goes with `seen`, the ops that are in it: gone by the peer's vector, one older than the
  feed had come lost what the feed brought since. Undone one at a time (src/sync/undoing.js), behind the writes under
  way (`#drained`), and judged by `tests/sync.undo.test.js`'s seeded walk: every one of these was a node parted for
  good, found by it. A sealed record at the host is skipped before the rule is asked: it has no meta to try an op over.
  A `beforeSend` rules a hosted page too (`manager.sendable(ops, ref)` in `changes` and `sharedChanges`), never a
  snapshot page or a query row (records: the scopes'). An op flagged `scrubbed` that carries a payload is scrubbed
  before it is logged (`applyOne`): the flag is the peer's word, the payload goes all the same.
- **A dialer asks for what it was registered with and lives by what it was granted** (`scopesOf`:
  `node.granted ?? node.scopes`): pushes, reads and retention go by the grant, the hello asks for the rest again. What
  it had and has no more is lost as a revoke's is (`#lose`), but on its first hello: what it wrote before is its own.
- **A blob's bytes are a zone of their own.** `blob` and `blobPut` on the host, the uploads and the fetches on the
  dialer, the queue on disk, a URL in place of the bytes: the code is src/sync/blobs/ and the rules are
  [src/sync/blobs/CLAUDE.md](./blobs/CLAUDE.md) — never repeated here. What the manager keeps is the peer
  (`peer.sending`, `peer.uploading`, `peer.uploads`, `peer.deferred`, `peer.direct`), the three public doors as
  delegates (`fetchBlob`, `fetchBytes`, `blobLink`) and `adoptBlob`.
- **Reconnect and backoff belong to the link, the feed over a new connection to the manager.** `close` UNSUBSCRIBES
  (`peer.subscription`), never only forgets: a link restores what it holds as the connection comes back, and a client
  with `retry` asks a refused one again, so the host served the old feed beside the one the manager opens behind the
  hello — one more at every reconnect, each op sent once a feed. `reconnect` runs `hello` + `push` and subscribes from
  the saved cursor. A 428 ("say hello first": a host that forgot this node on a connection that stands) triggers a fresh
  handshake, at most `MAX_REHELLOS` in a row — heard by the feed, or by a push where the link only pushes
  (`#isForgotten`). A 401 is `terminal` whichever call heard it. A feed closed by a refusal is opened by `sync(url)`
  alone (`#isUnheard`), an explicit call. Do not add a reconnect loop or a timer to syncom: a failed push marks the peer
  `behind` and `#recover` pushes from the vector at the next sign of life on the link (a page in `#receive`, an op in
  `#fanOut`) or on `sync()`, backed off by a timestamp. What the outbox holds as the link goes down is let go of
  (`#scheduleFlush`): the next hello pushes it by the vector, and kept it was pending for good. Every push goes
  through `#serializePush` — never call `#sendPages` from a new place.
- **The `error` event lays `url` on the error it hands on — the one field set after an error is made.** A refusal comes
  as the link delivered it, its numeric `code` the host's (docs/reference/events.md), so the manager cannot make it anew
  with the field; a value that takes no field (a string, `undefined`, a frozen error) is wrapped instead
  (`ALX_ERR_SYNC_FAILED`, the value its `cause`: `#told` in src/sync/manager.js) — `Object.assign` threw on it once.
