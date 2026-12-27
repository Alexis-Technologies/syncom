'use strict';

// Queries over a collection (the query plugin's, ./query.js): a Mango-style
// predicate compiled once, and a cursor that plans how to answer it — from
// the catalog alone when every field it reads is indexed, from the records
// otherwise. No requires beyond the engine's own: this file ships to the
// browser.

const { deepEqual, MAX_BATCH } = require('../shape.js');
const { valueOf, rankOf, compare } = require('../catalog.js');
const { Live } = require('./live.js');
const { keyOf } = require('./cache.js');
const { plan } = require('./plan.js');
const { DISTANCES, isVector } = require('../search/distance.js');
const { ArgumentError } = require('../argument-errors.js');

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const MAX_REGEX = 1000;
const EMPTY = Object.freeze([]);
// The candidates, then the sealed sids not among them: one array, every sid once.
const withSealed = (found, sealed) => {
  const out = [];
  const seen = new Set();
  for (const id of found) {
    out.push(id);
    seen.add(id);
  }
  for (let i = 0; i < sealed.length; i++) {
    if (!seen.has(sealed[i])) out.push(sealed[i]);
  }
  return out;
};
const MAX_TEXT = 1000;
// How deep a query nests ($and/$or/$nor/$not/$elemMatch within one another): past it a TypeError, never a RangeError.
const MAX_QUERY_DEPTH = 32;
// How many records a loaded cursor reads at once.
const CONCURRENCY = 16;
// On a row, the object it was built from — the record as it reads, or its catalog row's fields —
// held until the record changes: what a live result tells a change of the row by. A symbol: a copy
// of the row (JSON) leaves it behind. The row's `sid` is the record's, laid LAST: a data field named
// `sid` never stands for another record in a query, a write by query or an `ifMatch`.
const ROW_VIEW = Symbol('syncom.row.view');
// The record's storage `_id` (src/engine.js) is laid after it, from its catalog row, where the engine keeps one.
const rowOf = (sid, view, localId) => {
  const row = { ...view, sid };
  if (localId !== undefined) row._id = localId;
  row[ROW_VIEW] = view;
  return row;
};

// A pull over a list or a set of sids, from `start`: a sid, or null past the last.
const pullOf = (found, start) => {
  if (Array.isArray(found)) {
    let i = start;
    return () => (i < found.length ? found[i++] : null);
  }
  const iterator = found[Symbol.iterator]();
  return () => {
    const step = iterator.next();
    return step.done ? null : step.value;
  };
};

// Every sid a pull has left, as an array.
const drained = (next) => {
  const out = [];
  for (let id = next(); id !== null; id = next()) out.push(id);
  return out;
};

// The first index of a sorted sid list whose sid lies above `sid`: a binary search.
const aboveSid = (sorted, sid) => {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (sorted[mid] <= sid) low = mid + 1;
    else high = mid;
  }
  return low;
};

// The order of values — nothing, then booleans, numbers, strings, then the rest — is the catalog's
// (`compare`, `rankOf`): the sorted indexes keep it, so a scan comes in the order a sort would give.

// Equality as a query means it: the value itself, or — for an array field
// and a scalar — any of its elements.
const matches = (actual, expected) => {
  if (deepEqual(actual, expected)) return true;
  if (!Array.isArray(actual) || Array.isArray(expected)) return false;
  for (let i = 0; i < actual.length; i++) {
    if (deepEqual(actual[i], expected)) return true;
  }
  return false;
};

// The predicates together: every one of them, or any one.
const allOf = (tests) => {
  if (tests.length === 1) return tests[0];
  return (value) => {
    for (let i = 0; i < tests.length; i++) {
      if (!tests[i](value)) return false;
    }
    return true;
  };
};

const anyOf = (tests) => (value) => {
  for (let i = 0; i < tests.length; i++) {
    if (tests[i](value)) return true;
  }
  return false;
};

const comparison = (op, expected) => {
  const rank = rankOf(expected);
  if (rank === 0 || rank === 4) throw new ArgumentError(`select(): ${op} takes a number, a string or a boolean`);
  const holds = (value) => {
    if (rankOf(value) !== rank) return false;
    if (op === '$gt') return value > expected;
    if (op === '$gte') return value >= expected;
    if (op === '$lt') return value < expected;
    return value <= expected;
  };
  return (value) => {
    if (!Array.isArray(value)) return holds(value);
    for (let i = 0; i < value.length; i++) {
      if (holds(value[i])) return true;
    }
    return false;
  };
};

// A pattern a host took from the wire under `regex: 'safe'` carries the length of a value it reads (src/query/
// safe-regex.js boundRegex): a registry symbol, so no require and no JSON sets it.
const PREFIX = Symbol.for('syncom.regexPrefix');

const regexOf = (expected, options) => {
  const flags = (options ?? (expected instanceof RegExp ? expected.flags : '')).replaceAll(/[gy]/g, '');
  const source = expected instanceof RegExp ? expected.source : expected;
  if (typeof source !== 'string') throw new ArgumentError('select(): $regex takes a RegExp or a string');
  // A query is the application's, but a pattern the size of a document is
  // never one: a bound keeps a pasted-in pattern from being a denial.
  if (source.length > MAX_REGEX) throw new ArgumentError(`select(): $regex is longer than ${MAX_REGEX} characters`);
  try {
    return new RegExp(source, flags);
  } catch (error) {
    throw new ArgumentError(`select(): $regex is invalid — ${error.message}`, { cause: error });
  }
};

// `$type`: what a value is, in JSON's terms — `null` its own, an array its own.
const TYPES = new Set(['null', 'boolean', 'number', 'string', 'array', 'object']);
const typeOf = (value) => {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
};

// `$elemMatch`: a query over an element — an object element matched by a
// query of its fields (`$and`, `$or`, `$nor` and `$not` among them), a scalar
// one by the operators as a field's value.
const LOGICAL = new Set(['$and', '$or', '$nor', '$not']);
const elemMatch = (condition, depth) => {
  if (!isObject(condition)) throw new ArgumentError('select(): $elemMatch takes a query');
  let operators = 0;
  for (const key of Object.keys(condition)) {
    if (key.startsWith('$') && !LOGICAL.has(key)) operators++;
  }
  const sub = operators > 0 ? compileField('', condition, depth + 1) : compileQuery(condition, true, depth + 1);
  const test = operators > 0 ? (element) => sub({ '': element }) : sub;
  return (value) => {
    if (!Array.isArray(value)) return false;
    for (let i = 0; i < value.length; i++) {
      if (test(value[i])) return true;
    }
    return false;
  };
};

