'use strict';

// A presence update as it crosses between nodes, `{ p, scope, s: [[node, clock, ts, state, sig?]], gone? }`: its bounds
// and the checks of its shape — what whoever takes one asks first, a presence instance (presence.js) and the two
// halves of the sync plugin alike. Apart from the instance, which a node that only relays never makes. Requires
// shape.js only.

const { isPlainObject, isStreamName } = require('../shape.js');

const FORMAT = 1;
const MAX_STATE_BYTES = 16 * 1024;
const MAX_KEYS = 64;
const MAX_DEPTH = 8;
const MAX_STATES = 1024;
// How far ahead of this node's clock a state's stamp may be: past it, the
// state would outlive its timeout — pinned in every room it reached.
const MAX_AHEAD = 60_000;
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/;

// Whether `value` nests within MAX_DEPTH, walked with a stack of its own —
// a state nested thousands deep would overflow a recursive walk — and no
// further than a state within MAX_STATE_BYTES could hold (every value is two
// bytes of JSON at least).
const shallow = (value) => {
  const stack = [value, 1];
  let seen = 0;
  while (stack.length > 0) {
    const depth = stack.pop();
    const item = stack.pop();
    if (item === null || typeof item !== 'object') continue;
    if (depth > MAX_DEPTH || ++seen > MAX_STATE_BYTES / 2) return false;
    const keys = Object.keys(item);
    for (let i = 0; i < keys.length; i++) stack.push(item[keys[i]], depth + 1);
  }
  return true;
};

// A state's JSON when its size, keys and depth are within the bounds, else null.
const boundedJson = (state) => {
  if (!isPlainObject(state) || Object.keys(state).length > MAX_KEYS) return null;
  if (!shallow(state)) return null;
  const text = JSON.stringify(state);
  return typeof text === 'string' && text.length <= MAX_STATE_BYTES ? text : null;
};

// A state's size, keys and depth within the bounds; null is a leave.
const sized = (state) => state === null || boundedJson(state) !== null;

/** Whether a value is a presence update: the format, the scope, its entries within the bound — an entry is `isEntry`'s. */
const isUpdate = (update) =>
  isPlainObject(update) &&
  update.p === FORMAT &&
  typeof update.scope === 'string' &&
  Array.isArray(update.s) &&
  update.s.length <= MAX_STATES &&
  (update.gone === undefined || (Array.isArray(update.gone) && update.gone.length <= MAX_STATES));

/** Whether a value is an entry of an update, its stamp no further ahead than MAX_AHEAD — the state's size is `sized`'s. */
const isEntry = (entry) =>
  Array.isArray(entry) &&
  (entry.length === 4 || entry.length === 5) &&
  isStreamName(entry[0]) &&
  Number.isSafeInteger(entry[1]) &&
  entry[1] >= 1 &&
  Number.isSafeInteger(entry[2]) &&
  entry[2] > 0 &&
  entry[2] <= Date.now() + MAX_AHEAD &&
  (entry[3] === null || isPlainObject(entry[3])) &&
  (entry.length === 4 || (typeof entry[4] === 'string' && SIGNATURE.test(entry[4])));

module.exports = {
  FORMAT,
  MAX_STATE_BYTES,
  MAX_KEYS,
  MAX_DEPTH,
  MAX_STATES,
  MAX_AHEAD,
  boundedJson,
  sized,
  isUpdate,
  isEntry,
};
