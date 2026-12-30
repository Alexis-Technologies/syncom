'use strict';

// OpenTelemetry with no dependency on OpenTelemetry (@alexify/syncom/telemetry).
//
// Nothing here imports OpenTelemetry: the caller injects either the
// `@opentelemetry/api` module or pre-built tracer/meter instances, and every
// one of them is duck-typed. The shape mirrors wrpc's `telemetry` option so a
// host can hand the same object to both packages — the bare options, or what
// wrpc's `createTelemetry()` answers, the one a wrpc client takes (`optionsOf`)
// — and the two then meet in
// one trace: wrpc opens the SERVER span for a `syncom/push` call, and the
// `syncom.apply` span opened inside the handler nests under it through the
// active context. syncom itself never carries trace context: ops are durable
// and traces are not, and wrpc already puts W3C context on every packet.
//
// The `telemetry` plugin builds the writer from `createDatabase({ telemetry })` —
// `{ api }` or `{ tracer, meter }` — and hands it to the core, which records
// through the contract of src/telemetry/writer.js (DISABLED, `traced`). Without the
// plugin `createDatabase({ telemetry: { api } })` is ALX_ERR_PLUGIN_MISSING; a writer given as
// it is the core takes without the plugin. Every recording path is
// contained — a tracer, meter, span or instrument that throws must never
// break a write. What was given and records nothing is said once, as the
// writer is made (`telemetry.unusable`): asked for and silently off, nobody
// learned of it before the dashboard was needed. Requires writer.js and
// logger.js only.

const {
  DISABLED,
  SCOPE_NAME,
  SPAN_STATUS_ERROR,
  IDENTITY_KEYS,
  hasMethod,
  isWriter,
  writerOf,
  contained,
} = require('./writer.js');
const { createLogger } = require('../logger.js');

const IDENTITY = new Set(IDENTITY_KEYS);

// What was given, out of the value wrpc's `createTelemetry(options)` answers — `{ options, client() }`, known by its
// shape: a wrpc client takes no other, and handed to syncom as well it recorded nothing.
const optionsOf = (telemetry) => {
  const { options } = telemetry;
  return hasMethod(telemetry, 'client') && options !== null && typeof options === 'object' ? options : telemetry;
};

/**
 * Two injection modes:
 * - `{ api }` — the @opentelemetry/api module, from which syncom derives its
 *   own tracer and meter so spans carry the right instrumentation scope.
 * - `{ tracer, meter }` — pre-built instances; either may be absent, and a
 *   tracer-only or meter-only configuration is fully supported.
 */
const resolveTracerAndMeter = (telemetry) => {
  if (telemetry.api) {
    const { api } = telemetry;
    return {
      tracer: hasMethod(api.trace, 'getTracer') ? api.trace.getTracer(SCOPE_NAME) : null,
      meter: hasMethod(api.metrics, 'getMeter') ? api.metrics.getMeter(SCOPE_NAME) : null,
    };
  }
  return { tracer: telemetry.tracer ?? null, meter: telemetry.meter ?? null };
};

// Opens a span (active when the tracer can, detached otherwise) and invokes
// `fn(handle)` exactly once. Unlike wrpc — where a tracer that never calls
// its callback merely means one RPC does not happen — a skipped callback here
// would be a silently lost write, so the callback's own result is what is
// returned, and a tracer that returned without invoking it gets the work run
// detached.
const startSpanWith = (tracer, name, options, handle, fn) => {
  if (hasMethod(tracer, 'startActiveSpan')) {
    let isInvoked = false;
    let value = undefined;
    try {
      tracer.startActiveSpan(name, options, (span) => {
        if (isInvoked) return value;
        handle.span = span ?? null;
        isInvoked = true;
        value = fn(handle);
        return value;
      });
    } catch (error) {
      // An error thrown by `fn` itself must propagate untouched; only a
      // tracer that broke BEFORE running the callback is swallowed.
      if (isInvoked) throw error;
      return fn(handle);
    }
    return isInvoked ? value : fn(handle);
  }
  try {
    handle.span = hasMethod(tracer, 'startSpan') ? tracer.startSpan(name, options) : null;
  } catch {
    handle.span = null;
  }
  return fn(handle);
};

