'use strict';

// The cursors of @alexify/syncom/mql, in the MongoDB driver's shapes: `FindCursor` (what `find()` answers) and
// `AggregationCursor` (what `aggregate()` answers), one iteration each over documents an async iterable hands out —
// `next()`, `tryNext()`, `hasNext()`, `toArray()`, `forEach(fn)` (`false` back stops it), `map(fn)`, `rewind()`,
// `close()`, `for await`. A FindCursor's `sort()`, `skip()`, `limit()` and `project()` shape it until its first read
// and refuse after (an ArgumentError, as the driver's cursor in use), each spec handed to the check its database
// holds a call to (`check`, a pattern in a projection: the method's door was passed before it); `clone()` is a new
// one, unread. What a cursor reads, and how, is mql.js's. Requires argument-errors.js only.

const { ArgumentError } = require('../argument-errors.js');

// What a subclass asks of the cursor it extends: whether it was read (a builder refuses then).
const IS_READ = Symbol('mql.isRead');

class MqlCursor {
  // `() => AsyncIterable` of the documents; `() => Promise<documents>` for all of them at once (a toArray() of a
  // cursor not read yet), or null.
  #open;
  #all;
  #iterator = null;
  #ahead = [];
  #isDone = false;
  #isClosed = false;
  #transforms = [];

  constructor(open, all = null) {
    this.#open = open;
    this.#all = all;
  }

  /** Whether `close()` was called (`rewind()` opens it again). */
  get closed() {
    return this.#isClosed;
  }

  get [IS_READ]() {
    return this.#iterator !== null || this.#isDone || this.#ahead.length > 0;
  }

  #transform(doc) {
    let out = doc;
    for (let i = 0; i < this.#transforms.length; i++) out = this.#transforms[i](out);
    return out;
  }

  /** Whether a document is left. */
  async hasNext() {
    if (this.#ahead.length > 0) return true;
    if (this.#isClosed || this.#isDone) return false;
    this.#iterator ??= this.#open()[Symbol.asyncIterator]();
    const step = await this.#iterator.next();
    if (step.done) {
      this.#isDone = true;
      return false;
    }
    this.#ahead.push(step.value);
    return true;
  }

  /** The next document, or null past the last. */
  async next() {
    if (!(await this.hasNext())) return null;
    return this.#transform(this.#ahead.shift());
  }

  /** The next document, or null: `next()` (a syncom cursor is never tailable). */
  tryNext() {
    return this.next();
  }

  /** Every document left, in order. */
  async toArray() {
    const out = [];
    if (this.#all !== null && !this[IS_READ] && !this.#isClosed) {
      const docs = await this.#all();
      this.#isDone = true;
      for (let i = 0; i < docs.length; i++) out.push(this.#transform(docs[i]));
      return out;
    }
    while (await this.hasNext()) out.push(await this.next());
    return out;
  }

  /** `fn(doc)` for every document left, in order; one that answers `false` stops there. */
  async forEach(fn) {
    if (typeof fn !== 'function') throw new ArgumentError('forEach() takes a function');
    while (await this.hasNext()) {
      if ((await fn(await this.next())) === false) return;
    }
  }

  /** The documents handed out through `fn` from here — before the first read; the cursor itself back. */
  map(fn) {
    if (typeof fn !== 'function') throw new ArgumentError('map() takes a function');
    this.#idle('map');
    this.#transforms.push(fn);
    return this;
  }

  #idle(method) {
    if (this[IS_READ]) throw new ArgumentError(`${method}(): the cursor was read already — rewind() it first`);
  }

  /** The cursor as it was before its first read: read again from the start, open again. */
  rewind() {
    this.#stop();
    this.#ahead = [];
    this.#isDone = false;
    this.#isClosed = false;
  }

  #stop() {
    const iterator = this.#iterator;
    this.#iterator = null;
    return iterator?.return?.();
  }

  /** Stops the cursor: what is left is never read. */
  async close() {
    this.#isClosed = true;
    this.#ahead = [];
    await this.#stop();
  }

  async *[Symbol.asyncIterator]() {
    try {
      while (await this.hasNext()) yield await this.next();
    } finally {
      await this.close();
    }
  }
}

class FindCursor extends MqlCursor {
  #state;
  #read;
  #check;

  // `read(state)` answers `{ open, all }` for the cursor as `state` shapes it: `{ where, sort, skip, limit,
  // projection }`; `check(spec)` refuses what the database refuses of a spec a builder is handed, or null.
  constructor(read, state, check = null) {
    super(
      () => read(this.#state).open(),
      () => read(this.#state).all(),
    );
    this.#read = read;
    this.#state = state;
    this.#check = check;
  }

  #shaping(method, key, value) {
    if (this[IS_READ]) throw new ArgumentError(`${method}(): the cursor was read already — rewind() it first`);
    this.#check?.(value);
    this.#state = { ...this.#state, [key]: value };
    return this;
  }

  /** The order: `{ field: 1 | -1 }`, `[[field, 1]]`, or a field and its direction. */
  sort(spec, direction) {
    return this.#shaping('sort', 'sort', direction === undefined ? spec : [[spec, direction]]);
  }

  skip(count) {
    if (!Number.isSafeInteger(count) || count < 0) throw new ArgumentError('skip() takes a non-negative integer');
    return this.#shaping('skip', 'skip', count);
  }

  /** At most `count` documents: 0 is no limit, a negative count its absolute value, as the driver's. */
  limit(count) {
    if (!Number.isSafeInteger(count)) throw new ArgumentError('limit() takes an integer');
    return this.#shaping('limit', 'limit', count);
  }

  project(spec) {
    return this.#shaping('project', 'projection', spec);
  }

  /** A new cursor of the same shape, not read yet. */
  clone() {
    return new FindCursor(this.#read, this.#state, this.#check);
  }
}

class AggregationCursor extends MqlCursor {}

module.exports = { MqlCursor, FindCursor, AggregationCursor };
