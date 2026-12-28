'use strict';

// Reading the past out of the log. A version is a cut through the retained
// entries of a record — everything up to an event id (the record as THIS
// node held it after that entry), every op stamped at or below a stamp,
// every op a version vector covers — and the record at that version is the
// fold of the entries inside the cut, the same `applyOp` that built it the
// first time. The fold is exact when nothing compaction dropped can have
// left a trace in it: nothing was ever dropped (`droppedTs` 0), or a reset
// (`write`, `delete`, `purge`) stamped above `droppedTs` is inside the cut —
// a reset discards everything stamped below it, and everything dropped was
// stamped at or below `droppedTs`. One exception is documented: a counter
// slot alive across that reset keeps a sum older increments went into
// (the straddle `repair()` has too); the fold of everything retained is
// compared with the record as it is, which catches it whenever the present
// still shows it. Pure over log entries; the storage runs the lens and the
// hooks.

const { applyOp, keepScope } = require('../ops.js');
const { parseEventId, hasInVector } = require('../vector.js');
const { SyncomError, DataError } = require('../errors.js');

// The ops that start a record over: what is stamped below them is gone from
// the record, whatever the log holds before them. A scrubbed write has no
// data to start from; a purge, scrubbed or not, is the end.
const RESET = new Set(['write', 'delete']);
const isReset = (entry) => entry.op.type === 'purge' || (!entry.scrubbed && RESET.has(entry.op.type));

const gone = (sid, reason) => {
  const why = {
    compacted: 'compaction dropped entries the version depends on',
    scrubbed: 'a purge scrubbed the entries the version depends on',
    epoch: 'the event id belongs to another incarnation of this log',
    merge: 'a snapshot joined after the stamp carries ops stamped before it',
  };
  return new SyncomError(`History of record ${sid} is gone: ${why[reason]}`, {
    code: 'ALX_ERR_HISTORY_GONE',
    sid,
    reason,
  });
};

const isVector = (value) => {
  if (value === null || typeof value !== 'object') return false;
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    const seq = value[keys[i]];
    if (!Number.isSafeInteger(seq) || seq < 0) return false;
  }
  return true;
};

// `at`, checked: an event id (a string), a stamp (a number or a Date),
// `{ vector }` or `{ tag }`. The shape is data, so a wrong one is ALX_ERR_INVALID_VERSION.
const parseVersion = (at) => {
  if (typeof at === 'string') {
    const parsed = parseEventId(at);
    if (parsed === null) throw new DataError(`at: not an event id: ${at}`, { code: 'ALX_ERR_INVALID_VERSION' });
    return { kind: 'event', epoch: parsed.epoch, seq: parsed.seq };
  }
  const stamp = at instanceof Date ? at.getTime() : at;
  if (typeof stamp === 'number') {
    if (!Number.isFinite(stamp) || stamp < 0) {
      throw new DataError(`at: not a stamp: ${at}`, { code: 'ALX_ERR_INVALID_VERSION' });
    }
    return { kind: 'stamp', ts: stamp };
  }
  if (at !== null && typeof at === 'object' && isVector(at.vector)) return { kind: 'vector', vector: at.vector };
  if (at !== null && typeof at === 'object' && typeof at.tag === 'string') return { kind: 'tag', name: at.tag };
  throw new DataError('at: an event id, a stamp (a number or a Date), { vector } or { tag }', {
    code: 'ALX_ERR_INVALID_VERSION',
  });
};

// Whether an applied entry falls inside the version.
const within = (version, entry) => {
  if (version.kind === 'event') return entry.seq <= version.seq;
  if (version.kind === 'stamp') return entry.op.ts <= version.ts;
  return hasInVector(version.vector, entry.op);
};

// Where the fold of `entries` starts, and whether what it gives is what the
// node held: from the first entry when nothing was ever dropped, else from
// the first reset stamped above what was.
const exactStart = (entries, droppedTs) => {
  if (droppedTs === 0) return { start: 0, exact: true };
  for (let start = 0; start < entries.length; start++) {
    const entry = entries[start];
    if (isReset(entry) && entry.op.ts > droppedTs) return { start, exact: true };
  }
  return { start: 0, exact: false };
};

// The fold of `entries` from `start`: one step per entry — the entry of the
// log, the record after it, what the op changed. `core.limits` are the node's
// (`sync.pendingMax`): what it applied under them folds back under them.
const fold = (entries, start, core) => {
  const steps = [];
  let entry = null;
  for (let i = start; i < entries.length; i++) {
    const { op } = entries[i];
    const applied = applyOp(entry, op, core.limits);
    entry = keepScope(core, applied.entry, entry, op);
    steps.push({ logged: entries[i], entry, delta: applied.delta });
  }
  return steps;
};

module.exports = { isReset, gone, parseVersion, within, exactStart, fold };
