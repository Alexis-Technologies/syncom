# src/sync/CLAUDE.md — Replication

The dialing side and the host: scopes, the feed's cursor, failed pages, reconnects, the registry. The rules of the core — the op model, the write paths, own keys, the log — are in [src/CLAUDE.md](../CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/sync/sync.js          @alexify/syncom/sync — the sync plugin: `open(ctx)` after the replay hands the core its SyncManager
src/sync/manager.js       SyncManager — the dialing side; `unit()` delegates to hosting.js, a blob's bytes to blobs/transfers.js
src/sync/undoing.js       Undoing — what a host refused of this node's log taken back, one at a time; writeRefused, its error — requires shape.js, symbols.js and errors.js only
src/sync/registry.js      NodeRegistry — the dialed nodes on disk (remote/<url>.json), saves coalesced per node — no requires
src/sync/hosting.js       createUnit — the hosting side: hello/greet, push, snapshot, the feed of its own log (changes), the presence event and the unit itself; the rules and the reads below,
                          `blob` and `blobPut` in blobs/host.js, the feed over a shared log in hubs/feed.js
src/sync/options.js       normalizeUnit — what `unit()` is given, checked and defaulted: the names it knows, allow, limits (normalizeLimits), direct, presence, relays — requires protocol.js, reads.js,
                          shape.js, scope.js, symbols.js, blobs/response.js and argument-errors.js only
src/sync/rules.js         what the procedures stand on: a refusal on the wire (coded, refuse, refuseCall), the refusals told (announceRefused, refuseOps), the push limits (limit), the scopes a read
                          covers (grant), what a peer's key is to sign (challengeOf) — requires hooks.js, scope.js and grants.js only
src/sync/hosted.js        HostedNodes — the nodes greeted here, over every unit: sessions, hellos under way, bindings, revocations; revoke, unrevoke, reauthorize, release, tables, adopt… — requires
                          nodes.js, revocations.js, rights.js, scope.js, shape.js, hooks.js and errors.js only
src/sync/rights.js        what a user may have here, `unit({ scopes })` asked at hello and again: allowedTo (the function's answer as a list, 403, or 503 UNDECIDED), grantedOf (of what the node
                          asked), isDue/renew/touch, settleRights (what a feed does before a page goes) — requires rules.js, scope.js, grants.js, shape.js, sleep.js and telemetry/writer.js only
src/sync/sessions.js      what a host keeps for a greeted peer and for how long: stateOf (what a hello leaves), Session (revoke, unrevoke, widen, replace, end, close), enter (a hello taken: the watch
                          of who said it, the rooms), peerOf (the peer of a call: greeted by whoever calls, its rights due asked again, proven under `prove`: checkProven), checkStanding (the last look before what was read goes), claimNode, scopesFor, endOf,
                          prove, handPresence — requires rules.js, rights.js, protocol.js, grants.js, scope.js, hooks.js, symbols.js and argument-errors.js only
src/sync/nodes.js         NodeBindings — whose a node is (`nodes/<hash>`): ownerOf, claim, release, adopt (another hub's row, merged) — requires rows.js, shape.js only
src/sync/revocations.js   Revocations — what was taken back from a node and given back (`revoked/<hash>`), a mark a scope and a hub: of, hold (at once, here), save, giveBack, adopt (another hub's,
                          merged); isMark — requires rows.js, scope.js, shape.js only
src/sync/rows.js          NodeRows — a row a node in a kv namespace, read from the medium, changed by one at a time — requires engine.js, symbols.js, crypto/digest.js only
src/sync/reads.js         the thin client's reads: query/count (normalizeQuery, the $regex gate regexRefusal, cursorOf, the scoped walk walkScoped, greeted for a hello carried by the call) — requires
                          rules.js, sessions.js, safe-regex.js, scope.js, shape.js, symbols.js and argument-errors.js only
src/sync/chunks.js        bytes over a link's stream — a snapshot page's, a blob's: streams (a host's client that carries binary streams); pump (a read written a chunk at a time, each when the
                          transport took the one before; pumpLater, a tick on) and drain (a stream handed on as it comes) for a blob neither end holds; sendAll and collect for bytes held whole — no
                          requires
src/sync/hubs/            the hubs over one shared log — shared.js, entry.js, feed.js, shared-log.js, words.js: a zone, its own CLAUDE.md
src/sync/blobs/           a blob's bytes between two nodes — host.js, transfers.js, uploads.js, direct.js: a zone, its own CLAUDE.md
src/sync/protocol.js      PROTOCOL, DEFAULT_PAGE_SIZE, scopedVector, schemaOf, kindsOf, proveMessage, untoldOf, refusedFor — what both halves of the sync protocol agree on — requires scope.js,
                          grants.js, vector.js only
