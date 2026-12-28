'use strict';

// Pipelines (@alexify/syncom/pipeline): a handler run over every change of
// a collection, in order, at least once — a derived collection, a counter,
// an index kept in another place. `createPipeline(db, { name, source, handler })`
// follows the `transaction` events of the database: of each turn, the
// records of `source` that changed are handed to `handler(batch, tx)` inside
// ONE transaction (the derived writes land whole, or not at all), and the
// turn's log position is then kept as the checkpoint, in the kv namespace
// `pipeline` under `name`, so a reopen resumes where it left: the turns the
// log holds since the checkpoint are replayed first (their sids, no changes
// — a replay reads the records), and where the log cannot resume from it
// (compacted past, another epoch, no checkpoint), every record of the
// source is handed over once (`rebuilt`) — a replay or a rebuild PAGE sids
// per batch, one transaction each, the checkpoint written after the last
// page. A handler that throws stops the pipeline BEFORE the turn: the
// checkpoint stays, the database's `error` event carries ALX_ERR_PIPELINE_FAILED,
// and `start()` hands the turn over again — a turn is never skipped. A turn
// that comes while another is handled joins the one waiting (the sids each
// once, the changes in order, the newer position), up to PAGE sids: the
// queue holds one live batch, however slow the handler. A handler's write
// to the source is another turn and is handed over again: derive into
// another collection. Reads of the target are never held up. `leader` —
// what `openShared()` answers, duck-typed (`db`, `isLeader()`, `live()`) —
// runs it on the leading instance alone: followed from the checkpoint in the
// shared engine's kv on the instance a failover makes the leader, let go on
// the one that loses the lead. With several writers (`writers: 'many'`) no
// instance's log holds every instance's ops, so the turns are the entries of
// the SHARED LOG's topic (`sync.sharedLog`) — every instance's ops in the one
// order the medium gave them — read by the holder of `db.maintenance` from a
// checkpoint that is a position of the topic and the database's: the next
// leader reads on from it, nothing handed over twice but what was in flight.
// A batch there names the records and carries no changes (the handler reads
// them, as on a replay). Requires symbols.js, engine.js, errors.js, hooks.js, sleep.js and many-writers.js only.

const { SOURCE, DB, LISTEN } = require('../symbols.js');
const { kvNamespace } = require('../engine.js');
const { idle } = require('../sleep.js');
const { SyncomError, ArgumentError } = require('../errors.js');
const { manyWritersSaying } = require('../many-writers.js');
const { notify } = require('../hooks.js');

const NAMESPACE = 'pipeline';
// How many of the handler's errors are kept (the newest).
const MAX_ERRORS = 20;
// How many records a replay or a rebuild hands over per batch, and past how many sids a waiting batch takes no more
// turns.
const PAGE = 500;
// Several writers: a turn of the topic that names no record of the source moves the position alone, saved every
// so many of them — a leader that takes over reads those few again, and hands nothing over for them.
const PASS_EVERY = 64;
// A read of the topic that failed waits this long before the next, doubling.
const READ_BACKOFF = 500;
const MAX_READ_BACKOFF = 30_000;
const NOOP = () => {};

const isDatabase = (value) =>
  value !== null && typeof value === 'object' && typeof value.transact === 'function' && typeof value.on === 'function';

// What `openShared()` answers, as far as a pipeline reads it.
const isLeader = (value) =>
  value !== null &&
  typeof value === 'object' &&
  typeof value.live === 'function' &&
  typeof value.isLeader === 'function';

// What the pipeline reads of one database; `gone` once a change of instance let go of it (a failure of its batch in
// flight is then nobody's to tell: the next leader hands the turn over).
const bind = (db) => {
  const seam = db[SOURCE];
  const store = kvNamespace(db[DB].kv, NAMESPACE);
  const writers = db.stats?.().writers ?? null;
  // Several writers: the shared log's topic the turns are read from, the reader's own abort, this instance's node.
  const topic = writers?.mode === 'many' ? seam.topic() : null;
  return {
    db,
    seam,
    store,
    otel: seam.otel,
    logger: db.logger,
    listener: null,
    topic,
    reading: null,
    origin: writers?.origin,
    // What takes this binding's closer off its database again (the seam's `closing`).
    closing: null,
  };
};