const compileField = (path, condition, depth = 0) => {
  if (depth > MAX_QUERY_DEPTH) throw new ArgumentError(`select(): a query nests deeper than ${MAX_QUERY_DEPTH} levels`);
  if (!isObject(condition)) return (row) => matches(valueOf(row, path), condition);
  const tests = [];
  const options = typeof condition.$options === 'string' ? condition.$options : undefined;
  let operators = 0;
  for (const op of Object.keys(condition)) {
    if (!op.startsWith('$')) continue;
    operators++;
    const expected = condition[op];
    if (op === '$eq') tests.push((value) => matches(value, expected));
    else if (op === '$ne') tests.push((value) => !matches(value, expected));
    else if (op === '$in' || op === '$nin') {
      if (!Array.isArray(expected)) throw new ArgumentError(`select(): ${op} takes an array`);
      const hit = (value) => {
        for (let i = 0; i < expected.length; i++) {
          // A hole of the caller's list is no value, as the `some` this loop replaced skipped it.
          if (i in expected && matches(value, expected[i])) return true;
        }
        return false;
      };
      tests.push(op === '$in' ? hit : (value) => !hit(value));
    } else if (op === '$gt' || op === '$gte' || op === '$lt' || op === '$lte') tests.push(comparison(op, expected));
    else if (op === '$exists') {
      if (typeof expected !== 'boolean') throw new ArgumentError('select(): $exists takes a boolean');
      tests.push((value) => (value !== undefined) === expected);
    } else if (op === '$regex') {
      const regex = regexOf(expected, options);
      const prefix = expected instanceof RegExp ? (expected[PREFIX] ?? Infinity) : Infinity;
      const hit = (value) =>
        typeof value === 'string' && regex.test(value.length > prefix ? value.slice(0, prefix) : value);
      tests.push((value) => {
        if (!Array.isArray(value)) return hit(value);
        for (let i = 0; i < value.length; i++) {
          if (hit(value[i])) return true;
        }
        return false;
      });
    } else if (op === '$type') {
      if (!TYPES.has(expected)) {
        throw new ArgumentError('select(): $type takes null, boolean, number, string, array or object');
      }
      tests.push((value) => value !== undefined && typeOf(value) === expected);
    } else if (op === '$size') {
      if (!Number.isInteger(expected) || expected < 0) {
        throw new ArgumentError('select(): $size takes a non-negative integer');
      }
      tests.push((value) => Array.isArray(value) && value.length === expected);
    } else if (op === '$mod') {
      const isOk =
        Array.isArray(expected) && expected.length === 2 && Number.isFinite(expected[0]) && expected[0] !== 0;
      if (!isOk || !Number.isFinite(expected[1])) throw new ArgumentError('select(): $mod takes [divisor, remainder]');
      const divisor = expected[0];
      const remainder = expected[1];
      tests.push((value) => typeof value === 'number' && value % divisor === remainder);
    } else if (op === '$all') {
      if (!Array.isArray(expected)) throw new ArgumentError('select(): $all takes an array');
      tests.push((value) => {
        if (!Array.isArray(value)) return false;
        for (let i = 0; i < expected.length; i++) {
          if (!matches(value, expected[i])) return false;
        }
        return true;
      });
    } else if (op === '$elemMatch') tests.push(elemMatch(expected, depth));
    else if (op !== '$options') throw new ArgumentError(`select(): unknown operator ${op}`);
  }
  if (operators === 0) return (row) => matches(valueOf(row, path), condition);
  const test = allOf(tests);
  return (row) => test(valueOf(row, path));
};

// `$text` is a string, bounded like a pattern; it is the catalog's to
// answer (the text index ranks the candidates), so it compiles to no test.
const checkText = (value) => {
  if (typeof value !== 'string') throw new ArgumentError('select(): $text takes a string');
  if (value.length > MAX_TEXT) throw new ArgumentError(`select(): $text is longer than ${MAX_TEXT} characters`);
};

/**
 * A query as a predicate over `{ sid, ...data }`: `{ field: value }` is
 * equality (dotted paths reach into the record), `{ field: { $op } }` the
 * operators, `$and` / `$or` / `$nor` take arrays of queries, `$not` one,
 * `$text` (at the top level only) a full-text search the catalog answers.
 * A malformed query is a TypeError here, at `select()`, not at `fetch()`.
 */
const compileQuery = (query = {}, nested = false, depth = 0) => {
  if (depth > MAX_QUERY_DEPTH) throw new ArgumentError(`select(): a query nests deeper than ${MAX_QUERY_DEPTH} levels`);
  if (!isObject(query)) throw new ArgumentError('select() takes a query object');
  const tests = [];
  for (const key of Object.keys(query)) {
    const value = query[key];
    if (key === '$and' || key === '$or' || key === '$nor') {
      if (!Array.isArray(value)) throw new ArgumentError(`select(): ${key} takes an array of queries`);
      const subs = [];
      for (let i = 0; i < value.length; i++) {
        // A hole of the caller's list is no query, as the `map` this loop replaced skipped it.
        if (i in value) subs.push(compileQuery(value[i], true, depth + 1));
      }
      if (key === '$and') tests.push(allOf(subs));
      else if (key === '$or') tests.push(anyOf(subs));
      else {
        const any = anyOf(subs);
        tests.push((row) => !any(row));
      }
    } else if (key === '$not') {
      const sub = compileQuery(value, true, depth + 1);
      tests.push((row) => !sub(row));
    } else if (key === '$text') {
      // Inside $and/$or/$not it could neither narrow nor keep a rank order.
      if (nested) throw new ArgumentError('select(): $text is only allowed at the top level of the query');
      checkText(value);
    } else if (key.startsWith('$')) throw new ArgumentError(`select(): unknown operator ${key}`);
    else tests.push(compileField(key, value, depth));
  }
  return allOf(tests);
};

// The fields a query reads, dotted paths as given — what decides whether
// the catalog alone can answer it. `$text` reads no field.
const fieldsOf = (query, into = new Set()) => {
  for (const key of Object.keys(query)) {
    if (key === '$and' || key === '$or' || key === '$nor') {
      const subs = query[key];
      for (let i = 0; i < subs.length; i++) if (i in subs) fieldsOf(subs[i], into);
    } else if (key === '$not') fieldsOf(query[key], into);
    else if (key !== '$text') into.add(key);
  }
  return into;
};

