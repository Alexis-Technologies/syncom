'use strict';

// The IndexedDB engine (@alexify/syncom/idb `idbEngine()`): the engine
// contract of src/engine.js over object stores, not files. One IndexedDB
// database per engine `name`, every key prefixed by the database's path so
// several databases share it; a record is a structured clone of the object
// it was handed (no JSON text made or parsed), a write set is ONE readwrite
// transaction over the stores it touches, a group of the op log one
// transaction over the `log` store, and a listing or a range is one
// `getAll`/`getAllKeys` over a key range — where the file store
// (`createIdbFsi`) spent a transaction per file and the catalog a rewrite
// of one whole file. No requires beyond engine.js, local-id.js, blobs/chunked.js, random.js, concurrent.js and errors.js: it ships
// to the browser on its own.
//
//   store     keyPath            holds
//   kv        [p, ns, key]       { value } — the small named texts (node.json, schema.json, the keys, the lock…)
//   records   [p, sid]           { id, rev, stored } the record as the engine was handed it, or { id, rev, text } one
//                                that is no record — `id` its `_id`, `rev` its count of writes
//   pieces    [p, sid, name]     { text } the runs of a large block, by the name the record's meta holds
//   copies    [p, tag, sid]      { text } a tag's copies of records
//   log       [p, s, seq]        { entry, first } an entry of the op log of the slot `s` ('' without one) and the
//                                first seq of its group
//   meta      [p, key]           the log's index and sealed segments (`index:<slot>`, `segments:<slot>` with a slot),
//                                the catalog's rows, `ids` the last `_id` handed out
//   uniques   [p, entity, key, value]  { sid } a unique key's reservation: the record that holds the value
//
// A record's `_id` is a counter of the database in `meta`, read and moved in the readwrite transaction of the write
// set that makes a record — another tab that writes next reads it there too — and kept on the record's row: a write
// of the record after its first takes it from the row of the set (the `_id` the core read) or, where the row names
// none, from the row it overwrites, read in the same transaction.
//
// Another tab over the same database hears every write through a
// BroadcastChannel named after the engine (`db.changes`), where the platform
// has one, a handle's own writes told apart by its token. The lock stays the
// database's (Web Locks in a browser).
//
// Several instances write one database at once where there is a channel (`capabilities.concurrent`: the others'
// writes are heard through it), each through a slot (`open(path, { slot })`: the log the slot's own, every other
// store the path's). A record counts its writes (`rev`); a set reads, in its own readwrite transaction and before
// any write, the rows it is based on and the holders of the values it claims, and lands only where none moved
// (ALX_ERR_WRITE_CONFLICT otherwise, the transaction aborted); a log group carries the rest of its landing
// (`append(…, { with })`) in the same transaction. IndexedDB runs two readwrite transactions over one store one at a
// time, across connections and tabs alike: that is the compare-and-set.

const { capabilitiesOf, nextAfter, prefixRange, unreadableRecord, eexist } = require('../engine.js');
const { isCountedId, withoutLocalId } = require('../local-id.js');
const { chunkedBlobs } = require('../blobs/chunked.js');
const { SyncomError, ArgumentError } = require('../errors.js');
const { isSlot, slotKeys, writeConflict } = require('../concurrent.js');
const { randomText } = require('../random.js');

const STORES = ['kv', 'records', 'pieces', 'copies', 'log', 'meta', 'blobs', 'blobParts', 'uniques', 'catalog'];
const KEYS = {
  kv: ['p', 'ns', 'key'],
  records: ['p', 'sid'],
  pieces: ['p', 'sid', 'name'],
  copies: ['p', 'tag', 'sid'],
  log: ['p', 's', 'seq'],
  meta: ['p', 'key'],
  blobs: ['p', 'digest'],
  blobParts: ['p', 'id', 'n'],
  uniques: ['p', 'entity', 'key', 'value'],
  // The catalog's rows several writers land with their records, a row a record (one writer's is one value of `meta`).
  catalog: ['p', 'sid'],
};
// A blob's part: a row of `blobParts`, and what a stream of a blob holds in hand at a time.
const BLOB_PART = 1024 * 1024;
// A blob's head as the chunked keyspace reads it, from its row of `blobs`.
const headOf = (row) => (row === undefined ? null : { id: row.id, size: row.size, count: row.count });
// The database's version: every store is made in the one upgrade a new database gets. Nothing is published, so no
// older database is upgraded — a store added before the first release joins STORES at this version.
const VERSION = 1;

const request = (idbRequest) =>
  new Promise((resolve, reject) => {
    idbRequest.onsuccess = () => resolve(idbRequest.result);
    idbRequest.onerror = () => reject(idbRequest.error);
  });

const completion = (tx) =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    // An abort that names no error (the browser's, a `versionchange`) is said with syncom's code all the same.
    tx.onabort = (event) =>
      reject(
        tx.error ??
          event?.target?.error ??
          new SyncomError('The IndexedDB transaction was aborted', { code: 'ALX_ERR_ABORTED' }),
      );
  });

const unreadable = (sid) => unreadableRecord(SyncomError, sid);

// A record given as text: the object it parses to, or the text kept aside (read as ALX_ERR_INTEGRITY).
const parsed = (text) => {
  try {
    const value = JSON.parse(text);
    return value === null || typeof value !== 'object' || Array.isArray(value) ? { text } : { stored: value };
  } catch {
    return { text };
  }
};
// The meta key of the last `_id` the database handed out.
const IDS = 'ids';
// What a set that read nothing knows: no row it overwrites, no holder, the counter untouched.
const UNREAD = Object.freeze({ last: 0, olds: Object.freeze([]), holders: Object.freeze([]) });
// How many `_id`s a handle without a slot reserves in the counter at once: the records it makes after cost no read
// and no write of it — a block's rest is skipped where the handle closes, never handed out twice.
const IDS_BLOCK = 256;

