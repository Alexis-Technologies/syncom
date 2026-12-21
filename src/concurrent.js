'use strict';

// What the engines of several writers (`capabilities.concurrent`: MongoDB, SQLite, IndexedDB) say the same way: a
// slot's name, the keys of its log's index and segments, and the conflict of a write set. One spelling: a slot's
// keys are a stored format, and the conflict's fields are what the core reads to make the write again. And what
// tells a database several instances write from one writer's — the root's mark (`isMarkedMany`) — and the refusal
// of what one writer alone may do (`manyWriters`), read by whatever must not take such a database as one writer's
// (an open, a drop, a copy) without the slots' module. Requires errors.js only.

const { SyncomError, DataError } = require('./errors.js');

// The key of the database's root namespace that marks it as several instances' (`{ mode: 'many' }`): written before
// the first slot is taken and kept — one writer over such a database would write beside them, so a default open is
// refused while it is there, and `writers: 'one'` given by name takes it off once no slot is held.
const WRITERS_FILE = 'writers.json';

// A slot's name: a record sid's class (src/shape.js `isRecordSid`), said again here — shape.js would ship whole with
// an engine's subpath for one expression; tests/package/sid-class.test.js holds every copy to the one of shape.js.
const SLOT = /^[A-Za-z0-9_@-][A-Za-z0-9._@-]{0,127}$/;

const isSlot = (value) => typeof value === 'string' && SLOT.test(value);

// The meta keys of a handle's log: the path's own without a slot, `index:<slot>` and `segments:<slot>` with one.
const slotKeys = (slot) =>
  slot === null
    ? { indexKey: 'index', segmentsKey: 'segments' }
    : { indexKey: `index:${slot}`, segmentsKey: `segments:${slot}` };

// A write set that found a record or a reservation moved by another writer since it was made: nothing of it landed.
// `sids` the records whose rev is not the one a row was based on, `uniques` the claims another sid holds the value of.
const writeConflict = (sids, uniques, cause = undefined) =>
  new SyncomError('A write set was based on what another writer moved since: nothing of it landed', {
    code: 'ALX_ERR_WRITE_CONFLICT',
    sids,
    uniques,
    cause,
  });

/** Whether the database is marked as several instances' (`writers.json` of its root namespace). */
const isMarkedMany = async (db) => {
  const text = await db.kv.get('', WRITERS_FILE);
  if (text === null) return false;
  try {
    return JSON.parse(text)?.mode === 'many';
  } catch {
    return false;
  }
};

/** What several writers cannot do (`writers: 'many'`): ALX_ERR_MANY_WRITERS naming it, `details` what it is about. */
const manyWriters = (what, feature, details = {}) =>
  new DataError(`${what} is one writer's: writers: 'many' refuses it`, {
    code: 'ALX_ERR_MANY_WRITERS',
    details: { feature, ...details },
  });

module.exports = { WRITERS_FILE, isSlot, slotKeys, writeConflict, isMarkedMany, manyWriters };
