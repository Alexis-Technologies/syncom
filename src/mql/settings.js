'use strict';

// What a database lets /mql do with what a caller hands it (`createDatabase({ mql: { regex, limits } })`): whether a
// pattern runs at all — `$regex`, a RegExp — and how much one call may hold: the rows of a pipeline's stage, the
// letters of a value a stage makes, the stages of a pipeline and the rows it hands out, the length of a pattern, the
// documents of one `insertMany` or `bulkWrite`. Without it /mql is what it was, an API for the application's own
// code, within the zone's own bounds (MAX_STAGE_ROWS, MAX_TEXT, MAX_STAGES, MAX_ROWS_OUT: always held); a setting
// only narrows — a pattern refused, a limit lowered, never one raised past the zone's own bound. A pattern and a
// batch are held at the methods' doors, before anything is translated: `narrowed` wraps the methods of a database
// whose settings narrow one (none is wrapped otherwise), `checkPatterns` walks a filter, an update or a pipeline as
// /mcp walks a query, every level a translation takes (a level past them refused, never left unwalked); a spec a
// cursor's builder takes after the door (`project()`) is walked at the builder (`checkPatterns`, src/mql/cursor.js);
// the bounds of a pipeline are handed to it. A refusal by a setting says which (`details: { setting }`). Requires
// base.js, filter.js, expressions.js and aggregate.js only.

const { MAX_VALUE_DEPTH, refuse, isPlainObject } = require('./base.js');
const { MAX_DEPTH } = require('./filter.js');
const { MAX_TEXT } = require('./expressions.js');
const { MAX_STAGE_ROWS, MAX_STAGES, MAX_ROWS_OUT } = require('./aggregate.js');

// The longest pattern a query takes: the cursor's own bound of every select (src/query/cursor.js MAX_REGEX).
const MAX_PATTERN = 1000;
// How deep a filter, an update or a pipeline is walked for a pattern: every level the translation takes — a filter's
// MAX_DEPTH levels, two a level (an `$and`'s array and its filter), around a value of MAX_VALUE_DEPTH, a pipeline's
// and an operator's levels above them. Past it, a call is refused: walked to 64 alone, a filter of 32 `$and`s ran
// the pattern at its bottom under `regex: false`.
const MAX_WALK = 2 * MAX_DEPTH + MAX_VALUE_DEPTH + 16;
const KEYS = new Set(['regex', 'limits']);
const LIMITS = new Set(['stageRows', 'text', 'stages', 'rowsOut', 'pattern', 'batch']);
// What /mql does where nothing is set: `isOpen` says no method needs a wrapper.
const DEFAULTS = Object.freeze({
  regex: true,
  stageRows: MAX_STAGE_ROWS,
  text: MAX_TEXT,
  stages: MAX_STAGES,
  rowsOut: MAX_ROWS_OUT,
  pattern: MAX_PATTERN,
  batch: Infinity,
  isOpen: true,
});
// How many of a method's leading arguments may carry a pattern: its filter, its update, its options' projection —
// a pipeline; the operations of a bulk.
const WALKED = Object.freeze({
  find: 2,
  findOne: 2,
  countDocuments: 1,
  aggregate: 1,
  updateOne: 2,
  updateMany: 2,
  replaceOne: 1,
  deleteOne: 1,
  deleteMany: 1,
  findOneAndUpdate: 2,
  findOneAndReplace: 1,
  findOneAndDelete: 1,
  bulkWrite: 1,
});
// The methods whose first argument is the batch a limit counts.
const BATCHED = new Set(['insertMany', 'bulkWrite']);
// The methods that answer a cursor at once: what they refuse they throw, the others reject with.
const CURSORS = new Set(['find', 'aggregate']);

// One limit as given: a positive integer, at most the zone's own bound — it is lowered, never raised.
const limitOf = (limits, name, most) => {
  const given = limits[name];
  if (given === undefined) return most;
  if (!Number.isSafeInteger(given) || given < 1 || given > most) {
    const upTo = most === Infinity ? '' : `, ${most} at most`;
    throw refuse(`createDatabase({ mql: { limits: { ${name} } } }): ${name} is a positive integer${upTo}`);
  }
  return given;
};

