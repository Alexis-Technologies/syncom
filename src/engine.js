'use strict';

// The storage engine contract — what a database stores its bytes through.
// No requires beyond ./argument-errors.js, on purpose: this file is reached
// from the browser bundle, and scripts/size.js fails on any import that is not
// a relative file.
//
// An engine is a factory of databases, one object shared by every database
// that opens through it: `engine.open(path, options)` resolves to an
// `EngineDb`, `engine.remove(path)` takes every store of that database away.
// A database is a set of stores over one `path`:
//
//   kv       small named texts beside the records — node.json, schema.json, revoked.json,
//            tags.json, the keys, the lock, the registry, the chain's blocks —
//            `get/has/list/put/remove` by namespace and key; `create` where the
//            medium can make a key exclusively (the lock needs it); `list(ns, { prefix })`
//            MAY answer only the keys that begin with `prefix` (a range of the medium's index:
//            a name's tickets among every name's) — a hint, so its caller filters as well
//   records  the records by sid: `get(sid)` the stored record as the engine
//            holds it (`{ data, meta, encrypted, timestamp, block, gen?, type? }` — `type` the
//            collection of a tombstone, whose data is empty) with its `_id` beside,
//            `raw(sid)` its text as it was handed in (no `_id` in it), `getMany` (each
//            with its `_id`), `has`, `sids({ after, limit })` in sid order
//   pieces   the runs of a large block beside its record, `(sid, n)` → text; `getMany(sid, names)` → Map, one call
//   copies   a tag's copies of records, `(tag, sid)` → text
//   uniques  where `capabilities.uniques`: a unique key's reservations, `(entity, key,
//            value)` → the sid that holds the value — `get(entity, key, value)` that
//            sid or null, `list(entity, key, { after, limit })` `[[value, sid]…]`
//            in the medium's order of the values, after `after`, `count()` how
//            many the database holds, of every key; written by the write set alone
//   sweep    optional: the temporary files a crash left of the medium's own writes taken out, how many —
//            asked once by a writer's open, under the lock (the files engine over a backend that stages files)
//   log      the op log's medium (src/log.js owns the log itself)
//   write    one write set — records (each with the pieces it makes and drops),
//            kv puts and removals, copies, reservations (`uniques`: `drop` every
//            row of `[entity, key]`, `remove` the row of `[entity, key, value]` —
//            or `[entity, key, value, sid]`, the holder the remover judged: the
//            row goes only where it still names that sid — `put` `[entity, key,
//            value, sid]` over whatever holds it, in that order) — landed whole
//            where the medium has transactions
//            (`capabilities.atomicBatch`), in order otherwise, the reservations
//            before the kv puts and the records; it resolves `{ assigned }`, a
//            Map of the `_id` of every record it made new (empty where it made none)
//
// Where `capabilities.concurrent`, several instances write one database at once,
// each through a slot of its own: `open(path, { slot })` makes the handle's `log`
// the slot's (every other store is the path's, shared), a stored record answers
// its `rev` beside `_id` (a positive integer the engine counts up at every write
// of the record), a record row of a write set MAY carry the `rev` it was based on
// (0: the record must not exist) and `uniques.claim` `[entity, key, value, sid]`
// (a put only where no other sid holds the value) — a set where any of them moved
// lands nothing and fails ALX_ERR_WRITE_CONFLICT (`sids`, `uniques`); a removal
// MAY be `[sid, rev]`, the record removed only at the rev it was judged at
// (another rev, or no record, the same conflict); the log
// store's `append(…, { with })` lands a write set in the group's transaction;
// and a set answers `revs` beside `assigned`, sid → the rev each record it wrote
// now has. A slot is held by a named lock, and its handle is opened as that
// lock's HOLDER — `open(path, { slot, holder })`, `holder` what the lock answered
// (the engine's own `mutex()`, or `{ name, id }` of the kv lease): every writing
// transaction of the handle asks the medium first whether the lock is still that
// holder's, and lands nothing where it is not (ALX_ERR_LEASE_LOST, `slot`) — two
// holders of one slot are two writers under one origin.
//   estimate optional: `{ usage, quota }` in bytes, what the medium can say of
//            the room (`db.quota()` asks it; the files engine asks its volume)
//
// What a medium has beyond the stores, each named by a capability:
//
//   lock     where `capabilities.lock` is 'native': the engine's own lease on the
//            database (`lock(options)` → `{ release, gen?, expiresAt?, subscribe? }`),
//            every write of a lease another instance took since ALX_ERR_LEASE_LOST;
//            the core holds a lock key of `kv` otherwise (src/lock.js)
//   mutex    a named lock the engine holds itself (`mutex(name, options)` → `{ token,
//            release, holder }`), and `held(prefix)`, what is leased now, read and
//            never taken; src/named-lock.js holds a key of the `locks` namespace
//            where an engine has neither
//   changes  where `capabilities.changeStream`: `subscribe(listener)` hears what
//            another instance wrote (`{ records: sids }`; `{ error }` once, at its end)
//   catalog  where `capabilities.indexes`: the catalog's rows kept by the engine
//            (`load`, `save`; `rows()` where `capabilities.catalogRows`: the rows a
//            write set lands with its records)
//   blobs    where `capabilities.blobs`: attachments' bytes by their SHA-256
//            (src/blobs/door.js is the door of every such store)
//
// A record's `_id` is the medium's own, local name of the record's document —
// never replicated, never in an op, a meta, the log, a dump or a snapshot:
// another node holds the same sid under another `_id`. It is stable while the
// record lives in the medium, and a record removed and made again gets a new
// one, never one handed out before. One database answers one type: MongoDB the
// document's ObjectId as its 24 hex digits, every other engine a positive
// integer (SQLite the row's rowid; IndexedDB, memory, files a counter of the
// database). A record row of a write set MAY carry the `_id` the core read; the
// engine keeps a record's `_id` across writes from its own store where it has it
// at hand, else from the row — and a stored object's own `_id`, if it has one,
// is never the medium's. A row that names none MAY say `fresh: true`: the core
// read the medium for the sid, found no record, and nothing wrote it since (one
// writer's word: never said beside others) — an engine that would look for the
// `_id` of the row it overwrites need not, and gives the record a new one. What
// a local id is, is src/local-id.js (`isLocalId`).
//
// The files engine (src/files/files.js) is the one every fsi becomes; a
// native engine (memory, IndexedDB, SQLite, MongoDB) keeps rows, indexes and
// the log in its own structures. `capabilities` says what a medium can do, so
// the core asks nothing a medium lacks.

