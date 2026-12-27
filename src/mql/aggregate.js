'use strict';

// MongoDB's aggregation pipeline over a collection (@alexify/syncom/mql). `planOf` hands the cursor what it can
// answer from the catalog — a leading `$match` (its filter, `filter.js`), then a `$sort`, a `$skip` and a `$limit`
// right after it — and `runStages` runs the rest in memory over the rows the cursor streams: `$match`, `$project`,
// `$addFields`/`$set`, `$unset`, `$group` (`$sum`, `$avg`, `$min`, `$max`, `$first`, `$last`, `$push`, `$addToSet`,
// `$count`), `$sort`, `$skip`, `$limit`, `$count`, `$unwind`, the expressions `expressions.js` evaluates. A stage
// that holds rows — `$group`'s groups and the values its `$push`/`$addToSet` keep, a `$sort` (all its rows, or as
// many as the `$limit` after it, the worst of them on top of a heap) — holds MAX_STAGE_ROWS of them at most, a value
// a stage makes MAX_TEXT letters, a pipeline MAX_STAGES stages and hands out MAX_ROWS_OUT rows: `ALX_ERR_STAGE_LIMIT`
// past a bound of the rows or the letters, an ArgumentError past the stages and for any stage /mql does not run — each
// bound lowered by the database's `mql.limits`. Requires filter.js, base.js, expressions.js, sorted.js and errors.js
// only.

const { toQuery, toSort } = require('./filter.js');
const { refuse, isPlainObject, isName, isDotted } = require('./base.js');
const {
  evaluate,
  pathValue,
  keyOf,
  projectionOf,
  checkExpression,
  boundOf,
  sizeOf,
  measured,
  tooLarge,
  REMOVE,
  MAX_TEXT,
} = require('./expressions.js');
const { compare } = require('../sorted.js');
const { SyncomError } = require('../errors.js');

/** How many rows (or groups and the values they keep) one stage holds at most. */
const MAX_STAGE_ROWS = 100_000;
/** How many stages a pipeline has at most. */
const MAX_STAGES = 100;
/** How many rows a pipeline hands out at most: an `$unwind` makes many of one (it made 10 000 of a record). */
const MAX_ROWS_OUT = 100_000;
// The bounds of a pipeline where the database lowers none (src/mql/settings.js).
const LIMITS = Object.freeze({ stageRows: MAX_STAGE_ROWS, text: MAX_TEXT, rowsOut: MAX_ROWS_OUT });
const STAGES = new Set([
  '$match',
  '$project',
  '$addFields',
  '$set',
  '$unset',
  '$group',
  '$sort',
  '$skip',
  '$limit',
  '$count',
  '$unwind',
]);
const ACCUMULATORS = new Set(['$sum', '$avg', '$min', '$max', '$first', '$last', '$push', '$addToSet', '$count']);

// A bound of the rows past: a stage's (`stageRows`), or — `stage` null — what the pipeline hands out (`rowsOut`).
const limited = (stage, max) =>
  new SyncomError(
    stage === null
      ? `aggregate(): the pipeline hands out more than ${max} rows (mql.limits.rowsOut)`
      : `aggregate(): ${stage} holds more than ${max} rows`,
    { code: 'ALX_ERR_STAGE_LIMIT', stage, max, limit: stage === null ? 'rowsOut' : 'stageRows' },
  );

// A pipeline's stage as `{ name, spec }`: one key, a stage /mql runs.
const stageOf = (stage) => {
  if (!isPlainObject(stage) || Object.keys(stage).length !== 1) throw refuse('a stage is an object of one stage');
  const name = Object.keys(stage)[0];
  if (!STAGES.has(name)) throw refuse(`aggregate(): stage ${name} is not supported`);
  return { name, spec: stage[name] };
};

const countOf = (name, value) => {
  if (!Number.isSafeInteger(value) || value < (name === '$limit' ? 1 : 0)) {
    throw refuse(`${name} takes ${name === '$limit' ? 'a positive' : 'a non-negative'} integer`);
  }
  return value;
};

