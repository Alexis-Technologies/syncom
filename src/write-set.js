'use strict';

// A write set as the engine contract shapes it (src/engine.js): every
// namespace, key, tag and piece's name a key, every sid one `isSid` admits,
// every value a text, a record an object, a record's `_id` where a row
// carries one the medium's kind of name (`isLocalId`), the `rev` it was based on
// a non-negative safe integer, a reservation's entity and key non-empty texts
// and its value a text — refused with the member's name.
// What the files engine checks before a key becomes a file name, and a
// served engine (src/engines/remote.js) before a value becomes a filter.
// Requires engine.js, local-id.js, errors.js and argument-errors.js only.

const { isKvKey, checkKvKey } = require('./engine.js');
const { isLocalId } = require('./local-id.js');
const { ArgumentError } = require('./argument-errors.js');

// The members of a set's reservations and the shape of a row of each: `[entity, key]`, then the value, then the sid
// (a `claim` is a put only where no other sid holds the value: src/engine.js, `capabilities.concurrent`; a `remove`
// MAY name the holder it judged as a fourth cell — the reservation goes only where it still names that sid).
const UNIQUES = [
  ['drop', '[entity, key]'],
  ['remove', '[entity, key, value] or [entity, key, value, sid]'],
  ['put', '[entity, key, value, sid]'],
  ['claim', '[entity, key, value, sid]'],
];

// A record row's pieces: `{ put: [[name, text]…], remove: [name…] }`, either optional.
const checkPieces = (row, fail) => {
  const pieces = row.pieces;
  if (pieces === null || typeof pieces !== 'object') fail(`record ${row.sid}: pieces`);
  const made = pieces.put;
  if (made !== undefined) {
    if (!Array.isArray(made)) fail(`record ${row.sid}: pieces.put is a list`);
    for (let k = 0; k < made.length; k++) {
      if (!Array.isArray(made[k]) || !isKvKey(made[k][0]) || typeof made[k][1] !== 'string') {
        fail(`record ${row.sid}: a piece is [name, text]`);
      }
    }
  }
  const dropped = pieces.remove;
  if (dropped !== undefined) {
    if (!Array.isArray(dropped)) fail(`record ${row.sid}: pieces.remove is a list`);
    for (let k = 0; k < dropped.length; k++) {
      if (!isKvKey(dropped[k])) fail(`record ${row.sid}: a piece's name`);
    }
  }
};

// A unique key's entity or key: a non-empty text (a collection's name; the key's fields joined by `,`).
const isUniqueName = (value) => typeof value === 'string' && value.length > 0;

// The reservations of a set: `{ drop: [[entity, key]…], remove: [[entity, key, value]…], put: [[entity, key, value,
// sid]…], claim: [[entity, key, value, sid]…] }`, each optional — the value a text of any length (the catalog's key of
// it), the holder a record sid.
const checkUniques = (uniques, isSid, fail) => {
  if (uniques === null || typeof uniques !== 'object' || Array.isArray(uniques)) fail('uniques is an object');
  for (let shape = 0; shape < UNIQUES.length; shape++) {
    const member = UNIQUES[shape][0];
    const rows = uniques[member];
    if (rows === undefined) continue;
    if (!Array.isArray(rows)) fail(`uniques.${member} is a list`);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const isRow =
        Array.isArray(row) &&
        isUniqueName(row[0]) &&
        isUniqueName(row[1]) &&
        (shape === 0 || typeof row[2] === 'string') &&
        (shape < 2 || isSid(row[3])) &&
        (shape !== 1 || row.length === 3 || isSid(row[3]));
      if (!isRow) fail(`uniques.${member}: a row is ${UNIQUES[shape][1]}, a value a text, a sid a record sid`);
    }
  }
};

// The catalog's rows of a set (`capabilities.catalogRows`): `{ put: [[sid, row]…] or [[sid, row, rev]…], remove:
// [sid…] }`, either optional — a row an object, the rev it is laid at a count.
const checkCatalog = (catalog, isSid, fail) => {
  if (catalog === null || typeof catalog !== 'object' || Array.isArray(catalog)) fail('catalog is an object');
  const puts = catalog.put;
  if (puts !== undefined) {
    if (!Array.isArray(puts)) fail('catalog.put is a list');
    for (let i = 0; i < puts.length; i++) {
      const put = puts[i];
      const isRow = Array.isArray(put) && isSid(put[0]) && put[1] !== null && typeof put[1] === 'object';
      if (!isRow || Array.isArray(put[1])) fail('catalog.put: a row is [sid, row] or [sid, row, rev]');
      if (put[2] !== undefined && !(Number.isSafeInteger(put[2]) && put[2] >= 0)) fail('catalog.put: rev is a count');
    }
  }
  const removed = catalog.remove;
  if (removed !== undefined) {
    if (!Array.isArray(removed)) fail('catalog.remove is a list');
    for (let i = 0; i < removed.length; i++) {
      if (!isSid(removed[i])) fail(`catalog.remove: ${JSON.stringify(removed[i])} is not a record sid`);
    }
  }
};

