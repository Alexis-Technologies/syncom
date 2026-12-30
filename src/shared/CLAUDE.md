# src/shared/CLAUDE.md — Several instances over one database

One leads, the others follow and write through it. The rules of the core are in [src/CLAUDE.md](../CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/shared/shared.js      @alexify/syncom/shared — openShared({ createDatabase, ...options, channel, election, grace, failover }) → Shared: the
                          facade over the current instance (the leader's Database, or a follower's read-only one), the writers forwarded, the
                          recorded transaction, live things made again at a failover, serve() — requires emitter.js, errors.js, hooks.js, election.js, channel.js, sleep.js, many-writers.js only
src/shared/election.js    elect({ name, locks, channel, follower, heartbeat, misses }) — Web Locks, or a heartbeat over a BroadcastChannel, a
                          follower that never leads, or alone; re-armable: onLead at every grant, yield(), request() — requires argument-errors.js, random.js, sleep.js only
src/shared/channel.js     the follower's channel to the leader: describe/revive (wire-error.js's packError/unpackError), answerOf, unwrap,
                          callLeader — requires errors.js, wire-error.js only
```

## Rules

- **A follower is a read-only database, nothing else.** `openShared` opens a follower with `createDatabase({ ...options,
readOnly: true })` — `sync` and `lock` left out: a follower neither dials nor hosts nor holds the lock — over the
  same engine, which must be `shared`; its reads, its collections' queries and a live Document's `update` are the
  database's own, fed by the engine's change stream (`db.changes`: the IndexedDB engine's BroadcastChannel, the memory
  engine's listeners, MongoDB's change stream). A follower raises no `transaction` event, so the facade has no
  `observe()` — a thing that would silently hear nothing is not offered. Nothing of the core is required here:
  `createDatabase` is an option, as `/branch` opens through the parent's constructor and `scripts/size.js` measures a
  block alone.
- **Every write of a follower is the leader's write, answered as the leader answers it — once.** The facade's writers
  (`MUTATORS`, one per writer of the database's API) run on the leader's `Database` where this instance leads and are
  carried over the channel — `{ call(method, payload) }`, the payload a CALL `{ id: '<token>:<n>', args, retry }`
  (`callOf`), the token the election's — otherwise; the leader's `serve()` answers every call as a VALUE, `{ ok: true,
value }` or `{ ok: false, error: describe(error) }`, never a thrown error, so a refusal round-trips over any wire
  (`revive`: a SyncomError with its code and fields, a TypeError with its data code). The forward is at-least-once and
  deduplicated by id: the leader keeps the answers (`ANSWERS_KEPT` per token, `TOKENS_KEPT` tokens, in memory, one
  `serve()`'s) and answers a call tried again from what it kept, in flight or done; a `retry` it never saw is
  `ALX_ERR_CALL_UNKNOWN`, never run, which the follower turns into `ALX_ERR_LEADER_LOST { maybeApplied: true }`. A
  call that rejected may have reached the leader (`sent`, unless the transport says `sent: false` — `createSharedChannel` says it for a call wrpc's transport refused at once); a dial that
  failed, a `ALX_ERR_NOT_LEADER`, `ALX_ERR_LEADER_LOST` or `ALX_ERR_CLOSED` answer marks nothing sent. Every such
  failure drops the channel and tries again — `channel()` dialed anew, one dial for every write waiting — while a
  leader comes within `failover` ms, this instance's own where the election made it so meanwhile; past it,
  `ALX_ERR_LEADER_LOST` with the cause and `maybeApplied`. A follower's `transact(fn)` is RECORDED: `fn` runs here
  against a recorder (`TX_WRITERS` note the call and answer at once; `get`/`has` read this instance), the batch goes
  as one `transact` call and runs in one transaction there — `insert` is refused on the recorder (its sid would be the
  leader's); an `update` carrying the core's CREATE (createState's first write — `Symbol.for('syncom.create')`, so
  nothing of the core is required) goes as `[name, args, { create: true }]`, the flag beside the args where a
  follower's own options never reach: a symbol crosses no wire, and losing it made a follower's first state write
  `ALX_ERR_NOT_FOUND`. The leader validates every name of a recorded batch against `TX_WRITERS` and the transaction's
  api. Three procedures stand beside the writers (`PROCEDURES` = `MUTATORS` + `transact` + them; `[CALL]` runs them
  here on the leader, forwards them else): `collection` (`[name, method, args]`, `method` one of `COLLECTION_WRITERS`
  — the list of src/collection.js, kept here so nothing of the core is bundled, the two held equal by
  tests/shared.test.js; `insert`/`upsert`/`insertIfAbsent` answer the sid, a bulk its verdicts with the errors
  `describe`d), `local` (`[method, [key, value]]`, `set`/`delete` by the full key; `set(key, fn)` refused),
  `fetchBlob` (`[digest, sid, name]` → `db.sync.fetchBlob`, the bytes landing in the shared store in pieces, `{ length
}` — the fetch's `size` — answered) and `attachment` (`[method, sid, name, options]`, `method` one of
  `ATTACHMENT_CALLS` — `url`, `publish`, `unpublish` — → the leader's `db.attachments[method]`: a follower's database
  dials nobody, so a link is the leader's to get, and the mark of a public attachment is a write — and what is public
  is the LEADER's rule (`attachments({ isPublic })`): a rule of the call is a function, which crosses no channel, so
  `SharedAttachments.#leaders` rejects it on a follower (an ArgumentError) rather than let the leader publish by a
  rule the caller did not pass; any other method of the plugin is an ArgumentError, the procedure is no door to
  `sweep`). `SharedCollection`, `SharedAttachments` and `SharedLocal` are the facade's: readers the current
  instance's, writers through `[CALL]` or `[WRITE]`, the same answer on either role; `SharedAttachments.put` writes
  the blob into the engine's blobs store through a raw handle of the engine (`[RAW_BLOBS]`: lazily, ONCE — what is
  kept is the promise of the open, so puts that come together share one handle, where each opened its own and one was
  never closed (over IndexedDB a connection left open holds up `deleteDatabase`) — closed with the facade: a
  follower's database refuses the write, a blob is content-addressed and outside the write set) and forwards the
  register (`Attachments.store(name, bytes, { blobs })` keeps the bytes there and answers the register) — the bytes
  never cross the channel, in pieces where they come in pieces: the instance that has them writes them. `get` and
  `stream` are one `#read`: this instance's read with `fetch: false`, and on `ALX_ERR_BLOB_NOT_FOUND` the leader's
  `fetchBlob`, then the read again.
