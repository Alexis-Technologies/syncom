'use strict';

// A record without the ops of it a host refused (the seam's `undo`, src/sync/undoing.js): withheld in this node's log
// first — a crash between leaves them applied here and told to nobody as this node's — then the record laid without
// them (remake.js), in one turn of the queue. No op says it, so the turn's `transaction` event has none: its changes
// alone, for whoever follows a record by them (`observe`, a connector, a pipeline). Requires refold.js, join.js,
// remake.js, ops.js, shape.js and symbols.js only.

const { refOf } = require('../refold.js');
const { isAlive } = require('../ops.js');
const { isPlainObject } = require('../shape.js');
const { ENTRIES } = require('../symbols.js');
const { entryOfRecord } = require('./join.js');
const { remade, isSameEntry, toldOver } = require('./remake.js');

const isAllUndone = (log, refs) => {
  for (let i = 0; i < refs.length; i++) {
    const held = log.entryOf(refs[i].stream, refs[i].seq);
    if (held !== undefined && held.undone === undefined) return false;
  }
  return true;
};

const tell = (core, sid, { mine, entry }, via) => {
  const { delta, changes } = toldOver(core, sid, mine, entry);
  core.refresh(sid, isAlive(entry) ? entry.data : null, delta, null, entry);
  if (entry === null) core.forget(sid);
  core.relaid(sid, entry);
  if (changes.length === 0 || !core.listening('transaction')) return;
  const event = { local: false, via, source: null, message: null, ops: [], changes };
  event.ts = core.clock.now();
  event.eventId = core.log.lastEventId;
  event[ENTRIES] = new Map([[sid, entry]]);
  core.emit('transaction', event);
};

/**
 * The record `sid` without the ops `refs` names, by stream and seq: the host's own as its answer gives it (`record`,
 * undefined where it cannot stand for this node's) with what this log has past the ops that are in it (`record.seen`).
 * Resolves to whether it was: false where nothing says what the record is without them.
 */
const undo = (core, sid, refs, { record, fields = null, via = null } = {}) =>
  core.run(async () => {
    const out = new Map();
    for (let i = 0; i < refs.length; i++) out.set(refOf(refs[i].stream, refs[i].seq), refs[i].reason ?? 'rule');
    // A write made just before is in no fold of the log until it landed, and would land under this one.
    await core.drain();
    const mine = await core.current(sid);
    if (mine?.encrypted) return false;
    const theirs = record === undefined ? undefined : entryOfRecord(core, record);
    const vector = isPlainObject(record?.seen) ? record.seen : {};
    // Several writers: made again over what the record is by then, where another moved it meanwhile.
    const remake = (held) => remade(core, sid, { out, record: theirs, vector, fields, mine: core.many ? held : null });
    const entry = remake(mine);
    if (entry === undefined) return false;
    // The record as it is already, the ops said to be undone: heard again.
    if (isSameEntry(mine, entry) && isAllUndone(core.log, refs)) return true;
    await core.log.withhold(sid, out);
    const laid = await core.lay(sid, { mine, entry }, remake);
    core.saveCatalog();
    core.log.tellUndone(sid, out);
    tell(core, sid, laid, via);
    return true;
  });

module.exports = { undo };
