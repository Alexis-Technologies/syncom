# src/sync/CLAUDE.md — Replication

The dialing side and the host: scopes, the feed's cursor, failed pages, reconnects, the registry. The rules of the core — the op model, the write paths, own keys, the log — are in [src/CLAUDE.md](../CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/sync/sync.js          @alexify/syncom/sync — the sync plugin: `open(ctx)` after the replay hands the core its SyncManager
src/sync/manager.js       SyncManager — the dialing side; `unit()` delegates to hosting.js, a blob's bytes to blobs/transfers.js
src/sync/registry.js      NodeRegistry — the dialed nodes on disk (remote/<url>.json), saves coalesced per node — no requires
src/sync/hosting.js       createUnit — the hosting side: hello/greet, push, snapshot, the two feeds (changes, sharedChanges), the presence event and the unit itself; the rules and the reads below,
                          `blob` and `blobPut` in blobs/host.js
src/sync/rules.js         what the procedures stand on: a refusal on the wire (coded, refuse, refuseCall), the refusals told (announceRefused, refuseOps), the unit's options (normalizeAllow,
                          normalizeLimits, unitDirect), the push limits (limit), the scopes a read covers (grant), what a peer's key is to sign (challengeOf) — requires hooks.js, scope.js, grants.js,
                          blobs/response.js and argument-errors.js only
src/sync/rights.js        what a user may have here, `unit({ scopes })` asked at hello and again: allowedTo (the function's answer as a list, 403, or 503 UNDECIDED), grantedOf (of what the node
                          asked), isDue/renew/touch, settleRights (what a feed does before a page goes) — requires rules.js, scope.js, grants.js, shape.js and sleep.js only
src/sync/sessions.js      what a host keeps for a greeted peer and for how long: stateOf (what a hello leaves), Session (revoke, replace, end, close), enter (a hello taken: the watch of who said it,
                          the rooms), peerOf (the peer of a call: greeted by whoever calls, its rights due asked again, proven under `prove`: checkProven), claimNode, endOf, prove, handPresence —
                          requires rules.js, rights.js, protocol.js, grants.js, symbols.js and argument-errors.js only
src/sync/nodes.js         NodeBindings — whose a node is (`nodes/<hash>`): ownerOf, claim, release, adopt (another hub's row, merged) — requires rows.js, shape.js only
src/sync/revocations.js   Revocations — what was taken back from a node (`revoked/<hash>`): of, hold (at once, here), save — requires rows.js, shape.js only
src/sync/rows.js          NodeRows — a row a node in a kv namespace, read from the medium, changed by one at a time — requires engine.js, symbols.js, crypto/digest.js only
src/sync/reads.js         the thin client's reads: query/count (normalizeQuery, the $regex gate regexRefusal, cursorOf, the scoped walk walkScoped, greeted for a hello carried by the call) — requires
                          rules.js, sessions.js, safe-regex.js, scope.js, shape.js, symbols.js and argument-errors.js only
src/sync/chunks.js        bytes over a link's stream — a snapshot page's, a blob's: streams (a host's client that carries binary streams); pump (a read written a chunk at a time, each when the
                          transport took the one before; pumpLater, a tick on) and drain (a stream handed on as it comes) for a blob neither end holds; sendAll and collect for bytes held whole — no
                          requires
src/sync/blobs/           a blob's bytes between two nodes — host.js, transfers.js, uploads.js, direct.js: a zone, its own CLAUDE.md
src/sync/protocol.js      PROTOCOL, DEFAULT_PAGE_SIZE, scopedVector, schemaOf, kindsOf, proveMessage, untoldOf, refusedFor — what both halves of the sync protocol agree on — requires scope.js,
                          grants.js, vector.js only
src/sync/wire.js          packOps / unpackOps and the type codes — the ops as they cross between peers; the core's ops.js re-exports them — no requires
src/sync/link.js          isSyncLink — the link contract check; the root barrel and the wrpc adapter take it from here — no requires
src/sync/outbound.js      outbound(log, { exclude, vector, scopes, own }) — the ops a receiver lacks, the first retained seq per own stream; a push and a branch merge both pick with it — requires
                          scope.js, vector.js only