const { ArgumentError } = require('./argument-errors.js');

const METHODS = ['open', 'remove'];
const STORES = ['kv', 'records', 'pieces', 'copies', 'log', 'write', 'close'];

/** The capabilities every engine declares; an engine spreads its own over these. */
const CAPABILITIES = Object.freeze({
  // Every write set lands whole or not at all.
  atomicBatch: false,
  // The engine keeps the record indexes (a `catalog` on the database).
  indexes: false,
  // Another instance over the same database hears its writes (`changes`).
  changeStream: false,
  // `kv.create` makes a key exclusively (EEXIST when it is there).
  exclusiveCreate: false,
  // How a database is held by one instance: 'kv' through a lock key, 'native' through the engine's own lease.
  lock: 'kv',
  // Several instances may open one database at once (read-only followers).
  shared: false,
  // A `blobs` store for attachments: `get(digest)`, `has`, `list()`, `put(digest, bytes)`, `remove` — bytes by their
  // SHA-256; every store checks the digest and the bytes at its door (src/blobs/door.js: checkDigest, checkBlobBytes
  // within MAX_BLOB_BYTES) before the medium sees them.
  blobs: false,
  // The log's medium appends a line to a journal (a file per group otherwise).
  append: false,
  // A record read answers its `_id`, the medium's own, and a write set the ones it made (`assigned`). What an
  // application asks: the core takes an `_id` wherever one is answered and branches on nothing here.
  localId: false,
  // A `uniques` store of a unique key's reservations — `(entity, key, value)` → the sid that holds the value — and a
  // write set's `uniques` member landed with the rest (atomic where `atomicBatch`): what keeps a key unique in the
  // storage itself. False where a value may not lie in the clear (the at-rest wrapper): the catalog checks there.
  uniques: false,
  // Several instances write the database at once, each through a slot (`open(path, { slot })`: its own log): a record
  // answers its `rev`, a write set's row checks the one it was based on and `uniques.claim` the values it takes, the
  // log store lands a write set with its group (`append(…, { with })`) — ALX_ERR_WRITE_CONFLICT where another moved first.
  concurrent: false,
  // The catalog's rows ride in a write set (`catalog: { put: [[sid, row, rev?]…], remove: [sid…] }`, landed with the
  // records it writes: removed, then put) and are listed by `catalog.rows({ after, limit })` → `{ indexes, rows: [[sid,
  // row]…] }`: several writers keep the rows in step with the records, so an instance opens from them. A row put for
  // a record the same set MAKES takes the `_id` the engine gives the record (`row._id`); one that names a `rev` lands
  // only where the record is at that rev now — skipped otherwise, never a conflict (a row laid for a record read).
  catalogRows: false,
});

