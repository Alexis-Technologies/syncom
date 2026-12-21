'use strict';

// What @alexify/syncom/mql reads, and how a record reads as a document: `{ _id, sid, ...data }` — `_id` the storage's
// own id of the record, from its catalog row or, where it has landed in no write set yet (the deferred window), from
// the landing a flush makes (`landed`, once a call; never on a follower, whose records came landed), `sid` the
// record's, the collection's `$type` left out. `findOf` makes a FindCursor over the collection's cursor — its filter
// translated, sorted, windowed, projected in memory (the top-level fields of an inclusion handed to the cursor's
// projection, so a covered query reads the catalog alone), read `BATCH` rows a page; `aggregateOf` an
// AggregationCursor over the cursor of a pipeline's first stages and the rest run in memory, each held to the
// database's bounds (src/mql/settings.js) — the cursor's own `$sort` too where the database lowers the rows a stage
// holds. A call's options are checked here (`optionsOf`): the ones that change nothing are left (`maxTimeMS` among
// them: taken, not applied), the ones that mean what syncom has not refused. Requires filter.js, base.js,
// expressions.js, aggregate.js, settings.js and cursor.js only.

const { toQuery, toSort } = require('./filter.js');
const { refuse, isPlainObject } = require('./base.js');
const { projectionOf } = require('./expressions.js');
const { MAX_STAGE_ROWS, limited, planOf, runStages } = require('./aggregate.js');
const { checkPatterns } = require('./settings.js');
const { FindCursor, AggregationCursor } = require('./cursor.js');

// How many rows a cursor reads at once from the collection's.
const BATCH = 100;
// The options the driver's calls take that change nothing here — left as they are.
const IGNORED = new Set([
  'comment',
  'batchSize',
  'maxTimeMS',
  'maxAwaitTimeMS',
  'timeoutMS',
  'hint',
  'allowDiskUse',
  'noCursorTimeout',
  'allowPartialResults',
  'readPreference',
  'readConcern',
  'writeConcern',
]);
// What a syncom write carries through (src/database.js transact).
const WRITE_OPTIONS = new Set(['actor', 'message', 'retries', 'retryFor']);
// What the driver's calls take that has no meaning here, and why.
const REFUSED = Object.freeze({
  session: "a session: a transaction is the database's transact()",
  collation: 'a collation: values compare as syncom sorts them',
  arrayFilters: 'arrayFilters: positional updates are not supported',
  let: 'let: variables are not supported',
  bypassDocumentValidation: "bypassDocumentValidation: a collection's validator always runs",
});
const FIND_OPTIONS = ['sort', 'skip', 'limit', 'projection'];

/** A call's options checked: the keys `allowed` names, syncom's, the ones that change nothing; the rest refused. */
const optionsOf = (method, given, allowed) => {
  if (given === undefined || given === null) return {};
  if (!isPlainObject(given)) throw refuse(`${method}() takes an object of options`);
  for (const key of Object.keys(given)) {
    if (allowed.includes(key) || WRITE_OPTIONS.has(key) || IGNORED.has(key)) continue;
    if (Object.hasOwn(REFUSED, key)) throw refuse(`${method}(): ${REFUSED[key]}`);
    throw refuse(`${method}(): unknown option ${key}`);
  }
  return given;
};

/** A row of the collection's cursor as a document: `{ _id, sid, ...data }`, the collection's `$type` left out. */
const documentFrom = (row) => {
  const out = { _id: row._id ?? null, sid: row.sid };
  for (const key of Object.keys(row)) {
    if (key !== '_id' && key !== 'sid' && key !== '$type') out[key] = row[key];
  }
  return out;
};

/** A record as the cursor matches it (src/query/cursor.js rowOf): its reading, then `sid`, then `_id`. */
const rowFor = (sid, view, localId) => {
  const row = { ...view, sid };
  if (localId !== undefined && localId !== null) row._id = localId;
  return row;
};

/** The `_id`s of the records of `sids`, landed: the deferred window flushed once where one has none yet. */
const landed = async (storage, sids) => {
  let isFlushed = false;
  const out = [];
  for (let i = 0; i < sids.length; i++) {
    let localId = storage.localIdOf(sids[i]);
    if (localId === undefined && !isFlushed && !storage.readOnly) {
      await storage.flush();
      isFlushed = true;
      localId = storage.localIdOf(sids[i]);
    }
    out.push(localId ?? null);
  }
  return out;
};

/**
 * The test of an array's element against a condition of MongoDB's (`$pull`'s, a projection's `$elemMatch`): an
 * `$elemMatch` of the collection's cursor.
 */
const matcherOf = (collection) => (condition) => {
  const element = condition instanceof RegExp ? { $regex: condition } : condition;
  const cursor = collection.select(toQuery({ element: { $elemMatch: element } }));
  return (value) => cursor.matches({ element: [value] });
};

/** The collection's cursor over a query of syncom's, ordered by `sort` (`[{ field, isDescending }]`). */
const selectOf = (collection, query, sort) => {
  let cursor = collection.select(query);
  for (let i = 0; i < sort.length; i++) {
    cursor = sort[i].isDescending ? cursor.desc(sort[i].field) : cursor.order(sort[i].field);
  }
  return cursor;
};

