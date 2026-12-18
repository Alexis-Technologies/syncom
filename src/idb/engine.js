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
// of one whole file. No requires beyond engine.js, local-id.js, blobs/chunked.js, random.js and errors.js: it ships
// to the browser on its own.
//
//   store     keyPath            holds
//   kv        [p, ns, key]       { value } — the small named texts (node.json, schema.json, the keys, the lock…)
//   records   [p, sid]           { id, stored } the record as the engine was handed it, or { id, text } one that is
//                                no record — `id` its `_id`
//   pieces    [p, sid, name]     { text } the runs of a large block, by the name the record's meta holds
//   copies    [p, tag, sid]      { text } a tag's copies of records
//   log       [p, seq]           { entry, first } an entry of the op log and the first seq of its group
//   meta      [p, key]           the log's index and sealed segments, the catalog's rows, `ids` the last `_id`
//                                handed out
//   uniques   [p, entity, key, value]  { sid } a unique key's reservation: the record that holds the value
//
// A record's `_id` is a counter of the database in `meta`, read and moved in the readwrite transaction of the write
// set that makes a record — another tab that writes next reads it there too — and kept on the record's row: a write
// of the record after its first takes it from the row of the set (the `_id` the core read) or, where the row names
// none, from the row it overwrites, read in the same transaction.
//
// Another tab over the same database hears every write through a
// BroadcastChannel named after the engine (`db.changes`), where the platform
// has one. The lock stays the database's (Web Locks in a browser).

const { capabilitiesOf, unreadableRecord, eexist } = require('../engine.js');
const { isCountedId } = require('../local-id.js');
const { chunkedBlobs } = require('../blobs/chunked.js');
const { SyncomError, ArgumentError } = require('../errors.js');
const { randomText } = require('../random.js');