const recordSpanError = (handle, error, includeIdentity) => {
  try {
    handle.error = true;
    const span = handle?.span;
    if (!span) return;
    // A message such as "Record <sid> is invalid" is identity too: without
    // it, the status says what kind of failure, not whose.
    if (includeIdentity) span.recordException?.(error);
    const message = includeIdentity ? error?.message : `${error?.code ?? error?.name ?? 'error'}`;
    span.setStatus?.({ code: SPAN_STATUS_ERROR, message });
    if (error?.name) span.setAttribute?.('error.type', error.name);
  } catch {
    // Telemetry must never break the write path.
  }
};

const endSpanHandle = (handle, attributes, includeIdentity) => {
  try {
    const span = handle?.span;
    if (!span) return;
    if (attributes) {
      const keys = Object.keys(attributes);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const value = attributes[key];
        if (value === undefined || value === null) continue;
        if (!includeIdentity && IDENTITY.has(key)) continue;
        span.setAttribute?.(key, value);
      }
    }
    span.end();
  } catch {}
};

// What the gauges read: one callback per instrument, each contained.
const GAUGES = Object.freeze([
  ['syncom.outbox.size', 'outbox', 'Ops queued for peers, over every dialed peer'],
  ['syncom.queue.depth', 'queue', 'Writes waiting on, or running in, the mutation queue'],
  ['syncom.cache.size', 'cache', 'Entries in the record cache'],
  ['syncom.catalog.size', 'catalog', 'Rows in the record catalog, tombstones included'],
  ['syncom.log.length', 'log', 'Entries retained in the operation log'],
  ['syncom.inflight', 'inflight', 'Local ops appended and not landed yet'],
  ['syncom.deferred', 'deferred', 'Records whose files wait for the deferred window'],
  ['syncom.held', 'held', 'Records held in memory after a file write failed'],
  ['syncom.schema.waiting', 'waiting', 'Ops held for a newer schema version, kept in the log until this node runs it'],
  ['syncom.uploads.pending', 'uploads', 'Attachments whose bytes a dialed host still waits for, over every node'],
  ['syncom.blob.sessions', 'sessions', 'Write sessions held open for a blob crossing a link: kept by a host, fetched'],
  [
    'syncom.sessions.undecided',
    'undecided',
    'Sessions of a host nobody can tell the rights of now: nothing goes by them',
  ],
  [
    'syncom.scopes.waiting',
    'waiting',
    'Hellos and sessions that wait for an answer of the unit’s scopes function, their turn among the 64 at once too',
  ],
  ['syncom.shared.words', 'words', 'What a hub has to say to the others beside its ops and the topic did not take yet'],
  [
    'syncom.shared.asking',
    'asking',
    '1 while a hub waits for what the others hold back from the nodes: it may grant what one of them took',
  ],
]);
const GAUGE_UNITS = Object.freeze({
  log: '{entry}',
  catalog: '{entry}',
  uploads: '{blob}',
  sessions: '{session}',
  undecided: '{session}',
  waiting: '{ask}',
  words: '{word}',
  asking: '{hub}',
});

// Label sets for the fixed-attribute samples, built once: they ride on every
// write when metrics are on.
const PATH_COMMIT = Object.freeze({ 'syncom.path': 'commit' });
const PATH_APPLY = Object.freeze({ 'syncom.path': 'apply' });
const PATH_REPLAY = Object.freeze({ 'syncom.path': 'replay' });
const OUTCOME_APPLIED = Object.freeze({ 'syncom.outcome': 'applied' });
const OUTCOME_SKIPPED = Object.freeze({ 'syncom.outcome': 'skipped' });
const OUTCOME_DUPLICATE = Object.freeze({ 'syncom.outcome': 'duplicate' });
const OUTCOME_GAP = Object.freeze({ 'syncom.outcome': 'gap' });
const OUTCOME_MALFORMED = Object.freeze({ 'syncom.outcome': 'malformed' });
const OUTCOME_REFUSED = Object.freeze({ 'syncom.outcome': 'refused' });
const SEGMENT_SEALED = Object.freeze({ 'syncom.log.event': 'sealed' });
const SEGMENT_DROPPED = Object.freeze({ 'syncom.log.event': 'dropped' });

