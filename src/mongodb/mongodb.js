'use strict';

// The MongoDB engine (@alexify/syncom/mongodb `mongoEngine()`): the engine
// contract of src/engine.js over one MongoDB database — the driver's client
// injected, never required (syncom takes no dependency). Twelve collections
// hold every database opened through the engine, each document keyed by the
// database's path first; a write set is a bulk write per collection it
// touches — inside one session transaction under `transactions: true` (a
// replica set), in order otherwise, where a set that fails midway is landed
// again by the replay (every put is an upsert, so the second landing is the
// first); a group of the op log is one bulk write that first wipes every
// document at or past its first seq — what a group whose acknowledgement
// was lost left behind — and `load` leaves out a newest group short of its
// documents (never acknowledged: its seqs were taken back); another process hears
// every record document through a change stream (`db.changes`, a replica
// set of 6.0 or later) matched to its path on the server and without the record's text,
// a deletion by the document's pre-image, its own writes told apart by the writer's token on each document. One
// instance holds a database by a lease on the server's clock, and every
// document a handle writes carries the lease's generation (`gen`): a put or
// a removal never reaches a document of a newer lease (the fence). Several
// instances write one database at once under `transactions` with change
// streams (`capabilities.concurrent`), each through a slot (`open(path, {
// slot })`: the log its own, every other store the path's): a record counts
// its writes (`rev`), a set lands only where every rev it was based on and
// every value it claims still is (ALX_ERR_WRITE_CONFLICT otherwise), and a
// log group carries the rest of its landing (`append(…, { with })`) in one
// transaction. Nothing here opens or closes a connection: the client is the
// caller's. The subpath also exports `mongoSharedLog` (./shared-log.js).
// Requires engine.js, local-id.js, errors.js, shape.js, shared-log.js, blobs/chunked.js and random.js only.
//
//   collection  its key (unique)  the other fields
//   kv          p, ns, key        v, gen — the small named texts (node.json, schema.json, the keys, the lock…)
//   records     p, sid            t, w, rev, gen — the record's JSON as the engine was handed it, the writer's token, its count of writes
//   pieces      p, sid, name      t, gen — the runs of a large block
//   copies      p, tag, sid       t, gen — a tag's copies of records
//   log         p, s, seq         first, last, e, w, gen — an entry of the op log (JSON) of the slot `s` ('' without one), the first and last seq of its group
//   meta        p, key            v, gen — the log's index and sealed segments (`index:<slot>`, `segments:<slot>` with a slot), the catalog's head
//   catalog     p, sid            row, gen — the catalog's row of a record (JSON)
//   blobs       p, digest         id, size, count, gen — a blob's head
//   blobParts   p, id, n          b, gen — a part of a blob's bytes
//   uniques     p, entity, key, value  sid, gen — a unique key's reservation: the record that holds the value
//   locks       p                 owner, gen, expires — the lease: its holder's token, its generation, when it lapses (a Date, the server's)
//   mutexes     p, name           owner, gen, expires — a named lock (`db.mutex`): the lease's fields, no fence
//   waits       p, name, id       since, seen — the ticket of one who waits for a named lock: when it came, when it last said so (Dates, the server's)
//
// `_id` is MongoDB's: the ObjectId the server gives a document at its insert,
// never set or named by syncom (an upsert's `$set` keeps it). A record's is
// the storage-local id `records.get`/`getMany` answer (`_id`, its 24 hex
// digits), and `write()` resolves the ones its upserts made (`assigned`, from
// the bulk write's `upsertedIds`). syncom's key is the flat fields over a
// UNIQUE compound index per collection: a point read is `findOne({ p, sid })`,
// a range the same fields (`{ p, sid: { $gt } }` sorted by `sid`), and the
// index is what refuses a second document of a key — the fence's E11000.

const { capabilitiesOf, unreadableRecord, eexist } = require('../engine.js');
const { withoutLocalId } = require('../local-id.js');
const { chunkedBlobs } = require('../blobs/chunked.js');
const { SyncomError, ArgumentError } = require('../errors.js');
const { isRecordSid } = require('../shape.js');
const { mongoSharedLog, closeQuietly } = require('./shared-log.js');
const { randomText } = require('../random.js');

const COLLECTIONS = ['kv', 'records', 'pieces', 'copies', 'log', 'meta', 'catalog', 'blobs', 'blobParts', 'uniques'];
// A lease per database path: `{ p: path, owner, gen, expires }`, renewed by its holder, taken once it lapsed.
const LOCKS = 'locks';
// A named lock of a path (`db.mutex`): `{ p: path, name, owner, gen, expires }`, the lease's rules over another key.
const MUTEXES = 'mutexes';
const WAITS = 'waits';
const DEFAULT_LEASE = 30_000;
// syncom's key of every collection: a unique compound index over the flat fields, `_id` left to MongoDB.
const INDEXES = {
  kv: { p: 1, ns: 1, key: 1 },
  records: { p: 1, sid: 1 },
  pieces: { p: 1, sid: 1, name: 1 },
  copies: { p: 1, tag: 1, sid: 1 },
  log: { p: 1, s: 1, seq: 1 },
  meta: { p: 1, key: 1 },
  catalog: { p: 1, sid: 1 },
  blobs: { p: 1, digest: 1 },
  blobParts: { p: 1, id: 1, n: 1 },
  uniques: { p: 1, entity: 1, key: 1, value: 1 },
  [LOCKS]: { p: 1 },
  [MUTEXES]: { p: 1, name: 1 },
  [WAITS]: { p: 1, name: 1, id: 1 },
};
const UNIQUE = Object.freeze({ unique: true });
const DUPLICATE = 11000;
// The server's answer to a `create` of a collection that is there.
const NAMESPACE_EXISTS = 48;
// A deletion is heard through its pre-image (`changeStreamPreAndPostImages`), MongoDB 6.0's.
const MIN_SERVER = 6;
// A duplicate key as the driver reports it: the code on the error, or on the first write error of a bulk.
const isDuplicate = (error) => error?.code === DUPLICATE || error?.writeErrors?.[0]?.code === DUPLICATE;
// A document's `_id` as the storage-local id a record answers: an ObjectId's 24 hex digits, anything else its text.
const hexOf = (_id) => (typeof _id?.toHexString === 'function' ? _id.toHexString() : `${_id}`);

const locked = (path, why = 'is leased by another instance') =>
  new SyncomError(`Database at ${path} ${why}`, { code: 'ALX_ERR_LOCKED', path });

// What a lease says of itself: the database's (`held`/`still` ALX_ERR_LOCKED, `lost` ALX_ERR_LEASE_LOST where it was
// taken, the failure itself where its renewals gave up), and a named lock's (ALX_ERR_LOCKED and ALX_ERR_LOCK_LOST
// with the name as `lock`).
const leaseErrors = (path) => ({
  held: () => locked(path),
  still: (ms) => locked(path, `is still leased after ${ms} ms`),
  lost: (reason, cause) =>
    reason === 'taken'
      ? new SyncomError(`The lease on ${path} was taken by another instance`, {
          code: 'ALX_ERR_LEASE_LOST',
          path,
          reason,
        })
      : cause,
});
// A lease's generation at a take, as the server works it out. The database's is a COUNT, one up: every document of
// its holder carries it (the fence), and its lease document stays as long as the database does. A named lock's is its
// fencing token, the larger of one up and the server's clock in ms: a name whose document is gone (swept once long
// unused) is granted above every token handed out before, never from 1 again.
const EPOCH = new Date(0);
// How long the document of a named lock nobody asks for is kept, in seconds: a week.
const MUTEX_KEEP = 7 * 24 * 60 * 60;
// How long the ticket a waiter left behind is kept past its last word, in seconds: it counts for nothing once its
// lease went by, and the server takes it within the hour.
const WAIT_KEEP = 60 * 60;
const COUNTED = { $add: [{ $ifNull: ['$gen', 0] }, 1] };
const TIMED = { $max: [COUNTED, { $toLong: '$$NOW' }] };

// A transaction given up at the engine's bound (`transactionTimeout`): run `tries` times, never landed.
const unlanded = (ms, tries, cause) =>
  new SyncomError(`MongoDB: a transaction did not land within ${ms} ms (${tries} tries)`, {
    code: 'ALX_ERR_ENGINE_UNREACHABLE',
    reason: 'timeout',
    tries,
    cause,
  });

const mutexErrors = (path, name) => {
  const held = (why) => new SyncomError(`Lock ${name} of ${path} ${why}`, { code: 'ALX_ERR_LOCKED', path, lock: name });
  return {
    held: () => held('is held by another instance'),
    still: (ms) => held(`is still held after ${ms} ms`),
    lost: (reason, cause) => {
      const why = reason === 'taken' ? 'taken by another instance' : 'not renewed in time';
      return new SyncomError(`Lock ${name} of ${path} was ${why}`, {
        code: 'ALX_ERR_LOCK_LOST',
        path,
        lock: name,
        reason,
        cause,
      });
    },
  };
};
// A pause a signal cuts short, its timer and listener let go of either way.
const sleep = (ms, signal = null) =>
  new Promise((resolve) => {
    if (signal?.aborted) return void resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });

// A lease's length and a waiter's poll are timers' periods, and the length an operand of the server's clock: a
// number of ms a timer takes, never an object (which the server would read as an expression of its own).
const MAX_TIMER = 2 ** 31 - 1;
const isPeriod = (value) => typeof value === 'number' && value >= 1 && value <= MAX_TIMER;

