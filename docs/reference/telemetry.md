---
title: Telemetry reference
description: Every span, metric, attribute and log event syncom emits, with its labels and level, as the names a dashboard or an alert can key on.
---

# Telemetry reference

Every span, metric, attribute and log event syncom emits, as tables. The names are a stable surface: a
dashboard or an alert can key on them. The guide's [OpenTelemetry](../guide/telemetry) page shows how to
inject OpenTelemetry and read a trace; `tests/package/telemetry-events.test.js` holds every name emitted in
`src/` to a row of this page, and every log event to the level its row names.

## Spans

All syncom spans are `INTERNAL`; the `CLIENT` and `SERVER` kinds belong to
wrpc's spans around the actual calls.

| Span | When | Attributes |
| --- | --- | --- |
| `syncom.commit` | one local write through the queue (a write made at once has no span: counted, see below) — of any op type, a list, text or tree op as much as a `set` — from the moment it runs to after the `change` listeners; inside a transaction, the op built, applied and validated (the append and the landing are the transaction's) | `syncom.op.type`, `syncom.record.sid`†, `syncom.result` (`applied` / `noop` / `encrypted`), `syncom.scope` |
| `syncom.apply` | one batch of a peer's ops | `syncom.ops.count`, `syncom.ops.applied`, `syncom.ops.skipped`, `syncom.ops.duplicates`, `syncom.ops.gaps`, `syncom.ops.malformed`, `syncom.ops.unsigned`, `syncom.ops.forged`, `syncom.ops.out_of_scope`, `syncom.ops.equivocations` |
| `syncom.replay` | the unsealed log tail replayed at open | `syncom.ops.count`, `syncom.records` |
| `syncom.push` | one push to a peer, all its pages | `syncom.push.reason` (`handshake` / `manual` / `relay` / `recover` — a peer that fell behind, caught up from the vector), `syncom.ops.count`, `syncom.pages`, `syncom.peer.url`†, `syncom.peer.node`† |
| `syncom.bootstrap` | the whole snapshot walk from a peer | `syncom.peer.url`†, `syncom.peer.node`†, `syncom.pages`, `syncom.records` |
| `syncom.snapshot` | one page served to a peer (the host side) | `syncom.limit`, `syncom.records`, `syncom.done` |
| `syncom.log.roll` | sealing open files into a segment and compacting | `syncom.log.sealed`, `syncom.log.dropped`, `syncom.log.floor` |
| `syncom.log.scrub` | a purge stripping a sid's entries from the log files | `syncom.log.scrubbed` |
| `syncom.catalog.rebuild` | the catalog rebuilt from a scan of `data/` at open | `syncom.records` |
| `syncom.tag` | a tag taken: the catalog copied under the log position | `syncom.records` (the catalog's rows, tombstones included) |
| `syncom.untag` | a tag dropped: the copies the older tag needs moved, the rest removed | — |
| `syncom.history` | `history()`: the record's retained entries folded, the versions handed out | `syncom.ops.count` (every retained entry, whatever the `limit`), `syncom.versions`, `syncom.exact` |
| `syncom.version` | `get(sid, { at })`, and each version `diff()` and `restore()` name: one version folded out of the log (a tag's copy is a file read, not a fold, and has no span) | `syncom.ops.count` (the entries inside the cut) |
| `syncom.patches` | `applyPatches()`, and so `restore()` and `compact()`: the batch rehearsed, then every op made (each a `syncom.commit` child) and appended as one transaction | `syncom.ops.count`, `syncom.ops.applied` |
| `syncom.transact` | `transact()`: `fn` run, every op made (each a `syncom.commit` child), the group appended | `syncom.ops.count` |
| `syncom.cleanup.sweep` | one sweep of the tombstone cleanup (`run()`, or the timer's): what it folded, dropped and skipped | `syncom.cleanup.folded`, `syncom.cleanup.dropped`, `syncom.cleanup.skipped` |
| `syncom.attachments.sweep` | one `db.attachments.sweep()`: the store listed, the live registers and the tags' copies marked, the rest removed (`dryRun` removes none) | `syncom.attachments.blobs`, `syncom.attachments.marked`, `syncom.attachments.removed`, `syncom.attachments.sessions` |
| `syncom.blobs.carry` | the attachments' bytes an import, a branch or a merge lacks, brought ahead of a page of its records | `syncom.blobs.lacked` |
| `syncom.blob.upload`, `syncom.blob.download` | one transfer of a blob's bytes to or from a peer this node dials (an upload; a `fetchBlob`, a `fetchBytes`), from its start to its end — what the [`transfer`](./events) event tells. A transfer made again (the next peer, the link after a URL) is another span | `syncom.blob.size`, `syncom.via` (`link`, `direct`), and at its end `syncom.result` (`ok`, `failed`: the span is marked failed, with the error) |
| `syncom.lock` | a named lock held (`db.locks.request()`), from its grant to its release: what `fn` writes are its children; a request that never held the name has no span (its wait is `syncom.locks.wait`) | `syncom.lock.name`†, `syncom.lock.token` (the fencing token of the grant), `syncom.result` (`released` / `lost`); an error `fn` threw, or the loss, fails it |

† off the span when `includeIdentity` is false (so is `syncom.scope`).

With several writers (`writers: 'many'`) every span also carries `syncom.slot`, the slot its instance writes
through — which of the instances over the medium made it. It is on spans and in the log records alone, never a
label of a metric: a slot a series would be a series an instance. One writer's spans carry none.

Every span and every metric point also carries `syncom.db`, the database's [name](./api#createdatabase-options)
(its path where it was given none), so the instances of one process tell apart on one tracer and one meter. It is
an identity key like the ones marked †: off every span and every metric under `includeIdentity: false`, where a hub
that opens a database a tenant would otherwise mint a series a tenant.

`syncom.db` and `syncom.slot` are laid by the adapter (`createTelemetry`) at every call: a writer of the
application's own (a `telemetry` object with `enabled` and `withSpan`) is handed neither, and reads them where it
needs them from `db.name` and `db.stats().writers.slot`.

A `syncom.commit` span of a transaction made again after a conflict (several writers) carries `syncom.attempts`,
the try it is of; `syncom.commits` counts a transaction's ops once, for the try that landed.

A span is marked failed (status `ERROR`, the exception recorded, `error.type`
set) when the work it brackets throws: a write refused by the field-kind
rule or out of range, a push whose call rejected, a bootstrap that could not
read a snapshot, a version the log can no longer give (`ALX_ERR_HISTORY_GONE`), a
batch of patches its rehearsal refused. A peer's op refused inside
`applyRemote` is a protocol outcome, not a failure of the batch: it is
counted (below), the batch's span stays green.

A `merge` — one per snapshot record during a bootstrap — is counted but not
spanned, or a bootstrap of ten thousand records would open ten thousand
spans under one `syncom.bootstrap`. A write made at once (the fast path:
an idle queue, nothing asynchronous configured) opens no span either — a
span costs the promises that path exists to spare — and is counted in
`syncom.commits` with `syncom.path: 'fast'`, its duration to the landing
in `syncom.write.duration`; telemetry does not turn the fast path off.

## Metrics

Labels are closed sets. A record sid, an origin, a peer url or a scope never
appears on one.

| Metric | Instrument | Unit | Labels |
| --- | --- | --- | --- |
| `syncom.commits` | Counter | `{op}` | `syncom.op.type`, `syncom.result` (`applied` / `noop` / `encrypted` / `error` / `held` — a snapshot's record of a newer schema version, under `ahead: 'hold'` / `coalesced` — folded into the write before it), `syncom.path` (`queue` / `fast` — made at once, outside the queue: counted, with its duration in `syncom.write.duration`, never spanned) |
| `syncom.write.duration` | Histogram | `ms` | `syncom.path` (`commit` / `apply` / `replay`) |
| `syncom.ops.received` | Counter | `{op}` | `syncom.outcome` (`applied` / `skipped` — accepted but not applied here: a hook, the schema, an unreadable record / `duplicate` / `gap` / `malformed` — the last includes a stamp beyond `maxSkew` / `refused` — a signature that does not check, or none under `'require'`, or on a host a record outside the pushing peer's scopes) |
| `syncom.ops.rejected` | Counter | `{op}` | `syncom.reason` (`rule` — a host's `authorizeWrite` said no / `actor` — it names another author than the user behind its node / `ahead` — pushed, of a schema version past `schema.aheadMax` / `register` / `counter` / `set` / `list` / `text` / `tree` — the kind that holds the field and outranks the op's / `kind` — a field of a kind this node runs no plugin for, counted per op, reported once per page / `bound` — past a list's or a text's limit / `malformed` — a payload the engine does not admit / `validation` / `scope` / `unreadable` / `forged` / `unsigned` / `equivocation` — another op than the one held at its seq / `chain` — a `prev` that is not the fingerprint held at the seq before it) |
| `syncom.conflicts` | Counter | `{conflict}` | `syncom.kind` (`unique`, `register`) |
| `syncom.ops.limited` | Counter | `{push}` | `syncom.reason` (`ops` / `bytes` / `rate`, and `nodes`: a hello past `limits.nodesPerUser`) |
| `syncom.replication.lag` | Histogram | `ms` | — |
| `syncom.push.ops` | Histogram | `{op}` | `syncom.push.reason` (as on the span), `syncom.result` (`ok` / `error`) |
| `syncom.bootstraps` | Counter | `{bootstrap}` | `syncom.result` (`ok` / `error` / `refused` — a host that cannot hold one of this node's kinds, `ALX_ERR_KINDS_MISMATCH`) |
| `syncom.log.segments` | Counter | `{segment}` | `syncom.log.event` (`sealed` / `dropped`) |
| `syncom.log.append.duration` | Histogram | `ms` | — |
| `syncom.log.group.ops` | Histogram | `{op}` | — (ops in one group the log wrote: every append that came while the group before it was being written) |
| `syncom.log.append.failures` | Counter | `{group}` | — (groups the log could not write — their seqs taken back, their writes rejected; also `log.append.failed`) |
| `syncom.defer.flush.duration` | Histogram | `ms` | — (landing the deferred window: the records' files and one chain block; the next window is at least as long) |
| `syncom.hook.duration` | Histogram | `ms` | `syncom.hook` (`beforeWrite` / `afterWrite` / `beforeApply` / `afterApply` — the hooks that run in the mutation queue; read and sync hooks are not timed) |
| `syncom.open.lock.wait` | Histogram | `ms` | — (what `createDatabase()` spent taking the directory lock, or a slot; `syncom.lock.wait` before — renamed, no alias: the named locks' own wait is `syncom.locks.wait`) |
| `syncom.locks.wait` | Histogram | `ms` | `syncom.result` (`granted` / `unavailable` — `ifAvailable` found the name held / `timeout` / `aborted` — its caller's signal / `closed` — the database's close / `error` — the medium alone): how long a `db.locks.request()` waited, never by the lock's name |
| `syncom.locks.held` | Histogram | `ms` | `syncom.result` (`released` / `lost` / `closed` — let go of by the database's close, no loss; the span ends the same, without an error status): how long a named lock was held |
| `syncom.write.conflicts` | Counter | `{conflict}` | `syncom.result` (`retried` — made again / `exhausted` — given up), `syncom.path` (`write` / `transact` / `page`: a peer's page landed again), `syncom.reason` on `exhausted` (`retries` / `time` / `refused` by `writers.onConflict`) — several writers |
| `syncom.write.attempts` | Histogram | `{try}` | `syncom.path`: the tries of a write that met a conflict, once it landed or was given up — several writers |
| `syncom.maintenance.changes` | Counter | `{change}` | `syncom.leader` (whether this instance leads after): the `@maintenance` lock changed hands here — several writers |
| `syncom.follow.records` | Counter | `{record}` | — (the records another instance wrote, read again here: a follower's, and an instance of several writers' — a page heard, and every record of a whole reading after a loss) |
| `syncom.engine.write` | Histogram | `ms` | `syncom.engine` (the engine's name), `syncom.ok` — a write set of the engine, from the call to its return |
| `syncom.hello.refused` | Counter | `{call}` | `syncom.code` (`400` / `403` / `404` / `409` / `413` / `428` / `429` / `500` / `503`), `syncom.reason` (the wire's words, as the code emits them: `HELLO_FIRST`, `BAD_HELLO`, `UNSCOPED`, `UNDECIDED`, `NODE_CLAIMED`, `NODES_PER_USER`, `PRINCIPAL_ID`, `READ_FAILED`, `PROTOCOL`, `SELF`, `CONNECTION_TAKEN`, `UNSIGNED`, `UNAUTHORIZED`, `SCOPES`, `UNPROVEN`, `BAD_PROOF`, `READ_ONLY`, `NOT_SERVED`, `QUERY_DISABLED`, `BAD_QUERY`, `REGEX`, `BAD_DIGEST`, `BLOB_NOT_FOUND`, `NO_LINKS`, `BAD_EXPIRES`, `NEEDS_STREAM`, `NOT_NAMED`, `BAD_BLOB`, `BLOB_MISMATCH`, `BYTES_PER_BLOB`, `BLOB_TOO_LARGE`, `SHARED_LOG` — the reasons of [the wire reference](./wire#the-procedures); never an error code's `ALX_ERR_` name) — calls a hosted unit refused before the handler, by code and by why |
| `syncom.presence.refused` | Counter | `{entry}` | `syncom.reason` — on a host (`hello` / `rate` / `malformed` / `scope` / `forged` / `unsigned` / `unproven` / `undecided`: an update refused whole, never relayed) and on a receiver (`forged` / `unsigned` / `invalid` — malformed, past the bounds, not the sender's own, the room full: entries refused) |
| `syncom.handle.flushes` | Counter | `{flush}` | `syncom.result` (`ok` / `unlogged` — nothing appended, the edits dropped / `error` — appended, a step after failed) — a text handle's flush (`openText()`) |
| `syncom.query.cache` | Counter | `{query}` | `syncom.result` (`hit` — the result read from the cache, nothing read / `miss` — a run) — every `fetch()` of a cursor with a key |
| `syncom.query.live` | Counter | `{change}` | `syncom.result` (`reduce` — a changed record read once and placed / `rerun` — the cursor run again: a full window lost a row, a `$text` query) |
| `syncom.query.plans` | Counter | `{plan}` | `syncom.scan` (`index` / `postings` / `collection` / `text`) — a cursor planned (once per cursor, again under other definitions) |
| `syncom.bulk.rows` | Counter | `{row}` | `syncom.result` (`success` / `error`) — the rows of `bulkInsert()`, `bulkUpsert()`, `bulkRemove()` by verdict |
| `syncom.pipeline.turns` | Counter | `{turn}` | `syncom.result` (`handled` / `failed`) — the batches a pipeline handed its handler |
| `syncom.pipeline.lag` | Histogram | `ms` | — (a live turn's last op's stamp to its handler done: skew plus the handler's wait, a trend; a replay has no stamp; under several writers a turn of the shared log, its newest op's stamp) |
| `syncom.cleanup.tombstones` | Counter | `{tombstone}` | `syncom.result` (`folded` / `dropped`) — what a cleanup sweep took |
| `syncom.blobs.carried` | Counter | `{blob}` | `syncom.result` (`brought` / `missing` — nowhere to bring it from) — the attachments an import, a branch, a merge or a move needed and the store lacked |
| `syncom.dump.pages` | Counter | `{page}` | `syncom.kind` (`export` / `import`) — the pages of `exportPages()`/`exportJSON()` and `importJSON()` |
| `syncom.word.streams` | Counter | `{stream}` | `syncom.result` (`taken` / `missing` — refused for want of a proof / `forged` — refused for one that does not check) — the streams a host said a state it joined covers |
| `syncom.insert.named` | Counter | `{insert}` | `syncom.result` (`ok` / `exists` — a live record held the sid) — an insert under a sid the data named, through the database or a transaction |
| `syncom.shared.ops` | Counter | `{op}` | `syncom.result` (`relayed` — appended to the topic by this hub / `applied` — from the topic or the inbox / `forwarded` — a read-only hub's push to the inbox / `dropped` — an inbox op the writer did not take, named in a `dropped` entry) — the shared log's ops (`sync.sharedLog`) |
| `syncom.shared.entries` | Counter | `{entry}` | `syncom.result` (`passed` — read and passed / `malformed` — did not read / `hole` — a number whose entry never came / `failed` — an append failed, the relay fell behind / `retried` — an apply tried again / `stuck` — a rule's refusal three times) |
| `syncom.shared.lag` | Histogram | `ms` | — (the newest op of a topic entry, its stamp, to its apply here: the origin's clock skew and the bus's transit — a trend) |
| `syncom.revoke` | Counter | `{revoke}` | `syncom.via` (`local` — `sync.revoke()` here / `shared` — folded from the shared log's topic, another hub's) |
| `syncom.unrevoke` | Counter | `{unrevoke}` | `syncom.via` (`local` — `sync.unrevoke()` here / `shared` — another hub's): scopes given back to a node |
| `syncom.session.changes` | Counter | `{change}` | `syncom.reason` (`narrowed` / `refused` / `identity` / `claimed`, as the [`session`](./events) event says) — sessions of a host cut short |
| `syncom.scopes.duration` | Histogram | `ms` | `syncom.result` (`ok` / `refused` — an error with a status of its own, or no list / `undecided` — it threw, or did not answer in 30 s) — an answer of the unit's `scopes`, its turn among the 64 at once waited for |
| `syncom.reads` | Counter | `{call}` | `syncom.procedure` (`query` / `count`), `syncom.result` (`ok` / `capped` — a scoped peer's walk ended by `limits.rowsPerQuery` before its window was full) — a thin client's reads served |
| `syncom.reads.rows` | Histogram | `{row}` | `syncom.procedure` (`query` — the rows answered / `count` — the count) |
| `syncom.blobs` | Counter | `{blob}` | `syncom.direction` (`put` — `db.attachments.put` / `get` — `db.attachments.get`, the bytes read whole / `served` — `syncom/blob` answered to a peer / `fetched` — asked of a peer by `fetchBlob` / `uploaded` — sent to a host by `syncom/blobPut` / `received` — a peer's upload kept), `syncom.result` (`ok` — for `served` over a stream, counted when the last piece went, not when the stream was announced / `direct` — `served` as a URL the store signed, or `received` by one: the bytes not passing through this host / `link` — `served` as a URL for a reader (`link: true`) / `public` — `served` as the URL of a published copy / `mismatch` — the bytes are not what the register or the digest says: fetched from a peer, or `received` from one, over the link or behind its `done` / `missing` — none here, and every connected peer said it lacks them / `refused` — the host refused an upload / `aborted` — `put`: the caller's `signal` ended a put before it landed (a put that failed any other way is `failed`; an argument refused is neither) / `absent` — `received`: a peer said its bytes went to a URL and nothing lies under the digest (409 `NOT_UPLOADED`) / `failed` — an upload failed on the way, or a `put` did not land — its source threw, the store refused it; `fetched`: no peer served the blob and at least one failed on the way — a stream that broke, a link's failure, bytes that were wrong, a size past this node's (`sync.blob.fetch.failed`) — which is no blob that is `missing`; or — `served`, `received` — the host's own blobs store failed under the call (`sync.blob.failed`, `sync.blobPut.failed`), or — `served` — a stream announced did not go whole: its reader let go, the link closed, the read failed under it / `busy` — `served` or `received`: the unit carried as many transfers as `limits.blobsAtOnce` or `limits.blobsPerPeer` allow, and answered 503 `BUSY`; `fetched`: no peer served the blob and at least one said to wait (429, 503) — no word on the blob, never counted `missing`) |
| `syncom.blob.bytes` | Counter | `By` | `syncom.direction` (as above) — the bytes stored, read, served, fetched, uploaded and received |
| `syncom.blob.duration` | Histogram | `ms` | `syncom.direction` (`uploaded`, `fetched`, `served`, `received`) — how long a blob took to cross a link whole, by whoever counted it `ok`: an upload from its probe to the host's answer, a fetch from a peer's answer to the bytes kept, a blob served from the call to its last piece, an upload received from the call to the bytes stored |
| `syncom.tabs.calls` | Counter | `{call}` | `syncom.result` (`ok` — a follower's call the leader answered, a value or a refusal / `retried` — tried again, the leader gone / `lost` — `ALX_ERR_LEADER_LOST` / `answered` — on the leader: a retry answered from what it kept) — `@alexify/syncom/shared` |
| `syncom.tabs.failovers` | Counter | `{change}` | `syncom.kind` (`promoted` — a follower became the leader / `demoted` — a leader lost the election / `yielded` — elected, could not open, `ALX_ERR_PROMOTE_FAILED`) |
| `syncom.connector.rows` | Counter | `{row}` | `syncom.direction` (`pull` / `push`), `syncom.result` (`pulled` — documents a pull handed over / `applied` — landed as writes / `pushed` — rows the push handler took / `probed` — rows asked of the backend as a probe (`assumed: undefined`), nothing written / `refused` — documents and rows refused by name / `parked` — rows the backend refused, set aside / `conflict` — the backend's state over an edit here, decided / `failed` — a handler or a landing failed, tried again) — `@alexify/syncom/connector` |
| `syncom.mcp.calls` | Counter | `{call}` | `syncom.procedure` (the verb: `query` / `count` / `get` / `changes` / `wait_changes` / `insert` / `upsert` / `delete`), `syncom.result` (`ok` / `refused` — an argument the schema refuses, a `TypeError` / `error` — the collection's own refusal) — `@alexify/syncom/mcp` |
| `syncom.outbox.size` | Observable gauge | `{op}` | — (ops queued for peers, over every dialed peer) |
| `syncom.queue.depth` | Observable gauge | `{op}` | — (writes waiting on, or in, the mutation queue) |
| `syncom.cache.size` | Observable gauge | `{entry}` | — |
| `syncom.catalog.size` | Observable gauge | `{entry}` | — (rows, tombstones included) |
| `syncom.log.length` | Observable gauge | `{entry}` | — (entries retained) |
| `syncom.inflight` | Observable gauge | `{op}` | — (local ops appended and not landed yet) |
| `syncom.deferred` | Observable gauge | `{record}` | — (records whose files wait for the deferred window) |
| `syncom.schema.waiting` | Observable gauge | `{op}` | — (ops held for a newer schema version, `ahead: 'hold'`: the log keeps them, and everything after them, until this node runs it) |
| `syncom.held` | Observable gauge | `{record}` | — (records held in memory after a file write failed, replayed at the next open) |
| `syncom.uploads.pending` | Observable gauge | `{blob}` | — (attachments whose bytes a dialed host still waits for, over every node: what was pushed and has not gone up — failed, waiting for bytes this node lacks, or on its way; the sync plugin's) |
| `syncom.blob.sessions` | Observable gauge | `{session}` | — (write sessions this node holds open for a blob crossing a link: an upload a unit is keeping, a blob being fetched into the store; each holds a part's buffers of the store. The sync plugin's) |
| `syncom.sessions.undecided` | Observable gauge | `{session}` | — (sessions of a host nobody can tell the rights of now: nothing is taken from them or sent to them until the unit's `scopes` answers) |
| `syncom.scopes.waiting` | Observable gauge | `{ask}` | — (hellos and sessions that wait for an answer of the unit's `scopes`, their turn among the 64 at once too: more than those 64 for a while is a store of rights slower than its callers) |
| `syncom.shared.words` | Observable gauge | `{word}` | — (what a hub has to say to the others of a shared log beside its ops and the topic did not take yet: more than a few for a while is a broker that refuses them) |
| `syncom.shared.asking` | Observable gauge | `{hub}` | — (1 while a hub with no place in the topic waits for what the others hold back from the nodes: it may grant what one of them took, so send it no clients) |

The gauges are observable: the SDK reads them when it collects, through a
callback the storage registers at open. The last four are a host's, observed where the `host` plugin is registered. **One storage per meter** for those —
two storages on one meter would observe over each other (the counters and
histograms are fine to share; the SDK merges identical instruments).

`syncom.push.ops` answers three questions with one instrument: its count is
the number of pushes, its sum the ops pushed, and its distribution how many
ops coalesce into one push.

`syncom.replication.lag` is the receiving node's clock minus the op's stamp,
which is the origin's wall clock at commit time — so it includes clock skew
between the two nodes along with transit and queueing. Read it as a trend,
not as an absolute.

Two storages sharing one meter create the same instruments twice; the SDK
returns the same instrument for an identical descriptor, so this is fine.

## On a hub

What a hub's dashboard and audit are built from: `syncom.ops.received` by outcome, `syncom.ops.rejected` by
reason (the kind that held a field, `bound`, `malformed`, `validation`, `scope`, `unreadable`, `forged`,
`unsigned`, `equivocation`, `chain`, `rule`), `syncom.conflicts` by kind, `syncom.ops.limited` by reason (`ops`,
`bytes`, `rate`), `syncom.hello.refused` by code and reason, `syncom.replication.lag`, the `syncom.outbox.size`
gauge, and the `syncom.push` and `syncom.bootstrap` spans nested under wrpc's spans of the calls. Beside them
the sync manager's `hello`, `refused`, `revoke` and `unrevoke` events and the database's `conflict`, `schema` and `error`
events (see [Events and hooks](./events)) say who did what — and `op.actor` who the writer claims to be. Over a
shared log, `syncom.shared.ops`, `syncom.shared.entries` and `syncom.shared.lag` add the topic.

## Timing

`syncom.commit` and `syncom.apply` start when the write **runs**, not when it
was queued: `Database` serialises writes, and time spent waiting on an earlier
write is the caller's contention, not this write's cost. They end after the
`change` listeners have run, because that is what the caller awaits — a slow
listener shows up in `syncom.write.duration`, and it should.

## Log events

Without a `logger` the console hears `warn` and `error`, `false` or `null` silences every line, and a logger that is
given hears every level: one rule wherever syncom takes one — `createDatabase()`, `serveEngine()`, `copyEngine()`,
`rotateAtRest()`, `dropDatabase()`, `mongoSharedLog()`.

What the injected `logger` receives is structured — one object per line with
an `event` field — and the names are a stable surface for a dashboard or an
alert to key on. Every record of a database carries `db`, its name as `syncom.db` spells it (the stored
`name.json` once the open read it: what the open says of its lock — `storage.slot.held`, `storage.lock.takeover` —
is said after it; `open.start` and an `open.step.slow` before that read carry the name `createDatabase()` was given, or the path), and `slot` with several writers; `path` where a record names it is where the database lives,
and a duration is `ms`:

| Level | `event` | When |
| --- | --- | --- |
| error | `log.append.failed` | a group could not be written (`from`, `ops`): its seqs are taken back and its writes, with the group gathered behind it, reject; counted in `stats().log.appendFailures` |
| debug | `log.append.conflict` | several writers: a group's landing met another instance's write (`from`, `ops`, `sids`): its seqs taken back as a failed group's, the write made again — never counted among the failures |
| warn | `log.pinned` | the log is at twice its retention because something keeps an old entry (`length`, `retention`, `floor`): an op held for a newer schema version (`schemaInfo.waiting`), or a reader of the past that is not done; once while it lasts |
| error | `log.roll.failed` | sealing the log failed (a segment or the index not written — the disk full); nothing was lost: the groups stay open and durable, the next append rolls again, and `stats().log.rollFailures` counts it |
| error | `log.flush.failed`, `internal.error` | a bug: the log's write lane or its bookkeeping after an append threw, or a write made at once could not be announced as its group landed (`name: 'log'`); the writes it held are answered all the same |
| warn | `sync.op.malformed`, `sync.op.skew` | a peer's op refused before it was read; the latter also an `error` event (`ALX_ERR_SKEW`) — its own stamp, or one its merge meta holds, beyond `sync.maxSkew` |
| error | `tabs.promote.failed` | an instance of `@alexify/syncom/shared` was elected but could not open the database as the leader (`path`, `attempt`, `err`): the facade's `error` event carries `ALX_ERR_PROMOTE_FAILED`, the election is yielded and asked for again after a backoff |
| error | `tabs.demote.failed` | an instance of `@alexify/syncom/shared` lost the election and could not open the database as a follower (`path`, `err`; the facade's `error` event carries the error): it stands on the writer that lost the lead, whose next write its lock decides. Close it and open it again |
| warn | `tabs.close.failed` | an instance of `@alexify/syncom/shared` could not close what it had done with (`path`, `what`: `the follower`, `the writer`, `the database`, `the named locks`, `a handle of the engine`; `err`): what that held may stand until the process ends |
| warn | `tabs.rebind.failed` | a live thing of the shared facade could not be stopped or made again over the new instance, or a re-read Document could not be read (`path` or `sid`, `err`) |
| warn | `catalog.rows.unsaved` | several writers: the rows an opening instance derived for records that had none could not be laid in the engine (`records`, `err`); they are this instance's all the same, and the next open reads those records again |
| warn | `follow.failed` | a follower, or an instance of several writers, could not read what another instance landed: a record of a page of what it heard (`path`, `count` of the page's that did not read, `err` the page's read where it failed — one line a page, put back and read again after a pause that grows, never dropped), a record outside a page (`sid`), or a page of sids while reading every record again (`count` null; the loss stays open and the reading is made again) |
| warn | `follow.lost` | the change stream of a follower, or of an instance of several writers, ended — an error, a close (`path`, `err`): subscribed again and every record read again; also an `error` event (`ALX_ERR_FOLLOW_LOST`). Once a loss: a stream that ends again before the loss is made good is asked for again after a pause (0.25 s doubled, 30 s at most) and told no more. Again where no stream is to be had when it is asked for: the records are read as of now, and the stream asked for after the pause |
| info | `follow.recovered` | a lost change stream follows again: subscribed, and every record read again over it, whole (`path`, `ms` since the loss, `records` read); a reading that did not finish is no recovery |
| info | `shared.relay.stranded` | several writers over a shared log: the maintenance leader appended to the topic what slots no instance holds had written and never appended (`path`, `ops`) |
| warn | `shared.relay.failed` | several writers over a shared log: the maintenance leader's relay of a slot no instance holds failed — the slot's open, its close, its release, or the append (`path`, `err`); tried again in `writers.relay` ms |
| warn | `shared.append.failed`, `shared.recover.lost` | the shared log (`sync.sharedLog`) refused an append (`topic`, `err`; once per run of failures, also an `error` event `ALX_ERR_SHARED_LOG_FAILED` `append`): nothing more goes out until the recovery appends what the log holds since the watermark; the watermark is below what the log retains (`appended`; `ALX_ERR_SHARED_LOG_FAILED` `lost`): what fell below reaches the other hubs through a snapshot of this one |
| warn | `shared.read.failed`, `shared.cursor.lost`, `shared.entry.failed`, `shared.entry.malformed` | a read of the shared log failed (`topic`, `err`; once per run, read again backed off); the cursor names a position the log no longer has (`cursor`; also `ALX_ERR_SHARED_LOG_FAILED` `gone`): read from the oldest entry; an entry failed to apply (`id`, `attempt`; a rule's third refusal is `ALX_ERR_SHARED_LOG_FAILED` `stuck`, nothing past it taken until `sync.stop()` and `start()`; the engine's is `ALX_ERR_SHARED_LOG_FAILED` `apply` once per run and tried again, backed off); an entry that is no entry of ours (`id`), passed |
| warn | `shared.cursor.unreadable`, `shared.cursor.failed` | the shared log's cursor text does not read (read as none: the topic from its oldest entry) or could not be saved (`err`); with a `node`, the cursor of a slot no instance holds, whose tail the maintenance leader relays: all its log retains goes to the topic again |
| warn | `shared.feed.failed`, `shared.stream.failed` | a `changes` feed's read of the shared log failed (`node`, `err`; read again from its cursor, backed off); `mongoSharedLog`'s change stream on a topic failed (`topic`, `err`): its tails poll |
| warn | `sync.revoked.unreadable`, `sync.revoked.failed` | the scopes taken back from a node (`node`: its row of the `revoked` kv namespace) did not read — its hello is 503 `UNDECIDED` until they are said again — or could not be saved (`err`: `sync.revoke()` or `sync.unrevoke()` rejects with `ALX_ERR_UNPERSISTED`) |
| warn | `shared.word.failed`, `shared.word.unkept`, `shared.word.kept`, `shared.words.unreadable`, `shared.answer.failed` | what a hub has to say to the others beside its ops (scopes taken back, whose a node is, what a host refused): the topic did not take it (`words`: how many wait, by kind — `revoked`, `binding`, `refused`, `ask`, `tables`; `err`) and it is said again after a pause, told once a run of failures of a kind, also `ALX_ERR_SHARED_LOG_FAILED` `word`; the medium did not keep it, and it is said from memory; it was said and could not be let go of (`key`), so the next run says it again; what a run before left did not read; a hub that asked could not be answered (`to`) |
| warn | `shared.word.lean` | what a host refused went to the other hubs without the records it was refused on, the topic having taken no entry with them twice (`refused`: how many ops; `err`): each hub and its clients go by their own log, and an op it cannot be taken out by stands there. A broker's largest entry below a record's size is what to look at |
| warn | `shared.ask.unanswered` | a hub with no place in the topic asked the others what they hold back from the nodes and whose they are, and none told it all in 3 s though others wrote to the topic (`hubs`: the ones that said nothing); also `ALX_ERR_SHARED_LOG_FAILED` `unanswered`. It may grant what one of them took: say `sync.revoke()` again there |
| info | `shared.ask.unanswered` | a hub with no place in the topic asked the others what they keep of the nodes, and nobody answered in 3 s: it is the first, or alone |
| warn | `sync.uploads.unreadable`, `sync.uploads.failed` | dialing side: an entry of the attachments the dialed nodes wait for the bytes of (a key of the `uploads` kv namespace) did not read — `key`, `err` (null for a row that is none); passed: what it named is not uploaded — or could not be written or removed (`err`): the push and the upload go on, and a restart forgets an entry whose write did not land |
| warn | `shared.landed.failed` | a follower could not tell the writer, through the shared log's inbox, of the bytes it kept in the engine's blobs store (`topic`, `digest`, `err`): a writer that dials hosts sends them on at its next look at what waits (a restart) |
| warn | `shared.dropped.failed` | the writer could not tell the topic what it did not take of an inbox entry (`inbox`, `err`): the followers' holds lapse by FORWARD_TTL instead |
| warn | `shared.gaps` | the topic holds ops past what this hub has of their streams (`topic`, `id`, `streams`): not taken; once a stream, also `ALX_ERR_SHARED_LOG_FAILED` `gap` |
| warn | `shared.hole`, `shared.tombstone.failed`, `shared.inbox.trim.failed` | a number the shared log handed out whose entry never came — `mongoSharedLog`'s reader (`topic`, `n`) and the hub that passed it (`topic`, `id`; also `ALX_ERR_SHARED_LOG_FAILED` `hole`); `mongoSharedLog` could not mark a failed or moved append's number a tombstone (`topic`, `n`, `err`: readers wait the gap out for it); the writer could not trim the inbox past its cursor (`topic`, `cursor`, `err`) |
| warn | `sync.prove.refused`, `sync.query.refused`, `sync.count.refused`, `sync.blob.refused`, `sync.blobPut.refused`, `sync.query.scope` | hosting side: a proof of key refused (400 `BAD_PROOF` without a challenge or a signature, 403 `BAD_PROOF` for one that does not check); a query or a count refused (403 `QUERY_DISABLED` where the unit serves none, 403 `UNPROVEN`, 400 `BAD_QUERY` for an entity, a query or an order the cursor refuses); a blob refused (403 `NOT_SERVED` where `allow.blob` is off, 400 `BAD_DIGEST`, 404 `BLOB_NOT_FOUND`, 413 `NEEDS_STREAM` — a blob past what one message carries, asked over a connection without a stream — and for a link: 403 `NO_LINKS`, 400 `BAD_EXPIRES`); an upload refused (`syncom/blobPut`: 403 `READ_ONLY` — a unit that takes no pushes, a hub whose lease was lost — or `NOT_SERVED`, 400 `BAD_DIGEST`, `BAD_BLOB` or `BLOB_MISMATCH`, 404 `NOT_NAMED`, 413 `BYTES_PER_BLOB` or `BLOB_TOO_LARGE`); the scope function threw on a row (`sid`, `err`), left out. A refusal of `syncom/blob` or `syncom/blobPut` names the blob it was about beside `code`, `reason` and `node`: `digest`, `sid`, `name`, `size` as the call said them — a peer's words, so each is null where it is not the shape it should be, and a text is cut to 256 characters |
| warn | `sync.blobPut.removed` | hosting side: an object a peer said it had uploaded to a signed URL (`done`) was proven not to be the digest's bytes, and taken out of the store (`digest`, `sid`, `name`, `node`, `size` — what lay there). The one thing a host removes on a peer's call; answered 400 `BLOB_MISMATCH`, counted `received` / `mismatch` |
| warn | `sync.blob.mismatch` | dialing side: a peer answered `syncom/blob` with bytes whose SHA-256 is not the digest asked (`url`, `node`, `digest`) — dropped, the next peer asked |
| info | `tabs.promoted`, `tabs.demoted` | an instance of `@alexify/syncom/shared` became the leader (`path`, `generation`, `first`: the first lead or a failover) or lost the election and follows again (`path`, `generation`) |
| debug | `sync.peer.connected`, `sync.peer.disconnected` | dialing side: a host answered this node's hello, again after every reconnect (`url`, `node` the host's id), and the link to it went down (`url`, `node`, null before the first hello) |
| debug | `sync.session.open`, `sync.session.close` | hosting side: a peer greeted on its connection (`node`, `principal` its user's id or null, `scopes` it was granted), and that session over (`node`, `principal`): its connection closed, another hello in its place, its identity over. A read that carries its hello opens none |
| info | `sync.bootstrap` | dialing side: a state was fetched whole from a host, or of `scopes` granted since (null for all): `url`, `node`, `records`, `pages`, `ms`; also a `bootstrap` event and the `syncom.bootstrap` span |
| info | `sync.scopes.forgotten` | dialing side: records of the `scopes` this node lost were taken out of it (`url`, `records`: how many), behind `ALX_ERR_REVOKED` and without an `onRevoke` hook. No op says it, so no other line does |
| info | `sync.revoke` | scopes taken back from a node (`node`, `scopes`, `via`: `local` for `sync.revoke()` here, `shared` for one folded from the shared log) |
| info | `sync.unrevoke` | scopes given back to a node (`node`, `scopes`, `via` as above) |
| info | `attachments.sweep` | `db.attachments.sweep()` ran: the blobs the store held (`blobs`), the digests marked (`marked`), the blobs removed (`removed`; none under `dryRun`), the puts in flight kept (`pending`), the published copies taken back (`unpublished`; only over a store that publishes), the write sessions nobody finished that were collected (`sessions`; none under `dryRun`), `ms` |
| warn | `attachments.sweep.failed` | `db.attachments.sweep()` failed halfway — the store, on a list, a removal or a copy taken back: what it had TAKEN by then (`removed` blobs, `unpublished` copies — they are gone), `dryRun`, `ms`, `err`. The failure is thrown to the caller as it came; no `attachments.sweep` line follows |
| warn | `attachments.sweep.unread` | `db.attachments.sweep()`: a tag's copy of a record does not parse (`tag`, `sid`, `err`): it names no blob, and the record reads at that tag no more; the sweep goes on. A `tags.json` that does not read is no line of its own: the sweep takes nothing and rejects with `ALX_ERR_CORRUPT` (`attachments.sweep.failed` says it) |
| warn | `attachments.register.invalid` | `db.attachments.list()` found a register that is no register on the record (`sid`, `name`: a digest that is none, a length out of bounds, an encoding unknown — a peer wrote it), left out; once per register |
| warn | `attachments.publish.failed` | `db.attachments.put(…, { access: 'public' })` or `publish()`: the register landed and the published copy could not be laid — the first `url()` lays it (`digest`, `err`) |
| warn | `sync.blob.fetch.failed` | dialing side: a peer that was asked for a blob (`syncom/blob`) did not serve it, and not because it lacks it (`url`, `node`, `digest`, `outcome`: `'failed'` — a stream that broke on its way, a link's failure, an answer that is none — `'busy'` — it said to wait, 429 or 503 — `'large'` — it named a size past what this node takes; `err`, what it said) — the next peer is asked, and the fetch rejects only where none served the blob. A peer that says the blob is not there (404, 403) is no line, and bytes that are wrong are `sync.blob.mismatch` |
| warn | `sync.blob.keep.failed` | dialing side: the bytes of a blob fetched from a peer (`syncom/blob`), checked by digest, could not be kept in this node's blobs store (`digest`, `err`); answered all the same, fetched again next time |
| warn | `sync.revoke.unread`, `sync.undo.failed` | dialing side: a record could not be read while the records of a revoked scope were forgotten (`sid`, `err`), skipped; an op a host refused could not be undone (`url`, `sid`, `err`): it stands here |
| warn | `sync.push.refused`, `sync.snapshot.refused`, `sync.changes.refused`, `sync.snapshot.failed` | hosting side: a call refused by code (`code`, `reason`, `node`) — a push the unit does not take (403 `READ_ONLY`: `allow.push` false) or that a hub which cannot write forwards nowhere (503 `READ_ONLY`), a snapshot or a feed the unit does not serve (403 `NOT_SERVED`), a snapshot the shared log did not answer for (503 `SHARED_LOG`: the marker not appended or not reached in time, `sync.snapshot.failed` with the `err`) |
| warn | `sync.blobPut.failed` | hosting side: the bytes a peer uploaded (`syncom/blobPut`) were not kept through no doing of the peer's (`reason`, `digest`, `sid`, `node` — the peer — `err`) — `STREAM_STALLED`: the transport failed the stream on its way; `STORE_FAILED`: this host's blobs store failed. Answered 503, no refusal; the peer sends the bytes again |
| warn | `sync.blob.sign.failed` | hosting side: the blobs store could not sign a URL for a peer that asked for one (`unit({ direct })`) — the bytes are served over the link instead; a link for a reader (`link: true`) is refused, 503 `SIGN_FAILED` (`digest`, `sid`, `node` — the peer that asked — `err`) |
| warn | `sync.blob.publish.failed` | hosting side: the published copy of a public attachment could not be laid — after an upload this host took, or for a link a peer asked: the upload stands, the link is a signed one where the host signs them (`digest`, `sid`, `node`, `err`). Said once a run of failures: a unit says it again only after a copy was laid or found — a bucket that is away failed for every upload and every link, and each line said the same |
| warn | `sync.blob.public.failed` | hosting side: the rule a unit goes by — its `direct.isPublic`, else the node's `attachments({ isPublic })` — threw for an attachment: it is not public for that call (`digest`, `sid`, `node`, `err`) |
| warn | `attachments.public.failed` | the node's rule of what is public (`attachments({ isPublic })`) or a call's (`url`, `publish`, `sweep`) threw for an attachment — nothing is published for it (`sid`, `name`, `digest`, `err`); a sweep says it once, for the first register it threw for |
| warn | `sync.blobPut.sign.failed` | hosting side: the blobs store could not sign a URL for a peer's upload (`unit({ direct })`) — the probe is answered without one, and the bytes come over the link (`digest`, `sid`, `node`, `err`) |
| warn | `sync.direct.failed` | dialing side: a URL a host answered did not give or take the bytes (`sync.direct`): `url` (the PEER's), `digest`, `direction` (`'download'` or `'upload'`), `reason` — not asked (`'url'`), another status (`'status'`, `statusCode`), no byte for `timeout` ms (`'stalled'`), the platform's fetch failed (`'network'`), bytes that came and were not the digest's (`'mismatch'`), an upload the URL took and the host does not find (`'absent'`) — and `cause`: `{ name, code }` of what the fetch threw, or null. Never its message nor the error itself: a fetch names the URL it could not reach, and that URL is signed. The bytes go over the link, and that host is asked for no URL until its next hello (`peers()[i].direct` says so meanwhile) |
| warn | `sync.snapshot.stream.failed`, `sync.blob.stream.failed` | hosting side: the bytes of a snapshot page or a blob sent over a binary stream could not be written (`err`: the transport closed, an input it refused — or, for a blob, the store's read failed under the stream; a blob's says `digest`, `sid`, `node` too); the stream is let go of, the peer asks again |
| warn | `sync.blob.failed` | hosting side: this host failed to look for a blob under `syncom/blob` or `syncom/blobPut` (`digest`, `sid`, `node` — the peer — `operation`: `'size'`, `'read'`, `'has'` or `'check'`, the ask of the blobs store that failed; `'record'` where the record that names the blob did not read, `'scope'` where the scope function threw for it; `err`, what it failed with). Counted `failed` in `syncom.blobs` under `served` or `received`, answered 503 `STORE_FAILED`, no refusal: a fetch asks the next peer, an upload is sent again |
| warn | `clock.skew.ignored` | a record holds a stamp beyond `sync.maxSkew` (taken under `maxSkew: Infinity`, or before merge metas were checked): not observed into the clock, so a write to the record stamps below it and loses the fields it holds; once per record (`sid`, `ts`, `ahead`) |
| warn | `sync.op.forged`, `sync.op.unsigned` | a page with ops refused for their signature, once per page with the count; also an `error` event (`ALX_ERR_BAD_SIGNATURE`, `ALX_ERR_UNSIGNED`) |
| info | `sync.word.taken` | the word of the host this node reads (`from`) on a state it joined was taken, for `streams` streams: their ops up to the seq it names are counted as here |
| warn | `sync.word.refused` | streams of such a word were not taken: `missing` a proof, or with one that does not check (`forged`), the first 32 named (`streams`); also an `error` event (`ALX_ERR_WORD_UNPROVEN`) |
| warn | `proofs.unreadable` | a file of the kept proofs of streams did not parse (`shard`, `err`): the streams in it are unproven to whoever reads this node, until their next op |
| warn | `sync.op.equivocation` | a page with ops refused as equivocation — another op than the one held at its seq (`reason: 'seq'`), or one whose `prev` is not the fingerprint held at the seq before it (`'chain'`) — once per page with `origin`, `scope`, `seq`, `held`, `received` and the count; also an `error` event (`ALX_ERR_EQUIVOCATION`) |
| warn | `sync.op.rejected`, `sync.op.invalid`, `sync.op.unreadable`, `sync.op.encrypted`, `sync.op.lens` | a peer's op not applied here, by reason |
| error | `sync.unit.failed`, `sync.read.failed` | hosting side: a function of the unit's threw (`option`: `actor` or `forward`; `node`, `err`), and the push is 500 `UNIT_FAILED`; a peer's `query` or `count` failed at this host (`procedure`, `node`, `err`), and it is told 500 `READ_FAILED` and nothing of why |
| error | `sync.principal.unnamed` | hosting side: a principal without an `id` (a string) greeted a unit that binds nodes to users (`node`): the transport's `authenticate`, or `unit({ nodes: 'app' })`, is what to look at |
| warn | `sync.node.unread` | hosting side: whose a node is could not be read or written (`node`, `err`): the hello is 503 `UNDECIDED`. With `err` null its row is torn: nobody may greet as it (403 `NODE_CLAIMED`) until `sync.release(node)` |
| info | `sync.node.bound`, `sync.node.released` | hosting side: a node its first user's from now on, or nobody's again (`node`, `principal` the id of the user it is or was) |
| warn | `sync.scopes.failed` | hosting side: the unit's `scopes` function threw or did not answer in 30 s, the wait for a turn among the 64 at once included (`node`, `err`): nobody can tell what the peer's user may have, so nothing is taken from it or sent to it until the function answers. One line in 10 s at most, `failures` how many there were since the last |
| info | `sync.session.cut` | hosting side: a session narrowed or ended (`node`, `principal` its user's id, `reason`, `scopes` what went), as the [`session`](./events) event says |
| warn | `sync.op.refused`, `sync.op.scope`, `sync.hello.refused` | hosting side: ops of a peer refused — outside its scopes (`sync.op.scope`: the scope function threw on a pushed record, and the op was refused), forged, unsigned, equivocating — a call refused by code |
| warn | `sync.gaps`, `sync.push.gaps`, `sync.error`, `sync.outbox.dropped`, `sync.record.malformed`, `sync.record.skew`, `sync.record.encrypted`, `sync.record.kind` | a page with gaps (received, or answered by the host to a push), a failure on the way to a peer (`ALX_ERR_REWOUND` and `ALX_ERR_UNDELIVERABLE` among them; with `url` null and a `node`, a write of this node's that another hub of the shared log reports refused, `ALX_ERR_WRITE_REFUSED`), a dropped backlog, a snapshot record left out, a field of a kind this node has no plugin for |
| error | `log.segment.unreadable`, `log.open.unreadable` | the log lost a file, or a line inside a journal: what it held is gone from this node (counted in `droppedTs`); an open group file that failed its checksum is kept under `log/corrupt/` (`kept`) |
| error | `log.segment.missing` | the sealed segments on disk skip seqs — `from` to `to` — that the floor or the segment before says the log holds: a file gone; what it held is gone from this node (counted in `droppedTs`) |
| warn | `log.epoch.new` (when a log was there) | the log changed epoch; said by a copy too, of a source whose log lost entries and has no index that reads |
| info | `log.open.torn` | a journal's last line did not read: its append was never acknowledged, so nothing that was answered is lost |
| warn | `storage.lease.late` | a renewal of the lease the database is held by — the lock key's beat, a slot's, the engine's own (MongoDB) — failed (`path`, `err`): tried again every `lock.poll` ms while two thirds of `lock.staleAfter` are left since the last that landed, then `storage.lease.lost`; once per run of failures, also a `lease` event (`late`) |
| info | `storage.lease.renewed` | a renewal landed after a run of late ones (`path`): said once a run, as `late` is |
| error | `storage.lease.lost` | the lease the database is held by — the lock key's, a slot's, the engine's own (MongoDB) — went to another instance — not renewed in time, or taken (`path`, `err`): the database is read-only from here on; also an `error` event (`ALX_ERR_LEASE_LOST`) |
| error | `storage.unpersisted` | logged ops whose record files could not be written, held in memory until the next open (`sids`, the first 32, and `count`); also an `error` event (`ALX_ERR_UNPERSISTED`) |
| warn | `storage.slot.unnamed` | several writers: a node's own state — a local document, a registered node — written in a slot the process did not name, the first free one of the pool (`slot`, `what`): another free slot after a restart finds none of it, and another process in this one reads it; told once an instance — name the instance (`writers.instance`) |
| info | `storage.held.landed` | several writers: a batch whose landing failed (a peer's page) landed again — in the background, or ahead of a local write of one of its records (`records`) |
| warn | `storage.held.failed` | several writers: landing again what failed to land did not land yet (`batches`, `err`): tried again after a pause that doubles, 30 s at most |
| warn | `storage.piece.unremoved` | a piece of a large record (`<sid>~<n>.json`) its file no longer names could not be removed (`sid`, `name`): left on disk, written over when the record's counter reaches it again |
| warn | `catalog.skipped`, `catalog.lens`, `catalog.save`, `catalog.search`, `snapshot.skipped` (`reason: 'scope'` when the scope function threw on the record), `replay.skipped`, `record.shadowed`, `record.refresh` | derived state could not follow a record (`catalog.search`: the injected text index threw); a field shadowing a method; a live `Document` not refreshed after a change, a read hook having thrown |
| warn | `pipeline.position.lost`, `pipeline.read.failed` | several writers, a pipeline over the shared log: the topic no longer has its position (`name`, `cursor`; every record handed over again); a read of the topic failed and is read again, backed off (`name`, `cursor`; once a run of failures) |
| warn | `listener.error`, `watch.error`, `hook.failed`, `pipeline.failed`, `pipeline.checkpoint.unreadable`, `cleanup.failed`, `schema.drift` | an event listener, an advisor or a watcher threw (a `watch()`'s `onError` too); an `afterWrite` hook failed after a bulk write landed (`hook`, `method`); a pipeline's handler threw (`name`, `eventId`); a pipeline's checkpoint did not parse (`name`; every record handed over again); a cleanup sweep on its timer threw; two builds of one schema version |
| info | `dump.export` | `exportPages()`, and so `exportJSON()` and what `migrateStorage({ mode: 'merge' })` reads, is over: `records` and `pages` handed out, `meta`, `whole` (false where the caller left the loop, or a page failed, before the last one), `ms` (the caller's own work between two pages is in it) |
| info | `dump.export.blobs` | `exportBlobs()` is over: the `blobs` handed out, how many the dump names and this node does not hold (`missing`), `whole` as above, `ms` |
| info | `dump.import` | `importJSON()`, or the receiving side of `migrateStorage({ mode: 'merge' })`, is done: `mode`, `from` (the node that made the dump, null where it names none), `records`, the attachments' `blobs` brought and `missing`, `forced` (a dump of another schema hash was taken by `force: true`), `ms` |
| warn | `dump.import.failed` | an import, or such a move, failed or was stopped by its `signal` halfway: how many `records` had landed `of` how many (null for a move, which reads its source a page at a time) and how many `blobs` had come, `mode`, `from`, `ms`, `err`. What landed stays, and the same again goes on from there. What is refused before anything lands (an argument, `ALX_ERR_SCHEMA_MISMATCH`) is the caller's alone, no line |
| warn | `dump.blobs.missing` | an import, or a `migrateStorage({ mode: 'merge' })`, brought records whose attachments' bytes are nowhere here (`blobs`: how many; the result's `missing` names them); or an `exportBlobs()` handed out a dump's files without the ones this node does not hold |
| info | `branch.fork`, `branch.merge`, `branch.drop` | a `branch()` is made, said by the parent (`path`, `node` the branch's, `tag` it was forked at or null, `records`, the attachments' `blobs` and `missing`, `ms`); a `merge()` is done, said by the side that took it (`from`, the source's node; `ops` applied, or `joined: true` and the `records` of its state; `pages`, `blobs`, `missing`, `ms`); a branch is dropped (`path`) |
| warn | `branch.merge.failed` | a `merge()` failed or was stopped by its `signal` halfway (`from`, `ops`, `records`, `pages`, `joined`, `blobs` as they had landed by then, `ms`, `err`): what landed stays, and the same merge goes on from there |
| warn | `branch.sweep.failed` | a `branch()` that failed could not take away what it had made (`path`, `err`): the files stay, and the next `branch()` there is refused for a path that holds some |
| warn | `branch.blobs.missing` | a `branch()` or a `merge()` handed over records whose attachments' bytes neither side holds (`from`: the source's node id; `blobs`: how many); not for a fork with `attachments: false` |
| warn | `handle.unlogged` | a text handle's flush (`openText()`) could not be logged — the append failed, a hook or a validator refused — and its edits were dropped (`sid`, `field`, `edits`); written whether or not anything listens to the handle |
| warn | `handle.flush.failed` | a text handle's flush that nobody awaited (the window's, the pending bound's) failed after its append — an `afterWrite` hook threw (`sid`, `field`, `err`): the edits stand; an awaited flush rejects with the error instead |
| info | `engines.copy` | `copyEngine()`, and so `migrateStorage({ mode: 'copy' })` and `rotateAtRest()`, is done: `path`, `targetPath`, the engines' names (`from`, `to`), what was copied (`records`, `pieces`, `copies`, `kv`, `entries`, `blobs`), `lost` (whether the source's log held entries that did not read: they are not in the copy), `ms` |
| warn | `engines.copy.unread` | the source of a copy holds what does not read (`path`): `what: 'tags'`, its `tags.json` (`err`; copied as it is, without the copies its tags keep), or `what: 'record'`, records carried as the text they are, without their pieces (`count`, and `sids`, the first 32). A segment of the log that does not read is not in the copy, said as an open says it: `log.segment.unreadable` |
| info | `engines.copy.swept` | the target of a copy held one cut short by a crash, and it was taken away (`path`) |
| warn | `engines.copy.cleanup.failed` | a copy could not clean up behind itself (`path`, `targetPath`, `step`: `a lock`, `the source`, `the target`, `what was written`; `err`): the error thrown is the copy's own |
| info | `database.moved` | `rotateAtRest()` is done: the database at `path` opens there no more (`ALX_ERR_MOVED`), and is at `to` (`{ path, engine }`) |
| warn | `engines.serve.close.failed` | `serveEngine(engine, port, { logger })`: a port that closed and a database, lock, lease or subscription it held could not be let go of (`err`); every other one was |
| warn | `engines.serve.refused` | `serveEngine({ logger })`: a call of the other side the served side refused — what the contract does not shape, a store it has not, a subscription id used twice, a port past 1 024 databases (`store`, `method`, `err`); the other side is answered the same `ArgumentError` |
| warn | `locks.release.failed` | a named lock of `db.locks` (`@alexify/syncom/locks`) could not be let go of once its `fn` settled, or at `close()` (`lock`: its name, `err`): the medium failed; the lock is stale once its holder's beats stop, or lapses with its lease (MongoDB), and another instance takes it then |
| warn | `locks.sweep.failed` | the sweep of the `locks` kv namespace — the counts of the names nobody asked for in a week, taken out at an instance's first release and again once as many releases went by as the namespace held keys at its last sweep (256 at least), and by the instance that leads the maintenance (once it comes to lead, then a day apart) — failed (`err`): the medium's failure; no lock and no release is affected, and the next sweep that is due tries again |
| info | `storage.slot.held` | several writers: this instance holds a slot (`path`, `slot`, `ms` — how long it asked, `token` of the grant); `slot` is on every log record of the instance from here on |
| info | `storage.lock.takeover` | a database's lock was taken over from a holder that is gone — the lock key, MongoDB's lease, or a slot (`slot` then) — never one let go of (`path`, `holder`: `{ pid, host, since, ttl }` of the stale lock as it named itself) |
| warn | `storage.lease.fenced` | the lock key's holder could not beat within two thirds of its lease (a blocked event loop, a sleep, a clock that jumped), took its lock again and writes on (`path`) |
| info | `uniques.backfill` | a unique key came to be reserved by the storage and its values were laid (`entity`, `key`, `values`, `duplicates`, `unsaid` — the duplicates past the first 32, which have no `uniques.duplicate` line of their own) |
| warn | `uniques.duplicate` | the backfill of a unique key found a value two records hold: the smallest sid keeps the reservation (`entity`, `key`, `sid` — the record without it, `other` — its holder; never the value). Also a `conflict` event, which nobody can hear yet at an open, and `syncom.conflicts` (`unique`) — the first 32 a backfill finds; a `conflict` event for every one |
| info | `storage.temp.swept` | a writer's open took the temporary files a crash left of atomic writes out of the database's directories (`path`, `count`); said only where there were any — a close stops a sweep still on its way, before the lock goes, and the next holder sweeps the rest |
| debug | `open.start`, `open.done`, `close.done` | the life of a database: an open begun (`path`, `engine`, `writers`: `one` or `many`, `readOnly`) and done (`path`, `rows` of the catalog, tombstones among them, `replayed`, the log's entries applied again, `ms`), a close done with nothing failed (`path`, `ms`). An open or a close that failed is not `done`: its error is the caller's |
| warn | `open.step.slow` | a step of `createDatabase()` has run for five seconds and is not done (`path`, `step`: `the engine`, `the lock`, `a slot`, `the <name> plugin`, `the log`, `the catalog`, `the replay`, `the unique keys`; `ms`): said once a step while it runs, so an open that waits says for what — under `lock: 'wait'`, another instance's lock |
| warn | `close.step.slow` | a step of `close()` has run for five seconds and is not done (`path`, `step` — `a block of the database`, `replication`, `the named locks`, `the maintenance`, `the landings, the catalog and the log`, `what was heard`, `the lock`, `the engine`…, `ms`): said once while it runs, so a close that hangs says where |
| warn | `storage.temp.sweep.failed` | that sweep failed (`path`, `err`): the medium's failure; the files stay for the next open, nothing else is affected |
| info | `open.duplicate.closed` | `closeDuplicates`: the writer of this process open at the same path was closed for this one (`path`) |
| warn | `name.unreadable` | `name.json` of a database does not parse (`path`, `err`): read as no name, written again by the writer |
| warn | `uniques.count.failed` | the engine's count of the reservations behind `stats().uniques.reservations` failed (`err`): the number stays what it was, and the engine is asked again a minute on |
| warn | `uniques.sync.failed` | the reservations of a collection `removeCollection()` let go of could not be dropped from the engine (`entity`, `err`): the medium failed; the next open drops them against the marker (`uniques/keys.json`) |
| warn | `maintenance.ask.failed` | several writers: the named lock `@maintenance` could not be asked for (`err`): the medium failed; asked again a second later — said once a run of failures |
| info | `maintenance.ask.recovered` | several writers: the named lock `@maintenance` was granted after a run of asks that failed (`failures`, how many) |
| warn | `maintenance.live.failed`, `maintenance.stop.failed`, `maintenance.told.failed` | several writers: a live thing of the maintenance (`db.maintenance.live(make)`: a pipeline, a cleanup's timer, the application's own) threw as it was made again at a change of the lock, or the stop it had answered threw, or the database's telemetry threw as it was told of the change (`err`); the others are made and stopped as ever, and nothing of it is an unhandled rejection |
| info | `maintenance.leader` | several writers: the named lock `@maintenance` changed hands here — granted (`leader: true`, `token` its fencing token) or lost (`leader: false`), a loss with its `reason` (`lost`: taken, or its renewals gave up; `lease`: the instance lost its slot, and gave the lead up with it) and `err` |
| warn | `open.release.failed`, `open.close.failed`, `open.unmark.failed` | an open that failed could not release its lock, close its engine (a `blobsEngine()`'s inner one too), or (several writers) take off the mark it made of the database (`err`) after it; the open's own error is the one thrown |
| warn | `open.duplicate.close.failed` | `closeDuplicates`: the writer of this process open at the same path could not be closed (`err`); the open goes on, its lock decides |
| warn | `edits.unlogged` | `close()` flushed every open text handle and some could not be logged (`handles`, `edits`); the storage closes all the same |
| warn | `log.journal.unrewritten` | a group's append failed, or a scrub reached its journal, and the journal could not be written again whole (`file`, `first`, `reason`): a group's line is not there to reuse and the log did not answer its whole range (a proxy sends the scrubbed entries alone); the journal stays as it is, and a reopen reads the line only where no later group shadows it |
| warn | `log.corrupt.unscrubbed` | a purge could not list the evidence copies under `log/corrupt/` (`count`: the records it took, `err`): what was purged may lie in one of them still. The purge itself stands |
| warn | `telemetry.unusable` | what `createDatabase({ telemetry })` or `createTelemetry()` was given records nothing (`what`: `api`, the whole of it, `tracer`, its spans, or `meter`, its metrics; `err`: what it threw, null where it lacks the methods): the database opens and works without |
| warn | `log.segment.unscrubbed` | a purge reached a sealed segment that does not read whole (`file`, `sid`, `reason`), so it was not written again: the payload stays in it until the segment is compacted away |
| warn | `log.row.unreadable` | a row of the log in a native engine (SQLite) did not parse at open (`seq`): counted in `corrupt`, left out, `lost` — what the log holds is less than it held |
| warn | `log.meta.unreadable` | the log's index or segments row in a native engine (SQLite) did not parse at open (`key`): read as none — the log replays from what its rows hold |
| warn | `catalog.row.unreadable` | a row of the catalog table in a native engine (SQLite) did not parse at open (`sid`): the catalog is read as none and rebuilt from the records, every row replaced |
| info | `log.corrupt.scrubbed` | a purge removed an evidence copy under `log/corrupt/` that named the sid (`file`, `sid`): the copy does not read, so nothing could be stripped from it |
| warn | `editor.binding` | an editor binding (`@alexify/syncom/editor`) failed to send a delta or to reload, or its editor refused a peer's change, and has no `onError`; it reloads the editor from the field (five in a row stop it: `onStop`) |
| warn | `editor.cursors`, `editor.undo` | an editor adapter (ProseMirror, CodeMirror, Quill) failed to show the room's cursors or publish its selection, or an undo/redo command failed, and has no `onError` |
| warn | `editor.unfit` | an editor cannot hold what the field does (a mark or a node a ProseMirror schema lacks, a table's cells in Quill): the document leaves it out and the next edit sends that to every peer (`ops`: the ops of the difference); once per binding, without `onUnfit` |
| warn | `editor.stopped` | an editor binding stopped, after five failures in a row or a first load that failed (`err`: the last one), and has no `onStop`: what is typed in the editor from then on is kept nowhere |
| warn | `sync.presence.rooms` | hosting side: a peer whose user's rights could be told again could not be put back into its presence rooms (`node`, `err`: the transport holds no more for the connection): it is told to greet again |
| warn | `sync.presence.send` | a presence update could not be sent to a peer (`url`); the next renewal tries again |
| warn | `presence.renew.failed` | a presence instance could not renew this node's state (`err`: its signer, say); the next renewal tries again, and a throwing `update` or `change` listener is `listener.error` |
| warn | `sync.presence.refused`, `sync.presence.receive` | a host refused a peer's presence update (`node`, `reason`: `HELLO`, `PRESENCE_RATE`, `PRESENCE_MALFORMED`, `PRESENCE_SCOPE`, `PRESENCE_FORGED`, `PRESENCE_UNSIGNED`, `PRESENCE_UNPROVEN`, `PRESENCE_UNDECIDED`; also a `refused` event); a host's relay could not be taken (`url`) |
| warn | `identity.rekeyed` | a directory from before signing: `node.json` held a UUID, the node is now its signing key (once) |
| error | `tags.unreadable` | `tags.json` unreadable — kept as `tags.corrupt.json`, the storage open without tags until it is repaired |
| warn | `tags.dropped`, `sync.node.unreadable` | a `tags.json` line dropped (`reason`: `name` — not of the sid form, at open; `catalog` — the tag's catalog unreadable, found at open for the newest tag and at its first read for an older one); a registry entry that cannot be read, skipped |
| info | `schema.migrated` | `migrate()` moved records of an older version to this one: `version`, how many (`migrated`), the fields laid again by kind (`counters`, `sets`, `lists`, `texts`, `trees`), `ms`; no line where none had to be |
| warn | `schema.migrate.failed` | `migrate()` failed once it had moved some records: the same fields, and `err`. They stay migrated, and the next run goes on from there |
| info | `schema.upgrade`, `schema.changed`, `schema.held`, `record.repaired` | what a reopen found about the schema; a record rebuilt from the log |
| info | `connector.rebuild`, `connector.stream.ended` | a connector asking the backend about every record of its collection: no checkpoint to resume the push from (`name`, `records`); the backend's stream said END — followed again after the backoff (`name`) |
| warn | `connector.cancel.failed` | a connector canceled as its database closed failed to cancel (`name`, `err`); the close goes on |
| warn | `connector.failed`, `connector.checkpoint.unreadable`, `connector.checkpoint.failed`, `connector.document.malformed`, `connector.document.refused`, `connector.conflict.unexpected`, `connector.resolve.failed`, `connector.stream.malformed`, `connector.stream.stop` | a connector's handler, or the landing of what it answered, threw (`name`, `direction`, `retryIn`, `err`; also its `error` event, `ALX_ERR_REPLICATION_FAILED`; tried again after the backoff); its checkpoint text does not read (read as none) or could not be saved; a pulled document that is no document (`index`, `sid`), left out; a document or a row refused by name (`direction`, `sid`, `reason`, `err`; also its `refused` event) — another collection's record, a sealed one, no JSON, a modifier that threw, the engine's refusal, a row the backend refuses by name — the rest of the page landing; a conflict the backend answered for a row the push did not carry (`sid`), left alone; the application's `resolve` threw (`sid`, `err`): the backend wins; a stream signal that is no page; the stream's stop threw |
| info | `database.drop`, `collection.remove`, `collection.removed`, `pipeline.rebuild` | the destructive operations said out loud: `drop()` and `dropDatabase()` (`path`); `collection.remove()` done (`entity`, `purge`, `removed`); `removeCollection()` (`entity`); a pipeline handing every record of its source over (`name`, `records`) |
| debug | `catalog.rebuild`, `durable.noop`, `log.epoch.new` (a brand-new log), `schema.lens.issues`, `cleanup.sweep` (`folded`, `dropped`, `skipped`, `ms`), `attachments.sweep.removed` (`digest`: a blob a sweep removed), `attachments.sweep.unpublished` (`digest`, `variant`: a published copy a sweep took back), `catalog.rows` (several writers' open: `taken` as the engine kept them, `derived` from records with none of this build, `gone`), `tombstones.orphans` (`count`: folded tombstones whose record was there, taken away), `uniques.orphans` (`count`: reservations a conflict found no holder of, let go of), `locks.swept` (`count`: the counts of names unused for a week taken out), `engines.serve.failed` (`serveEngine({ logger })`: a call the served engine failed — `store`, `method`, `err`, its cause handed on to the other side) | routine |

## Failures

Telemetry never breaks a write. A tracer that throws, a tracer that does not
call back, a span whose `end` throws, a meter whose factories throw, an
instrument that throws on use — each is contained, and the write goes through
exactly once. The one thing that is *not* swallowed is an error thrown by the
work a span brackets: that is the write's own failure and it propagates as it
always did. The hostile-implementation cases are in `tests/telemetry.test.js`.