src/sync/shared-log.js    isSharedLog — the shared-log contract (wrpc BrokerLog shape: append/read/parseId); the root barrel exports it — no requires
src/sync/shared.js        SharedHub — the hubs' shared log (`sync.sharedLog`): the relay (what this hub accepts → the topic, a batch an entry), the consumer (the topic and the inbox → applyRemote; a
                          read-only hub shadows the vector), the marker a snapshot is positioned at, a read-only hub's forwarded push, what its pages named (expect/expects) and the bytes a follower
                          kept (landed → the inbox); normalizeShared, parseEntry — requires wire.js, protocol.js, shared-log.js, vector.js, shape.js, scope.js, errors.js, hooks.js, random.js,
                          symbols.js, sleep.js only
```

## Rules

- **Scopes are enforced by the host.** `unit().push` drops an op that declares a scope not granted before `applyRemote`
  (`refused` event, `syncom.ops.rejected{scope}`: a stream the peer may not write here); `snapshot`/`changes` serve
  `grant(asked, granted)` — no list asked is the grant; an empty list asks for no scope, whatever the grant: the global
  records alone (a peer that asked for no scope, or whose last scope a revoke took, asks with an empty list and stays
  subscribed; 403 `SCOPES` only where named scopes none of which is granted, and an empty list was once refused so,
  which left such a peer terminal) — a page for every scope reads no record's scope, and a scope function that throws on
  a record leaves that record out of the page (`snapshot.skipped`, `reason: 'scope'`), never the page. The scope an op
  declares is the peer's word: `push` also passes the grant as `bound`, and `applyRemote` refuses an op whose RECORD —
  before the op and after it, as this node's `sync.scope` reads it — is outside it (`outOfScope`): logged and relayed as
  a withheld scrub (`refuse` in src/apply.js, as a rule's refusal is — the header alone, applied nowhere, a purge
  included), so its stream goes on, and named in the answer's `refused` with `reason: 'scope'` and NO record — it is one
  the pusher may not read; the dialer reports it (`ALX_ERR_WRITE_REFUSED`) and undoes nothing. Relaying it with its
  payload would hand the write to every peer of the declared scope. So the declared scope must be one the record is in,
  from a peer granted `'*'` too (`strayOf`, `saysItsScope`): what the op leaves reads as it, or — for an op that moves
  the record nowhere — the log has the record there before (`wasIn`). Never plain equality: an edit made while somebody
  else moved the record would be refused at the nodes that heard of the move and taken at the others, and a counter
  parted for good (the seeded test of counters across scopes). Such a refusal carries the record where the pusher may
  read it, and the dialer undoes the op by it. A node without a scope function mints everything global: a scoped host
  refuses its hello (400 `UNSCOPED`, `greet`) unless it only pulls (`pushesBarred`). A local op takes the scope of the
  record as it leaves it (`scopeData` in `src/commit.js`, re-read after validation), never of a `set`'s delta alone.
  `applyRemote`'s `scopes` option only gates `advance` adoption (the next rule).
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
- **A refusal says what the wire carries, and the dialer reads no more.** `coded` (src/sync/rules.js) puts the check in
  `details.check`; any other field of the error stays on the host. A 403 has wrpc's `details.reason: 'forbidden'` beside
  it: without the word a client that renews its credential on a refusal (bearerAuth) renews a good one at every refused
  scope. A decision of the dialer's on a refusal reads `error.details?.check`, never `error.reason`.
- **A gap is an `error`, never a log line.** Its ops are gone for the receiver — the cursor moves on — so `#gapped`
  tells `ALX_ERR_GAP` once a stream and a hello: the dialer of its feed, and of a push only for a stream this log cannot
  give the host the next op of (`#beyond`; the rest the next push by the vector carries). A hub tells its topic's
  (`ALX_ERR_SHARED_LOG_FAILED` `gap`), once a stream and a start.
- **`via` is a descriptor, never the link.** `peer.ref` (`{ url, node }`, `node` filled by hello) is what `change`,
  `apply` and the apply hooks get on the dialing side; the host's is `state.ref` (`url` null). `#fanOut` compares
  `peer.ref === via`. Never hand the peer object, the link or the wrpc client out of `SyncManager`: they carry the
  credential and the socket.
