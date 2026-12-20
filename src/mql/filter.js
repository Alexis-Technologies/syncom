'use strict';

// A MongoDB filter as syncom's query (@alexify/syncom/mql): what `find()`, `$match` and every write by filter hand
// to a collection's `select()`. The operators syncom's cursor speaks (src/query/cursor.js) pass as they are, and
// MongoDB's own meaning is laid over them where the two part: an equality to null matches a field that is not there,
// a `$type` is an alias of BSON's (the numeric ones one `number`: JSON has one) and matches an array by its elements,
// a field-level `$not` is a `$nor` of the condition, a RegExp in `$in` or as a value is a pattern, a Date is the ISO
// text syncom stores, `$comment` is dropped and `$text: { $search }` is the catalog's `$text`. What has no meaning
// over JSON records — `$where`, `$expr`, `$jsonSchema`, the geospatial and bitwise operators — is an ArgumentError
// naming it. A dotted path reads into objects (and an array by an index), as a query of syncom's does. `seedOf` is
// the document an upsert starts from: the filter's equalities, nested by their paths. Requires names.js and
// argument-errors.js only.

const { isName, isDotted, isOwnKey } = require('./names.js');
const { ArgumentError } = require('../argument-errors.js');

const REFUSED = Object.freeze({
  $where: 'a JavaScript predicate',
  $expr: 'an aggregation expression',
  $jsonSchema: 'a JSON Schema',
});
// What a query of MongoDB's may name that /mql does not take: geospatial and bitwise operators, positional ones.
const UNSUPPORTED = new Set([
  '$near',
  '$nearSphere',
  '$geoWithin',
  '$geoIntersects',
  '$geometry',
  '$box',
  '$center',
  '$centerSphere',
  '$polygon',
  '$maxDistance',
  '$minDistance',
  '$bitsAllSet',
  '$bitsAnySet',
  '$bitsAllClear',
  '$bitsAnyClear',
  '$where',
  '$expr',
  '$jsonSchema',
]);
// BSON's type aliases and numbers, by what a JSON value is: the numeric ones are one, and the types JSON has no value
// of match nothing (null).
const TYPES = Object.freeze({
  double: 'number',
  int: 'number',
  long: 'number',
  decimal: 'number',
  number: 'number',
  string: 'string',
  object: 'object',
  array: 'array',
  bool: 'boolean',
  null: 'null',
  binData: null,
  undefined: null,
  objectId: null,
  date: null,
  regex: null,
  dbPointer: null,
  javascript: null,
  symbol: null,
  javascriptWithScope: null,
  timestamp: null,
  minKey: null,
  maxKey: null,
});
const TYPE_NUMBERS = Object.freeze({
  1: 'double',
  2: 'string',
  3: 'object',
  4: 'array',
  5: 'binData',
  6: 'undefined',
  7: 'objectId',
  8: 'bool',
  9: 'date',
  10: 'null',
  11: 'regex',
  12: 'dbPointer',
  13: 'javascript',
  14: 'symbol',
  15: 'javascriptWithScope',
  16: 'int',
  17: 'timestamp',
  18: 'long',
  19: 'decimal',
  '-1': 'minKey',
  127: 'maxKey',
});
// The flags of `$options` a JavaScript pattern has (MongoDB's `x` has none).
const FLAGS = new Set(['i', 'm', 's', 'u']);
// A condition that matches nothing: an empty `$in`.
const NOTHING = Object.freeze({ $in: Object.freeze([]) });
const MAX_DEPTH = 32;

const isPlainObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof RegExp) && !isDate(value);
const isDate = (value) => value instanceof Date;

const refuse = (what) => new ArgumentError(`mql: ${what}`);

// How deep a value may nest: the core's bound of a local write (src/shape.js MAX_JSON_DEPTH), said again here — the
// write path refuses a deeper one, and one nested by the thousand ended the copy below as a RangeError with no code.
const MAX_VALUE_DEPTH = 64;

// A value as a query compares it: a Date the ISO text syncom stores it as, an array's and an object's members too.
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

// A pattern as the cursor takes it: a RegExp, a source text, or `{ $regex, $options }` (what a RegExp is once JSON
// carried it, /shared); `$options` of MongoDB's checked, `x` refused.
const isPattern = (value) =>
  value instanceof RegExp || (isPlainObject(value) && Object.hasOwn(value, '$regex') && keysWithin(value));
