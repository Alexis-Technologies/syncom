'use strict';

// A record's `_id` as a medium names it (the contract in src/engine.js): a positive safe integer — a counter of the
// database, a rowid: what every engine but MongoDB hands out (`isCountedId`) — or an ObjectId's 24 lowercase hex
// digits (MongoDB). What a row of a write set may carry (`isLocalId`, src/write-set.js), what an engine tells its
// own kind by, and a stored record without it (`withoutLocalId`). A module of its own, apart from engine.js, which
// every block bundles: only the engines and the write set's check carry it. No requires.

const OBJECT_ID = /^[0-9a-f]{24}$/;

/** A positive safe integer: the `_id` a counter or a rowid hands out. */
const isCountedId = (value) => Number.isSafeInteger(value) && value > 0;

/** A record's `_id` of any medium: a positive safe integer, or an ObjectId's 24 lowercase hex digits. */
const isLocalId = (value) => isCountedId(value) || (typeof value === 'string' && OBJECT_ID.test(value));

// A stored record as it was handed in, its `_id` left out: what `raw(sid)` stringifies, and what a copy carries to
// another engine (which names the record its own way). The object itself where it has no `_id`.
const withoutLocalId = (stored) => {
  const { _id: id, ...rest } = stored;
  return id === undefined ? stored : rest;
};

module.exports = { isCountedId, isLocalId, withoutLocalId };
