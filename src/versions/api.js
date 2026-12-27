'use strict';

// The versions API — the versions plugin's (./versions.js) — over the
// `core` Storage lends (Storage#lend): a record at a version
// (`get(sid, { at })`), its history, the patches between two versions
// (`diff`) and the way back (`restore`), and the tags (`tag`, `untag`,
// `at`). A version is read out of the log by ./history.js and a tag's copy
// by ./tags.js; the patches are the core's (src/patch.js) and land through
// `applyPatches` (src/patches.js, the core's too: the undo subpath stands on
// it) inside the mutation queue — rehearsed first, so a restore lands whole
// or not at all. The storage keeps one stub per method (`Storage#api`), so
// the public surface stays on the facade and the bodies live here.

const { snapshotPage } = require('../bootstrap.js');
const { isAlive, deepEqual, kindsOf } = require('../ops.js');
const { decompose } = require('../compose.js');
const { parseVersion, within, exactStart, fold, gone } = require('./history.js');
const { opKey } = require('../vector.js');
const { isAppliedHere } = require('../log.js');
const { diffViews } = require('../patch.js');
const { runHook } = require('../hooks.js');
const { traced } = require('../telemetry/writer.js');
const { asJson, isRecordSid, invalidSid } = require('../shape.js');
const { SyncomError, ArgumentError, DataError } = require('../errors.js');
const { sealed, reading, applyPatches } = require('../patches.js');

// The record at a tag, as an entry: its file as it was — the tag's copy,
// or the file as it is when nothing changed it since — parsed; `null`
// when it was not there.
const entryAt = async (core, name, sid) => {
  if (!isRecordSid(sid)) return null;
  const { exists, raw } = await core.tags.readAt(name, sid);
  if (!exists) return null;
  if (raw !== null) return core.entries.parse(sid, raw);
  // No copy: nothing landed on the file since the tag. A record held since
  // (a write whose file failed, or one deferred) reads as the file, which
  // is still the tag's state — but a landing may be laying it now, the
  // tag's copy first and the new file after: read inside a landing step,
  // where none runs, the copy looked for again.
  if (core.entries.held(sid)) return core.landing(() => entryLanded(core, name, sid));
  return core.entries.load(sid);
};

const entryLanded = async (core, name, sid) => {
  const { exists, raw } = await core.tags.readAt(name, sid);
  if (!exists) return null;
  if (raw !== null) return core.entries.parse(sid, raw);
  return core.entries.held(sid) ? core.entries.parse(sid, await core.entries.file(sid)) : core.entries.load(sid);
};

// The retained entries of `sid` this node applied, oldest first, and the
// seq of its purge when the record is purged (0 when the purge itself is
// no longer retained; `null` when not purged). An encrypted record has no
// past in the log.
const applied = async (core, sid) => {
  if (!isRecordSid(sid)) return { entries: [], purged: null, current: null };
  const current = await core.entries.load(sid);
  if (current?.encrypted) throw sealed(sid, '; it has no history');
  const logged = core.log.entriesOf(sid);
  const entries = [];
  let purge = null;
  for (let i = 0; i < logged.length; i++) {
    const entry = logged[i];
    if (!isAppliedHere(entry, core)) continue;
    entries.push(entry);
    if (purge === null && entry.op.type === 'purge') purge = entry;
  }
  let purged = null;
  if (purge !== null) purged = purge.seq;
  else if (current?.meta?.purged) purged = 0;
  return { entries, purged, current };
};

// Whether the fold of everything retained of `sid` reads as the record
// does: when it does not, compaction took something a retained op still
// depends on (a counter incremented across the reset the fold starts at).
const present = async (core, sid, folded) => {
  const current = await core.entries.load(sid);
  const now = current !== null && isAlive(current) ? current.data : null;
  const then = folded !== null && isAlive(folded) ? folded.data : null;
  return deepEqual(now, then);
};

