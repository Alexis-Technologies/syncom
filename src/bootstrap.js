'use strict';

// Bootstrap: how a node that cannot be resumed from a peer's log gets the
// peer's state. The host serves `snapshot()` pages — live records AND
// tombstones, with their metadata, in sid order — and the dialer joins each
// page through `mergeSnapshot()` as `merge` ops of its own (so the joined
// state also reaches the peers that resume from ITS log: bootstrap is
// transitive), then records through `adoptVector()` which ops the joined
// state covers. `core` is what Storage lends its write paths — see
// Storage#open.

const { assignData } = require('./lazy.js');
const {
  applyOp,
  isAlive,
  keepScope,
  latestClock,
  latestHeld,
  mergeEntry,
  normalizeMeta,
  settleMeta,
} = require('./ops.js');
const { keepRev } = require('./local-id.js');
const { ENTRIES } = require('./symbols.js');
const { seqAt, opKey, parseEventId } = require('./vector.js');
const { sayingOf, takenOf, newsOf, tellWords } = require('./word.js');
const { fingerprintOf } = require('./header.js');
const { link } = require('./commit.js');
const { traced, now } = require('./telemetry/writer.js');
const { GLOBAL_SCOPE, isInScope } = require('./scope.js');
const { isEverything } = require('./grants.js');
const { isPlainObject, asJson, isRecordSid, isStreamName, nestsWithin, MAX_WIRE_DEPTH } = require('./shape.js');
const { isUnder } = require('./paths.js');
const { isNewer, heldOver } = require('./hold.js');
const { ArgumentError } = require('./argument-errors.js');

const DEFAULT_LIMIT = 500;

// The index of the first element of a sorted array above `value`.
const upperBound = (sorted, value) => {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (sorted[mid] <= value) low = mid + 1;
    else high = mid;
  }
  return low;
};

// Whether a record goes on a page for `scopes`: a live one as the scope function reads it, a tombstone — whose data is
// empty — by the scope it was buried in (src/ops.js `keepScope`), and one nothing says a scope of (made before this
// database had a scope function) on a page for every scope alone. A scope function that throws on a record leaves
// that record out — never the page, which would fail every snapshot of this node while the record is there.
// `hasGlobal` false leaves the global records out: a peer that has them asks for a scope more.
const isOnPage = (core, sid, entry, scopes, hasGlobal = true) => {
  if (scopes === null && hasGlobal) return true;
  const isIn = (scope) => isInScope(scope, scopes) && (hasGlobal || scope !== GLOBAL_SCOPE);
  if (core.scoped && !isAlive(entry)) return entry.scope === undefined ? isEverything(scopes) : isIn(entry.scope);
  try {
    return isIn(core.scopeOf(sid, entry.data));
  } catch (error) {
    core.logger.warn({ event: 'snapshot.skipped', sid, reason: 'scope', err: error });
    return false;
  }
};

// A record as it goes to a peer. A tombstone's scope goes with it: whoever joins it tells its own peers by it.
const recordFrom = (sid, { data, meta, scope }) =>
  scope === undefined ? { sid, data, meta } : { sid, data, meta, scope };

// The ops this node's log retains of a record that are in it as it reads by now, by stream: the newest seq of each. One a
// validator or a hook passed over here is not, and one still landing (`applied`, the log's position) is not said to be.
const seenOf = (log, sid, applied) => {
  const seen = {};
  const entries = log.entriesOf(sid);
  for (let i = 0; i < entries.length; i++) {
    const { op, seq, skipped } = entries[i];
    if (seq <= applied && (skipped !== true || op.withheld === true)) seen[opKey(op)] = op.seq;
  }
  return seen;
};