- **A failed page is a break in the stream.** `#receive` runs pages one after another per peer (`peer.inbound`),
  numbered by `peer.feed`; a rejection goes to `#pageFailed`, which closes the feed (pages of the old feed are dropped),
  reports `ALX_ERR_PAGE_FAILED` with the saved cursor, and resubscribes from it — `ALX_ERR_STUCK` after
  `MAX_PAGE_RETRIES`. Never move `node.cursor` past a page that did not land, and never catch inside `#receive` to "keep
  going". A peer the host refused for good — a 403 on the feed or the bootstrap, a handshake loop, a stuck feed, a kinds
  mismatch — is `terminal` (`#terminal`): not waited for by the awaits (`#peerOf` answers null, as for a failed dial,
  and `#settle()` runs so a waiter is told) until a hello succeeds again; a dial that fails settles the waiters too.
- **A hosted feed's cursor moves to a real entry, never to `lastEventId`.** `changes` in `src/sync/hosting.js` reads
  through `OpLog.read`, whose `last` is the seq of the last entry examined (in scope or not); when a wake brings nothing
  for the peer, the cursor moves there without a page. `lastEventId` is `next - 1` and runs ahead of the entries while
  an append is in flight — a feed that jumped there lost the batch in flight (it was tried). The one empty page a feed
  sends is the IDLE page — `{ ops: [], eventId, idle: true }`, labelled with that cursor (`<epoch>.0` when nothing was
  read), once per lull, before the wait — which is the dialer's `caughtUp` (`awaitInSync`); a feed over a shared log
  sends it after `IDLE_AFTER` ms of nothing. A page that failed on the dialer bumps `peer.feed` at once (`#pageFailed`),
  stuck or not, so an idle page queued behind it never moves the cursor past it.
