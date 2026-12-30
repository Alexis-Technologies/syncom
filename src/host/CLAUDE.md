# src/host/CLAUDE.md — The hosting side of replication

What a node that is dialed runs: the unit, the sessions, whose a node is, what was taken back. The dialing side and what
both halves agree on — the protocol, a rule that scrubs, a joined state — are in [src/sync/CLAUDE.md](../sync/CLAUDE.md), a blob's bytes in
[src/sync/blobs/CLAUDE.md](../sync/blobs/CLAUDE.md), the hubs of a shared log in [src/hubs/CLAUDE.md](../hubs/CLAUDE.md), the rules of the core in
[src/CLAUDE.md](../CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/host/host.js          @alexify/syncom/host — the host plugin: `host[HOST](manager, lent)` makes the hosting side of a sync manager — requires hosting.js, halves.js only
src/host/hosting.js       Hosting — what the units of a node share and its manager answers through: the feeds and what wakes them, the blobs served, the greeted nodes, `sync.authorizeWrite`, the hub —
                          requires unit.js, hosted.js, protocol.js, plugin.js, many-writers.js, scope.js, symbols.js, writer.js and errors.js only
src/host/blobs.js         the hosting side of a blob's bytes: blob (the bytes, a signed URL or a link, served by the record that names the digest — blobHeld, the one door) and blobPut (a stream kept
                          through `keep`, base64, or the word that the bytes went to a URL: uploaded); publishSoon — requires rules.js, sessions.js, chunks.js, named.js, scope.js, shape.js,
                          symbols.js, pem.js, hasher.js, door.js, response.js, public.js, register.js, stream.js and pipe.js only
src/host/unit.js          createUnit — the unit a wrpc server mounts: hello/greet, push, snapshot, the feed of its own log (changes), the presence event and the unit itself; the rules and the reads below,
                          `blob` and `blobPut` in blobs.js, the feed over a shared log the hubs' (src/hubs/feed.js)
src/host/options.js       normalizeUnit — what `unit()` is given, checked and defaulted: the names it knows, allow, limits (normalizeLimits), direct, presence, relays — requires protocol.js, reads.js,
                          shape.js, scope.js, symbols.js, blobs/response.js and argument-errors.js only
src/host/rules.js         what the procedures stand on: a refusal on the wire (coded, refuse, refuseCall), the refusals told (announceRefused, refuseOps), the push limits (limit), the scopes a read
                          covers (grant), what a peer's key is to sign (challengeOf) — requires hooks.js, scope.js and grants.js only
src/host/hosted.js        HostedNodes — the nodes greeted here, over every unit: sessions, hellos under way, bindings, revocations; revoke, unrevoke, reauthorize, release, tables, adopt… — requires
                          nodes.js, revocations.js, rights.js, scope.js, shape.js, hooks.js and errors.js only
src/host/rights.js        what a user may have here, `unit({ scopes })` asked at hello and again: allowedTo (the function's answer as a list, 403, or 503 UNDECIDED), grantedOf (of what the node
                          asked), isDue/renew/touch, settleRights (what a feed does before a page goes) — requires rules.js, scope.js, grants.js, shape.js, sleep.js and telemetry/writer.js only
src/host/sessions.js      what a host keeps for a greeted peer and for how long: stateOf (what a hello leaves), Session (revoke, unrevoke, widen, replace, end, close), enter (a hello taken: the watch
                          of who said it, the rooms), peerOf (the peer of a call: greeted by whoever calls, its rights due asked again, proven under `prove`: checkProven), checkStanding (the last look before what was read goes), claimNode, scopesFor, endOf,
                          prove, handPresence — requires rules.js, rights.js, protocol.js, grants.js, scope.js, hooks.js, symbols.js and argument-errors.js only
