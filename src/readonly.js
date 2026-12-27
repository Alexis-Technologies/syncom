'use strict';

// Two views of an engine's database that stand between the core and its writes, in one shape.
//
// `readOnlyDb(db, refuse)` refuses every write — what `createDatabase({ readOnly })` opens over: a follower reads
// what another instance writes and lands, and alters nothing, not even the log's index. `refuse(what)` makes the
// error thrown (the core's ALX_ERR_READ_ONLY); the log's `append` fails its group through `onFail` as a medium that
// cannot write would, and a seal, a drop, an index or a scrub are nothing (the writer's log is the writer's to keep).
//
// `leasedDb(db, check)` lets every write through once `check(what)` says the lock key's lease still holds
// (src/lock.js): the lock key has no generation on the medium to refuse a stale holder, as MongoDB's fence does,
// so its holder fences itself — `check` throws once the lease is gone, and the write is refused before it reaches
// the medium; it answers a promise while the lease takes its lock again, and the write waits. Reads pass as they
// are in both — a unique key's reservations among them, which only a write set changes — and so does a kv write in
// the `locks` namespace (a named lock's) and in `waits` (the tickets of those who wait for one). No requires.

const NOTHING = async () => {};
// src/lock.js LOCKS_NAMESPACE and WAITS_NAMESPACE, kept here: this module requires nothing.
const LOCKS_NAMESPACE = 'locks';
const WAITS_NAMESPACE = 'waits';
const isMediums = (ns) => ns === LOCKS_NAMESPACE || ns === WAITS_NAMESPACE;
// A follower of SEVERAL writers keeps the key pairs it makes — the database's root holds none: a node of theirs is a
// slot's (`~<slot>/keys`) — here, in memory, written nowhere (a pair the plugins made fell as a write refused, and it
// did not open). Never a follower of one writer: the writer's pair is the one it reads, and one not there yet is a
// write refused, which /shared waits out (one made here met the writer's node.json as ALX_ERR_IDENTITY_MISMATCH).
const KEYS_NAMESPACE = 'keys';

// A log group refused: told through `onFail`, as a medium that cannot write tells it.
const appendFailed = (options, error) => {
  options.onFail(error);
  return Promise.resolve(false);
};

// The `keys` namespace of a follower's kv over the medium's: what it made kept in `kept`, read before the medium's.
const keepKeys = (kv, medium) => {
  const kept = new Map();
  const isKept = (ns, key) => ns === KEYS_NAMESPACE && kept.has(key);
  const { put, remove } = kv;
  kv.get = (ns, key) => (isKept(ns, key) ? Promise.resolve(kept.get(key)) : medium.get(ns, key));
  kv.has = (ns, key) => (isKept(ns, key) ? Promise.resolve(true) : medium.has(ns, key));
  kv.list = async (ns, options) => {
    const keys = await medium.list(ns, options);
    if (ns !== KEYS_NAMESPACE || kept.size === 0) return keys;
    const all = new Set(keys);
    for (const key of kept.keys()) all.add(key);
    return [...all].toSorted();
  };
  kv.put = (ns, key, value, options) => {
    if (ns !== KEYS_NAMESPACE) return put(ns, key, value, options);
    kept.set(key, `${value}`);
    return Promise.resolve();
  };
  kv.remove = (ns, key) => {
    if (ns !== KEYS_NAMESPACE) return remove(ns, key);
    kept.delete(key);
    return Promise.resolve();
  };
};