// The entries of `sid` inside `version`, and where to fold them from; null
// when the record was not there (or was purged). Throws ALX_ERR_HISTORY_GONE when
// the log cannot give the version exactly, ALX_ERR_INVALID_VERSION for a seq this
// log has not reached.
const past = async (core, sid, version) => {
  const { log } = core;
  if (version.kind === 'event') {
    if (version.epoch !== log.epoch) throw gone(sid, 'epoch');
    if (version.seq >= log.next) {
      throw new DataError(`at: ${log.formatId(version.seq)} is not in this log yet`, {
        code: 'ALX_ERR_INVALID_VERSION',
      });
    }
  }
  const { entries, purged, current } = await applied(core, sid);
  const inside = [];
  let isPurgeInside = false;
  let isMergeAfter = false;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (within(version, entry)) {
      inside.push(entry);
      if (entry.seq === purged) isPurgeInside = true;
    }
    if (version.kind === 'stamp' && entry.op.type === 'merge' && entry.op.ts > version.ts) isMergeAfter = true;
  }
  if (purged !== null) {
    // After the purge, nothing; before it, nothing readable.
    if (purged === 0 || isPurgeInside) return null;
    throw gone(sid, 'scrubbed');
  }
  if (isMergeAfter) throw gone(sid, 'merge');
  const droppedTs = log.droppedTs;
  if (inside.length === 0) {
    if (droppedTs === 0 || core.catalog.row(sid) === null) return null;
    throw gone(sid, 'compacted');
  }
  const { start, exact } = exactStart(inside, droppedTs);
  if (!exact) throw gone(sid, 'compacted');
  if (droppedTs > 0) {
    // The whole retained past must read as the present does, or the cut
    // cannot be trusted either.
    const all = fold(entries, exactStart(entries, droppedTs).start, core);
    const last = all.length > 0 ? all[all.length - 1].entry : null;
    if (current === null || !(await present(core, sid, last))) throw gone(sid, 'compacted');
  }
  return { entries: inside, start };
};

// The entry of `sid` at `version` — a tag's copy, or the fold of the log,
// a span (`syncom.version`) when a tracer listens — and how many entries
// the fold ran over; the entry is null when the record was not there.
const versionEntry = async (core, sid, version) => {
  if (version.kind === 'tag') return { entry: await entryAt(core, version.name, sid), folded: 0 };
  const read = async () => {
    const was = await past(core, sid, version);
    if (was === null) return { entry: null, folded: 0 };
    const steps = fold(was.entries, was.start, core);
    return { entry: steps.length > 0 ? steps[steps.length - 1].entry : null, folded: was.entries.length };
  };
  const { otel } = core;
  if (!otel.enabled) return read();
  return traced(otel, 'syncom.version', {}, read, (result) => ({ 'syncom.ops.count': result.folded }));
};

// The entry of `sid` at a version — the present when `at` is undefined,
// a tag's copy, or the fold of the log — or null when it was not there.
const entryOf = async (core, sid, at) => {
  if (at === undefined) return core.entries.load(sid);
  return (await versionEntry(core, sid, parseVersion(at))).entry;
};

/**
 * `get(sid, { at })`: the record at a version — an event id (as this node
 * held it after that entry), a stamp (every op stamped at or below it),
 * `{ vector }` (every op it covers) or `{ tag }` — folded from the log
 * (src/versions/history.js) or read from the tag's copy, through the lens and the
 * read hooks, which see `at`.
 */
const getAt = async (core, sid, at) => {
  const version = parseVersion(at);
  await runHook(core.hooks, 'beforeRead', { sid, at });
  const { entry } = await versionEntry(core, sid, version);
  const data = await reading(core, sid, entry);
  const replaced = await runHook(core.hooks, 'afterRead', { sid, at }, data);
  return replaced === undefined ? data : replaced;
};