const addTo = (instrument, value, attributes) => {
  try {
    instrument?.add(value, attributes);
  } catch {}
};

const recordTo = (instrument, value, attributes) => {
  try {
    instrument?.record(value, attributes);
  } catch {}
};

/**
 * Builds the writer once from the `telemetry` option. Idempotent on a writer:
 * Storage builds its own and hands that same object to OpLog and SyncManager.
 */
// The counters and histograms of the adapter: `[key, kind, name, unit, description]`, made in this order as ONE
// object (`makeInstruments`), or none: a meter that threw halfway left the instruments made before it recording,
// and the reset named 20 of them.
const INSTRUMENTS = [
  ['commits', 'counter', 'syncom.commits', '{op}', 'Local writes committed, by op type and result'],
  [
    'writeDuration',
    'histogram',
    'syncom.write.duration',
    'ms',
    'Duration of a local commit, an applied peer batch or a replayed tail',
  ],
  ['opsReceived', 'counter', 'syncom.ops.received', '{op}', 'Peer ops offered to this node, by outcome'],
  [
    'wordStreams',
    'counter',
    'syncom.word.streams',
    '{stream}',
    'Streams a peer said a state it joined covers, by whether its word was taken',
  ],
  [
    'opsRejected',
    'counter',
    'syncom.ops.rejected',
    '{op}',
    'Peer ops refused, by reason: a field of another kind, work past a bound, a payload the engine does not admit, invalid, out of scope, unreadable, forged, unsigned',
  ],
  [
    'conflicts',
    'counter',
    'syncom.conflicts',
    '{conflict}',
    'Constraints a peer op left violated here, by kind (unique)',
  ],
  [
    'limited',
    'counter',
    'syncom.ops.limited',
    '{push}',
    'Pushes a hosted unit refused by its limits, by reason (ops, bytes, rate)',
  ],
  [
    'lag',
    'histogram',
    'syncom.replication.lag',
    'ms',
    'Origin stamp to applied here, for each accepted peer op (clock skew included)',
  ],
  ['pushOps', 'histogram', 'syncom.push.ops', '{op}', 'Ops per push to a peer, by reason and result'],
  ['bootstraps', 'counter', 'syncom.bootstraps', '{bootstrap}', 'Snapshot bootstraps from a peer, by result'],
  ['logSegments', 'counter', 'syncom.log.segments', '{segment}', 'Log segments sealed and dropped'],
  ['appendDuration', 'histogram', 'syncom.log.append.duration', 'ms', 'Duration of writing a batch to the open log'],
  [
    'groupOps',
    'histogram',
    'syncom.log.group.ops',
    '{op}',
    'Ops in one group the log wrote: every append that came while the one before was written',
  ],
  [
    'appendFailures',
    'counter',
    'syncom.log.append.failures',
    '{group}',
    'Groups the log could not write: their seqs taken back, their writes rejected',
  ],
  [
    'flushDuration',
    'histogram',
    'syncom.defer.flush.duration',
    'ms',
    'Duration of landing the deferred window: the records files, one chain block',
  ],
  ['hookDuration', 'histogram', 'syncom.hook.duration', 'ms', 'Duration of a storage hook, by hook name'],
  ['lockWait', 'histogram', 'syncom.open.lock.wait', 'ms', 'Time createDatabase() spent taking the directory lock'],
  [
    'engineWrite',
    'histogram',
    'syncom.engine.write',
    'ms',
    'A write set of the engine, from the call to its return, by engine',
  ],
  [
    'refused',
    'counter',
    'syncom.hello.refused',
    '{call}',
    'Calls a hosted unit refused before the handler, by code (400, 403, 409, 428, 429, 500, 503)',
  ],
  [
    'presenceRefused',
    'counter',
    'syncom.presence.refused',
    '{entry}',
    'Presence a host or a receiver refused, by reason: hello, rate, malformed, scope, forged, unsigned, invalid',
  ],
  [
    'handleFlushes',
    'counter',
    'syncom.handle.flushes',
    '{flush}',
    'Text handle flushes (openText), by result: ok, unlogged, error',
  ],
  [
    'queryCache',
    'counter',
    'syncom.query.cache',
    '{query}',
    'Query results asked of the cache, by result: hit (nothing read), miss (a run)',
  ],
  [
    'queryLive',
    'counter',
    'syncom.query.live',
    '{change}',
    'Live query changes, by result: reduce (the record placed), rerun (the cursor run again)',
  ],
  [
    'queryPlans',
    'counter',
    'syncom.query.plans',
    '{plan}',
    'Cursors planned, by scan: index, postings, collection, text',
  ],
  ['bulkRows', 'counter', 'syncom.bulk.rows', '{row}', 'Rows of bulk writes, by result: success, error'],
  [
    'pipelineTurns',
    'counter',
    'syncom.pipeline.turns',
    '{turn}',
    'Pipeline turns handed to a handler, by result: handled, failed',
  ],
  [
    'pipelineLag',
    'histogram',
    'syncom.pipeline.lag',
    'ms',
    'From the last op of a turn to its handler done (live turns; a replay has no stamp)',
  ],
  [
    'cleanupTombstones',
    'counter',
    'syncom.cleanup.tombstones',
    '{tombstone}',
    'Tombstones a cleanup sweep took, by result: folded, dropped',
  ],
  [
    'carriedBlobs',
    'counter',
    'syncom.blobs.carried',
    '{blob}',
    'Attachments an import, a branch or a merge needed and lacked, by whether their bytes were brought',
  ],
  ['dumpPages', 'counter', 'syncom.dump.pages', '{page}', 'Pages of a dump, by kind: export, import'],
  [
    'insertsNamed',
    'counter',
    'syncom.insert.named',
    '{insert}',
    'Inserts under a sid the data named, by result: ok, exists',
  ],
  [
    'sharedOps',
    'counter',
    'syncom.shared.ops',
    '{op}',
    'Ops through the shared log, by result: relayed (appended to the topic), applied (from the topic or the inbox), forwarded (to the inbox), dropped (an inbox op the writer did not take)',
  ],
  [
    'sharedEntries',
    'counter',
    'syncom.shared.entries',
    '{entry}',
    'Entries of the shared log, by result: passed, malformed, hole, failed (an append), retried (an apply tried again), stuck',
  ],
  [
    'sharedLag',
    'histogram',
    'syncom.shared.lag',
    'ms',
    'From the newest op of a topic entry (its stamp) to its apply here',
  ],
  [
    'revokes',
    'counter',
    'syncom.revoke',
    '{revoke}',
    'Scopes taken back from a node, by via: local (sync.revoke here), shared (folded from the shared log)',
  ],
  [
    'unrevokes',
    'counter',
    'syncom.unrevoke',
    '{unrevoke}',
    'Scopes given back to a node, by via: local (sync.unrevoke here), shared (folded from the shared log)',
  ],
  [
    'sessionChanges',
    'counter',
    'syncom.session.changes',
    '{change}',
    'Sessions of a host cut short, by reason: narrowed (its user may have less), refused (its user may have nothing), identity (signed out, or another user), claimed (the node is another user’s)',
  ],
  [
    'asks',
    'histogram',
    'syncom.scopes.duration',
    'ms',
    'An answer of the unit’s scopes function, its turn waited for, by result: ok, refused, undecided',
  ],
  [
    'reads',
    'counter',
    'syncom.reads',
    '{call}',
    "A thin client's reads served, by procedure (query, count) and result (ok, capped: the read budget ended the walk)",
  ],
  ['readRows', 'histogram', 'syncom.reads.rows', '{row}', 'Rows a query answered, or a count counted, by procedure'],
  [
    'blobs',
    'counter',
    'syncom.blobs',
    '{blob}',
    'Blobs by direction (put, get, served, fetched) and result (ok, mismatch, missing)',
  ],
  [
    'blobBytes',
    'counter',
    'syncom.blob.bytes',
    'By',
    'Bytes of the blobs put, read, served to a peer and fetched from one, by direction',
  ],
  [
    'blobDuration',
    'histogram',
    'syncom.blob.duration',
    'ms',
    'How long a blob took to cross a link whole — uploaded, fetched, served, received — by direction',
  ],
  [
    'tabsCalls',
    'counter',
    'syncom.tabs.calls',
    '{call}',
    "A follower's calls to the leader (@alexify/syncom/shared), by result: ok, retried, lost, answered (a retry the leader answered from what it kept)",
  ],
  [
    'tabsFailovers',
    'counter',
    'syncom.tabs.failovers',
    '{change}',
    'Changes of role of a shared facade, by kind: promoted, demoted, yielded',
  ],
  [
    'connectorRows',
    'counter',
    'syncom.connector.rows',
    '{row}',
    "A connector's documents and rows by direction (pull, push) and result: pulled, applied, pushed, probed, refused, parked, conflict, failed (a handler or a landing, tried again)",
  ],
  [
    'toolCalls',
    'counter',
    'syncom.mcp.calls',
    '{call}',
    "An agent's tool calls by procedure (the verb) and result: ok, refused (an argument's no), error",
  ],
  [
    'writeConflicts',
    'counter',
    'syncom.write.conflicts',
    '{conflict}',
    'Conflicts a write of several writers met, by result (retried, exhausted) and path',
  ],
  [
    'writeAttempts',
    'histogram',
    'syncom.write.attempts',
    '{try}',
    'Tries a write of several writers took where it met a conflict: landed, or given up',
  ],
  [
    'locksWait',
    'histogram',
    'syncom.locks.wait',
    'ms',
    'Time a request of a named lock waited, by result (granted, unavailable, timeout, error)',
  ],
  ['locksHeld', 'histogram', 'syncom.locks.held', 'ms', 'Time a named lock was held, by result (released, lost)'],
  [
    'maintenanceChanges',
    'counter',
    'syncom.maintenance.changes',
    '{change}',
    'Changes of the maintenance lock at this instance, by whether it leads after',
  ],
  ['followRecords', 'counter', 'syncom.follow.records', '{record}', 'Records another instance wrote, read again here'],
];