- **A promotion opens the leader beside the follower, then swaps.** Granted the lock, the instance opens the
  database as the leader (the follower holds no lock, so both stand; `ALX_ERR_LOCKED` — the old leader still letting go —
  is tried LOCKED_RETRIES times), checks the election still names it (two heartbeat leaders settling: the writer
  goes), moves `#db` to it, counts `generation` up, makes every live thing again (`live`, `document`), says
  `leader`, and only then closes the follower: `shared.db` is never null. A leader that lost the election (the
  heartbeat's two-leaders rule, a lock stolen) opens a follower and swaps the other way — after a promotion in
  flight, never under it. The leadership waiters resolve at the promotion and reject `ALX_ERR_CLOSED` at `close()`. An
  elected instance that cannot open says `ALX_ERR_PROMOTE_FAILED` on `error` (`attempt`, `cause`), YIELDS the election so
  the next in line leads, and asks again after `min(LOCKED_STEP · 2^attempt, MAX_BACKOFF)` ms — it never holds a
  lock it cannot use. `[START]` is honest the same way: a first open that fails releases the election and throws
  (`openShared` never resolves with `db === null`); a follower on a fresh path waits for the elected instance's
  identity (ALX_ERR_READ_ONLY tried again every step, `ALX_ERR_LEADER_LOST` `fresh` past `failover`); `close()` stops the live
  things, rejects the waiters, closes the channel, waits for a promotion in flight, closes the database and
  releases the election LAST, so the next leader never meets this one's database lock.
- **What is done with is closed by `#letGo`, and said where that fails** (`tabs.close.failed`): the follower behind a
  promotion, the writer behind a loss, the handles. The logger is the instance's, so where `#db` is null already it is
  handed over. A channel is let go of in silence: it is dropped because it broke. A demotion that cannot open a
  follower leaves the facade on its old writer: `tabs.demote.failed`, at `error`.
- **The election is Web Locks first, and re-armable.** `navigator.locks.request('syncom:leader:<path>', { mode:
'exclusive' })` — a name apart from the database's own `syncom:<path>` lock, which the leader's `createDatabase`
  takes — resolves when granted and lets go with the tab. The heartbeat (a BroadcastChannel-shaped `channel`) is
  for platforms without locks: claim, lead, bye (a claim round: the smallest token leads at the next beat), the
  smaller token stays; its two leaders at once are settled by the database's lock, never by writes racing. Either
  way `onLead` fires at EVERY grant (never a one-shot promise), `yield()` steps aside and `request()` asks again;
  a lock stolen (`AbortError`) is `onLost`. The first grant is heard too: `elect()` asks a microtask after it
  returns (Node's `navigator.locks` grants a free lock inside `request()`), so `leader` is false on return and a
  listener attached in the same tick hears it — never replayed to a later listener, which reads `leader` (the
  `onLead(lead); if (leader) lead()` pattern would run twice). `follower: true` never leads (`mode: 'follower'`: a
  tab beside a SharedWorker that holds the election). Neither given: `mode: 'alone'`, the instance leads the same
  microtask later.
- **The wire is wrpc's, and the worker leads.** `createSharedChannel(client)` of the wrpc subpath is the follower's
  channel; the leader's `serve()` is a router unit (`syncom-db`, `PROCEDURES`); a SharedWorker attaches each tab's
  port on its `wrpc:connect` (`rpc.attachPort(event.ports[0])`) — the handshake of wrpc's worker transport, run in
  `tests/wrpc.integration.test.js` over a `MessageChannel`. In a browser the SharedWorker holds the election and
  serves, and every tab is `election: { follower: true }` (`mode: 'follower'`, never a leader): nothing crosses a
  realm but the wrpc calls, no tab's `serve()` is reached from another — the shape `tests/shared.test.js` runs over
  the in-process port. A worker has no wrpc server, but a router (of `@alexify/wrpc/worker/router`,
  wrpc 5.1, experimental there) beside a `WrpcClientProxy` over the client the worker syncs through: one connection for
  the node and for what the tabs call themselves (TABS-10; the client is shared, so `keepOpen` on both ends). Followers open only over a `shared` engine (memory, IndexedDB, MongoDB): never the files
  engine or SQLite, whose journal and connection are one instance's. No port, BroadcastChannel or IPC client of
  syncom's own.
- **A named lock is the facade's, not an instance's.** `shared.locks` (`SharedLocks`) holds names over a handle of the
  engine the facade opens for them (`[RAW_LOCKS]`: once, `openShared({ engine })`, closed with the facade before the
  database) through the plugin's `Symbol.for('syncom.locks.over')` — so a lock this instance holds outlives its
  promotion or demotion, and a follower takes one as a leader does; nothing of src/locks/ is required here.
- **A leader with its followers is one writer.** `openShared({ writers: 'many' })` (or the object form, whose mode
  is `'many'` unless it says `'one'`) is `ALX_ERR_MANY_WRITERS` (`details.feature: 'shared'`) at the constructor:
  several writers each open the database themselves, a slot each.
