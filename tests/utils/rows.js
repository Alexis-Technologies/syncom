'use strict';

// A query's rows without the storage's `_id` (src/engine.js): the medium's own id of a record is there once its
// write landed — within the deferred window — and is another on every node, so a test that compares rows with a
// reading built some other way (`get()`, another database) compares them without it.

const bareRow = (row) => {
  if (row === null || typeof row !== 'object' || !Object.hasOwn(row, '_id')) return row;
  const copy = { ...row };
  delete copy._id;
  return copy;
};

/** The rows (an array, one row, or null) without `_id`. */
const bare = (rows) => (Array.isArray(rows) ? rows.map(bareRow) : bareRow(rows));

module.exports = { bare };