// What a cursor at a tag reads through: the tag's catalog, and the record
// as it was — lensed, without the read hooks, like the live seam. A tag
// does not change, so there is nothing to watch, and its catalog carries
// no text index. The catalog is read at the first use (`ready`, which
// the Cursor awaits before it reads).
const sourceAt = (core, name) => {
  const { tags } = core;
  const catalog = () => tags.catalogOf(name);
  return {
    logger: core.logger,
    ready: () => tags.ensure(name),
    candidates: (entity, query) => catalog().candidates(entity, query),
    sids: (entity) => catalog().sids(entity),
    row: (sid) => catalog().row(sid),
    indexed: (entity) => catalog().indexed(entity),
    indexes: (entity) => catalog().indexes(entity),
    scan: (entity, plan, after) => catalog().scan(entity, plan, after),
    estimate: (entity, plan) => catalog().estimate(entity, plan),
    cardinality: (entity, field, values) => catalog().cardinality(entity, field, values),
    live: (entity) => catalog().live(entity),
    posting: (entity, field, values) => catalog().posting(entity, field, values),
    searches: () => {
      throw new ArgumentError(`select(): $text is not served at tag ${name}: a tag keeps no text index`);
    },
    subscribe: () => {
      throw new ArgumentError(`watch(): tag ${name} does not change`);
    },
    load: async (sid) => {
      const entry = await entryAt(core, name, sid);
      if (entry === null || entry.encrypted || !isAlive(entry)) return null;
      return core.view(sid, entry);
    },
  };
};

/**
 * The patches that turn record `sid` as it was at `from` into how it is at
 * `to` (the present when omitted): per field by kind — a register's new
 * value, a counter's delta, a set's added and removed elements, a text's
 * or a list's splices, a tree's moves — a field gone as an `unset`, one
 * that changed kind as an `unset` and the field made again as what it is
 * (a register by its `put`), the `unset`s first; a record that was not
 * there as a `write` of the registers plus the other kinds made again. In
 * the terms the application writes (through the lens); a text's marks are
 * not diffed. Raw: no read hooks. Rejects as `get(sid, { at })`
 * would for either version; `ALX_ERR_ENCRYPTED` for an encrypted record.
 */
const diff = async (core, sid, from, to) => {
  if (!isRecordSid(sid)) throw invalidSid(sid);
  const entries = await Promise.all([entryOf(core, sid, from), entryOf(core, sid, to)]);
  const was = entries[0];
  const now = entries[1];
  if (was?.encrypted || now?.encrypted) throw sealed(sid);
  // Each reading in the op model's terms: flat, every path a field.
  const live = async (entry) => {
    if (entry === null || !isAlive(entry)) return { flat: null, kinds: {} };
    const kinds = kindsOf(entry, core.plugins);
    const flat = decompose(await core.view(sid, entry), entry, core.plugins);
    // A field not in the reading — under a member that is not shown — is no field of it.
    for (const field of Object.keys(kinds)) {
      if (!Object.hasOwn(flat, field)) delete kinds[field];
    }
    return { flat, kinds };
  };
  const readings = await Promise.all([live(was), live(now)]);
  const before = readings[0];
  const after = readings[1];
  const isPurged = now?.meta.purged !== undefined && now.meta.purged !== null;
  const context = { from: { entry: was }, to: { entry: now } };
  const options = { purged: isPurged, plugins: core.plugins, context };
  return asJson(diffViews(before.flat, before.kinds, after.flat, after.kinds, options));
};

/**
 * Makes record `sid` read as it did at `at` — `diff(sid, undefined, at)`
 * applied: new ops that lead back, so the step is a version of its own
 * and merges like any write. Resolves to how many ops it took.
 */
const restore = async (core, sid, at, { actor, source = null, retries, retryFor } = {}) => {
  if (at === undefined) throw new ArgumentError('restore() takes a version');
  return applyPatches(core, sid, await diff(core, sid, undefined, at), { actor, source, retries, retryFor });
};