const compareRows = (keys) => (a, b) => {
  for (const { field, desc: isDescending } of keys) {
    const order = compare(valueOf(a, field), valueOf(b, field));
    if (order !== 0) return isDescending ? -order : order;
  }
  return 0;
};

// The one order a result has: the keys, then the sid — so two rows never tie, a page has an edge
// and a live result places a row where a run would.
const compareFully = (keys) => {
  const byKeys = compareRows(keys);
  return (a, b) => {
    const order = byKeys(a, b);
    if (order !== 0) return order;
    if (a.sid < b.sid) return -1;
    return a.sid > b.sid ? 1 : 0;
  };
};

const count = (name, value) => {
  if (!Number.isInteger(value) || value < 0) throw new ArgumentError(`${name}() takes a non-negative integer`);
  return value;
};

// What `nearest()` takes at most: the `k` best kept, the length of a vector it measures.
const MAX_NEAREST = 1000;
const MAX_VECTOR = 4096;

// The `k` rows nearest to a vector, measured as they come: a TopK of `{ distance, row }`, a row without a vector
// of the length skipped, one farther than the k-th kept never allocated for.
class Nearest {
  #field;
  #vector;
  #metric;
  #top;

  constructor(field, vector, metric, k) {
    this.#field = field;
    this.#vector = vector;
    this.#metric = metric;
    this.#top = new TopK((a, b) => a.distance - b.distance, k);
  }

  get size() {
    return 0;
  }

  get rows() {
    return this.#top.rows;
  }

