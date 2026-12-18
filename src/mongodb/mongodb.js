'use strict';

// The MongoDB engine (@alexify/syncom/mongodb `mongoEngine()`): the engine
// contract of src/engine.js over one MongoDB database — the driver's client
// injected, never required (syncom takes no dependency). Six collections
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
// set too) matched to its path on the server and without the record's text,
// its own writes told apart by the writer's token on each document. One
// instance holds a database by a lease on the server's clock, and every
// document a handle writes carries the lease's generation (`gen`): a put or
// a removal never reaches a document of a newer lease (the fence). Nothing
// here opens or closes a connection: the client is the caller's. The subpath
// also exports `mongoSharedLog` (./shared-log.js). Requires engine.js, errors.js, shared-log.js, blobs/chunked.js and
// random.js only.
//
//   collection  _id (the key as JSON)   fields beside it
//   kv          [p, ns, key]            p, ns, key, v, gen — the small named texts (node.json, schema.json, the keys, the lock…)
//   records     [p, sid]                p, sid, t, w, gen — the record's JSON as the engine was handed it, the writer's token
//   pieces      [p, sid, name]          p, sid, name, t, gen — the runs of a large block
//   copies      [p, tag, sid]           p, tag, sid, t, gen — a tag's copies of records
//   log         [p, seq]                p, seq, first, last, e, w, gen — an entry of the op log (JSON), the first and last seq of its group
//   meta        [p, key]                p, key, v, gen — the log's index and sealed segments
//   locks       p                       owner, gen, expires — the lease: its holder's token, its generation, when it lapses (a Date, the server's)
//
// A point read is `findOne({ _id })`; a range is the flat fields over an
// index (`{ p, sid: { $gt } }` sorted by `sid` over `{ p: 1, sid: 1 }`).

const { capabilitiesOf, unreadableRecord, eexist } = require('../engine.js');
const { chunkedBlobs } = require('../blobs/chunked.js');
const { SyncomError, ArgumentError } = require('../errors.js');
const { mongoSharedLog, closeQuietly } = require('./shared-log.js');
const { randomText } = require('../random.js');

const COLLECTIONS = ['kv', 'records', 'pieces', 'copies', 'log', 'meta', 'catalog', 'blobs', 'blobParts'];
// A lease per database path: `{ _id: path, owner, gen, expires }`, renewed by its holder, taken once it lapsed.
const LOCKS = 'locks';
const DEFAULT_LEASE = 30_000;
const INDEXES = {
  kv: { p: 1, ns: 1, key: 1 },
  records: { p: 1, sid: 1 },
  pieces: { p: 1, sid: 1 },
  copies: { p: 1, tag: 1, sid: 1 },
  log: { p: 1, seq: 1 },
  meta: { p: 1, key: 1 },
  catalog: { p: 1, sid: 1 },
  blobs: { p: 1, digest: 1 },
  blobParts: { p: 1, id: 1, n: 1 },
};
const DUPLICATE = 11000;
// A duplicate key as the driver reports it: the code on the error, or on the first write error of a bulk.
const isDuplicate = (error) => error?.code === DUPLICATE || error?.writeErrors?.[0]?.code === DUPLICATE;

const locked = (path, why = 'is leased by another instance') =>
  new SyncomError(`Database at ${path} ${why}`, { code: 'ALX_ERR_LOCKED', path });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

// The `_id` of a document: its key as JSON, the path first.
const keyOf = (parts) => JSON.stringify(parts);
// A blob's part: a document of `blobParts`, `[p, id, n]`, under the id its head in `blobs` names. A document holds
// 16 MiB at most; a part is what a stream of a blob holds in hand at a time.
const BLOB_PART = 4 * 1024 * 1024;
// The key back from an `_id`, or null for one that is no key of ours.
const partsOf = (_id) => {
  if (typeof _id !== 'string' || _id[0] !== '[') return null;
  try {
    const parts = JSON.parse(_id);
    return Array.isArray(parts) && typeof parts[0] === 'string' ? parts : null;
  } catch {
    return null;
  }
};

