'use strict';

// What @alexify/syncom/mql writes: every writer of MongoDB's driver as transactions of the database's
// (`storage.transact`) over the records a filter matches — read for their sids first (the covered rows alone),
// then each read again inside the transaction and matched again before it changes, PAGE records a transaction for
// a write of many (not atomic across pages, as MongoDB's is not across documents). An update is ./update.js's
// over the record as it reads there, `modifiedCount` what it changed of the reading; an upsert that matched nothing
// inserts the filter's equalities with the update laid (`upsertOf`), in one transaction. An insert waits for its
// landing and answers the `_id` it was given. A bulk — `insertMany`, `bulkWrite` — runs its operations in order, the
// inserts in a row as one transaction a page; an operation refused on its own account (src/collection.js ROW_CODES,
// the TypeError family) is a verdict, the rest go on unless `ordered` — and once all ran, `ALX_ERR_BULK_WRITE` says
// which (`writeErrors`, JSON) and what the others did (`result`); a failure of the batch is thrown as it is.
// The records a page's writes name are read ahead in ONE read of the engine (`tx[WARM]`, src/symbols.js) — the sids
// of the inserts that name none minted ahead and read in it too (`tx[MINT]`) — and an update by operators is held to
// the fields it touched (`[VIEW]`, `tx[CHANGED]`): no reading copied to compare.
// Requires filter.js, base.js, update.js, expressions.js, reads.js, shape.js, errors.js and symbols.js only.

const { toQuery, toSort, seedOf } = require('./filter.js');
const { refuse, isPlainObject } = require('./base.js');
const { updateOf, deltaOf, upsertOf, documentOf } = require('./update.js');
const { projectionOf } = require('./expressions.js');
const { optionsOf, documentFrom, rowFor, landed, matcherOf, selectOf } = require('./reads.js');
const { deepEqual } = require('../shape.js');
const { SyncomError } = require('../errors.js');
const { WARM, MINT, VIEW, CHANGED } = require('../symbols.js');

// How many records one transaction of a write by filter takes, and one of an insert of many.
const PAGE = 500;
// A row's own verdict, as against a failure of the batch: src/collection.js ROW_CODES (tests/mql.test.js holds the
// two equal).
const ROW_CODES = new Set([
  'ALX_ERR_VALIDATION_FAILED',
  'ALX_ERR_NOT_FOUND',
  'ALX_ERR_FIELD_KIND',
  'ALX_ERR_EXISTS',
  'ALX_ERR_OUT_OF_RANGE',
  'ALX_ERR_CYCLE',
  'ALX_ERR_ENCRYPTED',
  'ALX_ERR_HOOK_FAILED',
  'ALX_ERR_INVALID_SID',
  'ALX_ERR_TYPE_IMMUTABLE',
]);
const UPDATE_OPTIONS = ['upsert', 'sort'];
const FIND_AND_OPTIONS = ['upsert', 'sort', 'projection', 'returnDocument', 'includeResultMetadata'];
const BULK_OPS = new Set(['insertOne', 'updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany']);

const isOwnVerdict = (error) => error instanceof TypeError || ROW_CODES.has(error?.code);
// What a method's transaction takes of its options: who and why, and the call's own tries (several writers).
const transactOf = (options) => ({
  actor: options.actor,
  message: options.message,
  retries: options.retries,
  retryFor: options.retryFor,
});

// A verdict as `writeErrors` carries it: JSON, so it crosses a channel (/shared).
const verdictOf = (index, error) => {
  const out = { index, code: typeof error?.code === 'string' ? error.code : 'ALX_ERR_INVALID_ARGUMENT' };
  out.message = String(error?.message ?? error);
  if (typeof error?.sid === 'string') out.sid = error.sid;
  return out;
};

// What a bulk did: MongoDB's BulkWriteResult, the sids beside the `_id`s.
const resultOf = () => ({
  acknowledged: true,
  insertedCount: 0,
  matchedCount: 0,
  modifiedCount: 0,
  deletedCount: 0,
  upsertedCount: 0,
  insertedIds: {},
  insertedSids: {},
  upsertedIds: {},
  upsertedSids: {},
});

const bulkFailed = (method, result, writeErrors, total, cause) =>
  new SyncomError(
    `${method}(): ${writeErrors.length} of ${total} writes failed; the first, at ${writeErrors[0].index}: ${writeErrors[0].message}`,
    { code: 'ALX_ERR_BULK_WRITE', writeErrors, result, cause },
  );

