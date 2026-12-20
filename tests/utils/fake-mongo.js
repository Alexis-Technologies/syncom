'use strict';

// A MongoDB driver in memory, as much of it as the engine speaks: a client
// with databases of collections, `findOne`/`find(...).toArray()` with
// projections, sorts and limits, `insertOne` (E11000 on a key held),
// `bulkWrite` (replaceOne upsert, insertOne, deleteOne, deleteMany,
// updateOne — an upsert whose filter misses a held key is E11000 too; a
// failed statement is the driver's bulk error, `code` and
// `writeErrors[0].code`; the result's `upsertedIds` and `insertedIds` by the
// index of the operation), `deleteMany`, `updateOne` (its `upsertedId`),
// `findOneAndUpdate` (an update document, or a pipeline of `$set` stages over
// `$field`, `$$NOW`, `$add`, `$ifNull`, `$max`, `$toLong`, `$cond`, `$literal`, `$and`, `$or`), `createIndex` (`{ unique: true }`: a
// compound key refused twice, E11000, as the server's index does), `countDocuments`,
// `drop`, sessions whose `withTransaction` undoes what the callback wrote when it throws — one transaction at a time
// per client, so two engines over one client never interleave theirs: a later one reads what an earlier one committed,
// which is what the server's snapshot and its write conflicts (a transaction retried) come to for the engine's
// statements; a read outside a transaction may see one's writes before its commit, as the server's would not — and change streams
// (`watch(pipeline, { fullDocument, fullDocumentBeforeChange })`: a `$match`
// over the event and a `$project` of exclusions; an insert, a replace, an
// update — its document only under `updateLookup` — and a delete, which carries
// its `_id` alone and its pre-image where the collection was made with
// `changeStreamPreAndPostImages` and the stream asked for it) that hear every
// write once it is committed, and err on `breakStreams(error)`. A document
// without an `_id` gets an ObjectId (`FakeObjectId`: `toHexString()`, 24 hex
// digits, `equals`), never a text. A database answers `createCollection(name,
// { changeStreamPreAndPostImages })` (NamespaceExists, 48, for one that is
// there), `listCollections({ name })` (a cursor of `{ name, type, options }`),
// `command({ buildInfo })`, `command({ collMod })` and `admin().serverInfo()` — the server's version `createFakeMongo({ version })`
// names, 7.0 by default. Filters: equality,
// `$gt/$gte/$lt/$lte`, `$in/$nin`, `$ne`, `$exists`, `$not`, `$regex`, `$or`,
// `$and`, `$expr` (`$lt`/`$gt`/`$lte`/`$gte`/`$eq` over Dates and numbers). The
// server's clock (`$$NOW`) is the client's `advance(ms)` past the real one —
// never `Date.now`, which a test may skew to stand for a client's clock.
// What it lacks, it throws on, so a test never passes on a method the real
// driver would not have.

const { EventEmitter } = require('node:events');
const { randomBytes } = require('node:crypto');

// The real clock, taken before any test replaces `Date.now`.
const realNow = Date.now;

// An ObjectId as the server makes one: four bytes of seconds, five of this process, three of a counter — 24 hex
// digits that sort as the documents were made. Immutable, so a copy of a document shares it.
const PROCESS = randomBytes(5).toString('hex');
let counter = randomBytes(3).readUIntBE(0, 3);
class FakeObjectId {
  constructor(hex = null) {
    if (hex === null) {
      counter = (counter + 1) % 0x1000000;
      const seconds = Math.floor(realNow() / 1000)
        .toString(16)
        .padStart(8, '0');
      hex = `${seconds}${PROCESS}${counter.toString(16).padStart(6, '0')}`;
    }
    if (typeof hex !== 'string' || !/^[0-9a-f]{24}$/.test(hex)) {
      throw new TypeError(`fake-mongo: ${hex} is no ObjectId`);
    }
    this.hex = hex;
    Object.freeze(this);
  }
  toHexString() {
    return this.hex;
  }
  toString() {
    return this.hex;
  }
  toJSON() {
    return this.hex;
  }
  equals(other) {
    return other instanceof FakeObjectId ? other.hex === this.hex : `${other}` === this.hex;
  }
}

// A deep copy that keeps an ObjectId (immutable) and a Date as what they are; bytes copied as bytes.
const clone = (value) => {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof FakeObjectId) return value;
  if (value instanceof Date) return new Date(value.getTime());
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return structuredClone(value);
  if (Array.isArray(value)) return value.map(clone);
  const out = {};
  for (const key of Object.keys(value)) out[key] = clone(value[key]);
  return out;
};