// Who holds a named lock, as `mutex()` answers it: the name, its holder's token and the lease's generation.
const isHolder = (value) =>
  typeof value === 'object' &&
  value !== null &&
  typeof value.name === 'string' &&
  typeof value.owner === 'string' &&
  Number.isSafeInteger(value.gen);

const unreadable = (sid, cause = null) => unreadableRecord(SyncomError, sid, cause);

// A record's text read back: the object it parses to, or ALX_ERR_INTEGRITY.
const parsed = (sid, text) => {
  let value = null;
  try {
    value = JSON.parse(text);
  } catch {
    throw unreadable(sid);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw unreadable(sid);
  return value;
};

// A record's stored object as `get` answers it: its document's `_id` and `rev` beside what its text holds.
const withId = (value, doc) => {
  value._id = hexOf(doc._id);
  value.rev = doc.rev;
  return value;
};

// A write set that found a record or a reservation moved by another writer since it was made: nothing of it landed.
// `sids` the records whose rev is not the one a row was based on, `uniques` the claims another sid holds the value of.
const writeConflict = (sids, uniques, cause = undefined) =>
  new SyncomError('A write set was based on what another writer moved since: nothing of it landed', {
    code: 'ALX_ERR_WRITE_CONFLICT',
    sids,
    uniques,
    cause,
  });

// The index of the statement an ordered bulk write stopped at: the driver's first write error (one, or a list).
const failedAt = (error) => {
  const errors = error?.writeErrors;
  const first = Array.isArray(errors) ? errors[0] : errors;
  return typeof first?.index === 'number' ? first.index : -1;
};

// What a set's claims ask of `uniques`, one branch per key: `{ entity, key, value: { $in } }` — and the claims by
// `[entity, key, value]`'s JSON, what a document found is matched back with.
const claimsOf = (claims) => {
  const byKey = new Map();
  const wanted = new Map();
  for (let i = 0; i < claims.length; i++) {
    const claim = claims[i];
    const keyOf = JSON.stringify([claim[0], claim[1]]);
    let branch = byKey.get(keyOf);
    if (branch === undefined) byKey.set(keyOf, (branch = { entity: claim[0], key: claim[1], value: { $in: [] } }));
    branch.value.$in.push(claim[2]);
    wanted.set(JSON.stringify([claim[0], claim[1], claim[2]]), claim);
  }
  return { branches: [...byKey.values()], wanted };
};

// A blob's part: a document of `blobParts`, `{ p, id, n }`, under the id its head in `blobs` names. A document holds
// 16 MiB at most; a part is what a stream of a blob holds in hand at a time.
const BLOB_PART = 4 * 1024 * 1024;

const sorted = (docs, field) => {
  const out = [];
  for (let i = 0; i < docs.length; i++) out.push(docs[i][field]);
  out.sort();
  return out;
};

// One ordered bulk write, its result (`upsertedIds` by the index of the operation); none for no operation.
const bulk = async (collection, ops, session) => {
  if (ops.length === 0) return null;
  return collection.bulkWrite(ops, session === undefined ? { ordered: true } : { ordered: true, session });
};

// The records a bulk write's upserts made, `sid → _id`: an operation's index in the result names its row (`sids`,
// null where the operation is a removal).
const assignedBy = (result, sids, assigned) => {
  const made = result?.upsertedIds;
  if (made === undefined || made === null) return;
  for (const index of Object.keys(made)) {
    const sid = sids[Number(index)];
    if (typeof sid === 'string') assigned.set(sid, hexOf(made[index]));
  }
};

// Whether `records` keeps the pre-image of a change: true, false, or null where it is not there (or the Db lists none).
const keepsPreImages = async (database) => {
  if (typeof database.listCollections !== 'function') return null;
  const listed = await database.listCollections({ name: 'records' }).toArray();
  if (listed.length === 0) return null;
  return listed[0].options?.changeStreamPreAndPostImages?.enabled === true;
};

// The server's version — `admin().serverInfo()`, else `command({ buildInfo })` — or null where the Db answers neither.
const serverVersion = async (database) => {
  if (typeof database.admin === 'function') return (await database.admin().serverInfo())?.version ?? null;
  if (typeof database.command === 'function') return (await database.command({ buildInfo: 1 }))?.version ?? null;
  return null;
};

// Attachments' bytes by digest: a Binary (the driver's) or the bytes themselves (a fake's), answered as a Uint8Array.
const bytesOf = (value) => {
  if (value === null || value === undefined) return null;
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (ArrayBuffer.isView(value?.buffer)) return new Uint8Array(value.buffer);
  if (typeof value?.value === 'function') return new Uint8Array(value.value(true));
  return null;
};

const token = () => `${Date.now().toString(36)}${randomText(6)}`;

// One collection's leases renewed in one bulk write; a bulk that lands short or fails hands each its own renewal.
const renewGroup = async ({ collection, ops, held }) => {
  try {
    const result = await collection.bulkWrite(ops);
    if (result.matchedCount === ops.length) {
      for (let i = 0; i < held.length; i++) held[i].renewed();
      return;
    }
  } catch {
    // Each lease's own renewal says which failed, and keeps its own count of the run.
  }
  for (let i = 0; i < held.length; i++) held[i].renew();
};

/**
 * `mongoEngine({ client, db, name, transactions, changes })` — the engine over
 * MongoDB: `client` is the driver's `MongoClient` (connected; the driver 6 or
 * later), `name` the database every path lives in (`'syncom'`); `db` a `Db`
 * in place of the two. `transactions: true` lands a write set in one session
 * transaction (a replica set; `atomicBatch`); `changes: false` says the
 * deployment has no change streams (a standalone server). `destroy()` drops
 * the database.
 */
const mongoEngine = (given = {}) => {
  const { client = null, db = null, name = 'syncom', transactions = false, changes = true } = given;
  const { transactionTimeout = null } = given;
  if (db === null && (client === null || typeof client?.db !== 'function')) {
    throw new ArgumentError('mongoEngine: pass the driver’s client ({ client }) or a database ({ db })');
  }
  if (transactions && typeof client?.startSession !== 'function') {
    throw new ArgumentError('mongoEngine: transactions need the client ({ client }), whose sessions they run in');
  }
  if (transactionTimeout !== null && !isPeriod(transactionTimeout)) {
    throw new ArgumentError(`mongoEngine: transactionTimeout is a number of ms, 1 to ${MAX_TIMER}`);
  }

  const database = db ?? client.db(name);
  if (typeof database?.collection !== 'function') {
    throw new ArgumentError('mongoEngine: the database has no collection()');
  }
  const capabilities = capabilitiesOf({
    atomicBatch: transactions,
    exclusiveCreate: true,
    indexes: true,
    changeStream: changes,
    lock: 'native',
    shared: true,
    blobs: true,
    // A record's `_id`: its document's ObjectId, the medium's own.
    localId: true,
    uniques: true,
    // Many writers: a set checked and landed whole in a transaction, every other instance's records heard.
    concurrent: transactions && changes,
    // The catalog's rows ride in a write set, in its transaction: what several writers open from.
    catalogRows: transactions && changes,
  });
  const collections = {};
  for (let i = 0; i < COLLECTIONS.length; i++) collections[COLLECTIONS[i]] = database.collection(COLLECTIONS[i]);
  const locks = database.collection(LOCKS);
  const mutexes = database.collection(MUTEXES);
  const waits = database.collection(WAITS);
  let indexed = null;

  // One renewal timer per engine: every lease this engine holds — by its
  // holder's token: a lease lost and not yet noticed and the next one on the
  // same path are two — is renewed in ONE (ordered) bulk write a tick, at the
  // shortest margin among them; a hub with many databases on one engine
  // spent a timer and a round trip per lease.
  // A tick that lands short (a lease taken over) or fails hands every lease
  // its own renewal, which tells the lost one from the rest and keeps the
  // per-lease retry (`late`, then lost) as it is; a single lease renews on
  // its own, the same path.
  const leases = new Map();
  let ticker = null;
  let ticking = 0;
  // One bulk renewal at a time: setInterval does not await its callback, and while the server stalled a bulk write
  // was added every margin on top of the one in flight.
  let isRenewing = false;
  const tick = async () => {
    if (isRenewing) return;
    isRenewing = true;
    try {
      await renewAll();
    } finally {
      isRenewing = false;
    }
  };
  const renewAll = async () => {
    const ready = [];
    for (const lease of leases.values()) {
      if (lease.ready()) ready.push(lease);
    }
    if (ready.length === 0) return;
    if (ready.length === 1) return void ready[0].renew();
    // A bulk write per collection: the databases' leases, and the named locks.
    const groups = new Map();
    for (let i = 0; i < ready.length; i++) {
      const lease = ready[i];
      let group = groups.get(lease.collection);
      if (group === undefined) {
        group = { collection: lease.collection, ops: [], held: [] };
        groups.set(lease.collection, group);
      }
      group.ops.push({
        updateOne: { filter: lease.match, update: [{ $set: { expires: { $add: ['$$NOW', lease.staleAfter] } } }] },
      });
      group.held.push(lease);
    }
    for (const group of groups.values()) await renewGroup(group);
  };
  const arm = () => {
    let least = Infinity;
    for (const lease of leases.values()) {
      if (lease.margin < least) least = lease.margin;
    }
    const interval = leases.size === 0 ? 0 : Math.max(10, least);
    if (interval === ticking) return;
    if (ticker !== null) clearInterval(ticker);
    ticker = null;
    ticking = interval;
    if (interval === 0) return;
    ticker = setInterval(tick, interval);
    ticker.unref?.();
  };

  // With change streams, the server is 6.0 or later — a deletion carries its `_id` alone, and its path and sid come
  // from the pre-image — and `records` records them: made so, or changed so where it is there without them (collMod,
  // a dbAdmin's privilege, asked only then: an engine of the readWrite role opens over a collection made so). A Db
  // that can be asked neither its version nor a collection (a duck-typed one) is taken at its word.
  const preImages = async () => {
    const version = await serverVersion(database);
    const major = Number.parseInt(`${version}`, 10);
    if (Number.isInteger(major) && major < MIN_SERVER) {
      throw new ArgumentError(
        `mongoEngine: change streams need MongoDB ${MIN_SERVER}.0 or later (a deletion is heard by its pre-image), ` +
          `and the server is ${version}: pass changes: false`,
      );
    }
    const kept = await keepsPreImages(database);
    if (kept === true) return;
    const option = { enabled: true };
    if (kept === null) {
      if (typeof database.createCollection !== 'function') return;
      try {
        await database.createCollection('records', { changeStreamPreAndPostImages: option });
        return;
      } catch (error) {
        // Made meanwhile, or by a Db that lists none: changed so below.
        if (error?.code !== NAMESPACE_EXISTS) throw error;
      }
    }
    if (typeof database.command === 'function') {
      await database.command({ collMod: 'records', changeStreamPreAndPostImages: option });
    }
  };

  // The unique indexes that are syncom's keys, made once per engine (idempotent on the server); the server's
  // version and the records' pre-images first, where the engine has change streams.
  const ensure = () => {
    indexed ??= (async () => {
      if (changes) await preImages();
      for (let i = 0; i < COLLECTIONS.length; i++) {
        const collection = collections[COLLECTIONS[i]];
        if (typeof collection.createIndex === 'function') await collection.createIndex(INDEXES[COLLECTIONS[i]], UNIQUE);
      }
      if (typeof locks.createIndex === 'function') await locks.createIndex(INDEXES[LOCKS], UNIQUE);
      if (typeof mutexes.createIndex === 'function') {
        await mutexes.createIndex(INDEXES[MUTEXES], UNIQUE);
        // A name nobody asked for in a week leaves the collection (the server's TTL): a lock an order, a tenant, a
        // day once left a document each for good. Its token is the clock's when it is asked for again (TIMED).
        await mutexes.createIndex({ expires: 1 }, { expireAfterSeconds: MUTEX_KEEP });
        await waits.createIndex(INDEXES[WAITS], UNIQUE);
        await waits.createIndex({ seen: 1 }, { expireAfterSeconds: WAIT_KEEP });
      }
    })().catch((error) => {
      indexed = null;
      throw error;
    });
    return indexed;
  };

  // One write set's statements under `fn(session)`: a transaction where asked, in order otherwise.
  // What `fn` answered is kept by the callback (a driver that runs it again keeps the last), never read off what
  // `withTransaction` resolves — not the callback's answer on every driver version.
  const within = async (fn) => {
    await ensure();
    if (!transactions) return fn(undefined);
    const session = client.startSession();
    const deadlineMs = transactionTimeout === null ? Infinity : Date.now() + transactionTimeout;
    let tries = 0;
    let last = null;
    let answered;
    try {
      await session.withTransaction(async () => {
        // The driver runs a transaction again for as long as it conflicts or the server is away — two minutes of
        // its own, the write queue held behind it (its `timeoutMS` is no option of `withTransaction`: driver 7.8).
        // Past the engine's bound it is not BEGUN again: nothing of this try was sent, so nothing can have landed.
        if (tries++ > 0 && Date.now() >= deadlineMs) throw unlanded(transactionTimeout, tries - 1, last);
        try {
          answered = await fn(session);
        } catch (error) {
          last = error;
          throw error;
        }
      });
      return answered;
    } finally {
      await session.endSession();
    }
  };
  // A point read by the key's fields.
  const one = async (collection, filter, projection) => {
    await ensure();
    return collection.findOne(filter, { projection });
  };
  const many = async (collection, filter, options) => {
    await ensure();
    // oxlint-disable-next-line no-restricted-properties -- the driver's query, not Array#find
    return collection.find(filter, options).toArray();
  };

  // `slot` (a text of the sid class, or null): the handle's log is the slot's own — its documents carry `s`, its
  // index and segments are the meta keys `index:<slot>` and `segments:<slot>` — and every other store the path's.
  // `holder` (a slot's, or null): what `mutex()` answered for the slot's lock — every transaction of the handle
  // begins by writing to that lease document as its holder, and lands nothing once the slot is another's.
  const openDb = async (path, logger, slot, holder) => {
    await ensure();
    const logSlot = slot ?? '';
    const indexKey = slot === null ? 'index' : `index:${slot}`;
    const segmentsKey = slot === null ? 'segments' : `segments:${slot}`;
    // The fence: every document this handle writes carries `gen`, the
    // generation of the lease — the one `lock()` takes, until then the one
    // the lease document holds (a handle that never locks writes as the
    // current holder's generation; 0 where nothing ever held the path) —
    // and no put or removal of this handle's matches a document of a newer
    // one: the upsert then tries an insert, the unique index of the key
    // collides, and the statement — the ordered bulk, the write set, the
    // log's group — fails as ALX_ERR_LEASE_LOST. Under transactions the lease is checked first, inside
    // the transaction, where the handle holds one.
    let gen = (await locks.findOne({ p: path }, { projection: { _id: 0, gen: 1 } }))?.gen ?? 0;
    let owner = null;
    // The writer's token on every record and log document — one per handle, so two handles of one engine tell each other apart.
    const writer = token();
    // A filter of the key's fields under the fence: no document of a newer generation matches.
    const fence = (filter) => {
      filter.gen = { $not: { $gt: gen } };
      return filter;
    };
    // A put: an upsert by the key's fields (`filter`) that sets `doc` (the key's fields among them) and the
    // generation, never `_id` — an inserted document gets MongoDB's, a held one keeps its own.
    const put = (filter, doc) => {
      doc.gen = gen;
      return { updateOne: { filter: fence(filter), update: { $set: doc }, upsert: true } };
    };
    const deleteOf = (filter) => ({ deleteOne: { filter: fence(filter) } });
    const leaseLost = (cause) =>
      new SyncomError(`Database at ${path}: a newer lease holds the document, the write was refused`, {
        code: 'ALX_ERR_LEASE_LOST',
        path,
        cause,
      });
    // A slot's handle is its holder's while the slot's lease document names that holder. The check is a WRITE to
    // the document inside the transaction — a read would leave a takeover free to land between the transaction's
    // snapshot and its commit; a write makes the two conflict, so one of them waits for the other or runs again.
    const slotMatch = holder === null ? null : { p: path, name: holder.name, owner: holder.owner, gen: holder.gen };
    const slotLost = () =>
      new SyncomError(`Database at ${path}: slot ${slot} is another instance's now, the write was refused`, {
        code: 'ALX_ERR_LEASE_LOST',
        path,
        slot,
      });
    // Every statement of this handle: under the fence, in a transaction where asked.
    const fenced = async (fn) => {
      try {
        return await within(async (session) => {
          if (session !== undefined && owner !== null) {
            const held = await locks.findOne({ p: path, owner, gen }, { session, projection: { _id: 1 } });
            if (held === null) throw leaseLost(null);
          }
          if (session !== undefined && slotMatch !== null) {
            const touched = await mutexes.updateOne(slotMatch, { $inc: { writes: 1 } }, { session });
            if (touched.matchedCount === 0) throw slotLost();
          }
          return fn(session);
        });
      } catch (error) {
        throw isDuplicate(error) ? leaseLost(error) : error;
      }
    };

    const kv = {
      get: async (ns, key) => (await one(collections.kv, { p: path, ns, key }, { _id: 0, v: 1 }))?.v ?? null,
      has: async (ns, key) => (await one(collections.kv, { p: path, ns, key }, { _id: 1 })) !== null,
      list: async (ns) =>
        sorted(await many(collections.kv, { p: path, ns }, { projection: { _id: 0, key: 1 } }), 'key'),
      put: (ns, key, value) =>
        fenced((session) =>
          bulk(collections.kv, [put({ p: path, ns, key }, { p: path, ns, key, v: `${value}` })], session),
        ),
      remove: (ns, key) => fenced((session) => bulk(collections.kv, [deleteOf({ p: path, ns, key })], session)),
      // The exclusive create the lock needs: an insert, refused by the key's unique index.
      create: async (ns, key, value) => {
        await ensure();
        try {
          await collections.kv.insertOne({ p: path, ns, key, v: `${value}`, gen });
        } catch (error) {
          throw isDuplicate(error) ? eexist(`${ns}/${key}`) : error;
        }
      },
    };

    const records = {
      // The stored record, its document's `_id` and `rev` beside it.
      get: async (sid) => {
        const doc = await one(collections.records, { p: path, sid }, { _id: 1, t: 1, rev: 1 });
        return doc === null ? null : withId(parsed(sid, doc.t), doc);
      },
      raw: async (sid) => (await one(collections.records, { p: path, sid }, { _id: 0, t: 1 }))?.t ?? null,
      has: async (sid) => (await one(collections.records, { p: path, sid }, { _id: 1 })) !== null,
      // One query over the sids (`$in`), the result in the order asked, each with its document's `_id` and `rev`.
      getMany: async (sids) => {
        const docs = await many(
          collections.records,
          { p: path, sid: { $in: sids } },
          { projection: { _id: 1, sid: 1, t: 1, rev: 1 } },
        );
        const held = new Map();
        for (let i = 0; i < docs.length; i++) held.set(docs[i].sid, docs[i]);
        const found = new Map();
        for (let i = 0; i < sids.length; i++) {
          const doc = held.get(sids[i]);
          if (doc !== undefined) found.set(sids[i], withId(parsed(sids[i], doc.t), doc));
        }
        return found;
      },
      sids: async ({ after = null, limit = Infinity } = {}) => {
        const filter = after === null ? { p: path } : { p: path, sid: { $gt: after } };
        const options = { projection: { _id: 0, sid: 1 }, sort: { sid: 1 } };
        if (limit !== Infinity) options.limit = limit;
        const docs = await many(collections.records, filter, options);
        const sids = [];
        for (let i = 0; i < docs.length; i++) sids.push(docs[i].sid);
        return sids;
      },
    };

    const pieces = {
      get: async (sid, piece) =>
        (await one(collections.pieces, { p: path, sid, name: piece }, { _id: 0, t: 1 }))?.t ?? null,
      // Every piece of the record in one query over `{ p, sid }`, the ones named kept.
      getMany: async (sid, names) => {
        const docs = await many(collections.pieces, { p: path, sid }, { projection: { _id: 0, name: 1, t: 1 } });
        const wanted = new Set(names);
        const found = new Map();
        for (let i = 0; i < docs.length; i++) {
          if (wanted.has(docs[i].name)) found.set(docs[i].name, docs[i].t);
        }
        return found;
      },
      remove: (sid, piece) =>
        fenced((session) => bulk(collections.pieces, [deleteOf({ p: path, sid, name: piece })], session)),
    };

    // A unique key's reservations: a document each, `{ p, entity, key, value }` → sid; a listing one query over the
    // key sorted by `value` — the server's order of texts, their UTF-8 bytes. Written by the write set alone, fenced.
    const uniques = {
      get: async (entity, key, value) =>
        (await one(collections.uniques, { p: path, entity, key, value }, { _id: 0, sid: 1 }))?.sid ?? null,
      list: async (entity, key, { after = null, limit = Infinity } = {}) => {
        const filter = after === null ? { p: path, entity, key } : { p: path, entity, key, value: { $gt: after } };
        const options = { projection: { _id: 0, value: 1, sid: 1 }, sort: { value: 1 } };
        if (limit !== Infinity) options.limit = limit;
        const docs = await many(collections.uniques, filter, options);
        const pairs = [];
        for (let i = 0; i < docs.length; i++) pairs.push([docs[i].value, docs[i].sid]);
        return pairs;
      },
    };

    const copies = {
      get: async (tag, sid) => (await one(collections.copies, { p: path, tag, sid }, { _id: 0, t: 1 }))?.t ?? null,
      has: async (tag, sid) => (await one(collections.copies, { p: path, tag, sid }, { _id: 1 })) !== null,
      sids: async (tag) =>
        sorted(await many(collections.copies, { p: path, tag }, { projection: { _id: 0, sid: 1 } }), 'sid'),
      put: (tag, sid, text) =>
        fenced((session) =>
          bulk(collections.copies, [put({ p: path, tag, sid }, { p: path, tag, sid, t: text })], session),
        ),
      remove: (tag, sid) => fenced((session) => bulk(collections.copies, [deleteOf({ p: path, tag, sid })], session)),
      drop: (tag) =>
        fenced((session) => bulk(collections.copies, [{ deleteMany: { filter: fence({ p: path, tag }) } }], session)),
    };

    // Attachments' bytes: a head a document of `blobs` by digest, the bytes in documents of `blobParts` under the
    // head's id (src/blobs/chunked.js), every statement fenced like any other of this handle.
    const headOf = async (digest) => {
      const doc = await one(collections.blobs, { p: path, digest }, { _id: 0, id: 1, size: 1, count: 1 });
      return doc === null ? null : { id: doc.id, size: doc.size, count: doc.count };
    };
    const blobs = chunkedBlobs({
      partSize: BLOB_PART,
      head: headOf,
      heads: async () => {
        const docs = await many(collections.blobs, { p: path }, { projection: { _id: 0, digest: 1, id: 1 } });
        const named = [];
        for (let i = 0; i < docs.length; i++) named.push([docs[i].digest, docs[i].id]);
        return named;
      },
      // `$setOnInsert` alone, under a filter of the key alone: a head that is there is never written over, whoever
      // laid it and under which lease.
      putHead: async (digest, head) => {
        const fields = { p: path, digest, id: head.id, size: head.size, count: head.count, gen };
        try {
          return await fenced(async (session) => {
            const options = session === undefined ? { upsert: true } : { upsert: true, session };
            const laid = await collections.blobs.updateOne({ p: path, digest }, { $setOnInsert: fields }, options);
            return laid.upsertedCount === 1;
          });
        } catch (error) {
          // Two writers laying one digest's head at once: the filter names no generation, so a duplicate here is
          // the other's head, not a newer lease's.
          if (error?.code === 'ALX_ERR_LEASE_LOST' && isDuplicate(error.cause)) return false;
          throw error;
        }
      },
      // Found and removed in ONE ask (it was a find, then a delete), under the fence like every write: a head a
      // newer lease laid is not this handle's to take, and reads as none.
      removeHead: async (digest) => {
        const filter = fence({ p: path, digest });
        const found = await fenced((session) => {
          const options = { projection: { _id: 0, id: 1, size: 1, count: 1 }, includeResultMetadata: false };
          if (session !== undefined) options.session = session;
          return collections.blobs.findOneAndDelete(filter, options);
        });
        // A driver older than 6 answers `{ value }` around the document.
        const doc = found !== null && found.lastErrorObject !== undefined ? found.value : found;
        return doc === null || doc === undefined ? null : { id: doc.id, size: doc.size, count: doc.count };
      },
      part: async (id, index) =>
        bytesOf((await one(collections.blobParts, { p: path, id, n: index }, { _id: 0, b: 1 }))?.b),
      putPart: (id, index, bytes) =>
        fenced((session) =>
          bulk(collections.blobParts, [put({ p: path, id, n: index }, { p: path, id, n: index, b: bytes })], session),
        ),
      removeParts: (id) =>
        fenced((session) => bulk(collections.blobParts, [{ deleteMany: { filter: fence({ p: path, id }) } }], session)),
      // Every id that has a part has a first one.
      partIds: async () =>
        sorted(await many(collections.blobParts, { p: path, n: 0 }, { projection: { _id: 0, id: 1 } }), 'id'),
    });

    const meta = async (key) => {
      const doc = await one(collections.meta, { p: path, key }, { _id: 0, v: 1 });
      if (doc === null) return null;
      try {
        return JSON.parse(doc.v);
      } catch (error) {
        // A meta document that does not read is none: an index that is no index, no segments — said out loud.
        logger?.warn?.({ event: 'log.meta.unreadable', key, err: error });
        return null;
      }
    };
    const metaPut = (key, value) => put({ p: path, key }, { p: path, key, v: JSON.stringify(value) });

    // The op log's medium — the slot's: a document per entry with the first
    // and last seq of its group, the index and the sealed segments in the meta
    // collection under the slot's keys.
    const log = (() => {
      let groups = [];
      let segments = [];
      // Documents that did not read at open: counted, left out — the log holds less than it held.
      let corrupt = 0;
      let isLost = false;
      // Seq → its group (`{ first, last }`, one object per group): what a scrub writes a document again with.
      const groupOf = new Map();
      const sealedTo = () => (segments.length > 0 ? segments[segments.length - 1].to : null);
      const row = (entry, group) =>
        put(
          { p: path, s: logSlot, seq: entry.seq },
          {
            p: path,
            s: logSlot,
            seq: entry.seq,
            first: group.first,
            last: group.last,
            e: JSON.stringify(entry),
            w: writer,
          },
        );
      // Every document at or past `first`: what a group whose write failed
      // after it landed left — its seqs were taken back and are this group's
      // now. Nothing acknowledged sits there (a seq is handed out once per
      // epoch), so the wipe is the group's first statement, and a best effort
      // after a failure, before the next open could read the leftovers.
      const atOrPast = (first) => fence({ p: path, s: logSlot, seq: { $gte: first } });
      const wipeFrom = (first) => ({ deleteMany: { filter: atOrPast(first) } });
      return {
        journaled: false,
        async load() {
          const index = await meta(indexKey);
          const saved = await meta(segmentsKey);
          segments = Array.isArray(saved) ? saved : [];
          const docs = await many(
            collections.log,
            { p: path, s: logSlot },
            { projection: { _id: 0, seq: 1, first: 1, last: 1, e: 1 }, sort: { seq: 1 } },
          );
          const byFirst = new Map();
          let newest = null;
          for (let i = 0; i < docs.length; i++) {
            const { seq, first } = docs[i];
            const last = typeof docs[i].last === 'number' ? docs[i].last : seq;
            let group = byFirst.get(first);
            if (group === undefined) byFirst.set(first, (group = { first, last, docs: [] }));
            if (last > group.last) group.last = last;
            if (seq > group.last) group.last = seq;
            group.docs.push(docs[i]);
            if (newest === null || first > newest.first) newest = group;
          }
          // The newest group short of its documents was never acknowledged:
          // its seqs were taken back and handed out again, and what it left
          // is the next group's to wipe — nothing of it is a group.
          if (newest !== null && newest.docs.length < newest.last - newest.first + 1) byFirst.delete(newest.first);
          const entries = [];
          for (const group of byFirst.values()) {
            const held = { first: group.first, last: group.last };
            for (let i = 0; i < group.docs.length; i++) {
              let entry = null;
              try {
                entry = JSON.parse(group.docs[i].e);
              } catch (error) {
                // A document that does not read: counted, said out loud, left out — the log holds less than it held.
                corrupt++;
                isLost = true;
                logger?.warn?.({ event: 'log.row.unreadable', seq: group.docs[i].seq, err: error });
                continue;
              }
              entries.push(entry);
              groupOf.set(group.docs[i].seq, held);
            }
          }
          let floor = 1;
          if (index !== null) floor = index.floor;
          else if (entries.length > 0) floor = entries[0].seq;
          const sealed = sealedTo() ?? floor - 1;
          groups = [];
          const open = [];
          for (const group of byFirst.values()) {
            if (group.last <= sealed) continue;
            groups.push({ first: group.first, last: group.last });
            const unsealed = [];
            for (let i = 0; i < group.docs.length; i++) {
              if (group.docs[i].seq > sealed) unsealed.push(group.docs[i].seq);
            }
            open.push({ first: group.first, last: group.last, unsealed });
          }
          return { index, hasIndex: index !== null, entries, groups: open, floor, lost: false };
        },
        get sealedTo() {
          return sealedTo();
        },
        get open() {
          return groups.length;
        },
        get segments() {
          return segments;
        },
        get corrupt() {
          return corrupt;
        },
        get health() {
          return { journaled: false, open: groups.length, torn: 0, lost: isLost };
        },
        // One ordered bulk write: the wipe from `first`, then an upsert per
        // entry. A write that failed — midway, or after it landed with the
        // acknowledgement lost — leaves what the wipe takes before the next
        // group writes the seqs again; a best effort takes it at once too.
        // `with` is the rest of the group's landing, a write set (several
        // writers: the records the group made, their reservations, the
        // chain's block) checked and landed in the group's transaction: the
        // two land whole or not at all, and a set that finds a record or a
        // value moved fails the group (ALX_ERR_WRITE_CONFLICT to `onFail`).
        // Answers the set's `{ assigned, revs }` where it carried one, true
        // where it did not; false once `onFail` heard why.
        async append(entries, _headers, { first, last, onFail, with: landing }) {
          if (landing !== undefined && !transactions) {
            onFail(new ArgumentError('log.append(): a write set with the group (`with`) needs transactions: true'));
            return false;
          }
          const group = { first, last };
          const ops = [wipeFrom(first)];
          for (let i = 0; i < entries.length; i++) ops.push(row(entries[i], group));
          let plan = null;
          let answer = null;
          try {
            if (landing !== undefined) plan = planOf(landing);
            answer = await fenced(async (session) => {
              const set = plan === null ? null : await landOf(plan, session);
              await bulk(collections.log, ops, session);
              return set;
            });
          } catch (error) {
            try {
              // A slot's handle wipes as its holder alone — under the fence a wipe by a holder the slot no longer
              // knows would take the next holder's entries, which carry the same generation: nothing to tell them by.
              if (slotMatch === null) await collections.log.deleteMany(atOrPast(first));
              else await fenced((session) => bulk(collections.log, [wipeFrom(first)], session));
            } catch {
              // The next group wipes it; a reopen before that leaves a group short of its documents out.
            }
            onFail(error);
            return false;
          }
          for (let i = 0; i < entries.length; i++) groupOf.set(entries[i].seq, group);
          groups.push(group);
          return answer === null ? true : landed(plan, answer);
        },
        // The list in memory moves once the medium has it: a seal or a drop that fails leaves it as it was.
        async seal(entries, from, to) {
          const next = segments.concat([{ from, to, count: entries.length }]);
          await fenced((session) => bulk(collections.meta, [metaPut(segmentsKey, next)], session));
          segments = next;
        },
        async sealed(to) {
          const kept = [];
          for (let i = 0; i < groups.length; i++) {
            if (groups[i].last > to) kept.push(groups[i]);
          }
          groups = kept;
        },
        async drop(segment) {
          if (segments[0] !== segment) throw new ArgumentError('drop(segment): the oldest segment goes first');
          const rest = segments.slice(1);
          await fenced(async (session) => {
            await bulk(
              collections.log,
              [
                {
                  deleteMany: { filter: fence({ p: path, s: logSlot, seq: { $gte: segment.from, $lte: segment.to } }) },
                },
              ],
              session,
            );
            await bulk(collections.meta, [metaPut(segmentsKey, rest)], session);
          });
          segments = rest;
          for (let seq = segment.from; seq <= segment.to; seq++) groupOf.delete(seq);
        },
        saveIndex: (index) => fenced((session) => bulk(collections.meta, [metaPut(indexKey, index)], session)),
        // The documents at `seqs` written again as the entries are now (a scrub stripped them).
        async scrub(seqs, { entriesBetween }) {
          const ops = [];
          for (let i = 0; i < seqs.length; i++) {
            const held = entriesBetween(seqs[i], seqs[i]);
            if (held.length === 1) ops.push(row(held[0], groupOf.get(seqs[i]) ?? { first: seqs[i], last: seqs[i] }));
          }
          if (ops.length > 0) await fenced((session) => bulk(collections.log, ops, session));
        },
      };
    })();

    // The records this instance removed, to tell their deletions apart from
    // another instance's (a deletion's pre-image carries the token of the
    // document's last writer, not of its remover): kept by sid only while a
    // subscription of this handle is live, added once the write landed.
    const deleted = new Set();
    let listening = 0;

    // A set's reservations as one ordered bulk of `uniques`, fenced like every statement: every document of a key
    // dropped, a value's document removed, a holder upserted over whatever held it, a claim's holder the same (its
    // check was made before: `conflictsOf`) — in that order.
    const uniquesOf = (member) => {
      const ops = [];
      if (member === undefined) return ops;
      const drops = member.drop;
      if (drops !== undefined) {
        for (let i = 0; i < drops.length; i++) {
          ops.push({ deleteMany: { filter: fence({ p: path, entity: drops[i][0], key: drops[i][1] }) } });
        }
      }
      const removals = member.remove;
      if (removals !== undefined) {
        for (let i = 0; i < removals.length; i++) {
          const filter = { p: path, entity: removals[i][0], key: removals[i][1], value: removals[i][2] };
          // A removal that names the holder it judged takes the reservation only where it still names that sid.
          if (removals[i].length > 3) filter.sid = removals[i][3];
          ops.push(deleteOf(filter));
        }
      }
      const members = [member.put, member.claim];
      for (let k = 0; k < members.length; k++) {
        const puts = members[k];
        if (puts === undefined) continue;
        for (let i = 0; i < puts.length; i++) {
          const entity = puts[i][0];
          const key = puts[i][1];
          const value = puts[i][2];
          ops.push(put({ p: path, entity, key, value }, { p: path, entity, key, value, sid: puts[i][3] }));
        }
      }
      return ops;
    };

    // A record's put: the upsert of every put, its count of writes one up (1 at its insert). A row based on a rev
    // names it in the filter — `rev` itself, or none at all for 0 — so the statement itself never writes over a
    // record that moved: it is no match, the upsert tries an insert and the key's unique index refuses it.
    const recordPut = (sid, text, rev) => {
      const filter = { p: path, sid };
      if (rev === 0) filter.rev = { $exists: false };
      else if (rev !== undefined) filter.rev = rev;
      const update = { $set: { p: path, sid, t: text, w: writer, gen }, $inc: { rev: 1 } };
      return { updateOne: { filter: fence(filter), update, upsert: true } };
    };

    // The records of a set as their statements: the pieces each makes before it, the ones it drops after, a row's
    // `rev` kept by the index of its statement (what a refusal of the bulk write names) and by its sid (the check).
    const recordsOf = (rows, plan) => {
      for (let i = 0; i < rows.length; i++) {
        const rowOf = rows[i];
        const sid = rowOf.sid;
        const makes = rowOf.pieces?.put;
        if (makes !== undefined) {
          for (let k = 0; k < makes.length; k++) {
            const piece = makes[k][0];
            plan.made.push(put({ p: path, sid, name: piece }, { p: path, sid, name: piece, t: makes[k][1] }));
          }
        }
        const rev = rowOf.rev;
        if (rev !== undefined) {
          if (!transactions) throw new ArgumentError('write(): a row’s rev is checked in a transaction alone');
          if (!Number.isSafeInteger(rev) || rev < 0) throw new ArgumentError(`write(): record ${sid}: rev is a count`);
          plan.based.set(sid, rev);
        }
        // A stored object's own `_id` and `rev` (one read back) are not written: the document's are the medium's.
        const text = rowOf.stored !== undefined ? JSON.stringify(withoutLocalId(rowOf.stored)) : rowOf.text;
        plan.recordOps.push(recordPut(sid, text, rev));
        plan.recordSids.push(sid);
        plan.recordRevs.push(rev);
        const drops = rowOf.pieces?.remove;
        if (drops !== undefined) {
          for (let k = 0; k < drops.length; k++) plan.dropped.push(deleteOf({ p: path, sid, name: drops[k] }));
        }
      }
    };

    // A removal of a set into the plan: a sid, or `[sid, rev]` — the record removed only at the rev it was judged at
    // (the statement carries the rev too, as a row's does), a moved one the set's conflict.
    const removalOf = (removal, plan) => {
      const isJudged = typeof removal !== 'string';
      const sid = isJudged ? removal[0] : removal;
      const filter = { p: path, sid };
      if (isJudged) {
        const rev = removal[1];
        if (!transactions) throw new ArgumentError('write(): a removal at a rev is checked in a transaction alone');
        if (!Number.isSafeInteger(rev) || rev < 0) throw new ArgumentError(`write(): record ${sid}: rev is a count`);
        plan.based.set(sid, rev);
        plan.judged.push(sid);
        filter.rev = rev;
      }
      plan.removed.push(sid);
      plan.recordOps.push(deleteOf(filter));
      plan.recordSids.push(null);
      plan.recordRevs.push(undefined);
    };

    // One write set as its statements, a bulk write per collection — built before anything is asked of the server,
    // so a set refused is refused whole.
    const planOf = (batch) => {
      const claims = batch.uniques?.claim ?? [];
      if (claims.length > 0 && !transactions) {
        throw new ArgumentError('write(): a claim is checked in a transaction alone');
      }
      const plan = {
        reserved: uniquesOf(batch.uniques),
        kvPuts: [],
        copied: [],
        made: [],
        recordOps: [],
        // The sid of each record operation, null for a removal: what an index of the bulk write's result names.
        recordSids: [],
        recordRevs: [],
        dropped: [],
        kvDrops: [],
        // The sids removed; `judged` those removed at a rev (`[sid, rev]`): read with the rows a set is based on.
        removed: [],
        judged: [],
        // sid → the rev a row or a removal was based on; the claims, checked with it.
        based: new Map(),
        claims,
        // The catalog's rows the set carries (`{ put, remove }`), made operations once its records landed.
        catalog: batch.catalog ?? null,
        count: 0,
      };
      const puts = batch.kv?.put;
      if (puts !== undefined) {
        for (let i = 0; i < puts.length; i++) {
          const kvPut = puts[i];
          const ns = kvPut[0];
          const key = kvPut[1];
          plan.kvPuts.push(put({ p: path, ns, key }, { p: path, ns, key, v: `${kvPut[2]}` }));
        }
      }
      if (batch.records !== undefined) recordsOf(batch.records, plan);
      const removed = batch.remove ?? [];
      for (let i = 0; i < removed.length; i++) removalOf(removed[i], plan);
      const copiesPut = batch.copies?.put;
      if (copiesPut !== undefined) {
        for (let i = 0; i < copiesPut.length; i++) {
          const copy = copiesPut[i];
          plan.copied.push(
            put({ p: path, tag: copy[0], sid: copy[1] }, { p: path, tag: copy[0], sid: copy[1], t: copy[2] }),
          );
        }
      }
      const removals = batch.kv?.remove;
      if (removals !== undefined) {
        for (let i = 0; i < removals.length; i++) {
          plan.kvDrops.push(deleteOf({ p: path, ns: removals[i][0], key: removals[i][1] }));
        }
      }
      plan.count =
        plan.reserved.length +
        plan.kvPuts.length +
        plan.copied.length +
        plan.made.length +
        plan.recordOps.length +
        plan.dropped.length +
        plan.kvDrops.length +
        (plan.catalog === null ? 0 : 1);
      if (plan.catalog !== null && !transactions) {
        throw new ArgumentError("write(): the catalog's rows ride in a transaction alone");
      }
      return plan;
    };

    // The catalog's rows a set carries (`capabilities.catalogRows`) as the operations of one bulk write, made once
    // its records landed: removed, then put — a row of a record the set INSERTED stored with the `_id` MongoDB gave
    // it (`assigned`), one laid at a rev (`[sid, row, rev]`) only where the record is at it as the transaction reads
    // it, left out otherwise. Two transactions that write one row conflict on its document, and the driver runs one
    // again: a row laid for a record read never lands over the one a later write of the record carried.
    const catalogOf = async (rows, assigned, session) => {
      const ops = [];
      const removed = rows.remove ?? [];
      for (let i = 0; i < removed.length; i++) ops.push(deleteOf({ p: path, sid: removed[i] }));
      const puts = rows.put ?? [];
      const judged = [];
      for (let i = 0; i < puts.length; i++) {
        if (puts[i][2] !== undefined) judged.push(puts[i][0]);
      }
      const held = new Map();
      if (judged.length > 0) {
        const options = { projection: { _id: 0, sid: 1, rev: 1 }, session };
        const docs = await many(collections.records, { p: path, sid: { $in: judged } }, options);
        for (let i = 0; i < docs.length; i++) held.set(docs[i].sid, docs[i].rev ?? 0);
      }
      for (let i = 0; i < puts.length; i++) {
        const sid = puts[i][0];
        if (puts[i][2] !== undefined && held.get(sid) !== puts[i][2]) continue;
        const id = assigned.get(sid);
        const row = id === undefined ? puts[i][1] : { ...puts[i][1], _id: id };
        ops.push(put({ p: path, sid }, { p: path, sid, row: JSON.stringify(row) }));
      }
      return ops;
    };

    // What another writer moved since the set was made, read inside its transaction before any statement: every
    // record whose rev is not the one its row was based on (absent: 0), every value of a claim another sid holds —
    // ALX_ERR_WRITE_CONFLICT with them all. Answers the revs the set's records hold now (sid → rev, the absent left
    // out), read where a row is based on one; null where none is.
    const conflictsOf = async (plan, session) => {
      let held = null;
      const sids = [];
      if (plan.based.size > 0) {
        const written = [];
        for (let i = 0; i < plan.recordSids.length; i++) {
          if (plan.recordSids[i] !== null) written.push(plan.recordSids[i]);
        }
        for (let i = 0; i < plan.judged.length; i++) written.push(plan.judged[i]);
        const options = { projection: { _id: 0, sid: 1, rev: 1 }, session };
        const docs = await many(collections.records, { p: path, sid: { $in: written } }, options);
        held = new Map();
        for (let i = 0; i < docs.length; i++) held.set(docs[i].sid, docs[i].rev ?? 0);
        for (const based of plan.based) {
          if ((held.get(based[0]) ?? 0) !== based[1]) sids.push(based[0]);
        }
      }
      const refused = [];
      if (plan.claims.length > 0) {
        const { branches, wanted } = claimsOf(plan.claims);
        const options = { projection: { _id: 0, entity: 1, key: 1, value: 1, sid: 1 }, session };
        const docs = await many(collections.uniques, { p: path, $or: branches }, options);
        for (let i = 0; i < docs.length; i++) {
          const doc = docs[i];
          const claim = wanted.get(JSON.stringify([doc.entity, doc.key, doc.value]));
          if (claim !== undefined && doc.sid !== claim[3]) refused.push([doc.entity, doc.key, doc.value, doc.sid]);
        }
      }
      if (sids.length > 0 || refused.length > 0) throw writeConflict(sids, refused);
      return held;
    };

    // The records' bulk write. A row based on 0 that the key's index refused is a record made since the check read
    // none — the set's conflict; one based on a rev the check found is refused by the fence alone (a newer lease's
    // document: ALX_ERR_LEASE_LOST, as every put).
    const recordsLanded = async (plan, session) => {
      try {
        return await bulk(collections.records, plan.recordOps, session);
      } catch (error) {
        const at = failedAt(error);
        if (isDuplicate(error) && at >= 0 && plan.recordRevs[at] === 0) {
          throw writeConflict([plan.recordSids[at]], [], error);
        }
        throw error;
      }
    };

    // One write set's checks and statements inside `fenced`'s session, in the files engine's order: the reservations
    // first (a marker of the keys reserved, a kv put, after the rows it names), the tags' copies before the records
    // they keep the past of (a crash between leaves a copy, never a changed record without one), the pieces a record
    // makes before it, the ones it drops after. Answers `{ assigned, revs }`, made inside the callback: a transaction
    // the driver runs again counts its own.
    const landOf = async (plan, session) => {
      const held = await conflictsOf(plan, session);
      await bulk(collections.uniques, plan.reserved, session);
      await bulk(collections.kv, plan.kvPuts, session);
      await bulk(collections.copies, plan.copied, session);
      await bulk(collections.pieces, plan.made, session);
      const assigned = new Map();
      assignedBy(await recordsLanded(plan, session), plan.recordSids, assigned);
      if (plan.catalog !== null) {
        await bulk(collections.catalog, await catalogOf(plan.catalog, assigned, session), session);
      }
      await bulk(collections.pieces, plan.dropped, session);
      await bulk(collections.kv, plan.kvDrops, session);
      // Each written record's rev one up from what the check read: the transaction held it since.
      const revs = new Map();
      if (held !== null) {
        for (let i = 0; i < plan.recordSids.length; i++) {
          const sid = plan.recordSids[i];
          if (sid !== null) revs.set(sid, (revs.get(sid) ?? held.get(sid) ?? 0) + 1);
        }
      }
      return { assigned, revs };
    };

    // What a set answers once it landed: a record it made and then removed holds no `_id` and no rev, and a removal
    // of this instance's is not heard as another's.
    const landed = (plan, answer) => {
      const removed = plan.removed;
      for (let i = 0; i < removed.length; i++) {
        answer.assigned.delete(removed[i]);
        answer.revs.delete(removed[i]);
      }
      if (listening > 0) {
        for (let i = 0; i < removed.length; i++) deleted.add(removed[i]);
      }
      return answer;
    };

    // One write set: a bulk write per collection, in one transaction where the engine has them. Resolves
    // `{ assigned, revs }`: sid → the `_id` MongoDB gave each record document this set inserted (a record held keeps
    // its own, and a row's `_id` is never written: the medium's id is the medium's), and sid → the rev each record it
    // wrote holds now where a row was based on one (none read otherwise). A row based on a rev, a claim: a set that
    // finds one moved writes nothing and rejects ALX_ERR_WRITE_CONFLICT — in a transaction alone (an ArgumentError
    // without).
    const write = async (batch) => {
      const plan = planOf(batch);
      if (plan.count === 0) return { assigned: new Map(), revs: new Map() };
      return landed(plan, await fenced((session) => landOf(plan, session)));
    };

    // What another instance over the same database wrote — `{ records: [sid] }`
    // per document, this instance's own left out — through a change stream
    // on `records`, matched to this path on the server and without the
    // record's text: an insert or an update by its document (`fullDocument.p`;
    // an update carries it only looked up, `updateLookup`: every put is an
    // upsert), a deletion — whose event names the document's `_id` alone — by
    // its pre-image (`fullDocumentBeforeChange.p`, the collection made with
    // `changeStreamPreAndPostImages`). One message per document, never per
    // set, and a follower re-reads what it hears. The stream's end — an
    // error, a close — reaches the listener once as `{ error }`, and the
    // subscription is over: the follower subscribes again and reads whole.
    // The `log` collection is not watched: a follower's log is as of its
    // open until the shared log.
    const subscribe = (listener) => {
      const pipeline = [
        {
          $match: {
            $or: [{ 'fullDocument.p': path }, { operationType: 'delete', 'fullDocumentBeforeChange.p': path }],
          },
        },
        { $project: { 'fullDocument.t': 0, 'fullDocumentBeforeChange.t': 0 } },
      ];
      const stream = collections.records.watch(pipeline, {
        fullDocument: 'updateLookup',
        fullDocumentBeforeChange: 'whenAvailable',
      });
      let isStopped = false;
      const over = () => {
        if (isStopped) return false;
        isStopped = true;
        if (--listening === 0) deleted.clear();
        return true;
      };
      const ended = (error) => {
        if (!over()) return;
        closeQuietly(stream);
        listener({ p: path, error });
      };
      stream.on('change', (event) => {
        if (event.operationType === 'delete') {
          const before = event.fullDocumentBeforeChange;
          if (before?.p !== path || typeof before.sid !== 'string') return;
          if (deleted.delete(before.sid)) return;
          return void listener({ p: path, records: [before.sid] });
        }
        const doc = event.fullDocument;
        if (doc?.p !== path || typeof doc.sid !== 'string' || doc.w === writer) return;
        listener({ p: path, records: [doc.sid] });
      });
      stream.on('error', (error) => ended(error));
      // A stream that ends on its own is the follow lost, said with syncom's code (the core wraps it the same).
      const streamOver = (reason) =>
        new SyncomError(`The change stream on ${path} ${reason}`, { code: 'ALX_ERR_FOLLOW_LOST', path, reason });
      stream.on('close', () => ended(streamOver('closed')));
      stream.on('end', () => ended(streamOver('ended')));
      listening++;
      return () => {
        if (over()) stream.close()?.catch?.(() => {});
      };
    };

    // The lease document of `key` in `collection` made or taken, on the server's clock: `{ gen }` once it is this
    // instance's, null while another holds it. ONE statement, whatever it finds, its filter the key alone: the
    // pipeline takes a document that lapsed — or that the upsert just made, which has no expiry yet — and lays a
    // live one back as it is, which the server writes nowhere. The expiry is the server's from the start (the
    // client's clock is trusted nowhere), and two takers of one key are the server's to put in a row: an upsert whose
    // filter is the unique key's equalities is run again by it where another made the document first. It was an
    // insertOne that failed and then a second statement: two round trips a poll of everyone who waits. (The lapse
    // cannot be the filter's: the server refuses `$expr` in the predicate of an upsert — code 224.)
    const take = async (collection, key, mine, staleAfter) => {
      const lapsed = { $lt: [{ $ifNull: ['$expires', EPOCH] }, '$$NOW'] };
      const taking = {
        owner: { $cond: [lapsed, { $literal: mine }, '$owner'] },
        gen: { $cond: [lapsed, collection === mutexes ? TIMED : COUNTED, '$gen'] },
        expires: { $cond: [lapsed, { $add: ['$$NOW', staleAfter] }, '$expires'] },
      };
      try {
        const options = { upsert: true, returnDocument: 'after', includeResultMetadata: false };
        const taken = await collection.findOneAndUpdate(key, [{ $set: taking }], options);
        // The document (the driver 6 or later); `{ value }` around it on an older one.
        const doc = taken?.value ?? taken;
        // A number, whatever the driver made of the server's 64-bit integer.
        return doc !== null && doc !== undefined && doc.owner === mine ? { gen: Number(doc.gen) } : null;
      } catch (error) {
        // Another taker made the document first and the server did not run the upsert again: held.
        if (isDuplicate(error)) return null;
        throw error;
      }
    };

    // The line of those who wait for one named lock, first come first served among every instance, on the server's
    // clock: a ticket a waiter in `waits` (`since` when it came, `seen` when it last said so — both `$$NOW`'s), live
    // while `seen` is within the waiter's lease, and the lock asked for only by the one with no live ticket before
    // its own — a newcomer without one passes none. A waiter counts the tickets ahead of it, the k-th in line every
    // k polls, and the head, whose place nobody takes, asks for the lock alone: one round trip a poll, as before.
    // The tickets order, the lease's document still excludes.
    const lineOf = (key, mine, staleAfter) => {
      const live = { $gt: ['$seen', { $add: ['$$NOW', -staleAfter] }] };
      const filter = { ...key, id: mine };
      let since = null;
      let stayed = 0;
      let isHead = false;
      return {
        // How many live tickets stand before this instance's (every live one, where it has none yet): 0 is its turn.
        async ahead() {
          if (isHead) return 0;
          const earlier = {
            $or: [
              { $lt: ['$since', since] },
              { $and: [{ $eq: ['$since', since] }, { $lt: ['$id', { $literal: mine }] }] },
            ],
          };
          const before = since === null ? live : { $and: [live, earlier] };
          const places = await waits.countDocuments({ ...key, id: { $ne: mine }, $expr: before });
          isHead = places === 0 && since !== null;
          return places;
        },
        // This instance's ticket: made at its first wait, said again once a third of its lease went by.
        async stay() {
          if (since !== null && Date.now() - stayed < staleAfter / 3) return;
          const saying = [{ $set: { since: { $ifNull: ['$since', '$$NOW'] }, seen: '$$NOW' } }];
          const options = { upsert: true, returnDocument: 'after', includeResultMetadata: false };
          const answer = await waits.findOneAndUpdate(filter, saying, options);
          since = (answer?.value ?? answer).since;
          stayed = Date.now();
        },
        // Out of the line: with the lock, or without it. A ticket that could not be taken out counts for nothing
        // once its lease went by.
        async leave() {
          if (since === null) return;
          since = null;
          try {
            await waits.deleteOne(filter);
          } catch {
            // The server's failure is the next call's to tell.
          }
        },
      };
    };

    // A lease: one document per key, this instance's while it renews it
    // every third of `staleAfter` on the server's clock; a lapsed one is
    // taken over, a live one is ALX_ERR_LOCKED (at once, or after `timeout` under
    // 'wait'). A renewal that fails is tried again every `poll` ms while two
    // thirds of `staleAfter` are left since the last one that landed, then
    // given up as lost; lost — taken by another instance, or given up —
    // `onLost` hears once, and `lease.subscribe` hears every renewal and the
    // first failure of a run (`late`). `errors` says what the lease is (the
    // database's, a named lock's).
    const hold = async (collection, key, options, errors) => {
      const { mode = 'fail', staleAfter = DEFAULT_LEASE, poll = 100, timeout = Infinity } = options;
      const { onLost = null, signal = null, queue = true, maxPoll = poll } = options;
      if (!isPeriod(staleAfter) || !isPeriod(poll)) {
        throw new ArgumentError(`A lease's staleAfter and poll are numbers of ms, 1 to ${MAX_TIMER}`);
      }
      await ensure();
      const mine = token();
      // Those who wait for a NAME stand in line for it; the database's lease, and a slot, are tried.
      const line = collection === mutexes && queue ? lineOf(key, mine, staleAfter) : null;
      const deadlineMs = Number.isFinite(timeout) ? Date.now() + timeout : Infinity;
      let held = null;
      // How far apart a long wait asks: twice as far each time, up to `maxPoll` (the maintenance's; `poll` itself
      // for a wait that is expected to end).
      let apart = poll;
      try {
        for (;;) {
          if (signal?.aborted) throw signal.reason;
          const places = line === null ? 0 : await line.ahead();
          if (places === 0) held = await take(collection, key, mine, staleAfter);
          if (held !== null) break;
          if (mode === 'fail') throw errors.held();
          if (Date.now() >= deadlineMs) throw errors.still(timeout);
          if (line !== null) await line.stay();
          // Jittered, so instances waiting for one lease do not ask in step; the k-th in line every k polls, a long
          // wait further and further apart, never slower than its ticket is kept; cut short by the signal.
          const pace = Math.min(Math.max(apart, poll * Math.max(1, places)), staleAfter / 3);
          apart = Math.min(apart * 2, isPeriod(maxPoll) ? maxPoll : poll);
          await sleep(Math.min(pace * (0.75 + Math.random() / 2), deadlineMs - Date.now()), signal);
        }
      } finally {
        if (line !== null) await line.leave();
      }
      const generation = held.gen;
      const match = { ...key, owner: mine, gen: generation };
      let isHolding = true;
      let retry = null;
      let isRenewingLease = false;
      let isLate = false;
      // When the last renewal landed, on this clock: what `expiresAt` and the retries count from.
      let lastRenewed = Date.now();
      // The third kept back: a renewal that keeps failing is given up while the lease is still live.
      const margin = Math.floor(staleAfter / 3);
      const listeners = new Set();
      // A listener is its owner's: one that throws fails neither the renewal it heard of (a `renewed` that threw
      // was read as a renewal that failed) nor the listeners after it.
      const tell = (event) => {
        for (const listener of listeners) {
          try {
            listener(event);
          } catch {
            // Nothing of the lease's to say it with.
          }
        }
      };
      const lost = (error) => {
        if (!isHolding) return;
        isHolding = false;
        leases.delete(mine);
        arm();
        if (retry !== null) clearTimeout(retry);
        if (onLost !== null) onLost(error);
      };
      const renewed = () => {
        lastRenewed = Date.now();
        isLate = false;
        tell({ state: 'renewed' });
      };
      const renew = async () => {
        if (!isHolding || isRenewingLease) return;
        isRenewingLease = true;
        try {
          const result = await collection.updateOne(match, [{ $set: { expires: { $add: ['$$NOW', staleAfter] } } }]);
          if (result.matchedCount === 0) return void lost(errors.lost('taken', null));
          renewed();
        } catch (error) {
          if (Date.now() >= lastRenewed + staleAfter - margin) return void lost(errors.lost('late', error));
          if (!isLate) {
            isLate = true;
            tell({ state: 'late', error });
          }
          retry = setTimeout(renew, poll);
          retry.unref?.();
        } finally {
          isRenewingLease = false;
        }
      };
      leases.set(mine, {
        collection,
        match,
        staleAfter,
        margin,
        ready: () => isHolding && !isRenewingLease,
        renewed,
        renew,
      });
      arm();
      return {
        owner: mine,
        gen: generation,
        /** When the lease lapses unless renewed, on this clock; null once it is let go or lost. */
        get expiresAt() {
          return isHolding ? lastRenewed + staleAfter : null;
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        async release() {
          if (!isHolding) return;
          isHolding = false;
          leases.delete(mine);
          arm();
          if (retry !== null) clearTimeout(retry);
          // The document stays, lapsed: the generation counts on from it, so a later holder is a newer one. The
          // database's lapses at the epoch; a named lock's a millisecond ago on the server's clock (a take in this
          // very millisecond finds it lapsed) — what its TTL counts a week from (at the epoch, the monitor would
          // take it within the minute).
          const now = [{ $set: { expires: { $add: ['$$NOW', -1] } } }];
          const lapse = collection === mutexes ? now : { $set: { expires: EPOCH } };
          await collection.updateOne(match, lapse);
        },
      };
    };

    // The database's lease, one document per path: the generation taken is what this handle writes with from here on.
    const lock = async (options) => {
      const held = await hold(locks, { p: path }, options, leaseErrors(path));
      owner = held.owner;
      gen = held.gen;
      return {
        gen: held.gen,
        get expiresAt() {
          return held.expiresAt;
        },
        subscribe: (listener) => held.subscribe(listener),
        release: () => held.release(),
      };
    };

    // A named lock of the path (src/lock.js `acquireNamed`): the lease over `{ p, name }`, its generation the token
    // handed to what the lock guards. No fence: it guards the application's work, not this handle's documents.
    const mutex = async (lockName, options = {}) => {
      if (typeof lockName !== 'string' || lockName.length === 0) {
        throw new ArgumentError('mutex(name): a name is a text');
      }
      const held = await hold(mutexes, { p: path, name: lockName }, options, mutexErrors(path, lockName));
      return {
        token: held.gen,
        // Who holds the name, as the lease document says it: what a slot's handle is opened with (`open`'s `holder`).
        holder: Object.freeze({ name: lockName, owner: held.owner, gen: held.gen }),
        get expiresAt() {
          return held.expiresAt;
        },
        subscribe: (listener) => held.subscribe(listener),
        release: () => held.release(),
      };
    };

    // What is leased of the path now, on the server's clock — read, nothing taken: whether the database's lease is
    // live, and the live named locks whose name begins with `prefix`. What an opener that must not take a lease
    // asks: several writers of one writer's, one writer of the slots.
    const held = async (prefix = '') => {
      await ensure();
      const live = { p: path, $expr: { $gt: ['$expires', '$$NOW'] } };
      const lease = await locks.findOne(live, { projection: { _id: 1 } });
      const docs = await many(mutexes, live, { projection: { _id: 0, name: 1 } });
      const names = [];
      for (let i = 0; i < docs.length; i++) {
        if (docs[i].name.startsWith(prefix)) names.push(docs[i].name);
      }
      return { lock: lease !== null, names };
    };

    // The catalog's rows, a document of the `catalog` collection per record (`row`, its JSON): a save writes
    // the rows that changed — never the catalog as one document, which 16 MiB would end.
    const catalog = {
      async load() {
        const head = await meta('catalog');
        if (head === null || typeof head !== 'object') return null;
        const docs = await many(collections.catalog, { p: path }, { projection: { _id: 0, sid: 1, row: 1 } });
        const rows = [];
        for (let i = 0; i < docs.length; i++) {
          let row = null;
          try {
            row = JSON.parse(docs[i].row);
          } catch (error) {
            // A row that does not read: no catalog — the core rebuilds it from the records, and that save replaces every row.
            logger?.warn?.({ event: 'catalog.row.unreadable', sid: docs[i].sid, err: error });
            return null;
          }
          rows.push([docs[i].sid, row]);
        }
        return { indexes: head.indexes, stamp: head.stamp, rows };
      },
      // Every row the collection holds for the path, whatever the head says (`capabilities.catalogRows`: several
      // writers land a row with its record) — a row that does not read is no row.
      async rows() {
        const head = await meta('catalog');
        const docs = await many(collections.catalog, { p: path }, { projection: { _id: 0, sid: 1, row: 1 } });
        const rows = [];
        for (let i = 0; i < docs.length; i++) {
          try {
            rows.push([docs[i].sid, JSON.parse(docs[i].row)]);
          } catch (error) {
            logger?.warn?.({ event: 'catalog.row.unreadable', sid: docs[i].sid, err: error });
          }
        }
        return { indexes: head?.indexes ?? null, rows };
      },
      save: (indexes, stamp, { all, changed, whole }) =>
        fenced(async (session) => {
          const ops = [];
          if (whole) {
            ops.push({ deleteMany: { filter: fence({ p: path }) } });
            const rows = all();
            for (let i = 0; i < rows.length; i++) {
              const sid = rows[i][0];
              ops.push(put({ p: path, sid }, { p: path, sid, row: JSON.stringify(rows[i][1]) }));
            }
          } else {
            for (const entry of changed) {
              const sid = entry[0];
              const row = entry[1];
              ops.push(
                row === null
                  ? deleteOf({ p: path, sid })
                  : put({ p: path, sid }, { p: path, sid, row: JSON.stringify(row) }),
              );
            }
          }
          await bulk(collections.catalog, ops, session);
          await bulk(collections.meta, [metaPut('catalog', { indexes, stamp })], session);
        }),
    };
    const engineDb = {
      path,
      capabilities,
      kv,
      records,
      pieces,
      copies,
      uniques,
      log,
      catalog,
      blobs,
      write,
      lock,
      mutex,
      held,
      close: async () => {},
    };
    if (changes) engineDb.changes = { subscribe };
    return Object.freeze(engineDb);
  };

  return Object.freeze({
    name: 'mongodb',
    capabilities,
    /** The MongoDB database every path lives in. */
    database,
    /**
     * The database at `path`; `slot` names the instance's own log where several write it at once, `holder` who holds
     * the slot (what `mutex()` answered for its lock): a write of the handle lands only while the slot is that holder's.
     */
    open: async (path, { logger = null, slot = null, holder = null } = {}) => {
      if (slot !== null && !isRecordSid(slot)) {
        throw new ArgumentError("mongoEngine().open(): a slot is a text of a record sid's class");
      }
      if (holder !== null && !isHolder(holder)) {
        throw new ArgumentError('mongoEngine().open(): holder is what mutex() answered — { name, owner, gen }');
      }
      return openDb(path, logger, slot, slot === null ? null : holder);
    },
    /**
     * Every document of the database at `path`, in every collection, its lease document too — in one transaction
     * where the engine has them. The engine's, not a handle's: no fence (the database is closed, by the contract).
     */
    remove: (path) =>
      within(async (session) => {
        for (let i = 0; i < COLLECTIONS.length; i++) {
          await bulk(collections[COLLECTIONS[i]], [{ deleteMany: { filter: { p: path } } }], session);
        }
        const options = session === undefined ? {} : { session };
        await locks.deleteOne({ p: path }, options);
        await mutexes.deleteMany({ p: path }, options);
        await waits.deleteMany({ p: path }, options);
      }),
    /** Nothing to close: the client is the caller's. */
    close: async () => {},
    /** Drops the MongoDB database — every path's collections. */
    async destroy() {
      indexed = null;
      await database.dropDatabase();
    },
  });
};

module.exports = { mongoSharedLog, mongoEngine };
