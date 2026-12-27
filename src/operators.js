'use strict';

// The update operators (`update(sid, { $set, $unset, $inc, $mul, $addToSet,
// $pull, $push, $pop, $min, $max, $rename })`), each laid onto the write API
// by the kind of the field it names — the op model has a method per kind,
// and an operator is only ever a name for one of them: `$inc` is `inc()` on
// a counter (a register refuses it, ALX_ERR_FIELD_KIND), `$mul` a rewrite of
// a register's number, `$addToSet`/`$pull` are `add()`/`remove()` on a set
// and a last-writer-wins rewrite of an array held by a register,
// `$push`/`$pop` a `push()`/`splice()` on a list and a rewrite of a
// register's array (`$push`'s `$each`, `$position`, `$slice` and `$sort`
// MongoDB's, `$sort` a register's alone), `$min`/`$max` a `set` only where
// the comparison holds, `$rename` an `unset` and a `set`. A delta is written
// in operators or in fields, never both. `expand` is pure: the calls,
// decided over the record as it reads (`view`) and the kind of each field
// (`kindAt`); the caller runs them inside the queue, where both are
// current. Requires args.js, shape.js, paths.js, sorted.js and
// argument-errors.js only: it ships to the browser.

const { fieldName, fieldNames, jsonValue } = require('./args.js');
const { isPlainObject, canonical } = require('./shape.js');
const { valueAt } = require('./paths.js');
const { compare } = require('./sorted.js');
const { ArgumentError } = require('./argument-errors.js');

const OPERATORS = new Set([
  '$set',
  '$unset',
  '$inc',
  '$mul',
  '$addToSet',
  '$pull',
  '$push',
  '$pop',
  '$min',
  '$max',
  '$rename',
]);
// The modifiers of a `$push` beside `$each` (MongoDB's), which they need.
const PUSH_MODIFIERS = new Set(['$each', '$position', '$slice', '$sort']);

/**
 * Whether `delta` is written in operators: every key one of them. A delta
 * that mixes operators and fields is a TypeError; one with no key is neither.
 */
const isOperators = (delta) => {
  const keys = Object.keys(delta);
  let operators = 0;
  for (let i = 0; i < keys.length; i++) {
    if (OPERATORS.has(keys[i])) operators++;
  }
  if (operators === 0) return false;
  if (operators !== keys.length) throw new ArgumentError('update() takes operators ($set, $inc…) or fields, not both');
  return true;
};

const object = (op, value) => {
  if (!isPlainObject(value)) throw new ArgumentError(`update(): ${op} takes an object of fields`);
  return value;
};

// The elements an operator names: one value, or `{ $each: [...] }` (`$in` for `$pull`).
const elementsOf = (op, value, many) => {
  if (isPlainObject(value) && Object.hasOwn(value, many)) {
    if (!Array.isArray(value[many])) throw new ArgumentError(`update(): ${op} ${many} takes an array`);
    const out = [];
    for (let i = 0; i < value[many].length; i++) out.push(jsonValue('update', value[many][i]));
    return out;
  }
  return [jsonValue('update', value)];
};

// The elements of an array as a set of their canonical texts (object keys sorted at every depth): what `deepEqual`
// would hold equal, tested in O(1) each.
const textOf = (value) => JSON.stringify(canonical(value));
const setOf = (array) => {
  const out = new Set();
  for (let i = 0; i < array.length; i++) out.add(textOf(array[i]));
  return out;
};

// The kinds `$min`/`$max` compare: a number, a string, a boolean — each with its own.
const comparable = (value) => {
  if (typeof value === 'number') return 1;
  if (typeof value === 'string') return 2;
  if (typeof value === 'boolean') return 3;
  return 0;
};

// Whether `$min`/`$max` writes `value` over `current`: nothing there, or the
// same kind and on the right side of it.
const better = (op, current, value) => {
  if (current === undefined || current === null) return true;
  const kind = comparable(value);
  if (kind === 0 || kind !== comparable(current)) {
    throw new ArgumentError(`update(): ${op} compares a number, a string or a boolean with a value of the same type`);
  }
  return op === '$min' ? value < current : value > current;
};