const compare = (a, b) => {
  if (a < b) return -1;
  return a > b ? 1 : 0;
};

// Two values the server holds equal: an ObjectId only another of the same digits, never its text.
const same = (a, b) => {
  if (a instanceof FakeObjectId || b instanceof FakeObjectId) {
    return a instanceof FakeObjectId && b instanceof FakeObjectId && a.hex === b.hex;
  }
  return JSON.stringify(a) === JSON.stringify(b);
};

// The key a document is held under (`docs`): a text or a number its `_id` itself — a test reads `docs.get(id)` —
// an ObjectId the one instance of its digits, never the text of them.
const interned = new Map();
const idKey = (_id) => {
  if (typeof _id === 'string' || typeof _id === 'number') return _id;
  if (_id instanceof FakeObjectId) {
    let key = interned.get(_id.hex);
    if (key === undefined) interned.set(_id.hex, (key = _id));
    return key;
  }
  return `\u0000${JSON.stringify(_id)}`;
};

const valueAt = (doc, path) => {
  let value = doc;
  const parts = path.split('.');
  for (let i = 0; i < parts.length; i++) {
    if (value === null || typeof value !== 'object') return undefined;
    value = value[parts[i]];
  }
  return value;
};

const OPERATORS = new Set(['$gt', '$gte', '$lt', '$lte', '$in', '$nin', '$ne', '$exists', '$eq', '$not', '$regex']);

// The field at a dotted `path` of `doc` removed, where its parent is there.
const exclude = (doc, path) => {
  const parts = path.split('.');
  let parent = doc;
  for (let i = 0; i < parts.length - 1; i++) {
    if (parent === null || typeof parent !== 'object') return;
    parent = parent[parts[i]];
  }
  if (parent !== null && typeof parent === 'object') delete parent[parts[parts.length - 1]];
};

// A Date and a number compare as instants in `$expr`; anything else as it is.
const instant = (value) => (value instanceof Date ? value.getTime() : value);

// An aggregation expression over `doc`: a field path, `$$NOW`, a literal, or one operator.
const evaluate = (expr, doc, clock) => {
  if (typeof expr === 'string') {
    if (expr === '$$NOW') return clock();
    if (expr.startsWith('$$')) throw new Error(`fake-mongo: variable ${expr} is not supported`);
    return expr.startsWith('$') ? valueAt(doc, expr.slice(1)) : expr;
  }
  if (Array.isArray(expr)) return expr.map((item) => evaluate(item, doc, clock));
  if (expr === null || typeof expr !== 'object' || expr instanceof Date || expr instanceof FakeObjectId) return expr;
  const keys = Object.keys(expr);
  if (keys.length !== 1 || !keys[0].startsWith('$')) return clone(expr);
  const [op] = keys;
  // A literal is never read as an expression; a condition evaluates the branch it takes alone.
  if (op === '$literal') return clone(expr[op]);
  if (op === '$cond') {
    const [test, then, otherwise] = expr[op];
    return evaluate(evaluate(test, doc, clock) ? then : otherwise, doc, clock);
  }
  const args = evaluate(expr[op], doc, clock);
  switch (op) {
    case '$add': {
      let sum = 0;
      let date = false;
      for (const arg of args) {
        if (arg instanceof Date) date = true;
        sum += instant(arg);
      }
      return date ? new Date(sum) : sum;
    }
    case '$ifNull':
      for (const arg of args) if (arg !== null && arg !== undefined) return arg;
      return null;
    case '$and':
      return args.every(Boolean);
    case '$or':
      return args.some(Boolean);
    case '$max': {
      let most = null;
      for (const arg of args) if (arg !== null && arg !== undefined && (most === null || arg > most)) most = arg;
      return most;
    }
    case '$toLong':
      return Math.trunc(instant(args));
    case '$lt':
      return instant(args[0]) < instant(args[1]);
    case '$lte':
      return instant(args[0]) <= instant(args[1]);
    case '$gt':
      return instant(args[0]) > instant(args[1]);
    case '$gte':
      return instant(args[0]) >= instant(args[1]);
    case '$eq':
      return instant(args[0]) === instant(args[1]);
    default:
      throw new Error(`fake-mongo: expression ${op} is not supported`);
  }
};