// Such a record, or null for one that is left out: a peer of `scopes` may not read it, it is sealed, or cannot be read.
const recordOf = async (core, sid, scopes) => {
  const applied = parseEventId(core.log.appliedEventId)?.seq ?? 0;
  const seen = seenOf(core.log, sid, applied);
  let entry = null;
  try {
    entry = await core.current(sid);
  } catch (error) {
    core.logger.warn({ event: 'snapshot.skipped', sid, err: error });
    return null;
  }
  if (entry?.encrypted) return null;
  if (core.ahead === 'hold') entry = heldOver(core, sid, entry);
  if (entry && !isOnPage(core, sid, entry, scopes)) return null;
  return { ...(entry ? asJson(recordFrom(sid, entry)) : { sid, data: null, meta: null }), seen };
};

/**
 * The records `sids` as a peer of `scopes` is handed them beside refused ops: as a snapshot has them, copies, `data` and
 * `meta` null for one this node holds nothing of, and with `seen`, which ops are in each — what the peer has past them
 * it lays over it. One it may not read, a sealed one and one that cannot be read are left out. As many as `bytes` hold,
 * one at least (none for 0): `{ records, left }`, `left` the sids that are to come, a Set — a page of ops of a few bytes
 * may name records of megabytes.
 */
const recordsOf = async (core, sids, scopes, bytes = Infinity) => {
  const records = [];
  const left = new Set();
  let size = 0;
  let isFull = bytes === 0;
  for (const sid of sids) {
    const record = isFull ? null : await recordOf(core, sid, scopes);
    if (isFull) left.add(sid);
    if (record === null) continue;
    if (bytes !== Infinity) size += JSON.stringify(record).length;
    isFull = size > bytes;
    if (isFull && records.length > 0) left.add(sid);
    else records.push(record);
  }
  return { records, left };
};

/** Of such records, handed over by another hub of a shared log, the ones a peer of `scopes` may read. */
const readableOf = (core, records, scopes) => {
  const readable = [];
  for (let i = 0; i < records.length; i++) {
    const { sid, data, meta, scope } = records[i];
    if (data === null || isOnPage(core, sid, { data, meta, scope }, scopes)) readable.push(records[i]);
  }
  return readable;
};

// One page, over the catalog, which knows every entry with a file — live
// records, tombstones, sealed ones — in sid order: no directory listing per
// page, no load of what the row already says is sealed. `cursor` is the
// last sid of the previous page; `null` back means done. `held` is the sids
// something is held of for a newer schema version (src/hold.js), sorted: such
// a record goes out as it will be, whether or not anything of it reads here
// — the vector beside the page says this node has those ops.
const pageOf = async (core, { cursor = null, limit = DEFAULT_LIMIT, scopes = null, global } = {}, held = []) => {
  const { catalog, log } = core;
  // Before a record is read: what lands while the page is made is past it, and comes by the log.
  const { eventId, vector } = log.landed();
  const sids = catalog.all();
  const records = [];
  let last = cursor;
  let index = cursor === null ? 0 : upperBound(sids, cursor);
  let at = cursor === null ? 0 : upperBound(held, cursor);
  while (index < sids.length || at < held.length) {
    // The two lists as one, in sid order.
    const isWaiting = at < held.length && (index >= sids.length || held[at] <= sids[index]);
    const sid = isWaiting ? held[at] : sids[index];
    if (isWaiting) at++;
    if (sids[index] === sid) index++;
    last = sid;
    if (catalog.row(sid)?.encrypted) continue;
    let entry = null;
    try {
      entry = await core.entries.load(sid);
    } catch (error) {
      // A record this node cannot read is this node's problem to report
      // (it does, on the read); the page goes out without it.
      core.logger.warn({ event: 'snapshot.skipped', sid, err: error });
      continue;
    }
    if (entry?.encrypted) continue;
    if (isWaiting) entry = heldOver(core, sid, entry);
    if (!entry) continue;
    if (!isOnPage(core, sid, entry, scopes, global !== false)) continue;
    records.push(recordFrom(sid, entry));
    if (records.length >= limit) return { records, cursor: last, eventId, vector };
  }
  return { records, cursor: null, eventId, vector };
};