// Documents inserted in transactions of PAGE: `{ sids: [[index, sid]], errors: [[index, error]] }` — an ordered
// insert stops at the first refusal, an unordered one goes on; a failure of the batch throws.
const insertRows = async (storage, name, docs, indexes, isOrdered, options) => {
  const sids = [];
  const errors = [];
  for (let from = 0; from < docs.length; from += PAGE) {
    if (isOrdered && errors.length > 0) break;
    // A page's verdicts are the try's that landed: under several writers a conflict runs `fn` again.
    const page = { sids: [], errors: [] };
    await storage.transact(async (tx) => {
      page.sids = [];
      page.errors = [];
      // The records of the documents that name their sid, read in ONE read of the engine (a follower's recorded
      // transaction reads none: its leader's does).
      const known = [];
      let unnamed = 0;
      for (let i = from; i < Math.min(from + PAGE, docs.length); i++) {
        if (typeof docs[i].sid === 'string') known.push(docs[i].sid);
        else unnamed++;
      }
      if (known.length > 0) await tx[WARM]?.(known);
      // The sids of the documents that name none, minted and read ahead in that one read too (a composite sid's
      // collection mints none: its sids left are never used).
      if (unnamed > 0) await tx[MINT]?.(unnamed);
      for (let i = from; i < Math.min(from + PAGE, docs.length); i++) {
        try {
          page.sids.push([indexes[i], await tx.insert({ ...docs[i], $type: name }, { actor: options.actor })]);
        } catch (error) {
          if (!isOwnVerdict(error)) throw error;
          page.errors.push([indexes[i], error]);
          if (isOrdered) return;
        }
      }
    }, transactOf(options));
    for (let i = 0; i < page.sids.length; i++) sids.push(page.sids[i]);
    for (let i = 0; i < page.errors.length; i++) errors.push(page.errors[i]);
  }
  return { sids, errors };
};

// The record an upsert makes when nothing matched — `{ sid, _id }`: the filter's equalities with the update laid as
// `upsertOf` lays them (the rest an update of the record inserted, in the same transaction), or the replacement, the
// filter's sid the record's where it names none.
const upsertIn = async (collection, storage, filter, change, options) => {
  const matcher = matcherOf(collection);
  const seed = seedOf(filter);
  const made = change.replacement === undefined ? upsertOf(seed, change.update, matcher) : null;
  const doc = made === null ? { ...change.replacement } : made.doc;
  if (made === null && typeof seed.sid === 'string' && doc.sid === undefined) doc.sid = seed.sid;
  const data = documentOf(doc, change.method);
  let sid = null;
  await storage.transact(async (tx) => {
    sid = await tx.insert({ ...data, $type: collection.name }, { actor: options.actor });
    if (made === null || made.rest === null) return;
    const delta = deltaOf(made.rest, await tx.get(sid), matcher, made.room);
    if (delta !== null) await tx.update(sid, delta, { actor: options.actor });
  }, transactOf(options));
  return { sid, _id: (await landed(storage, [sid]))[0] };
};

// A replacement as the record's data: its `_id` and `sid`, where it names them, the record's own (else refused).
const replacementOf = (change, sid, localId) => {
  const doc = { ...change.replacement };
  if (Object.hasOwn(doc, '_id')) {
    if (doc._id !== localId) throw refuse(`${change.method}(): the _id of a record never changes`);
    delete doc._id;
  }
  if (Object.hasOwn(doc, 'sid')) {
    if (doc.sid !== sid) throw refuse(`${change.method}(): the sid of a record never changes`);
    delete doc.sid;
  }
  return { ...documentOf(doc, change.method), $type: change.name };
};

// Whether what a transaction's ops changed in a record (`changed`: its fields with the values they left, a field
// unset `undefined`) moved its reading from `before` — a field laid as it was moved nothing, MongoDB's
// `modifiedCount`. True or false where every field touched is the record's own, compared one by one; null where
// one is a path into a field: the record is read again then, and compared whole.
const movedBy = (before, changed) => {
  if (changed === null) return false;
  const fields = Object.keys(changed);
  let isMoved = false;
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (field.includes('/')) return null;
    const was = Object.hasOwn(before, field) ? before[field] : undefined;
    if (!deepEqual(was, changed[field])) isMoved = true;
  }
  return isMoved;
};

