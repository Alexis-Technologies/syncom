'use strict';

// What every module of the zone stands on, said once: the refusal (`refuse`: an ArgumentError, `mql:` first), a plain
// object as the zone means one (`isPlainObject`: never an array, a Date or a RegExp — two meanings of it made a Date
// in an expression an empty object), a value as it is stored and compared (`valueOf`: a Date its ISO text, its depth
// bounded, never an own key `__proto__`), and the rule of a NAME from outside before it is a property's — a segment
// of a field path, a key of an expression's object, an output field of a stage: a path's segment of the core's
// (src/paths.js: non-empty, no control character, never `__proto__`, whose assignment is the prototype's and whose
// reading is `Object.prototype`) and no `$` first, which is an operator's. A filter, an update, a projection and a
// pipeline come from the caller of a request as often as from code: a name that reached `out[name]` unchecked wrote
// `Object.prototype`, for every object of the process. A dotted path has MAX_VALUE_DEPTH segments at most: it reaches
// no deeper than a value nests, and one of 20 001 ended the walks of an upsert and a projection as a RangeError of
// the stack. Requires ../paths.js, ../shape.js and ../argument-errors.js only.

const { isSegment } = require('../paths.js');
const { MAX_JSON_DEPTH } = require('../shape.js');
const { ArgumentError } = require('../argument-errors.js');

// How deep a value may nest: the core's bound of a local write (src/shape.js), taken from it — the write path
// refuses a deeper one, and one nested by the thousand ended the copy below as a RangeError with no code.
const MAX_VALUE_DEPTH = MAX_JSON_DEPTH;

// `details` says which setting of the database refused the call, where one did (`{ setting }`).
const refuse = (what, details = null) => new ArgumentError(`mql: ${what}`, { details });

const isDate = (value) => value instanceof Date;

const isPlainObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof RegExp) && !isDate(value);

/** Whether `value` is a field's name: a path's segment, and no operator. */
const isName = (value) => typeof value === 'string' && isSegment(value) && !value.startsWith('$');

/** Whether every segment of the dotted `path` is a field's name, MAX_VALUE_DEPTH of them at most. */
const isDotted = (path) => {
  if (typeof path !== 'string' || path.length === 0) return false;
  const parts = path.split('.');
  if (parts.length > MAX_VALUE_DEPTH) return false;
  for (let i = 0; i < parts.length; i++) {
    if (!isName(parts[i])) return false;
  }
  return true;
};

/** Whether `key` may be an own key of a value the zone copies: any but `__proto__` (JSON.parse makes one). */
const isOwnKey = (key) => key !== '__proto__';

/** A value as a query compares it: a Date the ISO text syncom stores it as, an array's and an object's members too. */
const valueOf = (value, depth = 0) => {
  if (isDate(value)) {
    if (Number.isNaN(value.getTime())) throw refuse('an invalid Date');
    return value.toISOString();
  }
  const isList = Array.isArray(value);
  if (!isList && !isPlainObject(value)) return value;
  if (depth >= MAX_VALUE_DEPTH) throw refuse(`a value nests past ${MAX_VALUE_DEPTH} levels`);
  if (isList) {
    const out = [];
    for (let i = 0; i < value.length; i++) out.push(valueOf(value[i], depth + 1));
    return out;
  }
  const out = {};
  for (const key of Object.keys(value)) {
    if (!isOwnKey(key)) throw refuse('a value has no __proto__ key');
    out[key] = valueOf(value[key], depth + 1);
  }
  return out;
};

module.exports = { MAX_VALUE_DEPTH, refuse, isDate, isPlainObject, isName, isDotted, isOwnKey, valueOf };