/** One page of this node's state for a peer: `storage.snapshot(options)`. */
const snapshotPage = (core, options = {}, held = undefined) => {
  const { otel } = core;
  if (!otel.enabled) return pageOf(core, options, held);
  const attributes = { 'syncom.limit': options.limit ?? DEFAULT_LIMIT };
  return traced(
    otel,
    'syncom.snapshot',
    attributes,
    () => pageOf(core, options, held),
    (page) => ({ 'syncom.records': page.records.length, 'syncom.done': page.cursor === null }),
  );
};

// The scope of a snapshot's record on this node: a live one's as the scope function reads it; a tombstone's as this
// node filed it, else as it was where this node still holds the record alive, else as the page says — undefined where
// nothing does.
const scopeOfRecord = (core, record, data, meta, current) => {
  if (!core.scoped) return GLOBAL_SCOPE;
  if (isAlive({ meta: meta ?? {} })) return core.scopeOf(record.sid, data ?? current?.data ?? {});
  if (current?.scope !== undefined) return current.scope;
  if (current && isAlive(current)) return core.scopeOf(record.sid, current.data);
  return record.scope === GLOBAL_SCOPE || isStreamName(record.scope) ? record.scope : undefined;
};

// A peer's record as a copy this node may join — `{ data, meta }` — or null, told: nested past what an op may carry (the
// merge op made of it would be malformed at every peer: a gap in this node's own stream for good), or stamped beyond the
// skew allowed, refused as an op's is in applyRemote: a snapshot is the other way a clock reaches this node.
const joinable = (core, record, horizon) => {
  const isShaped =
    isPlainObject(record) &&
    isRecordSid(record.sid) &&
    nestsWithin(record.data, MAX_WIRE_DEPTH) &&
    nestsWithin(record.meta, MAX_WIRE_DEPTH);
  if (!isShaped) {
    const sid = isPlainObject(record) ? record.sid : typeof record;
    core.logger.warn({ event: 'sync.record.malformed', sid });
    return null;
  }
  const data = asJson(record.data);
  const meta = settleMeta(asJson(record.meta));
  const latest = latestClock(meta, false, core.limits);
  if (latest === null || latest[0] <= horizon) return { data, meta };
  const ahead = latest[0] - horizon;
  core.logger.warn({ event: 'sync.record.skew', sid: record.sid, ts: latest[0], ahead });
  return null;
};

/**
 * A host's record of `sid` as an entry of this node's shape: null where the host holds none, undefined where it cannot
 * stand for this node's — malformed, or of a newer schema version than this node applies.
 */
const entryOfRecord = (core, record) => {
  if (isPlainObject(record) && record.data === null && record.meta === null) return null;
  const taken = joinable(core, record, Date.now() + core.maxSkew);
  if (taken === null || (isNewer(core, { type: 'merge', ...taken }) && core.ahead === 'hold')) return undefined;
  const { sid } = record;
  core.observe(latestClock(taken.meta, false, core.limits), sid);
  const op = { origin: core.nodeId, seq: 0, ts: core.clock.now(), type: 'merge', sid, ...taken };
  const { entry } = applyOp(null, op, core.limits);
  const scope = scopeOfRecord(core, record, taken.data, taken.meta, null);
  if (scope === undefined) return entry;
  return keepScope(core, entry, null, { ...op, scope });
};

