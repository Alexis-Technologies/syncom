'use strict';

// What a read's range and a write session answer with, for every keyspace that streams (./stream.js): the view over
// a whole store and the keyspace over heads and parts (./chunked.js) say the same things, and an engine's bundle
// carries these few lines rather than the view. Requires argument-errors.js only.

const { ArgumentError, DataError } = require('../argument-errors.js');

const isBound = (value) => Number.isSafeInteger(value) && value >= 0;

/** The bounds of a read as a slice's: `[start, end)` within `size`. */
const rangeOf = (range, size, label) => {
  const start = range?.start ?? 0;
  const end = range?.end;
  if (!isBound(start) || (end !== undefined && (!isBound(end) || end < start))) {
    throw new ArgumentError(`${label}: a range is { start, end } with 0 <= start <= end, in whole bytes`);
  }
  const from = Math.min(start, size);
  return [from, end === undefined ? size : Math.max(from, Math.min(end, size))];
};

/** What a session says of more bytes than the keyspace takes for one blob. */
const tooLarge = (label, length, max) =>
  new DataError(`${label}: a blob of ${length} bytes or more is past the cap (${max})`, {
    code: 'ALX_ERR_BLOB_TOO_LARGE',
    details: { length, max },
  });

/** What a session says of a call after it was committed or aborted. */
const sessionOver = (label) => new ArgumentError(`${label}: the session is over`);

module.exports = { rangeOf, tooLarge, sessionOver };