/**
 * What of a pipeline the cursor answers — `{ query, sort, skip, limit, stages }`: the filter of a leading `$match`, a
 * `$sort`, `$skip` and `$limit` after it, and the stages left to run in memory, every one checked; `most` stages at
 * most (the database's `mql.limits.stages`).
 */
const planOf = (pipeline, most = MAX_STAGES) => {
  if (!Array.isArray(pipeline)) throw refuse('aggregate() takes an array of stages');
  if (pipeline.length > most) {
    throw refuse(`aggregate() takes ${most} stages at most (mql.limits.stages): ${pipeline.length} given`, {
      setting: 'stages',
    });
  }
  const stages = [];
  for (let i = 0; i < pipeline.length; i++) stages.push(stageOf(pipeline[i]));
  const out = { query: {}, sort: [], skip: 0, limit: Infinity, stages: [] };
  let at = 0;
  if (stages[at]?.name === '$match') out.query = toQuery(stages[at++].spec);
  if (stages[at]?.name === '$sort') out.sort = toSort(sortSpec(stages[at++].spec));
  if (stages[at]?.name === '$skip') out.skip = countOf('$skip', stages[at++].spec);
  if (stages[at]?.name === '$limit') out.limit = countOf('$limit', stages[at++].spec);
  for (; at < stages.length; at++) out.stages.push(checked(stages[at]));
  return out;
};

const sortSpec = (spec) => {
  if (!isPlainObject(spec) || Object.keys(spec).length === 0) throw refuse('$sort takes { field: 1 | -1 }');
  return spec;
};

// A stage checked before a row runs through it: its spec compiled where it compiles.
const checked = (stage) => {
  const { name, spec } = stage;
  if (name === '$match') return { name, spec: toQuery(spec) };
  if (name === '$sort') return { name, spec: toSort(sortSpec(spec)) };
  if (name === '$skip' || name === '$limit') return { name, spec: countOf(name, spec) };
  if (name === '$project') return { name, spec: projectionOf(spec).project };
  if (name === '$unset') return { name, spec: projectionOf(unsetSpec(spec)).project };
  if (name === '$count') return { name, spec: countName(spec) };
  if (name === '$group') return { name, spec: groupOf(spec) };
  if (name === '$unwind') return { name, spec: unwindOf(spec) };
  if (!isPlainObject(spec)) throw refuse(`${name} takes an object of fields`);
  // `$addFields` / `$set`: every field it lays is a path of names.
  for (const path of Object.keys(spec)) {
    if (!isDotted(path)) throw refuse(`${name}: ${path} is no field path`);
    checkExpression(spec[path], `${name} ${path}`);
  }
  return stage;
};

const unsetSpec = (spec) => {
  const fields = Array.isArray(spec) ? spec : [spec];
  const out = {};
  for (let i = 0; i < fields.length; i++) {
    if (!isDotted(fields[i])) throw refuse('$unset takes a field path or an array of them');
    out[fields[i]] = 0;
  }
  return out;
};

const countName = (spec) => {
  if (!isName(spec) || spec.includes('.')) throw refuse('$count takes a field name');
  return spec;
};

const groupOf = (spec) => {
  if (!isPlainObject(spec) || !Object.hasOwn(spec, '_id')) {
    throw refuse('$group takes { _id, field: { $accumulator } }');
  }
  const fields = [];
  for (const field of Object.keys(spec)) {
    if (field === '_id') continue;
    if (field.includes('.') || !isName(field)) throw refuse(`$group: ${field} is no field name`);
    const accumulator = spec[field];
    if (!isPlainObject(accumulator) || Object.keys(accumulator).length !== 1) {
      throw refuse(`$group ${field} takes { $accumulator: expression }`);
    }
    const op = Object.keys(accumulator)[0];
    if (!ACCUMULATORS.has(op)) throw refuse(`$group ${field}: accumulator ${op} is not supported`);
    fields.push({ field, op, expression: checkExpression(accumulator[op], `$group ${field}`) });
  }
  return { id: checkExpression(spec._id, '$group _id'), fields };
};