/**
 * The calls an operator delta means over a record: `[method, ...args]` each,
 * for the write API less the sid — `['update', fields]`, `['unset', names]`,
 * `['inc', field, n]`, `['add' | 'remove', field, elements]`, `['push',
 * field, content]`, `['splice', field, index, count]` — in the order the
 * operators were given, `$set` and the rewrites folded into one `update`
 * last where nothing else touches the field. `view` is the record as it
 * reads (null for none), `kindAt(field)` the kind the field holds
 * (undefined for none). One operator per field: a field two operators name
 * — `$push` and `$pull` of one array, `$set` and `$inc` of one number — is
 * refused, as MongoDB refuses a conflicting update, never two writes whose
 * order decides.
 */
const expand = (delta, view, kindAt) => {
  const calls = [];
  const sets = {};
  let setting = 0;
  const named = new Map();
  const context = {
    calls,
    kindAt,
    current: (field) => valueAt(view, field),
    set: (field, value) => {
      sets[field] = value;
      setting++;
    },
    claim: (op, field) => {
      const by = named.get(field);
      if (by !== undefined && by !== op) {
        throw new ArgumentError(`update(): ${by} and ${op} both name ${field}: one operator per field`);
      }
      named.set(field, op);
    },
  };
  for (const op of Object.keys(delta)) {
    if (!Object.hasOwn(HANDLERS, op)) throw new ArgumentError(`update(): unknown operator ${op}`);
    HANDLERS[op](context, delta[op]);
  }
  if (setting > 0) calls.push(['update', sets]);
  return calls;
};

// A register's array less the elements `$pull` names.
const pulledFrom = (array, elements) => {
  const next = [];
  const pulled = setOf(elements);
  for (let i = 0; i < array.length; i++) {
    if (!pulled.has(textOf(array[i]))) next.push(array[i]);
  }
  return next;
};

// A register's array with the elements `$addToSet` names that it does not hold yet, in the order named.
const addedTo = (array, elements) => {
  const next = [];
  const held = setOf(array);
  for (let i = 0; i < array.length; i++) next.push(array[i]);
  for (let i = 0; i < elements.length; i++) {
    const text = textOf(elements[i]);
    if (held.has(text)) continue;
    held.add(text);
    next.push(elements[i]);
  }
  return next;
};

// `$addToSet`/`$pull`: `add()`/`remove()` on a set or an absent field; a register's array rewritten whole, last
// writer wins, membership by canonical text.
const setOp = (context, op, given) => {
  const fields = object(op, given);
  for (const field of Object.keys(fields)) {
    fieldName('update', field);
    context.claim(op, field);
    const elements = elementsOf(op, fields[field], op === '$pull' ? '$in' : '$each');
    const array = context.current(field);
    if (context.kindAt(field) === 'register' && Array.isArray(array)) {
      const next = op === '$pull' ? pulledFrom(array, elements) : addedTo(array, elements);
      if (next.length !== array.length) context.set(field, next);
    } else context.calls.push([op === '$pull' ? 'remove' : 'add', field, elements]);
  }
};

// A `$push` of a field: `{ elements, position, slice, sort }` — one value, or `{ $each, $position, $slice, $sort }`
// (MongoDB's modifiers, which need `$each`); a modifier absent is undefined. An object with another `$` key is a value.
const pushOf = (value) => {
  if (!isPlainObject(value) || !Object.hasOwn(value, '$each')) {
    if (isPlainObject(value)) {
      for (const key of Object.keys(value)) {
        if (PUSH_MODIFIERS.has(key)) throw new ArgumentError(`update(): $push ${key} needs $each`);
      }
    }
    return { elements: [jsonValue('update', value)], position: undefined, slice: undefined, sort: undefined };
  }
  for (const key of Object.keys(value)) {
    if (!PUSH_MODIFIERS.has(key)) {
      throw new ArgumentError(`update(): $push takes $each, $position, $slice, $sort (${key})`);
    }
  }
  const { $position: position, $slice: slice, $sort: sort } = value;
  if (position !== undefined && !Number.isSafeInteger(position)) {
    throw new ArgumentError('update(): $push $position takes an integer');
  }
  if (slice !== undefined && !Number.isSafeInteger(slice)) {
    throw new ArgumentError('update(): $push $slice takes an integer');
  }
  if (sort !== undefined && sort !== 1 && sort !== -1 && !isSortSpec(sort)) {
    throw new ArgumentError('update(): $push $sort takes 1, -1 or { field: 1 | -1 }');
  }
  return { elements: elementsOf('$push', value, '$each'), position, slice, sort };
};