const keysWithin = (value) => {
  for (const key of Object.keys(value)) if (key !== '$regex' && key !== '$options') return false;
  return true;
};
const flagsOf = (options) => {
  if (typeof options !== 'string') throw refuse('$options takes a string of flags');
  for (const flag of options) {
    if (!FLAGS.has(flag)) throw refuse(`$options ${flag} has no JavaScript pattern flag (i, m, s, u)`);
  }
  return options;
};
const patternOf = (value, options) => {
  if (value instanceof RegExp) return options === undefined ? value : new RegExp(value.source, flagsOf(options));
  if (isPlainObject(value)) return patternOf(value.$regex, value.$options ?? options);
  if (typeof value !== 'string') throw refuse('$regex takes a RegExp or a string');
  return options === undefined ? value : { source: value, flags: flagsOf(options) };
};
// A pattern as one field's condition of syncom's.
const regexCondition = (pattern) =>
  typeof pattern === 'object' && !(pattern instanceof RegExp)
    ? { $regex: pattern.source, $options: pattern.flags }
    : { $regex: pattern };

// `$type`: what a type names, by alias or number, as syncom's — null for one no JSON value is.
const typeName = (given) => {
  const alias = typeof given === 'number' ? TYPE_NUMBERS[given] : given;
  if (typeof alias !== 'string' || !Object.hasOwn(TYPES, alias)) throw refuse(`$type ${String(given)} is no BSON type`);
  return TYPES[alias];
};

// The clauses of `{ path: { $type } }`, ANDed into the query: a value of one of the types, or an array holding an
// element of one (MongoDB's rule for every type but `array`).
const typeClause = (path, given) => {
  const names = Array.isArray(given) ? given : [given];
  if (names.length === 0) throw refuse('$type takes a type or an array of them');
  const branches = [];
  for (let i = 0; i < names.length; i++) {
    const name = typeName(names[i]);
    if (name === null) continue;
    branches.push({ [path]: { $type: name } });
    if (name !== 'array') branches.push({ [path]: { $elemMatch: { $type: name } } });
  }
  if (branches.length === 0) return { [path]: NOTHING };
  return branches.length === 1 ? branches[0] : { $or: branches };
};

// `$in`/`$nin`'s list: the plain values, the patterns, and whether null — a field that is not there — is among them.
const listOf = (op, given) => {
  if (!Array.isArray(given)) throw refuse(`${op} takes an array`);
  const values = [];
  const patterns = [];
  let hasNull = false;
  for (let i = 0; i < given.length; i++) {
    if (isPattern(given[i])) patterns.push(patternOf(given[i]));
    else {
      if (given[i] === null) hasNull = true;
      values.push(valueOf(given[i]));
    }
  }
  return { values, patterns, hasNull };
};

// One field's condition of MongoDB's, written into syncom's query: the operators the cursor speaks into `ops`, what
// needs another shape pushed to `extra` as clauses ANDed beside them. `element` is a condition on an array's
// element (`$elemMatch`): no field there to be absent, so null is a value and no clause may leave it.
const fieldOps = (path, condition, ops, extra, element, depth) => {
  let pattern;
  let options;
  for (const op of Object.keys(condition)) {
    const given = condition[op];
    if (op === '$eq') {
      if (given === null && !element) extra.push(nullClause(path));
      else ops.$eq = valueOf(given);
    } else if (op === '$ne') {
      ops.$ne = valueOf(given);
      if (given === null && !element) extra.push({ [path]: { $exists: true } });
    } else if (op === '$gt' || op === '$gte' || op === '$lt' || op === '$lte') ops[op] = valueOf(given);
    else if (op === '$in') inOps(path, listOf(op, given), ops, extra, element);
    else if (op === '$nin') ninOps(path, listOf(op, given), ops, extra, element);
    else if (op === '$exists') ops.$exists = given !== false && given !== 0 && given !== null;
    else if (op === '$type') {
      if (!element) extra.push(typeClause(path, given));
      else if (Array.isArray(given)) throw refuse('$type inside $elemMatch over values takes one type');
      else if (typeName(given) === null) ops.$in = [];
      else ops.$type = typeName(given);
    } else if (op === '$size' || op === '$mod') ops[op] = given;
    else if (op === '$all') allOps(path, given, ops, extra, depth);
    else if (op === '$elemMatch') ops.$elemMatch = elemMatchOf(given, depth);
    else if (op === '$regex') pattern = given;
    else if (op === '$options') options = given;
    else if (op === '$not') {
      if (element) throw refuse('$not inside $elemMatch over values: write the condition it negates');
      extra.push({ $nor: [notOf(path, given, depth)] });
    } else if (UNSUPPORTED.has(op)) throw refuse(`${op} is not supported (see the reference: what /mql refuses)`);
    else throw refuse(`unknown operator ${op}`);
  }
  if (pattern === undefined) {
    if (options !== undefined) throw refuse('$options needs $regex');
    return;
  }
  const condition2 = regexCondition(patternOf(pattern, options));
  ops.$regex = condition2.$regex;
  if (condition2.$options !== undefined) ops.$options = condition2.$options;
};