const unwindOf = (spec) => {
  const given = typeof spec === 'string' ? { path: spec } : spec;
  if (!isPlainObject(given) || typeof given.path !== 'string' || !given.path.startsWith('$') || given.path.length < 2) {
    throw refuse('$unwind takes a field path ($field) or { path, includeArrayIndex, preserveNullAndEmptyArrays }');
  }
  if (!isDotted(given.path.slice(1))) throw refuse(`$unwind: ${given.path} is no field path`);
  const index = given.includeArrayIndex;
  if (index !== undefined && !isDotted(index)) throw refuse('$unwind includeArrayIndex takes a field name');
  return { path: given.path.slice(1), index: index ?? null, isKept: given.preserveNullAndEmptyArrays === true };
};

// A copy of `doc` with `value` at a dotted path, the objects on the way copied (REMOVE takes the field out).
const withValue = (doc, path, value) => {
  const parts = path.split('.');
  const out = { ...doc };
  let at = out;
  for (let i = 0; i < parts.length - 1; i++) {
    // An own key alone: what `at` inherits is not the document's to copy.
    const held = Object.hasOwn(at, parts[i]) ? at[parts[i]] : undefined;
    at[parts[i]] = isPlainObject(held) ? { ...held } : {};
    at = at[parts[i]];
  }
  const last = parts[parts.length - 1];
  if (value === undefined || value === REMOVE) delete at[last];
  else at[last] = value;
  return out;
};

// The value at a dotted path through objects alone (what `$unwind` reads).
const objectPath = (doc, path) => {
  const parts = path.split('.');
  let at = doc;
  for (let i = 0; i < parts.length; i++) {
    if (!isPlainObject(at) || !Object.hasOwn(at, parts[i])) return undefined;
    at = at[parts[i]];
  }
  return at;
};

// A `$sort`'s keys, each path split once: `{ parts, isDescending }`.
const sortKeysOf = (keys) => {
  const out = [];
  for (let i = 0; i < keys.length; i++) {
    const { field, isDescending } = keys[i];
    out.push({ parts: field.split('.'), isDescending });
  }
  return out;
};

// A row as a `$sort` holds it: its values of the keys read once, and the place it came in — the last tie of a sort
// (equal rows keep the order they came in, as a stable sort leaves them).
const entryOf = (row, at, keys) => {
  const values = [];
  for (let i = 0; i < keys.length; i++) values.push(pathValue(row, keys[i].parts) ?? null);
  return { row, at, values };
};

const byValues = (keys) => (a, b) => {
  for (let i = 0; i < keys.length; i++) {
    const order = compare(a.values[i], b.values[i]);
    if (order !== 0) return keys[i].isDescending ? -order : order;
  }
  return a.at - b.at;
};

const swap = (heap, i, j) => {
  const held = heap[i];
  heap[i] = heap[j];
  heap[j] = held;
};

// A heap of entries, the WORST on top (`order` says which comes later): what a `$sort` before a `$limit` keeps.
const siftUp = (heap, from, order) => {
  let at = from;
  let parent = (at - 1) >> 1;
  while (at > 0 && order(heap[at], heap[parent]) > 0) {
    swap(heap, at, parent);
    at = parent;
    parent = (at - 1) >> 1;
  }
};

const siftDown = (heap, order) => {
  let at = 0;
  let worst = -1;
  while (worst !== at) {
    if (worst !== -1) {
      swap(heap, at, worst);
      at = worst;
    }
    worst = at;
    const left = 2 * at + 1;
    if (left < heap.length && order(heap[left], heap[worst]) > 0) worst = left;
    if (left + 1 < heap.length && order(heap[left + 1], heap[worst]) > 0) worst = left + 1;
  }
};

const matchStage = async function* (rows, test) {
  for await (const row of rows) if (test(row)) yield row;
};