/**
 * Names the storage as it is now: a tag — `{ name, eventId, seq, ts,
 * vector, createdAt }` — that `at(name)` and `get(sid, { at: { tag } })`
 * read records through as they were when it was taken. Kept on this node
 * (tags do not replicate) as the catalog of the moment plus a copy of
 * each record's file made before its first change after the tag; a tag
 * costs nothing per record until the record changes. `name` is a
 * [sid](../guide/database#custom-identifiers); rejects with
 * `ALX_ERR_TAG_EXISTS`.
 */
const tag = async (core, name) => {
  if (!isRecordSid(name)) throw new ArgumentError('tag() takes a name of the sid form');
  // What is in flight lands first (outside the queue), then the deferred
  // files (inside it); what is held after that failed to write.
  await core.drain();
  return core.run(async () => {
    await core.flushDeferred();
    // A record logged but not on disk has no file to copy from: the tag
    // waits for it to land (the next write of it, or the next open).
    const held = core.entries.heldSids();
    if (held.size > 0) {
      const sids = [...held];
      const message = `tag(): ${sids.join(', ')}: logged, but not written; take the tag once they land`;
      throw new SyncomError(message, { code: 'ALX_ERR_UNPERSISTED', sids });
    }
    const rows = core.catalog.rows();
    const take = () =>
      core.tags.take(name, {
        eventId: core.log.lastEventId,
        seq: core.log.next - 1,
        ts: core.log.latestTs,
        vector: core.log.vector,
        rows,
      });
    const { otel } = core;
    if (!otel.enabled) return take();
    return traced(otel, 'syncom.tag', {}, take, () => ({ 'syncom.records': rows.length }));
  });
};

/** Drops a tag; what the next older tag needs of its copies moves there. Rejects with `ALX_ERR_TAG_NOT_FOUND`. */
const untag = async (core, name) => {
  if (typeof name !== 'string') throw new ArgumentError('untag() takes a name');
  const drop = () => core.tags.drop(name);
  const { otel } = core;
  return core.run(() => (otel.enabled ? traced(otel, 'syncom.untag', {}, drop, () => ({})) : drop()));
};

/**
 * A view of the storage at tag `name`: the tag's fields plus `get(sid)` —
 * the record as it was, through the lens and the read hooks (`at: { tag }`)
 * — and `has(sid)`, whether it was a live record then. Throws
 * `ALX_ERR_TAG_NOT_FOUND` for a tag this node has not; the tag's catalog is read
 * at the view's first read, and a reader of a tag whose catalog is gone is
 * told `ALX_ERR_TAG_NOT_FOUND` then.
 */
const at = (core, name) => {
  if (typeof name !== 'string') throw new ArgumentError('at() takes a name');
  const { tags } = core;
  const info = tags.info(name);
  const ready = () => tags.ensure(name);
  const source = sourceAt(core, name);
  const get = (sid) => getAt(core, sid, { tag: name });
  // What a snapshot page reads: the tag's catalog and entries, under the
  // tag's position — the pages another storage joins to stand at the tag.
  const paging = {
    get catalog() {
      return tags.catalogOf(name);
    },
    log: {
      landed() {
        return { eventId: info.eventId, vector: { ...info.vector } };
      },
    },
    entries: { load: (sid) => entryAt(core, name, sid) },
    scopeOf: core.scopeOf,
    scoped: core.scoped,
    logger: core.logger,
    otel: core.otel,
  };
  return {
    ...info,
    get,
    has: async (sid) => {
      await ready();
      return isRecordSid(sid) && tags.hasAt(name, sid);
    },
    list: async () => {
      await ready();
      return [...tags.catalogOf(name).sids()];
    },
    collection: (entity) => {
      if (!core.entities.has(entity)) throw new ArgumentError(`collection(): unknown entity ${entity}`);
      return {
        name: entity,
        get: async (sid) => {
          if (!isRecordSid(sid)) return null;
          await ready();
          return tags.rowAt(name, sid)?.type === entity ? get(sid) : null;
        },
        select: (query) => core.cursor(source, entity, query),
        count: (query) => core.cursor(source, entity, query).count(),
      };
    },
    snapshot: async (options) => {
      await ready();
      return snapshotPage(paging, options);
    },
  };
};

