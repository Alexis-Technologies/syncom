'use strict';

// Records handed over outside a snapshot: beside the ops a host refused of a peer's, for the peer to undo them by
// (src/sync/undoing.js) — each as a snapshot has it, with the ops that are in it. Requires snapshot.js, hold.js,
// vector.js and shape.js only.

const { isOnPage, recordFrom } = require('../snapshot.js');
const { heldOver } = require('../hold.js');
const { opKey, parseEventId } = require('../vector.js');
const { asJson } = require('../shape.js');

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

module.exports = { recordsOf, readableOf };