- **The shared log is a bus, never a second log.** Several writers host over it alone (`unit()` without one is
  ALX_ERR_MANY_WRITERS `hosting`: a slot's log is one instance's writes). What a hub appends to the topic
  (src/sync/shared.js) is what its own log already holds — every op it accepted, per `#fanOut`, except what came FROM
  the topic (`via.shared`) — and what it applies from the topic goes through `applyRemote` like a push (`via`/`peer` the
  appending hub, `bound` the inbox entry's scopes; `adoptFrom` as the rule of a word above says). The topic's ids are
  the positions a client resumes by, so a hub over a shared log answers `epoch: shared:<topic>` at hello, serves
  `changes` from the topic alone (one page per entry, labelled with the entry's id — never split: a resume would skip
  the rest; through `SharedHub.read()`: the consumer's one read of the log serves every feed from the ring of the
  entries it passed last, `RING`, woken as it passes — a feed whose cursor is behind the ring, ahead of the consumer or
  on a stopped hub reads the log its own way until an entry the ring holds comes by), tells a subscription with no
  cursor to bootstrap, and positions a snapshot's first page at a marker it appended (`mark()`: the tick's batch flushed
  first and the marker chained behind every append, refused `behind` while the relay is) and its consumer PASSED — the
  consumer applies every entry before the marker first, so nothing lands between the pages and the cursor — with the
  vector its reads reflect (`#relayed`: moved by every op offered, never `log.vector`, whose reserved positions are not
  on any page; `vector()` answers it at hello too). A read-only hub (`storage.readOnly`: a follower, a lost lease)
  applies nothing and relays nothing: it shadows the vector from the topic read whole (`vector()`), answers it at hello,
  verifies a push as a writer would (the seam's `checkOps`: forged and unsigned ops stop there, counted and announced),
  holds it to the shadow AND to what it forwarded before (`#forwarded`, by stream key, `FORWARD_TTL`) and forwards the
  page to the inbox — the shadow moves on topic entries alone (`#shadowAdvance`, which lets a hold go as it passes it),
  never on a forward, so a writer's refusal is never acked for good — serves no snapshot (403 `READ_ONLY`: the shadow
  runs ahead of its engine, a page could lack what the vector claims; a fresh client bootstraps from a hub that writes)
  and stops reading the inbox (the next writer takes it from the saved cursor, which only a writer saves). The writer
  rules the inbox as it rules a push — `#apply` passes the manager's `authorizeWrite` (`sync.authorizeWrite`, every
  unit's default) as `authorize`, a refusal — the rule's, or a record out of the client's scopes — logged as a withheld
  scrub and relayed — tells each kind of refusal (`refused`, `via: 'inbox'`), and names what it did not take at all (not
  in its vector after the apply: a gap, an equivocation, forged) in a `dropped` topic entry (`#judged`), which a
  follower reads to let its holds go (`#release`). The relay's WATERMARK (`#appendedSeq`, saved as `appended`) is the
  last log position every op at or below which is in the topic: every op is offered with its position (the `change`
  event's `seq`), a batch that landed covers its positions (`#cover`), an op read from the topic covers its own, and the
  watermark moves only over a contiguous run of them (`#advance`) — never to `lastEventId`, which runs ahead of ops
  still landing (a batch that failed behind one that landed was lost that way). A failure is told once and recovered
  from (`ALX_ERR_SHARED_LOG_FAILED`, `reason`): the relay falls `behind` and re-appends `log.since(watermark)` — every
  start does the same, so a stop with ops waiting loses none — and moves the watermark to the last of them (`#reached`;
  duplicates in the topic are every consumer's to drop); a watermark the log compacted past is told once (`lost`) and
  moved to the floor, what the log retains going to the topic; `stop()` waits `stopWait` for an append in flight, then
  lets go of it; a cursor gone reads from the oldest; a hole the log yields (`value: null` — a number whose entry never
  came) is told (`hole`) and passed, `stats().holes` counting; an entry the engine refuses (the medium down, a lease
  late, the log's group refused) is tried again, backed off to `MAX_BACKOFF`, told once per run (`apply`,
  `stats().retrying`), until it lands, and one a rule refuses (`ALX_ERR_HOOK_FAILED`, a `TypeError`) three times leaves
  its topic `stuck` — never skipped, a skipped entry is a gap for good. A writer trims the inbox past its cursor every
  `INBOX_TRIM_EVERY` entries passed (`log.trimBefore`, where the log has it): what it landed is no one else's to read,
  and a second writer over the same inbox reads what it missed from the topic. The loops begin a turn after `start()`
  (setImmediate), so a listener attached right after the open hears the first read's failure. A read's 410/400 means the
  position is not the log's — the codes wrpc's brokers and `mongoSharedLog` answer; a log of another shape must answer
  them too. `relayOf({ node, log, kv })` appends ANOTHER slot's tail — a slot no instance holds — under its node and
  moves its watermark (src/database.js `#relaySlot`, the maintenance leader's), on this hub's chain. Under several
  writers (`writers: 'many'`, `#isMany`) every hub writes, and what another instance appended is in the records they
  share: the topic is SHADOWED as a read-only hub's is, never applied, no inbox is read, and `vector()` answers this
  hub's relayed vector joined with the shadow. A pipeline there follows the topic through the hub (`manager[TOPIC]()` →
  the storage's seam `topic()`): `turns(after, signal)` is `#feed`, an entry as its id, its appender and the sids its
  ops name (a null position reads from the oldest entry; one the log no longer has is `gone`), `ts` its newest op's
  stamp, and `cursor` what the consumer passed last. The cursors and the watermark are saved once a second at most
  (`SAVE_EVERY`) and at a stop: once an entry, every instance wrote at every write of any.
- **A rule never withholds an op; it scrubs it.** `beforeSend` on the dialer (`#outgoing`, a copy of the op) and
  `authorizeWrite` on the host (`refused` in src/apply.js, before `beforeApply`; the manager's rule —
  `sync.authorizeWrite` — is every unit's unless it names its own, and the writer's over the inbox) both end in
  `withholdOp` (src/header.js): the header with `scrubbed: true` and `withheld: true` (slot 20 `2`) goes on — logged
  skipped and scrubbed, relayed, applied nowhere, a PURGE INCLUDED, where a purge's own scrub (slot 20 `1`) still purges
  where it lands — so no stream has a gap and a refused purge purges nothing behind the host. The host names what it
  refused in the push's answer (`refused`) and hands over the records (`records`, `recordsOf` in src/bootstrap.js: as
  the page left them, never one outside the grant), and the dialer UNDOES its own (`#refused` → the seam's `undo`,
  src/remake.js): the op withheld in its log, the record the host's with what this log has past the host's vector over
  it. Never by an op: an `inc` of the other sign, text typed anew are applied at the host too, over a record that never
  had what they take back — 26 of 50 cases parted for good, and after a refused `set()` every text stood twice on every
  node. A purge refused stands: what it took is gone. EVERY feed is told (`refusedUpTo`; over a shared log an entry of
  the topic, `tellRefused`, a writer's of an inbox page among them): the log's entry says when it was undone
  (`undone: [at, reason]`, with whose push it was where this node refused it: an answer is lost with its link), and the
  word goes with the page that passes the op, never behind anything past `at`. A node that had the header alone makes
  the record again too: one handed to it before may have held the op. A record goes with `seen`, the ops that are in it:
  gone by the peer's vector, one older than the feed had come lost what the feed brought since. Undone one at a time
  (`#undoRefused`), behind the writes under way (`#drained`), and judged by `tests/sync.undo.test.js`'s seeded walk:
  every one of these was a node parted for good, found by it. A sealed record at the host is skipped before the rule is
  asked: it has no meta to try an op over. A `beforeSend` rules a hosted page too (`manager.sendable(ops, ref)` in
  `changes` and `sharedChanges`), never a snapshot page or a query row (records: the scopes'). An op flagged `scrubbed`
  that carries a payload is scrubbed before it is logged (`applyOne`): the flag is the peer's word, the payload goes all
  the same.
- **A host may ask for proof of the key before anything else.** `prove`: a `require` host (or `unit({ prove: true })`)
  hands a `challenge` at hello and refuses push, blobPut, snapshot, changes, query, count and blob (403 `UNPROVEN`)
  until `syncom/prove` carries its signature under the peer's key — `[1, 'prove', challenge, host, node]`, both ids
  bound in — which the dialer answers before it pushes (`#prove`; no signing plugin: `ALX_ERR_UNPROVEN` reported,
  nothing pushed), begun before the peer counts as greeted and with the push and the upload chains held behind it
  (`#proveFirst`): an op that landed right after hello went to the host first and was refused; the rooms are joined and
  the presence handed at the proof, not at hello (`joinRooms`, `state.keep`), and an unproven presence update is
  `PRESENCE_UNPROVEN`.
- **A revoke is the manager's, durable and shared.** `sync.revoke(node, scopes)` lives on the manager, never on the unit
  (a function on the unit would be a procedure on the wire): the sessions a unit greeted are the manager's Map by node,
  a session going with its client's `close` (`sync.sessions()` lists them); a revoke narrows their grant at the call,
  leaves the rooms, ends the grant's `standing` and tells the client through `server.sendTo`. It resolves once the
  node's row is on the medium (src/sync/revocations.js), read at every hello with what this process took back since
  (`hold`: a hello that read the row before it was written; a write that failed). A row that does not read is 503, never
  "nothing was taken", and never an empty grant: the dialer would forget its records for a bad sector of the host's. Of
  a grant of everything the rest is left, `['*', '@a']` (src/grants.js, which takes such a list apart: `lessOf`,
  `isException`): never ask a list for `includes('*')` where `isEverything` is meant. A writer over a shared log appends
  `{ v, node, revoke }` to the topic, every hub folds it (`adoptRevocation`: never appended again, `via: 'shared'`). The
  dialer narrows its registry entry — of `'*'` its `granted` — reports `ALX_ERR_REVOKED` of what it had, runs `onRevoke`
  or forgets those records (`storage.forget`: the file, the row and the deferred slot gone — a flush after would lay the
  record back — and the log's entries scrubbed and skipped in the same turn of the queue; never an op, the host would
  refuse it) and subscribes again (a feed's end never takes a newer handle off the peer).
- **Who the caller is, is the transport's; what the user may have, the unit's `scopes`** (src/sync/rights.js). syncom
  keeps no token, no session and no expiry: it reads `context.principal`. The answer is a right as of when it was given:
  past `revalidate`, or once wrpc looked at the user anew or the application said so (`touch`; `reauthorize`, which a
  hello still being answered hears by the count in `rights`: no session is there to be picked), it is asked again BEFORE
  the next thing is taken or sent — `peerOf` at every door, `settleRights` as the last await before a feed's `yield`, a
  hook awaited in between or not — and a page waits while the answer is on its way too (`isDue`: `asking`). A function
  that THROWS takes nothing away and lets nothing through (503 `UNDECIDED`, the feed's position unmoved): never treat it
  as no, or a database down for a minute has every client forget its records. An answer narrows a session, never widens
  it: a feed that took a scope up halfway would begin its streams in the middle — the next hello grants more, and the
  dialer bootstraps (`#granted`). `principal` is a live object (under wrpc the session's own state): its `id` is what is
  kept of it, and it never crosses the wire.
- **A node id is what its caller says, until it is somebody's** (src/sync/nodes.js). Under `nodes: 'bind'` the first
  user greeting as it has it, read from the MEDIUM at every hello and made under the node's own lock where several
  instances write: a copy in memory gave one node to a user an instance. Under `prove` it is bound at the PROOF: bound
  at hello, whoever named a phone first had it. A read that carries its hello, and a hub that cannot write, ask and
  never bind. Between the hubs of a shared log WHOLE ROWS travel and merge (`mergeRows`), never "bound" and "released"
  as acts: an instance behind in the topic would lay Ann's old binding over Eve's, made since, for as long as it lagged.
- **What another node made is not a user's node to push** (`ownOps`): refused as forged, never logged, not as a withheld
  scrub — its header would stand at a seq of a stream it does not own, and the real op of that seq be an equivocation
  for good. A host says so at hello (`relays: false`) and the dialer keeps them (`#unrelayed` tells it, or a hub that
  dials another as a user would lose its clients' work in silence). `unit({ relays })` is the way for a hub.
- **An op's author is held to its user last** (`isMisattributed`, src/apply.js): after the scope and the rule, over the
  shared log's inbox by the name the hub that knows the user sent along.
- **A dialer asks for what it was registered with and lives by what it was granted** (`scopesOf`:
  `node.granted ?? node.scopes`): pushes, reads and retention go by the grant, the hello asks for the rest again. What
  it had and has no more is lost as a revoke's is (`#lose`), but on its first hello: what it wrote before is its own.
- **What a hello is given lasts as long as the scope, the identity and the hello it was given for**
  (src/sync/sessions.js). The rooms are joined through wrpc's `context.join` and the state watched through
  `context.watch`: `client.join` is for good, and a user signed out went on hearing the room. The transport's holds are
  taken FIRST — it may refuse them (429) — and the hello before stands until they are. ONE hello stands on a connection:
  the next ends the feeds of the one before, of the same node too (`replace`) — its session is off the manager's Map,
  and a feed left to it was sent the scopes a `revoke` took back. A feed lasts by its subscription's signal and its
  grant's (`standing`, `lastingBy`): a new way for a grant to end aborts `standing`, and wakes no other feed. `close` is
  heard once, so a socket gone while a hello is answered makes no session (`watchSocket`). At the identity's end the
  rooms joined through the context are the transport's to leave (`followsRooms`): left here first, the peer is never
  told (`rooms-left`), and keeps the states it knows. A feed of a hello that is over throws 428 (`isOver`), never
  returns: a feed that ends quietly is one the dialer does not open again. A state goes with its scope unless the node
  is in the room by another session; `gone` is a host's word alone.
- **`query` and `count` are a thin client's door, never a write's.** `query`/`count` are opt-in
  (`unit({ query: true | { regex } })`), read through `storage[CURSOR]` as it is — never a sealed record, which is the
  key holder's (SEC-7) — refuse a `$regex` from the wire unless the unit takes them (`regexRefusal`: 400 `REGEX`;
  `'safe'` runs `safeRegex` of src/query/safe-regex.js over every pattern, down every branch), and for a scoped peer
  walk the cursor (`walkScoped`: `stream` by `SCOPED_BATCH`, the catalog's row asked once more, the scope function per
  row) until the window is full or `limits.rowsPerQuery` rows were READ — `capped` in the answer where the budget ended
  it; a peer granted everything is answered `rowsPerQuery` rows at most; `Infinity` is kept as such in
  `normalizeLimits`, never deleted — a thin client's door, never a write's. Over a stateless transport (plain HTTP: one
  request, one wrpc client) no hello can come first, so a read may carry one — `args.hello`, met as a hello is (`meet`
  with `keep` false, `greeted`), its state handed to that read and NEVER laid on the client: it was, until the read was
  done, and a feed subscribed on the connection meanwhile lived on it for good, with no session a revoke reaches and no
  rights asked again. So the connection's next push or subscription is 428, no room joined, no presence handed — and a
  host without `query` mounts no such procedure (wrpc answers Not Found, never `QUERY_DISABLED`).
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
  `#fanOut`) or on `sync()`, backed off by a timestamp. Every push goes through `#serializePush` — never call
  `#sendPages` from a new place.
- **The `error` event lays `url` on the error it hands on — the one field set after an error is made.** A refusal comes
  as the link delivered it, its numeric `code` the host's (docs/reference/events.md), so the manager cannot make it anew
  with the field; a value that takes no field (a string, `undefined`, a frozen error) is wrapped instead
  (`ALX_ERR_SYNC_FAILED`, the value its `cause`: `#told` in src/sync/manager.js) — `Object.assign` threw on it once.
