'use strict';

// Several instances over one database (@alexify/syncom/shared): the tabs of
// one browser profile over one IndexedDB, the workers of one process over one
// memory engine, the instances of one service over one MongoDB. One of them
// leads — a full `Database`, the one that writes, dials and hosts — and the
// others follow: each a `createDatabase({ readOnly: true })` over the same
// engine (one that is `shared`), reading what the leader lands and hearing it
// through the engine's change stream (a record whole: a follower's live
// Document says `update`, but a follower raises no `transaction` event and
// `observe()` hears nothing there — the facade has no `observe`), its writes
// forwarded to the leader over a channel (`{ call(method, args) }`: a wrpc
// client over a worker port, or anything carrying JSON). Leadership is an
// election (src/shared/election.js: Web Locks, or a heartbeat), re-armable:
// when the leader goes, a follower is granted the lock and opens the
// database as the leader in its place — the same node id, the same log —
// and every live thing made through this facade (`live`, `document`) is made
// again over the new instance; an elected instance that cannot open says
// ALX_ERR_PROMOTE_FAILED, yields the lock and asks again after a backoff. A write a
// follower sent while the leader went is tried again once a leader answers,
// within `failover` ms; past it, `ALX_ERR_LEADER_LOST`. `openShared({ createDatabase,
// ...options, channel, election })` — the database options are what
// `createDatabase` takes, `createDatabase` the one of the flavour in use (the
// core's or `/all`'s: nothing of the core is bundled here, as /branch opens
// through the parent's constructor) — requires emitter.js, errors.js, hooks.js, election.js, channel.js, sleep.js, many-writers.js only.

const { Emitter } = require('../emitter.js');
const { SyncomError, ArgumentError } = require('../errors.js');
const { manyWritersSaying } = require('../many-writers.js');
const { notify } = require('../hooks.js');
const { sleep } = require('../sleep.js');
const { elect } = require('./election.js');
const { isChannel, answerOf, unwrap, describe, revive } = require('./channel.js');

// syncom's own listener on an emitter of syncom's (src/symbols.js LISTEN): left by the application's bare `off()`.
const LISTEN = Symbol.for('syncom.listen');
const START = Symbol('start');
const WRITE = Symbol('write');
const READ = Symbol('read');
const CALL = Symbol('call');
const RAW_BLOBS = Symbol('rawBlobs');
const RAW_LOCKS = Symbol('rawLocks');
// What the locks plugin answers for a lock store over another handle of the engine (src/locks/locks.js).
const LOCKS_OVER = Symbol.for('syncom.locks.over');
// The methods the api plugins put on every collection, `{ methods, writers }` (src/symbols.js COLLECTION_METHODS):
// a SharedCollection lays them on itself — a reader run here, a writer forwarded as the collection's writers are.
const COLLECTION_METHODS = Symbol.for('syncom.collectionMethods');

// The database's writers a follower forwards; `transact` beside them, as a recorded batch.
const MUTATORS = Object.freeze([
  'insert',
  'saveData',
  'set',
  'update',
  'swap',
  'unset',
  'delete',
  'purge',
  'forget',
  'inc',
  'add',
  'remove',
  'splice',
  'push',
  'setAt',
  'move',
  'mark',
  'unmark',
  'unmarkById',
  'updateText',
  'insertEmbed',
  'updateBlock',
  'treeMove',
  'treeRemove',
  'applyPatches',
  'restore',
  'compact',
]);
// What a recorded transaction may call: the writers a transaction's api has, `insert` excepted (its sid is minted
// where it runs, which a follower's function never learns in time).
const TX_WRITERS = Object.freeze([
  'set',
  'update',
  'swap',
  'unset',
  'delete',
  'purge',
  'inc',
  'add',
  'remove',
  'splice',
  'push',
  'setAt',
  'move',
  'mark',
  'unmark',
  'unmarkById',
  'updateText',
  'insertEmbed',
  'updateBlock',
  'treeMove',
  'treeRemove',
]);
// The core's option of createState's first write (`update(sid, delta, { [CREATE]: true })`, src/symbols.js — the
// registry's symbol, so nothing of the core is required here). A symbol crosses no wire: a recorded `update` carrying
// it goes as `[name, args, { create: true }]`, the flag beside the args where a follower's own options never reach.
const CREATE = Symbol.for('syncom.create');
// The readers the facade answers from the current instance; everything else — a collection's queries among them —
// is the current `shared.db`'s.
const READERS = Object.freeze(['get', 'has', 'hasRecord', 'list', 'getCachedData']);
// A collection's writers a follower forwards (`collection` procedure: `[name, method, args]`) — the list of
// src/collection.js COLLECTION_WRITERS, kept here so nothing of the core is bundled; `insert`, `upsert` and
// `insertIfAbsent` answer the sid (a Document does not cross a wire), a bulk its verdicts with the errors described.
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
const ANSWER_SID = new Set(['insert', 'upsert', 'insertIfAbsent']);
const BULK = new Set(['bulkInsert', 'bulkUpsert', 'bulkRemove']);
// The collection's readers a SharedCollection answers from the current instance's collection.
const COLLECTION_READERS = Object.freeze(['get', 'select', 'count', 'findBySids', 'distinct', 'countBy', 'document']);
const LOCAL_WRITERS = new Set(['set', 'delete']);
// Every procedure `serve()` mounts: the writers, the recorded transaction and the three beside them.
const PROCEDURES = Object.freeze(MUTATORS.concat(['transact', 'collection', 'local', 'fetchBlob', 'attachment']));

const DEFAULT_GRACE = 50;
const DEFAULT_FAILOVER = 10_000;
const LOCKED_RETRIES = 40;
const LOCKED_STEP = 50;
// A promotion that failed asks for the lock again after LOCKED_STEP · 2^attempt ms, MAX_BACKOFF at most.
const MAX_BACKOFF = 5000;
// The answers a leader keeps for the calls tried again: per follower (its token), and how many followers.
const ANSWERS_KEPT = 256;
const TOKENS_KEPT = 64;
const CALL_ID_MAX = 128;
const NOOP = () => {};
const QUIET = { warn: NOOP, error: NOOP, info: NOOP, debug: NOOP };

// A forwarded call as the wire carries it: `{ id: '<token>:<n>', args, retry? }`, or null where it is none.
const callOf = (payload) => {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const { id, args, retry = false } = payload;
  if (typeof id !== 'string' || id.length === 0 || id.length > CALL_ID_MAX || !Array.isArray(args)) return null;
  if (typeof retry !== 'boolean') return null;
  const at = id.lastIndexOf(':');
  if (at <= 0) return null;
  return { id, token: id.slice(0, at), args, retry };
};

