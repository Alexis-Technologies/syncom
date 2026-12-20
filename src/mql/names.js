'use strict';

// A name from outside, as the zone takes one before it is a property's: a segment of a field path, a key of a
// document or of an expression's object, an output field of a stage. One rule — the core's of a path's segment
// (src/paths.js: non-empty, no control character, never `__proto__`, whose assignment is the prototype's and whose
// reading is `Object.prototype`) and no `$` first, which is an operator's. A filter, an update, a projection and a
// pipeline come from the caller of a request as often as from code: a name that reached `out[name]` unchecked wrote
// `Object.prototype`, for every object of the process. Requires ../paths.js only.

const { isSegment } = require('../paths.js');

/** Whether `value` is a field's name: a path's segment, and no operator. */
const isName = (value) => typeof value === 'string' && isSegment(value) && !value.startsWith('$');

/** Whether every segment of the dotted `path` is a field's name. */
const isDotted = (path) => {
  if (typeof path !== 'string' || path.length === 0) return false;
  const parts = path.split('.');
  for (let i = 0; i < parts.length; i++) {
    if (!isName(parts[i])) return false;
  }
  return true;
};

/** Whether `key` may be an own key of a value the zone copies: any but `__proto__` (JSON.parse makes one). */
const isOwnKey = (key) => key !== '__proto__';

module.exports = { isName, isDotted, isOwnKey };