// One snapshot record as a merge op of this node's own: run through the
// write hooks, stamped above everything this node holds for it and above
// the joined meta. A record that is refused or changes nothing leaves no op.
// One of a newer schema version is held, where newer versions are: the op is
// minted over what is held of the record already — the same state twice is
// one op — logged, and applied to nothing.
const mergeOne = async (batch, record) => {
  const { core, via, from } = batch;
  const { otel } = core;
  const startedMs = otel.enabled ? now() : 0;
  const taken = joinable(core, record, batch.horizon);
  if (taken === null) return;
  const { sid } = record;
  const { data, meta } = taken;
  const current = batch.touched.get(sid) ?? (await core.current(sid));
  if (current?.encrypted) {
    // Sealed here for this node alone: a peer's state of it is not taken.
    return void core.logger.warn({ event: 'sync.record.encrypted', sid });
  }
  const isAhead = isNewer(core, { type: 'merge', meta });
  const isHeld = isAhead && core.ahead === 'hold';
  const base = isHeld ? (batch.states.get(sid) ?? heldOver(core, sid, current)) : current;
  const visible = current && isAlive(current) ? current.data : null;
  const context = { type: 'merge', sid, data, meta, current: visible, encrypted: false, source: null, via, from };
  context.v = core.version;
  context.actor = null;
  if (!isHeld && (await core.hook('beforeWrite', context)) !== undefined) {
    throw new ArgumentError('beforeWrite may only replace data for write and set');
  }
  const scope = scopeOfRecord(core, record, data, meta, base);
  core.observe(latestHeld(current?.meta), sid);
  // The meta normalized for the skew check above is the one asked here and
  // joined below (src/ops.js normalizeMeta keeps it per object): one walk.
  core.observe(latestClock(meta, false, core.limits), sid);
  const op = { origin: core.nodeId, seq: 0, ts: core.clock.now(), type: 'merge', sid };
  if (scope !== undefined && scope !== GLOBAL_SCOPE) op.scope = scope;
  if (from) op.from = from;
  if (data !== undefined) op.data = data;
  if (meta !== undefined) op.meta = meta;
  const { entry, changed, delta, rejected, changes } = applyOp(base, op, core.limits);
  keepRev(entry, base);
  // Of a scope nothing says, it stays so here: never filed as a global one.
  if (scope !== undefined) keepScope(core, entry, base, op);
  // A block of a kind no plugin here knows is left out of what this node
  // holds: told once per record, since the field is gone for its peers too.
  for (const refusal of rejected) {
    if (refusal.reason === 'kind') {
      core.logger.warn({ event: 'sync.record.kind', sid, field: refusal.field, kind: refusal.kind });
    }
  }
  if (!changed) {
    if (otel.enabled) otel.recordCommit('merge', 'noop', now() - startedMs, 'queue');
    return;
  }
  // Numbered within its stream: by the source and the record's scope (src/vector.js opKey).
  const key = opKey(op);
  op.seq = (batch.seqs.get(key) ?? core.log.seqOf(key)) + 1;
  batch.seqs.set(key, op.seq);
  batch.ops.push(op);
  if (isHeld) {
    batch.states.set(sid, entry);
    batch.held.set(op, meta.v);
    batch.pending.push({ ctx: null, op, startedMs, changes: [], isAhead });
    return;
  }
  batch.touched.set(sid, entry);
  // A record the snapshot carries as purged: what this node held of it —
  // a peer's ops taken before the purge — is scrubbed once the batch is durable.
  if (entry.meta.purged) (batch.purged ??= new Set()).add(sid);
  // The batch's own object, joined in place (a path is never `__proto__`).
  let joined = batch.deltas.get(sid);
  if (joined === undefined) batch.deltas.set(sid, (joined = {}));
  assignData(joined, delta);
  batch.pending.push({ ctx: context, op, startedMs, changes, isAhead });
};

// The node a state is joined from names the stream of the ops made of it: an op of any other would be malformed
// at every peer.
const checkSource = (from) => {
  if (from && !isStreamName(from)) throw new ArgumentError('mergeSnapshot(), adoptVector(): from is a node id');
};

/**
 * The bootstrap write path: a snapshot page as merge ops of this node's
 * own, under one turn of the mutation queue — one log append, one chain
 * block, one catalog flush — with each record announced on its own, like a
 * local write.
 */