// A write set's record rows: a sid each, `stored` or `text`, the `_id` the core read, `fresh`, the `rev` it was based on,
// its pieces.
const checkRecords = (rows, isSid, fail) => {
  if (!Array.isArray(rows)) fail('records is a list');
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row === null || typeof row !== 'object') fail('a record row is an object');
    if (!isSid(row.sid)) fail(`${JSON.stringify(row.sid)} is not a record sid`);
    const isObjectRow = row.stored !== undefined;
    const isTextRow = row.text !== undefined;
    if (isObjectRow === isTextRow) fail(`record ${row.sid}: stored or text, one of them`);
    if (isObjectRow && (row.stored === null || typeof row.stored !== 'object' || Array.isArray(row.stored))) {
      fail(`record ${row.sid}: stored is an object`);
    }
    if (isTextRow && typeof row.text !== 'string') fail(`record ${row.sid}: text is a text`);
    // The `_id` the core read, where it knows one: a positive integer or an ObjectId's 24 hex digits.
    if (row._id !== undefined && !isLocalId(row._id)) fail(`record ${row.sid}: _id is a local id`);
    // A record the core read and found none of: no `_id` to keep, so none is named beside it.
    if (row.fresh !== undefined && (row.fresh !== true || row._id !== undefined)) {
      fail(`record ${row.sid}: fresh is true, of a row that names no _id`);
    }
    // The rev the row was based on, where its writer compares (0: the record must not exist).
    if (row.rev !== undefined && !(Number.isSafeInteger(row.rev) && row.rev >= 0)) {
      fail(`record ${row.sid}: rev is a count, 0 or more`);
    }
    if (row.pieces !== undefined) checkPieces(row, fail);
  }
};

// What a medium of `capabilities` does not honour is refused, never taken as something else: a removal at a rev, a
// claim and a rev a row was based on are several writers' (`concurrent`), the catalog's rows `catalogRows`' — a
// medium that takes none of them as written deleted no record for `[sid, rev]` (src/memory/engine.js did).
const checkHonoured = (batch, capabilities, label) => {
  const fail = (what) => {
    throw new ArgumentError(`${label}: ${what}`);
  };
  if (capabilities.concurrent !== true) {
    const removed = batch.remove;
    for (let i = 0; i < (removed?.length ?? 0); i++) {
      if (Array.isArray(removed[i])) fail("a removal at a rev is several writers' (capabilities.concurrent)");
    }
    if (batch.uniques?.claim !== undefined) fail("uniques.claim is several writers' (capabilities.concurrent)");
  }
  if (batch.catalog !== undefined && capabilities.catalogRows !== true) {
    fail('catalog: the medium keeps no rows of it (capabilities.catalogRows)');
  }
};

// `capabilities`: the medium's, where it refuses what it does not honour (a removal at a rev, a claim, the catalog's
// rows); null where the set is only shaped.
const checkWriteSet = (batch, isSid, label, capabilities = null) => {
  const fail = (what) => {
    throw new ArgumentError(`${label}: ${what}`);
  };
  if (batch === null || typeof batch !== 'object') fail('a write set is an object');
  const puts = batch.kv?.put;
  if (puts !== undefined) {
    if (!Array.isArray(puts)) fail('kv.put is a list');
    for (let i = 0; i < puts.length; i++) {
      const put = puts[i];
      if (!Array.isArray(put)) fail('a kv put is [ns, key, value, options]');
      checkKvKey(put[0], put[1], label);
      if (typeof put[2] !== 'string') fail(`kv ${put[0]}/${put[1]}: the value is a text`);
      if (put[3] !== undefined && (put[3] === null || typeof put[3] !== 'object')) fail('kv put options');
    }
  }
  const removals = batch.kv?.remove;
  if (removals !== undefined) {
    if (!Array.isArray(removals)) fail('kv.remove is a list');
    for (let i = 0; i < removals.length; i++) {
      if (!Array.isArray(removals[i])) fail('a kv removal is [ns, key]');
      checkKvKey(removals[i][0], removals[i][1], label);
    }
  }
  if (batch.records !== undefined) checkRecords(batch.records, isSid, fail);
  const removed = batch.remove;
  if (removed !== undefined) {
    if (!Array.isArray(removed)) fail('remove is a list');
    for (let i = 0; i < removed.length; i++) {
      // A sid, or `[sid, rev]`: removed only at the rev it was judged at (several writers).
      const removal = removed[i];
      const isAtRev =
        Array.isArray(removal) && removal.length === 2 && Number.isSafeInteger(removal[1]) && removal[1] >= 0;
      const sid = isAtRev ? removal[0] : removal;
      if (!isSid(sid)) fail(`${JSON.stringify(removal)} is not a record sid, nor [sid, rev]`);
    }
  }
  const copied = batch.copies?.put;
  if (copied !== undefined) {
    if (!Array.isArray(copied)) fail('copies.put is a list');
    for (let i = 0; i < copied.length; i++) {
      const copy = copied[i];
      if (!Array.isArray(copy) || !isKvKey(copy[0]) || !isSid(copy[1]) || typeof copy[2] !== 'string') {
        fail('a copy is [tag, sid, text]');
      }
    }
  }
  const uncopied = batch.copies?.remove;
  if (uncopied !== undefined) {
    if (!Array.isArray(uncopied)) fail('copies.remove is a list');
    for (let i = 0; i < uncopied.length; i++) {
      if (!Array.isArray(uncopied[i]) || !isKvKey(uncopied[i][0]) || !isSid(uncopied[i][1])) {
        fail('a copy is [tag, sid]');
      }
    }
  }
  if (batch.uniques !== undefined) checkUniques(batch.uniques, isSid, fail);
  if (batch.catalog !== undefined) checkCatalog(batch.catalog, isSid, fail);
  if (capabilities !== null) checkHonoured(batch, capabilities, label);
  return batch;
};

module.exports = { checkHonoured, checkWriteSet };