// The checkpoint as it was saved: a log position of one writer's (`eventId`), or with several a position of the
// topic it names (`at`) — one of another topic, or of one writer's log, is none here.
const positionOf = (binding, text) => {
  const saved = JSON.parse(text);
  if (binding.topic === null) return { at: saved.eventId ?? null, isPositioned: false };
  const isPositioned = saved.topic === binding.topic.topic && typeof saved.at === 'string';
  return { at: isPositioned ? saved.at : null, isPositioned };
};

/**
 * A pipeline over `db`: `{ name, source, start(), stop(), idle(), awaitIdle(),
 * checkpoint, rebuilt, stopped, errors }`. `handler(batch, tx)` gets `{ sids, changes,
 * replay, rebuilt, eventId }` — the records of the source collection the
 * turn changed, their changes (null on a replay), and `tx`, the
 * transaction the handler writes through. With `leader` (what `openShared()`
 * answers, `db` its instance) it runs where this instance leads.
 */
const createPipeline = (db, { name, source, handler, leader = null } = {}) => {
  if (!isDatabase(db)) throw new ArgumentError('createPipeline() takes a database');
  if (typeof name !== 'string' || !/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,100}$/.test(name)) {
    throw new ArgumentError('createPipeline() takes a name: letters, digits, _ . -');
  }
  if (typeof source !== 'string' || source.length === 0) {
    throw new ArgumentError('createPipeline() takes a source collection');
  }
  if (typeof handler !== 'function') throw new ArgumentError('createPipeline() takes a handler');
  if (leader !== null && !isLeader(leader)) {
    throw new ArgumentError('createPipeline(): leader is what openShared() answers (live, isLeader)');
  }
  if (leader !== null && leader.db !== db) throw new ArgumentError('createPipeline(): db is leader.db, its instance');
  // Several writers run a pipeline on one instance: the holder of the maintenance lock.
  const isMany = db.stats?.().writers?.mode === 'many';
  if (leader === null && isMany) {
    throw new ArgumentError("createPipeline(): writers: 'many' runs it on one instance — { leader: db.maintenance }");
  }
  // And reads its turns from the log the instances share: one instance's own log holds its slot's ops alone, so a
  // pipeline over it handled a part of the writes, and began anew at every change of leader.
  if (isMany && db[SOURCE].topic() === null) {
    throw manyWritersSaying(
      "createPipeline(): writers: 'many' follows the shared log — the hubs plugin and sync.sharedLog",
      'pipeline',
    );
  }
  // Without `leader` the database given, bound once; with it the leading instance, bound at every change of it.
  const own = leader === null ? bind(db) : null;
  const queue = [];
  let running = null;
  let isStopped = true;
  let checkpoint = null;
  let isRebuilt = false;
  // Several writers: the turns passed since the position was saved, and whether one is being read into a batch
  // right now.
  let passes = 0;
  let isTaking = false;
  // What the reader read of the topic while a rebuild's pages drain, or null: `{ wanted, known, eventId }` — the sids
  // the turns named that may be the source's, each once (no record read for them yet: the reader keeps pace with the
  // topic), the ones known as the source's, the last turn's id — handed over after the rebuild's last page. The reader
  // waited for the whole drain once, and a rebuild that outlasted the hub's ring and the topic's retention found its
  // position gone and began again, without end under a steady stream of writes.
  let gathered = null;
  // The binding followed now, or null; the handle's live subscription.
  let bound = null;
  let unsubscribe = null;
  const waiters = [];
  const errors = [];

  // The waiters of `awaitIdle()` told — once nothing is queued, running or gathered.
  const settle = () => {
    if (!pipeline.idle()) return;
    while (waiters.length > 0) waiters.pop()();
  };

  // One batch handled: the handler inside a transaction, the checkpoint after it landed — not after a page of a
  // replay or a rebuild before the last: a position reached only once every page is.
  const handle = async ({ batch, final, binding, isSaved }) => {
    if (batch.sids.length > 0) {
      await binding.db.transact((tx) => handler(batch, tx));
      if (binding.otel.enabled) binding.otel.recordPipeline('handled', batch.ts ?? null);
    }
    if (!final) return;
    checkpoint = batch.eventId;
    // Turns of the topic that named no record of the source: the position moved, saved every PASS_EVERY of them.
    if (!isSaved) return;
    const { topic } = binding;
    const saved = topic === null ? { eventId: checkpoint } : { topic: topic.topic, at: checkpoint };
    await binding.store.put(name, JSON.stringify(saved), { atomic: true });
  };

  // Following one database stopped: its listener off, its batches queued left for the next start (the checkpoint
  // stands).
  const unfollow = (binding) => {
    if (binding.listener !== null) binding.db.off('transaction', binding.listener);
    binding.listener = null;
    binding.closing?.();
    binding.closing = null;
    binding.reading?.abort();
    if (bound === binding) {
      bound = null;
      gathered = null;
    }
    let kept = 0;
    for (let i = 0; i < queue.length; i++) {
      if (queue[i].binding !== binding) queue[kept++] = queue[i];
    }
    queue.length = kept;
  };

  // Following stopped until `start()`.
  const halt = () => {
    isStopped = true;
    if (bound !== null) unfollow(bound);
    queue.length = 0;
    const live = unsubscribe;
    unsubscribe = null;
    live?.();
  };

  // A failed turn stops the pipeline BEFORE it: the checkpoint stays, and `start()` hands the turn over again —
  // never skipped, never moved past.
  const fail = (binding, cause, eventId) => {
    if (errors.length >= MAX_ERRORS) errors.shift();
    errors.push(cause);
    if (binding.otel.enabled) binding.otel.recordPipeline('failed', null);
    halt();
    binding.logger.warn({ event: 'pipeline.failed', name, eventId, err: cause });
    const message = `Pipeline ${name} failed at ${eventId} and stopped before the turn`;
    notify(
      binding.db,
      binding.logger,
      'error',
      new SyncomError(message, { code: 'ALX_ERR_PIPELINE_FAILED', pipeline: name, eventId, cause }),
    );
  };

  const drain = async () => {
    for (;;) {
      // `stopped` moves under `stop()` and a failure, between two batches.
      if (queue.length === 0 || isStopped) break;
      const item = queue.shift();
      try {
        await handle(item);
      } catch (cause) {
        if (item.binding.gone) continue;
        fail(item.binding, cause, item.batch.eventId);
        break;
      }
    }
    running = null;
    settle();
  };

  // A batch queued; a live turn joins the live batch waiting ahead of it while that one holds under a page of sids.
  const push = (binding, batch, final = true, isSaved = true) => {
    const tail = queue.length > 0 ? queue[queue.length - 1] : null;
    const last = tail !== null && tail.binding === binding ? tail.batch : null;
    if (last !== null && !batch.replay && !last.replay && last.sids.length < PAGE) {
      const seen = new Set(last.sids);
      for (let i = 0; i < batch.sids.length; i++) {
        if (seen.has(batch.sids[i])) continue;
        seen.add(batch.sids[i]);
        last.sids.push(batch.sids[i]);
      }
      // A turn of the topic carries no changes: the records are the handler's to read.
      if (batch.changes !== null) for (let i = 0; i < batch.changes.length; i++) last.changes.push(batch.changes[i]);
      last.eventId = batch.eventId;
      last.ts = batch.ts;
      if (isSaved) tail.isSaved = true;
      return;
    }
    queue.push({ batch, final, binding, isSaved });
    if (running === null) running = drain();
  };

  // The sids of a replay or a rebuild, PAGE per batch, the checkpoint after the last.
  const paged = (binding, sids, isRebuild, eventId) => {
    for (let at = 0; at < sids.length; at += PAGE) {
      const page = sids.slice(at, at + PAGE);
      const batch = { sids: page, changes: null, replay: true, rebuilt: isRebuild, eventId };
      push(binding, batch, at + PAGE >= sids.length);
    }
  };

  // Of a turn, the records of the source that changed, each once.
  const ofSource = ({ seam }, changes) => {
    const sids = [];
    const seen = new Set();
    const sourceChanges = [];
    for (let i = 0; i < changes.length; i++) {
      const { sid } = changes[i];
      // The collection: the row's — a tombstone's row keeps it — or, of a purge (its row is gone), the change's.
      const type = seam.row(sid)?.type ?? changes[i].type ?? null;
      if (type !== source) continue;
      sourceChanges.push(changes[i]);
      if (seen.has(sid)) continue;
      seen.add(sid);
      sids.push(sid);
    }
    return { sids, changes: sourceChanges };
  };

  // The turns since the checkpoint, from the log: the sids of the source's records they touched. Where the log cannot
  // resume from the checkpoint: every record of the source, once, a page at a time.
  const replay = (binding) => {
    const { log } = binding.db;
    const entries = checkpoint === null ? null : log.since(checkpoint);
    if (entries === null) {
      isRebuilt = true;
      const sids = binding.seam.sids(source);
      binding.logger.info({ event: 'pipeline.rebuild', name, records: sids.length });
      return paged(binding, sids, true, log.lastEventId);
    }
    const sids = [];
    const seen = new Set();
    let last = checkpoint;
    for (let i = 0; i < entries.length; i++) {
      const { op, seq } = entries[i];
      last = log.formatId(seq);
      if (typeof op.sid !== 'string' || seen.has(op.sid) || binding.seam.row(op.sid)?.type !== source) continue;
      seen.add(op.sid);
      sids.push(op.sid);
    }
    if (sids.length > 0) paged(binding, sids, false, last);
    else if (last !== checkpoint) checkpoint = last;
  };

  // Several writers, no position of the topic to read from (none saved, or the topic no longer has it): every record
  // of the source once, as the engine holds them — read again first, this instance's catalog trails what the others
  // landed — from a position made BEFORE that reading (a marker of the hub's): an instance appends an entry after it
  // landed its records, so an entry at or behind the position names nothing the reading lacks, and the ones after it
  // are handed over as they come (some of them again: at least once). Where the hub had read to was no such position:
  // a hub behind what the topic keeps stands on one that is gone, and each rebuild began the next at once.
  // Null where the pipeline was let go of meanwhile.
  const rebuildAt = async (binding) => {
    const { signal } = binding.reading;
    const at = await binding.topic.position();
    if (signal.aborted) return null;
    await binding.seam.refresh(null);
    if (signal.aborted) return null;
    isRebuilt = true;
    const sids = binding.seam.sids(source);
    binding.logger.info({ event: 'pipeline.rebuild', name, records: sids.length });
    if (sids.length > 0) paged(binding, sids, true, at);
    else push(binding, { sids: [], changes: null, replay: true, rebuilt: true, eventId: at });
    return at;
  };

  // The turns gathered while the rebuild drained, handed over once it did: their records read strictly a page at a
  // time, again after a pause where a read fails, the source's pushed — and so on while the reader gathered more
  // meanwhile, until nothing is left and the reader pushes as ever.
  const handOver = async (binding) => {
    let backoff = 0;
    for (;;) {
      const batch = gathered;
      if (batch === null || bound !== binding || binding.reading.signal.aborted) break;
      // What the reader gathers while these are read goes to the next round: taken now, before the read.
      gathered = { wanted: new Set(), known: new Set(), eventId: batch.eventId, ts: batch.ts };
      const wanted = [...batch.wanted];
      try {
        for (let at = 0; at < wanted.length; at += PAGE) await binding.seam.refresh(wanted.slice(at, at + PAGE));
      } catch (cause) {
        // Read again after a pause, with what came meanwhile.
        for (const sid of batch.wanted) gathered?.wanted.add(sid);
        for (const sid of batch.known) gathered?.known.add(sid);
        const cursor = batch.eventId;
        if (backoff === 0) binding.logger.warn({ event: 'pipeline.read.failed', name, cursor, err: cause });
        backoff = backoff === 0 ? READ_BACKOFF : Math.min(backoff * 2, MAX_READ_BACKOFF);
        await idle(backoff * (0.75 + Math.random() / 2), binding.reading.signal);
        continue;
      }
      backoff = 0;
      const sids = [];
      for (let i = 0; i < wanted.length; i++) {
        if (batch.known.has(wanted[i]) || binding.seam.row(wanted[i])?.type === source) sids.push(wanted[i]);
      }
      const isLast = gathered !== null && gathered.wanted.size === 0;
      const eventId = isLast ? gathered.eventId : batch.eventId;
      const ts = isLast ? gathered.ts : batch.ts;
      if (isLast) gathered = null;
      // Live turns, as they would have come: a page of sids a batch, the position after the last.
      for (let at = 0; at < sids.length; at += PAGE) {
        const page = { sids: sids.slice(at, at + PAGE), changes: null, replay: false, rebuilt: false, eventId, ts };
        push(binding, page, at + PAGE >= sids.length);
      }
      if (sids.length === 0 && isLast) {
        push(binding, { sids, changes: null, replay: false, rebuilt: false, eventId, ts });
      }
      if (isLast) return;
    }
    if (bound !== binding) gathered = null;
  };

  // One entry of the topic: the records of the source it names, as the engine holds them NOW — the instance that
  // appended it landed them first, and this one may not have heard of them yet. A record of another collection is
  // left as it is (a record never changes its collection); one this instance knew as the source's is handed over
  // even where the reading finds it gone (a purge takes the row). While a rebuild drains, gathered instead.
  const take = async (binding, turn) => {
    const { seam } = binding;
    const wanted = [];
    const known = new Set();
    for (let i = 0; i < turn.sids.length; i++) {
      const type = seam.row(turn.sids[i])?.type ?? null;
      if (type !== null && type !== source) continue;
      wanted.push(turn.sids[i]);
      if (type === source) known.add(turn.sids[i]);
    }
    if (gathered !== null) {
      for (let i = 0; i < wanted.length; i++) gathered.wanted.add(wanted[i]);
      for (const sid of known) gathered.known.add(sid);
      gathered.eventId = turn.id;
      gathered.ts = turn.ts ?? null;
      return;
    }
    const sids = [];
    if (wanted.length > 0) {
      if (turn.node !== binding.origin) await seam.refresh(wanted);
      for (let i = 0; i < wanted.length; i++) {
        if (known.has(wanted[i]) || seam.row(wanted[i])?.type === source) sids.push(wanted[i]);
      }
    }
    if (binding.reading.signal.aborted) return;
    const isSaved = sids.length > 0 || ++passes >= PASS_EVERY;
    if (isSaved) passes = 0;
    const batch = { sids, changes: null, replay: false, rebuilt: false, eventId: turn.id, ts: turn.ts ?? null };
    push(binding, batch, true, isSaved);
  };

  // The topic read from the checkpoint on, a turn at a time; read again, backed off, where the read fails or ends.
  // The reader waits while a full batch waits behind the one handled: the queue holds two, however fast the topic.
  const readTopic = async (binding, isPositioned) => {
    const { signal } = binding.reading;
    let cursor = checkpoint;
    let hasPosition = isPositioned;
    let hasTurned = true;
    let backoff = 0;
    while (!signal.aborted) {
      try {
        if (!hasPosition) {
          cursor = await rebuildAt(binding);
          if (signal.aborted) return;
          hasPosition = true;
          hasTurned = false;
          // The topic is read on while the rebuild's pages drain; what it names is handed over after the last.
          gathered = { wanted: new Set(), known: new Set(), eventId: cursor, ts: null };
          const rebuilt = running ?? Promise.resolve();
          rebuilt.then(() => handOver(binding)).catch(NOOP);
        }
        for await (const turn of binding.topic.turns(cursor, signal)) {
          if (signal.aborted) return;
          backoff = 0;
          hasTurned = true;
          isTaking = true;
          try {
            await take(binding, turn);
          } finally {
            isTaking = false;
          }
          // Past a turn once it is taken: one whose records did not read is read again from the turn before it
          // (moved first, the read after a failure began past it, and its records were never handed over).
          cursor = turn.id;
          if (gathered !== null) continue;
          if (queue.length > 1 && running !== null) await running;
          else if (pipeline.idle()) settle();
        }
        // The read ended without an abort — the log closed, a tail that ends: read again from the cursor.
      } catch (cause) {
        if (signal.aborted) return;
        if (cause?.code === 'ALX_ERR_SHARED_LOG_FAILED' && cause.reason === 'gone') {
          // Trimmed past the position, or another log: as where a log cannot resume — every record, once.
          binding.logger.warn({ event: 'pipeline.position.lost', name, cursor, err: cause });
          hasPosition = false;
          // Gone before one turn was read from it: the topic moves past what it keeps faster than the records are read.
          // Begun again after a pause, or it is every record over and over with nothing else let run in between.
          if (hasTurned) continue;
        } else if (backoff === 0) binding.logger.warn({ event: 'pipeline.read.failed', name, cursor, err: cause });
      }
      if (signal.aborted) return;
      backoff = backoff === 0 ? READ_BACKOFF : Math.min(backoff * 2, MAX_READ_BACKOFF);
      await idle(backoff * (0.75 + Math.random() / 2), signal);
    }
  };

  // Following one database: the checkpoint read, the turns since it replayed (or a rebuild), the live turns heard.
  // The database's close stops it first, AHEAD of its engine (the seam's `closing`): the batch in flight ends, what
  // is queued is left for the next start, and a batch the closing database refuses is nobody's failure — it was told
  // as ALX_ERR_PIPELINE_FAILED at every plain close while one waited (review №12, R-13).
  const follow = async (binding) => {
    bound = binding;
    isRebuilt = false;
    if (typeof binding.seam.closing === 'function') {
      binding.closing = binding.seam.closing(() => {
        binding.gone = true;
        if (bound === binding) halt();
        return running;
      });
    }
    const text = await binding.store.get(name);
    // Stopped, failed or let go of meanwhile: nothing to follow.
    if (bound !== binding) return;
    let isPositioned = false;
    if (binding.topic !== null) checkpoint = null;
    if (text !== null) {
      try {
        ({ at: checkpoint, isPositioned } = positionOf(binding, text));
      } catch (cause) {
        // Evidence, not a position: said so, and every record handed over again.
        checkpoint = null;
        binding.logger.warn({ event: 'pipeline.checkpoint.unreadable', name, err: cause });
      }
    }
    if (binding.topic !== null) {
      binding.reading = new AbortController();
      // The reader is the pipeline's own loop: what it cannot go on from stops the pipeline, as a handler does.
      readTopic(binding, isPositioned).catch((cause) => {
        if (!binding.gone && !binding.reading.signal.aborted) fail(binding, cause, checkpoint);
      });
      return;
    }
    binding.listener = (event) => {
      const batch = ofSource(binding, event.changes);
      if (batch.sids.length === 0) return;
      push(binding, { ...batch, replay: false, rebuilt: false, eventId: event.eventId, ts: event.ts ?? null });
    };
    binding.db[LISTEN]('transaction', binding.listener);
    replay(binding);
  };

  const pipeline = {
    name,
    source,
    /** The checkpoint: the log position handled last, or null. */
    get checkpoint() {
      return checkpoint;
    },
    /** Whether the last start handed every record of the source over (no checkpoint to resume from). */
    get rebuilt() {
      return isRebuilt;
    },
    /** Whether the pipeline follows nothing now: not started, `stop()`, or a handler that threw. */
    get stopped() {
      return isStopped;
    },
    /** What the handler threw, in order — the newest twenty. */
    errors,
    /**
     * Reads the checkpoint, replays the turns since it (or rebuilds), then follows the turns. With `leader`, on the
     * instance that leads — now, and at every change of instance — and nowhere else.
     */
    async start() {
      if (!isStopped) return;
      if (own !== null) {
        isStopped = false;
        return follow(own);
      }
      let first = null;
      // A handle that refuses (closed) throws here: nothing started, the pipeline stays stopped.
      unsubscribe = leader.live((instance) => {
        if (!leader.isLeader()) return null;
        const binding = bind(instance);
        const following = follow(binding).catch((cause) => {
          if (!binding.gone) fail(binding, cause, checkpoint);
        });
        first ??= following;
        return () => {
          binding.gone = true;
          unfollow(binding);
        };
      });
      isStopped = false;
      await first;
    },
    /** Stops following; what is queued is left for the next start (the checkpoint stands). */
    stop() {
      if (!isStopped) halt();
    },
    /** Whether nothing is queued or running. */
    idle() {
      return queue.length === 0 && running === null && !isTaking && gathered === null;
    },
    /** Resolves once nothing is queued or running. */
    awaitIdle() {
      if (pipeline.idle()) return Promise.resolve();
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
  return pipeline;
};

module.exports = { createPipeline };
