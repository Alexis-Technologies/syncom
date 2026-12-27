'use strict';

// A MongoDB update as syncom's (@alexify/syncom/mql). `updateOf` checks one before anything is read: operators only
// (a replacement is `replaceOne()`'s, a pipeline is refused), known ones, field paths without a positional segment
// (`$`, `$[]`, `$[id]`: refused) and never `_id`, `sid` or a `$` name, no path named twice or under another. `deltaOf`
// is the update over a record as it reads: an operator over a field of the record is syncom's (src/operators.js, by
// the field's kind — `$currentDate` a `$set` of the ISO time, `$pullAll` a `$pull` of `$in`, a `$pull` by a condition
// the elements it matches now), one over a path into a field (`address.city`, `tags.0`) runs on the field's value in
// memory as MongoDB runs it (`applyTo`) and sets the field whole; `$setOnInsert` is left for an insert. An upsert that
// inserts lays the equalities of its filter, `$setOnInsert`, `$set` and `$currentDate` as the new record (`upsertOf`)
// and runs the rest over it as an update of the record, but what names a field of the record it starts as: that runs
// here, in memory, too — `$push` with its modifiers, `$min` and `$max` by the core's own functions (src/operators.js):
// an operator gives one verdict, on a field and on a path into one. Requires base.js, operators.js and shape.js only.

const { MAX_VALUE_DEPTH, refuse, isPlainObject, isName, isDotted, valueOf } = require('./base.js');
const { better, pushOf, pushedInto } = require('../operators.js');
const { deepEqual } = require('../shape.js');

const OPERATORS = new Set([
  '$set',
  '$unset',
  '$inc',
  '$mul',
  '$min',
  '$max',
  '$rename',
  '$setOnInsert',
  '$currentDate',
  '$push',
  '$addToSet',
  '$pull',
  '$pullAll',
  '$pop',
]);
// What an upsert lays as the record itself, the rest running over it as an update.
const LAID = new Set(['$set', '$setOnInsert', '$currentDate']);
const PUSH_KEYS = new Set(['$each', '$position', '$slice', '$sort']);

// A `$push`'s `$sort` key, dotted, as syncom's operators read an element's fields: by `/`.
const slashed = (path) => path.replaceAll('.', '/');

const checkPath = (path, op) => {
  if (typeof path !== 'string' || path.length === 0) throw refuse(`${op} names a field path`);
  const parts = path.split('.');
  const top = parts[0];
  if (parts.length > MAX_VALUE_DEPTH) throw refuse(`${op} ${top}…: a path has ${MAX_VALUE_DEPTH} segments at most`);
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] === '$' || parts[i].startsWith('$[')) {
      throw refuse(`${op} ${path}: positional updates are not supported`);
    }
    // The zone's one rule of a name (./base.js): no operator, never `__proto__`.
    if (!isName(parts[i])) throw refuse(`${op} ${path} is no field path`);
  }
  if (parts[0] === '_id') throw refuse(`${op} ${path}: _id is the storage's, never written`);
  if (parts[0] === 'sid') throw refuse(`${op} ${path}: sid names the record, never written`);
};

// The paths an update names, every one checked against the others: one operator a path, none under another.
const checkPaths = (paths) => {
  const sorted = [...paths];
  sorted.sort();
  for (let i = 1; i < sorted.length; i++) {
    const isConflict = sorted[i] === sorted[i - 1] || sorted[i].startsWith(`${sorted[i - 1]}.`);
    if (isConflict) throw refuse(`update: ${sorted[i - 1]} and ${sorted[i]} conflict`);
  }
};

const checkNumbers = (op, fields) => {
  for (const path of Object.keys(fields)) {
    if (!Number.isFinite(fields[path])) throw refuse(`${op} ${path} takes a finite number`);
  }
};

const checkPush = (op, value) => {
  if (!isPlainObject(value) || !Object.hasOwn(value, '$each')) return;
  if (!Array.isArray(value.$each)) throw refuse(`${op} $each takes an array`);
  for (const key of Object.keys(value)) {
    const isAllowed = op === '$push' ? PUSH_KEYS.has(key) : key === '$each';
    if (!isAllowed) {
      throw refuse(`${op} takes ${op === '$push' ? '$each, $position, $slice, $sort' : '$each'} (${key})`);
    }
  }
};

const checkCurrentDate = (fields) => {
  for (const path of Object.keys(fields)) {
    const value = fields[path];
    if (value === true || (isPlainObject(value) && value.$type === 'date' && Object.keys(value).length === 1)) continue;
    throw refuse(`$currentDate ${path} takes true or { $type: 'date' } (a timestamp is BSON's)`);
  }
};

/**
 * An update of MongoDB's checked: an object of known operators, each over field paths — the operators by name, every
 * path. An ArgumentError names what is wrong: a replacement (`method` takes operators), a pipeline, positional paths.
 */
