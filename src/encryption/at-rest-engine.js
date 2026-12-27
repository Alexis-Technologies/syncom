'use strict';

// `atRest(engine, options)`: the engine contract over another engine, every
// value a ciphertext — the records, their pieces, a tag's copies, every kv
// text (node.json, the lock, the keys, the catalog), every entry of the op
// log and the log's index — under the one key of src/encryption/encryption.js
// (AES-256-GCM, `enc1:`), bound to its place the way a file is bound to its
// name — and to its database: `<path.length>:<path>/` then `data/<sid>.json`,
// `data/<piece>`, `tags/<tag>/data/<sid>.json`, `<ns>/<key>`, `log/<seq>`,
// `log/index.json` — so a ciphertext opens nowhere else, not at the same
// place in another database of the engine. The keys stay in the clear
// — a sid, a seq, a tag's name, a kv key — and so does the log index's
// `floor`, which the medium reads to tell a sealed seq from an open one; a
// native engine keeps no index of its own over it (`indexes: false` — the
// core's catalog is saved sealed, as kv). A record goes in as an object of
// one member, `{ sealed }` — its text sealed — so the medium keeps it as it
// keeps any record and answers it with the `_id` it gave it: an `_id` is the
// medium's own name of the record, never sealed, and goes through both ways
// (a read answers the medium's, a write set's row hands the core's on, and
// `write` answers what the medium assigned); a blob goes in as BYTES, sealed
// in segments under a key of its own that the
// cipher's `sealBytes`/`openBytes` seal at the blob's place (./sealed-blobs.js)
// — as a stream where the engine's blobs stream — and the files engine is not
// wrapped this way: its journal reads the ops it writes, so it is the backend
// that is wrapped there — `filesEngine(atRest(fsi))`. A unique key's
// reservations are not kept (`uniques: false`): a value is a field's data, in
// the clear wherever a medium keeps it. Requires engine.js,
// sealed-blobs.js and errors.js only; the cipher is handed in.

const { checkEngine, capabilitiesOf, unreadableRecord } = require('../engine.js');
const { sealedKeyspace } = require('./sealed-blobs.js');
const { SyncomError, ArgumentError } = require('../errors.js');

const unreadable = (sid) => unreadableRecord(SyncomError, sid);

// A record's text, decrypted: the object it parses to, or ALX_ERR_INTEGRITY.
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

// A value's place: the database's path, length-prefixed, then the file the
// files engine would keep it in — so a ciphertext opens at its place in its
// database and nowhere else, not at the same place in another database.
const placeOf = (path) => {
  const at = `${path.length}:${path}/`;
  return {
    record: (sid) => `${at}data/${sid}.json`,
    piece: (name) => `${at}data/${name}`,
    copy: (tag, sid) => `${at}tags/${tag}/data/${sid}.json`,
    kv: (ns, key) => (ns === '' ? `${at}${key}` : `${at}${ns}/${key}`),
    blob: (digest) => `${at}blobs/${digest}`,
    log: (seq) => `${at}log/${seq}`,
    index: `${at}log/index.json`,
  };
};

// A blobs keyspace with its blobs sealed (./sealed-blobs.js: in segments, under a key of the blob's own that the
// cipher seals at the blob's place — `<n>:<path>/blobs/<digest>`; the digest stays a name). What the engine wrapper
// below lays over an engine's own store, and `atRest(store)` over a store of its own (src/blobs): the same place
// either way, so the same bytes.
const sealedBlobs = (blobs, path, sealBytes, openBytes) =>
  sealedKeyspace(blobs, placeOf(path).blob, sealBytes, openBytes);

/**
 * An engine whose every value is encrypted at rest under one key —
 * `atRest(engine, options)` from the encryption subpath makes one with the
 * cipher (`seal(name, text)`, `open(name, text)`; `sealBytes(name, bytes)`,
 * `openBytes(name, bytes)` for a blob's key) of the options given.
 */