// A stored record's count of writes. A row put by a handle without a slot that read nothing of it (a rewrite that
// names its `_id`: one writer, whom nobody compares against) holds none, and counts as 1.
const revOf = (row) => (typeof row.rev === 'number' ? row.rev : 1);

// A slot's handle whose slot is another holder's now: nothing of its write landed.
const slotLost = (path, slot) =>
  new SyncomError(`Database at ${path}: slot ${slot} is another instance's now, the write was refused`, {
    code: 'ALX_ERR_LEASE_LOST',
    path,
    slot,
  });

// The kv namespace of the named locks (src/lock.js LOCKS_NAMESPACE, said again here), and who holds one as the kv
// lease names it (src/named-lock.js `holder`): the lock's name and its owner's id.
const LOCKS = 'locks';
// The namespace of the tickets of those who wait for one (WAITS_NAMESPACE): the medium's as well.
const WAITS = 'waits';
const isMediums = (ns) => ns === LOCKS || ns === WAITS;
const isHolder = (value) =>
  typeof value === 'object' && value !== null && typeof value.name === 'string' && typeof value.id === 'string';

// What a set reads before it writes, decided before its transaction opens (a rev that is no count refused at once):
// the rows it is based on (`rev`), the rows that name no `_id` (the one they overwrite keeps its own, else the
// counter gives one) and, in a slot's handle, every row (a slot counts every write of a record).
const planOf = (batch, isCounting) => {
  const rows = batch.records ?? [];
  const wanted = [];
  let isCounterRead = false;
  let isBased = false;
  // The rows the core says are new (`fresh`: it read the store and found none): no row to read for the `_id` of.
  let fresh = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const rev = row.rev;
    if (rev !== undefined) {
      if (!Number.isSafeInteger(rev) || rev < 0) throw new ArgumentError(`write(): record ${row.sid}: rev is a count`);
      isBased = true;
    }
    const hasId = isCountedId(row._id);
    const isNew = !hasId && row.fresh === true && !isCounting && rev === undefined;
    if (isNew) fresh++;
    else if (!hasId) isCounterRead = true;
    if (isCounting || rev !== undefined || (!hasId && !isNew)) wanted.push(i);
  }
  // The removals at a rev (`[sid, rev]`): the record removed only at the rev it was judged at.
  const judged = [];
  const removed = batch.remove ?? [];
  for (let i = 0; i < removed.length; i++) {
    if (typeof removed[i] === 'string') continue;
    const rev = removed[i][1];
    if (!Number.isSafeInteger(rev) || rev < 0) {
      throw new ArgumentError(`write(): record ${removed[i][0]}: rev is a count`);
    }
    judged.push(removed[i]);
  }
  // The reservations removed from the holder judged (`[entity, key, value, sid]`): their rows are read first.
  const released = [];
  const freed = batch.uniques?.remove ?? [];
  for (let i = 0; i < freed.length; i++) {
    if (freed[i].length > 3) released.push(freed[i]);
  }
  // The catalog's rows laid at a rev (`[sid, row, rev]`): their records are read first, and a row lands only where
  // its record is still at that rev.
  const laid = [];
  const carried = batch.catalog?.put ?? [];
  for (let i = 0; i < carried.length; i++) {
    if (carried[i][2] !== undefined) laid.push(carried[i]);
  }
  const claims = batch.uniques?.claim ?? [];
  // `from`: the first `_id` of the handle's block the new rows take; `isReserving`, `reserved`: a block taken in
  // this set's transaction (`takeIds`, `landRecords`).
  const counting = { fresh, from: null, isReserving: false, reserved: null };
  return { rows, wanted, isCounterRead, isBased, judged, released, laid, claims, ...counting };
};

// What a set that read nothing may free of the reservations it names a holder for: nothing.
const NONE_FREED = new Set();

// A removal of a set: a sid, or `[sid, rev]`.
const sidOfRemoval = (removal) => (typeof removal === 'string' ? removal : removal[0]);

// The stores a set touches: none for a set of nothing.
const storesOf = (batch) => {
  const names = [];
  if (batch.kv !== undefined) names.push('kv');
  if (batch.records !== undefined || batch.remove !== undefined) names.push('records', 'pieces');
  if (batch.records !== undefined) names.push('meta');
  if (batch.copies !== undefined) names.push('copies');
  if (batch.uniques !== undefined) names.push('uniques');
  if (batch.catalog !== undefined) {
    names.push('catalog');
    // A row laid at a rev reads its record, in a set that may write none.
    if (!names.includes('records')) names.push('records');
  }
  return names;
};

// What moved of what the set was based on, from what it read: every record whose rev is not its row's (absent: 0),
// every claim another sid holds — ALX_ERR_WRITE_CONFLICT naming them all, before any write is queued.
const checkMoved = (plan, olds, holders, gone) => {
  const moved = [];
  if (plan.isBased) {
    for (let i = 0; i < plan.rows.length; i++) {
      const based = plan.rows[i].rev;
      if (based === undefined) continue;
      const old = olds[i];
      if ((old === null ? 0 : revOf(old)) !== based) moved.push(plan.rows[i].sid);
    }
  }
  for (let i = 0; i < plan.judged.length; i++) {
    const old = gone[i];
    if ((old === undefined ? 0 : revOf(old)) !== plan.judged[i][1]) moved.push(plan.judged[i][0]);
  }
  const refused = [];
  for (let k = 0; k < plan.claims.length; k++) {
    const claim = plan.claims[k];
    const holder = holders[k];
    if (holder !== undefined && holder.sid !== claim[3]) refused.push([claim[0], claim[1], claim[2], holder.sid]);
  }
  if (moved.length > 0 || refused.length > 0) throw writeConflict(moved, refused);
};