const updateOf = (update, method) => {
  if (Array.isArray(update)) throw refuse(`${method}(): an update pipeline is not supported`);
  if (!isPlainObject(update)) throw refuse(`${method}() takes an update of operators ($set, $inc…)`);
  const keys = Object.keys(update);
  if (keys.length === 0) throw refuse(`${method}() takes an update of operators ($set, $inc…), not an empty one`);
  const paths = [];
  for (let i = 0; i < keys.length; i++) {
    const op = keys[i];
    if (!op.startsWith('$')) throw refuse(`${method}() takes update operators; replaceOne() replaces a document`);
    if (op === '$bit') throw refuse(`${method}(): $bit is not supported`);
    if (!OPERATORS.has(op)) throw refuse(`${method}(): unknown update operator ${op}`);
    const fields = update[op];
    if (!isPlainObject(fields)) throw refuse(`${op} takes an object of fields`);
    for (const path of Object.keys(fields)) {
      checkPath(path, op);
      paths.push(path);
      if (op === '$rename') {
        checkPath(fields[path], op);
        paths.push(fields[path]);
      }
      if (op === '$push' || op === '$addToSet') checkPush(op, fields[path]);
      if (op === '$pullAll' && !Array.isArray(fields[path])) throw refuse(`$pullAll ${path} takes an array`);
      if (op === '$pop' && fields[path] !== 1 && fields[path] !== -1) throw refuse(`$pop ${path} takes 1 or -1`);
    }
    if (op === '$inc' || op === '$mul') checkNumbers(op, fields);
    if (op === '$currentDate') checkCurrentDate(fields);
  }
  checkPaths(paths);
  return update;
};

// A `$pull`'s condition — a pattern, a filter of an element's fields, operators — or null for a value to remove.
const isCondition = (value) =>
  value instanceof RegExp || (isPlainObject(value) && !(value instanceof Date) && Object.keys(value).length > 0);

// What a `$push`'s `$sort` names by `.`, by `/` as syncom's operators read an element's fields.
const pushValue = (value) => {
  if (!isPlainObject(value) || !Object.hasOwn(value, '$each')) return valueOf(value);
  const out = { $each: valueOf(value.$each) };
  if (value.$position !== undefined) out.$position = value.$position;
  if (value.$slice !== undefined) out.$slice = value.$slice;
  if (isPlainObject(value.$sort)) {
    out.$sort = {};
    for (const key of Object.keys(value.$sort)) {
      if (!isDotted(key)) throw refuse(`$push $sort: ${key} is no field path`);
      out.$sort[slashed(key)] = value.$sort[key];
    }
  } else if (value.$sort !== undefined) out.$sort = value.$sort;
  return out;
};

const into = (delta, op, path, value) => {
  delta[op] ??= {};
  delta[op][path] = value;
};

// One operator over a field of the record, as syncom's operators take it (src/operators.js: by the field's kind).
const fieldOp = (delta, unset, op, path, value, before, matcherOf) => {
  if (op === '$unset') unset.push(path);
  else if (op === '$currentDate') into(delta, '$set', path, new Date().toISOString());
  else if (op === '$push' || op === '$addToSet') into(delta, op, path, pushValue(value));
  else if (op === '$pullAll') into(delta, '$pull', path, { $in: valueOf(value) });
  else if (op === '$pull' && isCondition(value)) {
    const matched = pulled(before?.[path], matcherOf(value));
    if (matched.length > 0) into(delta, '$pull', path, { $in: matched });
  } else into(delta, op, path, valueOf(value));
};

// The top-level fields of `doc` a path names, taken from the reading `before` once (a copy).
const takeTop = (doc, before, path) => {
  const top = path.split('.')[0];
  const isTaken = Object.hasOwn(doc, top) || before === null || !Object.hasOwn(before, top);
  if (!isTaken) doc[top] = structuredClone(before[top]);
  return top;
};

/**
 * The update over `before` (the record as it reads) as syncom's operators — null when it writes nothing there
 * (`$setOnInsert` alone, a `$pull` that matches no element). An operator over a field of the record is syncom's,
 * laid by the field's kind; one over a path into a field (`a.b`, `tags.0`) runs on the field's value in memory, as
 * MongoDB runs it, and the field is set whole — a value a register holds is one value, and a path field of syncom's
 * beside it would read over it rather than change it. `matcherOf(condition)` tests an array's element.
 */