// The name of the first member an engine lacks, or null.
const missingEngineMethod = (value) => {
  if (typeof value !== 'object' || value === null) return METHODS[0];
  for (let i = 0; i < METHODS.length; i++) {
    if (typeof value[METHODS[i]] !== 'function') return METHODS[i];
  }
  if (typeof value.name !== 'string' || value.name.length === 0) return 'name';
  if (typeof value.capabilities !== 'object' || value.capabilities === null) return 'capabilities';
  return null;
};

/** Whether `value` is an engine: `open()`, `remove()`, a `name` and `capabilities`. */
const isEngine = (value) => missingEngineMethod(value) === null;

// What `createDatabase()` calls: the contract, refused with the member's name.
const checkEngine = (value, label) => {
  const missing = missingEngineMethod(value);
  if (missing !== null) throw new ArgumentError(`${label}: engine has no ${missing}`);
  return value;
};

// The name of the first store a database lacks, or null: `uniques` too where its capabilities say it keeps one.
const missingStore = (db) => {
  if (typeof db !== 'object' || db === null) return STORES[0];
  for (let i = 0; i < STORES.length; i++) {
    const name = STORES[i];
    const member = db[name];
    const ok =
      name === 'write' || name === 'close'
        ? typeof member === 'function'
        : typeof member === 'object' && member !== null;
    if (!ok) return name;
  }
  if (db.capabilities?.uniques === true && (typeof db.uniques !== 'object' || db.uniques === null)) return 'uniques';
  // Several writers over a lease of the engine's own: the slots held are its word alone (no lock key to read) — a
  // database of such an engine without `held` opened in one place and was ALX_ERR_LOCK_UNSUPPORTED in another.
  const isOwnLease = db.capabilities?.lock === 'native' && db.capabilities?.concurrent === true;
  if (isOwnLease && typeof db.mutex === 'function' && typeof db.held !== 'function') return 'held';
  return null;
};

// What `engine.open()` must have answered with.
const checkEngineDb = (db, label) => {
  const missing = missingStore(db);
  if (missing !== null) throw new ArgumentError(`${label}: the engine's database has no ${missing}`);
  return db;
};

/** The capabilities of an engine with the defaults filled in. */
const capabilitiesOf = (given) => Object.freeze({ ...CAPABILITIES, ...given });

// One namespace of a kv as a store of its own — `has/get/put/remove/list`,
// `create` where the kv has it: what the lock, the identity, the keys, the
// chain, the schema's version file, the registry and a catalog speak.
const kvNamespace = (kv, ns) => {
  const store = {
    has: (key) => kv.has(ns, key),
    get: (key) => kv.get(ns, key),
    put: (key, value, options) => kv.put(ns, key, value, options),
    remove: (key) => kv.remove(ns, key),
    list: (options) => kv.list(ns, options),
  };
  if (typeof kv.create === 'function') store.create = (key, value) => kv.create(ns, key, value);
  return store;
};

// Where a page of rows listed by sid goes on (`catalog.rows({ after, limit })`'s `next`): after the last sid READ —
// a row that does not parse left out of the page but not out of the count — while a page came full; null at the end.
const nextAfter = (sids, limit) => (Number.isFinite(limit) && sids.length >= limit ? sids[sids.length - 1] : null);

// The keys a `list(ns, { prefix })` may answer, as a range: `[prefix, its successor)` — the last code unit one up,
// which bounds every text that begins with `prefix` in the code unit order, UTF-8's and code points' alike — or
// null where there is none to take (no prefix, a last code unit of U+FFFF).
const prefixRange = (options) => {
  const prefix = options?.prefix;
  if (typeof prefix !== 'string' || prefix.length === 0) return null;
  const last = prefix.charCodeAt(prefix.length - 1);
  if (last === 0xffff) return null;
  return { from: prefix, to: `${prefix.slice(0, -1)}${String.fromCharCode(last + 1)}` };
};