// The storage at a version that is no tag — an event id, a stamp, a vector
// — read out of the log: every record folded to it, the vector of the ops
// within it, and the pages another storage joins to stand there
// (`branch(parent, { from: { at } })`). Exact only while the log retains
// what the version needs: a record compacted past it is ALX_ERR_HISTORY_GONE on
// the read, and so is a stream cut by compaction with nothing of it inside
// the version — under `retention: 'all'`, never.
const atVersion = (core, given) => {
  const version = parseVersion(given);
  if (version.kind === 'tag') return at(core, version.name);
  const { log } = core;
  if (version.kind === 'event') {
    if (version.epoch !== log.epoch) throw gone(null, 'epoch');
    if (version.seq >= log.next) {
      throw new DataError(`at: ${log.formatId(version.seq)} is not in this log yet`, {
        code: 'ALX_ERR_INVALID_VERSION',
      });
    }
  }
  // Everything the log retains, from its floor: below it is compacted.
  const retained = log.since(log.formatId(Math.max(0, log.floor - 1))) ?? [];
  const inside = [];
  const streams = new Map();
  const adopted = new Map();
  for (const entry of retained) {
    if (entry.skipped) continue;
    const key = opKey(entry.op);
    const stream = streams.get(key) ?? { within: 0, outside: false };
    if (within(version, entry)) {
      inside.push(entry);
      stream.within = Math.max(stream.within, entry.op.seq);
      if (entry.op.type === 'advance') {
        for (const name of Object.keys(entry.op.vector)) {
          adopted.set(name, Math.max(adopted.get(name) ?? 0, entry.op.vector[name]));
        }
      }
    } else stream.outside = true;
    streams.set(key, stream);
  }
  // The vector at the version: per stream, the newest op inside it among
  // what the log retains; a stream the log holds nothing of was dropped
  // whole below the floor — all of it inside the version; one retained
  // only past the version was cut by compaction: what came before is gone.
  const vector = {};
  const held = log.vector;
  for (const key of Object.keys(held)) {
    const stream = streams.get(key);
    if (stream === undefined) vector[key] = held[key];
    else if (stream.within > 0) vector[key] = stream.within;
    else if (log.floor > 1) throw gone(null, 'compacted');
  }
  for (const pair of adopted) {
    const key = pair[0];
    const seq = pair[1];
    vector[key] = Math.max(vector[key] ?? 0, seq);
  }
  const last = inside.length > 0 ? inside[inside.length - 1] : null;
  const eventId = version.kind === 'event' ? log.formatId(version.seq) : log.formatId(last === null ? 0 : last.seq);
  const ts = last === null ? 0 : last.op.ts;
  const known = new Set();
  const logged = log.sids();
  for (let i = 0; i < logged.length; i++) known.add(logged[i]);
  const listed = core.catalog.all();
  for (let i = 0; i < listed.length; i++) known.add(listed[i]);
  const sids = [...known];
  sids.sort();
  // Each record folded once for the view: `has`, `list` and the snapshot's
  // pages ask again and again (a failed fold is asked anew).
  const folded = new Map();
  const load = (sid) => {
    let entry = folded.get(sid);
    if (entry === undefined) {
      entry = versionEntry(core, sid, version).then((result) => result.entry);
      entry.catch(() => folded.delete(sid));
      folded.set(sid, entry);
    }
    return entry;
  };
  const entries = { load };
  const paging = {
    catalog: { all: () => sids, row: () => null },
    log: { landed: () => ({ eventId, vector }) },
    entries,
    scopeOf: core.scopeOf,
    scoped: core.scoped,
    logger: core.logger,
    otel: core.otel,
  };
  const live = async (sid) => {
    const entry = isRecordSid(sid) ? await entries.load(sid) : null;
    return entry !== null && isAlive(entry);
  };
  return {
    eventId,
    vector,
    ts,
    at: given,
    get: (sid) => getAt(core, sid, given),
    has: live,
    list: async () => {
      const out = [];
      for (const sid of sids) {
        if (await live(sid)) out.push(sid);
      }
      return out;
    },
    snapshot: (options) => snapshotPage(paging, options),
  };
};