const mapStage = async function* (rows, fn) {
  for await (const row of rows) yield fn(row);
};

const skipStage = async function* (rows, count) {
  let skipped = 0;
  for await (const row of rows) {
    if (skipped < count) skipped++;
    else yield row;
  }
};

const limitStage = async function* (rows, count) {
  if (count <= 0) return;
  let given = 0;
  for await (const row of rows) {
    yield row;
    if (++given >= count) return;
  }
};

const countStage = async function* (rows, name) {
  let count = 0;
  for await (const row of rows) if (row !== null) count++;
  if (count > 0) yield { [name]: count };
};

// `$sort`: every row held and sorted once (`limit` 0), or — a `$limit` after it — the best `limit` kept in a heap
// whose top is the worst of them, a better row taking its place in O(log limit): the same rows in the same order as
// a sort of them all, never more held than a stage may hold. (Kept sorted and cut back each time a better row came,
// a limit as large as the bound sorted its rows again at every row: 100 000 of them did not finish in three minutes.)
const sortStage = async function* (rows, given, limit, max) {
  const keys = sortKeysOf(given);
  const order = byValues(keys);
  const held = [];
  let at = 0;
  for await (const row of rows) {
    const entry = entryOf(row, at++, keys);
    if (limit === 0 || held.length < limit) {
      if (held.length >= max) throw limited('$sort', max);
      held.push(entry);
      if (limit !== 0) siftUp(held, held.length - 1, order);
    } else if (order(entry, held[0]) < 0) {
      held[0] = entry;
      siftDown(held, order);
    }
  }
  held.sort(order);
  for (let i = 0; i < held.length; i++) yield held[i].row;
};

const unwindStage = async function* (rows, spec) {
  for await (const row of rows) {
    const value = objectPath(row, spec.path);
    if (Array.isArray(value) && value.length > 0) {
      for (let i = 0; i < value.length; i++) {
        const out = withValue(row, spec.path, value[i]);
        yield spec.index === null ? out : withValue(out, spec.index, i);
      }
    } else if (value !== undefined && value !== null && !Array.isArray(value)) {
      yield spec.index === null ? row : withValue(row, spec.index, null);
    } else if (spec.isKept) {
      const out = Array.isArray(value) ? withValue(row, spec.path, REMOVE) : row;
      yield spec.index === null ? out : withValue(out, spec.index, null);
    }
  }
};

// One group's state of one accumulator, and the value it ends as.
const startOf = (op) => {
  if (op === '$sum' || op === '$count') return { value: 0 };
  if (op === '$avg') return { sum: 0, count: 0 };
  if (op === '$push') return { value: [], letters: 1 };
  if (op === '$addToSet') return { value: [], keys: new Set(), letters: 1 };
  return { value: undefined, isSet: false };
};

// A row through one accumulator: what it holds more (a value `$push`/`$addToSet` kept) is counted, and the letters of
// what it keeps held to `bound` as it grows.
const accumulate = (op, state, value, bound) => {
  if (op === '$count') state.value++;
  else if (op === '$sum') {
    if (typeof value === 'number') state.value += value;
  } else if (op === '$avg') {
    if (typeof value === 'number') {
      state.sum += value;
      state.count++;
    }
  } else if (op === '$min' || op === '$max') {
    if (value === undefined || value === null) return 0;
    const order = state.value === undefined ? 0 : compare(value, state.value);
    if (state.value === undefined || (op === '$min' ? order < 0 : order > 0)) state.value = value;
  } else if (op === '$first') {
    if (!state.isSet) {
      state.value = value ?? null;
      state.isSet = true;
    }
  } else if (op === '$last') state.value = value ?? null;
  else if (value !== undefined) return keep(op, state, value, bound);
  return 0;
};