// One record of a write by filter, updated by operators over the reading `before` its caller holds — `[VIEW]`: the
// update reads it no second time — and whether its reading moved, by the fields the transaction says it changed
// (`tx[CHANGED]`). Null where that cannot say (a path into a field; a follower's recorded transaction, which has
// neither): the caller reads the record again and compares it whole, as every record once was.
const updateIn = async (tx, sid, before, delta, options) => {
  const changedOf = tx[CHANGED];
  if (changedOf === undefined) {
    await tx.update(sid, delta, { actor: options.actor });
    return null;
  }
  await tx.update(sid, delta, { actor: options.actor, [VIEW]: before });
  return movedBy(before, changedOf(sid));
};

// One change — operators or a replacement — of the records of `sids` that still match, as ONE transaction: each read
// again inside it and changed; read after only where what it changed cannot be told by its fields, and the one
// changed last, which is answered. `{ matched, modified, last }`, `last` that record, before and after.
const changeIn = async (collection, storage, cursor, sids, change, options) => {
  const matcher = change.update === undefined ? null : matcherOf(collection);
  const out = { matched: 0, modified: 0, last: null };
  await storage.transact(async (tx) => {
    // Counted by the try that landed: under several writers a conflict runs `fn` again.
    out.matched = 0;
    out.modified = 0;
    out.last = null;
    await tx[WARM]?.(sids);
    for (let i = 0; i < sids.length; i++) {
      const before = await tx.get(sids[i]);
      const localId = storage.localIdOf(sids[i]);
      if (before === null || !cursor.matches(rowFor(sids[i], before, localId))) continue;
      out.matched++;
      // Whether the reading moved: said by the update, or null — then the record is read again and compared.
      let isMoved = null;
      if (change.update === undefined) {
        await tx.set(sids[i], replacementOf(change, sids[i], localId), { actor: options.actor });
      } else {
        const delta = deltaOf(change.update, before, matcher);
        isMoved = delta === null ? false : await updateIn(tx, sids[i], before, delta, options);
      }
      let after = null;
      if (isMoved === null) {
        after = await tx.get(sids[i]);
        isMoved = !deepEqual(before, after);
      }
      if (isMoved) out.modified++;
      out.last = { sid: sids[i], localId: localId ?? null, before, after };
    }
    // The record changed last is answered as it reads after the change: read once, here, where no compare read it.
    if (out.last !== null && out.last.after === null) out.last.after = await tx.get(out.last.sid);
  }, transactOf(options));
  return out;
};

// The records of `sids` that still match, deleted in ONE transaction: `{ deleted, last }`.
const deleteIn = async (storage, cursor, sids, options) => {
  const out = { deleted: 0, last: null };
  await storage.transact(async (tx) => {
    out.deleted = 0;
    out.last = null;
    await tx[WARM]?.(sids);
    for (let i = 0; i < sids.length; i++) {
      const before = await tx.get(sids[i]);
      const localId = storage.localIdOf(sids[i]);
      if (before === null || !cursor.matches(rowFor(sids[i], before, localId))) continue;
      await tx.delete(sids[i], { actor: options.actor });
      out.deleted++;
      out.last = { sid: sids[i], localId: localId ?? null, before };
    }
  }, transactOf(options));
  return out;
};

// The sids a cursor matches now, `limit` at most: the rows read for their sids alone.
const matchesOf = async (cursor, limit) => {
  const rows = await (limit === Infinity ? cursor : cursor.limit(limit)).projection([]).fetch();
  const sids = [];
  for (let i = 0; i < rows.length; i++) sids.push(rows[i].sid);
  return sids;
};

/** An update or a replacement checked before anything is read: `{ method, name, update | replacement }`. */
const changeOf = (collection, method, given, isReplacement) => {
  if (!isReplacement) return { method, name: collection.name, update: updateOf(given, method) };
  if (!isPlainObject(given)) throw refuse(`${method}() takes a replacement document`);
  const rest = { ...given };
  delete rest._id;
  delete rest.sid;
  documentOf(rest, method);
  return { method, name: collection.name, replacement: given };
};

const cursorOf = (collection, filter, options) => selectOf(collection, toQuery(filter), toSort(options.sort));