// The room: the browser's Storage API estimate for the origin (every database of it), where there is one.
const estimate = async () => {
  const storage = globalThis.navigator?.storage;
  if (storage === undefined || typeof storage.estimate !== 'function') return { usage: null, quota: null };
  const { usage = null, quota = null } = await storage.estimate();
  return { usage, quota };
};

// The token a handle's messages carry, one per handle: two handles of one engine (two instances in one tab) are two.
const mint = () => `${Date.now().toString(36)}${randomText(6)}`;

/**
 * `idbEngine({ name, indexedDB, IDBKeyRange, durability, channel })` — the engine over
 * IndexedDB: the database `name` is opened lazily and reopened after another
 * tab deletes it; `durability` is the transactions' (`'default'`,
 * `'relaxed'`, `'strict'`); `close()` closes the connection. Several writers
 * where there is a channel (`capabilities.concurrent`).
 */
const idbEngine = ({
  name: databaseName = 'syncom',
  indexedDB = globalThis.indexedDB,
  IDBKeyRange: KeyRange = globalThis.IDBKeyRange,
  durability = 'default',
  channel: Channel = globalThis.BroadcastChannel,
} = {}) => {
  if (!indexedDB || typeof indexedDB.open !== 'function') {
    throw new ArgumentError('idbEngine: no indexedDB — pass one, or use another engine');
  }
  if (!KeyRange || typeof KeyRange.bound !== 'function') {
    throw new ArgumentError('idbEngine: no IDBKeyRange — pass one');
  }
  const canBroadcast = typeof Channel === 'function';
  const capabilities = capabilitiesOf({
    atomicBatch: true,
    exclusiveCreate: true,
    indexes: true,
    changeStream: canBroadcast,
    shared: true,
    blobs: true,
    localId: true,
    uniques: true,
    // Many writers: a set checked and landed whole in its transaction (always), every other instance's records heard
    // — through the channel alone, so none without one: an instance would never learn what the others wrote.
    concurrent: canBroadcast,
    // The catalog's rows ride in a write set, in its transaction: what several writers open from.
    catalogRows: canBroadcast,
  });
  let opening = null;
  let bus = null;

  const open = () => {
    opening ??= new Promise((resolve, reject) => {
      const openRequest = indexedDB.open(databaseName, VERSION);
      openRequest.onupgradeneeded = () => {
        const db = openRequest.result;
        for (let i = 0; i < STORES.length; i++) db.createObjectStore(STORES[i], { keyPath: KEYS[STORES[i]] });
      };
      openRequest.onsuccess = () => {
        const db = openRequest.result;
        // Another tab deletes the database: let go, and the next call opens it again.
        db.onversionchange = () => {
          db.close();
          opening = null;
        };
        resolve(db);
      };
      openRequest.onerror = () => {
        opening = null;
        reject(openRequest.error);
      };
    });
    return opening;
  };

  // One transaction; `fn(stores)` makes its requests on the stores named,
  // synchronously, and the promise it answers (if any) is awaited before
  // the completion.
  const transaction = async (names, mode, fn) => {
    const db = await open();
    const tx = db.transaction(names, mode, { durability });
    const completed = completion(tx);
    completed.catch(() => {});
    const stores = {};
    for (let i = 0; i < names.length; i++) stores[names[i]] = tx.objectStore(names[i]);
    let value = undefined;
    try {
      value = await fn(stores, tx);
    } catch (error) {
      // A request that threw (a value no structured clone takes): the requests queued before it go with it.
      try {
        tx.abort();
      } catch {
        // Aborted already by the request itself.
      }
      throw error;
    }
    if (mode === 'readwrite' && typeof tx.commit === 'function') tx.commit();
    await completed;
    return value;
  };

  // Every key of a store that begins with `prefix` (an array of components):
  // a shorter array sorts before any longer one it is a prefix of, and an
  // array component sorts after every string and number, so `[]` is the
  // ceiling.
  const under = (prefix, { after = null, exclusive = false } = {}) => {
    const lower = after === null ? prefix : [...prefix, after];
    return KeyRange.bound(lower, [...prefix, []], after !== null || exclusive, true);
  };

  // A message to every other handle over the database name, `token` its handle's.
  const post = (message) => {
    if (!canBroadcast) return;
    bus ??= new Channel(`syncom:${databaseName}`);
    // A BroadcastChannel's postMessage takes no target origin.
    // oxlint-disable-next-line unicorn/require-post-message-target-origin
    bus.postMessage(message);
  };

  // `slot` (a text of the sid class, or null): the handle's log is the slot's own — its rows keyed by it, its index
  // and segments the meta keys `index:<slot>` and `segments:<slot>` — and every other store the path's.
  // `holder` (a slot's, or null — under Web Locks a slot's lock is never lost, and names none): who holds the slot's
  // lock, as the kv lease names it. Every readwrite transaction of the handle joins the `kv` store and reads the
  // lock's row first — IndexedDB runs two readwrite transactions over one store one at a time, so a takeover cannot
  // land between the read and the commit — and writes nothing once the slot is another's (ALX_ERR_LEASE_LOST). A
  // named lock's own keys (the `locks` namespace) are the medium's: written whoever holds the slot.
  const openDb = (path, slot, holder) => {
    const logSlot = slot ?? '';
    const { indexKey, segmentsKey } = slotKeys(slot);
    // A slot's handle counts every write of a record (the others compare against it): it reads every row it puts.
    const isCounting = slot !== null;
    // The `_id`s this handle may hand out without asking the counter: what is left of the block it reserved there.
    let block = { next: 1, end: 0 };
    // What this handle tells the others carries its token, so its own subscription leaves it out.
    const writer = mint();
    const heldBy = async (stores, tx, fn) => {
      const row = await request(stores.kv.get([path, LOCKS, holder.name]));
      let id = null;
      try {
        id = JSON.parse(row?.value ?? 'null')?.id ?? null;
      } catch {
        id = null;
      }
      if (id !== holder.id) throw slotLost(path, slot);
      return fn(stores, tx);
    };
    // A writing transaction of this handle over the stores named: as it is without a holder to answer for.
    const writing =
      holder === null
        ? (names, fn) => transaction(names, 'readwrite', fn)
        : (names, fn) =>
            transaction(names.indexOf('kv') === -1 ? names.concat(['kv']) : names, 'readwrite', (stores, tx) =>
              heldBy(stores, tx, fn),
            );
    const plain = (names, fn) => transaction(names, 'readwrite', fn);

    const kv = {
      get: (ns, key) =>
        transaction(
          ['kv'],
          'readonly',
          async ({ kv: store }) => (await request(store.get([path, ns, key])))?.value ?? null,
        ),
      has: (ns, key) =>
        transaction(
          ['kv'],
          'readonly',
          async ({ kv: store }) => (await request(store.getKey([path, ns, key]))) !== undefined,
        ),
      list: (ns, options) =>
        transaction(['kv'], 'readonly', async ({ kv: store }) => {
          const range = prefixRange(options);
          const bounds =
            range === null
              ? under([path, ns])
              : KeyRange.bound([path, ns, range.from], [path, ns, range.to], false, true);
          const keys = await request(store.getAllKeys(bounds));
          const names = [];
          for (let i = 0; i < keys.length; i++) names.push(keys[i][2]);
          return names;
        }),
      put: (ns, key, value) =>
        (isMediums(ns) ? plain : writing)(
          ['kv'],
          ({ kv: store }) => void store.put({ p: path, ns, key, value: `${value}` }),
        ),
      remove: (ns, key) =>
        (isMediums(ns) ? plain : writing)(['kv'], ({ kv: store }) => void store.delete([path, ns, key])),
      // `add` refuses a key that is there: the exclusive create the lock needs.
      create: (ns, key, value) =>
        (isMediums(ns) ? plain : writing)(['kv'], async ({ kv: store }) => {
          try {
            await request(store.add({ p: path, ns, key, value: `${value}` }));
          } catch (error) {
            throw error?.name === 'ConstraintError' ? eexist(`${ns}/${key}`) : error;
          }
        }),
    };

    // A row read back: its record, a structured clone this reader's alone, with the row's `_id` and `rev` laid on it.
    const rowOf = (sid, row) => {
      if (row === undefined) return null;
      if (row.stored === undefined) throw unreadable(sid);
      row.stored._id = row.id;
      row.stored.rev = revOf(row);
      return row.stored;
    };
    const records = {
      get: (sid) =>
        transaction(['records'], 'readonly', async ({ records: store }) =>
          rowOf(sid, await request(store.get([path, sid]))),
        ),
      raw: (sid) =>
        transaction(['records'], 'readonly', async ({ records: store }) => {
          const row = await request(store.get([path, sid]));
          if (row === undefined) return null;
          return row.stored === undefined ? row.text : JSON.stringify(row.stored);
        }),
      has: (sid) =>
        transaction(
          ['records'],
          'readonly',
          async ({ records: store }) => (await request(store.getKey([path, sid]))) !== undefined,
        ),
      getMany: (sids) =>
        transaction(['records'], 'readonly', async ({ records: store }) => {
          const requests = [];
          for (let i = 0; i < sids.length; i++) requests.push(request(store.get([path, sids[i]])));
          const rows = await Promise.all(requests);
          const found = new Map();
          for (let i = 0; i < rows.length; i++) {
            const stored = rowOf(sids[i], rows[i]);
            if (stored !== null) found.set(sids[i], stored);
          }
          return found;
        }),
      sids: ({ after = null, limit = Infinity } = {}) =>
        transaction(['records'], 'readonly', async ({ records: store }) => {
          const keys = await request(
            store.getAllKeys(under([path], { after }), limit === Infinity ? undefined : limit),
          );
          const sids = [];
          for (let i = 0; i < keys.length; i++) sids.push(keys[i][1]);
          return sids;
        }),
    };

    const pieces = {
      get: (sid, name) =>
        transaction(
          ['pieces'],
          'readonly',
          async ({ pieces: store }) => (await request(store.get([path, sid, name])))?.text ?? null,
        ),
      // Every piece of the record in one range, the ones named kept.
      getMany: (sid, names) =>
        transaction(['pieces'], 'readonly', async ({ pieces: store }) => {
          const rows = await request(store.getAll(under([path, sid])));
          const wanted = new Set(names);
          const found = new Map();
          for (let i = 0; i < rows.length; i++) {
            if (wanted.has(rows[i].name)) found.set(rows[i].name, rows[i].text);
          }
          return found;
        }),
      remove: (sid, name) => writing(['pieces'], ({ pieces: store }) => void store.delete([path, sid, name])),
    };

    const copies = {
      get: (tag, sid) =>
        transaction(
          ['copies'],
          'readonly',
          async ({ copies: store }) => (await request(store.get([path, tag, sid])))?.text ?? null,
        ),
      has: (tag, sid) =>
        transaction(
          ['copies'],
          'readonly',
          async ({ copies: store }) => (await request(store.getKey([path, tag, sid]))) !== undefined,
        ),
      sids: (tag) =>
        transaction(['copies'], 'readonly', async ({ copies: store }) => {
          const keys = await request(store.getAllKeys(under([path, tag])));
          const sids = [];
          for (let i = 0; i < keys.length; i++) sids.push(keys[i][2]);
          return sids;
        }),
      put: (tag, sid, text) => writing(['copies'], ({ copies: store }) => void store.put({ p: path, tag, sid, text })),
      remove: (tag, sid) => writing(['copies'], ({ copies: store }) => void store.delete([path, tag, sid])),
      drop: (tag) => writing(['copies'], ({ copies: store }) => void store.delete(under([path, tag]))),
    };

    // A unique key's reservations: a row each under `[p, entity, key, value]`, a listing one range over the key — in
    // the order of IndexedDB's keys, a text's code units.
    const uniques = {
      get: (entity, key, value) =>
        transaction(
          ['uniques'],
          'readonly',
          async ({ uniques: store }) => (await request(store.get([path, entity, key, value])))?.sid ?? null,
        ),
      list: (entity, key, { after = null, limit = Infinity } = {}) =>
        transaction(['uniques'], 'readonly', async ({ uniques: store }) => {
          const rows = await request(
            store.getAll(under([path, entity, key], { after }), limit === Infinity ? undefined : limit),
          );
          const pairs = [];
          for (let i = 0; i < rows.length; i++) pairs.push([rows[i].value, rows[i].sid]);
          return pairs;
        }),
      // Every key's rows of the path: one count over its range, no row read.
      count: () => transaction(['uniques'], 'readonly', ({ uniques: store }) => request(store.count(under([path])))),
    };

    // Attachments' bytes: a head a row of `blobs` by digest, the bytes in rows of `blobParts` under the head's id
    // (src/blobs/chunked.js). A head is laid in one transaction with the look for another: never over one.
    const blobs = chunkedBlobs({
      partSize: BLOB_PART,
      head: (digest) =>
        transaction(['blobs'], 'readonly', async ({ blobs: store }) =>
          headOf(await request(store.get([path, digest]))),
        ),
      heads: () =>
        transaction(['blobs'], 'readonly', async ({ blobs: store }) => {
          const rows = await request(store.getAll(under([path])));
          const named = [];
          for (let i = 0; i < rows.length; i++) named.push([rows[i].digest, rows[i].id]);
          return named;
        }),
      putHead: (digest, head) =>
        transaction(['blobs'], 'readwrite', async ({ blobs: store }) => {
          if ((await request(store.getKey([path, digest]))) !== undefined) return false;
          store.put({ p: path, digest, id: head.id, size: head.size, count: head.count });
          return true;
        }),
      removeHead: (digest) =>
        transaction(['blobs'], 'readwrite', async ({ blobs: store }) => {
          const head = headOf(await request(store.get([path, digest])));
          if (head !== null) store.delete([path, digest]);
          return head;
        }),
      part: (id, index) =>
        transaction(['blobParts'], 'readonly', async ({ blobParts: store }) => {
          const row = await request(store.get([path, id, index]));
          if (row === undefined) return null;
          // The store's own bytes, as they are: a read is a structured clone already, this reader's alone.
          return row.bytes instanceof Uint8Array ? row.bytes : new Uint8Array(row.bytes);
        }),
      putPart: (id, index, bytes) =>
        transaction(
          ['blobParts'],
          'readwrite',
          ({ blobParts: store }) => void store.put({ p: path, id, n: index, bytes }),
        ),
      removeParts: (id) =>
        transaction(['blobParts'], 'readwrite', ({ blobParts: store }) => void store.delete(under([path, id]))),
      partIds: () =>
        transaction(['blobParts'], 'readonly', async ({ blobParts: store }) => {
          // The keys come in order, a blob's parts together: an id is new where it differs from the one before.
          const keys = await request(store.getAllKeys(under([path])));
          const ids = [];
          for (let i = 0; i < keys.length; i++) {
            if (i === 0 || keys[i][1] !== keys[i - 1][1]) ids.push(keys[i][1]);
          }
          return ids;
        }),
    });

    // The catalog's rows, as one value of the meta store: a structured clone, no text.
    const catalog = {
      load: () =>
        transaction(
          ['meta'],
          'readonly',
          async ({ meta: store }) => (await request(store.get([path, 'catalog'])))?.value ?? null,
        ),
      // One writer's catalog is the one value; the rows several writers landed a record each are another build's of
      // it, and a whole save takes them away — they are in step with nothing once one writer writes.
      save: (indexes, stamp, { all, whole }) =>
        writing(['meta', 'catalog'], ({ meta: store, catalog: rows }) => {
          if (whole) rows.delete(under([path]));
          store.put({ p: path, key: 'catalog', value: { indexes, stamp, rows: all() } });
        }),
      // The rows several writers landed with a record (`capabilities.catalogRows`), a page by sid after `after`, and
      // the head's `indexes`.
      rows: ({ after = null, limit = Infinity } = {}) =>
        transaction(['meta', 'catalog'], 'readonly', async ({ meta: store, catalog: rows }) => {
          const range = under([path], { after });
          const page = Number.isFinite(limit) ? rows.getAll(range, limit) : rows.getAll(range);
          const reads = [request(store.get([path, 'catalog'])), request(page)];
          const read = await Promise.all(reads);
          const out = [];
          for (let i = 0; i < read[1].length; i++) out.push([read[1][i].sid, read[1][i].row]);
          const sids = [];
          for (let i = 0; i < out.length; i++) sids.push(out[i][0]);
          return { indexes: read[0]?.value?.indexes ?? null, rows: out, next: nextAfter(sids, limit) };
        }),
    };

    // The op log's medium — the slot's: a row per entry, the group's first seq
    // beside it, the index and the sealed segments in the meta store under the
    // slot's keys.
    const log = (() => {
      let groups = [];
      let segments = [];
      const firstOf = new Map();
      const sealedTo = () => (segments.length > 0 ? segments[segments.length - 1].to : null);
      const saveSegments = (metaStore, list) => metaStore.put({ p: path, key: segmentsKey, value: list.slice() });
      const putRow = (logStore, entry, first) => logStore.put({ p: path, s: logSlot, seq: entry.seq, entry, first });
      return {
        journaled: false,
        async load() {
          return transaction(['log', 'meta'], 'readonly', async ({ log: logStore, meta: metaStore }) => {
            const read = await Promise.all([
              request(metaStore.get([path, indexKey])),
              request(metaStore.get([path, segmentsKey])),
              request(logStore.getAll(under([path, logSlot]))),
            ]);
            const index = read[0];
            const saved = read[1];
            const rows = read[2];
            segments = Array.isArray(saved?.value) ? saved.value : [];
            const entries = [];
            const byFirst = new Map();
            for (let i = 0; i < rows.length; i++) {
              const row = rows[i];
              entries.push(row.entry);
              firstOf.set(row.seq, row.first);
              let group = byFirst.get(row.first);
              if (group === undefined) byFirst.set(row.first, (group = { first: row.first, last: row.seq, seqs: [] }));
              if (row.seq > group.last) group.last = row.seq;
              group.seqs.push(row.seq);
            }
            const stored = index?.value ?? null;
            let floor = 1;
            if (stored !== null) floor = stored.floor;
            else if (entries.length > 0) floor = entries[0].seq;
            const sealed = sealedTo() ?? floor - 1;
            groups = [];
            const openGroups = [];
            for (const group of byFirst.values()) {
              if (group.last <= sealed) continue;
              groups.push({ first: group.first, last: group.last });
              const unsealed = [];
              for (let i = 0; i < group.seqs.length; i++) {
                if (group.seqs[i] > sealed) unsealed.push(group.seqs[i]);
              }
              openGroups.push({ first: group.first, last: group.last, unsealed });
            }
            groups.sort((a, b) => a.first - b.first);
            openGroups.sort((a, b) => a.first - b.first);
            return { index: stored, hasIndex: stored !== null, entries, groups: openGroups, floor, lost: false };
          });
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
          return 0;
        },
        get health() {
          return { journaled: false, open: groups.length, torn: 0, lost: false };
        },
        // One transaction over `log`: a row per entry. `with` is the rest of
        // the group's landing, a write set (several writers: the records the
        // group made, their reservations, the chain's block) checked and landed
        // in the group's transaction — the two whole or neither, and a set
        // that finds a record or a value moved fails the group
        // (ALX_ERR_WRITE_CONFLICT to `onFail`). Answers the set's
        // `{ assigned, revs }` where it carried one, true where it did not;
        // false once `onFail` heard why.
        async append(entries, _headers, { first, last, onFail, with: landing }) {
          const answer = landing === undefined ? null : { assigned: new Map(), revs: new Map() };
          let sids = null;
          try {
            const plan = answer === null ? null : planOf(landing, isCounting);
            const names = answer === null ? ['log'] : storesOf(landing).concat(['log']);
            sids = await writing(names, (stores) => {
              for (let i = 0; i < entries.length; i++) putRow(stores.log, entries[i], first);
              return plan === null ? null : landSet(stores, plan, landing, answer);
            });
          } catch (error) {
            onFail(error);
            return false;
          }
          for (let i = 0; i < entries.length; i++) firstOf.set(entries[i].seq, first);
          groups.push({ first, last });
          if (sids !== null && sids.length > 0) post({ p: path, records: sids, token: writer });
          post({ p: path, log: [first, last], token: writer });
          return answer ?? true;
        },
        // The list in memory moves once the medium has it: a seal or a drop that fails leaves it as it was.
        async seal(entries, from, to) {
          const next = segments.concat([{ from, to, count: entries.length }]);
          await writing(['meta'], ({ meta: metaStore }) => void saveSegments(metaStore, next));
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
          await writing(['log', 'meta'], ({ log: logStore, meta: metaStore }) => {
            logStore.delete(KeyRange.bound([path, logSlot, segment.from], [path, logSlot, segment.to]));
            saveSegments(metaStore, rest);
          });
          segments = rest;
          for (let seq = segment.from; seq <= segment.to; seq++) firstOf.delete(seq);
        },
        saveIndex: (index) =>
          writing(['meta'], ({ meta: metaStore }) => void metaStore.put({ p: path, key: indexKey, value: index })),
        // The rows at `seqs` written again as the entries are now (a scrub stripped them).
        async scrub(seqs, { entriesBetween }) {
          if (seqs.length === 0) return;
          await writing(['log'], ({ log: logStore }) => {
            for (let i = 0; i < seqs.length; i++) {
              const held = entriesBetween(seqs[i], seqs[i]);
              if (held.length === 1) putRow(logStore, held[0], firstOf.get(seqs[i]) ?? seqs[i]);
            }
          });
        },
      };
    })();

    // What a set reads in its transaction before it writes anything, all at once (one round): the counter of `_id`s
    // where a row names none, the rows the plan wants (the `_id` of a row that names none, the rev a row was based
    // on, the count a slot's handle keeps), the holder of every value claimed. `olds` per row: the row it
    // overwrites, null where none, undefined where unread.
    const readSet = async (stores, plan) => {
      const olds = [];
      for (let i = 0; i < plan.rows.length; i++) olds.push(undefined);
      const holders = [];
      const reads = [plan.isCounterRead ? request(stores.meta.get([path, IDS])) : null];
      for (let k = 0; k < plan.wanted.length; k++) {
        reads.push(request(stores.records.get([path, plan.rows[plan.wanted[k]].sid])));
      }
      for (let k = 0; k < plan.claims.length; k++) {
        const claim = plan.claims[k];
        reads.push(request(stores.uniques.get([path, claim[0], claim[1], claim[2]])));
      }
      for (let k = 0; k < plan.judged.length; k++) reads.push(request(stores.records.get([path, plan.judged[k][0]])));
      for (let k = 0; k < plan.released.length; k++) {
        const row = plan.released[k];
        reads.push(request(stores.uniques.get([path, row[0], row[1], row[2]])));
      }
      for (let k = 0; k < plan.laid.length; k++) reads.push(request(stores.records.get([path, plan.laid[k][0]])));
      const read = await Promise.all(reads);
      for (let k = 0; k < plan.wanted.length; k++) olds[plan.wanted[k]] = read[k + 1] ?? null;
      const from = plan.wanted.length + 1;
      for (let k = 0; k < plan.claims.length; k++) holders.push(read[from + k]);
      const gone = [];
      const past = from + plan.claims.length;
      for (let k = 0; k < plan.judged.length; k++) gone.push(read[past + k]);
      // The values whose reservation still names the holder judged: the ones a removal may take.
      const freed = new Set();
      for (let k = 0; k < plan.released.length; k++) {
        if (read[past + plan.judged.length + k]?.sid === plan.released[k][3]) freed.add(plan.released[k]);
      }
      // The catalog's rows whose record is still at the rev they were laid at: the ones that land.
      const standing = new Set();
      const beyond = past + plan.judged.length + plan.released.length;
      for (let k = 0; k < plan.laid.length; k++) {
        const record = read[beyond + k];
        if (record !== undefined && revOf(record) === plan.laid[k][2]) standing.add(plan.laid[k]);
      }
      return { last: read[0]?.value ?? 0, olds, holders, gone, freed, standing };
    };

    // The catalog's rows a set carries (`capabilities.catalogRows`), queued in its transaction after its records:
    // removed, then put — a row of a record the set made with the `_id` it was given, one laid at a rev only where
    // the read found its record still at it (`standing`).
    const landCatalog = (store, member, answer, standing) => {
      const removed = member.remove;
      if (removed !== undefined) {
        for (let i = 0; i < removed.length; i++) store.delete([path, removed[i]]);
      }
      const puts = member.put;
      if (puts === undefined) return;
      for (let i = 0; i < puts.length; i++) {
        const carried = puts[i];
        if (carried[2] !== undefined && !standing.has(carried)) continue;
        const sid = carried[0];
        const id = answer.assigned.get(sid);
        store.put({ p: path, sid, row: id === undefined ? carried[1] : { ...carried[1], _id: id } });
      }
    };

    // A set's reservations, queued in its transaction: every row of a key dropped, a value's row removed, a holder put,
    // a claim's holder the same (its check was made before: `checkMoved`) — IndexedDB runs a transaction's requests in
    // the order they were made.
    const landUniques = (store, member, freed) => {
      const dropped = member.drop;
      if (dropped !== undefined) {
        for (let i = 0; i < dropped.length; i++) store.delete(under([path, dropped[i][0], dropped[i][1]]));
      }
      const removed = member.remove;
      if (removed !== undefined) {
        for (let i = 0; i < removed.length; i++) {
          const row = removed[i];
          // A removal that names the holder it judged takes the value only where its row still named that sid (read
          // with what the set is based on, before any write: `readSet`).
          if (row.length > 3 && !freed.has(row)) continue;
          store.delete([path, row[0], row[1], row[2]]);
        }
      }
      const members = [member.put, member.claim];
      for (let k = 0; k < members.length; k++) {
        const puts = members[k];
        if (puts === undefined) continue;
        for (let i = 0; i < puts.length; i++) {
          store.put({ p: path, entity: puts[i][0], key: puts[i][1], value: puts[i][2], sid: puts[i][3] });
        }
      }
    };

    // A set's records, queued in its transaction: the pieces each makes before it, its row — its `_id` the row's own,
    // else the one of the row it overwrites, else the counter's next; its rev one up from the row read, none where
    // none was read — the pieces it drops after. The sids go to `sids`, the `_id`s made and the revs to `answer`.
    const landRecords = (stores, plan, read, answer, sids) => {
      const rows = plan.rows;
      let last = read.last;
      let given = plan.from;
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const sid = row.sid;
        const old = read.olds[i];
        let id = isCountedId(row._id) ? row._id : null;
        if (id === null && isCountedId(old?.id)) id = old.id;
        if (id === null) {
          // From the handle's block where the set took its `_id`s there, from the counter it read otherwise.
          id = given === null ? ++last : given++;
          answer.assigned.set(sid, id);
        }
        const made = row.pieces?.put;
        if (made !== undefined) {
          for (let k = 0; k < made.length; k++) stores.pieces.put({ p: path, sid, name: made[k][0], text: made[k][1] });
        }
        // A stored object's own `_id` and `rev` (one read back) are not kept: the row's are the medium's.
        const kept = row.stored !== undefined ? { p: path, sid, id, stored: withoutLocalId(row.stored) } : null;
        const put = kept ?? { p: path, sid, id, ...parsed(row.text) };
        if (old !== undefined) put.rev = (old === null ? 0 : revOf(old)) + 1;
        stores.records.put(put);
        if (plan.isBased) answer.revs.set(sid, put.rev ?? 1);
        const dropped = row.pieces?.remove;
        if (dropped !== undefined) {
          for (let k = 0; k < dropped.length; k++) stores.pieces.delete([path, sid, dropped[k]]);
        }
        sids.push(sid);
      }
      if (last === read.last && !plan.isReserving) return;
      // The counter moved past what the set took — and, where the handle's block ran out, a block further: its own
      // once the set is in the medium (`write`).
      const to = plan.isReserving ? last + IDS_BLOCK : last;
      stores.meta.put({ p: path, key: IDS, value: to });
      if (plan.isReserving) plan.reserved = { next: last + 1, end: to };
    };

    // One write set's requests in its readwrite transaction (`stores` the ones it touches): what it is based on read
    // and checked first — a rev or a claim that moved throws ALX_ERR_WRITE_CONFLICT before any write is queued, and
    // the transaction is aborted with it — then every write. Where nothing is to be read (every row names its `_id`,
    // none is based on a rev, nothing is claimed, no slot counts) every request is queued at once, before any await.
    const landSet = (stores, plan, batch, answer) => {
      const isUnread =
        !plan.isCounterRead &&
        plan.wanted.length === 0 &&
        plan.claims.length === 0 &&
        plan.judged.length === 0 &&
        plan.released.length === 0 &&
        plan.laid.length === 0;
      if (isUnread) return writeSet(stores, plan, batch, answer, null);
      return readSet(stores, plan).then((read) => {
        checkMoved(plan, read.olds, read.holders, read.gone);
        return writeSet(stores, plan, batch, answer, read);
      });
    };

    // A set's writes, in the files engine's order: the reservations, the kv puts, the records with their pieces, the
    // removals, the copies, the kv removals. Answers the sids it wrote and removed; `answer` gets the `_id`s it made
    // and the revs, a record it made and removed holding neither. `read` null: nothing was read.
    const writeSet = (stores, plan, batch, answer, read) => {
      const sids = [];
      if (batch.uniques !== undefined) landUniques(stores.uniques, batch.uniques, read?.freed ?? NONE_FREED);
      const puts = batch.kv?.put;
      if (puts !== undefined) {
        for (let i = 0; i < puts.length; i++) {
          stores.kv.put({ p: path, ns: puts[i][0], key: puts[i][1], value: `${puts[i][2]}` });
        }
      }
      if (batch.records !== undefined) landRecords(stores, plan, read ?? UNREAD, answer, sids);
      const removed = batch.remove;
      if (removed !== undefined) {
        for (let i = 0; i < removed.length; i++) {
          const gone = sidOfRemoval(removed[i]);
          stores.records.delete([path, gone]);
          answer.assigned.delete(gone);
          answer.revs.delete(gone);
          sids.push(gone);
        }
      }
      if (batch.catalog !== undefined) landCatalog(stores.catalog, batch.catalog, answer, read?.standing ?? NONE_FREED);
      const copied = batch.copies?.put;
      if (copied !== undefined) {
        for (let i = 0; i < copied.length; i++) {
          stores.copies.put({ p: path, tag: copied[i][0], sid: copied[i][1], text: copied[i][2] });
        }
      }
      const removals = batch.kv?.remove;
      if (removals !== undefined) {
        for (let i = 0; i < removals.length; i++) stores.kv.delete([path, removals[i][0], removals[i][1]]);
      }
      return sids;
    };

    // One write set, one transaction over the stores it touches: whole or not at all. Resolves `{ assigned, revs }`:
    // sid → the `_id` of every record it made new, and sid → the rev each record it wrote holds now where a row was
    // based on one (empty otherwise). A row based on a rev, a claim: a set that finds one moved writes nothing and
    // rejects ALX_ERR_WRITE_CONFLICT.
    // The `_id`s the new rows of a set take: from this handle's block where it holds enough of them — taken at
    // once, so two sets planned in one turn never share one — else from the counter, read in the set's transaction,
    // with a block reserved past them.
    const takeIds = (plan) => {
      if (plan.fresh === 0) return;
      const left = block.end - block.next + 1;
      if (!plan.isCounterRead && left >= plan.fresh) {
        plan.from = block.next;
        block.next += plan.fresh;
        return;
      }
      plan.isCounterRead = true;
      plan.isReserving = left < plan.fresh;
    };
    const write = async (batch) => {
      const plan = planOf(batch, isCounting);
      takeIds(plan);
      const answer = { assigned: new Map(), revs: new Map() };
      const names = storesOf(batch);
      if (names.length === 0) return answer;
      const sids = await writing(names, (stores) => landSet(stores, plan, batch, answer));
      // A block reserved by a set that is in the medium is the handle's; one whose set was aborted reserved nothing.
      if (plan.reserved !== null) block = plan.reserved;
      if (sids.length > 0) post({ p: path, records: sids, token: writer });
      return answer;
    };

    // What another instance over the same database wrote: `{ records: sids }`
    // or `{ log: [first, last] }`, this handle's own writes left out.
    const changes = canBroadcast
      ? {
          subscribe(listener) {
            const listening = new Channel(`syncom:${databaseName}`);
            // One handler per channel, as `onmessage` sets it: a `channel` handed in may have no addEventListener.
            listening.onmessage = (event) => {
              const message = event.data;
              if (message === null || typeof message !== 'object' || message.p !== path || message.token === writer) {
                return;
              }
              listener(message);
            };
            return () => listening.close();
          },
        }
      : undefined;

    const db = {
      path,
      capabilities,
      kv,
      records,
      pieces,
      copies,
      uniques,
      catalog,
      log,
      blobs,
      write,
      estimate,
      close: async () => {},
    };
    if (changes !== undefined) db.changes = changes;
    return Object.freeze(db);
  };

  return Object.freeze({
    name: 'idb',
    capabilities,
    /**
     * The database at `path`; `slot` names the instance's own log where several write it at once, `holder` who holds
     * the slot (`{ name, id }` of its lock in the `locks` namespace; none under Web Locks): a write of the handle
     * lands only while the lock names that holder.
     */
    open: async (path, { slot = null, holder = null } = {}) => {
      if (slot !== null && !isSlot(slot)) {
        throw new ArgumentError("idbEngine().open(): a slot is a text of a record sid's class");
      }
      if (holder !== null && !isHolder(holder)) {
        throw new ArgumentError('idbEngine().open(): holder is { name, id } — who holds the lock of the slot');
      }
      return openDb(path, slot, slot === null ? null : holder);
    },
    /** Every row of the database at `path`, in every store, in one transaction. */
    remove: (path) =>
      transaction(STORES, 'readwrite', (stores) => {
        for (let i = 0; i < STORES.length; i++) stores[STORES[i]].delete(under([path]));
      }),
    /** Closes the connection; the next call opens it again. */
    async close() {
      bus?.close();
      bus = null;
      if (opening === null) return;
      const db = await opening.catch(() => null);
      opening = null;
      db?.close();
    },
    /** Deletes the whole IndexedDB database — every path's stores. */
    async destroy() {
      await this.close();
      await request(indexedDB.deleteDatabase(databaseName));
    },
  });
};

module.exports = { idbEngine };