const mergeBatch = async (core, records, via, from) => {
  checkSource(from);
  const batch = {
    core,
    via,
    from,
    horizon: Date.now() + core.maxSkew,
    seqs: new Map(),
    ops: [],
    touched: new Map(),
    deltas: new Map(),
    pending: [],
    purged: null,
    // What is held of it: the ops by the version they wait for, and the records as those leave them.
    held: new Map(),
    states: new Map(),
  };
  for (const record of records) await mergeOne(batch, record);
  if (batch.ops.length === 0) return;
  // Chained and signed here, not in mergeOne: an op's seq is assigned after
  // applyOp, and the link and the signature cover it. The joiner signs the
  // host's state as its own — a snapshot record carries no provenance to
  // sign over.
  const { fps, headers } = await link(batch.ops, core.fingerprintOf, core.sign !== null);
  if (core.sign !== null) {
    for (const op of batch.ops) await core.sign(op);
  }
  const ticket = core.log.enqueue(batch.ops, { fps, headers, skipped: batch.held, held: batch.held });
  await ticket.done;
  const { entries } = ticket;
  const first = entries[0].seq;
  const last = entries[entries.length - 1].seq;
  if (batch.touched.size === 0 || (await core.persist(batch.touched, first, last))) core.log.applied(first, last);
  if (batch.purged) {
    // The purged sids together: every log file holding one of them rewritten once.
    const purged = [];
    for (const sid of batch.purged) purged.push(sid);
    await core.scrub(purged);
  }
  core.saveCatalog();
  const changes = [];
  // Every merge is announced whatever an afterWrite hook did to one of them —
  // all are durable — and the turn after them; the first failure is thrown once.
  let failed = null;
  for (let i = 0; i < batch.pending.length; i++) {
    const { ctx: context, op, startedMs, changes: own, isAhead } = batch.pending[i];
    if (isAhead) core.emit('schema', { kind: 'ahead', op, held: context === null });
    // Held: told, so that whoever relays this log hears of it, and changing nothing.
    if (context === null) {
      core.emit('change', op, via, { changes: own, seq: entries[i].seq });
      if (core.otel.enabled) core.otel.recordCommit('merge', 'held', now() - startedMs, 'queue');
      continue;
    }
    try {
      await core.hook('afterWrite', context, op);
    } catch (error) {
      failed ??= error;
    } finally {
      const entry = batch.touched.get(op.sid);
      core.refresh(op.sid, isAlive(entry) ? entry.data : null, batch.deltas.get(op.sid), null, entry);
      // One entry per op, in order (`mergeOne` pushes both): the position the announce names.
      core.emit('change', op, via, { changes: own, seq: entries[i].seq });
      for (const change of own) changes.push({ sid: op.sid, ...change });
      if (core.otel.enabled) core.otel.recordCommit('merge', 'applied', now() - startedMs, 'queue');
    }
  }
  if (core.listening('transaction')) {
    const ts = batch.ops[batch.ops.length - 1].ts;
    const event = {
      local: true,
      via,
      source: null,
      message: null,
      ops: batch.ops,
      changes,
      ts,
      eventId: core.log.lastEventId,
    };
    event[ENTRIES] = batch.touched;
    core.emit('transaction', event);
  }
  if (failed !== null) throw failed;
};

// The highest seq this node takes for a stream of its own from a host
// (ALX_ERR_REWOUND): room left for 2^32 more ops before a seq is no safe integer —
// past that every peer would refuse its ops as malformed.
const MAX_ADOPTED = Number.MAX_SAFE_INTEGER - 2 ** 32;

// What a host holds more of this node's own streams — `origin`, `origin@scope` — as `{ key: seq }`, or null.
const ownNewsOf = (core, vector, known) => {
  let news = null;
  const keys = Object.keys(vector);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const seq = vector[key];
    if (key !== core.nodeId && !key.startsWith(`${core.nodeId}@`)) continue;
    if (!Number.isSafeInteger(seq) || seq > MAX_ADOPTED || seqAt(known, key) >= seq) continue;
    (news ??= {})[key] = seq;
  }
  return news;
};