/**
 * `updateOne` / `updateMany` / `replaceOne` — the first match (in `sort`'s order) or every one, in pages, an upsert
 * where none matched: MongoDB's UpdateResult with `upsertedSid` beside `upsertedId`.
 */
const updateBy = async (collection, storage, filter, change, options, isMany) => {
  const cursor = cursorOf(collection, filter, options);
  const sids = await matchesOf(cursor, isMany ? Infinity : 1);
  const out = { acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 0 };
  out.upsertedId = null;
  out.upsertedSid = null;
  if (sids.length === 0) {
    if (options.upsert !== true) return out;
    const made = await upsertIn(collection, storage, filter, change, options);
    out.upsertedCount = 1;
    out.upsertedId = made._id;
    out.upsertedSid = made.sid;
    return out;
  }
  for (let from = 0; from < sids.length; from += PAGE) {
    const done = await changeIn(collection, storage, cursor, sids.slice(from, from + PAGE), change, options);
    out.matchedCount += done.matched;
    out.modifiedCount += done.modified;
  }
  return out;
};

/** `deleteOne` / `deleteMany`: `{ acknowledged, deletedCount }`. */
const deleteBy = async (collection, storage, filter, options, isMany) => {
  const cursor = cursorOf(collection, filter, options);
  const sids = await matchesOf(cursor, isMany ? Infinity : 1);
  let deleted = 0;
  for (let from = 0; from < sids.length; from += PAGE) {
    deleted += (await deleteIn(storage, cursor, sids.slice(from, from + PAGE), options)).deleted;
  }
  return { acknowledged: true, deletedCount: deleted };
};

// What a findOneAnd… answers: the document projected, or `{ value, ok, lastErrorObject }` under
// `includeResultMetadata`.
const answerOf = (doc, options, lastErrorObject) => {
  const projection = projectionOf(options.projection);
  const value = doc === null || projection.project === null ? doc : projection.project(doc);
  return options.includeResultMetadata === true ? { value, ok: 1, lastErrorObject } : value;
};

const findAndOptionsOf = (method, given) => {
  const allowed = method === 'findOneAndDelete' ? ['sort', 'projection', 'includeResultMetadata'] : FIND_AND_OPTIONS;
  const options = optionsOf(method, given, allowed);
  const returned = options.returnDocument ?? 'before';
  if (returned !== 'before' && returned !== 'after') throw refuse(`${method}(): returnDocument is 'before' or 'after'`);
  projectionOf(options.projection);
  return options;
};

/** `findOneAndUpdate` / `findOneAndReplace`: the first match changed in one transaction, its document before or after. */
const findAndChange = async (collection, storage, filter, change, options) => {
  const isAfter = options.returnDocument === 'after';
  const cursor = cursorOf(collection, filter, options);
  const sids = await matchesOf(cursor, 1);
  const done = sids.length === 0 ? null : await changeIn(collection, storage, cursor, sids, change, options);
  if (done === null || done.last === null) {
    if (options.upsert !== true) return answerOf(null, options, { n: 0, updatedExisting: false });
    const made = await upsertIn(collection, storage, filter, change, options);
    const doc = isAfter ? documentFrom(rowFor(made.sid, await collection.get(made.sid), made._id)) : null;
    return answerOf(doc, options, { n: 1, updatedExisting: false, upserted: made._id });
  }
  const last = done.last;
  const doc = documentFrom(rowFor(last.sid, isAfter ? last.after : last.before, last.localId));
  return answerOf(doc, options, { n: 1, updatedExisting: true });
};

/** `findOneAndDelete`: the first match deleted, its document as it was. */
const findAndDelete = async (collection, storage, filter, options) => {
  const cursor = cursorOf(collection, filter, options);
  const sids = await matchesOf(cursor, 1);
  const done = sids.length === 0 ? null : await deleteIn(storage, cursor, sids, options);
  if (done === null || done.last === null) return answerOf(null, options, { n: 0 });
  return answerOf(documentFrom(rowFor(done.last.sid, done.last.before, done.last.localId)), options, { n: 1 });
};

// A bulk operation's filter, the driver's key.
// oxlint-disable-next-line no-restricted-properties -- a bulk operation's `filter`, not Array#filter
const whereOf = (spec) => spec.filter;