const STORES = ['kv', 'records', 'pieces', 'copies', 'log', 'meta', 'blobs', 'blobParts', 'uniques'];
const KEYS = {
  kv: ['p', 'ns', 'key'],
  records: ['p', 'sid'],
  pieces: ['p', 'sid', 'name'],
  copies: ['p', 'tag', 'sid'],
  log: ['p', 'seq'],
  meta: ['p', 'key'],
  blobs: ['p', 'digest'],
  blobParts: ['p', 'id', 'n'],
  uniques: ['p', 'entity', 'key', 'value'],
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

// The room: the browser's Storage API estimate for the origin (every database of it), where there is one.
const estimate = async () => {
  const storage = globalThis.navigator?.storage;
  if (storage === undefined || typeof storage.estimate !== 'function') return { usage: null, quota: null };
  const { usage = null, quota = null } = await storage.estimate();
  return { usage, quota };
};

/**
 * `idbEngine({ name, indexedDB, IDBKeyRange, durability, channel })` — the engine over
 * IndexedDB: the database `name` is opened lazily and reopened after another
 * tab deletes it; `durability` is the transactions' (`'default'`,
 * `'relaxed'`, `'strict'`); `close()` closes the connection.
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
  });
  const token = `${Date.now().toString(36)}${randomText(6)}`;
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

  const post = (message) => {
    if (!canBroadcast) return;
    bus ??= new Channel(`syncom:${databaseName}`);
    // A BroadcastChannel's postMessage takes no target origin.
    // oxlint-disable-next-line unicorn/require-post-message-target-origin
    bus.postMessage({ ...message, token });
  };

  const openDb = (path) => {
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
      list: (ns) =>
        transaction(['kv'], 'readonly', async ({ kv: store }) => {
          const keys = await request(store.getAllKeys(under([path, ns])));
          const names = [];
          for (let i = 0; i < keys.length; i++) names.push(keys[i][2]);
          return names;
        }),
      put: (ns, key, value) =>
        transaction(['kv'], 'readwrite', ({ kv: store }) => void store.put({ p: path, ns, key, value: `${value}` })),
      remove: (ns, key) => transaction(['kv'], 'readwrite', ({ kv: store }) => void store.delete([path, ns, key])),
      // `add` refuses a key that is there: the exclusive create the lock needs.
      create: (ns, key, value) =>
        transaction(['kv'], 'readwrite', async ({ kv: store }) => {
          try {
            await request(store.add({ p: path, ns, key, value: `${value}` }));
          } catch (error) {
            throw error?.name === 'ConstraintError' ? eexist(`${ns}/${key}`) : error;
          }
        }),
    };

    // A row read back: its record, a structured clone this reader's alone, with the row's `_id` laid on it.
    const rowOf = (sid, row) => {
      if (row === undefined) return null;
      if (row.stored === undefined) throw unreadable(sid);
      row.stored._id = row.id;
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
      remove: (sid, name) =>
        transaction(['pieces'], 'readwrite', ({ pieces: store }) => void store.delete([path, sid, name])),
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
      put: (tag, sid, text) =>
        transaction(['copies'], 'readwrite', ({ copies: store }) => void store.put({ p: path, tag, sid, text })),
      remove: (tag, sid) =>
        transaction(['copies'], 'readwrite', ({ copies: store }) => void store.delete([path, tag, sid])),
      drop: (tag) => transaction(['copies'], 'readwrite', ({ copies: store }) => void store.delete(under([path, tag]))),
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
      save: (indexes, stamp, { all }) =>
        transaction(
          ['meta'],
          'readwrite',
          ({ meta: store }) => void store.put({ p: path, key: 'catalog', value: { indexes, stamp, rows: all() } }),
        ),
    };

    // The op log's medium: a row per entry, the group's first seq beside it,
    // the index and the sealed segments in the meta store.
    const log = (() => {
      let groups = [];
      let segments = [];
      const firstOf = new Map();
      const sealedTo = () => (segments.length > 0 ? segments[segments.length - 1].to : null);
      const saveSegments = (metaStore, list) => metaStore.put({ p: path, key: 'segments', value: list.slice() });
      return {
        journaled: false,
        async load() {
          return transaction(['log', 'meta'], 'readonly', async ({ log: logStore, meta: metaStore }) => {
            const read = await Promise.all([
              request(metaStore.get([path, 'index'])),
              request(metaStore.get([path, 'segments'])),
              request(logStore.getAll(under([path]))),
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
        async append(entries, _headers, { first, last, onFail }) {
          try {
            await transaction(['log'], 'readwrite', ({ log: logStore }) => {
              for (let i = 0; i < entries.length; i++) {
                logStore.put({ p: path, seq: entries[i].seq, entry: entries[i], first });
              }
            });
          } catch (error) {
            onFail(error);
            return false;
          }
          for (let i = 0; i < entries.length; i++) firstOf.set(entries[i].seq, first);
          groups.push({ first, last });
          post({ p: path, log: [first, last] });
          return true;
        },
        // The list in memory moves once the medium has it: a seal or a drop that fails leaves it as it was.
        async seal(entries, from, to) {
          const next = segments.concat([{ from, to, count: entries.length }]);
          await transaction(['meta'], 'readwrite', ({ meta: metaStore }) => void saveSegments(metaStore, next));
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
          await transaction(['log', 'meta'], 'readwrite', ({ log: logStore, meta: metaStore }) => {
            logStore.delete(KeyRange.bound([path, segment.from], [path, segment.to]));
            saveSegments(metaStore, rest);
          });
          segments = rest;
          for (let seq = segment.from; seq <= segment.to; seq++) firstOf.delete(seq);
        },
        saveIndex: (index) =>
          transaction(
            ['meta'],
            'readwrite',
            ({ meta: metaStore }) => void metaStore.put({ p: path, key: 'index', value: index }),
          ),
        // The rows at `seqs` written again as the entries are now (a scrub stripped them).
        async scrub(seqs, { entriesBetween }) {
          if (seqs.length === 0) return;
          await transaction(['log'], 'readwrite', ({ log: logStore }) => {
            for (let i = 0; i < seqs.length; i++) {
              const held = entriesBetween(seqs[i], seqs[i]);
              if (held.length === 1) {
                logStore.put({ p: path, seq: seqs[i], entry: held[0], first: firstOf.get(seqs[i]) ?? seqs[i] });
              }
            }
          });
        },
      };
    })();

    // The `_id` of every row of a set, in the set's transaction: the row's own where it names one, else the one of
    // the row it overwrites, else a new one from the counter — read and moved here, so the next set, of any tab,
    // counts on. Nothing is read where every row names its `_id`: the set's requests are then queued at once.
    const idsOf = async (stores, rows, assigned) => {
      const ids = [];
      const unknown = [];
      for (let i = 0; i < rows.length; i++) {
        const id = isCountedId(rows[i]._id) ? rows[i]._id : null;
        ids.push(id);
        if (id === null) unknown.push(i);
      }
      if (unknown.length === 0) return ids;
      const reads = [request(stores.meta.get([path, IDS]))];
      for (let k = 0; k < unknown.length; k++) reads.push(request(stores.records.get([path, rows[unknown[k]].sid])));
      const read = await Promise.all(reads);
      let last = read[0]?.value ?? 0;
      for (let k = 0; k < unknown.length; k++) {
        const i = unknown[k];
        const held = read[k + 1]?.id;
        if (isCountedId(held)) ids[i] = held;
        else {
          ids[i] = ++last;
          assigned.set(rows[i].sid, last);
        }
      }
      if (assigned.size > 0) stores.meta.put({ p: path, key: IDS, value: last });
      return ids;
    };

    // A set's reservations, queued in its transaction: every row of a key dropped, a value's row removed, a holder put
    // — IndexedDB runs a transaction's requests in the order they were made.
    const landUniques = (store, member) => {
      const dropped = member.drop;
      if (dropped !== undefined) {
        for (let i = 0; i < dropped.length; i++) store.delete(under([path, dropped[i][0], dropped[i][1]]));
      }
      const removed = member.remove;
      if (removed !== undefined) {
        for (let i = 0; i < removed.length; i++) store.delete([path, removed[i][0], removed[i][1], removed[i][2]]);
      }
      const puts = member.put;
      if (puts !== undefined) {
        for (let i = 0; i < puts.length; i++) {
          store.put({ p: path, entity: puts[i][0], key: puts[i][1], value: puts[i][2], sid: puts[i][3] });
        }
      }
    };

    // One write set, one transaction over the stores it touches: whole or not at all.
    const write = async (batch) => {
      const names = [];
      const assigned = new Map();
      if (batch.kv !== undefined) names.push('kv');
      if (batch.records !== undefined || batch.remove !== undefined) names.push('records', 'pieces');
      if (batch.records !== undefined) names.push('meta');
      if (batch.copies !== undefined) names.push('copies');
      if (batch.uniques !== undefined) names.push('uniques');
      if (names.length === 0) return { assigned };
      const sids = [];
      await transaction(names, 'readwrite', async (stores) => {
        const ids = batch.records === undefined ? null : await idsOf(stores, batch.records, assigned);
        if (batch.uniques !== undefined) landUniques(stores.uniques, batch.uniques);
        const puts = batch.kv?.put;
        if (puts !== undefined) {
          for (let i = 0; i < puts.length; i++) {
            stores.kv.put({ p: path, ns: puts[i][0], key: puts[i][1], value: `${puts[i][2]}` });
          }
        }
        const rows = batch.records;
        if (rows !== undefined) {
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            const made = row.pieces?.put;
            if (made !== undefined) {
              for (let k = 0; k < made.length; k++) {
                stores.pieces.put({ p: path, sid: row.sid, name: made[k][0], text: made[k][1] });
              }
            }
            stores.records.put({
              p: path,
              sid: row.sid,
              id: ids[i],
              ...(row.stored !== undefined ? { stored: row.stored } : parsed(row.text)),
            });
            const dropped = row.pieces?.remove;
            if (dropped !== undefined) {
              for (let k = 0; k < dropped.length; k++) stores.pieces.delete([path, row.sid, dropped[k]]);
            }
            sids.push(row.sid);
          }
        }
        const removed = batch.remove;
        if (removed !== undefined) {
          for (let i = 0; i < removed.length; i++) {
            stores.records.delete([path, removed[i]]);
            sids.push(removed[i]);
          }
        }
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
      });
      if (sids.length > 0) post({ p: path, records: sids });
      return { assigned };
    };

    // What another instance over the same database wrote: `{ records: sids }`
    // or `{ log: [first, last] }`, this instance's own writes left out.
    const changes = canBroadcast
      ? {
          subscribe(listener) {
            const listening = new Channel(`syncom:${databaseName}`);
            // One handler per channel, as `onmessage` sets it: a `channel` handed in may have no addEventListener.
            listening.onmessage = (event) => {
              const message = event.data;
              if (message === null || typeof message !== 'object' || message.p !== path || message.token === token) {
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
    open: async (path) => openDb(path),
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
