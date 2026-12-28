# src/pipeline/CLAUDE.md — Pipelines

A handler over every change of a collection, at least once, in order, with a checkpoint. The rules of the core are in [src/CLAUDE.md](../CLAUDE.md); what holds for the whole repository is in [CLAUDE.md](../../CLAUDE.md).

## Layout

```
src/pipeline/pipeline.js  @alexify/syncom/pipeline — createPipeline(db, { name, source, handler, leader }): the `transaction` events of the
                          source's records handed to the handler inside one transaction each, the turn's eventId kept in the
                          `pipeline` kv namespace, a reopen replayed from `log.since(checkpoint)` or rebuilt; a failure stops it
                          before the turn; with several writers the turns are the shared log's topic, read through the seam —
                          requires symbols.js, engine.js, errors.js, hooks.js, sleep.js, many-writers.js only
```

## Rules

- **At least once, in order, never skipped; checkpointed after the write.** A turn's batch is handled inside one
  transaction; the checkpoint (the turn's `eventId`, which the `transaction` event carries) is written after the
  transaction landed, so a crash between hands the turn over again, never skips it. A handler that throws STOPS the
  pipeline before the turn (`halt`): the checkpoint stays, the database's `error` event carries `ALX_ERR_PIPELINE_FAILED`
  (`name`, `eventId`, `cause`), `errors` keeps the newest twenty, and `start()` hands the turn over again — the
  checkpoint never moves past a turn the handler did not finish. A replay from the log hands the sids alone
  (`changes: null`); where the log cannot resume, every record of the source once (`rebuilt`) — both `PAGE` (500) sids
  per batch (`paged`), one transaction each, the checkpoint after the last page alone (`final`): a failure in the
  middle starts the replay over. A live turn that comes while one is handled joins the live batch waiting (`push`:
  the sids each once, the changes in order, the newer `eventId`) while it holds under `PAGE` sids — one live batch waits
  at a time. A checkpoint that does not parse is `pipeline.checkpoint.unreadable` and a rebuild. The source of a
  change is its row's collection — a tombstone's row keeps it — or, of a purge, the change's `type`. Reads of the
  target are never held up (RxDB's `awaitBeforeReads` was refused: a read that waits for a write that waits for the
  read).
- **Under `leader`, the leading instance alone, and nothing of `/shared` required.** `leader` is what `openShared()`
  answers, duck-typed (`db`, `isLeader()`, `live()`), `db` its instance: `start()` subscribes through `live()`, whose
  `make(db)` runs at once and at every change of instance — where the instance leads it binds that database (its kv
  namespace, its seam, its logger: `bind`) and follows it from the checkpoint the engine's kv holds, so the next
  leader resumes where the last one left; the stop it answers marks the binding `gone`, takes its listener off and
  drops its queued batches. `live()` calls the old stop a microtask AFTER the new `make`, so nothing is shared
  between two bindings but the queue (each item carries its binding) and `bound` moves only to the newest. A batch
  of a binding let go of that fails is nobody's to tell (no `ALX_ERR_PIPELINE_FAILED`): the next leader hands the turn over —
  at least once, as after a crash. A started pipeline on a follower is not `stopped`: it waits for the lead.
- **With several writers the turns are the shared log's, never an instance's own.** A slot's op log holds that
  instance's ops alone and is another epoch at every leader (it handed the handler a part of the writes, and every
  record again at each change of leader), so under `writers: 'many'` `createPipeline` asks for `leader`
  (`db.maintenance`) AND a shared log (the seam's `topic()`: the sync plugin's SharedHub, null without
  `sync.sharedLog` — ALX_ERR_MANY_WRITERS `pipeline`) and `follow` starts `readTopic` in place of the `transaction`
  listener: `topic.turns(cursor, signal)` an entry a time (`{ id, node, sids }`), each through `take` — the sids
  whose row is the source's or not there yet read again from the engine first (the seam's `refresh(sids)`, behind
  what was heard: the appender landed them before it appended, this instance may not have heard; not for this
  instance's own entries, `turn.node === binding.origin`), then the ones of the source pushed as
  `{ sids, changes: null, replay: false }` with the entry's id as `eventId`. The checkpoint is `{ topic, at }`
  (`positionOf`: one writer's `eventId`, or another topic's, is no position here), saved after a batch that handed
  something over and every `PASS_EVERY` turns that handed nothing (`isSaved` on the queue's item, counted by turn,
  never by batch: turns join one batch). No position, or one the topic no longer has (the hub's `gone`), is
  `rebuildAt`: the position is a marker the hub appends (`topic.position()`) BEFORE `refresh(null)` reads every record
  again — an instance appends after it landed, so nothing at or behind that position is missing from the reading —
  never a position taken after it, and never where the hub's consumer stands: behind what the topic keeps, or just
  opened on a cursor trimmed away, it stands on what is gone, and each rebuild began the next with nothing awaited but
  promises — over an engine in memory no timer of the process ran again, the consumer's own read among what waited. A
  position gone before one turn was read from it waits a pause (`hasTurned`). While the rebuild's pages drain the
  reader reads the topic ON — `gathered`: the sids its turns name (no record read yet, so it keeps pace with the topic)
  and the last turn's id — and `handOver` reads them strictly a page at a time and pushes them as live turns after the
  last page (waiting for the whole drain, a rebuild that outlasted the hub's ring and the topic's retention found its
  position gone and began again, without end). A turn carries `ts`, its newest op's stamp: the pipeline's lag. The
  reader waits while a full batch waits behind the one handled (`await running`), and never moves the checkpoint itself:
  only `handle` does, in the queue's order. A purge of a record this instance never read is handed to nobody (no row
  says its collection).