const atRestEngine = (engine, cipher) => {
  const inner = checkEngine(engine, 'atRest()');
  if (inner.name === 'files') {
    throw new ArgumentError('atRest(): wrap the backend, not the files engine — filesEngine(atRest(fsi, options))');
  }
  const { seal, open, sealBytes, openBytes } = cipher;
  // A blob's key is sealed as bytes, of one length for every blob: a cipher of text alone seals no blob.
  if (typeof sealBytes !== 'function' || typeof openBytes !== 'function') {
    throw new ArgumentError('atRest(): the cipher seals bytes too — sealBytes(name, bytes), openBytes(name, bytes)');
  }
  // No index of the medium's own over the ciphertext, and no reservation of a unique key: its value is a field's data,
  // which would lie in the clear — the core's catalog checks a key there. One writer: a record opened from its text
  // has no `rev`, a claim is a reservation, and a log group's write set (`with`) would reach the medium unsealed.
  const capabilities = capabilitiesOf({ ...inner.capabilities, indexes: false, uniques: false, concurrent: false });

  const openDb = (db) => {
    const {
      record: recordKey,
      piece: pieceKey,
      copy: copyKey,
      kv: kvKey,
      log: logKey,
      index: INDEX,
    } = placeOf(db.path);
    const kv = {
      get: async (ns, key) => {
        const text = await db.kv.get(ns, key);
        return text === null ? null : open(kvKey(ns, key), text);
      },
      has: (ns, key) => db.kv.has(ns, key),
      list: (ns, options) => db.kv.list(ns, options),
      put: async (ns, key, value, options) => db.kv.put(ns, key, await seal(kvKey(ns, key), `${value}`), options),
      remove: (ns, key) => db.kv.remove(ns, key),
    };
    if (typeof db.kv.create === 'function') {
      kv.create = async (ns, key, value) => db.kv.create(ns, key, await seal(kvKey(ns, key), `${value}`));
    }

    // A record's text, opened: the `{ sealed }` the wrapper wrote — or, where the medium holds anything else (a
    // plain record, a text), the medium's text as it is, which the cipher refuses as it refuses any it did not seal.
    const opened = async (sid, held) =>
      open(recordKey(sid), typeof held.sealed === 'string' ? held.sealed : await db.records.raw(sid));
    // The record, its `_id` the medium's: laid on what the text opens to, over anything the text says.
    const recordOf = async (sid, held) => {
      const stored = parsed(sid, await opened(sid, held));
      if (held._id !== undefined) stored._id = held._id;
      return stored;
    };
    const records = {
      get: async (sid) => {
        const held = await db.records.get(sid);
        return held === null ? null : recordOf(sid, held);
      },
      raw: async (sid) => {
        const held = await db.records.get(sid);
        return held === null ? null : opened(sid, held);
      },
      has: (sid) => db.records.has(sid),
      // One read of the medium, each record opened in the order asked.
      getMany: async (sids) => {
        const held = await db.records.getMany(sids);
        const found = new Map();
        for (const entry of held) found.set(entry[0], await recordOf(entry[0], entry[1]));
        return found;
      },
      sids: (options) => db.records.sids(options),
    };

    const pieces = {
      get: async (sid, name) => {
        const text = await db.pieces.get(sid, name);
        return text === null ? null : open(pieceKey(name), text);
      },
      getMany: async (sid, names) => {
        const sealed = await db.pieces.getMany(sid, names);
        const found = new Map();
        for (const entry of sealed) {
          const name = entry[0];
          const text = entry[1];
          found.set(name, await open(pieceKey(name), text));
        }
        return found;
      },
      remove: (sid, name) => db.pieces.remove(sid, name),
    };

    const copies = {
      get: async (tag, sid) => {
        const text = await db.copies.get(tag, sid);
        return text === null ? null : open(copyKey(tag, sid), text);
      },
      has: (tag, sid) => db.copies.has(tag, sid),
      sids: (tag) => db.copies.sids(tag),
      put: async (tag, sid, text) => db.copies.put(tag, sid, await seal(copyKey(tag, sid), text)),
      remove: (tag, sid) => db.copies.remove(tag, sid),
      drop: (tag) => db.copies.drop(tag),
    };

    // An entry of the log as the medium holds it: its seq in the clear, the rest one ciphertext.
    const sealEntry = async (entry) => ({ seq: entry.seq, e: await seal(logKey(entry.seq), JSON.stringify(entry)) });
    // The cipher a chunk at a time: a seal or an open is a hop to the crypto thread, and one by one a log of ten
    // thousand entries opened in ten thousand hops; all at once would hold every ciphertext and plaintext together.
    const CHUNK = 64;
    const eachChunk = async (items, fn) => {
      const out = [];
      for (let from = 0; from < items.length; from += CHUNK) {
        const pending = [];
        for (let i = from; i < items.length && i < from + CHUNK; i++) pending.push(fn(items[i]));
        const settled = await Promise.all(pending);
        for (let i = 0; i < settled.length; i++) out.push(settled[i]);
      }
      return out;
    };
    const sealAll = (entries) => eachChunk(entries, sealEntry);
    // A row decrypted that is no JSON: the medium is corrupt at that seq — never a bare SyntaxError out of an open.
    const corrupt = (what, cause) =>
      new SyncomError(`The log's ${what} does not read once decrypted`, { code: 'ALX_ERR_CORRUPT', cause, file: what });
    const parsedJson = (what, text) => {
      try {
        return JSON.parse(text);
      } catch (error) {
        throw corrupt(what, error);
      }
    };
    const openEntry = async (row) => parsedJson(logKey(row.seq), await open(logKey(row.seq), row.e));
    const log = {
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
      async load() {
        const loaded = await db.log.load();
        const entries = await eachChunk(loaded.entries, openEntry);
        const index = loaded.index === null ? null : parsedJson(INDEX, await open(INDEX, loaded.index.e));
        return { ...loaded, entries, index, floor: index !== null ? index.floor : loaded.floor };
      },
      // The medium takes what it can write; the entries it may ask for again (a
      // journal's rewrite) are a file medium's, which is not wrapped this way.
      async append(entries, _headers, { first, last, sealedTo, onFail }) {
        return db.log.append(await sealAll(entries), null, { first, last, sealedTo, onFail });
      },
      // A native medium seals a range by its count alone — the rows are there already — so the entries go as
      // their seqs, sealed by nobody again (a medium that reads them would be a file medium, which is not wrapped).
      async seal(entries, from, to) {
        const stubs = [];
        for (let i = 0; i < entries.length; i++) stubs.push({ seq: entries[i].seq });
        await db.log.seal(stubs, from, to);
      },
      sealed: (to) => db.log.sealed(to),
      drop: (segment) => db.log.drop(segment),
      // The floor stays in the clear: the medium tells a sealed seq from an open one by it.
      async saveIndex(index) {
        await db.log.saveIndex({ floor: index.floor, e: await seal(INDEX, JSON.stringify(index)) });
      },
      // The entries at `seqs` as they are now, sealed before the medium writes them again; what else the log says
      // of the scrub (the records it is of, `sealedTo`) goes on as it came.
      async scrub(seqs, { entriesBetween, ...options }) {
        const bySeq = new Map();
        for (let i = 0; i < seqs.length; i++) {
          const held = entriesBetween(seqs[i], seqs[i]);
          if (held.length === 1) bySeq.set(seqs[i], await sealEntry(held[0]));
        }
        // The sealed entries of `[from, to]`: the ones held walked, never every integer between.
        const sealedBetween = (from, to) => {
          const held = [];
          for (const seq of bySeq.keys()) if (seq >= from && seq <= to) held.push(seq);
          held.sort((a, b) => a - b);
          const out = [];
          for (let i = 0; i < held.length; i++) out.push(bySeq.get(held[i]));
          return out;
        };
        await db.log.scrub(seqs, { ...options, entriesBetween: sealedBetween });
      },
    };

    // A record's pieces in a write set: the ones it makes sealed at their places, the ones it drops as they are.
    const sealedPieces = async (held) => {
      const next = {};
      const made = held.put;
      if (made !== undefined) {
        const list = [];
        for (let k = 0; k < made.length; k++) {
          list.push([made[k][0], await seal(pieceKey(made[k][0]), made[k][1])]);
        }
        next.put = list;
      }
      if (held.remove !== undefined) next.remove = held.remove;
      return next;
    };

    // One write set, every value sealed: a record as `{ sealed }` (its `_id` handed on as it is), its pieces, the kv
    // puts, the copies. What the medium assigned is the answer. A reservation is refused, never dropped in silence.
    const write = async (batch) => {
      if (batch.uniques !== undefined) {
        throw new ArgumentError(
          'atRest(): an engine at rest keeps no reservation of a unique key (capabilities.uniques)',
        );
      }
      const sealed = {};
      const puts = batch.kv?.put;
      const removals = batch.kv?.remove;
      if (puts !== undefined || removals !== undefined) {
        sealed.kv = {};
        if (puts !== undefined) {
          const out = [];
          for (let i = 0; i < puts.length; i++) {
            const put = puts[i];
            const ns = put[0];
            const key = put[1];
            const value = put[2];
            const options = put[3];
            out.push([ns, key, await seal(kvKey(ns, key), `${value}`), options]);
          }
          sealed.kv.put = out;
        }
        if (removals !== undefined) sealed.kv.remove = removals;
      }
      const rows = batch.records;
      if (rows !== undefined) {
        const out = [];
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          const text = row.stored !== undefined ? JSON.stringify(row.stored) : row.text;
          const next = { sid: row.sid, stored: { sealed: await seal(recordKey(row.sid), text) } };
          if (row._id !== undefined) next._id = row._id;
          // A record read and found none of: the medium looks for no `_id` to keep (one fewer read a fresh insert).
          if (row.fresh === true) next.fresh = true;
          if (row.pieces !== undefined) next.pieces = await sealedPieces(row.pieces);
          out.push(next);
        }
        sealed.records = out;
      }
      if (batch.remove !== undefined) sealed.remove = batch.remove;
      const copied = batch.copies?.put;
      if (copied !== undefined || batch.copies?.remove !== undefined) {
        sealed.copies = {};
        if (copied !== undefined) {
          const out = [];
          for (let i = 0; i < copied.length; i++) {
            const copy = copied[i];
            const tag = copy[0];
            const sid = copy[1];
            const text = copy[2];
            out.push([tag, sid, await seal(copyKey(tag, sid), text)]);
          }
          sealed.copies.put = out;
        }
        if (batch.copies?.remove !== undefined) sealed.copies.remove = batch.copies.remove;
      }
      return (await db.write(sealed)) ?? { assigned: new Map() };
    };

    const wrapped = { path: db.path, capabilities, kv, records, pieces, copies, log, write, close: () => db.close() };
    if (db.changes !== undefined) wrapped.changes = db.changes;
    if (typeof db.estimate === 'function') wrapped.estimate = () => db.estimate();
    if (db.blobs !== undefined) wrapped.blobs = sealedBlobs(db.blobs, db.path, sealBytes, openBytes);
    if (typeof db.lock === 'function') wrapped.lock = (options) => db.lock(options);
    if (typeof db.mutex === 'function') wrapped.mutex = (name, options) => db.mutex(name, options);
    if (typeof db.held === 'function') wrapped.held = (prefix) => db.held(prefix);
    if (typeof db.sweep === 'function') wrapped.sweep = (options) => db.sweep(options);
    return Object.freeze(wrapped);
  };

  const engineAtRest = {
    name: `at-rest:${inner.name}`,
    capabilities,
    open: async (path, options) => openDb(await inner.open(path, options)),
    remove: (path) => inner.remove(path),
    close: async () => {
      if (typeof inner.close === 'function') await inner.close();
    },
  };
  if (typeof inner.destroy === 'function') engineAtRest.destroy = () => inner.destroy();
  return Object.freeze(engineAtRest);
};

module.exports = { sealedBlobs, atRestEngine };
