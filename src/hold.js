'use strict';

// What comes of a newer schema version than this node runs, under `createDatabase({ schema: { ahead: 'hold' } })`:
// logged and relayed as any op, flagged with its version, applied to nothing until this node runs that version
// (src/database.js #replayHeld). One rule for both ways a record comes — an op (src/replication/apply.js) and a snapshot's
// record (src/replication/join.js): by the op alone, a bootstrap applied at once what a feed would have held, and so did
// the `merge` a relay had made of one. The log lets go of nothing held (src/database.js pins it) and a snapshot of
// this node serves it (`heldOver`): this node's vector says those ops are here, so whoever joins through it would
// otherwise never be offered them. Requires ops.js, log.js and shape.js only.

const { applyOp, isAlive, keepScope } = require('./ops.js');
const { isAppliedHere } = require('./log.js');
const { isPlainObject } = require('./shape.js');

/**
 * The schema version of the data an op carries, or undefined where it carries none: the version its writer ran — of
 * a `merge`, whose writer made nothing, the version its record is of. A `delete`, a `purge` and a merge of a record
 * that is gone have no shape to wait for: held, a deleted record was read on and a purged one kept its payload.
 */
const versionOf = (op) => {
  const { type } = op;
  if (type === 'delete' || type === 'purge') return undefined;
  if (type !== 'merge') return op.v;
  return isPlainObject(op.meta) && isAlive(op) ? op.meta.v : undefined;
};

/** Whether what `op` carries is of a newer schema version than this node runs. */
const isNewer = (core, op) => {
  const version = versionOf(op);
  return core.version !== null && Number.isInteger(version) && version > core.version;
};

/** Whether such an op is held here, not applied. */
const isHeld = (core, op) => core.ahead === 'hold' && isNewer(core, op);

/**
 * Whether such an op is of a version further ahead than this node waits for (`schema.aheadMax`): not a peer's to have
 * held. The log keeps what waits past any retention, and everything behind it, and the version is only the peer's word.
 */
const isTooNew = (core, op) => isHeld(core, op) && versionOf(op) - core.version > core.aheadMax;

/** Whether a log entry waits for its version still — and its payload with it: a scrubbed one has nothing to land. */
const isWaiting = (core, entry) => entry.held !== undefined && entry.scrubbed !== true && !isAppliedHere(entry, core);

/** The record `sid` as it will be once what is held of it lands: `entry` — as it is here, or null — and the held ops over it. */
const heldOver = (core, sid, entry) => {
  let state = entry;
  const entries = core.log.entriesOf(sid);
  for (let i = 0; i < entries.length; i++) {
    if (!isWaiting(core, entries[i])) continue;
    const { op } = entries[i];
    state = keepScope(core, applyOp(state, op, core.limits).entry, state, op);
  }
  return state;
};

/** The sids of the records something is held of, sorted. */
const heldSids = (core) => {
  if (core.ahead !== 'hold') return [];
  const seen = new Set();
  const held = core.log.held();
  for (let i = 0; i < held.length; i++) {
    if (isWaiting(core, held[i])) seen.add(held[i].op.sid);
  }
  const sids = [...seen];
  sids.sort();
  return sids;
};

/**
 * What waits here, `{ ops, records, versions, since }`: how many ops, of how many records, how many of each version, and
 * the stamp of the oldest in the log — what keeps it past its retention — or null for nothing.
 */
const waitingOf = (core) => {
  if (core.ahead !== 'hold') return null;
  const sids = new Set();
  const waiting = { ops: 0, records: 0, versions: {}, since: 0 };
  const held = core.log.held();
  for (let i = 0; i < held.length; i++) {
    if (!isWaiting(core, held[i])) continue;
    const { op, held: version } = held[i];
    if (waiting.ops === 0) waiting.since = op.ts;
    waiting.ops++;
    waiting.versions[version] = (waiting.versions[version] ?? 0) + 1;
    sids.add(op.sid);
  }
  waiting.records = sids.size;
  return waiting.ops === 0 ? null : waiting;
};

module.exports = { versionOf, isNewer, isHeld, isTooNew, isWaiting, heldOver, heldSids, waitingOf };
