'use strict';

// What the engines of several writers (`capabilities.concurrent`: MongoDB, SQLite, IndexedDB) say the same way: a
// slot's name, the keys of its log's index and segments, and the conflict of a write set. One spelling: a slot's
// keys are a stored format, and the conflict's fields are what the core reads to make the write again.
// Requires errors.js only.

const { SyncomError } = require('./errors.js');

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

module.exports = { isSlot, slotKeys, writeConflict };