src/sync/wire.js          packOps / unpackOps and the type codes — the ops as they cross between peers — no requires
src/sync/link.js          isSyncLink — the link contract check; the root barrel and the wrpc adapter take it from here — no requires
src/sync/outbound.js      outbound(log, { exclude, vector, scopes, own }) — the ops a receiver lacks, the first retained seq per own stream; a push and a branch merge both pick with it — requires
                          scope.js, vector.js only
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
- **A hosted feed's cursor moves to a real entry, never to `lastEventId`.** `changes` in `src/sync/hosting.js` reads
  through `OpLog.read`, whose `last` is the seq of the last entry examined (in scope or not); when a wake brings nothing
  for the peer, the cursor moves there without a page. `lastEventId` is `next - 1` and runs ahead of the entries while
  an append is in flight — a feed that jumped there lost the batch in flight (it was tried). The one empty page a feed
  sends is the IDLE page — `{ ops: [], eventId, idle: true }`, labelled with that cursor (`<epoch>.0` when nothing was
  read), once per lull, before the wait — which is the dialer's `caughtUp` (`awaitInSync`); a feed over a shared log
  sends it after `IDLE_AFTER` ms of nothing. A page that failed on the dialer bumps `peer.feed` at once (`#pageFailed`),
  stuck or not, so an idle page queued behind it never moves the cursor past it.
- **The hubs of a shared log are a zone of their own.** The relay, the consumer, the read-only hub and what they say to
  each other: src/sync/hubs/, the rules in [src/sync/hubs/CLAUDE.md](./hubs/CLAUDE.md) — never repeated here.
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
- **A host may ask for proof of the key before anything else.** `prove`: a `require` host (or `unit({ prove: true })`)
  hands a `challenge` at hello and refuses push, blobPut, snapshot, changes, query, count and blob (403 `UNPROVEN`)
  until `syncom/prove` carries its signature under the peer's key — `[1, 'prove', challenge, host, node]`, both ids
  bound in — which the dialer answers before it pushes (`#prove`; no signing plugin: `ALX_ERR_UNPROVEN` reported,
  nothing pushed), begun before the peer counts as greeted and with the push and the upload chains held behind it
  (`#proveFirst`): an op that landed right after hello went to the host first and was refused; the rooms are joined and
  the presence handed at the proof, not at hello (`joinRooms`, `handPresence`), and an unproven presence update is
  `PRESENCE_UNPROVEN`.
- **A revoke is the manager's, durable and shared.** `sync.revoke(node, scopes)` lives on the manager, never on the unit
  (a function on the unit would be a procedure on the wire): the sessions a unit greeted are the manager's Map by node,
  a session going with its client's `close` (`sync.sessions()` lists them); a revoke narrows their grant at the call,
  leaves the rooms, ends the grant's `standing` and tells the client through `server.sendTo`. It resolves once the
  node's row is on the medium (src/sync/revocations.js), read at every hello with what this process took back since
  (`hold`: a hello that read the row before it was written; a write that failed). A row that does not read is 503, never
  "nothing was taken", and never an empty grant: the dialer would forget its records for a bad sector of the host's. Of
  a grant of everything the rest is left, `['*', '@a']` (src/grants.js, which takes such a list apart: `lessOf`,
  `isException`): never ask a list for `includes('*')` where `isEverything` is meant; of `'*'` nothing is, by whatever
  name it was granted. A writer over a shared log appends the node's marks, `{ v, node, revoked }`, and every hub folds
  them (`adoptRevocation`: never appended again, `via: 'shared'`). The dialer keeps what is left as `granted` — its
  `scopes` stay what it was registered with: a node that asked for a scope no more could not be given it back — reports
  `ALX_ERR_REVOKED` of what it had, runs `onRevoke` or forgets those records (`storage.forget`: the file, the row and
  the deferred slot gone — a flush after would lay the record back — and the log's entries scrubbed and skipped in the
  same turn of the queue; never an op, the host would refuse it) and subscribes again (a feed's end never takes a newer
  handle off the peer).
- **A hello is findable until its session is.** What a host says of a node while its hello is answered — a revoke, an
  unrevoke, a word that rights changed, a binding another hub made — finds the hello by `host.greetings` alone (`isStale`:
  the user is asked about again; `isMoved`: what is kept here of the node is read again), and `meet` (hosting.js) awaits
  nothing between its last look at the two and `enter`: `land` is synchronous for a hello. An `await` put in between lost
  a revoke whose promise had resolved, 150 of 2 000 with fifty hellos at once, and the session read on. A read that
  carries its hello has no session at all: it stays in `greetings` until its answer is made, and is made again.