// `{ path: null }`: null there, or nothing there.
const nullClause = (path) => ({ $or: [{ [path]: null }, { [path]: { $exists: false } }] });

const inOps = (path, list, ops, extra, element) => {
  const isPlain = list.patterns.length === 0 && (element || !list.hasNull);
  if (isPlain) {
    ops.$in = list.values;
    return;
  }
  const branches = [];
  if (list.values.length > 0) branches.push({ [path]: { $in: list.values } });
  for (let i = 0; i < list.patterns.length; i++) branches.push({ [path]: regexCondition(list.patterns[i]) });
  if (element) throw refuse('$in inside $elemMatch over values takes no pattern');
  if (list.hasNull) branches.push({ [path]: { $exists: false } });
  extra.push({ $or: branches });
};

const ninOps = (path, list, ops, extra, element) => {
  if (list.patterns.length > 0 && element) throw refuse('$nin inside $elemMatch over values takes no pattern');
  ops.$nin = list.values;
  for (let i = 0; i < list.patterns.length; i++) extra.push({ $nor: [{ [path]: regexCondition(list.patterns[i]) }] });
  if (list.hasNull && !element) extra.push({ [path]: { $exists: true } });
};

// `$all`: every value an element (an empty list matches nothing, as MongoDB's), an `$elemMatch` of the list a clause.
const allOps = (path, given, ops, extra, depth) => {
  if (!Array.isArray(given)) throw refuse('$all takes an array');
  if (given.length === 0) {
    ops.$in = [];
    return;
  }
  const values = [];
  for (let i = 0; i < given.length; i++) {
    const item = given[i];
    if (isPlainObject(item) && Object.hasOwn(item, '$elemMatch')) {
      extra.push({ [path]: { $elemMatch: elemMatchOf(item.$elemMatch, depth) } });
    } else values.push(valueOf(item));
  }
  if (values.length > 0) ops.$all = values;
};

// `$elemMatch`: over values (operators) or over an element's fields (a filter of its own).
const elemMatchOf = (given, depth) => {
  if (!isPlainObject(given)) throw refuse('$elemMatch takes a filter or operators');
  let isOperators = false;
  for (const key of Object.keys(given)) {
    if (key.startsWith('$') && key !== '$and' && key !== '$or' && key !== '$nor') isOperators = true;
  }
  if (!isOperators) return toQuery(given, depth + 1);
  const ops = {};
  fieldOps('', given, ops, null, true, depth + 1);
  return ops;
};

// A field-level `$not`: the condition it negates, as a query of the one field — a pattern, or operators.
const notOf = (path, given, depth) => {
  if (isPattern(given)) return { [path]: regexCondition(patternOf(given)) };
  if (!isPlainObject(given) || !hasOperators(given)) throw refuse('$not takes a pattern or operators');
  return fieldQuery(path, given, depth + 1);
};

const hasOperators = (condition) => {
  const keys = Object.keys(condition);
  let operators = 0;
  for (let i = 0; i < keys.length; i++) if (keys[i].startsWith('$')) operators++;
  if (operators > 0 && operators !== keys.length) throw refuse('a condition takes operators or a value, not both');
  return operators > 0;
};

// One field of a filter as a query of its own: `{ path: ops }`, with the clauses it needs ANDed.
const fieldQuery = (path, condition, depth) => {
  const out = {};
  const extra = [];
  fieldInto(path, condition, out, extra, depth);
  if (extra.length > 0) out.$and = extra;
  return out;
};

const checkPath = (path) => {
  if (path.length === 0) throw refuse('a field path is not empty');
  for (const segment of path.split('.')) {
    if (segment.length === 0 || segment.startsWith('$')) throw refuse(`${path} is no field path (positional: refused)`);
    // The zone's one rule of a name (./names.js): never `__proto__`.
    if (!isName(segment)) throw refuse(`${path} is no field path`);
  }
};

// One `path: condition` of a filter into `out` and `extra`.
const fieldInto = (path, condition, out, extra, depth) => {
  checkPath(path);
  if (condition === null) extra.push(nullClause(path));
  else if (isPattern(condition)) out[path] = regexCondition(patternOf(condition));
  else if (isPlainObject(condition) && hasOperators(condition)) {
    const ops = {};
    fieldOps(path, condition, ops, extra, false, depth);
    if (Object.keys(ops).length > 0) out[path] = ops;
  } else out[path] = valueOf(condition);
};

/**
 * A MongoDB filter as a query of syncom's cursor: an ArgumentError for a malformed one and for what /mql does not
 * take, naming it.
 */