// One operator of a condition, held against the value.
const matchesOperator = (value, key, expected) => {
  switch (key) {
    case '$gt':
      return value !== undefined && compare(value, expected) > 0;
    case '$gte':
      return value !== undefined && compare(value, expected) >= 0;
    case '$lt':
      return value !== undefined && compare(value, expected) < 0;
    case '$lte':
      return value !== undefined && compare(value, expected) <= 0;
    case '$in':
      return expected.some((item) => same(item, value));
    case '$nin':
      return !expected.some((item) => same(item, value));
    case '$ne':
      return !same(value, expected);
    case '$eq':
      return same(value, expected);
    case '$exists':
      return (value !== undefined) === Boolean(expected);
    case '$not':
      return !matchesCondition(value, expected);
    case '$regex':
      return typeof value === 'string' && new RegExp(expected).test(value);
    default:
      throw new Error(`fake-mongo: operator ${key} is not supported`);
  }
};

const isOperatorObject = (condition) => {
  if (condition === null || typeof condition !== 'object' || Array.isArray(condition)) return false;
  if (condition instanceof FakeObjectId || condition instanceof Date) return false;
  const keys = Object.keys(condition);
  return keys.length > 0 && keys.every((key) => OPERATORS.has(key));
};

const matchesCondition = (value, condition) => {
  if (isOperatorObject(condition)) {
    for (const key of Object.keys(condition)) if (!matchesOperator(value, key, condition[key])) return false;
    return true;
  }
  return same(value, condition);
};

const matches = (doc, filter, clock = () => new Date()) => {
  for (const [key, condition] of Object.entries(filter)) {
    if (key === '$or') {
      if (!condition.some((branch) => matches(doc, branch, clock))) return false;
    } else if (key === '$and') {
      if (!condition.every((branch) => matches(doc, branch, clock))) return false;
    } else if (key === '$expr') {
      if (!evaluate(condition, doc, clock)) return false;
    } else if (key.startsWith('$')) {
      throw new Error(`fake-mongo: filter ${key} is not supported`);
    } else if (!matchesCondition(valueAt(doc, key), condition)) return false;
  }
  return true;
};

const project = (doc, projection) => {
  if (projection === undefined || projection === null) return clone(doc);
  const out = {};
  let includes = false;
  for (const [key, on] of Object.entries(projection)) if (on && key !== '_id') includes = true;
  if (includes) {
    if (projection._id !== 0) out._id = doc._id;
    for (const [key, on] of Object.entries(projection)) if (on && key in doc) out[key] = clone(doc[key]);
    return out;
  }
  const copy = clone(doc);
  for (const [key, on] of Object.entries(projection)) if (!on) delete copy[key];
  return copy;
};

// A server error as the driver throws it: its message, its numeric code, the code's name.
const serverError = (message, code, codeName, fields = {}) =>
  Object.assign(new Error(message), { name: 'MongoServerError', code, codeName, ...fields });

const printed = (value) => (value instanceof FakeObjectId ? `ObjectId('${value.hex}')` : JSON.stringify(value));

// E11000 as the server says it: the index refused and the key it holds twice.
const duplicate = (namespace, index, keyValue) => {
  const shown = [];
  for (const [field, value] of Object.entries(keyValue)) shown.push(`${field}: ${printed(value)}`);
  return serverError(
    `E11000 duplicate key error collection: ${namespace} index: ${index} dup key: { ${shown.join(', ')} }`,
    11000,
    'DuplicateKey',
    { keyPattern: Object.fromEntries(Object.keys(keyValue).map((field) => [field, 1])), keyValue },
  );
};

// The fields `update` sets: `$set` (and `$setOnInsert` at an upsert's insert),
// `$unset`, `$inc` — or a pipeline, a `$set` stage per element, each field an
// expression over the document as the stage finds it.
const applyUpdate = (doc, update, inserting, clock) => {
  if (Array.isArray(update)) {
    let next = { ...doc };
    for (const stage of update) {
      const keys = Object.keys(stage);
      if (keys.length !== 1 || keys[0] !== '$set') {
        throw new Error(`fake-mongo: pipeline stage ${keys[0]} is not supported`);
      }
      const staged = { ...next };
      for (const [key, expr] of Object.entries(stage.$set)) staged[key] = evaluate(expr, next, clock);
      next = staged;
    }
    return next;
  }
  const next = { ...doc };
  for (const [op, fields] of Object.entries(update)) {
    if (op === '$set' || (op === '$setOnInsert' && inserting)) Object.assign(next, clone(fields));
    else if (op === '$setOnInsert') continue;
    else if (op === '$unset') for (const key of Object.keys(fields)) delete next[key];
    else if (op === '$inc') for (const [key, by] of Object.entries(fields)) next[key] = (next[key] ?? 0) + by;
    else if (op === '$max') {
      for (const [key, value] of Object.entries(fields)) {
        next[key] = next[key] === undefined ? value : Math.max(next[key], value);
      }
    } else throw new Error(`fake-mongo: update ${op} is not supported`);
  }
  return next;
};