// One operation of a `bulkWrite`, checked: `{ op, index, doc | where, change, options }`.
const bulkOpOf = (collection, given, index) => {
  const op = isPlainObject(given) && Object.keys(given).length === 1 ? Object.keys(given)[0] : null;
  if (!BULK_OPS.has(op)) throw refuse(`bulkWrite(): operation ${index} is one of ${[...BULK_OPS].join(', ')}`);
  const spec = given[op];
  if (!isPlainObject(spec)) throw refuse(`bulkWrite(): ${op} at ${index} takes an object`);
  if (op === 'insertOne') return { op, index, doc: documentOf(spec.document, 'insertOne') };
  const where = whereOf(spec);
  toQuery(where);
  const options = { upsert: spec.upsert === true, sort: spec.sort };
  toSort(options.sort);
  if (op === 'deleteOne' || op === 'deleteMany') return { op, index, where, options };
  const isReplacement = op === 'replaceOne';
  const change = changeOf(collection, op, isReplacement ? spec.replacement : spec.update, isReplacement);
  return { op, index, where, change, options };
};

// One operation of a bulk (not an insert) run, what it did added to `result`.
const runBulkOp = async (collection, storage, item, result, options) => {
  const merged = { ...item.options, actor: options.actor, message: options.message };
  if (item.op === 'deleteOne' || item.op === 'deleteMany') {
    const done = await deleteBy(collection, storage, item.where, merged, item.op === 'deleteMany');
    result.deletedCount += done.deletedCount;
    return;
  }
  const done = await updateBy(collection, storage, item.where, item.change, merged, item.op === 'updateMany');
  result.matchedCount += done.matchedCount;
  result.modifiedCount += done.modifiedCount;
  if (done.upsertedCount === 0) return;
  result.upsertedCount++;
  result.upsertedIds[item.index] = done.upsertedId;
  result.upsertedSids[item.index] = done.upsertedSid;
};

// Inserts in a row of a bulk, landed: their `_id`s and sids laid in `result` by index, their refusals in `failed`.
const insertBulk = async (storage, name, items, result, failed, isOrdered, options) => {
  const docs = [];
  const indexes = [];
  for (let i = 0; i < items.length; i++) {
    docs.push(items[i].doc);
    indexes.push(items[i].index);
  }
  const done = await insertRows(storage, name, docs, indexes, isOrdered, options);
  const sids = [];
  for (let i = 0; i < done.sids.length; i++) sids.push(done.sids[i][1]);
  const ids = await landed(storage, sids);
  for (let i = 0; i < done.sids.length; i++) {
    result.insertedIds[done.sids[i][0]] = ids[i];
    result.insertedSids[done.sids[i][0]] = done.sids[i][1];
  }
  result.insertedCount += done.sids.length;
  for (let i = 0; i < done.errors.length; i++) failed.push(done.errors[i]);
};

// The operations of a bulk run in order — the inserts in a row together — until the first refusal where `ordered`:
// `{ result, failed }`, `failed` the `[index, error]` of every refusal.
const runBulk = async (collection, storage, items, isOrdered, options) => {
  const result = resultOf();
  const failed = [];
  let at = 0;
  while (at < items.length) {
    if (isOrdered && failed.length > 0) break;
    if (items[at].op === 'insertOne') {
      const run = [];
      while (at < items.length && items[at].op === 'insertOne') run.push(items[at++]);
      await insertBulk(storage, collection.name, run, result, failed, isOrdered, options);
      continue;
    }
    try {
      await runBulkOp(collection, storage, items[at], result, options);
    } catch (error) {
      if (!isOwnVerdict(error)) throw error;
      failed.push([items[at].index, error]);
    }
    at++;
  }
  return { result, failed };
};

// A bulk's answer: its result, or `ALX_ERR_BULK_WRITE` with the verdicts and the result where any was refused.
const bulkAnswer = (method, done, total) => {
  if (done.failed.length === 0) return done.result;
  const writeErrors = [];
  for (let i = 0; i < done.failed.length; i++) writeErrors.push(verdictOf(done.failed[i][0], done.failed[i][1]));
  throw bulkFailed(method, done.result, writeErrors, total, done.failed[0][1]);
};

const insertOne = async (collection, storage, doc, given) => {
  const options = optionsOf('insertOne', given, []);
  const done = await insertRows(storage, collection.name, [documentOf(doc, 'insertOne')], [0], true, options);
  if (done.errors.length > 0) throw done.errors[0][1];
  const sid = done.sids[0][1];
  return { acknowledged: true, insertedId: (await landed(storage, [sid]))[0], insertedSid: sid };
};