const toQuery = (filter, depth = 0) => {
  if (filter === undefined || filter === null) return {};
  if (!isPlainObject(filter)) throw refuse('a filter is an object');
  if (depth > MAX_DEPTH) throw refuse(`a filter nests deeper than ${MAX_DEPTH} levels`);
  const out = {};
  const extra = [];
  for (const key of Object.keys(filter)) {
    const value = filter[key];
    if (key === '$and' || key === '$or' || key === '$nor') {
      if (!Array.isArray(value) || value.length === 0) throw refuse(`${key} takes a non-empty array of filters`);
      const subs = [];
      for (let i = 0; i < value.length; i++) subs.push(toQuery(value[i], depth + 1));
      if (key === '$and') {
        for (let i = 0; i < subs.length; i++) extra.push(subs[i]);
      } else out[key] = subs;
    } else if (key === '$comment') continue;
    else if (key === '$text') out.$text = textOf(value);
    else if (Object.hasOwn(REFUSED, key)) throw refuse(`${key} (${REFUSED[key]}) is not supported`);
    else if (key.startsWith('$')) throw refuse(`unknown top-level operator ${key}`);
    else fieldInto(key, filter[key], out, extra, depth);
  }
  if (extra.length > 0) out.$and = extra;
  return out;
};

// `$text: { $search }`: the catalog's full-text search; a case or diacritic sensitive one is not the index's.
const textOf = (value) => {
  if (!isPlainObject(value) || typeof value.$search !== 'string') throw refuse('$text takes { $search: string }');
  for (const key of Object.keys(value)) {
    if (key === '$search' || key === '$language') continue;
    if ((key === '$caseSensitive' || key === '$diacriticSensitive') && value[key] === false) continue;
    throw refuse(`$text ${key} is not supported: the text index folds case and diacritics`);
  }
  return value.$search;
};

/** The sort of a cursor of MongoDB's — `{ a: 1, b: -1 }`, `[['a', 1]]`, `'a'` — as `[{ field, isDescending }]`. */
const toSort = (spec) => {
  if (spec === undefined || spec === null) return [];
  const pairs = [];
  if (typeof spec === 'string') pairs.push([spec, 1]);
  else if (Array.isArray(spec)) {
    const isPair = spec.length === 2 && typeof spec[0] === 'string' && !Array.isArray(spec[1]);
    if (isPair) pairs.push(spec);
    else {
      for (let i = 0; i < spec.length; i++) {
        pairs.push(Array.isArray(spec[i]) ? spec[i] : [spec[i], 1]);
      }
    }
  } else if (isPlainObject(spec)) {
    for (const key of Object.keys(spec)) pairs.push([key, spec[key]]);
  } else throw refuse('a sort is { field: 1 | -1 }');
  const out = [];
  for (let i = 0; i < pairs.length; i++) out.push(sortKey(pairs[i][0], pairs[i][1]));
  return out;
};

const sortKey = (field, direction) => {
  if (typeof field !== 'string') throw refuse('a sort names fields');
  checkPath(field);
  if (isPlainObject(direction)) throw refuse(`sort ${field}: $meta is not supported — a $text query keeps its ranking`);
  if (direction === 1 || direction === 'asc' || direction === 'ascending') return { field, isDescending: false };
  if (direction === -1 || direction === 'desc' || direction === 'descending') return { field, isDescending: true };
  throw refuse(`sort ${field}: a direction is 1 or -1`);
};

// `value` laid at a dotted `path` of `doc`, the objects on the way made — its own keys alone read on the way, every
// segment a field's name (an upsert's filter is seeded before anything else checked its paths).
const layAt = (doc, path, value) => {
  if (!isDotted(path)) throw refuse(`${path} is no field path`);
  const parts = path.split('.');
  let at = doc;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!Object.hasOwn(at, parts[i]) || !isPlainObject(at[parts[i]])) at[parts[i]] = {};
    at = at[parts[i]];
  }
  at[parts[parts.length - 1]] = value;
};

const seedInto = (doc, filter) => {
  for (const key of Object.keys(filter)) {
    const value = filter[key];
    if (key === '$and') {
      for (let i = 0; i < value.length; i++) seedInto(doc, value[i]);
      continue;
    }
    if (key.startsWith('$')) continue;
    let equal;
    if (isPlainObject(value) && hasOperators(value)) {
      if (!Object.hasOwn(value, '$eq')) continue;
      equal = value.$eq;
    } else if (isPattern(value)) continue;
    else equal = value;
    if (key === '_id') throw refuse("an upsert's filter names _id: the storage mints it — name the record by sid");
    layAt(doc, key, valueOf(equal));
  }
};

/** The document an upsert starts from: the equalities of `filter` (a value, `$eq`, down `$and`), nested by path. */
const seedOf = (filter) => {
  const doc = {};
  if (isPlainObject(filter)) seedInto(doc, filter);
  return doc;
};

module.exports = { isPlainObject, valueOf, toQuery, toSort, seedOf };