const BEFORE_CHANGE = new Set(['off', 'whenAvailable', 'required']);

class FakeChangeStream extends EventEmitter {
  #collection;
  #filter;
  #excluded;
  #lookup;
  #before;
  #clock;
  constructor(collection, { filter, excluded, lookup, before, clock }) {
    super();
    this.#collection = collection;
    this.#filter = filter;
    this.#excluded = excluded;
    this.#lookup = lookup;
    this.#before = before;
    this.#clock = clock;
    collection.watchers.add(this);
  }
  // An event as the pipeline shapes it: an update carries its document only
  // looked up, a change to a held document its pre-image only where it was
  // recorded and asked for, the `$match` is over the event, the `$project`
  // takes fields off it.
  deliver(event, preImage) {
    const shaped = clone(event);
    if (shaped.operationType === 'update' && !this.#lookup) delete shaped.fullDocument;
    if (this.#before !== 'off' && shaped.operationType !== 'insert') {
      if (preImage !== undefined) shaped.fullDocumentBeforeChange = clone(preImage);
      else if (this.#before === 'required') {
        this.emit(
          'error',
          serverError('fake-mongo: the pre-image of a change is not there', 280, 'ChangeStreamFatalError'),
        );
        return;
      } else shaped.fullDocumentBeforeChange = null;
    }
    if (this.#filter !== null && !matches(shaped, this.#filter, this.#clock)) return;
    for (const path of this.#excluded) exclude(shaped, path);
    this.emit('change', shaped);
  }
  async close() {
    this.#collection.watchers.delete(this);
    this.emit('close');
  }
}

const isCondition = (value) =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  !(value instanceof FakeObjectId) &&
  Object.keys(value).some((key) => OPERATORS.has(key));

// The fields of an index as one text: a field absent counts as null, as the server's index holds it.
const tupleOf = (doc, fields) => {
  const values = [];
  for (const field of fields) {
    const value = valueAt(doc, field) ?? null;
    values.push(value instanceof FakeObjectId ? { $oid: value.hex } : value);
  }
  return JSON.stringify(values);
};

class FakeCollection {
  // Every document by the key of its `_id` (idKey).
  docs = new Map();
  watchers = new Set();
  // Whether the server has the collection: made by createCollection, an index, or a first insert.
  created = false;
  // Whether a change records the document as it was (`changeStreamPreAndPostImages`).
  preImages = false;
  #name;
  #namespace;
  // The indexes by name: `{ fields, unique, held }` — `held` a unique index's tuple → key of the document.
  #indexes = new Map();
  // The server's clock: what `$$NOW` reads.
  #clock;
  constructor(name, clock = () => new Date(), database = 'test') {
    this.#name = name;
    this.#namespace = `${database}.${name}`;
    this.#clock = clock;
  }
  get collectionName() {
    return this.#name;
  }

  // A document refused where a unique index holds its key for another.
  #check(key, next) {
    for (const [name, index] of this.#indexes) {
      if (!index.unique) continue;
      const holder = index.held.get(tupleOf(next, index.fields));
      if (holder !== undefined && holder !== key) {
        const keyValue = {};
        for (const field of index.fields) keyValue[field] = valueAt(next, field) ?? null;
        throw duplicate(this.#namespace, name, keyValue);
      }
    }
  }
  // The document at `key` from `before` to `next` (either undefined: none), the unique indexes with it.
  #set(key, before, next) {
    for (const index of this.#indexes.values()) {
      if (!index.unique) continue;
      if (before !== undefined) {
        const tuple = tupleOf(before, index.fields);
        if (index.held.get(tuple) === key) index.held.delete(tuple);
      }
      if (next !== undefined) index.held.set(tupleOf(next, index.fields), key);
    }
    if (next === undefined) this.docs.delete(key);
    else this.docs.set(key, next);
  }
  /** What a session's abort lays back: the document at `key` as it was before the transaction. */
  restore(key, before) {
    this.#set(key, this.docs.get(key), before);
  }

  // Every change goes through here: the unique indexes first, the session's
  // undo log, the watchers (after the transaction commits, or at once) after.
  // `how` is what a change to a held document is: a `replace` or an `update`.
  #change(_id, next, session, how = 'replace') {
    const key = idKey(_id);
    const before = this.docs.get(key);
    if (next !== undefined) this.#check(key, next);
    if (session?.inTransaction) session.undo.push([this, key, before]);
    this.#set(key, before, next);
    if (next !== undefined) this.created = true;
    const event =
      next === undefined
        ? { operationType: 'delete', documentKey: { _id } }
        : {
            operationType: before === undefined ? 'insert' : how,
            documentKey: { _id },
            fullDocument: clone(next),
          };
    // The document as it was, where the collection records it — a delete's only word of what it took.
    const preImage = this.preImages && before !== undefined ? clone(before) : undefined;
    if (session?.inTransaction) session.events.push([this, event, preImage]);
    else this.publish(event, preImage);
  }
  publish(event, preImage) {
    for (const watcher of this.watchers) setImmediate(() => watcher.deliver(event, preImage));
  }
  /** Every change stream on this collection errs, as one does when its resume token is gone or the deployment changed. */
  breakStreams(error) {
    for (const watcher of this.watchers) watcher.emit('error', error);
  }

  #all(filter) {
    const found = [];
    for (const doc of this.docs.values()) if (matches(doc, filter, this.#clock)) found.push(doc);
    return found;
  }

  async findOne(filter, options = {}) {
    const docs = this.#all(filter);
    return docs.length === 0 ? null : project(docs[0], options.projection);
  }

  find(filter, options = {}) {
    let { sort, limit, projection } = options;
    const run = () => {
      let docs = this.#all(filter);
      if (sort !== undefined) {
        const entries = Object.entries(sort);
        docs.sort((a, b) => {
          for (const [field, direction] of entries) {
            const order = compare(valueAt(a, field), valueAt(b, field));
            if (order !== 0) return direction < 0 ? -order : order;
          }
          return 0;
        });
      }
      if (limit !== undefined && limit > 0) docs = docs.slice(0, limit);
      return docs.map((doc) => project(doc, projection));
    };
    const cursor = {
      sort(by) {
        sort = by;
        return cursor;
      },
      limit(n) {
        limit = n;
        return cursor;
      },
      project(by) {
        projection = by;
        return cursor;
      },
      toArray: async () => run(),
      async *[Symbol.asyncIterator]() {
        yield* run();
      },
    };
    return cursor;
  }

  async countDocuments(filter = {}) {
    return this.#all(filter).length;
  }

  async insertOne(doc, options = {}) {
    const copy = clone(doc);
    if (copy._id === undefined) copy._id = new FakeObjectId();
    if (this.docs.has(idKey(copy._id))) throw duplicate(this.#namespace, '_id_', { _id: copy._id });
    this.#change(copy._id, copy, options.session);
    return { acknowledged: true, insertedId: copy._id };
  }

  async insertMany(docs, options = {}) {
    for (const doc of docs) await this.insertOne(doc, options);
    return { acknowledged: true, insertedCount: docs.length };
  }

  // An update or a replacement of a held document never changes its `_id`, as the server refuses it (66).
  #immutable(found, next) {
    if (next._id !== undefined && !same(next._id, found._id)) {
      throw serverError(
        "Performing an update on the path '_id' would modify the immutable field '_id'",
        66,
        'ImmutableField',
      );
    }
  }

  async replaceOne(filter, replacement, options = {}) {
    const found = this.#all(filter);
    if (found.length === 0) {
      if (!options.upsert) return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0, upsertedId: null };
      const doc = clone(replacement);
      if (doc._id === undefined) doc._id = isCondition(filter._id) ? undefined : filter._id;
      if (doc._id === undefined) doc._id = new FakeObjectId();
      if (this.docs.has(idKey(doc._id))) throw duplicate(this.#namespace, '_id_', { _id: doc._id });
      this.#change(doc._id, doc, options.session);
      return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1, upsertedId: doc._id };
    }
    this.#immutable(found[0], replacement);
    const doc = { ...clone(replacement), _id: found[0]._id };
    this.#change(doc._id, doc, options.session);
    return { matchedCount: 1, modifiedCount: 1, upsertedCount: 0, upsertedId: null };
  }

  async updateOne(filter, update, options = {}) {
    // The server's own refusal (7.0): a lease's take once filtered by its lapse and upserted, and only a real
    // server said so.
    if (options.upsert && filter.$expr !== undefined) {
      throw serverError('$expr is not allowed in the query predicate for an upsert', 224, 'QueryFeatureNotAllowed');
    }
    const found = this.#all(filter);
    if (found.length === 0) {
      if (!options.upsert) return { matchedCount: 0, modifiedCount: 0, upsertedCount: 0, upsertedId: null };
      const seed = {};
      for (const [key, value] of Object.entries(filter)) {
        if (!key.startsWith('$') && !isCondition(value)) seed[key] = value;
      }
      const doc = applyUpdate(seed, update, true, this.#clock);
      if (doc._id === undefined) doc._id = new FakeObjectId();
      if (this.docs.has(idKey(doc._id))) throw duplicate(this.#namespace, '_id_', { _id: doc._id });
      this.#change(doc._id, doc, options.session);
      return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1, upsertedId: doc._id };
    }
    const doc = applyUpdate(found[0], update, false, this.#clock);
    this.#immutable(found[0], doc);
    this.#change(doc._id, doc, options.session, 'update');
    return { matchedCount: 1, modifiedCount: 1, upsertedCount: 0, upsertedId: null };
  }

  async findOneAndUpdate(filter, update, options = {}) {
    const found = this.#all(filter);
    const before = found.length === 0 ? null : clone(found[0]);
    const result = await this.updateOne(filter, update, options);
    if (found.length === 0 && result.upsertedCount === 0) return null;
    const _id = found.length === 0 ? result.upsertedId : found[0]._id;
    return options.returnDocument === 'after' ? clone(this.docs.get(idKey(_id))) : before;
  }

  async findOneAndDelete(filter, options = {}) {
    const found = this.#all(filter);
    if (found.length === 0) return null;
    const doc = project(found[0], options.projection);
    this.#change(found[0]._id, undefined, options.session);
    return doc;
  }

  async deleteOne(filter, options = {}) {
    const found = this.#all(filter);
    if (found.length === 0) return { deletedCount: 0 };
    this.#change(found[0]._id, undefined, options.session);
    return { deletedCount: 1 };
  }

  async deleteMany(filter, options = {}) {
    const found = this.#all(filter);
    for (const doc of found) this.#change(doc._id, undefined, options.session);
    return { deletedCount: found.length };
  }

  // Ordered: the statements before a failed one stay, the ones after it never run, and the failure is the driver's
  // bulk error — the server's code on it and on its first write error, the result so far beside it.
  async bulkWrite(operations, options = {}) {
    if (!options.ordered && options.ordered !== undefined) throw new Error('fake-mongo: ordered bulk writes only');
    const result = {
      insertedCount: 0,
      matchedCount: 0,
      modifiedCount: 0,
      deletedCount: 0,
      upsertedCount: 0,
      insertedIds: {},
      upsertedIds: {},
    };
    for (let index = 0; index < operations.length; index++) {
      const operation = operations[index];
      const [kind] = Object.keys(operation);
      const op = operation[kind];
      try {
        if (kind === 'replaceOne' || kind === 'updateOne') {
          const r =
            kind === 'replaceOne'
              ? await this.replaceOne(op.filter, op.replacement, { upsert: op.upsert, session: options.session })
              : await this.updateOne(op.filter, op.update, { upsert: op.upsert, session: options.session });
          result.matchedCount += r.matchedCount;
          result.modifiedCount += r.modifiedCount;
          result.upsertedCount += r.upsertedCount;
          if (r.upsertedCount === 1) result.upsertedIds[index] = r.upsertedId;
        } else if (kind === 'insertOne') {
          result.insertedIds[index] = (await this.insertOne(op.document, { session: options.session })).insertedId;
          result.insertedCount++;
        } else if (kind === 'deleteOne') {
          result.deletedCount += (await this.deleteOne(op.filter, { session: options.session })).deletedCount;
        } else if (kind === 'deleteMany') {
          result.deletedCount += (await this.deleteMany(op.filter, { session: options.session })).deletedCount;
        } else throw new Error(`fake-mongo: bulk operation ${kind} is not supported`);
      } catch (error) {
        if (typeof error?.code !== 'number') throw error;
        throw Object.assign(new Error(error.message), {
          name: 'MongoBulkWriteError',
          code: error.code,
          writeErrors: [{ index, code: error.code, errmsg: error.message }],
          result,
        });
      }
    }
    return result;
  }

  // The TTL monitor's pass: a document whose indexed date is `expireAfterSeconds` behind the server's clock goes.
  expire() {
    const now = this.#clock().getTime();
    let taken = 0;
    for (const index of this.#indexes.values()) {
      if (index.ttl === null) continue;
      for (const doc of [...this.docs.values()]) {
        const at = valueAt(doc, index.fields[0]);
        if (!(at instanceof Date) || at.getTime() + index.ttl * 1000 > now) continue;
        this.#change(doc._id, undefined, undefined);
        taken++;
      }
    }
    return taken;
  }

  async createIndex(keys, options = {}) {
    for (const option of Object.keys(options)) {
      if (option !== 'unique' && option !== 'expireAfterSeconds') {
        throw new Error(`fake-mongo: index option ${option} is not supported`);
      }
    }
    const fields = Object.keys(keys);
    const name = fields.map((field) => `${field}_${keys[field]}`).join('_');
    const unique = options.unique === true;
    const ttl = options.expireAfterSeconds ?? null;
    if (ttl !== null && fields.length !== 1) {
      throw serverError(
        'TTL indexes are single-field indexes, compound indexes do not support TTL',
        67,
        'CannotCreateIndex',
      );
    }
    const held = this.#indexes.get(name);
    if (held !== undefined) {
      if (held.unique !== unique || held.ttl !== ttl) {
        throw serverError(
          `An existing index has the same name as the requested index: ${name}`,
          86,
          'IndexKeySpecsConflict',
        );
      }
      return name;
    }
    const index = { fields, unique, ttl, held: new Map() };
    if (unique) {
      for (const [key, doc] of this.docs) {
        const tuple = tupleOf(doc, fields);
        if (index.held.has(tuple)) {
          const keyValue = {};
          for (const field of fields) keyValue[field] = valueAt(doc, field) ?? null;
          throw duplicate(this.#namespace, name, keyValue);
        }
        index.held.set(tuple, key);
      }
    }
    this.#indexes.set(name, index);
    this.created = true;
    return name;
  }

  watch(pipeline = [], options = {}) {
    let filter = null;
    const excluded = [];
    for (const stage of pipeline) {
      const keys = Object.keys(stage);
      if (keys.length !== 1) throw new Error('fake-mongo: a pipeline stage is one operator');
      if (keys[0] === '$match') filter = stage.$match;
      else if (keys[0] === '$project') {
        for (const [path, on] of Object.entries(stage.$project)) {
          if (on !== 0) throw new Error(`fake-mongo: $project ${path}: exclusions only`);
          excluded.push(path);
        }
      } else throw new Error(`fake-mongo: change stream stage ${keys[0]} is not supported`);
    }
    const lookup = options.fullDocument === 'updateLookup';
    const before = options.fullDocumentBeforeChange ?? 'off';
    if (!BEFORE_CHANGE.has(before)) throw new Error(`fake-mongo: fullDocumentBeforeChange ${before} is not supported`);
    return new FakeChangeStream(this, { filter, excluded, lookup, before, clock: this.#clock });
  }

  /** As the server makes it: what `createCollection` asks of a collection not there yet. */
  create(options) {
    this.created = true;
    this.preImages = options.changeStreamPreAndPostImages?.enabled === true;
  }

  async drop() {
    for (const doc of [...this.docs.values()]) this.#change(doc._id, undefined, undefined);
    this.#indexes.clear();
    this.created = false;
    this.preImages = false;
    return true;
  }
}

class FakeSession {
  inTransaction = false;
  undo = [];
  events = [];
  // The client's turn: one transaction of the client at a time.
  #serialize;
  constructor(serialize = (task) => task()) {
    this.#serialize = serialize;
  }
  // The driver's own loop: a callback that fails with an error labelled TransientTransactionError — a write
  // conflict, a server away — is run again (for two minutes of its own on the driver; for as long as it fails here).
  withTransaction(fn) {
    return this.#serialize(async () => {
      for (;;) {
        try {
          return await this.#transaction(fn);
        } catch (error) {
          if (typeof error?.hasErrorLabel !== 'function' || !error.hasErrorLabel('TransientTransactionError')) {
            throw error;
          }
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      }
    });
  }
  async #transaction(fn) {
    this.inTransaction = true;
    this.undo = [];
    this.events = [];
    try {
      const value = await fn(this);
      this.inTransaction = false;
      for (const [collection, event, preImage] of this.events) collection.publish(event, preImage);
      return value;
    } catch (error) {
      this.inTransaction = false;
      for (let i = this.undo.length - 1; i >= 0; i--) {
        const [collection, key, before] = this.undo[i];
        collection.restore(key, before);
      }
      throw error;
    } finally {
      this.undo = [];
      this.events = [];
    }
  }
  async endSession() {}
}

const CREATE_OPTIONS = new Set(['changeStreamPreAndPostImages']);

class FakeDb {
  #collections = new Map();
  #clock;
  #server;
  databaseName;
  constructor(name, clock = () => new Date(), server = { version: '7.0.12' }) {
    this.databaseName = name;
    this.#clock = clock;
    this.#server = server;
  }
  collection(name) {
    let collection = this.#collections.get(name);
    if (collection === undefined) {
      this.#collections.set(name, (collection = new FakeCollection(name, this.#clock, this.databaseName)));
    }
    return collection;
  }
  // The TTL monitor's pass over the database's collections.
  expire() {
    let taken = 0;
    for (const collection of this.#collections.values()) taken += collection.expire();
    return taken;
  }
  // The server's major version: what an option of 6.0 asks.
  #major() {
    return Number.parseInt(this.#server.version, 10);
  }
  async createCollection(name, options = {}) {
    for (const option of Object.keys(options)) {
      if (!CREATE_OPTIONS.has(option)) {
        throw new Error(`fake-mongo: createCollection option ${option} is not supported`);
      }
    }
    if (options.changeStreamPreAndPostImages !== undefined && this.#major() < 6) {
      throw serverError(
        "BSON field 'create.changeStreamPreAndPostImages' is an unknown field.",
        40415,
        'Location40415',
      );
    }
    const collection = this.collection(name);
    if (collection.created) {
      throw serverError(`Collection ${this.databaseName}.${name} already exists.`, 48, 'NamespaceExists');
    }
    collection.create(options);
    return collection;
  }
  #buildInfo() {
    const versionArray = this.#server.version.split('.').map(Number);
    while (versionArray.length < 4) versionArray.push(0);
    return { version: this.#server.version, versionArray, ok: 1 };
  }
  async command(command) {
    const [name] = Object.keys(command);
    if (name === 'buildInfo' || name === 'buildinfo') return this.#buildInfo();
    if (name === 'ping') return { ok: 1 };
    if (name === 'collMod') {
      const collection = this.#collections.get(command.collMod);
      if (collection === undefined || !collection.created) {
        throw serverError(`ns does not exist: ${this.databaseName}.${command.collMod}`, 26, 'NamespaceNotFound');
      }
      for (const option of Object.keys(command)) {
        if (option !== 'collMod' && !CREATE_OPTIONS.has(option)) {
          throw new Error(`fake-mongo: collMod option ${option} is not supported`);
        }
      }
      if (command.changeStreamPreAndPostImages !== undefined) {
        collection.preImages = command.changeStreamPreAndPostImages.enabled === true;
      }
      return { ok: 1 };
    }
    throw new Error(`fake-mongo: command ${name} is not supported`);
  }
  /** The admin database's two asks the engine makes: the server's build, and a command. */
  admin() {
    return { serverInfo: async () => this.#buildInfo(), command: (command) => this.command(command) };
  }
  async dropDatabase() {
    for (const collection of this.#collections.values()) await collection.drop();
    this.#collections.clear();
    return true;
  }
  /** The collections the server has (`{ name }` filters), as the driver's cursor answers them: name, type, options. */
  listCollections(filter = {}) {
    for (const key of Object.keys(filter)) {
      if (key !== 'name') throw new Error(`fake-mongo: listCollections filter ${key} is not supported`);
    }
    const listed = [];
    for (const [name, collection] of this.#collections) {
      if (!collection.created || (filter.name !== undefined && filter.name !== name)) continue;
      const options = collection.preImages ? { changeStreamPreAndPostImages: { enabled: true } } : {};
      listed.push({ name, type: 'collection', options });
    }
    return { toArray: async () => listed };
  }
}

class FakeMongoClient {
  #dbs = new Map();
  // How far the server's clock is past the real one — what `advance(ms)` moves.
  #skew = 0;
  #server;
  // The transactions of every session of the client, one after another.
  #turn = Promise.resolve();
  closed = false;
  /** `version`: the server's, what `buildInfo` answers (7.0 by default). */
  constructor({ version = '7.0.12' } = {}) {
    this.#server = { version };
  }
  db(name = 'test') {
    let db = this.#dbs.get(name);
    if (db === undefined) {
      this.#dbs.set(name, (db = new FakeDb(name, () => new Date(realNow() + this.#skew), this.#server)));
    }
    return db;
  }
  /** Moves the server's clock (`$$NOW`) forward by `ms`, the client's untouched. */
  advance(ms) {
    this.#skew += ms;
  }
  /** One pass of the server's TTL monitor over every collection: how many documents it took. */
  expire() {
    let taken = 0;
    for (const db of this.#dbs.values()) taken += db.expire();
    return taken;
  }
  startSession() {
    return new FakeSession((task) => {
      const run = this.#turn.then(task);
      // The next turn waits for this one, whatever it came to: its failure is its caller's.
      this.#turn = run.catch(() => null);
      return run;
    });
  }
  async connect() {
    return this;
  }
  async close() {
    this.closed = true;
  }
}

/** A fresh in-memory MongoDB client; `version` the server's (7.0 by default). */
const createFakeMongo = (options = {}) => new FakeMongoClient(options);

module.exports = { createFakeMongo, FakeMongoClient, FakeDb, FakeCollection, FakeObjectId, matches };