const insertMany = async (collection, storage, docs, given) => {
  const options = optionsOf('insertMany', given, ['ordered']);
  if (!Array.isArray(docs) || docs.length === 0) throw refuse('insertMany() takes a non-empty array of documents');
  const items = [];
  for (let i = 0; i < docs.length; i++) {
    items.push({ op: 'insertOne', index: i, doc: documentOf(docs[i], 'insertMany') });
  }
  const done = await runBulk(collection, storage, items, options.ordered !== false, options);
  const answer = bulkAnswer('insertMany', done, docs.length);
  return {
    acknowledged: true,
    insertedCount: answer.insertedCount,
    insertedIds: answer.insertedIds,
    insertedSids: answer.insertedSids,
  };
};

const bulkWrite = async (collection, storage, operations, given) => {
  const options = optionsOf('bulkWrite', given, ['ordered']);
  if (!Array.isArray(operations) || operations.length === 0) throw refuse('bulkWrite() takes a non-empty array');
  const items = [];
  for (let i = 0; i < operations.length; i++) items.push(bulkOpOf(collection, operations[i], i));
  const done = await runBulk(collection, storage, items, options.ordered !== false, options);
  return bulkAnswer('bulkWrite', done, operations.length);
};

const updateOptionsOf = (method, given) => {
  const options = optionsOf(method, given, UPDATE_OPTIONS);
  toSort(options.sort);
  return options;
};

/** The writers of the plugin, `this` the collection (a SharedCollection's forwarded to the leader's). */
const writersOf = (storage) => ({
  /** Inserts one document: `{ acknowledged, insertedId, insertedSid }` once it landed. */
  async insertOne(doc, options = {}) {
    return insertOne(this, storage, doc, options);
  },
  /** Inserts every document in order (`ordered: false` past a refusal): their `_id`s and sids by index. */
  async insertMany(docs, options = {}) {
    return insertMany(this, storage, docs, options);
  },
  /** Updates the first document `filter` matches (`upsert` makes one where none does). */
  async updateOne(filter, update, given = {}) {
    const change = changeOf(this, 'updateOne', update, false);
    return updateBy(this, storage, filter, change, updateOptionsOf('updateOne', given), false);
  },
  /** Updates every document `filter` matches. */
  async updateMany(filter, update, given = {}) {
    const change = changeOf(this, 'updateMany', update, false);
    return updateBy(this, storage, filter, change, updateOptionsOf('updateMany', given), true);
  },
  /** Replaces the first document `filter` matches whole. */
  async replaceOne(filter, replacement, given = {}) {
    const change = changeOf(this, 'replaceOne', replacement, true);
    return updateBy(this, storage, filter, change, updateOptionsOf('replaceOne', given), false);
  },
  /** Deletes the first document `filter` matches. */
  async deleteOne(filter = {}, given = {}) {
    return deleteBy(this, storage, filter, optionsOf('deleteOne', given, []), false);
  },
  /** Deletes every document `filter` matches. */
  async deleteMany(filter = {}, given = {}) {
    return deleteBy(this, storage, filter, optionsOf('deleteMany', given, []), true);
  },
  /** Updates the first match and answers it before (`returnDocument: 'before'`, the default) or after. */
  async findOneAndUpdate(filter, update, given = {}) {
    const change = changeOf(this, 'findOneAndUpdate', update, false);
    return findAndChange(this, storage, filter, change, findAndOptionsOf('findOneAndUpdate', given));
  },
  /** Replaces the first match and answers it before or after. */
  async findOneAndReplace(filter, replacement, given = {}) {
    const change = changeOf(this, 'findOneAndReplace', replacement, true);
    return findAndChange(this, storage, filter, change, findAndOptionsOf('findOneAndReplace', given));
  },
  /** Deletes the first match and answers it as it was. */
  async findOneAndDelete(filter, given = {}) {
    return findAndDelete(this, storage, filter, findAndOptionsOf('findOneAndDelete', given));
  },
  /** Runs `insertOne`, `updateOne`, `updateMany`, `replaceOne`, `deleteOne`, `deleteMany` operations in order. */
  async bulkWrite(operations, options = {}) {
    return bulkWrite(this, storage, operations, options);
  },
});

module.exports = { ROW_CODES, writersOf };