const gatedDb = (db, refuse, check, isKeeping = false) => {
  const isReadOnly = refuse !== null;
  // A write of `target`: refused (read-only), or asked of the lease first.
  const write = (target, name, what) => {
    if (isReadOnly) {
      return async () => {
        throw refuse(what);
      };
    }
    return function (...args) {
      let verdict;
      try {
        verdict = check(what);
      } catch (error) {
        return Promise.reject(error);
      }
      // The lease taken again past its fence: the write waits for the answer.
      if (verdict === undefined) return target[name](...args);
      return verdict.then(() => target[name](...args));
    };
  };
  // A write the log keeps for its writer: nothing on a follower.
  const logWrite = (name) => (isReadOnly ? NOTHING : write(db.log, name, `log.${name}`));
  // A named lock's keys are the medium's, not a write of the database: a follower takes one — and stands in line
  // for one — and so does a writer whose lease is being taken again (src/named-lock.js `acquireNamed`: the `locks`
  // namespace, and the `waits` namespace of those who wait).
  const kvWrite = (name) => {
    const gated = write(db.kv, name, `kv.${name}`);
    return (ns, ...args) => (isMediums(ns) ? db.kv[name](ns, ...args) : gated(ns, ...args));
  };
  const kv = {
    get: (ns, key) => db.kv.get(ns, key),
    has: (ns, key) => db.kv.has(ns, key),
    list: (ns, options) => db.kv.list(ns, options),
    put: kvWrite('put'),
    remove: kvWrite('remove'),
  };
  if (typeof db.kv.create === 'function') kv.create = kvWrite('create');
  if (isReadOnly && isKeeping) keepKeys(kv, db.kv);
  const log = {
    // Told it is a follower's load: a medium that tidies as it loads (the files journal) leaves the writer's files alone.
    load: isReadOnly ? () => db.log.load({ readOnly: true }) : (options) => db.log.load(options),
    // A plain dispatcher: where the lease holds — every write but the few past its fence — the group goes to the
    // log at once, with no promise of this wrapper's own between (it was an async function awaiting nothing: two
    // promises and a turn a write).
    append(entries, headers, options) {
      if (isReadOnly) return appendFailed(options, refuse('log.append'));
      let verdict;
      try {
        verdict = check('log.append');
      } catch (error) {
        return appendFailed(options, error);
      }
      if (verdict === undefined) return db.log.append(entries, headers, options);
      // Past the fence alone: the closures of the wait.
      return verdict.then(
        () => db.log.append(entries, headers, options),
        (error) => appendFailed(options, error),
      );
    },
    seal: logWrite('seal'),
    sealed: logWrite('sealed'),
    drop: logWrite('drop'),
    saveIndex: logWrite('saveIndex'),
    scrub: logWrite('scrub'),
    get journaled() {
      return db.log.journaled;
    },
    get sealedTo() {
      return db.log.sealedTo;
    },
    get open() {
      return db.log.open;
    },
    get segments() {
      return db.log.segments;
    },
    get corrupt() {
      return db.log.corrupt;
    },
    get health() {
      return db.log.health;
    },
  };
  const wrapped = {
    path: db.path,
    capabilities: db.capabilities,
    kv,
    records: db.records,
    pieces: {
      get: (sid, name) => db.pieces.get(sid, name),
      getMany: (sid, names) => db.pieces.getMany(sid, names),
      remove: write(db.pieces, 'remove', 'pieces.remove'),
    },
    copies: {
      get: (tag, sid) => db.copies.get(tag, sid),
      has: (tag, sid) => db.copies.has(tag, sid),
      sids: (tag) => db.copies.sids(tag),
      put: write(db.copies, 'put', 'copies.put'),
      remove: write(db.copies, 'remove', 'copies.remove'),
      drop: write(db.copies, 'drop', 'copies.drop'),
    },
    log,
    write: write(db, 'write', 'write'),
    close: () => db.close(),
  };
  if (db.fsi !== undefined) wrapped.fsi = db.fsi;
  // The temporary files a crash left, taken out by the one that writes the database: never a reader's.
  if (!isReadOnly && typeof db.sweep === 'function') wrapped.sweep = (options) => db.sweep(options);
  // A named lock the engine holds itself (MongoDB's): the medium's, as the `locks` namespace is.
  if (typeof db.mutex === 'function') wrapped.mutex = (name, options) => db.mutex(name, options);
  if (typeof db.held === 'function') wrapped.held = (prefix) => db.held(prefix);
  if (db.catalog !== undefined) {
    const save = isReadOnly ? NOTHING : write(db.catalog, 'save', 'catalog.save');
    wrapped.catalog = { load: () => db.catalog.load(), save };
    if (typeof db.catalog.rows === 'function') wrapped.catalog.rows = (options) => db.catalog.rows(options);
  }
  if (db.changes !== undefined) wrapped.changes = db.changes;
  if (typeof db.estimate === 'function') wrapped.estimate = () => db.estimate();
  if (db.blobs !== undefined) wrapped.blobs = gatedBlobs(db.blobs, write, isReadOnly);
  // A unique key's reservations are read here; they are written by a write set alone, gated as it is.
  if (db.uniques !== undefined) {
    wrapped.uniques = {
      get: (entity, key, value) => db.uniques.get(entity, key, value),
      list: (entity, key, options) => db.uniques.list(entity, key, options),
      count: () => db.uniques.count(),
    };
  }
  return Object.freeze(wrapped);
};

// The blobs store, gated as its database. A blob is content-addressed — a stale holder's put lays the same bytes —
// but a removal or a collect could take what the next holder's records name: every change to the store is a write.
// A keyspace that streams is read in pieces here too; a session and a collect are writes. A leased store keeps its
// URLs (what a follower's never offered).
const gatedBlobs = (store, write, isReadOnly) => {
  const blobs = {
    get: (digest) => store.get(digest),
    has: (digest) => store.has(digest),
    list: () => store.list(),
    put: write(store, 'put', 'blobs.put'),
    remove: write(store, 'remove', 'blobs.remove'),
  };
  if (typeof store.removeMany === 'function') blobs.removeMany = write(store, 'removeMany', 'blobs.removeMany');
  if (typeof store.read === 'function') {
    blobs.maxBytes = store.maxBytes;
    blobs.size = (digest) => store.size(digest);
    blobs.read = (digest, range) => store.read(digest, range);
    blobs.write = write(store, 'write', 'blobs.write');
    if (isReadOnly || typeof store.collect === 'function') blobs.collect = write(store, 'collect', 'blobs.collect');
  }
  if (!isReadOnly && store.presign !== undefined) blobs.presign = store.presign;
  if (!isReadOnly && store.publication !== undefined) blobs.publication = store.publication;
  return blobs;
};

/** An engine's database that refuses every write, `refuse(what)` the error. */
// `keepKeys`: a follower of several writers', whose key pairs are made in memory.
const readOnlyDb = (db, refuse, { keepKeys: isKeeping = false } = {}) => gatedDb(db, refuse, null, isKeeping);

/** An engine's database whose every write asks `check(what)` first: nothing, a promise to wait for, or a throw. */
const leasedDb = (db, check) => gatedDb(db, null, check);

module.exports = { readOnlyDb, leasedDb };