// The fold and the versions handed out — `folded`, how many entries, for the span.
const versions = async (core, sid, limit, cut) => {
  await runHook(core.hooks, 'beforeRead', { sid, history: true });
  const { entries, purged } = await applied(core, sid);
  const droppedTs = core.log.droppedTs;
  const { start, exact: fromReset } = exactStart(entries, droppedTs);
  const steps = fold(entries, start, core);
  // The fold is whole — each version is the record after its op — but the
  // lens and afterRead run for the versions handed out alone.
  let cutAt = steps.length;
  if (cut !== null) {
    for (let i = 0; i < steps.length; i++) {
      if (steps[i].logged.seq < cut.seq) continue;
      cutAt = i;
      break;
    }
  }
  const first = Math.max(0, cutAt - limit);
  const shown = steps.slice(first, cutAt);
  const out = [];
  for (const { logged, entry, delta } of shown) {
    const { seq, op, scrubbed } = logged;
    const version = {
      eventId: core.log.formatId(seq),
      seq,
      ts: op.ts,
      origin: op.origin,
      actor: op.actor ?? null,
      message: op.msg ?? null,
      type: op.type,
      fields: Object.keys(delta),
      data: null,
    };
    // Before a purge the payloads are gone: the ops are listed, their
    // content is not.
    if (scrubbed) version.scrubbed = true;
    if (purged === null || seq >= purged) {
      version.data = isAlive(entry) ? asJson(await core.view(sid, entry)) : null;
    } else {
      version.fields = [];
      version.scrubbed = true;
    }
    const replaced = await runHook(core.hooks, 'afterRead', { sid, at: version.eventId }, version.data);
    if (replaced !== undefined) version.data = replaced;
    out.push(version);
  }
  out.reverse();
  const last = steps.length > 0 ? steps[steps.length - 1].entry : null;
  const exact = fromReset && (await present(core, sid, last));
  return { versions: out, complete: droppedTs === 0 && first === 0, exact, folded: entries.length };
};

// The span attributes of a history read.
const historyAttributes = (result) => ({
  'syncom.ops.count': result.folded,
  'syncom.versions': result.versions.length,
  'syncom.exact': result.exact,
});

/**
 * The record's past as this node's log holds it: one version per op of
 * the record this node applied, newest first — `{ eventId, seq, ts,
 * origin, actor, type, fields, data, scrubbed? }`, `data` the record as it
 * read after the op (`null` once deleted) through the lens and `afterRead`,
 * `fields` what the op changed. `exact` says the versions are what this
 * node held (false once compaction took something a retained op still
 * depends on), `complete` that the list reaches the first op the node
 * ever applied to the record (nothing dropped, nothing cut by `limit`).
 * `before`, an event id of this log, pages back: the versions older than
 * it. Rejects with ALX_ERR_ENCRYPTED for an encrypted record.
 */
const history = async (core, sid, { limit = 50, before } = {}) => {
  if (!(Number.isInteger(limit) && limit > 0) && limit !== Infinity) {
    throw new ArgumentError('history({ limit }) takes a positive integer');
  }
  let cut = null;
  if (before !== undefined) {
    cut = parseVersion(before);
    if (cut.kind !== 'event') throw new ArgumentError('history({ before }) takes an event id');
    if (cut.epoch !== core.log.epoch) throw gone(sid, 'epoch');
  }
  const read = () => versions(core, sid, limit, cut);
  const { otel } = core;
  const { folded, ...result } = otel.enabled
    ? await traced(otel, 'syncom.history', {}, read, historyAttributes)
    : await read();
  return result;
};

module.exports = { getAt, diff, restore, tag, untag, at, atVersion, history };