// A directory of an fsi as the same store: for what still takes an fsi — a
// `Blockchain` of its own, `loadKeys(path, { fsi })`, the lock in a test.
const isAbsentFile = (error) => error?.code === 'ENOENT' || error?.name === 'NotFoundError';
const fsiNamespace = (fsi, dir) => {
  const store = {
    has: (key) => fsi.exists(dir, key),
    // A read, null where the file is not there (ENOENT; OPFS's NotFoundError): never an exists, then a read.
    get: (key) => fsi.read(dir, key).catch((error) => (isAbsentFile(error) ? null : Promise.reject(error))),
    put: (key, value, options) => fsi.write(dir, key, value, options),
    remove: (key) => fsi.remove(dir, key),
    list: () => fsi.list(dir),
  };
  if (typeof fsi.create === 'function') store.create = (key, value) => fsi.create(dir, key, value);
  return store;
};

// The kv namespaces a database writes besides a tag's (`tags/<tag>/index`):
// the one list `copyEngine` copies (`locks` excepted: a named lock is its
// holder's; `uniques` too: the keys reserved are derived, made again by the
// target's open — and the files engine keeps the reservations themselves
// there) and the files engine sweeps — a plugin that writes a namespace of
// its own adds it here.
const KV_NAMESPACES = Object.freeze([
  '',
  'keys',
  'blockchain',
  'index',
  'remote',
  'local',
  'pipeline',
  'tombstones',
  'shared',
  'connector',
  'uploads',
  'proofs',
  'nodes',
  'locks',
  'waits',
  'uniques',
]);

// A kv key, a tag's name, a piece's name: a text that names one thing and
// nothing else — no separator, no `.`/`..`, no control character, 255 at
// most — since the files engine makes a file of it and a served engine
// (src/engines/remote.js) takes it from the other side of a port. A
// namespace is a path of such keys (`tags/<tag>/index`), or `''` for the root.
const KEY_MAX = 255;
// The suffix of a temporary file an atomic write stages (src/fsi.js TMP): a key of it would be a file a listing
// passes over and the next holder's sweep takes away (review №12, S-8). Said here again: this module requires nothing
// of fsi.js.
const TMP = '.tmp~';
const isKvKey = (value) => {
  if (typeof value !== 'string' || value.length === 0 || value.length > KEY_MAX) return false;
  if (value === '.' || value === '..' || value.endsWith(TMP)) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || code === 0x2f || code === 0x5c) return false;
  }
  return true;
};
const isKvNamespace = (value) => {
  if (value === '') return true;
  if (typeof value !== 'string') return false;
  const parts = value.split('/');
  for (let i = 0; i < parts.length; i++) {
    if (!isKvKey(parts[i])) return false;
  }
  return true;
};
const checkKvKey = (ns, key, label) => {
  if (!isKvNamespace(ns)) throw new ArgumentError(`${label}: ${JSON.stringify(ns)} is not a namespace`);
  if (!isKvKey(key)) throw new ArgumentError(`${label}: ${JSON.stringify(key)} is not a key`);
};

// What every engine answers the same: a record the medium holds that is no
// record (ALX_ERR_INTEGRITY, `reason: 'unreadable'`, the parse error as `cause` where
// there is one), and a key `create` found held (EEXIST, as an fsi says it).
// No requires here: the error class is the caller's (src/errors.js).
const unreadableRecord = (SyncomError, sid, cause = null) =>
  new SyncomError(`Record ${sid} is unreadable`, { code: 'ALX_ERR_INTEGRITY', sid, cause, reason: 'unreadable' });
const eexist = (key) => Object.assign(new Error(`EEXIST: key already exists, ${key}`), { code: 'EEXIST' });

module.exports = {
  CAPABILITIES,
  isEngine,
  checkEngine,
  checkEngineDb,
  capabilitiesOf,
  kvNamespace,
  nextAfter,
  prefixRange,
  fsiNamespace,
  KV_NAMESPACES,
  isKvKey,
  isKvNamespace,
  checkKvKey,
  unreadableRecord,
  eexist,
};