- **The last look at a grant is the last thing before an answer goes.** `peerOf` at the door is a look at the start: a
  page of a snapshot, a query's rows, a count (`checkStanding`: 428 where what was read is the peer's no more, the
  answer where it is still), the records beside a push's refusals (`readableOf` again) and a blob (`whileHeld`: the door
  asked again at every change of the grant, before the stream is announced and for as long as it goes out — 404, or the
  stream let go of) went to a node behind the word that the scope was taken. A URL signed before is the store's to end.
  A new procedure that awaits between `peerOf` and its answer looks again by `state.standing` as it was at the start.
- **What is given back is what the giver had heard of** (`sync.unrevoke`). A mark is of a scope AND a hub
  (`[scope, hub, taken, given]`, src/sync/revocations.js), merged to the greater of each number: with one pair a scope
  and the clock to judge by, a revoke another hub had made was lost to a restore that never heard of it, in silence, and
  the access stayed. A hub's numbers are compared with its own alone, and `#renumber` puts one made under a clock set
  back past them. A revoke goes by at the call and is saved after; what is given back is saved FIRST and gone by after:
  a medium that fails leaves the scope held. `giveBack` takes what is known AT THE CALL: a revoke called behind it, in
  the same turn, was given back with the rest. Never tell a session "news": what it lacks (`withheld`) against what is
  held now, or a hub over the medium another one wrote never told its peers.
- **Who the caller is, is the transport's; what the user may have, the unit's `scopes`** (src/sync/rights.js). syncom
  keeps no token, no session and no expiry: it reads `context.principal`. The answer is a right as of when it was given:
  past `revalidate`, or once wrpc looked at the user anew or the application said so (`touch`; `reauthorize`, which a
  hello still being answered hears by `host.greetings`: no session is there to be picked), it is asked again BEFORE
  the next thing is taken or sent — `peerOf` at every door, `settleRights` as the last await before a feed's `yield`, a
  hook awaited in between or not — and a page waits while the answer is on its way too (`isDue`: `asking`). A function
  that THROWS takes nothing away and lets nothing through (503 `UNDECIDED`, the feed's position unmoved): never treat it
  as no, or a database down for a minute has every client forget its records. After one the session asks nobody until
  `askAfter` (`touch` lifts it): a peer that went on calling had the store that was down asked at every call. The asks
  take turns (`Asks`: 64 at once; 30 s from the asking, the turn waited for included, and none for a connection that is
  gone (`Asker`) — counted from the turn, a function that hung had a live hello behind 20 000 dead ones, each asked
  about once it was well again) and begin a turn
  after `renew`, or a function that says `reauthorize()` itself never finds the one under way; an ask is over
  (`state.asking`) in the turn of its last look at `isStale`, never a promise later: a word in between joined it, and a
  peer that calls nobody was not told that it may have more (seed 199 of the walk). An answer narrows a
  session, never widens it: a feed that took a scope up halfway would begin its streams in the middle. A peer that may
  have more — by the answer, by an `unrevoke` — is told `syncom/greet` once a hello (`Session.widen`): the next hello
  grants it, and the dialer bootstraps (`#granted`). Unsaid, a node connected for days never heard. `principal` is a
  live object (under wrpc the session's own state): its `id` is what is kept of it, it never crosses the wire, and the
  hub that lands a forwarded push is told the id and what `unit({ forward })` picks (`forwardedOf`): the principal whole
  put session tokens into a broker's log. Of a hello the session keeps what `meet` picks out of it, never `args`.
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
  taken FIRST — it may refuse them (429) — and the hello before stands until they are. While nobody can tell what the
  user may have (`ask` failed, or `MUTE_AFTER` on its way) the session is out of its rooms (`mute`), nobody told, and
  back in them through the SAME context with the answer (`unmute`): a room relays with no look at who is in it. ONE hello stands on a connection:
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
  `#fanOut`) or on `sync()`, backed off by a timestamp. What the outbox holds as the link goes down is let go of
  (`#scheduleFlush`): the next hello pushes it by the vector, and kept it was pending for good. Every push goes
  through `#serializePush` — never call `#sendPages` from a new place.
- **The `error` event lays `url` on the error it hands on — the one field set after an error is made.** A refusal comes
  as the link delivered it, its numeric `code` the host's (docs/reference/events.md), so the manager cannot make it anew
  with the field; a value that takes no field (a string, `undefined`, a frozen error) is wrapped instead
  (`ALX_ERR_SYNC_FAILED`, the value its `cause`: `#told` in src/sync/manager.js) — `Object.assign` threw on it once.