const notLeader = (path, what, hint = null) =>
  new SyncomError(
    `${what} is the leader's: the instance at ${path} follows${hint === null ? '' : ` — ${hint}`}`,
    hint === null ? { code: 'ALX_ERR_NOT_LEADER', path, what } : { code: 'ALX_ERR_NOT_LEADER', path, what, hint },
  );
const noCollection = (name) => new ArgumentError(`collection(): no collection ${String(name)}`);

// What a plugin's collection writer is called with, as JSON carries it: a RegExp (a filter's) as the `{ $regex,
// $options }` a query names it by, the rest as it is — a channel crosses JSON, and a RegExp crosses it as `{}`.
const portable = (value) => {
  if (value instanceof RegExp) return { $regex: value.source, $options: value.flags };
  if (Array.isArray(value)) {
    const out = [];
    for (let i = 0; i < value.length; i++) out.push(portable(value[i]));
    return out;
  }
  if (value === null || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return value;
  const out = {};
  for (const key of Object.keys(value)) {
    // An own `__proto__` key (a JSON body's) stays one: assigned, it was the copy's prototype and never crossed, so
    // the leader ran a filter less the condition the follower's own instance refuses.
    if (key === '__proto__') {
      Object.defineProperty(out, key, {
        value: portable(value[key]),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else out[key] = portable(value[key]);
  }
  return out;
};
// Whether `method` is a writer a plugin put on every collection of `db` (`[COLLECTION_METHODS].writers`).
const isPluginWriter = (db, method) => db[COLLECTION_METHODS]?.writers.includes(method) === true;

// The procedures beside the writers, as the leader runs them: a collection's writer by name, a local write, a blob
// fetched into the shared store — the arguments as the wire carries them, the answer a value that crosses it.
const collectionWrite = async (db, params) => {
  const name = params[0];
  const method = params[1];
  const args = params[2];
  const collection = db.collections[name];
  if (collection === undefined) throw noCollection(name);
  if (!COLLECTION_WRITERS.includes(method) && !isPluginWriter(db, method)) {
    throw new ArgumentError(`collection: ${String(method)} is not a writer`);
  }
  const out = await Reflect.apply(collection[method], collection, Array.isArray(args) ? args : []);
  if (ANSWER_SID.has(method)) return out.sid;
  if (BULK.has(method)) {
    const refused = [];
    for (let i = 0; i < out.error.length; i++) refused.push({ ...out.error[i], error: describe(out.error[i].error) });
    return { success: out.success, error: refused };
  }
  return out;
};
const localWrite = (db, params) => {
  const method = params[0];
  const args = params[1];
  if (!LOCAL_WRITERS.has(method)) throw new ArgumentError(`local: ${method} is not a writer`);
  const entry = Array.isArray(args) ? args : [];
  const key = entry[0];
  const value = entry[1];
  if (method === 'set' && typeof value === 'function') {
    throw new ArgumentError('local.set(key, fn) does not cross a wire');
  }
  return method === 'set' ? db.local.set(key, value) : db.local.delete(key);
};
const fetchBlob = async (db, params) => {
  const digest = params[0];
  const sid = params[1];
  const name = params[2];
  const { size } = await db.sync.fetchBlob(digest, { sid, name });
  return { length: size };
};
// What of an attachment is the leader's to do: `[method, sid, name, options]` — a URL to it (signed where the
// leader's store signs or publishes, or by a host it dials), and the mark that makes it public or takes that back.
const ATTACHMENT_CALLS = new Set(['url', 'publish', 'unpublish']);
const attachment = (db, params) => {
  const method = params[0];
  if (!ATTACHMENT_CALLS.has(method)) throw new ArgumentError(`attachment: unknown call ${String(method)}`);
  return db.attachments[method](params[1], params[2], params[3] ?? {});
};
const PROCEDURE = Object.freeze({ collection: collectionWrite, local: localWrite, fetchBlob, attachment });

// A bulk's verdicts as the wire carried them, the errors made again.
const revived = (verdicts) => {
  const error = [];
  for (let i = 0; i < verdicts.error.length; i++) {
    error.push({ ...verdicts.error[i], error: revive(verdicts.error[i].error) });
  }
  return { success: verdicts.success, error };
};
const closed = (path) => new SyncomError(`The shared database at ${path} is closed`, { code: 'ALX_ERR_CLOSED', path });

// A live Document of the current instance, made again over the next: `data()`, the `update` event (data, delta)
// — and once after a failover, with the data as the new instance reads it (delta null). A bind that failed is
// what `data()` throws, never a read of nothing.
const stopOf = async (stop, logger) => {
  if (stop === null || stop === undefined) return;
  try {
    const fn = await stop;
    if (typeof fn === 'function') fn();
  } catch (error) {
    logger().warn({ event: 'tabs.rebind.failed', err: error });
  }
};

const openShared = (options) => new Shared(options)[START]();

class SharedDocument extends Emitter {
  #sid;
  #doc = null;
  #error = null;
  #ready;
  #off;
  constructor(shared, sid, logger) {
    super();
    this.#sid = sid;
    let isFirst = true;
    this.#off = shared.live((db) => {
      const bound = db.document(sid).then((doc) => {
        this.#doc = doc;
        this.#error = null;
        const listener = (data, delta) => notify(this, logger(), 'update', data, delta);
        doc[LISTEN]('update', listener);
        if (!isFirst) {
          doc
            .data()
            .then((data) => notify(this, logger(), 'update', data, null))
            .catch((error) => logger().warn({ event: 'tabs.rebind.failed', sid, err: error }));
        }
        isFirst = false;
        return () => doc.off('update', listener);
      });
      this.#ready = bound.then(NOOP, (error) => {
        this.#error = error;
      });
      return bound;
    });
  }
  get sid() {
    return this.#sid;
  }
  /** The record as the current instance reads it; what the bind threw where it failed. */
  async data() {
    await this.#ready;
    if (this.#doc === null) throw this.#error ?? new ArgumentError(`document(${this.#sid}): not bound`);
    return this.#doc.data();
  }
  /** The instance's Document behind this one (null until the first is read). */
  get document() {
    return this.#doc;
  }
  close() {
    this.#off();
  }
}

// A collection of the shared database: its readers the current instance's collection's (asked at every call, so a
// failover changes nothing), its writers the leader's — run here where this instance leads, forwarded else — and
// answered the same on both roles: `insert`/`upsert`/`insertIfAbsent` the sid, a bulk its verdicts with the errors
// made again. `modify()` and `remove()` are the leader's alone: a function does not cross, a write by query is a
// read-modify-write the leader makes — ALX_ERR_NOT_LEADER on a follower, with the hint.
class SharedCollection {
  #shared;
  #name;
  constructor(shared, name) {
    this.#shared = shared;
    this.#name = name;
    // A plugin's collection methods (the MongoDB driver's of /mql): a writer forwarded with its arguments as JSON
    // carries them, a reader run here over the current instance's table — its `this` this facade, whose readers are
    // the current instance's — hidden from enumeration, as a Collection binds them.
    const table = shared.db[COLLECTION_METHODS] ?? null;
    const names = table === null ? [] : Object.keys(table.methods);
    for (let i = 0; i < names.length; i++) {
      const method = names[i];
      if (method in this) continue;
      const value = table.writers.includes(method)
        ? (...args) => this.#write(method, portable(args))
        : (...args) => Reflect.apply(this.#shared.db[COLLECTION_METHODS].methods[method], this, args);
      Object.defineProperty(this, method, { value, enumerable: false, configurable: true });
    }
  }
  get name() {
    return this.#name;
  }
  /** The current instance's collection: its cursors, documents and events. */
  get collection() {
    const collection = this.#shared.db.collections[this.#name];
    if (collection === undefined) throw noCollection(this.#name);
    return collection;
  }
  async #write(method, args) {
    const answer = await this.#shared[CALL]('collection', [this.#name, method, args]);
    return BULK.has(method) ? revived(answer) : answer;
  }
  /** `fn` over the record, inside the leader's queue: the leader's; on a follower ALX_ERR_NOT_LEADER — `update()` the fields instead. */
  modify(sid, fn, options) {
    if (!this.#shared.leader) {
      return Promise.reject(notLeader(this.#shared.path, 'modify()', 'read the record and update() its fields'));
    }
    return this.collection.modify(sid, fn, options);
  }
  /** Every record of the collection removed: the leader's; on a follower ALX_ERR_NOT_LEADER. */
  remove(options) {
    if (!this.#shared.leader) {
      return Promise.reject(notLeader(this.#shared.path, 'a write by query', 'delete() the sids on the leader'));
    }
    return this.collection.remove(options);
  }
  static {
    for (let i = 0; i < COLLECTION_READERS.length; i++) {
      const name = COLLECTION_READERS[i];
      SharedCollection.prototype[name] = function (...args) {
        const collection = this.collection;
        return Reflect.apply(collection[name], collection, args);
      };
    }
    for (let i = 0; i < COLLECTION_WRITERS.length; i++) {
      const name = COLLECTION_WRITERS[i];
      SharedCollection.prototype[name] = function (...args) {
        return this.#write(name, args);
      };
    }
  }
}

// The attachments of the shared database: `put` writes the blob into the shared store from either role — a blob is
// content-addressed and outside the write set, so a follower's put beside the leader is safe — and the register
// goes as a write (the leader's, or forwarded); `get` reads this instance's store and asks the leader to fetch what
// it lacks (`fetchBlob`: the bytes land in the shared store, read again here); `remove` is a forwarded `unset`.
class SharedAttachments {
  #shared;
  constructor(shared) {
    this.#shared = shared;
  }
  get #attachments() {
    return this.#shared.db.attachments;
  }
  async put(sid, name, bytes, options = {}) {
    const shared = this.#shared;
    if (shared.leader) return shared.db.attachments.put(sid, name, bytes, options);
    // The bytes into the shared store through a raw handle — in pieces where they come in pieces, never over the
    // channel — and the register forwarded.
    const blobs = await shared[RAW_BLOBS]();
    const { entry, field } = await this.#attachments.store(name, bytes, { ...options, blobs });
    await shared[WRITE]('update', [sid, { [field]: entry }]);
    return entry;
  }
  // A read on a follower that lacks the bytes: the leader fetches them into the shared store, and they are read here.
  async #read(how, sid, name, options) {
    const { fetch = true } = options;
    try {
      return await this.#attachments[how](sid, name, { ...options, fetch: false });
    } catch (error) {
      if (error?.code !== 'ALX_ERR_BLOB_NOT_FOUND' || fetch !== true || this.#shared.leader) throw error;
      await this.#shared[CALL]('fetchBlob', [error.digest, sid, name]);
      return this.#attachments[how](sid, name, { ...options, fetch: false });
    }
  }
  get(sid, name, options = {}) {
    if (this.#shared.leader) return this.#attachments.get(sid, name, options);
    return this.#read('get', sid, name, options);
  }
  stream(sid, name, options = {}) {
    if (this.#shared.leader) return this.#attachments.stream(sid, name, options);
    return this.#read('stream', sid, name, options);
  }
  // A URL is the leader's to get: a follower's database dials nobody. And the mark is a write, the leader's too.
  // What is public is decided where the copy is laid — by the LEADER's rule (`attachments({ isPublic })`): a rule
  // of the call is a function, which crosses no channel, so on a follower it is refused, never dropped on the way
  // (the leader would publish by its own rule, and the caller believe its own was asked).
  #leaders(method, sid, name, options) {
    if (typeof options?.isPublic === 'function' && !this.#shared.leader) {
      const message = `shared.attachments.${method}(): isPublic is the leader’s to decide — a function crosses no channel`;
      return Promise.reject(new ArgumentError(message));
    }
    const params = options === undefined ? [method, sid, name] : [method, sid, name, options];
    return this.#shared[CALL]('attachment', params);
  }
  url(sid, name, options = {}) {
    return this.#leaders('url', sid, name, options);
  }
  publish(sid, name, options) {
    return this.#leaders('publish', sid, name, options);
  }
  unpublish(sid, name) {
    return this.#shared[CALL]('attachment', ['unpublish', sid, name]);
  }
  has(sid, name) {
    return this.#attachments.has(sid, name);
  }
  list(sid) {
    return this.#attachments.list(sid);
  }
  /** The leader's sweep over the shared store; ALX_ERR_READ_ONLY on a follower (its puts in flight are not the leader's to see). */
  sweep(options) {
    return this.#attachments.sweep(options);
  }
  async remove(sid, name) {
    await this.#shared[WRITE]('unset', [sid, [this.#attachments.field(name)]]);
  }
}

// The local documents of the shared database: reads this instance's (`get`, `list`, `scoped`), writes the leader's —
// `set(key, value)` and `delete(key)` forwarded as the full key; `set(key, fn)` is refused on both roles (a function
// does not cross a wire, and the same code must not fail by the election). No `observe`: a follower's local store
// hears no leader's write (the kv namespace has no change stream), and a thing that would hear nothing is not offered.
class SharedLocal {
  #shared;
  #prefixes;
  constructor(shared, prefixes = []) {
    this.#shared = shared;
    this.#prefixes = prefixes;
  }
  get local() {
    return true;
  }
  // The current instance's store under the prefixes (each checked as `scoped` checks it).
  #store() {
    let store = this.#shared.db.local;
    for (let i = 0; i < this.#prefixes.length; i++) store = store.scoped(this.#prefixes[i]);
    return store;
  }
  #full(key) {
    if (typeof key !== 'string') throw new ArgumentError('local: a key is a text');
    return this.#prefixes.length === 0 ? key : `${this.#prefixes.join('.')}.${key}`;
  }
  get(key) {
    return this.#store().get(key);
  }
  list() {
    return this.#store().list();
  }
  set(key, value) {
    if (typeof value === 'function') {
      return Promise.reject(
        new ArgumentError('shared.local.set(key, fn) is not offered: set(key, value), or db.local.set on the leader'),
      );
    }
    return this.#shared[CALL]('local', ['set', [this.#full(key), value]]);
  }
  delete(key) {
    return this.#shared[CALL]('local', ['delete', [this.#full(key)]]);
  }
  scoped(prefix) {
    this.#store().scoped(prefix);
    return new SharedLocal(this.#shared, this.#prefixes.concat([prefix]));
  }
}

// The named locks of the shared database, over a handle of the engine the facade opens for them (once, closed with
// it): a lock this instance holds outlives a promotion or a demotion of it, and either role takes one.
class SharedLocks {
  #shared;
  #opening = null;
  #store = null;
  constructor(shared) {
    this.#shared = shared;
  }
  #open() {
    this.#opening ??= this.#shared[RAW_LOCKS]().then(
      (store) => {
        this.#store = store;
        return store;
      },
      (error) => {
        this.#opening = null;
        throw error;
      },
    );
    return this.#opening;
  }
  async request(name, options, fn) {
    const store = await this.#open();
    return store.request(name, options, fn);
  }
  query() {
    return this.#store === null ? { held: [], pending: [] } : this.#store.query();
  }
}

// What `live()`'s `make` answered: the stop function, or a promise of one — stopped when it is there.
class Shared extends Emitter {
  #make;
  #dial;
  #options;
  #electionOptions;
  #path;
  #grace;
  #failover;
  #election = null;
  #offLead = NOOP;
  #offLost = NOOP;
  #db = null;
  #isLeader = false;
  #isClosed = false;
  #closing = null;
  #isPromoting = false;
  #promotion = null;
  #attempts = 0;
  #retry = null;
  #generation = 0;
  #channel = null;
  #dialing = null;
  #calls = 0;
  #raw = null;
  #attachments = null;
  #local = null;
  #locks = null;
  // The locks' own handle of the engine and the store over it, or the promise of them.
  #lockStore = null;
  #lives = new Set();
  #waiters = [];
  // The counts `stats()` answers: the calls forwarded, tried again, lost, answered from what the leader kept; the
  // dials;
  // the changes of role.
  #stats = { forwarded: 0, retried: 0, lost: 0, answered: 0, dials: 0, promotions: 0, demotions: 0, yields: 0 };

  constructor(options) {
    super();
    if (options === null || typeof options !== 'object') {
      throw new ArgumentError('openShared() takes an options object');
    }
    const {
      createDatabase,
      channel = null,
      election = {},
      grace = DEFAULT_GRACE,
      failover = DEFAULT_FAILOVER,
      ...database
    } = options;
    if (typeof createDatabase !== 'function') {
      throw new ArgumentError('openShared(): createDatabase is required — the one of the flavour in use');
    }
    if (typeof database.path !== 'string' || database.path.length === 0) {
      throw new ArgumentError('openShared(): path is required');
    }
    // One leader writes and the others follow it: several writers each open the database themselves.
    const { writers } = database;
    if (writers === 'many' || (typeof writers === 'object' && writers !== null && writers.mode !== 'one')) {
      throw manyWritersSaying("openShared() is one writer's and its followers': writers: 'many' refuses it", 'shared');
    }
    if (channel !== null && typeof channel !== 'function') {
      throw new ArgumentError('openShared(): channel must be a function answering the channel to the leader');
    }
    if (election === null || typeof election !== 'object') {
      throw new ArgumentError('openShared(): election must be an object');
    }
    if (!Number.isFinite(grace) || grace < 0) {
      throw new ArgumentError('openShared(): grace must be a non-negative number');
    }
    if (!Number.isFinite(failover) || failover < 0) {
      throw new ArgumentError('openShared(): failover must be a non-negative number');
    }
    this.#make = createDatabase;
    this.#dial = channel;
    this.#options = database;
    this.#electionOptions = election;
    this.#path = database.path;
    this.#grace = grace;
    this.#failover = failover;
  }

  // The election, then the first instance: the leader where the grant comes within `grace` ms, a follower else —
  // one that waits for the leader's identity on a fresh path, and is promoted the moment the grant comes. A first
  // open that fails leaves nothing behind: the election released, the error thrown — `shared.db` is never null.
  async [START]() {
    this.#election = elect({ name: `syncom:leader:${this.#path}`, ...this.#electionOptions });
    try {
      let granted = this.#election.leader;
      if (!granted && this.#election.mode !== 'follower') {
        const lead = Promise.withResolvers();
        const unsubscribe = this.#election.onLead(lead.resolve);
        const waited = new AbortController();
        granted = await Promise.race([
          lead.promise.then(() => true),
          sleep(this.#grace, waited.signal).then(() => false),
        ]);
        waited.abort();
        unsubscribe();
      }
      if (granted) await this.#promote(true);
      else {
        await this.#follow(true);
        // The grant may have come while the follower opened: the facade promotes now, and at every grant after.
        if (this.#election.leader) await this.#promote(true);
      }
      this.#offLead = this.#election.onLead(() => void this.#promote(false).catch(NOOP));
      this.#offLost = this.#election.onLost(() => void this.#demote().catch(NOOP));
      return this;
    } catch (error) {
      this.#isClosed = true;
      this.#election.release();
      const db = this.#db;
      this.#db = null;
      if (db !== null) await this.#letGo('the database', db, db.logger);
      throw error;
    }
  }

  #logger() {
    return this.#db?.logger ?? QUIET;
  }

  // The telemetry writer of the current instance (`db.telemetry`: the contained one, every method on it) where it is
  // on, else null: what the facade counts its forwards and its changes of role through — nothing of the core required.
  #otel() {
    const writer = this.#db?.telemetry;
    return writer !== null && typeof writer === 'object' && writer.enabled === true ? writer : null;
  }

  /** The role, the generation, the election's mode and the counts: the calls forwarded, tried again, lost, answered from what the leader kept (a retry it saw), the dials, the changes of role. */
  stats() {
    return { leader: this.#isLeader, generation: this.#generation, mode: this.#election.mode, ...this.#stats };
  }

  #check() {
    if (this.#isClosed) throw closed(this.#path);
  }

  // A follower: read-only over the same engine, nothing of `sync` (a follower neither dials nor hosts), no lock. A
  // fresh path reads as ALX_ERR_READ_ONLY until the elected instance writes the identity — tried again every step while
  // this instance is not the one elected, within `failover` ms; past it, ALX_ERR_LEADER_LOST (reason `fresh`).
  async #follow(first) {
    const options = { readOnly: true };
    for (const key of Object.keys(this.#options)) {
      if (key !== 'sync' && key !== 'lock') options[key] = this.#options[key];
    }
    const deadline = Date.now() + this.#failover;
    let db = null;
    for (let attempt = 0; db === null; attempt++) {
      if (this.#isClosed) return;
      if (first && this.#election.leader) return;
      try {
        db = await this.#make(options);
      } catch (error) {
        if (error?.code !== 'ALX_ERR_READ_ONLY') throw error;
        if (Date.now() >= deadline) {
          throw new SyncomError(`No leader wrote the database at ${this.#path} within ${this.#failover} ms`, {
            code: 'ALX_ERR_LEADER_LOST',
            path: this.#path,
            reason: 'fresh',
            cause: error,
          });
        }
        await sleep(Math.min(this.#grace, LOCKED_STEP) || LOCKED_STEP);
      }
    }
    if (this.#isClosed) return void (await this.#letGo('the follower', db, db.logger));
    this.#db = db;
    this.#isLeader = false;
    this.#relay(db);
    notify(this, this.#logger(), 'follower', { path: this.#path, name: this.#nameOf(), generation: this.#generation });
  }

  #relay(db) {
    db[LISTEN]('error', (error) => notify(this, this.#logger(), 'error', error));
  }

  // Granted the lock: the database opened as the leader beside the follower (which holds no lock), the facade
  // moved to it, the live things made again, the follower closed. The database's own lock may still be the old
  // leader's for a moment: `ALX_ERR_LOCKED` is tried again, LOCKED_RETRIES times. An open that fails past the first is
  // ALX_ERR_PROMOTE_FAILED on `error`: the lock yielded (the next in line leads), asked for again after a backoff.
  async #promote(first) {
    if (this.#isClosed || this.#isLeader || this.#isPromoting) return;
    this.#isPromoting = true;
    const promoted = Promise.withResolvers();
    const done = promoted.resolve;
    this.#promotion = promoted.promise;
    try {
      let writer = null;
      for (let attempt = 0; writer === null; attempt++) {
        if (this.#isClosed) return;
        try {
          writer = await this.#make(this.#options);
        } catch (error) {
          if (error?.code !== 'ALX_ERR_LOCKED' || attempt >= LOCKED_RETRIES) throw error;
          await sleep(LOCKED_STEP);
        }
      }
      // Closed, or the election lost while the writer opened (two heartbeat leaders settling): the writer goes.
      if (this.#isClosed || !this.#election.leader) {
        return void (await this.#letGo('the writer', writer, writer.logger));
      }
      const old = this.#db;
      const channel = this.#channel;
      this.#db = writer;
      this.#isLeader = true;
      this.#channel = null;
      this.#attempts = 0;
      if (!first) {
        this.#generation++;
        this.#stats.promotions++;
        this.#otel()?.recordFailover('promoted');
      }
      this.#relay(writer);
      if (!first) this.#rebind();
      this.#logger().info({ event: 'tabs.promoted', path: this.#path, generation: this.#generation, first });
      notify(this, this.#logger(), 'leader', { path: this.#path, name: this.#nameOf(), generation: this.#generation });
      const waiters = this.#waiters;
      this.#waiters = [];
      for (let i = 0; i < waiters.length; i++) {
        waiters[i].signal?.removeEventListener?.('abort', waiters[i].onAbort);
        waiters[i].resolve();
      }
      if (old !== null) await this.#letGo('the follower', old);
      if (channel !== null) await Promise.resolve(channel.close?.()).catch(NOOP);
    } catch (error) {
      if (first) throw error;
      const attempt = this.#attempts++;
      const failed = new SyncomError(
        `Elected, but the database at ${this.#path} could not be opened as the leader (attempt ${attempt + 1})`,
        { code: 'ALX_ERR_PROMOTE_FAILED', path: this.#path, attempt, cause: error },
      );
      this.#logger().error({ event: 'tabs.promote.failed', path: this.#path, attempt, err: error });
      this.#stats.yields++;
      this.#otel()?.recordFailover('yielded');
      this.#election.yield();
      notify(this, this.#logger(), 'error', failed);
      if (!this.#isClosed) {
        this.#retry = setTimeout(
          () => {
            this.#retry = null;
            if (!this.#isClosed) this.#election.request();
          },
          // Jittered (±25 %): instances that failed to promote together ask again apart.
          Math.min(LOCKED_STEP * 2 ** attempt, MAX_BACKOFF) * (0.75 + Math.random() / 2),
        );
      }
    } finally {
      this.#isPromoting = false;
      this.#promotion = null;
      done();
    }
  }

  // A leader that lost the election (the heartbeat's two-leaders rule, a lock stolen): a follower again over the
  // same engine, the live things made again.
  async #demote() {
    // A loss while a promotion is in flight: the promotion sees it (the writer goes) or the swap is undone here.
    if (this.#promotion !== null) await this.#promotion;
    if (this.#isClosed || !this.#isLeader || this.#election.leader) return;
    const old = this.#db;
    try {
      await this.#follow(false);
    } catch (error) {
      // The election is another's and no follower opens: what stands here is the writer that lost it.
      this.#logger().error({ event: 'tabs.demote.failed', path: this.#path, err: error });
      return void notify(this, this.#logger(), 'error', error);
    }
    if (this.#isClosed) return;
    this.#generation++;
    this.#stats.demotions++;
    this.#otel()?.recordFailover('demoted');
    this.#logger().info({ event: 'tabs.demoted', path: this.#path, generation: this.#generation });
    this.#rebind();
    await this.#letGo('the writer', old);
  }

  // Every live thing made through the facade, made again over the current instance.
  #rebind() {
    for (const entry of this.#lives) {
      stopOf(entry.stop, () => this.#logger());
      try {
        entry.stop = entry.make(this.#db) ?? null;
      } catch (error) {
        entry.stop = null;
        this.#logger().warn({ event: 'tabs.rebind.failed', path: this.#path, err: error });
      }
    }
    notify(this, this.#logger(), 'rebind', { path: this.#path, name: this.#nameOf(), generation: this.#generation });
  }

  /** The current instance: the leader's `Database`, or a follower's read-only one. */
  get db() {
    this.#check();
    return this.#db;
  }
  /** Whether this instance leads now. */
  get leader() {
    return this.#isLeader;
  }
  isLeader() {
    return this.#isLeader;
  }
  get path() {
    return this.#path;
  }
  /** What the database is called: the current instance's name (src/database.js `name`). */
  get name() {
    return this.#nameOf();
  }
  // The current instance's name, else the one asked for, else the path.
  #nameOf() {
    return this.#db?.name ?? this.#options.name ?? this.#path;
  }
  /** Counted up at every change of instance (a promotion, a yield): what a live thing was made again at. */
  get generation() {
    return this.#generation;
  }
  /** How leadership is decided: `'locks'`, `'heartbeat'`, `'follower'` or `'alone'`. */
  get mode() {
    return this.#election.mode;
  }
  /** The election's: what names this instance's calls to the leader. */
  get token() {
    return this.#election.token;
  }
  get nodeId() {
    return this.db.nodeId;
  }
  /** Replication is the leader's: `ALX_ERR_NOT_LEADER` on a follower. */
  get sync() {
    this.#check();
    if (!this.#isLeader) throw notLeader(this.#path, 'sync');
    return this.#db.sync;
  }

  /** Resolves once this instance leads; rejects when it is closed first, or `signal` aborts. */
  waitForLeadership({ signal = null } = {}) {
    // A promise either way: after close() a rejection (ALX_ERR_CLOSED), never a throw.
    if (this.#isClosed) return Promise.reject(closed(this.#path));
    if (this.#isLeader) return Promise.resolve();
    // The signal's own reason (a TimeoutError of AbortSignal.timeout, say), as every other wait answers.
    if (signal?.aborted) return Promise.reject(signal.reason);
    const { promise, resolve, reject } = Promise.withResolvers();
    const waiter = { resolve, reject, signal, onAbort: null };
    if (signal) {
      waiter.onAbort = () => {
        const kept = [];
        for (let i = 0; i < this.#waiters.length; i++) {
          if (this.#waiters[i] !== waiter) kept.push(this.#waiters[i]);
        }
        this.#waiters = kept;
        reject(signal.reason);
      };
      signal.addEventListener?.('abort', waiter.onAbort, { once: true });
    }
    this.#waiters.push(waiter);
    return promise;
  }
  onLeader(listener) {
    this.on('leader', listener);
    return () => this.off('leader', listener);
  }

  /**
   * The collection named: its readers the current instance's, its writers the leader's — `insert`, `upsert` and
   * `insertIfAbsent` answer the sid on both roles, a bulk its verdicts; `modify()` and `remove()` on a follower are
   * ALX_ERR_NOT_LEADER. A collection that is not there is a TypeError.
   */
  collection(name) {
    if (this.db.collections[name] === undefined) throw noCollection(name);
    return new SharedCollection(this, name);
  }
  /** The attachments: `put` from either role (the blob into the shared store, the register the leader's), `get` fetching through the leader. */
  get attachments() {
    // ALX_ERR_PLUGIN_MISSING where the instance lacks the plugin, as `db.attachments` says it.
    if (this.db.attachments === undefined) throw new ArgumentError('shared.attachments: no attachments plugin');
    this.#attachments ??= new SharedAttachments(this);
    return this.#attachments;
  }
  /** The named locks, over a handle of the engine of their own: either role, through a change of instance. */
  get locks() {
    // ALX_ERR_PLUGIN_MISSING where the instance lacks the plugin, as `db.locks` says it.
    void this.db.locks;
    this.#locks ??= new SharedLocks(this);
    return this.#locks;
  }
  [RAW_LOCKS]() {
    if (this.#isClosed) return Promise.reject(closed(this.#path));
    this.#lockStore ??= this.#openLocks().catch((error) => {
      this.#lockStore = null;
      throw error;
    });
    return this.#lockStore.then((held) => held.store);
  }
  async #openLocks() {
    const locks = this.db.locks;
    const engine = this.#options.engine;
    if (engine === undefined || engine === null) {
      throw new ArgumentError('shared.locks needs the engine (openShared({ engine }))');
    }
    const raw = await engine.open(this.#path, { logger: this.#logger() });
    // The lease the application asked for: this instance's own database has none of it while it follows.
    return { raw, store: locks[LOCKS_OVER](raw, this.#options.lock) };
  }
  /** The local documents: reads this instance's, `set`/`delete` the leader's. */
  get local() {
    if (this.db.local === undefined) throw new ArgumentError('shared.local: no local plugin');
    this.#local ??= new SharedLocal(this);
    return this.#local;
  }
  // The engine's blobs store opened for this instance's own puts (a follower's database refuses a write): lazily,
  // ONCE, closed with the facade. What is kept is the PROMISE of the open: a handle kept only once it was open let
  // two puts that came together each open their own, and one was never closed — over IndexedDB a connection left
  // open, which holds up `deleteDatabase` for good. An open that fails is tried again by the next put.
  async [RAW_BLOBS]() {
    const opening = (this.#raw ??= this.#openRaw());
    try {
      return (await opening).blobs;
    } catch (error) {
      if (this.#raw === opening) this.#raw = null;
      throw error;
    }
  }

  async #openRaw() {
    const engine = this.#options.engine;
    if (engine === undefined || engine === null) {
      throw new ArgumentError('shared.attachments.put() on a follower needs the engine (openShared({ engine }))');
    }
    const raw = await engine.open(this.#path, { logger: this.#logger() });
    if (raw.blobs !== undefined) return raw;
    // No store to put into: the handle is given back, not left open behind the refusal.
    await this.#letGo('a handle of the engine', raw);
    throw new ArgumentError('shared.attachments: the engine has no blobs store (capabilities.blobs)');
  }

  /**
   * A live thing over the current instance, made again over the next: `make(db)` subscribes and answers what
   * stops it (or a promise of it). Answers the function that stops it for good.
   */
  live(make) {
    if (typeof make !== 'function') throw new ArgumentError('live() takes a function over the current database');
    this.#check();
    const entry = { make, stop: null };
    entry.stop = make(this.#db) ?? null;
    this.#lives.add(entry);
    return () => {
      if (this.#lives.delete(entry)) stopOf(entry.stop, () => this.#logger());
    };
  }
  /** A Document that follows the instance: re-read once after a failover. */
  document(sid) {
    this.#check();
    return new SharedDocument(this, sid, () => this.#logger());
  }
  [READ](name, args) {
    const db = this.db;
    return Reflect.apply(db[name], db, args);
  }

  async [WRITE](name, args) {
    this.#check();
    if (this.#isLeader) return Reflect.apply(this.#db[name], this.#db, args);
    return this.#forward(name, args);
  }

  // A procedure beside the writers (`collection`, `local`, `fetchBlob`, `attachment`): run here where this instance
  // leads, forwarded else.
  async [CALL](name, args) {
    this.#check();
    if (this.#isLeader) return PROCEDURE[name](this.#db, args);
    return this.#forward(name, args);
  }

  // The channel to the leader, dialed once for every write waiting on it: concurrent forwards share one dial.
  #channelOf() {
    if (this.#channel !== null) return Promise.resolve(this.#channel);
    this.#dialing ??= Promise.resolve()
      .then(() => {
        this.#stats.dials++;
        return this.#dial({ path: this.#path, generation: this.#generation });
      })
      .then((channel) => {
        this.#channel = channel;
        return channel;
      })
      .finally(() => {
        this.#dialing = null;
      });
    return this.#dialing;
  }

  // What this instance has done with, closed. Where that fails the facade goes on without it, and it is said: what it
  // held — a lock, a connection — may stand until the process ends, and whoever waits for it has no other word.
  async #letGo(what, held, logger = this.#logger()) {
    try {
      await held.close?.();
    } catch (error) {
      logger.warn({ event: 'tabs.close.failed', path: this.#path, what, err: error });
    }
  }

  // Broken, or its leader gone: that its close fails too is no news.
  async #dropChannel() {
    const channel = this.#channel;
    this.#channel = null;
    if (channel !== null) await Promise.resolve(channel.close?.()).catch(NOOP);
  }

  // A follower's write: carried to the leader as a CALL — `{ id: '<token>:<n>', args, retry }` — tried again while a
  // leader comes within `failover` ms (this instance's own, where the election made it so meanwhile), then
  // `ALX_ERR_LEADER_LOST`. At-least-once, deduplicated by the id: a call whose answer was lost goes again with `retry`,
  // and the leader that saw it answers from what it kept; one no leader saw (the leader changed) is
  // ALX_ERR_CALL_UNKNOWN there, ALX_ERR_LEADER_LOST with `maybeApplied` here — never run twice. A dial that fails sent
  // nothing (`retry` stays off); a call that rejects — a transport's error, a `TypeError` of a fetch among them — may
  // have reached the leader (`sent`, unless the transport says `sent: false`); a ALX_ERR_NOT_LEADER,
  // ALX_ERR_LEADER_LOST or ALX_ERR_CLOSED answer is from an instance that follows, or is going: tried again, and it
  // never marks a call sent.
  async #forward(name, args) {
    if (this.#dial === null) throw notLeader(this.#path, `${name}() without a channel to the leader`);
    const deadline = Date.now() + this.#failover;
    const id = `${this.#election.token}:${++this.#calls}`;
    let isSent = false;
    let cause = null;
    for (let attempt = 0; ; attempt++) {
      this.#check();
      if (this.#isLeader) return Reflect.apply(this.#db[name], this.#db, args);
      if (attempt > 0) {
        this.#stats.retried++;
        this.#otel()?.recordForward('retried');
      }
      let channel = null;
      try {
        channel = await this.#channelOf();
      } catch (error) {
        // The dial failed: nothing reached a leader.
        cause = error;
      }
      if (channel !== null && !isChannel(channel)) {
        this.#channel = null;
        throw new ArgumentError('openShared(): channel() must answer { call(method, args) }');
      }
      let answer = null;
      if (channel !== null) {
        try {
          answer = await channel.call(name, { id, args, retry: isSent });
        } catch (error) {
          cause = error;
          isSent = isSent || error?.sent !== false;
        }
      }
      if (answer !== null) {
        try {
          const value = unwrap(answer, name);
          this.#answered();
          return value;
        } catch (error) {
          const code = error?.code;
          if (code === 'ALX_ERR_CALL_UNKNOWN') {
            this.#lost();
            throw new SyncomError(
              `${name}() was tried again at a leader that never saw it: the leader changed, the first may have landed`,
              {
                code: 'ALX_ERR_LEADER_LOST',
                path: this.#path,
                method: name,
                id,
                attempts: attempt + 1,
                maybeApplied: true,
                cause: error,
              },
            );
          }
          // The instance that answered follows now, or is closing: the leader is another, dialed again.
          if (code !== 'ALX_ERR_NOT_LEADER' && code !== 'ALX_ERR_LEADER_LOST' && code !== 'ALX_ERR_CLOSED') {
            this.#answered();
            throw error;
          }
          cause = error;
        }
      }
      // The leader went: the channel dropped, a new one dialed once a leader answers.
      await this.#dropChannel();
      if (Date.now() >= deadline) {
        this.#lost();
        throw new SyncomError(`${name}() reached no leader of ${this.#path} within ${this.#failover} ms`, {
          code: 'ALX_ERR_LEADER_LOST',
          path: this.#path,
          method: name,
          id,
          attempts: attempt + 1,
          maybeApplied: isSent,
          cause,
        });
      }
      await sleep(Math.min(LOCKED_STEP * (attempt + 1), 1000));
    }
  }

  // A call the leader answered (a value or its refusal), and one lost to a change of leader.
  #answered() {
    this.#stats.forwarded++;
    this.#otel()?.recordForward('ok');
  }

  #lost() {
    this.#stats.lost++;
    this.#otel()?.recordForward('lost');
  }

  /**
   * On the leader, the database's own transaction. On a follower, a RECORDED one: `fn(tx)` runs here against a
   * recorder whose writers note the call and answer at once (`get`/`has` read this instance), and the batch is
   * carried to the leader as one transaction — so `fn` never reads what it wrote, and `insert` is refused (its sid
   * would be the leader's); `set(sid, data)` with a sid of your own instead.
   */
  async transact(fn, options = {}) {
    if (typeof fn !== 'function') throw new ArgumentError('transact() takes a function');
    this.#check();
    if (this.#isLeader) return this.#db.transact(fn, options);
    const ops = [];
    const tx = {
      get: (sid) => this.#db.get(sid),
      has: (sid) => this.#db.has(sid),
      insert: async () => {
        throw new ArgumentError(
          "transact() on a follower cannot insert(): the sid would be the leader's — set(sid, data) instead",
        );
      },
    };
    for (let i = 0; i < TX_WRITERS.length; i++) {
      const name = TX_WRITERS[i];
      tx[name] = async (...args) =>
        void ops.push(args[2]?.[CREATE] === true ? [name, args, { create: true }] : [name, args]);
    }
    const result = await fn(tx);
    if (ops.length > 0) await this.#forward('transact', [ops, options]);
    return result;
  }

  /**
   * The procedures a leader mounts for its followers (`defineRouter({ 'syncom-db': shared.serve() })`): one per writer
   * and `transact`, each taking a call `{ id, args, retry }` and answering a value — the result, or the error described
   * — never throwing; an instance that follows again answers `ALX_ERR_NOT_LEADER`. The answers are kept by call id,
   * ANSWERS_KEPT per follower and TOKENS_KEPT followers (in memory, this `serve()`'s): a call tried again is answered
   * from what was kept, in flight or done, and one tried again that this leader never saw is ALX_ERR_CALL_UNKNOWN —
   * never run. `ALX_ERR_NOT_LEADER` here on a follower. `access` is wrpc's: `'session'` by default — the leader's
   * writers are the application's own tabs', never a router's public face.
   */
  serve({ access = 'session' } = {}) {
    this.#check();
    if (!this.#isLeader) throw notLeader(this.#path, 'serve()');
    const answers = new Map();
    const keep = (token, id, answer) => {
      let kept = answers.get(token);
      if (kept === undefined) {
        if (answers.size >= TOKENS_KEPT) answers.delete(answers.keys().next().value);
        kept = new Map();
      } else answers.delete(token);
      answers.set(token, kept);
      kept.set(id, answer);
      if (kept.size > ANSWERS_KEPT) kept.delete(kept.keys().next().value);
    };
    const run = (method, fn) => async (context, payload) => {
      const call = callOf(payload);
      if (call === null) {
        return { ok: false, error: describe(new ArgumentError(`${method}: a call is { id, args, retry? }`)) };
      }
      const held = answers.get(call.token)?.get(call.id);
      if (held !== undefined) {
        this.#stats.answered++;
        this.#otel()?.recordForward('answered');
        return held;
      }
      if (this.#isClosed || !this.#isLeader) {
        return { ok: false, error: describe(notLeader(this.#path, 'a forwarded write')) };
      }
      if (call.retry) {
        const unknown = new SyncomError(
          `${method}: the call ${call.id} was tried again, and this leader never saw it`,
          { code: 'ALX_ERR_CALL_UNKNOWN', id: call.id, method },
        );
        return { ok: false, error: describe(unknown) };
      }
      const answer = answerOf(() => fn(call.args));
      keep(call.token, call.id, answer);
      return answer;
    };
    const procedures = {};
    for (let i = 0; i < MUTATORS.length; i++) {
      const name = MUTATORS[i];
      procedures[name] = { access, handler: run(name, (args) => Reflect.apply(this.#db[name], this.#db, args)) };
    }
    for (const name of Object.keys(PROCEDURE)) {
      procedures[name] = { access, handler: run(name, (args) => PROCEDURE[name](this.#db, args)) };
    }
    procedures.transact = {
      access,
      handler: run('transact', (params) => {
        const ops = params[0];
        const options = params[1];
        if (!Array.isArray(ops)) throw new ArgumentError('transact: a list of [method, args]');
        return this.#db.transact(async (tx) => {
          for (let i = 0; i < ops.length; i++) {
            const op = ops[i];
            const name = op[0];
            const args = op[1];
            const flags = op[2];
            if (!TX_WRITERS.includes(name) || typeof tx[name] !== 'function') {
              throw new ArgumentError(`transact: ${String(name)} is not a transaction writer`);
            }
            const list = Array.isArray(args) ? args : [];
            if (name === 'update' && flags?.create === true) list[2] = { ...list[2], [CREATE]: true };
            await Reflect.apply(tx[name], tx, list);
          }
        }, options ?? {});
      }),
    };
    return procedures;
  }

  /**
   * The live things stopped, the leadership waiters rejected (`ALX_ERR_CLOSED`), the channel closed, a promotion in
   * flight waited for, the instance closed — and the election let go of LAST, so the next leader opens after this one's
   * lock is gone.
   */
  close() {
    // The same close when called again, while it runs or after: a second call once returned before the first was done.
    this.#closing ??= this.#close();
    return this.#closing;
  }

  async #close() {
    this.#isClosed = true;
    if (this.#retry !== null) {
      clearTimeout(this.#retry);
      this.#retry = null;
    }
    this.#offLead();
    this.#offLost();
    for (const entry of this.#lives) stopOf(entry.stop, () => QUIET);
    this.#lives.clear();
    const waiters = this.#waiters;
    this.#waiters = [];
    for (let i = 0; i < waiters.length; i++) {
      waiters[i].signal?.removeEventListener?.('abort', waiters[i].onAbort);
      waiters[i].reject(closed(this.#path));
    }
    await this.#dropChannel();
    if (this.#promotion !== null) await this.#promotion;
    const db = this.#db;
    this.#db = null;
    this.#isLeader = false;
    try {
      // The locks first, then their handle: what they hold is let go of while the engine still answers.
      const locks = this.#lockStore === null ? null : await this.#lockStore.catch(() => null);
      this.#lockStore = null;
      if (locks !== null) {
        await this.#letGo('the named locks', locks.store, db?.logger);
        await this.#letGo('a handle of the engine', locks.raw, db?.logger);
      }
      if (db !== null) await db.close();
      // The handle of this instance's own puts: opened, or on its way — awaited, then closed.
      const raw = this.#raw === null ? null : await this.#raw.catch(() => null);
      this.#raw = null;
      if (raw !== null) await this.#letGo('a handle of the engine', raw, db?.logger);
    } finally {
      this.#election?.release();
    }
  }

  static {
    for (let i = 0; i < READERS.length; i++) {
      const name = READERS[i];
      Shared.prototype[name] = function (...args) {
        return this[READ](name, args);
      };
    }
    for (let i = 0; i < MUTATORS.length; i++) {
      const name = MUTATORS[i];
      Shared.prototype[name] = function (...args) {
        return this[WRITE](name, args);
      };
    }
  }
}

/** Opens the database as one of several instances: `await openShared({ createDatabase, path, engine, …, channel, election })`. */
module.exports = {
  elect,
  MUTATORS,
  TX_WRITERS,
  READERS,
  COLLECTION_WRITERS,
  PROCEDURES,
  openShared,
  SharedDocument,
  SharedCollection,
  SharedAttachments,
  SharedLocal,
  Shared,
};