/** The settings of `createDatabase({ mql })`, checked: `{ regex, stageRows, text, stages, rowsOut, pattern, batch, isOpen }`. */
const settingsOf = (given) => {
  if (given === undefined) return DEFAULTS;
  if (!isPlainObject(given)) throw refuse('createDatabase({ mql }): mql is an object { regex, limits }');
  for (const key of Object.keys(given)) {
    if (!KEYS.has(key)) throw refuse(`createDatabase({ mql }): unknown option '${key}'`);
  }
  const { regex = true, limits = {} } = given;
  if (typeof regex !== 'boolean') throw refuse('createDatabase({ mql: { regex } }): regex is a boolean');
  if (!isPlainObject(limits)) throw refuse('createDatabase({ mql: { limits } }): limits is an object');
  for (const key of Object.keys(limits)) {
    if (!LIMITS.has(key)) throw refuse(`createDatabase({ mql: { limits } }): unknown limit '${key}'`);
  }
  const stageRows = limitOf(limits, 'stageRows', MAX_STAGE_ROWS);
  const text = limitOf(limits, 'text', MAX_TEXT);
  const stages = limitOf(limits, 'stages', MAX_STAGES);
  const rowsOut = limitOf(limits, 'rowsOut', MAX_ROWS_OUT);
  const pattern = limitOf(limits, 'pattern', MAX_PATTERN);
  const batch = limitOf(limits, 'batch', Infinity);
  // The bounds of a pipeline are its own: only a pattern and a batch are held at the doors.
  const isOpen = regex && pattern === MAX_PATTERN && batch === Infinity;
  return Object.freeze({ regex, stageRows, text, stages, rowsOut, pattern, batch, isOpen });
};

// A pattern's source held to the settings: refused where patterns are off, and where it is longer than they allow.
const checkPattern = (settings, source) => {
  if (!settings.regex) {
    throw refuse('$regex is not allowed here: createDatabase({ mql: { regex: true } })', { setting: 'regex' });
  }
  if (typeof source === 'string' && source.length > settings.pattern) {
    throw refuse(`$regex is longer than ${settings.pattern} characters (mql.limits.pattern)`, { setting: 'pattern' });
  }
};

/**
 * Every pattern in what a caller handed in — a RegExp, a `$regex` — held to the settings: own keys, arrays, MAX_WALK
 * deep, a value deeper refused (no pattern below it is left unwalked). Nothing else of the value is judged here: the
 * translation does that.
 */
const checkPatterns = (settings, value, depth = 0) => {
  if (typeof value !== 'object' || value === null) return;
  if (depth > MAX_WALK) {
    const setting = settings.regex ? 'pattern' : 'regex';
    throw refuse(`what a method is handed nests past the ${MAX_WALK} levels walked for a pattern`, { setting });
  }
  if (value instanceof RegExp) return void checkPattern(settings, value.source);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) checkPatterns(settings, value[i], depth + 1);
    return;
  }
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    const inner = value[keys[i]];
    if (keys[i] === '$regex') checkPattern(settings, inner instanceof RegExp ? inner.source : inner);
    else checkPatterns(settings, inner, depth + 1);
  }
};

// What a method refuses of its arguments under the settings: a pattern, a batch past the limit.
const checkCall = (settings, name, args) => {
  const walked = WALKED[name] ?? 0;
  for (let i = 0; i < walked && i < args.length; i++) checkPatterns(settings, args[i]);
  if (BATCHED.has(name) && Array.isArray(args[0]) && args[0].length > settings.batch) {
    const given = args[0].length;
    throw refuse(`${name}() takes ${settings.batch} at most in one call (mql.limits.batch): ${given} given`, {
      setting: 'batch',
    });
  }
};

/**
 * The plugin's methods as a database with `settings` runs them: as they are where nothing is narrowed, else each
 * behind a check of what it was handed — made once a database, not a call.
 */
const narrowed = (methods, settings) => {
  if (settings.isOpen) return methods;
  const out = {};
  for (const name of Object.keys(methods)) {
    const method = methods[name];
    out[name] = function guarded(...args) {
      try {
        checkCall(settings, name, args);
      } catch (error) {
        if (CURSORS.has(name)) throw error;
        return Promise.reject(error);
      }
      return Reflect.apply(method, this, args);
    };
  }
  return out;
};

module.exports = { MAX_PATTERN, WALKED, settingsOf, checkPatterns, narrowed };