// `{ field: 1 | -1, … }`: a `$push`'s `$sort` of elements by their fields (paths by `/`).
const isSortSpec = (sort) => {
  if (!isPlainObject(sort)) return false;
  const keys = Object.keys(sort);
  for (let i = 0; i < keys.length; i++) {
    if (sort[keys[i]] !== 1 && sort[keys[i]] !== -1) return false;
  }
  return keys.length > 0;
};

// Where a `$position` puts the elements in an array of `length`: from the start, or from the end where negative —
// clamped to the array.
const positionIn = (position, length) => {
  if (position === undefined) return length;
  if (position < 0) return Math.max(0, length + position);
  return Math.min(position, length);
};

// What a `$slice` keeps of an array of `length`: `[from, to)` — the first n, the last -n, none for 0.
const sliceOf = (slice, length) => {
  if (slice >= 0) return [0, Math.min(slice, length)];
  return [Math.max(0, length + slice), length];
};

// A register's array with a `$push` laid in: the elements at their position, the whole sorted, then sliced.
const pushedInto = (array, push) => {
  const next = [];
  const at = positionIn(push.position, array.length);
  for (let i = 0; i < at; i++) next.push(array[i]);
  for (let i = 0; i < push.elements.length; i++) next.push(push.elements[i]);
  for (let i = at; i < array.length; i++) next.push(array[i]);
  if (push.sort !== undefined) next.sort(sorterOf(push.sort));
  if (push.slice === undefined) return next;
  const kept = sliceOf(push.slice, next.length);
  return next.slice(kept[0], kept[1]);
};

// The order of a `$push`'s `$sort`: the elements themselves (1, -1), or by the fields a spec names, in the order of
// values a query sorts by (src/sorted.js compare).
const sorterOf = (sort) => {
  if (sort === 1 || sort === -1) return (a, b) => sort * compare(a, b);
  const keys = Object.keys(sort);
  return (a, b) => {
    for (let i = 0; i < keys.length; i++) {
      const order = compare(valueAt(a, keys[i]), valueAt(b, keys[i]));
      if (order !== 0) return sort[keys[i]] * order;
    }
    return 0;
  };
};

// A `$push` on a list: the elements put at their position (a `splice` where it is not the end), then the cut a
// `$slice` makes of the list they leave — `$sort` is a register's alone: a list keeps the order it was given.
const pushOnList = (context, field, push) => {
  if (push.sort !== undefined) {
    throw new ArgumentError(
      `update(): $push $sort takes a register's array (${field} holds a list, kept in its order)`,
    );
  }
  const array = context.current(field);
  const length = Array.isArray(array) ? array.length : 0;
  const at = positionIn(push.position, length);
  if (at === length) context.calls.push(['push', field, push.elements]);
  else context.calls.push(['splice', field, at, 0, push.elements]);
  if (push.slice === undefined) return;
  const total = length + push.elements.length;
  const kept = sliceOf(push.slice, total);
  if (kept[1] < total) context.calls.push(['splice', field, kept[1], total - kept[1]]);
  if (kept[0] > 0) context.calls.push(['splice', field, 0, kept[0]]);
};

// `$min`/`$max`: a set only where the comparison holds.
const minMax = (context, op, given) => {
  const fields = object(op, given);
  for (const field of Object.keys(fields)) {
    fieldName('update', field);
    context.claim(op, field);
    const value = jsonValue('update', fields[field]);
    if (better(op, context.current(field), value)) context.set(field, value);
  }
};