// Every key of INSTRUMENTS null: what a writer without a meter, or whose meter threw, records through (one shape).
const NO_INSTRUMENTS = (() => {
  const none = {};
  for (let i = 0; i < INSTRUMENTS.length; i++) none[INSTRUMENTS[i][0]] = null;
  return Object.freeze(none);
})();

const makeInstruments = (meter) => {
  const made = {};
  for (let i = 0; i < INSTRUMENTS.length; i++) {
    const row = INSTRUMENTS[i];
    const options = { unit: row[3], description: row[4] };
    made[row[0]] = row[1] === 'counter' ? meter.createCounter(row[2], options) : meter.createHistogram(row[2], options);
  }
  return made;
};

const createTelemetry = (telemetry, { name: dbName = null, slot = null, logger } = {}) => {
  if (!telemetry || typeof telemetry !== 'object') return DISABLED;
  if (isWriter(telemetry)) return writerOf(telemetry);
  // `what` was given and records nothing: the whole of it (`api`), its spans or its metrics.
  const unusable = (what, error = null) =>
    createLogger(logger).warn({ event: 'telemetry.unusable', db: dbName, what, err: error });

  let given = telemetry;
  let tracer = null;
  let meter = null;
  try {
    given = optionsOf(telemetry);
    ({ tracer, meter } = resolveTracerAndMeter(given));
  } catch (error) {
    unusable('api', error);
    return DISABLED;
  }
  if (!tracer && !meter) {
    unusable('api');
    return DISABLED;
  }
  if (tracer && !hasMethod(tracer, 'startActiveSpan') && !hasMethod(tracer, 'startSpan')) unusable('tracer');

  const shouldIncludeIdentity = given.includeIdentity !== false;
  // Which database a record is of, where several share a meter: `syncom.db` on every metric and span, the
  // attributes a call site keeps frozen merged once.
  // The name identifies: it is the path where none was given, and a tenant's where a hub opens a database a tenant
  // — a series a tenant on every metric. Left off under `includeIdentity: false`, with the other identity keys.
  const isNaming = typeof dbName === 'string' && shouldIncludeIdentity;
  const dbAttributes = isNaming ? Object.freeze({ 'syncom.db': dbName }) : null;
  const merged = new WeakMap();
  const withDb = (attributes) => {
    if (dbAttributes === null) return attributes;
    if (attributes === undefined || attributes === null) return dbAttributes;
    if (!Object.isFrozen(attributes)) return { ...attributes, 'syncom.db': dbName };
    let both = merged.get(attributes);
    if (both === undefined) merged.set(attributes, (both = Object.freeze({ ...attributes, 'syncom.db': dbName })));
    return both;
  };
  const add = (instrument, value, attributes) => addTo(instrument, value, withDb(attributes));
  const record = (instrument, value, attributes) => recordTo(instrument, value, withDb(attributes));

  let instruments = NO_INSTRUMENTS;
  let gauges = null;

  if (hasMethod(meter, 'createCounter') && hasMethod(meter, 'createHistogram')) {
    try {
      instruments = makeInstruments(meter);
      // Observable: read when the SDK collects, through the callbacks
      // `gauges(read)` registers. Optional — a meter without the factory
      // keeps the counters and histograms.
      if (hasMethod(meter, 'createObservableGauge')) {
        const made = [];
        for (let i = 0; i < GAUGES.length; i++) {
          const gauge = GAUGES[i];
          const name = gauge[0];
          const key = gauge[1];
          const description = gauge[2];
          const unit = GAUGE_UNITS[key] ?? '{op}';
          made.push([meter.createObservableGauge(name, { unit, description }), key]);
        }
        gauges = made;
      }
    } catch (error) {
      unusable('meter', error);
      instruments = NO_INSTRUMENTS;
      gauges = null;
    }
  } else if (meter) unusable('meter');

  return contained({
    enabled: true,

    /**
     * Opens a span around one unit of work and invokes `fn(handle)` exactly
     * once. The handle is mutable — `{ span, error }` — rather than a raw
     * span, because the span is NOT ended here: `endSpan` does that from the
     * caller's `finally`, which is the only place that knows the work is done.
     * `attributes` is a literal built by the call site for this span alone.
     */
    withSpan(name, attributes, fn) {
      const handle = { span: null, error: false };
      if (!tracer) return fn(handle);
      if (!shouldIncludeIdentity) {
        for (const key of IDENTITY_KEYS) delete attributes[key];
      }
      if (dbAttributes !== null) attributes['syncom.db'] = dbAttributes['syncom.db'];
      // Which of several writers made it — on a span alone: a slot a metric would be a series an instance.
      if (slot !== null) attributes['syncom.slot'] = slot;
      return startSpanWith(tracer, name, { attributes }, handle, fn);
    },

    recordError(handle, error) {
      recordSpanError(handle, error, shouldIncludeIdentity);
    },

    endSpan(handle, attributes) {
      endSpanHandle(handle, attributes, shouldIncludeIdentity);
    },

    // `path`: through the queue, or made at once (src/commit.js commitAtOnce — counted, never spanned); a
    // write folded into the one before it (`coalesced`) has no duration of its own.
    recordCommit(type, result, elapsed, path = 'queue') {
      add(instruments.commits, 1, { 'syncom.op.type': type, 'syncom.result': result, 'syncom.path': path });
      if (result !== 'coalesced') record(instruments.writeDuration, elapsed, PATH_COMMIT);
    },

    recordApply(result, elapsed) {
      // `applied` counts every accepted op, the skipped ones among them:
      // the two outcomes are told apart here.
      const skipped = result.skipped ?? 0;
      if (result.applied - skipped > 0) add(instruments.opsReceived, result.applied - skipped, OUTCOME_APPLIED);
      if (skipped > 0) add(instruments.opsReceived, skipped, OUTCOME_SKIPPED);
      if (result.duplicates > 0) add(instruments.opsReceived, result.duplicates, OUTCOME_DUPLICATE);
      if (result.gaps > 0) add(instruments.opsReceived, result.gaps, OUTCOME_GAP);
      const refusedOps =
        (result.forged ?? 0) + (result.unsigned ?? 0) + (result.outOfScope ?? 0) + (result.equivocations ?? 0);
      if (refusedOps > 0) add(instruments.opsReceived, refusedOps, OUTCOME_REFUSED);
      record(instruments.writeDuration, elapsed, PATH_APPLY);
    },

    recordMalformed() {
      add(instruments.opsReceived, 1, OUTCOME_MALFORMED);
    },

    recordWord(result, count) {
      add(instruments.wordStreams, count, { 'syncom.result': result });
    },

    recordRejected(reason) {
      add(instruments.opsRejected, 1, { 'syncom.reason': reason });
    },

    recordConflict(kind) {
      add(instruments.conflicts, 1, { 'syncom.kind': kind });
    },

    recordLimited(reason) {
      add(instruments.limited, 1, { 'syncom.reason': reason });
    },

    // The op's stamp is the origin's wall clock at commit time
    // (vector.js Clock), so this is skew plus transit plus queueing.
    recordLag(ts) {
      if (typeof ts === 'number') record(instruments.lag, Math.max(0, Date.now() - ts));
    },

    recordReplay(elapsed) {
      record(instruments.writeDuration, elapsed, PATH_REPLAY);
    },

    recordPush(reason, result, count) {
      record(instruments.pushOps, count, { 'syncom.push.reason': reason, 'syncom.result': result });
    },

    recordBootstrap(result) {
      add(instruments.bootstraps, 1, { 'syncom.result': result });
    },

    recordLogRoll(sealed, dropped) {
      if (sealed > 0) add(instruments.logSegments, 1, SEGMENT_SEALED);
      if (dropped > 0) add(instruments.logSegments, dropped, SEGMENT_DROPPED);
    },

    recordAppend(elapsed, ops) {
      record(instruments.appendDuration, elapsed);
      if (typeof ops === 'number') record(instruments.groupOps, ops);
    },

    recordAppendFailure() {
      add(instruments.appendFailures, 1);
    },

    recordFlush(elapsed) {
      record(instruments.flushDuration, elapsed);
    },

    recordHook(name, elapsed) {
      record(instruments.hookDuration, elapsed, { 'syncom.hook': name });
    },

    recordLockWait(elapsed) {
      record(instruments.lockWait, elapsed);
    },

    recordEngineWrite(name, elapsed, ok) {
      record(instruments.engineWrite, elapsed, { 'syncom.engine': name, 'syncom.ok': ok });
    },

    recordRefusal(code, reason) {
      add(instruments.refused, 1, { 'syncom.code': `${code}`, 'syncom.reason': `${reason ?? 'unknown'}` });
    },

    recordPresenceRefused(reason, count) {
      add(instruments.presenceRefused, count, { 'syncom.reason': reason });
    },

    recordHandleFlush(result) {
      add(instruments.handleFlushes, 1, { 'syncom.result': result });
    },

    recordQueryCache(result) {
      add(instruments.queryCache, 1, { 'syncom.result': result });
    },

    recordQueryLive(result) {
      add(instruments.queryLive, 1, { 'syncom.result': result });
    },

    recordQueryPlan(scan) {
      add(instruments.queryPlans, 1, { 'syncom.scan': scan });
    },

    recordBulk(result, count) {
      if (count > 0) add(instruments.bulkRows, count, { 'syncom.result': result });
    },

    // `ts` is the turn's last op's stamp (the origin's clock): the lag is skew plus the handler's wait, a trend.
    recordPipeline(result, ts) {
      add(instruments.pipelineTurns, 1, { 'syncom.result': result });
      if (typeof ts === 'number') record(instruments.pipelineLag, Math.max(0, Date.now() - ts));
    },

    recordCleanup(result, count) {
      if (count > 0) add(instruments.cleanupTombstones, count, { 'syncom.result': result });
    },

    recordCarry(brought, missing) {
      if (brought > 0) add(instruments.carriedBlobs, brought, { 'syncom.result': 'brought' });
      if (missing > 0) add(instruments.carriedBlobs, missing, { 'syncom.result': 'missing' });
    },

    recordDump(kind) {
      add(instruments.dumpPages, 1, { 'syncom.kind': kind });
    },

    recordInsertNamed(result) {
      add(instruments.insertsNamed, 1, { 'syncom.result': result });
    },

    recordShared(result, count) {
      if (count > 0) add(instruments.sharedOps, count, { 'syncom.result': result });
    },

    recordSharedEntry(result) {
      add(instruments.sharedEntries, 1, { 'syncom.result': result });
    },

    // The entry's newest op's stamp (the origin's clock) to its apply: skew and the bus's transit, a trend.
    recordSharedLag(ms) {
      record(instruments.sharedLag, ms);
    },

    recordRevoke(via) {
      add(instruments.revokes, 1, { 'syncom.via': via });
    },

    recordUnrevoke(via) {
      add(instruments.unrevokes, 1, { 'syncom.via': via });
    },

    recordSession(reason) {
      add(instruments.sessionChanges, 1, { 'syncom.reason': reason });
    },

    recordAsk(result, elapsed) {
      record(instruments.asks, elapsed, { 'syncom.result': result });
    },

    recordRead(procedure, result, rows) {
      add(instruments.reads, 1, { 'syncom.procedure': procedure, 'syncom.result': result });
      record(instruments.readRows, rows, { 'syncom.procedure': procedure });
    },

    // `elapsed`: how long the transfer took, where whoever counts it timed one (a blob that crossed a link).
    recordBlob(direction, result, bytes, elapsed) {
      add(instruments.blobs, 1, { 'syncom.direction': direction, 'syncom.result': result });
      if (bytes > 0) add(instruments.blobBytes, bytes, { 'syncom.direction': direction });
      if (elapsed !== undefined) record(instruments.blobDuration, elapsed, { 'syncom.direction': direction });
    },

    recordForward(result) {
      add(instruments.tabsCalls, 1, { 'syncom.result': result });
    },

    recordFailover(kind) {
      add(instruments.tabsFailovers, 1, { 'syncom.kind': kind });
    },

    recordConnector(direction, result, count) {
      if (count > 0) add(instruments.connectorRows, count, { 'syncom.direction': direction, 'syncom.result': result });
    },

    recordTool(verb, result) {
      add(instruments.toolCalls, 1, { 'syncom.procedure': verb, 'syncom.result': result });
    },

    // A write of several writers and a conflict: `retried` (made again), `exhausted` (given up: `reason` why) or
    // `landed` after one — the conflicts counted, the tries of a write that met one recorded once it is settled.
    recordWriteConflict(result, path, attempts, reason) {
      if (result !== 'landed') {
        const labels = { 'syncom.result': result, 'syncom.path': path };
        if (reason !== null && reason !== undefined) labels['syncom.reason'] = reason;
        add(instruments.writeConflicts, 1, labels);
      }
      if (result !== 'retried') record(instruments.writeAttempts, attempts, { 'syncom.path': path });
    },

    // A named lock: how long its request waited (`wait`) and how long it was held (`held`) — never by its name.
    recordLock(phase, elapsed, result) {
      record(phase === 'held' ? instruments.locksHeld : instruments.locksWait, elapsed, { 'syncom.result': result });
    },

    recordMaintenance(isLeader) {
      add(instruments.maintenanceChanges, 1, { 'syncom.leader': isLeader });
    },

    recordFollow(count) {
      if (count > 0) add(instruments.followRecords, count);
    },

    /**
     * Registers `read` — `() => ({ outbox, queue, cache, catalog, log })` —
     * behind the observable gauges, which the SDK samples when it collects: a
     * gauge reads the key it is named by and observes nothing where `read`
     * answers no number for it, so the sync plugin registers its own beside
     * the database's (`{ uploads }`). One storage per meter for these: two
     * would observe over each other.
     */
    gauges(read) {
      if (!gauges) return;
      for (const entry of gauges) {
        const gauge = entry[0];
        const key = entry[1];
        try {
          gauge.addCallback((result) => {
            try {
              const value = read()[key];
              if (typeof value === 'number') result.observe(value);
            } catch {}
          });
        } catch {}
      }
    },
  });
};

/** The plugin: the writer built from `createDatabase({ telemetry })`, handed to the core. */
const telemetry = Object.freeze({
  name: 'telemetry',
  setup({ options, storage, slot, logger }) {
    const about = { name: storage?.name ?? null, slot: slot ?? null, logger };
    return { telemetry: createTelemetry(options.telemetry, about) };
  },
});

module.exports = { createTelemetry, telemetry };