// The documents of a read — `{ query, sort, skip, limit, project, fields }`, syncom's already — as `{ open, all }`:
// an async iterable of them, and all of them at once.
const documentsOf = (collection, storage, read) => {
  let cursor = selectOf(collection, read.query, read.sort);
  if (read.skip > 0) cursor = cursor.offset(read.skip);
  if (read.limit !== Infinity) cursor = cursor.limit(read.limit);
  if (read.fields !== null) cursor = cursor.projection(read.fields);
  const shaped = async (rows) => {
    const missing = [];
    for (let i = 0; i < rows.length; i++) if (rows[i]._id === undefined) missing.push(rows[i].sid);
    const ids = missing.length === 0 ? missing : await landed(storage, missing);
    const out = [];
    let at = 0;
    for (let i = 0; i < rows.length; i++) {
      const doc = documentFrom(rows[i]._id === undefined ? { ...rows[i], _id: ids[at++] } : rows[i]);
      out.push(read.project === null ? doc : read.project(doc));
    }
    return out;
  };
  const open = async function* () {
    let page = [];
    for await (const row of cursor.stream({ batch: BATCH })) {
      page.push(row);
      if (page.length < BATCH) continue;
      const docs = await shaped(page);
      for (let i = 0; i < docs.length; i++) yield docs[i];
      page = [];
    }
    const docs = await shaped(page);
    for (let i = 0; i < docs.length; i++) yield docs[i];
  };
  return { open, all: async () => shaped(await cursor.fetch()) };
};

// A FindCursor's state — the driver's filter, sort, window and projection — as a read of syncom's, a computed
// field of the projection held to the letters the database allows.
const readOf = (collection, state, settings) => {
  const projection = projectionOf(state.projection, matcherOf(collection), settings.text);
  const limit = Math.abs(state.limit);
  return {
    query: toQuery(state.where),
    sort: toSort(state.sort),
    skip: state.skip,
    limit: limit === 0 ? Infinity : limit,
    project: projection.project,
    fields: projection.fields,
  };
};

/** A FindCursor over the documents `filter` matches: `{ sort, skip, limit, projection }` checked now. */
const findOf = (collection, storage, filter, given, settings) => {
  const options = optionsOf('find', given, FIND_OPTIONS);
  const state = { where: filter, sort: options.sort, skip: options.skip ?? 0, limit: options.limit ?? 0 };
  state.projection = options.projection;
  if (!Number.isSafeInteger(state.skip) || state.skip < 0) throw refuse('find(): skip takes a non-negative integer');
  if (!Number.isSafeInteger(state.limit)) throw refuse('find(): limit takes an integer');
  // Checked now, as a malformed query is at select(): the read itself is made at the first one.
  readOf(collection, state, settings);
  const read = (shaped) => documentsOf(collection, storage, readOf(collection, shaped, settings));
  // A builder's spec comes after the door: a pattern in it is held to the database's settings there.
  const check = settings.isOpen ? null : (spec) => checkPatterns(settings, spec);
  return new FindCursor(read, state, check);
};

/** How many documents `filter` matches, `skip` and `limit` applied. */
const countOf = async (collection, filter, given) => {
  const options = optionsOf('countDocuments', given, ['skip', 'limit']);
  const skip = options.skip ?? 0;
  if (!Number.isSafeInteger(skip) || skip < 0) throw refuse('countDocuments(): skip takes a non-negative integer');
  const total = await collection.select(toQuery(filter)).count();
  const left = Math.max(0, total - skip);
  return options.limit > 0 ? Math.min(left, options.limit) : left;
};

// The rows a leading `$sort` hands on, `max` at most.
const sortedTo = async function* (rows, max) {
  let given = 0;
  for await (const row of rows) {
    if (++given > max) throw limited('$sort', max);
    yield row;
  }
};

/** An AggregationCursor over what `pipeline` makes of the collection's documents, held to the database's bounds. */
const aggregateOf = (collection, storage, pipeline, given, settings) => {
  optionsOf('aggregate', given, []);
  const plan = planOf(pipeline, settings.stages);
  // A leading `$sort` is the cursor's, which holds what it sorts: where the database lowers the rows a stage holds it
  // is held to them too, the read asking one row past the bound. With no stage after the cursor's, what it reads is
  // what the pipeline hands out.
  const sortMax = plan.sort.length > 0 && settings.stageRows < MAX_STAGE_ROWS ? settings.stageRows : Infinity;
  const outMax = plan.stages.length === 0 ? settings.rowsOut : Infinity;
  const limit = Math.min(plan.limit, sortMax + 1, outMax + 1);
  const read = { query: plan.query, sort: plan.sort, skip: plan.skip, limit, project: null, fields: null };
  // The pushed-down query checked now: its cursor is made at the first read.
  collection.select(plan.query);
  const docs = () => documentsOf(collection, storage, read);
  const predicateOf = (query) => {
    const cursor = collection.select(query);
    return (doc) => cursor.matches(doc);
  };
  const open = () => {
    const rows = docs().open();
    return runStages(sortMax === Infinity ? rows : sortedTo(rows, sortMax), plan.stages, predicateOf, settings);
  };
  const all = async () => {
    const rows = await docs().all();
    if (rows.length > sortMax) throw limited('$sort', sortMax);
    if (rows.length > outMax) throw limited(null, outMax);
    return rows;
  };
  return new AggregationCursor(open, plan.stages.length === 0 ? all : null);
};

module.exports = { optionsOf, documentFrom, rowFor, landed, matcherOf, selectOf, findOf, countOf, aggregateOf };