// Each operator as a function over the expansion's context — `{ calls, kindAt, current, set, claim }` — and what the
// delta gives it, in the order the delta names them.
const HANDLERS = {
  $set(context, given) {
    const fields = object('$set', given);
    for (const field of Object.keys(fields)) {
      fieldName('update', field);
      context.claim('$set', field);
      context.set(field, jsonValue('update', fields[field]));
    }
  },
  $unset(context, given) {
    const names = Array.isArray(given) || typeof given === 'string' ? given : Object.keys(object('$unset', given));
    const unset = fieldNames('update', names);
    for (let i = 0; i < unset.length; i++) context.claim('$unset', unset[i]);
    context.calls.push(['unset', unset]);
  },
  $inc(context, given) {
    const fields = object('$inc', given);
    for (const field of Object.keys(fields)) {
      fieldName('update', field);
      context.claim('$inc', field);
      if (!Number.isFinite(fields[field])) throw new ArgumentError('update(): $inc takes finite numbers');
      context.calls.push(['inc', field, fields[field]]);
    }
  },
  $addToSet(context, given) {
    setOp(context, '$addToSet', given);
  },
  $pull(context, given) {
    setOp(context, '$pull', given);
  },
  // `$push`: `push()` on a list or a text (a string); a register's array, or an absent field, rewritten as an array —
  // `$each`, `$position`, `$slice` and `$sort` as MongoDB lays them, on a list the first three.
  $push(context, given) {
    const fields = object('$push', given);
    for (const field of Object.keys(fields)) {
      fieldName('update', field);
      context.claim('$push', field);
      const kind = context.kindAt(field);
      const value = fields[field];
      if (kind === 'text') {
        if (isPlainObject(value)) throw new ArgumentError(`update(): $push of a text (${field}) takes a string`);
        context.calls.push(['push', field, jsonValue('update', value)]);
        continue;
      }
      const push = pushOf(value);
      if (kind === 'list') pushOnList(context, field, push);
      else if (kind === 'register' || kind === undefined) {
        const array = context.current(field);
        context.set(field, pushedInto(Array.isArray(array) ? array : [], push));
      } else if (push.position !== undefined || push.slice !== undefined || push.sort !== undefined) {
        throw new ArgumentError(
          `update(): $push modifiers take a list or a register's array (${field} holds a ${kind})`,
        );
      } else context.calls.push(['push', field, push.elements]);
    }
  },
  // `$pop`: a `splice()` of a list's end, a register's array rewritten without it.
  $pop(context, given) {
    const fields = object('$pop', given);
    for (const field of Object.keys(fields)) {
      fieldName('update', field);
      context.claim('$pop', field);
      const side = fields[field];
      if (side !== 1 && side !== -1) throw new ArgumentError('update(): $pop takes 1 (the last) or -1 (the first)');
      const array = context.current(field);
      if (!Array.isArray(array) || array.length === 0) continue;
      if (context.kindAt(field) === 'list') context.calls.push(['splice', field, side === 1 ? array.length - 1 : 0, 1]);
      else context.set(field, side === 1 ? array.slice(0, -1) : array.slice(1));
    }
  },
  // `$mul`: a register's number multiplied, rewritten — nothing there is 0, as MongoDB makes it; a counter, a set or
  // another kind is no register to rewrite.
  $mul(context, given) {
    const fields = object('$mul', given);
    for (const field of Object.keys(fields)) {
      fieldName('update', field);
      context.claim('$mul', field);
      const factor = fields[field];
      if (!Number.isFinite(factor)) throw new ArgumentError('update(): $mul takes finite numbers');
      const kind = context.kindAt(field);
      if (kind !== undefined && kind !== 'register') {
        throw new ArgumentError(`update(): $mul takes a register (${field} holds a ${kind})`);
      }
      const current = context.current(field);
      if (typeof current !== 'number' && current !== undefined) {
        throw new ArgumentError(`update(): $mul takes a number (${field} holds none)`);
      }
      context.set(field, current === undefined ? 0 : current * factor);
    }
  },
  $min(context, given) {
    minMax(context, '$min', given);
  },
  $max(context, given) {
    minMax(context, '$max', given);
  },
  // `$rename`: an unset and a set, of a register alone (a counter, a set, a list, a text or a tree is not a register
  // renamed: what `to` would hold is the reading, not the field); a field that is not there renames nothing.
  $rename(context, given) {
    const fields = object('$rename', given);
    const names = [];
    for (const field of Object.keys(fields)) {
      fieldName('update', field);
      context.claim('$rename', field);
      const to = fields[field];
      fieldName('update', to);
      context.claim('$rename', to);
      const kind = context.kindAt(field);
      if (kind !== undefined && kind !== 'register') {
        throw new ArgumentError(`update(): $rename takes a register (${field} holds a ${kind})`);
      }
      const value = context.current(field);
      if (value === undefined) continue;
      names.push(field);
      context.set(to, value);
    }
    if (names.length > 0) context.calls.push(['unset', names]);
  },
};

module.exports = { isOperators, better, expand, pushOf, pushedInto };