const deltaOf = (update, before, matcherOf, room = backfillOf()) => {
  const delta = {};
  const unset = [];
  const nested = {};
  const tops = new Set();
  const now = new Date().toISOString();
  for (const op of Object.keys(update)) {
    if (op === '$setOnInsert') continue;
    const fields = update[op];
    for (const path of Object.keys(fields)) {
      const value = fields[path];
      const isNested = path.includes('.') || (op === '$rename' && value.includes('.'));
      if (!isNested) {
        fieldOp(delta, unset, op, path, value, before, matcherOf);
        continue;
      }
      tops.add(takeTop(nested, before, path));
      if (op === '$rename') tops.add(takeTop(nested, before, value));
      if (op === '$currentDate') applyTo(nested, '$set', path, now, matcherOf, room);
      else applyTo(nested, op, path, value, matcherOf, room);
    }
  }
  for (const top of tops) {
    if (Object.hasOwn(nested, top)) into(delta, '$set', top, nested[top]);
    else if (before !== null && Object.hasOwn(before, top)) unset.push(top);
  }
  if (unset.length > 0) delta.$unset = unset;
  return Object.keys(delta).length > 0 ? delta : null;
};

// The elements of an array a `$pull`'s condition matches, each once.
const pulled = (array, matches) => {
  const out = [];
  if (!Array.isArray(array)) return out;
  for (let i = 0; i < array.length; i++) {
    if (!matches(array[i])) continue;
    let isSeen = false;
    for (let j = 0; j < out.length && !isSeen; j++) isSeen = deepEqual(out[j], array[i]);
    if (!isSeen) out.push(array[i]);
  }
  return out;
};

// The dotted paths of a document's values, an object walked into, an array a value.
const pathsOf = (doc, prefix = '', out = []) => {
  for (const key of Object.keys(doc)) {
    const path = `${prefix}${key}`;
    if (isPlainObject(doc[key]) && Object.keys(doc[key]).length > 0) pathsOf(doc[key], `${path}.`, out);
    else out.push(path);
  }
  return out;
};

// Whether two paths are one, or one lies under the other.
const touches = (a, b) => a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);

/**
 * What an upsert that inserts writes: `{ doc, rest, room }` — the record (the filter's equalities, then
 * `$setOnInsert`, `$set` and `$currentDate` laid on them, and every other operator that names a field of it run on it
 * in memory), the update of the rest, to run over the record once it is in (null for none), and the nulls left to lay
 * of the update's one budget (`deltaOf`'s for the rest).
 */
const upsertOf = (seed, update, matcherOf, room = backfillOf()) => {
  const doc = seed;
  const now = new Date().toISOString();
  for (const op of Object.keys(update)) {
    if (!LAID.has(op)) continue;
    for (const path of Object.keys(update[op])) {
      applyTo(doc, '$set', path, op === '$currentDate' ? now : update[op][path], matcherOf, room);
    }
  }
  const held = pathsOf(doc);
  const rest = {};
  let isRest = false;
  for (const op of Object.keys(update)) {
    if (LAID.has(op)) continue;
    for (const path of Object.keys(update[op])) {
      const target = op === '$rename' ? update[op][path] : null;
      let isHeld = false;
      for (let i = 0; i < held.length && !isHeld; i++) {
        isHeld = touches(path, held[i]) || (target !== null && touches(target, held[i]));
      }
      if (isHeld) applyTo(doc, op, path, update[op][path], matcherOf, room);
      else {
        rest[op] ??= {};
        rest[op][path] = update[op][path];
        isRest = true;
      }
    }
  }
  return { doc, rest: isRest ? rest : null, room };
};

const INDEX = /^(?:0|[1-9]\d*)$/;
// How many nulls one update may lay in a record's arrays, padding them to the elements it names past their end: ONE
// budget of the update's paths together — a bound a path, `tags.1000`, `tags.2000`… a thousand paths of 16 KB made an
// array of a million elements, five megabytes an op.
const MAX_BACKFILL = 1000;

const backfillOf = () => ({ left: MAX_BACKFILL });

// What a segment of a path names in `at`: an object's key, an array's index (a key that is no index refused).
const keyIn = (at, segment, path) => {
  if (!Array.isArray(at)) return segment;
  if (!INDEX.test(segment)) throw refuse(`${path}: ${segment} names no element of an array`);
  return Number(segment);
};

// The object or array holding the last segment of a dotted path — made on the way, objects, where `isMade` — or
// null where it is not there; a value that holds no field on the way is refused, as MongoDB refuses it.
const holderOf = (doc, parts, isMade, path, room) => {
  let at = doc;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = keyIn(at, parts[i], path);
    const next = Object.hasOwn(at, key) ? at[key] : undefined;
    if (next !== null && typeof next === 'object') {
      at = next;
      continue;
    }
    if (next !== undefined && next !== null) throw refuse(`${path}: ${parts[i]} holds no fields to reach into`);
    if (!isMade) return null;
    layIn(at, key, {}, path, room);
    at = at[key];
  }
  return at;
};