/**
 * Records that everything up to `vector` is reflected in this node's state
 * (a snapshot of it was just joined). It travels as `advance` ops in this
 * node's own log, one a scope (src/word.js), so a peer replaying the
 * merges that carried the state also learns which ops they cover — and does
 * not report the next live op of those origins as a gap. This node's own
 * streams are not a peer's to move: their keys are left out — but with `own`,
 * the ALX_ERR_REWOUND path, which takes them alone, up to MAX_ADOPTED
 * (src/sync/manager.js `#rewind`), with the ops its proof carried (`returned`,
 * checked there): each the head of its stream from now on, what the next op of
 * it chains to — a stream taken without one names no predecessor. `proofs` are
 * what backs a peer's vector, and `isChecked` that it is a peer's: taken as a
 * word is (src/word.js `takenOf`). Without it the caller answers for the vector,
 * and the proofs are kept for whoever asks this node. Answers `{ ops, vector }`,
 * the ops logged and what moved, or null where nothing did.
 */
const adopt = async (core, vector, options = {}) => {
  const { via = null, from = null, own = false, returned = null, proofs = null, isChecked = false } = options;
  checkSource(from);
  const known = core.log.vector;
  const heldOf = (key) => seqAt(known, key);
  let taken = { news: null, proofs: new Map(), heads: {}, refused: null };
  if (own) taken.news = ownNewsOf(core, vector, known);
  else if (isChecked || proofs !== null) taken = await takenOf(core, { vector, proofs }, heldOf);
  // The caller's own word stands whatever backs it.
  if (!own && !isChecked) taken.news = newsOf(vector, heldOf, { own: core.nodeId });
  const { news } = taken;
  if (isChecked) {
    tellWords(core, from, { streams: news === null ? 0 : Object.keys(news).length, refused: taken.refused });
  }
  if (news === null) return null;
  if (returned !== null) {
    for (let i = 0; i < returned.length; i++) {
      taken.heads[opKey(returned[i])] = [returned[i].seq, await fingerprintOf(returned[i])];
    }
  }
  core.log.adoptHeads(taken.heads);
  await core.proofs.keep(taken.proofs);
  // Numbered after what it adopts of its own stream (ALX_ERR_REWOUND on `@~`): the
  // seqs below are the host's already.
  const seqOf = (key) => Math.max(seqAt(known, key), seqAt(news, key));
  const ops = sayingOf(core, news, taken.proofs, { from, seqOf });
  const { fps, headers } = await link(ops, core.fingerprintOf, core.sign !== null);
  if (core.sign !== null) {
    for (let i = 0; i < ops.length; i++) await core.sign(ops[i]);
  }
  const ticket = core.log.enqueue(ops, { fps, headers });
  await ticket.done;
  const { entries } = ticket;
  await core.log.advance(news);
  core.log.applied(entries[0].seq, entries[entries.length - 1].seq);
  for (let i = 0; i < ops.length; i++) core.emit('change', ops[i], via, { changes: [], seq: entries[i].seq });
  return { ops, vector: news };
};

/**
 * What a record of a snapshot — or of a dump — reads as on this node, not joined: its paths composed, through the
 * lens from the version it is of. With its `meta` it is joined with nothing, as a merge would join it (a list's
 * elements and a tree's nodes carry their fields then), and its version is the meta's; without one — null — it is
 * data as somebody read it, of `version`. A field of a kind no plugin here knows reads as the value the record was rendered
 * with — what hangs under it names members nobody here can place, and is left out. The record is the caller's still.
 */
const readingOf = (core, { sid, data, meta }, version) => {
  const own = asJson(data);
  if (meta === null) return core.view(sid, { data: own, meta: { v: version } });
  const dropped = [];
  const entry = mergeEntry(null, { data: own, meta: normalizeMeta(meta, core.limits, dropped) }, core.limits);
  for (let i = 0; i < dropped.length; i++) {
    const { field, reason } = dropped[i];
    if (reason !== 'kind' || !Object.hasOwn(own, field)) continue;
    for (const path of Object.keys(entry.data)) {
      if (isUnder(path, field)) delete entry.data[path];
    }
    entry.data[field] = own[field];
  }
  return core.view(sid, entry);
};

module.exports = { recordsOf, readableOf, snapshotPage, entryOfRecord, mergeBatch, adopt, readingOf };