  push(row) {
    const value = valueOf(row, this.#field);
    if (!isVector(value) || value.length !== this.#vector.length) return;
    const distance = this.#metric(this.#vector, value);
    const { rows } = this.#top;
    if (rows.length > 0 && rows.length === this.#top.k && distance >= rows[rows.length - 1].distance) return;
    this.#top.push({ distance, row });
  }
}

// Every matching row, in the order it came.
class Every {
  rows = [];

  get size() {
    return this.rows.length;
  }

  push(row) {
    this.rows.push(row);
  }
}

// The first `k` rows by `compare`, kept sorted as they come: a binary search
// and a bounded splice per match, instead of a sort of every match when only
// one page is wanted. Stable, like the sort it replaces — of two equal rows
// the one that came first stays.
class TopK {
  rows = [];
  #compare;
  #k;

  constructor(byOrder, k) {
    this.#compare = byOrder;
    this.#k = k;
  }

  get size() {
    return this.rows.length;
  }

  get k() {
    return this.#k;
  }

  push(row) {
    const { rows } = this;
    if (rows.length === this.#k && (this.#k === 0 || this.#compare(row, rows[rows.length - 1]) >= 0)) return;
    let low = 0;
    let high = rows.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.#compare(rows[mid], row) <= 0) low = mid + 1;
      else high = mid;
    }
    rows.splice(low, 0, row);
    if (rows.length > this.#k) rows.pop();
  }
}

/**
 * The cursor of `collection.select(query)`: a builder — `order`, `desc`,
 * `limit`, `offset`, `filter`, `projection`, `populate` — hands back a NEW
 * cursor and leaves this one as it was, so one may be built on twice;
 * `fetch()`, `count()`, `one()` and `watch()` run it. `source` is the
 * storage's seam — `candidates`, `ids`, `row`, `indexed`, `load`,
 * `subscribe`, `logger`.
 */
class Cursor {
  #source;
  #entity;
  #query;
  #predicate;
  #order = [];
  #limit = Infinity;
  #offset = 0;
  #filter = null;
  #projection = null;
  #populate = null;
  // Keyset paging: the row the page starts after — its order keys and its sid — or null.
  #after = null;
  // The fields the query reads (`fieldsOf`), once per cursor: what `#covered` asks of every run.
  #fields = null;
  // The cache key, once built, and the definitions it was built under.
  #cacheKeyText = null;
  #cacheKeyAt = 0;
  // The plan (./plan.js), made once per cursor at its first run — and again where the collection's definitions
  // moved since (`addCollections()`, `removeCollection()`: another index to scan, or none).
  #planned = null;
  #plannedAt = 0;
  // The query cache (./cache.js) of the database, null at a tag's source.
  #cache;
  // Whether the collection's sealed records are read (the key holder's own cursor) or left out (a cursor made
  // through the seam for a host, an agent, a connector): the seam's `sealed`.
  #withSealed;

  constructor(source, entity, query = {}, predicate = null, cache = null, sealed = false) {
    this.#source = source;
    this.#entity = entity;
    this.#query = query;
    this.#predicate = predicate ?? compileQuery(query);
    this.#cache = cache;
    this.#withSealed = sealed === true;
    if (predicate === null && query.$text !== undefined && !source.searches(entity)) {
      throw new ArgumentError(`select(): $text needs search fields on ${entity} (schema.entities.${entity}.search)`);
    }
  }

  // A cursor like this one, to build on: the predicate is shared (compiled once), the rest copied.
  #clone() {
    const copy = new Cursor(this.#source, this.#entity, this.#query, this.#predicate, this.#cache, this.#withSealed);
    copy.#order = this.#order.slice();
    copy.#limit = this.#limit;
    copy.#offset = this.#offset;
    copy.#filter = this.#filter;
    copy.#projection = this.#projection;
    copy.#populate = this.#populate;
    copy.#after = this.#after;
    copy.#fields = this.#fields;
    return copy;
  }

  // The row a page starts after, as a row the order compares: its keys under the order's fields.
  #edge() {
    const { keys, sid } = this.#after;
    const row = { sid };
    for (let i = 0; i < this.#order.length; i++) row[this.#order[i].field] = keys[i];
    return row;
  }

  // The token of the page that comes after `row`: the row's order keys and its sid.
  #next(row) {
    const keys = [];
    for (let i = 0; i < this.#order.length; i++) keys.push(valueOf(row, this.#order[i].field));
    return { keys, sid: row.sid };
  }

  /**
   * The cursor from after the row `next` names — what `page()` handed back
   * as `next`: keyset paging, in the result's one order (the keys, then the
   * sid), so a page is never read twice and a row that came or went
   * meanwhile is taken where it sorts. A `$text` query without an order has
   * no edge to page by. `offset` does not apply from here.
   */
  after(next) {
    const isValid = isObject(next) && Array.isArray(next.keys) && typeof next.sid === 'string';
    if (!isValid || next.keys.length !== this.#order.length) {
      throw new ArgumentError('after() takes the next of a page()');
    }
    if (this.#ranked()) throw new ArgumentError('after(): a $text query without an order has no edge to page by');
    const copy = this.#clone();
    copy.#after = { keys: next.keys.slice(), sid: next.sid };
    copy.#offset = 0;
    return copy;
  }

  /**
   * One page: `{ rows, next }` — `limit` rows at most (every row when there
   * is none), and the token of the page after, null at the last one (fewer
   * rows than the limit). `cursor.after(next).page()` is the next page.
   */
  async page() {
    if (this.#ranked() && this.#limit !== Infinity) {
      throw new ArgumentError('page(): a $text query without an order has no edge to page by');
    }
    const top = await this.#top();
    const rows = top.slice(this.#offset);
    const out = await this.#deliver(rows);
    const next = this.#limit !== Infinity && rows.length === this.#limit ? this.#next(rows[rows.length - 1]) : null;
    return { rows: out, next };
  }

  /**
   * The distinct values of `field` among the matches, in the sort order
   * (nothing, booleans, numbers, strings, then the rest), each once —
   * compared as the predicate compares them. From the catalog alone where
   * the field is indexed and the query covered.
   */
  async distinct(field) {
    const groups = await this.#groups(field, 'distinct');
    const out = [];
    for (let i = 0; i < groups.length; i++) out.push(groups[i].value);
    return out;
  }

  /** The distinct values of `field` with how many matches hold each: `[{ value, count }]`, in the sort order. */
  countBy(field) {
    return this.#groups(field, 'countBy');
  }

  async #groups(field, method) {
    if (typeof field !== 'string' || field.length === 0) throw new ArgumentError(`${method}() takes a field name`);
    const { rows } = await this.projection([field]).#matching(true, Infinity);
    const groups = new Map();
    for (let i = 0; i < rows.length; i++) {
      const value = valueOf(rows[i], field);
      const key = value === undefined ? undefined : keyOf(value);
      const group = groups.get(key);
      if (group === undefined) {
        groups.set(key, { value: value === undefined ? null : JSON.parse(JSON.stringify(value)), count: 1 });
      } else group.count++;
    }
    const out = [...groups.values()];
    out.sort((a, b) => compare(a.value, b.value));
    return out;
  }

  /**
   * The `k` matches nearest to `vector` by `field` (an array of numbers of
   * the vector's length): `[{ distance, row }]`, nearest first, by
   * `distance` — `'cosine'` (the default), `'euclidean'`, `'manhattan'`,
   * `'dot'`, or a function of two vectors. Every match is read and
   * measured as it comes, the `k` best kept (`k` at most 1000, a vector of
   * at most 4096 numbers): a scan that holds `k` rows, never every match.
   */
  async nearest(field, vector, k, { distance = 'cosine' } = {}) {
    if (typeof field !== 'string' || field.length === 0) throw new ArgumentError('nearest() takes a field name');
    if (!isVector(vector) || vector.length > MAX_VECTOR) {
      throw new ArgumentError(`nearest() takes a vector: an array of 1 to ${MAX_VECTOR} finite numbers`);
    }
    if (count('nearest', k) > MAX_NEAREST) throw new ArgumentError(`nearest() takes k of at most ${MAX_NEAREST}`);
    const metric = typeof distance === 'function' ? distance : DISTANCES[distance];
    if (typeof metric !== 'function') {
      throw new ArgumentError("nearest(): distance is 'cosine', 'euclidean', 'manhattan', 'dot' or a function");
    }
    // The records themselves: a catalog row (a covered projection) holds no vector.
    const whole = this.#clone();
    whole.#projection = null;
    const best = new Nearest(field, vector, metric, k);
    await whole.#matching(true, Infinity, best);
    const out = [];
    for (let i = 0; i < best.rows.length; i++) {
      const { distance: rowDistance, row } = best.rows[i];
      out.push({ distance: rowDistance, row: this.#copied(row) });
    }
    return out;
  }

  #key(field, isDescending) {
    if (typeof field !== 'string' || field.length === 0) throw new ArgumentError('order() takes a field name');
    const copy = this.#clone();
    copy.#order.push({ field, desc: isDescending });
    return copy;
  }

  order(field) {
    return this.#key(field, false);
  }

  desc(field) {
    return this.#key(field, true);
  }

  limit(limit) {
    const copy = this.#clone();
    copy.#limit = count('limit', limit);
    return copy;
  }

  offset(offset) {
    const copy = this.#clone();
    copy.#offset = count('offset', offset);
    return copy;
  }

  /** A predicate over the loaded row — the query reaches the record, this reaches the code. */
  filter(fn) {
    if (typeof fn !== 'function') throw new ArgumentError('filter() takes a function');
    const copy = this.#clone();
    copy.#filter = fn;
    return copy;
  }

  /** The fields each row carries (plus `sid`); a dotted field comes back under its dotted name. */
  projection(fields) {
    if (!Array.isArray(fields)) throw new ArgumentError('projection() takes an array of field names');
    // The fields kept dense: a hole of the caller's list is skipped, as the `every` this check replaced skipped it.
    const names = [];
    for (let i = 0; i < fields.length; i++) {
      if (!(i in fields)) continue;
      if (typeof fields[i] !== 'string' || fields[i] === '__proto__') {
        throw new ArgumentError('projection() takes an array of field names');
      }
      names.push(fields[i]);
    }
    const copy = this.#clone();
    copy.#projection = names;
    return copy;
  }

  /** Whether `doc` — a record's data, with or without `sid` — matches the cursor's query (the filter aside). */
  matches(doc) {
    if (!isObject(doc)) throw new ArgumentError('matches() takes an object');
    return this.#predicate(doc);
  }

  /**
   * The declared references (`refs`) of `fields` resolved on every row: the
   * record the field names, as `{ sid, ...data }` (null when it is not there),
   * or an array of them where the reference is to many — one read of the
   * targets per field per page. A field that is no declared reference is a TypeError.
   */
  populate(fields) {
    let isValid = Array.isArray(fields) && fields.length > 0;
    for (let i = 0; isValid && i < fields.length; i++) isValid = typeof fields[i] === 'string';
    if (!isValid) throw new ArgumentError('populate() takes an array of field names');
    const def = this.#source.definition?.(this.#entity) ?? null;
    for (let i = 0; i < fields.length; i++) {
      if (def === null || def.refs === null || !Object.hasOwn(def.refs, fields[i])) {
        throw new ArgumentError(`populate(): ${fields[i]} is not a declared reference of ${this.#entity} (refs)`);
      }
    }
    const copy = this.#clone();
    copy.#populate = fields;
    return copy;
  }

  // The rows' references laid in: the sids every populated field names on the
  // page, read once per field, each replaced by the record (or null).
  async #populated(rows) {
    const refs = this.#source.definition(this.#entity).refs;
    for (let fieldIndex = 0; fieldIndex < this.#populate.length; fieldIndex++) {
      const field = this.#populate[fieldIndex];
      const { many, entity } = refs[field];
      const sids = [];
      const seen = new Set();
      const want = (value) => {
        if (typeof value !== 'string' || seen.has(value)) return;
        seen.add(value);
        sids.push(value);
      };
      for (let i = 0; i < rows.length; i++) {
        const value = rows[i][field];
        if (many && Array.isArray(value)) {
          for (let k = 0; k < value.length; k++) want(value[k]);
        } else want(value);
      }
      const found = await this.#source.loadMany(sids);
      // The record the sid names — of the declared collection; another collection's record is not it, nor a sealed
      // one where the cursor leaves them out.
      const record = (value) => {
        if (typeof value !== 'string' || this.#hides(value)) return null;
        const data = found.get(value) ?? null;
        return data === null || data.$type !== entity ? null : { ...data, sid: value };
      };
      for (let i = 0; i < rows.length; i++) {
        const value = rows[i][field];
        if (!Object.hasOwn(rows[i], field)) continue;
        if (!many) rows[i][field] = record(value);
        else if (Array.isArray(value)) {
          const out = [];
          for (let k = 0; k < value.length; k++) out.push(record(value[k]));
          rows[i][field] = out;
        }
      }
    }
    return rows;
  }

  // How the cursor is answered (./plan.js): over the collection's declared indexes, once.
  #plan() {
    const definitions = this.#source.definitions?.() ?? 0;
    if (this.#planned === null || this.#plannedAt !== definitions) {
      this.#plannedAt = definitions;
      const indexes = this.#source.indexes?.(this.#entity) ?? [];
      const source = this.#source;
      const entity = this.#entity;
      const made = plan({
        query: this.#query,
        order: this.#order,
        indexes,
        indexed: source.indexed(entity),
        covered: this.#covered(true),
        wanted: this.#offset + this.#limit,
        // The catalog's counts — a tag's source, which reads its catalog at first use, may have none to give yet.
        estimate: source.estimate === undefined ? null : (candidate) => source.estimate(entity, candidate),
        cardinality:
          source.cardinality === undefined ? null : (field, values) => source.cardinality(entity, field, values),
        size: source.live === undefined ? null : () => source.live(entity),
      });
      // A filter reads the record and decides for itself: nothing the index decided is final.
      if (this.#filter !== null) made.residual = true;
      this.#planned = made;
      const { otel } = source;
      if (otel?.enabled) otel.recordQueryPlan(made.scan);
      // Told to whoever advises on indexes (@alexify/syncom/inspect indexAdvisor).
      this.#source.planned?.(this.#entity, made);
    }
    return this.#planned;
  }

  /**
   * How the cursor is answered: `{ scan, index, prefix, range, desc,
   * sortedByIndex, covered, residual, sealed }` — the index chosen (its fields) and
   * how it is entered (an equality prefix, a range on the field after),
   * whether the rows come sorted by it (a window is then read as far as
   * `offset + limit`), whether only the catalog is read, whether the
   * predicate still runs, how many sealed records are read whole beside the
   * plan. A copy: edit it as you like.
   */
  explain() {
    const made = this.#plan();
    const sealed = this.#sealed().length;
    return JSON.parse(JSON.stringify({ ...made, index: made.index === null ? null : made.index.slice(), sealed }));
  }

  // The cache key of this cursor's result: what it reads and how — the sealed records in or out too; null with a
  // filter (a function has no name) or without a cache (a tag's source).
  #cacheKey() {
    if (this.#cache === null || this.#filter !== null) return null;
    // The definitions ride in the key: a result read under other indexes is another result. The cursor never
    // changes, so the key is built once — again only under other definitions.
    const definitions = this.#source.definitions?.() ?? 0;
    if (this.#cacheKeyText !== null && this.#cacheKeyAt === definitions) return this.#cacheKeyText;
    const window = [this.#limit === Infinity ? null : this.#limit, this.#offset, this.#after];
    this.#cacheKeyAt = definitions;
    this.#cacheKeyText = keyOf([
      this.#entity,
      this.#query,
      this.#order,
      window,
      this.#projection,
      this.#populate,
      definitions,
      this.#withSealed,
    ]);
    return this.#cacheKeyText;
  }

  // Whether the rows come in the text index's order: a `$text` query without an order of its own.
  #ranked() {
    return this.#order.length === 0 && this.#query.$text !== undefined;
  }

  // The sealed records of the collection, where the source knows them (a tag's source does not) and the cursor
  // reads them (`sealed`): read whole.
  #sealed() {
    if (!this.#withSealed || this.#ranked() || typeof this.#source.sealed !== 'function') return EMPTY;
    return this.#source.sealed(this.#entity);
  }

  // The sealed records a cursor made through the seam leaves out: a Set where the collection holds any, else null
  // (a lookup per candidate only where there is something to hide).
  #hidden() {
    if (this.#withSealed || typeof this.#source.sealed !== 'function') return null;
    const sealed = this.#source.sealed(this.#entity);
    return sealed.length === 0 ? null : new Set(sealed);
  }

  // Whether `sid` is a sealed record this cursor leaves out (the seam's default): the catalog's row says.
  #hides(sid) {
    return !this.#withSealed && this.#source.row(sid)?.encrypted === true;
  }

  // Covered: everything the cursor reads — the query's fields, the order's,
  // the projection's — is in the catalog, and no filter asks for the record;
  // a sealed row, which has no fields there, is read whole even then.
  #covered(needsRows) {
    if (this.#filter !== null) return false;
    if (needsRows && this.#populate !== null) return false;
    if (needsRows && this.#projection === null) return false;
    const indexed = this.#source.indexed(this.#entity);
    if (this.#fields === null) this.#fields = fieldsOf(this.#query);
    for (const field of this.#fields) {
      if (!indexed.has(field)) return false;
    }
    for (const { field } of this.#order) {
      if (!indexed.has(field)) return false;
    }
    if (needsRows) {
      for (const field of this.#projection) if (!indexed.has(field)) return false;
    }
    return true;
  }

  // The matching rows. Without an order, a limit is reached as soon as
  // enough rows matched — `one()` on a loaded cursor reads up to the first
  // match, not the table; with one, only the best `offset + limit` are kept
  // (`sorted` says so). The candidates are pulled one at a time: a scan's
  // lazy source (entered after a page's edge where the rows come in the
  // index's order), a posting set, or the collection's list — in sid order,
  // from after the edge by sid, where an unordered cursor stops at a window.
  // The records are read CONCURRENCY at a time, in candidate order, so the
  // rows come in that order whatever the backend — and for `$text` the
  // candidate order is the index's ranking, which an unordered cursor hands
  // out as it is.
  async #matching(needsRows, limit = this.#limit, into = null) {
    // A source that reads its catalog at first use (a tag's) hands `ready`.
    if (this.#source.ready !== undefined) await this.#source.ready();
    const { candidates, sids, row, load, scan } = this.#source;
    const made = this.#plan();
    const isOrdered = needsRows && this.#order.length > 0;
    const wanted = this.#offset + limit;
    // By the plan: an index scanned in its order, the posting lists, or every record of the collection.
    const scanned = made.scan === 'index' ? scan(this.#entity, made, made.sortedByIndex ? this.#after : null) : null;
    // The collection's sealed records, where there are any: no index knows them, so they join the candidates
    // and are read whole at the key holder while the plain rows are answered as before — a posting list decides
    // nothing of them. Where the rows come sorted by the index they are read once and merged in as the rows come
    // (`merged`); elsewhere they join the candidates and a TopK or a sort after places them.
    const sealed = this.#sealed();
    const hasSealed = sealed.length > 0;
    const sealedSet = hasSealed ? new Set(sealed) : null;
    // Sorted by the index already (a key that holds arrays is not): enough rows is the window, read as
    // far as it and no further.
    const isByIndex = needsRows && scanned !== null && scanned.sorted && made.sortedByIndex;
    const merged = isByIndex && hasSealed;
    const enough = needsRows && (!isOrdered || isByIndex) ? wanted : Infinity;
    const isWindowed = enough !== Infinity && !isByIndex && !this.#ranked();
    let next = null;
    let isBySid = false;
    if (scanned !== null && !isWindowed && (!hasSealed || merged)) next = scanned.next;
    else {
      let found =
        scanned !== null ? drained(scanned.next) : (candidates(this.#entity, this.#query) ?? sids(this.#entity));
      if (hasSealed) found = withSealed(found, sealed);
      // An unordered cursor that stops at enough rows reads its candidates in sid order — the result's
      // order without keys — so what it stops at is the window a run of every candidate would give: a
      // scan's sids come in key order and a posting set in none, both are sorted by sid first; the
      // collection's list is in sid order already.
      if (isWindowed && (scanned !== null || !Array.isArray(found) || hasSealed)) {
        found = [...found];
        found.sort();
      }
      isBySid = isWindowed && !isOrdered;
      // After a page's edge, by sid: the first sid above it.
      const start = isBySid && this.#after !== null ? aboveSid(found, this.#after.sid) : 0;
      next = pullOf(found, start);
    }
    // The indexed equalities the index did not decide: their posting lists, tested before a record is read.
    let narrowed = null;
    if (scanned !== null && made.narrow.length > 0) {
      narrowed = [];
      for (let i = 0; i < made.narrow.length; i++) {
        const set = this.#source.posting(this.#entity, made.narrow[i].field, made.narrow[i].values);
        if (set.size === 0) return { rows: [], sorted: true };
        narrowed.push(set);
      }
    }
    // The sealed records a cursor through the seam leaves out: never read, whatever lists them.
    const hidden = this.#hidden();
    const admits = (id) => {
      // A sealed row is keyed under nothing in every sorted index: where the merge lays the sealed records, the
      // scan's copy of one is not read again.
      if (merged && sealedSet.has(id)) return false;
      if (hidden !== null && hidden.has(id)) return false;
      if (narrowed === null || sealedSet?.has(id) === true) return true;
      for (let i = 0; i < narrowed.length; i++) {
        if (!narrowed[i].has(id)) return false;
      }
      return true;
    };
    // The rows go into the sink given (`nearest()`'s), else a TopK where one page of an order no index serves is
    // wanted, else every row.
    const sink =
      into ??
      (isOrdered && !isByIndex && wanted !== Infinity ? new TopK(compareFully(this.#order), wanted) : new Every());
    // From after the edge of the page before, where there is one (the scan or the sid seek took it already where
    // the rows come in the result's order; the check stays for a TopK).
    const edge = this.#after === null ? null : this.#edge();
    const byOrder = edge === null && !merged ? null : compareFully(this.#order);
    const admitted = (candidate) =>
      this.#predicate(candidate) &&
      (this.#filter === null || this.#filter(candidate)) &&
      (edge === null || byOrder(candidate, edge) > 0);
    // Merged: the sealed records read once (one read of the engine), matched and sorted as the result is; each is
    // laid before the first plain row it precedes as the rows come from the index, the rest after the last — so the
    // window is read and no more, and the sealed records alone besides.
    let sealedRows = null;
    let laid = 0;
    if (merged) {
      sealedRows = [];
      const found = await this.#source.loadMany(sealed);
      for (let i = 0; i < sealed.length; i++) {
        const record = found.get(sealed[i]) ?? null;
        if (record === null) continue;
        const candidate = rowOf(sealed[i], record, this.#localIdOf(sealed[i]));
        if (admitted(candidate)) sealedRows.push(candidate);
      }
      sealedRows.sort(byOrder);
    }
    const take = (candidate) => {
      if (!admitted(candidate)) return;
      if (sealedRows !== null) {
        while (laid < sealedRows.length && sink.size < enough && byOrder(sealedRows[laid], candidate) <= 0) {
          sink.push(sealedRows[laid++]);
        }
        if (sink.size >= enough) return;
      }
      sink.push(candidate);
    };
    const isInOrder = sink instanceof TopK || isByIndex || isBySid;
    // What a run answers: the sink's rows, the sealed rows not laid yet after them while the window has room.
    const answer = () => {
      if (sealedRows !== null) {
        while (laid < sealedRows.length && sink.size < enough) sink.push(sealedRows[laid++]);
      }
      return { rows: sink.rows, sorted: isInOrder };
    };
    if (this.#covered(needsRows)) {
      for (let id = next(); id !== null && sink.size < enough; id = next()) {
        if (!admits(id)) continue;
        const indexed = row(id);
        if (indexed === null) continue;
        if (indexed.encrypted) {
          // A sealed row has no fields: the record itself, as the key here opens it — none where it does not.
          if (sealedSet === null) continue;
          const record = await load(id);
          if (record !== null) take(rowOf(id, record, this.#localIdOf(id)));
          continue;
        }
        take(rowOf(id, indexed.fields, this.#localIdOf(id)));
      }
      return answer();
    }
    // A batch is as wide as what is still wanted, CONCURRENCY at most: a
    // `one()` reads one record at a time and stops at the first match, a
    // scan reads sixteen.
    const batch = [];
    const read = async () => {
      const pending = [];
      for (let i = 0; i < batch.length; i++) pending.push(load(batch[i]));
      const records = await Promise.all(pending);
      for (let i = 0; i < batch.length; i++) {
        if (records[i] !== null) take(rowOf(batch[i], records[i], this.#localIdOf(batch[i])));
      }
      batch.length = 0;
    };
    for (let id = next(); id !== null && sink.size < enough; id = next()) {
      if (!admits(id)) continue;
      batch.push(id);
      if (batch.length >= Math.min(CONCURRENCY, Math.max(1, enough - sink.size))) await read();
    }
    if (batch.length > 0 && sink.size < enough) await read();
    return answer();
  }

  // The record's storage `_id`, from its catalog row: undefined where the engine keeps none (src/engine.js).
  #localIdOf(sid) {
    return this.#source.row?.(sid)?._id;
  }

  #project(row) {
    if (this.#projection === null) return row;
    const projected = { sid: row.sid };
    if (row._id !== undefined) projected._id = row._id;
    for (const field of this.#projection) projected[field] = valueOf(row, field);
    return projected;
  }

  // What leaves of one row: a copy (JSON, like everything that crosses the storage's boundary), projected. A
  // projection is an object of its own, built field by field — only a value that is an object needs a copy of its
  // own, and a field that is not there is left out, as a JSON copy would leave it. The whole row through JSON and
  // back was nine tenths of a covered select, and one field more on every row (its `_id`) a seventh of that.
  #copied(row) {
    if (this.#projection === null) return JSON.parse(JSON.stringify(row));
    const projected = { sid: row.sid };
    if (row._id !== undefined) projected._id = row._id;
    for (const field of this.#projection) {
      const value = valueOf(row, field);
      if (value === undefined) continue;
      projected[field] = typeof value === 'object' && value !== null ? JSON.parse(JSON.stringify(value)) : value;
    }
    return projected;
  }

  // The rows from the top of the result, in its one order — the keys then
  // the sid; a `$text` query without keys in the index's ranking — as many
  // as the window asks (`offset + limit`), raw: what a run of the cursor is.
  async #top(limit = this.#limit) {
    const { rows, sorted } = await this.#matching(true, limit);
    if (!sorted && !this.#ranked()) rows.sort(compareFully(this.#order));
    const wanted = this.#offset + limit;
    return sorted || rows.length <= wanted ? rows : rows.slice(0, wanted);
  }

  // What leaves: copies (JSON, like everything that crosses the storage's
  // boundary — the rows were read raw from the cache, and a caller that
  // edits a row must not be editing the cache), projected, populated.
  async #deliver(rows) {
    const out = [];
    for (let i = 0; i < rows.length; i++) out.push(this.#copied(rows[i]));
    return this.#populate === null ? out : this.#populated(out);
  }

  /** The rows, as copies: from the cache where the catalog has not moved since the key was read, else a run. */
  fetch() {
    return this.#fetch(this.#limit);
  }

  // `limit` is the call's own: `one()` asks for one row without leaving a
  // limit on the cursor for the next `fetch()` — and without the cache.
  async #fetch(limit) {
    const key = limit === this.#limit ? this.#cacheKey() : null;
    if (key !== null) {
      const kept = this.#cache.rows(key, this.#source.generation(this.#entity));
      const { otel } = this.#source;
      if (otel?.enabled) otel.recordQueryCache(kept === null ? 'miss' : 'hit');
      if (kept !== null) return this.#deliver(kept.slice(this.#offset));
    }
    const generation = key === null ? 0 : this.#source.generation(this.#entity);
    const top = await this.#top(limit);
    if (key !== null) this.#cache.keep(key, generation, top);
    return this.#deliver(top.slice(this.#offset));
  }

  /**
   * How many records match. A sorted index entered by a prefix or a range,
   * with every conjunct decided by it and no filter, answers from its
   * entries alone — no plain record is read; the collection's sealed records,
   * which no index saw, are read whole and tested one by one.
   */
  async count() {
    if (this.#source.ready !== undefined) await this.#source.ready();
    const made = this.#plan();
    const isDecided = made.scan === 'index' && !made.residual && made.narrow.length === 0 && this.#filter === null;
    if (isDecided && (made.prefix.length > 0 || made.range !== null)) {
      const scanned = this.#source.scan(this.#entity, made, null);
      if (scanned.sorted) return scanned.estimate + (await this.#sealedMatches());
    }
    return (await this.#matching(false)).rows.length;
  }

  // How many of the collection's sealed records match: each read whole at the key holder (none elsewhere).
  async #sealedMatches() {
    const sealed = this.#sealed();
    let matched = 0;
    for (let i = 0; i < sealed.length; i++) {
      const record = await this.#source.load(sealed[i]);
      if (record !== null && this.#predicate(rowOf(sealed[i], record, this.#localIdOf(sealed[i])))) matched++;
    }
    return matched;
  }

  // The sids the cursor matches now, in its order and window — what a write
  // by query runs over: the rows read once, offset and limit applied.
  async #sids() {
    // The sids alone: each record is read again inside the transaction, so where the query and the order are the
    // catalog's the run is covered and reads no record.
    const bare = this.#clone();
    bare.#projection = [];
    bare.#populate = null;
    const top = await bare.#top();
    const sids = [];
    for (let i = this.#offset; i < top.length; i++) sids.push(top[i].sid);
    return sids;
  }

  // A write over every record the cursor matches, as ONE transaction: the
  // matches are taken when it starts, and each is matched AGAIN inside the
  // queue, over the record as it reads there, before it is written as
  // `write(tx, sid)` says — a record gone or no longer a match meanwhile is
  // skipped (`written` counts the rest). A view at a tag reads alone.
  async #write(method, options, write) {
    const { transact } = this.#source;
    if (typeof transact !== 'function') throw new ArgumentError(`${method}(): a cursor at a tag is read-only`);
    const sids = await this.#sids();
    if (sids.length > MAX_BATCH) {
      throw new ArgumentError(
        `${method}(): ${sids.length} matches, at most ${MAX_BATCH} in one transaction — narrow the query or limit() the cursor`,
      );
    }
    let written = 0;
    await transact(
      async (tx) => {
        for (let i = 0; i < sids.length; i++) {
          const view = await tx.get(sids[i]);
          if (view === null) continue;
          const candidate = rowOf(sids[i], view, this.#localIdOf(sids[i]));
          if (!this.#predicate(candidate) || (this.#filter !== null && !this.#filter(candidate))) continue;
          await write(tx, sids[i]);
          written++;
        }
      },
      {
        actor: options.actor,
        message: options.message,
        source: options.source,
        retries: options.retries,
        retryFor: options.retryFor,
      },
    );
    return { matched: sids.length, written };
  }

  /** Every match updated — fields, or the operators — as one transaction: `{ matched, written }`. */
  update(delta, options = {}) {
    return this.#write('update', options, (tx, id) => tx.update(id, delta, { actor: options.actor }));
  }

  /** Every match changed by `fn` (see `modify()`), as one transaction: `{ matched, written }`. */
  modify(fn, options = {}) {
    if (typeof fn !== 'function') return Promise.reject(new ArgumentError('modify() takes a function'));
    return this.#write('modify', options, (tx, id) => tx.modify(id, fn, { actor: options.actor }));
  }

  /** Every match deleted, as one transaction: `{ matched, written }`; `data` rides on each tombstone. */
  delete(options = {}) {
    const { actor, data } = options;
    return this.#write('delete', options, (tx, id) => tx.delete(id, data === undefined ? { actor } : { actor, data }));
  }

  async one() {
    const rows = await this.#fetch(Math.min(this.#limit, 1));
    return rows.length === 0 ? null : rows[0];
  }

  // What a live run (./live.js) of this cursor is made of: how a record
  // reads as a row (the catalog's row where covered, the record otherwise),
  // whether it matches, where it sorts, the window, a run, the delivery.
  #spec(needsRows, onRows) {
    const covered = this.#covered(needsRows);
    const { row, load } = this.#source;
    const read = covered
      ? (id) => {
          const indexed = row(id);
          return indexed === null || indexed.encrypted ? null : rowOf(id, indexed.fields, this.#localIdOf(id));
        }
      : async (id) => {
          if (this.#hides(id)) return null;
          const data = await load(id);
          return data === null ? null : rowOf(id, data, this.#localIdOf(id));
        };
    return {
      entity: this.#entity,
      wanted: this.#offset + this.#limit,
      offset: this.#offset,
      compare: compareFully(this.#order),
      covered,
      textual: this.#ranked(),
      rowOf: read,
      matches: (candidate) => this.#predicate(candidate) && (this.#filter === null || this.#filter(candidate)),
      // The object a row was built from: the one the record reads as, held until it changes.
      identityOf: (candidate) => candidate[ROW_VIEW] ?? candidate,
      project: (candidate) => this.#project(candidate),
      // A count is of every match: the window does not apply to it.
      top: () => this.#top(needsRows ? this.#limit : Infinity),
      deliver: (rows) => this.#deliver(rows),
      // One row's copy, where nothing is populated: what a live run hands out again while the row stays.
      deliverOne: this.#populate === null ? (candidate) => this.#copied(candidate) : null,
      onRows,
    };
  }

  // A live run of this cursor, or of its count: the one the cache keeps for the key — shared by every
  // `watch()` of the key — or this call's own where the cursor has no key.
  #live(listener, onError, mode) {
    if (typeof listener !== 'function') {
      throw new ArgumentError(`${mode === 'count' ? 'watchCount' : 'watch'}() takes a listener`);
    }
    const key = this.#cacheKey();
    if (key === null) {
      const live = new Live(
        this.#source,
        this.#spec(mode === 'rows', () => {}),
        mode,
      );
      return live.subscribe(listener, onError);
    }
    const cacheKey = mode === 'count' ? `${key}#count` : key;
    const live = this.#cache.live(cacheKey, (entry) => {
      // The run's rows are the key's result for as long as it runs, as of now.
      const onRows = (rows) => {
        entry.rows = rows;
        entry.generation = this.#source.generation(this.#entity);
      };
      return new Live(this.#source, this.#spec(mode === 'rows', mode === 'rows' ? onRows : () => {}), mode, () =>
        this.#cache.release(cacheKey),
      );
    });
    return live.subscribe(listener, onError);
  }

  /**
   * Calls `listener(rows)` now and whenever the rows change — kept as the
   * collection changes, without running the cursor again: the record that
   * changed is read once, matched and placed (a full window that lost a row
   * runs the cursor again, as does a `$text` query); emits only when a sid
   * came, went or moved, or a row reads as another. Every `watch()` of one
   * query (the same entity, query, order, window, projection) shares one
   * run. Returns the stop function. A failure goes to `onError`, or to the logger.
   */
  watch(listener, { onError = null } = {}) {
    return this.#live(listener, onError, 'rows');
  }

  /**
   * Calls `listener(count)` now and whenever the number of matches moves —
   * the matching sids kept, one in or out per change, never counted again.
   * Returns the stop function.
   */
  watchCount(listener, { onError = null } = {}) {
    return this.#live(listener, onError, 'count');
  }

  /**
   * The rows `fetch()` would give — the window applied — read lazily, `batch`
   * at a time by keyset (each page after the last row of the one before,
   * sought in the index or by sid), so a result of any size is walked in
   * bounded memory where the order is the index's or there is none; an order
   * no index sorts, or a `$text` query without one, is one run handed out in
   * batches. `for await (const row of cursor)` is this.
   */
  async *stream({ batch = 100 } = {}) {
    const size = count('stream', batch);
    if (size === 0) throw new ArgumentError('stream() takes a batch of one or more');
    // A `$text` query without an order has no edge; an order no index sorts would cost a run of the result a page:
    // one run, handed out `batch` at a time (an unordered cursor pages by sid; `indexAdvisor` names the key).
    if (this.#ranked() || (this.#order.length > 0 && !this.#plan().sortedByIndex)) {
      const rows = await this.fetch();
      for (let i = 0; i < rows.length; i++) yield rows[i];
      return;
    }
    let remaining = this.#limit;
    let cursor = this.limit(Math.min(size, remaining));
    for (;;) {
      const { rows, next } = await cursor.page();
      for (let i = 0; i < rows.length; i++) yield rows[i];
      remaining -= rows.length;
      if (next === null || remaining <= 0) return;
      cursor = cursor.after(next).limit(Math.min(size, remaining));
    }
  }

  [Symbol.asyncIterator]() {
    return this.stream();
  }
}

module.exports = { MAX_REGEX, compileQuery, fieldsOf, compareRows, Cursor };
