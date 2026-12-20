'use strict';

// A Collection: an entity's records, `db.<Entity>` — what the application
// holds for a collection. It writes through the database's public API and
// the `[SOURCE]`/`[CURSOR]` seams (src/symbols.js) — the sid its data names
// through `namedSid` (src/schema/entity.js), a bulk as one transaction with
// a verdict per row — and nothing below them; an api plugin's collection
// methods (`[COLLECTION_METHODS]`: the MongoDB driver's of /mql) are bound
// to it at its making. The Document (a live view of one record) and the
// Reference live in src/document.js. An emitter (src/emitter.js, the events
// contained through src/hooks.js `notify`): `change` (`{ sid, action }`),
// `insert`, `update` and `remove` (`{ sid }`) from the catalog's action
// stream, told on a microtask after the landing — one listener of the
// catalog per collection, taken at the first `on()`, let go of with the
// last listener.

const { Emitter } = require('./emitter.js');
const { notify } = require('./hooks.js');
const { isPlainObject, MAX_BATCH } = require('./shape.js');
const { SOURCE, CURSOR, COLLECTION_METHODS, WARM } = require('./symbols.js');
const { SyncomError, ArgumentError, DataError } = require('./errors.js');
const { namedSid, sidReason } = require('./schema/entity.js');

// A bulk write's rows: an array of at most MAX_BATCH (one transaction).
const list = (method, rows) => {
  if (!Array.isArray(rows)) throw new ArgumentError(`${method}() takes an array`);
  if (rows.length > MAX_BATCH) {
    throw new ArgumentError(
      `${method}() takes at most ${MAX_BATCH} rows in one transaction (${rows.length} given): page the batch`,
    );
  }
  return rows;
};

// How many records `remove()` takes in one transaction.
const PAGE = 500;
// What `remove()` takes: anything else is a query handed to the wrong method.
const REMOVE_OPTIONS = new Set(['purge', 'actor', 'retries', 'retryFor']);

// A collection with no definition names its records by a `sid` field.
const LOOSE = Object.freeze({ sid: null, sidField: 'sid' });

// A row's own verdict — on its data, its sid, its collection — as against a failure of the batch
// (the disk, the log, the database closed), which fails the whole write.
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
const isOwnVerdict = (error) => error instanceof TypeError || ROW_CODES.has(error?.code);

class Collection extends Emitter {
  #storage;
  #name;
  // The catalog's subscription while anything listens, and what takes it off; the changes heard and not yet told.
  #unsubscribe = null;
  #queued = [];

  constructor(storage, name) {
    super();
    this.#storage = storage;
    this.#name = name;
    // The methods the api plugins put on every collection (`collection: { methods }`, src/writes.js) and the
    // collection's own `statics`, bound to it, hidden from enumeration.
    const methods = storage[COLLECTION_METHODS]?.methods ?? null;
    if (methods !== null) {
      for (const key of Object.keys(methods)) {
        Object.defineProperty(this, key, { value: methods[key].bind(this), enumerable: false, configurable: true });
      }
    }
    const statics = storage[SOURCE].definition(name)?.statics ?? null;
    if (statics !== null) {
      for (const key of Object.keys(statics)) {
        Object.defineProperty(this, key, { value: statics[key].bind(this), enumerable: false, configurable: true });
      }
    }
  }

  get name() {
    return this.#name;
  }

  /** The local documents under this collection's prefix (`<name>.<key>`) — the `local` plugin's. */
  get local() {
    return this.#storage.local.scoped(this.#name);
  }

  // What the catalog says of a record of this collection, heard inside the landing and told on a microtask after
  // it — the row in place by then, the landing never held by a listener: `change` with the action, then the
  // action's own event; contained like every event. The subscription goes once no listener is left.
  #hear(sid, action) {
    this.#queued.push(sid, action);
    if (this.#queued.length === 2) queueMicrotask(() => this.#tell());
  }