// A value laid in an object by key, or in an array by index — the elements before it, where there are none, null:
// every one of them stored and replicated, so the nulls are taken from the update's budget (`room`) and an index past
// what it has left is refused (one update of `tags.16000000` ended the process, out of memory).
const layIn = (holder, key, value, path, room) => {
  if (Array.isArray(holder)) {
    const gap = key - holder.length;
    if (gap > room.left) {
      throw refuse(
        `${path}: element ${key} is past the array's end by more nulls than the update has left (${room.left})`,
      );
    }
    if (gap > 0) room.left -= gap;
    while (holder.length < key) holder.push(null);
  }
  holder[key] = value;
};

const numberAt = (op, path, current) => {
  if (current !== undefined && typeof current !== 'number') {
    throw refuse(`${op} ${path} takes a field that holds a number`);
  }
  return current;
};

/** One operator of an update over one path of a document in memory, as MongoDB runs it. */
const applyTo = (doc, op, path, value, matcherOf, room) => {
  const parts = path.split('.');
  const isMade = op !== '$unset' && op !== '$pull' && op !== '$pullAll' && op !== '$pop' && op !== '$rename';
  const holder = holderOf(doc, parts, isMade, path, room);
  if (holder === null) return;
  const last = keyIn(holder, parts[parts.length - 1], path);
  const current = Object.hasOwn(holder, last) ? holder[last] : undefined;
  if (op === '$set') layIn(holder, last, valueOf(value), path, room);
  else if (op === '$unset') {
    // An array keeps its length: its element is null, as MongoDB leaves it.
    if (Array.isArray(holder)) {
      if (current !== undefined) holder[last] = null;
    } else delete holder[last];
  } else if (op === '$inc') layIn(holder, last, (numberAt(op, path, current) ?? 0) + value, path, room);
  else if (op === '$mul') layIn(holder, last, (numberAt(op, path, current) ?? 0) * value, path, room);
  else if (op === '$min' || op === '$max') {
    // The core's rule, as over a field: a number, a string or a boolean against a value of its own type.
    const given = valueOf(value);
    if (better(op, current, given)) layIn(holder, last, given, path, room);
  } else if (op === '$rename') {
    if (current === undefined) return;
    delete holder[last];
    applyTo(doc, '$set', value, current, matcherOf, room);
  } else if (op === '$push' || op === '$addToSet') {
    if (current !== undefined && !Array.isArray(current)) {
      throw refuse(`${op} ${path} takes a field that holds an array`);
    }
    // `$push` and its modifiers are the core's (`pushOf` checks them, `pushedInto` lays them), as over a field.
    const next = op === '$push' ? pushedInto(current ?? [], pushOf(pushValue(value))) : addedTo(current ?? [], value);
    layIn(holder, last, next, path, room);
  } else if (Array.isArray(current)) holder[last] = shrunk(op, current, value, matcherOf);
};

const addedTo = (array, value) => {
  const elements = isPlainObject(value) && Object.hasOwn(value, '$each') ? valueOf(value.$each) : [valueOf(value)];
  const next = array.slice();
  for (let i = 0; i < elements.length; i++) {
    let isHeld = false;
    for (let j = 0; j < next.length && !isHeld; j++) isHeld = deepEqual(next[j], elements[i]);
    if (!isHeld) next.push(elements[i]);
  }
  return next;
};

// `$pop`, `$pull` and `$pullAll` over an array in memory.
const shrunk = (op, array, value, matcherOf) => {
  if (op === '$pop') return value === 1 ? array.slice(0, -1) : array.slice(1);
  const out = [];
  const given = op === '$pullAll' ? valueOf(value) : null;
  const matches = op === '$pull' && isCondition(value) ? matcherOf(value) : null;
  for (let i = 0; i < array.length; i++) {
    let isPulled = false;
    if (matches !== null) isPulled = matches(array[i]);
    else if (given !== null) {
      for (let j = 0; j < given.length && !isPulled; j++) isPulled = deepEqual(given[j], array[i]);
    } else isPulled = deepEqual(valueOf(value), array[i]);
    if (!isPulled) out.push(array[i]);
  }
  return out;
};

/**
 * A document an insert or a replacement writes, checked: an object whose top-level names are no `$` operators;
 * `_id` is the storage's (an ArgumentError), a Date the ISO text it is stored as.
 */
const documentOf = (doc, method) => {
  if (!isPlainObject(doc)) throw refuse(`${method}() takes a document (an object)`);
  for (const key of Object.keys(doc)) {
    if (key.startsWith('$')) throw refuse(`${method}(): ${key} is an operator, not a field of a document`);
  }
  if (Object.hasOwn(doc, '_id')) throw refuse(`${method}(): _id is the storage's, minted at the landing — never given`);
  return valueOf(doc);
};

module.exports = { updateOf, deltaOf, upsertOf, documentOf };
