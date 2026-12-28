'use strict';

// A record as the log makes it: folded from the first whole-record op retained of it, some ops left out where they
// are named — what `repair()` writes back over a file that fails, and what a record is without the ops a host refused
// where the host's own cannot stand for it (src/replication/remake.js). Requires ops.js, log.js and vector.js only.

const { applyOp, keepScope } = require('./ops.js');
const { isAppliedHere } = require('./log.js');
const { opKey } = require('./vector.js');

// The ops a record is made of whole: what a fold of the log may begin at.
const WHOLE = new Set(['write', 'merge', 'delete']);

/** An op by its stream and seq: how a refused one is named. */
const refOf = (stream, seq) => `${stream}:${seq}`;
const NONE = new Set();

/** `entry` with an op over it, its stamp heard and its scope kept. */
const folded = (core, entry, op) => {
  core.clock.observe(op.ts);
  return keepScope(core, applyOp(entry, op, core.limits).entry, entry, op);
};

/**
 * What a peer replaying this node's log would hold of `sid` — `{ entry, from, to, ops }`, the positions folded and how
 * many — from the first whole-record op (or purge) retained; null where there is none. `out` is left out of it.
 */
const foldedFromLog = (core, sid, out = NONE) => {
  const retained = core.log.entriesOf(sid);
  let entry = null;
  let from = -1;
  let to = -1;
  let ops = 0;
  for (let i = 0; i < retained.length; i++) {
    const held = retained[i];
    const { op } = held;
    if (!isAppliedHere(held, core) || out.has(refOf(opKey(op), op.seq))) continue;
    if (from === -1 && op.type !== 'purge' && (held.scrubbed || !WHOLE.has(op.type))) continue;
    if (from === -1) from = held.seq;
    entry = folded(core, entry, op);
    to = held.seq;
    ops++;
  }
  return from === -1 ? null : { entry, from, to, ops };
};

module.exports = { refOf, folded, foldedFromLog };