const keep = (op, state, value, bound) => {
  if (op === '$addToSet') {
    const key = keyOf(value);
    if (state.keys.has(key)) return 0;
    state.keys.add(key);
  }
  // The array a group ends with is a value it makes: its letters held to the bound as it grows.
  state.letters += sizeOf(value, bound);
  if (state.letters > bound.text) throw tooLarge(bound);
  state.value.push(value);
  return 1;
};

const endOf = (op, state) => {
  if (op === '$avg') return state.count === 0 ? null : state.sum / state.count;
  return state.value ?? null;
};

const groupStage = async function* (rows, spec, max, bound) {
  const groups = new Map();
  let held = 0;
  for await (const row of rows) {
    const id = measured(evaluate(spec.id, row, bound), bound);
    const key = keyOf(id === undefined || id === REMOVE ? null : id);
    let group = groups.get(key);
    if (group === undefined) {
      if (++held > max) throw limited('$group', max);
      const states = [];
      for (let i = 0; i < spec.fields.length; i++) states.push(startOf(spec.fields[i].op));
      group = { id: id === undefined || id === REMOVE ? null : id, states };
      groups.set(key, group);
    }
    for (let i = 0; i < spec.fields.length; i++) {
      const { op, expression } = spec.fields[i];
      const value = op === '$count' ? undefined : evaluate(expression, row, bound);
      held += accumulate(op, group.states[i], value === REMOVE ? undefined : value, bound);
      if (held > max) throw limited('$group', max);
    }
  }
  for (const group of groups.values()) {
    const out = { _id: group.id };
    for (let i = 0; i < spec.fields.length; i++) out[spec.fields[i].field] = endOf(spec.fields[i].op, group.states[i]);
    yield out;
  }
};

// `$addFields` / `$set`: every field's expression over the row as it came, laid on a copy — each held to `bound`.
const addFields = (spec, bound) => (row) => {
  let out = row;
  for (const path of Object.keys(spec)) out = withValue(out, path, measured(evaluate(spec[path], row, bound), bound));
  return out;
};

// The rows a pipeline hands out, `max` at most.
const handOut = async function* (rows, max) {
  let given = 0;
  for await (const row of rows) {
    if (++given > max) throw limited(null, max);
    yield row;
  }
};

/**
 * The stages `planOf` left, run in memory over `rows` (an async iterable): an async iterable of what comes out.
 * `predicateOf(query)` is the row test of a `$match` (the collection's cursor, src/query/cursor.js `matches`);
 * `limits` the database's `mql.limits` of a pipeline: `{ stageRows, text, rowsOut }` — the rows a stage that holds
 * rows may hold, the letters of a value a stage makes, the rows handed out.
 */
const runStages = (rows, stages, predicateOf, limits = LIMITS) => {
  const max = limits.stageRows;
  // One map of the sizes measured a run: a value one stage made is measured once, whatever names it after.
  const sizes = new WeakMap();
  let out = rows;
  for (let i = 0; i < stages.length; i++) {
    const { name, spec } = stages[i];
    const bound = boundOf(name, limits.text, sizes);
    if (name === '$match') {
      if (Object.hasOwn(spec, '$text')) throw refuse('$text is a first $match stage’s alone');
      out = matchStage(out, predicateOf(spec));
    } else if (name === '$project' || name === '$unset') {
      out = spec === null ? out : mapStage(out, (row) => spec(row, bound));
    } else if (name === '$addFields' || name === '$set') out = mapStage(out, addFields(spec, bound));
    else if (name === '$group') out = groupStage(out, spec, max, bound);
    else if (name === '$sort') {
      out = sortStage(out, spec, stages[i + 1]?.name === '$limit' ? stages[i + 1].spec : 0, max);
    } else if (name === '$skip') out = skipStage(out, spec);
    else if (name === '$limit') out = limitStage(out, spec);
    else if (name === '$count') out = countStage(out, spec);
    else out = unwindStage(out, spec);
  }
  return handOut(out, limits.rowsOut);
};

module.exports = { MAX_STAGE_ROWS, MAX_STAGES, MAX_ROWS_OUT, limited, planOf, runStages };