src/host/nodes.js         NodeBindings — whose a node is (`nodes/<hash>`): ownerOf, claim, release, adopt (another hub's row, merged) — requires rows.js, shape.js only
src/host/revocations.js   Revocations — what was taken back from a node and given back (`revoked/<hash>`), a mark a scope and a hub: of, hold (at once, here), save, giveBack, adopt (another hub's,
                          merged); isMark — requires rows.js, scope.js, shape.js only
src/host/rows.js          NodeRows — a row a node in a kv namespace, read from the medium, changed by one at a time — requires engine.js, symbols.js, crypto/digest.js only
src/host/reads.js         the thin client's reads: query/count (normalizeQuery, the $regex gate regexRefusal, cursorOf, the scoped walk walkScoped, greeted for a hello carried by the call) — requires
                          rules.js, sessions.js, safe-regex.js, scope.js, shape.js, symbols.js and argument-errors.js only
```

## Rules

- **The hosting side is made with a manager, never without one.** `sync.open` (src/sync/sync.js) hands the manager what
  this plugin brings, and the manager tells it of every op that lands (`heard`), of what was undone, of its start, stop
  and close: a close ends the feeds and the blobs served FIRST, then the dialing stops, then what was being served is
  waited for. The events of a host (`hello`, `refused`, `session`, `revoke`) are the manager's, `db.sync`'s: never an
  emitter of this side's own. Nothing here requires src/hubs/: the hub is `host.shared`, handed over, and what only a
  hub serves is asked of it (`shared.changes`, `shared.positioned`).
- **Scopes are enforced by the host.** `unit().push` drops an op that declares a scope not granted before `applyRemote`
  (`refused` event, `syncom.ops.rejected{scope}`: a stream the peer may not write here); `snapshot`/`changes` serve
  `grant(asked, granted)` — no list asked is the grant; an empty list asks for no scope, whatever the grant: the global
  records alone (a peer that asked for no scope, or whose last scope a revoke took, asks with an empty list and stays
  subscribed; 403 `SCOPES` only where named scopes none of which is granted, and an empty list was once refused so,
  which left such a peer terminal) — a page for every scope reads no record's scope, and a scope function that throws on
  a record leaves that record out of the page (`snapshot.skipped`, `reason: 'scope'`), never the page. The scope an op
  declares is the peer's word: `push` also passes the grant as `bound`, and `applyRemote` refuses an op whose RECORD —
  before the op and after it, as this node's `sync.scope` reads it — is outside it (`outOfScope`): logged and relayed as
  a withheld scrub (`refuse` in src/replication/apply.js, as a rule's refusal is — the header alone, applied nowhere, a purge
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
  `applyRemote`'s `scopes` option only gates `advance` adoption (src/sync/CLAUDE.md, the rule of a joined state).
- **A refusal says what the wire carries, and the dialer reads no more.** `coded` (src/host/rules.js) puts the check in
  `details.check`; any other field of the error stays on the host. A 403 has wrpc's `details.reason: 'forbidden'` beside
  it: without the word a client that renews its credential on a refusal (bearerAuth) renews a good one at every refused
  scope. A decision of the dialer's on a refusal reads `error.details?.check`, never `error.reason`.
- **A hosted feed's cursor moves to a real entry, never to `lastEventId`.** `changes` in `src/host/unit.js` reads
  through `OpLog.read`, whose `last` is the seq of the last entry examined (in scope or not); when a wake brings nothing
  for the peer, the cursor moves there without a page. `lastEventId` is `next - 1` and runs ahead of the entries while
  an append is in flight — a feed that jumped there lost the batch in flight (it was tried). The one empty page a feed
  sends is the IDLE page — `{ ops: [], eventId, idle: true }`, labelled with that cursor (`<epoch>.0` when nothing was
  read), once per lull, before the wait — which is the dialer's `caughtUp` (`awaitInSync`); a feed over a shared log
  sends it after `IDLE_AFTER` ms of nothing. A page that failed on the dialer bumps `peer.feed` at once (`#pageFailed`),
  stuck or not, so an idle page queued behind it never moves the cursor past it.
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
  node's row is on the medium (src/host/revocations.js), read at every hello with what this process took back since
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
  (`[scope, hub, taken, given]`, src/host/revocations.js), merged to the greater of each number: with one pair a scope
  and the clock to judge by, a revoke another hub had made was lost to a restore that never heard of it, in silence, and
  the access stayed. A hub's numbers are compared with its own alone, and `#renumber` puts one made under a clock set
  back past them. A revoke goes by at the call and is saved after; what is given back is saved FIRST and gone by after:
  a medium that fails leaves the scope held. `giveBack` takes what is known AT THE CALL: a revoke called behind it, in
  the same turn, was given back with the rest. Never tell a session "news": what it lacks (`withheld`) against what is
  held now, or a hub over the medium another one wrote never told its peers.
- **Who the caller is, is the transport's; what the user may have, the unit's `scopes`** (src/host/rights.js). syncom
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
- **A node id is what its caller says, until it is somebody's** (src/host/nodes.js). Under `nodes: 'bind'` the first
  user greeting as it has it, read from the MEDIUM at every hello and made under the node's own lock where several
  instances write: a copy in memory gave one node to a user an instance. Under `prove` it is bound at the PROOF: bound
  at hello, whoever named a phone first had it. A read that carries its hello, and a hub that cannot write, ask and
  never bind. Between the hubs of a shared log WHOLE ROWS travel and merge (`mergeRows`), never "bound" and "released"
  as acts: an instance behind in the topic would lay Ann's old binding over Eve's, made since, for as long as it lagged.
- **What another node made is not a user's node to push** (`ownOps`): refused as forged, never logged, not as a withheld
  scrub — its header would stand at a seq of a stream it does not own, and the real op of that seq be an equivocation
  for good. A host says so at hello (`relays: false`) and the dialer keeps them (`#unrelayed` tells it, or a hub that
  dials another as a user would lose its clients' work in silence). `unit({ relays })` is the way for a hub.
- **An op's author is held to its user last** (`isMisattributed`, src/replication/apply.js): after the scope and the rule, over the
  shared log's inbox by the name the hub that knows the user sent along.
- **What a hello is given lasts as long as the scope, the identity and the hello it was given for**
  (src/host/sessions.js), and is the UNIT's it was said to: `client.data.syncom` is a Map by unit (`greetedOn`), since a
  server mounts several and a connection reaches them all — one slot for the connection had a caller served by the
  strict unit with what the loose one granted (SYNC-66). What a unit SAYS goes under the name it is mounted by
  (`unitOf`: what is before the slash of `context.method`, kept as `state.unit`): its rooms `<unit>:<scope>`, its events
  `<unit>/presence`, `/revoke`, `/greet` (SYNC-69). A name written out here sends one database's word to the nodes of
  another. Hubs agree on it with no word between them: their clients call them all by one name. The rooms are joined through wrpc's `context.join` and the state watched through
  `context.watch`: `client.join` is for good, and a user signed out went on hearing the room. The transport's holds are
  taken FIRST — it may refuse them (429) — and the hello before stands until they are. While nobody can tell what the
  user may have (`ask` failed, or `MUTE_AFTER` on its way) the session is out of its rooms (`mute`), nobody told, and
  back in them through the SAME context with the answer (`unmute`): a room relays with no look at who is in it. ONE node
  stands on a connection, and one hello of it. Another node is refused (`checkFree`, 409 `CONNECTION_TAKEN`): it took
  the first one's place without a word, the first heard of nothing any more and the second was told nothing. Looked at
  before anything is asked — a refusal binds nobody — and again in `enter`, where nothing is awaited; `bye`
  (`Session.leave`) frees the place on a connection that stays, by the node's own word alone. The node's next hello ends
  the feeds of the one before (`replace`) — its session is off the manager's Map,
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
