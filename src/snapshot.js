'use strict';

// This node's state as somebody else reads it: the pages of a snapshot (`db.snapshot()`) — live records AND
// tombstones, with their metadata, in sid order — that a peer joins which cannot be resumed from the log, a dump is
// written from, a branch forked, a view of the past paged; and what a record of such a page, or of a dump, reads as
// here without joining it (`readingOf`). Reading alone, so the core's: what takes a peer's state is the replication
// plugin's (src/replication/join.js). `core` is what Database lends (Database#lend). Requires ops.js, hold.js,
// scope.js, grants.js, shape.js, paths.js and telemetry/writer.js only.

const { isAlive, mergeEntry, normalizeMeta } = require('./ops.js');
const { heldOver } = require('./hold.js');
const { GLOBAL_SCOPE, isInScope } = require('./scope.js');
const { isEverything } = require('./grants.js');
const { asJson } = require('./shape.js');
const { isUnder } = require('./paths.js');
const { traced } = require('./telemetry/writer.js');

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

module.exports = { isOnPage, recordFrom, snapshotPage, readingOf };
