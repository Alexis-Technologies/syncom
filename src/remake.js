'use strict';

// A record made again as if some of the ops in it had never been: what a host refused of this node's
// (src/sync/manager.js `#refused`). Such an op is applied nowhere the host relays it, so it has to go here too — and no
// op can take it back: one that would (an `inc` of the other sign, a cut text typed anew) is applied at the host as
// well, over a record that never had what it undoes. A counter was parted by it for good, and a text stood twice on
// every node after a refused `set()`. So the record is the host's as it holds it (`record`, its answer's) and over it
// what this node's log has past the host's vector, the refused ops left out; where the host's cannot stand for this
// node's — it holds fewer kinds, or a newer schema version — the log alone, from its first whole-record op. An op the
// host's record has already is a no-op over it (as after a snapshot), so a vector known to be behind costs a second
// look and nothing else. Requires ops.js, log.js,
// vector.js and shape.js only.

const { applyOp, isAlive, keepScope, changesOver } = require('./ops.js');
const { isAppliedHere } = require('./log.js');
const { opKey, seqAt } = require('./vector.js');
const { deepEqual } = require('./shape.js');

// The ops a record is made of whole: what a fold of the log may begin at.
const WHOLE = new Set(['write', 'merge', 'delete']);

/** An op by its stream and seq: how a refused one is named. */
const refOf = (stream, seq) => `${stream}:${seq}`;
const NONE = new Set();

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

// Whether a stream's key, or a stamp's origin, is this node's own.
const isBy = (nodeId, key) => key === nodeId || key.startsWith(`${nodeId}@`);

// A field's slots less this node's own: a counter's, by stream.
const slotsOfOthers = (slots, nodeId) => {
  const left = {};
  for (const key of Object.keys(slots)) if (!isBy(nodeId, key)) left[key] = slots[key];
  return left;
};

// `entry` less what of the fields named (null: of every one) this node wrote: a register, an unset, a counter's and a
// set's slots of its own; a list, a text or a tree goes whole. What this node wrote of them and was not refused is the
// host's to say; what another instance over the same database wrote is in no log of this one's and may not be there yet.
const lessOwn = ({ data, meta }, nodeId, fields) => {
  const names = fields === null ? null : new Set(fields);
  const isTouched = (field) => {
    if (names === null || names.has(field)) return true;
    for (const name of names) if (field.startsWith(`${name}/`)) return true;
    return false;
  };
  const isKept = (field, stamp) => !isTouched(field) || !isBy(nodeId, stamp[1]);
  const less = { ...meta, clock: {}, counters: {}, sets: {}, blocks: {}, gone: {} };
  const left = {};
  for (const field of Object.keys(meta.clock)) {
    if (!isKept(field, meta.clock[field])) continue;
    less.clock[field] = meta.clock[field];
    left[field] = data[field];
  }
  for (const field of Object.keys(meta.gone)) if (isKept(field, meta.gone[field])) less.gone[field] = meta.gone[field];
  for (const field of Object.keys(meta.counters)) {
    const slots = meta.counters[field];
    less.counters[field] = isTouched(field) ? slotsOfOthers(slots, nodeId) : slots;
  }
  for (const field of Object.keys(meta.sets)) {
    const elements = meta.sets[field];
    if (!isTouched(field)) less.sets[field] = elements;
    else {
      less.sets[field] = {};
      for (const key of Object.keys(elements)) less.sets[field][key] = slotsOfOthers(elements[key], nodeId);
    }
  }
  for (const field of Object.keys(meta.blocks)) if (!isTouched(field)) less.blocks[field] = meta.blocks[field];
  // A write or a delete of the whole record that was refused left its stamp on it.
  if (names === null && meta.base !== null && isBy(nodeId, meta.base[1])) less.base = null;
  if (names === null && meta.deleted !== null && isBy(nodeId, meta.deleted[1])) less.deleted = null;
  return { data: left, meta: less };
};

/**
 * `sid` without the ops `out` names (`refOf`): an entry, null for a record of which nothing is left, undefined where it
 * cannot be made. `record` is the host's as an entry (null: it holds none; undefined: not to be gone by), `vector` the
 * ops that are in it, the newest of each stream. `mine` — several writers over one database — is the record as they hold it, joined less what this node
 * wrote of the fields the refused ops touched (`fields`; null for all): what another of them wrote is in no log here.
 */
const remade = (core, sid, { out, record, vector = {}, mine = null, fields = null }) => {
  if (record === undefined) return foldedFromLog(core, sid, out)?.entry;
  let entry = record;
  if (mine !== null) {
    const op = { origin: core.nodeId, seq: 0, ts: 0, type: 'merge', sid, ...lessOwn(mine, core.nodeId, fields) };
    entry = applyOp(entry, op, core.limits).entry;
  }
  const retained = core.log.entriesOf(sid);
  for (let i = 0; i < retained.length; i++) {
    const { op } = retained[i];
    const stream = opKey(op);
    const isPast = op.seq > seqAt(vector, stream) && !out.has(refOf(stream, op.seq));
    if (isPast && isAppliedHere(retained[i], core)) entry = folded(core, entry, op);
  }
  return entry;
};

/** Whether two entries of a record (null for none) are one state: data, metadata, a tombstone's scope. */
const isSameEntry = (a, b) => {
  if (!a || !b) return !a && !b;
  return a.scope === b.scope && deepEqual(a.meta, b.meta) && deepEqual(a.data, b.data);
};

/** What reads otherwise in `entry` than in `mine` — `{ delta, changes }`, as a joined state's are told. */
const toldOver = (core, sid, mine, entry) => {
  const { delta, changes } = changesOver(isAlive(mine) ? mine : null, entry, core.plugins);
  const tagged = [];
  for (let i = 0; i < changes.length; i++) tagged.push({ sid, ...changes[i] });
  return { delta, changes: tagged };
};

module.exports = { refOf, foldedFromLog, remade, isSameEntry, toldOver };