const sorted = (docs, field) => {
  const out = [];
  for (let i = 0; i < docs.length; i++) out.push(docs[i][field]);
  out.sort();
  return out;
};

const bulk = async (collection, ops, session) => {
  if (ops.length === 0) return;
  await collection.bulkWrite(ops, session === undefined ? { ordered: true } : { ordered: true, session });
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

/**
 * `mongoEngine({ client, db, name, transactions, changes })` — the engine over
 * MongoDB: `client` is the driver's `MongoClient` (connected; the driver 6 or
 * later), `name` the database every path lives in (`'syncom'`); `db` a `Db`
 * in place of the two. `transactions: true` lands a write set in one session
 * transaction (a replica set; `atomicBatch`); `changes: false` says the
 * deployment has no change streams (a standalone server). `destroy()` drops
 * the database.
 */
const mongoEngine = ({ client = null, db = null, name = 'syncom', transactions = false, changes = true } = {}) => {
  if (db === null && (client === null || typeof client?.db !== 'function')) {
    throw new ArgumentError('mongoEngine: pass the driver’s client ({ client }) or a database ({ db })');
  }
  if (transactions && typeof client?.startSession !== 'function') {
    throw new ArgumentError('mongoEngine: transactions need the client ({ client }), whose sessions they run in');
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
  });
  const collections = {};
  for (let i = 0; i < COLLECTIONS.length; i++) collections[COLLECTIONS[i]] = database.collection(COLLECTIONS[i]);
  const locks = database.collection(LOCKS);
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
    const ops = [];
    for (let i = 0; i < ready.length; i++) {
      const { p: path, owner, gen, staleAfter } = ready[i];
      ops.push({
        updateOne: {
          filter: { _id: path, owner, gen },
          update: [{ $set: { expires: { $add: ['$$NOW', staleAfter] } } }],
        },
      });
    }
    try {
      const result = await locks.bulkWrite(ops);
      if (result.matchedCount === ops.length) {
        for (let i = 0; i < ready.length; i++) ready[i].renewed();
        return;
      }
    } catch {
      // Each lease's own renewal says which failed, and keeps its own count of the run.
    }
    for (let i = 0; i < ready.length; i++) ready[i].renew();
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

  // The indexes behind every range, made once per engine (idempotent on the server).
  const ensure = () => {
    indexed ??= (async () => {
      for (let i = 0; i < COLLECTIONS.length; i++) {
        const collection = collections[COLLECTIONS[i]];
        if (typeof collection.createIndex === 'function') await collection.createIndex(INDEXES[COLLECTIONS[i]]);
      }
    })().catch((error) => {
      indexed = null;
      throw error;
    });
    return indexed;
  };

  // One write set's statements under `fn(session)`: a transaction where asked, in order otherwise.
  const within = async (fn) => {
    await ensure();
    if (!transactions) return fn(undefined);
    const session = client.startSession();
    try {
      return await session.withTransaction(() => fn(session));
    } finally {
      await session.endSession();
    }
  };
  const one = async (collection, _id, projection) => {
    await ensure();
    return collection.findOne({ _id }, { projection });
  };
  const many = async (collection, filter, options) => {
    await ensure();
    // oxlint-disable-next-line no-restricted-properties -- the driver's query, not Array#find
    return collection.find(filter, options).toArray();
  };

  const openDb = async (path, logger) => {
    await ensure();
    // The fence: every document this handle writes carries `gen`, the
    // generation of the lease — the one `lock()` takes, until then the one
    // the lease document holds (a handle that never locks writes as the
    // current holder's generation; 0 where nothing ever held the path) —
    // and no put or removal of this handle's matches a document of a newer
    // one: the upsert then tries an insert, the `_id` collides, and the
    // statement — the ordered bulk, the write set, the log's group — fails
    // as ALX_ERR_LEASE_LOST. Under transactions the lease is checked first, inside
    // the transaction, where the handle holds one.
    let gen = (await locks.findOne({ _id: path }, { projection: { _id: 0, gen: 1 } }))?.gen ?? 0;
    let owner = null;
    // The writer's token on every record and log document — one per handle, so two handles of one engine tell each other apart.
    const writer = token();
    const fence = () => ({ gen: { $not: { $gt: gen } } });
    const put = (_id, doc) => ({
      updateOne: { filter: { _id, ...fence() }, update: { $set: { ...doc, gen } }, upsert: true },
    });
    const deleteOf = (_id) => ({ deleteOne: { filter: { _id, ...fence() } } });
    const leaseLost = (cause) =>
      new SyncomError(`Database at ${path}: a newer lease holds the document, the write was refused`, {
        code: 'ALX_ERR_LEASE_LOST',
        path,
        cause,
      });
    // Every statement of this handle: under the fence, in a transaction where asked.
    const fenced = async (fn) => {
      try {
        return await within(async (session) => {
          if (session !== undefined && owner !== null) {
            const held = await locks.findOne({ _id: path, owner, gen }, { session, projection: { _id: 1 } });
            if (held === null) throw leaseLost(null);
          }
          return fn(session);
        });
      } catch (error) {
        throw isDuplicate(error) ? leaseLost(error) : error;
      }
    };

    const kv = {
      get: async (ns, key) => (await one(collections.kv, keyOf([path, ns, key]), { _id: 0, v: 1 }))?.v ?? null,
      has: async (ns, key) => (await one(collections.kv, keyOf([path, ns, key]), { _id: 1 })) !== null,
      list: async (ns) =>
        sorted(await many(collections.kv, { p: path, ns }, { projection: { _id: 0, key: 1 } }), 'key'),
      put: (ns, key, value) =>
        fenced((session) =>
          bulk(collections.kv, [put(keyOf([path, ns, key]), { p: path, ns, key, v: `${value}` })], session),
        ),
      remove: (ns, key) => fenced((session) => bulk(collections.kv, [deleteOf(keyOf([path, ns, key]))], session)),
      // The exclusive create the lock needs: an insert, refused on the key's unique `_id`.
      create: async (ns, key, value) => {
        await ensure();
        const _id = keyOf([path, ns, key]);
        try {
          await collections.kv.insertOne({ _id, p: path, ns, key, v: `${value}`, gen });
        } catch (error) {
          throw isDuplicate(error) ? eexist(`${ns}/${key}`) : error;
        }
      },
    };

    const records = {
      get: async (sid) => {
        const doc = await one(collections.records, keyOf([path, sid]), { _id: 0, t: 1 });
        return doc === null ? null : parsed(sid, doc.t);
      },
      raw: async (sid) => (await one(collections.records, keyOf([path, sid]), { _id: 0, t: 1 }))?.t ?? null,
      has: async (sid) => (await one(collections.records, keyOf([path, sid]), { _id: 1 })) !== null,
      // One query over the keys (`$in`), the result in the order asked.
      getMany: async (sids) => {
        const keys = [];
        for (let i = 0; i < sids.length; i++) keys.push(keyOf([path, sids[i]]));
        const docs = await many(collections.records, { _id: { $in: keys } }, { projection: { _id: 0, sid: 1, t: 1 } });
        const texts = new Map();
        for (let i = 0; i < docs.length; i++) texts.set(docs[i].sid, docs[i].t);
        const found = new Map();
        for (let i = 0; i < sids.length; i++) {
          const text = texts.get(sids[i]);
          if (text !== undefined) found.set(sids[i], parsed(sids[i], text));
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
        (await one(collections.pieces, keyOf([path, sid, piece]), { _id: 0, t: 1 }))?.t ?? null,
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
        fenced((session) => bulk(collections.pieces, [deleteOf(keyOf([path, sid, piece]))], session)),
    };

    const copies = {
      get: async (tag, sid) => (await one(collections.copies, keyOf([path, tag, sid]), { _id: 0, t: 1 }))?.t ?? null,
      has: async (tag, sid) => (await one(collections.copies, keyOf([path, tag, sid]), { _id: 1 })) !== null,
      sids: async (tag) =>
        sorted(await many(collections.copies, { p: path, tag }, { projection: { _id: 0, sid: 1 } }), 'sid'),
      put: (tag, sid, text) =>
        fenced((session) =>
          bulk(collections.copies, [put(keyOf([path, tag, sid]), { p: path, tag, sid, t: text })], session),
        ),
      remove: (tag, sid) => fenced((session) => bulk(collections.copies, [deleteOf(keyOf([path, tag, sid]))], session)),
      drop: (tag) =>
        fenced((session) =>
          bulk(collections.copies, [{ deleteMany: { filter: { p: path, tag, ...fence() } } }], session),
        ),
    };

    // Attachments' bytes: a head a document of `blobs` by digest, the bytes in documents of `blobParts` under the
    // head's id (src/blobs/chunked.js), every statement fenced like any other of this handle.
    const headKey = (digest) => keyOf([path, digest]);
    const headOf = async (digest) => {
      const doc = await one(collections.blobs, headKey(digest), { _id: 0, id: 1, size: 1, count: 1 });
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
      // `$setOnInsert` alone: a head that is there is never written over, whoever laid it and under which lease.
      putHead: async (digest, head) => {
        const fields = { p: path, digest, id: head.id, size: head.size, count: head.count, gen };
        try {
          return await fenced(async (session) => {
            const options = session === undefined ? { upsert: true } : { upsert: true, session };
            const laid = await collections.blobs.updateOne({ _id: headKey(digest) }, { $setOnInsert: fields }, options);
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
        const filter = { _id: headKey(digest), ...fence() };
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
        bytesOf((await one(collections.blobParts, keyOf([path, id, index]), { _id: 0, b: 1 }))?.b),
      putPart: (id, index, bytes) =>
        fenced((session) =>
          bulk(collections.blobParts, [put(keyOf([path, id, index]), { p: path, id, n: index, b: bytes })], session),
        ),
      removeParts: (id) =>
        fenced((session) =>
          bulk(collections.blobParts, [{ deleteMany: { filter: { p: path, id, ...fence() } } }], session),
        ),
      // Every id that has a part has a first one.
      partIds: async () =>
        sorted(await many(collections.blobParts, { p: path, n: 0 }, { projection: { _id: 0, id: 1 } }), 'id'),
    });

    const meta = async (key) => {
      const doc = await one(collections.meta, keyOf([path, key]), { _id: 0, v: 1 });
      if (doc === null) return null;
      try {
        return JSON.parse(doc.v);
      } catch (error) {
        // A meta document that does not read is none: an index that is no index, no segments — said out loud.
        logger?.warn?.({ event: 'log.meta.unreadable', key, err: error });
        return null;
      }
    };
    const metaPut = (key, value) => put(keyOf([path, key]), { p: path, key, v: JSON.stringify(value) });

    // The op log's medium: a document per entry with the first and last seq
    // of its group, the index and the sealed segments in the meta collection.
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
        put(keyOf([path, entry.seq]), {
          p: path,
          seq: entry.seq,
          first: group.first,
          last: group.last,
          e: JSON.stringify(entry),
          w: writer,
        });
      // Every document at or past `first`: what a group whose write failed
      // after it landed left — its seqs were taken back and are this group's
      // now. Nothing acknowledged sits there (a seq is handed out once per
      // epoch), so the wipe is the group's first statement, and a best effort
      // after a failure, before the next open could read the leftovers.
      const atOrPast = (first) => ({ p: path, seq: { $gte: first }, ...fence() });
      const wipeFrom = (first) => ({ deleteMany: { filter: atOrPast(first) } });
      return {
        journaled: false,
        async load() {
          const index = await meta('index');
          const saved = await meta('segments');
          segments = Array.isArray(saved) ? saved : [];
          const docs = await many(
            collections.log,
            { p: path },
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
        async append(entries, _headers, { first, last, onFail }) {
          const group = { first, last };
          const ops = [wipeFrom(first)];
          for (let i = 0; i < entries.length; i++) ops.push(row(entries[i], group));
          try {
            await fenced((session) => bulk(collections.log, ops, session));
          } catch (error) {
            try {
              await collections.log.deleteMany(atOrPast(first));
            } catch {
              // The next group wipes it; a reopen before that leaves a group short of its documents out.
            }
            onFail(error);
            return false;
          }
          for (let i = 0; i < entries.length; i++) groupOf.set(entries[i].seq, group);
          groups.push(group);
          return true;
        },
        // The list in memory moves once the medium has it: a seal or a drop that fails leaves it as it was.
        async seal(entries, from, to) {
          const next = segments.concat([{ from, to, count: entries.length }]);
          await fenced((session) => bulk(collections.meta, [metaPut('segments', next)], session));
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
              [{ deleteMany: { filter: { p: path, seq: { $gte: segment.from, $lte: segment.to }, ...fence() } } }],
              session,
            );
            await bulk(collections.meta, [metaPut('segments', rest)], session);
          });
          segments = rest;
          for (let seq = segment.from; seq <= segment.to; seq++) groupOf.delete(seq);
        },
        saveIndex: (index) => fenced((session) => bulk(collections.meta, [metaPut('index', index)], session)),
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
    // another instance's (a deletion carries no document, so no token): kept
    // only while a subscription of this handle is live, added once the
    // write landed.
    const deleted = new Set();
    let listening = 0;

    // One write set: a bulk write per collection, kv puts first and kv
    // removals last, the pieces a record makes before it and the ones it
    // drops after it — in one transaction where the engine has them.
    const write = async (batch) => {
      const kvPuts = [];
      const made = [];
      const recordOps = [];
      const removedKeys = [];
      const dropped = [];
      const copied = [];
      const kvDrops = [];
      const puts = batch.kv?.put;
      if (puts !== undefined) {
        for (let i = 0; i < puts.length; i++) {
          const kvPut = puts[i];
          const ns = kvPut[0];
          const key = kvPut[1];
          const value = kvPut[2];
          kvPuts.push(put(keyOf([path, ns, key]), { p: path, ns, key, v: `${value}` }));
        }
      }
      const rows = batch.records;
      if (rows !== undefined) {
        for (let i = 0; i < rows.length; i++) {
          const rowOf = rows[i];
          const sid = rowOf.sid;
          const makes = rowOf.pieces?.put;
          if (makes !== undefined) {
            for (let k = 0; k < makes.length; k++) {
              made.push(put(keyOf([path, sid, makes[k][0]]), { p: path, sid, name: makes[k][0], t: makes[k][1] }));
            }
          }
          const text = rowOf.stored !== undefined ? JSON.stringify(rowOf.stored) : rowOf.text;
          recordOps.push(put(keyOf([path, sid]), { p: path, sid, t: text, w: writer }));
          const drops = rowOf.pieces?.remove;
          if (drops !== undefined) {
            for (let k = 0; k < drops.length; k++) dropped.push(deleteOf(keyOf([path, sid, drops[k]])));
          }
        }
      }
      const removed = batch.remove;
      if (removed !== undefined) {
        for (let i = 0; i < removed.length; i++) {
          const key = keyOf([path, removed[i]]);
          recordOps.push(deleteOf(key));
          removedKeys.push(key);
        }
      }
      const copiesPut = batch.copies?.put;
      if (copiesPut !== undefined) {
        for (let i = 0; i < copiesPut.length; i++) {
          const copy = copiesPut[i];
          const tag = copy[0];
          const sid = copy[1];
          const text = copy[2];
          copied.push(put(keyOf([path, tag, sid]), { p: path, tag, sid, t: text }));
        }
      }
      const removals = batch.kv?.remove;
      if (removals !== undefined) {
        for (let i = 0; i < removals.length; i++) kvDrops.push(deleteOf(keyOf([path, removals[i][0], removals[i][1]])));
      }
      if (kvPuts.length + made.length + recordOps.length + dropped.length + copied.length + kvDrops.length === 0) {
        return;
      }
      await fenced(async (session) => {
        // The tags' copies before the records they keep the past of (a crash between leaves a copy, never a
        // changed record without one — the files engine's order), the pieces a record makes before it, the ones
        // it drops after.
        await bulk(collections.kv, kvPuts, session);
        await bulk(collections.copies, copied, session);
        await bulk(collections.pieces, made, session);
        await bulk(collections.records, recordOps, session);
        await bulk(collections.pieces, dropped, session);
        await bulk(collections.kv, kvDrops, session);
      });
      if (listening > 0) {
        for (let i = 0; i < removedKeys.length; i++) deleted.add(removedKeys[i]);
      }
    };

    // What another instance over the same database wrote — `{ records: [sid] }`
    // per document, this instance's own left out — through a change stream
    // on `records`, matched to this path on the server (`fullDocument.p`; a
    // deletion carries no document, so by the key's prefix) and without the
    // record's text: one message per document, never per set, and a
    // follower re-reads what it hears. An update carries its document only
    // looked up (`updateLookup`: every put is an upsert). The stream's end —
    // an error, a close — reaches the listener once as `{ error }`, and the
    // subscription is over: the follower subscribes again and reads whole.
    // The `log` collection is not watched: a follower's log is as of its
    // open until the shared log.
    const subscribe = (listener) => {
      // `["<p>",` — what every key of this path's records begins with.
      const prefix = `${keyOf([path]).slice(0, -1)},`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const pipeline = [
        {
          $match: {
            $or: [{ 'fullDocument.p': path }, { operationType: 'delete', 'documentKey._id': { $regex: `^${prefix}` } }],
          },
        },
        { $project: { 'fullDocument.t': 0 } },
      ];
      const stream = collections.records.watch(pipeline, { fullDocument: 'updateLookup' });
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
        const parts = partsOf(event.documentKey?._id);
        if (parts === null || parts[0] !== path || parts.length !== 2) return;
        if (event.operationType === 'delete') {
          if (deleted.delete(event.documentKey._id)) return;
        } else if (event.fullDocument?.w === writer) return;
        listener({ p: path, records: [parts[1]] });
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

    // The lease document made or taken, on the server's clock: `{ gen }` once
    // it is this instance's, null while another holds it.
    const take = async (mine, staleAfter) => {
      try {
        // A path never leased: the document is made with an expiry on this
        // clock — the one round trip the client's clock is trusted for — and
        // set on the server's at once.
        await locks.insertOne({ _id: path, owner: mine, gen: 1, expires: new Date(Date.now() + staleAfter) });
        await locks.updateOne({ _id: path, owner: mine }, [{ $set: { expires: { $add: ['$$NOW', staleAfter] } } }]);
        return { gen: 1 };
      } catch (error) {
        if (!isDuplicate(error)) throw error;
      }
      // Leased before: taken once the server says it lapsed, the generation one up.
      const taken = await locks.findOneAndUpdate(
        { _id: path, $expr: { $lt: ['$expires', '$$NOW'] } },
        [
          {
            $set: {
              owner: mine,
              gen: { $add: [{ $ifNull: ['$gen', 0] }, 1] },
              expires: { $add: ['$$NOW', staleAfter] },
            },
          },
        ],
        { returnDocument: 'after', includeResultMetadata: false },
      );
      // The document (the driver 6 or later); `{ value }` around it on an older one.
      const doc = taken?.value ?? taken;
      return doc !== null && doc !== undefined && doc.owner === mine ? { gen: doc.gen } : null;
    };

    // The lease: one document per path, this instance's while it renews it
    // every third of `staleAfter` on the server's clock; a lapsed one is
    // taken over, a live one is ALX_ERR_LOCKED (at once, or after `timeout` under
    // 'wait'). A renewal that fails is tried again every `poll` ms while two
    // thirds of `staleAfter` are left since the last one that landed, then
    // given up as lost; lost — taken by another instance, or given up —
    // `onLost` hears once, and `lease.subscribe` hears every renewal and the
    // first failure of a run (`late`). The generation taken is what this
    // handle writes with from here on.
    const lock = async ({
      mode = 'fail',
      staleAfter = DEFAULT_LEASE,
      poll = 100,
      timeout = Infinity,
      onLost = null,
      signal = null,
    }) => {
      await ensure();
      const mine = token();
      const deadlineMs = Number.isFinite(timeout) ? Date.now() + timeout : Infinity;
      let held = null;
      for (;;) {
        held = await take(mine, staleAfter);
        if (held !== null) break;
        if (mode === 'fail') throw locked(path);
        if (Date.now() >= deadlineMs) throw locked(path, `is still leased after ${timeout} ms`);
        if (signal?.aborted) throw signal.reason;
        await sleep(poll);
      }
      const generation = held.gen;
      owner = mine;
      gen = generation;
      let isHolding = true;
      let retry = null;
      let isRenewingLease = false;
      let isLate = false;
      // When the last renewal landed, on this clock: what `expiresAt` and the retries count from.
      let lastRenewed = Date.now();
      // The third kept back: a renewal that keeps failing is given up while the lease is still live.
      const margin = Math.floor(staleAfter / 3);
      const listeners = new Set();
      const tell = (event) => {
        for (const listener of listeners) listener(event);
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
          const result = await locks.updateOne({ _id: path, owner: mine, gen: generation }, [
            { $set: { expires: { $add: ['$$NOW', staleAfter] } } },
          ]);
          if (result.matchedCount === 0) {
            const message = `The lease on ${path} was taken by another instance`;
            return void lost(new SyncomError(message, { code: 'ALX_ERR_LEASE_LOST', path, reason: 'taken' }));
          }
          renewed();
        } catch (error) {
          if (Date.now() >= lastRenewed + staleAfter - margin) return void lost(error);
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
        p: path,
        owner: mine,
        gen: generation,
        staleAfter,
        margin,
        ready: () => isHolding && !isRenewingLease,
        renewed,
        renew,
      });
      arm();
      return {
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
          // The document stays, lapsed: the generation counts on from it, so a later holder is a newer one.
          await locks.updateOne({ _id: path, owner: mine, gen: generation }, { $set: { expires: new Date(0) } });
        },
      };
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
      save: (indexes, stamp, { all, changed, whole }) =>
        fenced(async (session) => {
          const ops = [];
          if (whole) {
            ops.push({ deleteMany: { filter: { p: path, ...fence() } } });
            const rows = all();
            for (let i = 0; i < rows.length; i++) {
              ops.push(put(keyOf([path, rows[i][0]]), { p: path, sid: rows[i][0], row: JSON.stringify(rows[i][1]) }));
            }
          } else {
            for (const entry of changed) {
              const sid = entry[0];
              const row = entry[1];
              ops.push(
                row === null
                  ? deleteOf(keyOf([path, sid]))
                  : put(keyOf([path, sid]), { p: path, sid, row: JSON.stringify(row) }),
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
      log,
      catalog,
      blobs,
      write,
      lock,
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
    open: (path, { logger = null } = {}) => openDb(path, logger),
    /**
     * Every document of the database at `path`, in every collection, its lease document too — in one transaction
     * where the engine has them. The engine's, not a handle's: no fence (the database is closed, by the contract).
     */
    remove: (path) =>
      within(async (session) => {
        for (let i = 0; i < COLLECTIONS.length; i++) {
          await bulk(collections[COLLECTIONS[i]], [{ deleteMany: { filter: { p: path } } }], session);
        }
        await locks.deleteOne({ _id: path }, session === undefined ? {} : { session });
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