  #tell() {
    const queued = this.#queued;
    this.#queued = [];
    const { logger } = this.#storage;
    for (let i = 0; i < queued.length; i += 2) {
      notify(this, logger, 'change', { sid: queued[i], action: queued[i + 1] });
      notify(this, logger, queued[i + 1], { sid: queued[i] });
    }
    this.#unlisten();
  }

  #listen() {
    if (this.#unsubscribe !== null) return;
    this.#unsubscribe = this.#storage[SOURCE].subscribe(this.#name, (changed, sid, action) => this.#hear(sid, action));
  }

  // Nothing listens any more — `off()` of the last, a `once()` that fired — and the catalog's subscription goes.
  #unlisten() {
    if (this.#unsubscribe === null) return;
    const names = this.eventNames();
    for (let i = 0; i < names.length; i++) {
      if (this.listenerCount(names[i]) > 0) return;
    }
    this.#unsubscribe();
    this.#unsubscribe = null;
  }

  on(event, listener) {
    super.on(event, listener);
    this.#listen();
  }

  once(event, listener) {
    super.once(event, listener);
    this.#listen();
  }

  off(event, listener) {
    super.off(event, listener);
    this.#unlisten();
  }

  clear(event) {
    super.clear(event);
    this.#unlisten();
  }

  // A live record of another collection (or of none): what the catalog says
  // of `sid`. An unknown sid is not foreign — it is simply absent.
  #foreign(sid) {
    const row = this.#storage[SOURCE].row(sid);
    return row !== null && !row.gone && row.type !== this.#name;
  }

  #mine(sid) {
    if (this.#foreign(sid)) {
      throw new SyncomError(`Record ${sid} is not a ${this.#name}`, {
        code: 'ALX_ERR_NOT_FOUND',
        sid,
        entity: this.#name,
      });
    }
  }

  // A record of this collection, as the database writes it.
  #typed(method, data) {
    if (!isPlainObject(data)) throw new ArgumentError(`${method}() takes a plain object`);
    return { ...data, $type: this.#name };
  }

  // The sid a record's data names under this collection's definition — a
  // composite sid (its fields stay in the data), or the sid field's value (the
  // field leaves it) — with the data to write: `{ sid, data }`, as `namedSid`
  // derives it for every writer; a TypeError (ALX_ERR_INVALID_SID) when it names none.
  #named(method, data) {
    const def = this.#storage[SOURCE].definition(this.#name) ?? LOOSE;
    const named = namedSid(def, data);
    if (named === null) {
      throw new DataError(`${method}(): a ${this.#name} needs its sid under ${def.sidField || 'a sid field'}`, {
        code: 'ALX_ERR_INVALID_SID',
        details: {
          entity: this.#name,
          field: def.sidField || null,
        },
      });
    }
    if (named.sid === null) {
      throw new DataError(`${method}(): a ${this.#name} ${sidReason(named)}`, {
        code: 'ALX_ERR_INVALID_SID',
        details: {
          entity: this.#name,
          field: named.field,
        },
      });
    }
    return named;
  }

  // The sid a row's data names, where it names one and well — for a refused row's report; null otherwise.
  #knownSid(data) {
    if (!isPlainObject(data)) return null;
    const named = namedSid(this.#storage[SOURCE].definition(this.#name) ?? LOOSE, data);
    return named !== null && named.sid !== null ? named.sid : null;
  }

  /**
   * Writes a new record of this collection: under the sid its data names
   * (the entity's composite sid, or its sid field — a live record there is
   * `ALX_ERR_EXISTS`), else under a minted one. Resolves to the record's Document.
   */
  async insert(data, options = {}) {
    const sid = await this.#storage.insert(this.#typed('insert', data), options);
    return this.#storage.document(sid);
  }

  /**
   * Writes the record its data names (the composite sid, or the sid field —
   * a TypeError without one) whole, new or not: `set()` by the named sid.
   * Resolves to the record's Document.
   */
  async upsert(data, options = {}) {
    const named = this.#named('upsert', this.#typed('upsert', data));
    await this.#storage.set(named.sid, named.data, options);
    return this.#storage.document(named.sid);
  }

  /**
   * Writes the record its data names unless a live one is there already,
   * decided inside the queue; resolves to the Document either way — the
   * one written, or the one that was there (of this collection, or
   * `ALX_ERR_NOT_FOUND`).
   */
  async insertIfAbsent(data, options = {}) {
    const { sid, data: record } = this.#named('insertIfAbsent', this.#typed('insertIfAbsent', data));
    await this.#storage.transact(
      async (tx) => {
        if (await tx.has(sid)) return;
        await tx.set(sid, record, { actor: options.actor });
      },
      { actor: options.actor, retries: options.retries, retryFor: options.retryFor },
    );
    return this.document(sid);
  }

  // A bulk write: ONE transaction, a verdict per row — a row refused on its
  // own account (its validator, a unique key, its sid, its collection) goes
  // to `error` and the rest go on; a failure of the batch (the disk, the log)
  // throws and nothing lands. Resolves to `{ success, error }` — the sids
  // written, and `{ index, sid, data, error }` per refused row.
  async #bulk(method, rows, options, write, sidOf) {
    list(method, rows);
    const success = [];
    const error = [];
    try {
      await this.#storage.transact(
        async (tx) => {
          // Several writers run `fn` again after a conflict: the verdicts are the try's that landed.
          success.length = 0;
          error.length = 0;
          // The records of the rows that name their sid, read in ONE read of the engine: a point read a row else.
          const known = [];
          for (let i = 0; i < rows.length; i++) {
            const sid = sidOf(rows[i]);
            if (typeof sid === 'string') known.push(sid);
          }
          if (known.length > 0) await tx[WARM](known);
          for (let i = 0; i < rows.length; i++) {
            let sid = null;
            try {
              sid = await write(tx, rows[i]);
            } catch (cause) {
              if (!isOwnVerdict(cause)) throw cause;
              error.push({ index: i, sid: cause.sid ?? sid ?? sidOf(rows[i]), data: rows[i], error: cause });
              continue;
            }
            success.push(sid);
          }
        },
        { actor: options.actor, message: options.message, retries: options.retries, retryFor: options.retryFor },
      );
    } catch (cause) {
      // An afterWrite hook failed AFTER the rows landed: the verdicts are the caller's (the writes are durable), the
      // hook's failure the database's `error` event and a warning — never a rejection that loses which rows went.
      if (cause?.code !== 'ALX_ERR_HOOK_FAILED' || cause.hook !== 'afterWrite') throw cause;
      const { logger } = this.#storage;
      logger.warn({ event: 'hook.failed', hook: 'afterWrite', method, err: cause });
      notify(this.#storage, logger, 'error', cause);
    }
    const { otel } = this.#storage[SOURCE];
    if (otel.enabled) {
      otel.recordBulk('success', success.length);
      otel.recordBulk('error', error.length);
    }
    return { success, error };
  }

  /** Inserts every row as `insert()` would, as one transaction with a verdict per row. */
  bulkInsert(rows, options = {}) {
    return this.#bulk(
      'bulkInsert',
      rows,
      options,
      async (tx, data) => {
        const record = this.#typed('bulkInsert', data);
        const sid = await tx.insert(record, options);
        return sid;
      },
      (data) => this.#knownSid(data),
    );
  }

  /** Writes every row whole under the sid its data names, as one transaction with a verdict per row. */
  bulkUpsert(rows, options = {}) {
    return this.#bulk(
      'bulkUpsert',
      rows,
      options,
      async (tx, data) => {
        const named = this.#named('bulkUpsert', this.#typed('bulkUpsert', data));
        await tx.set(named.sid, named.data, options);
        return named.sid;
      },
      (data) => this.#knownSid(data),
    );
  }

  /** Deletes every sid of this collection, as one transaction with a verdict per row: an absent or foreign one is `ALX_ERR_NOT_FOUND`. */
  bulkRemove(sids, options = {}) {
    return this.#bulk(
      'bulkRemove',
      sids,
      options,
      async (tx, sid) => {
        if (typeof sid !== 'string') throw new ArgumentError('bulkRemove() takes sids');
        this.#mine(sid);
        if (!(await tx.has(sid))) {
          throw new SyncomError(`Record ${sid} not found`, { code: 'ALX_ERR_NOT_FOUND', sid, entity: this.#name });
        }
        await tx.delete(sid, options);
        return sid;
      },
      (sid) => (typeof sid === 'string' ? sid : null),
    );
  }

  /**
   * Deletes every record of the collection as it is when the call begins — tombstones that replicate, or with
   * `purge: true` purges scrubbed from the log, every file holding them rewritten once per page — in pages of 500,
   * each page one turn of the queue (an encrypted record, which has no op, is removed on its own); a record written
   * meanwhile stays, one a peer revived is not deleted again. Resolves to how many. The definition stays:
   * `removeCollection()` forgets it. Takes `{ purge, actor, retries, retryFor }` and nothing else:
   * `remove({ status: 'old' })` is a TypeError, not the collection gone — the matches of a query go through
   * `select(query).delete()`.
   */
  async remove(options = {}) {
    if (!isPlainObject(options)) {
      throw new ArgumentError('remove() takes an options object: { purge, actor, retries, retryFor }');
    }
    for (const key of Object.keys(options)) {
      if (REMOVE_OPTIONS.has(key)) continue;
      throw new ArgumentError(
        `remove() takes { purge, actor, retries, retryFor } and nothing else (${key} given): the matches of a query go through select(query).delete()`,
      );
    }
    const { purge = false, actor, retries, retryFor } = options;
    const tries = { actor, retries, retryFor };
    const source = this.#storage[SOURCE];
    // The sids as the call begins (the catalog's list, never edited): the pages come from it.
    const live = source.sids(this.#name);
    let removed = 0;
    let at = 0;
    while (at < live.length) {
      const sids = [];
      const sealed = [];
      for (; at < live.length && sids.length < PAGE; at++) {
        const row = source.row(live[at]);
        if (row === null || row.gone) continue;
        if (row.encrypted) sealed.push(live[at]);
        else sids.push(live[at]);
      }
      for (let i = 0; i < sealed.length; i++) await this.#storage.delete(sealed[i], tries);
      if (sids.length > 0) {
        if (purge) await source.purgeMany(sids, tries);
        else {
          await this.#storage.transact(async (tx) => {
            for (let i = 0; i < sids.length; i++) await tx.delete(sids[i], { actor });
          }, tries);
        }
      }
      removed += sids.length + sealed.length;
    }
    this.#storage.logger.info({ event: 'collection.remove', entity: this.#name, purge, removed });
    return { removed };
  }

  /** The record, or null when it is absent or belongs to another collection. */
  async get(sid, options = {}) {
    if (this.#foreign(sid)) return null;
    return this.#storage.get(sid, options);
  }

  /**
   * A cursor over this collection: `select(query).order(f).limit(n).fetch()` — the query plugin's. The collection's
   * sealed records are read, at the key holder, unless `{ sealed: false }` asks for the plain rows alone.
   */
  select(query, options = {}) {
    if (!isPlainObject(options)) throw new ArgumentError('select() takes a query and { sealed }');
    return this.#storage[CURSOR](this.#name, query, { sealed: options.sealed !== false });
  }

  /** How many records of this collection match `query`. */
  count(query, options) {
    return this.select(query, options).count();
  }

  /**
   * The records of `sids` that are live and of this collection, as a Map by
   * sid — one read of the engine for the ones not cached (`records.getMany`);
   * a sid absent, gone or of another collection is left out. To follow a
   * set of sids, `select({ sid: { $in: sids } }).watch(...)`.
   */
  async findBySids(sids) {
    if (!Array.isArray(sids)) throw new ArgumentError('findBySids() takes an array of sids');
    const found = await this.#storage[SOURCE].loadMany(sids);
    const out = new Map();
    for (const entry of found) {
      const sid = entry[0];
      const data = entry[1];
      if (data === null || data.$type !== this.#name) continue;
      out.set(sid, JSON.parse(JSON.stringify(data)));
    }
    return out;
  }

  /** The distinct values of `field` among the records matching `query` — the cursor's `distinct()`. */
  distinct(field, query) {
    return this.select(query).distinct(field);
  }

  /** The distinct values of `field` with how many records hold each — the cursor's `countBy()`. */
  countBy(field, query) {
    return this.select(query).countBy(field);
  }

  /** Replaces the record wholesale, stamped as this collection's. */
  async set(sid, data, options) {
    if (!isPlainObject(data)) throw new ArgumentError('set() takes a plain object');
    return this.#storage.set(sid, { ...data, $type: this.#name }, options);
  }

  async delete(sid, options = {}) {
    this.#mine(sid);
    return this.#storage.delete(sid, options);
  }

  async update(sid, delta, options = {}) {
    const isNamingType =
      isPlainObject(delta) && (Object.hasOwn(delta, '$type') || Object.hasOwn(delta.$set ?? {}, '$type'));
    if (isNamingType) throw new ArgumentError('$type is immutable; update() may not name it');
    this.#mine(sid);
    return this.#storage.update(sid, delta, options);
  }

  async unset(sid, fields, options = {}) {
    this.#mine(sid);
    return this.#storage.unset(sid, fields, options);
  }

  /** Changes the record by a function, inside the queue — the database's `modify()` for a record of this collection. */
  async modify(sid, fn, options = {}) {
    this.#mine(sid);
    return this.#storage.modify(sid, fn, options);
  }

  /** The live Document of `sid` — of this collection, or `ALX_ERR_NOT_FOUND`. */
  async document(sid) {
    this.#mine(sid);
    return this.#storage.document(sid);
  }
}

// The collection's writers that take data and answer a value — what a follower of `@alexify/syncom/shared` forwards
// to the leader (its SharedCollection keeps the same list; tests/shared.test.js holds the two equal). `modify()` and
// `remove()` are not among them: a function does not cross a wire, and a write by query is the leader's.
const COLLECTION_WRITERS = Object.freeze([
  'insert',
  'upsert',
  'insertIfAbsent',
  'set',
  'update',
  'unset',
  'delete',
  'bulkInsert',
  'bulkUpsert',
  'bulkRemove',
]);

module.exports = { ROW_CODES, Collection, COLLECTION_WRITERS };
