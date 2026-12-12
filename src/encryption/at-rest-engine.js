'use strict';

// `atRest(engine, options)`: the engine contract over another engine, every
// value a ciphertext — the records, their pieces, a tag's copies, every kv
// text (node.json, the lock, the keys, the catalog), every entry of the op
// log and the log's index — under the one key of src/encryption/encryption.js
// (AES-256-GCM, `enc1:`), bound to its place the way a file is bound to its
// name — and to its database: `<path.length>:<path>/` then `data/<id>.json`,
// `data/<piece>`, `tags/<tag>/data/<id>.json`, `<ns>/<key>`, `log/<seq>`,
// `log/index.json` — so a ciphertext opens nowhere else, not at the same
// place in another database of the engine. The keys stay in the clear
// — an id, a seq, a tag's name, a kv key — and so does the log index's
// `floor`, which the medium reads to tell a sealed seq from an open one; a
// native engine keeps no index of its own over it (`indexes: false` — the
// core's catalog is saved sealed, as kv). A record goes in as text (the
// medium keeps a text that is no JSON as it is, `raw(id)` hands it back); a
// blob's bytes go in as BYTES — `sealBytes`/`openBytes` of the cipher, iv ‖
// ciphertext at the blob's place, the size its own (a cipher of text alone
// seals them as base64 text) — and the files engine is not wrapped this way:
// its journal reads the ops it writes, so it is the backend that is wrapped
// there — `filesEngine(atRest(fsi))`. Requires engine.js, blobs/door.js, errors.js
// and crypto/pem.js only; the cipher is handed in.

const { checkEngine, capabilitiesOf, unreadableRecord } = require('../engine.js');
const { checkDigest, checkBlobBytes } = require('../blobs/door.js');
const { toBase64, fromBase64 } = require('../crypto/pem.js');
const { SyncomError, ArgumentError } = require('../errors.js');

const unreadable = (id) => unreadableRecord(SyncomError, id);

// A record's text, decrypted: the object it parses to, or ALX_ERR_INTEGRITY.
const parsed = (id, text) => {
  let value = null;
  try {
    value = JSON.parse(text);
  } catch {
    throw unreadable(id);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw unreadable(id);
  return value;
};

// A value's place: the database's path, length-prefixed, then the file the
// files engine would keep it in — so a ciphertext opens at its place in its
// database and nowhere else, not at the same place in another database.
const placeOf = (path) => {
  const at = `${path.length}:${path}/`;
  return {
    record: (id) => `${at}data/${id}.json`,
    piece: (name) => `${at}data/${name}`,
    copy: (tag, id) => `${at}tags/${tag}/data/${id}.json`,
    kv: (ns, key) => (ns === '' ? `${at}${key}` : `${at}${ns}/${key}`),
    blob: (digest) => `${at}blobs/${digest}`,
    log: (seq) => `${at}log/${seq}`,
    index: `${at}log/index.json`,
  };
};

// A blobs store with its bytes sealed: iv ‖ ciphertext at the blob's place — `<n>:<path>/blobs/<digest>`, the size
// its own; the digest stays a name. A blob that is not the key's — another key, never sealed, moved from another
// place — is ALX_ERR_DECRYPT_FAILED `key`. What the engine wrapper below lays over an engine's own store, and
// `atRest(store)` over a store of its own (src/blobs): the same place either way, so the same bytes.
const sealedBlobs = (blobs, path, sealBytes, openBytes) => {
  const blobKey = placeOf(path).blob;
  return {
    get: async (digest) => {
      const stored = await blobs.get(checkDigest(digest, 'blobs.get'));
      if (stored === null) return null;
      return openBytes(blobKey(digest), stored);
    },
    has: async (digest) => blobs.has(checkDigest(digest, 'blobs.has')),
    list: () => blobs.list(),
    put: async (digest, bytes) => {
      checkDigest(digest, 'blobs.put');
      checkBlobBytes(bytes, 'blobs.put');
      return blobs.put(digest, await sealBytes(blobKey(digest), bytes));
    },
    remove: async (digest) => blobs.remove(checkDigest(digest, 'blobs.remove')),
  };
};

/**
 * An engine whose every value is encrypted at rest under one key —
 * `atRest(engine, options)` from the encryption subpath makes one with the
 * cipher (`seal(name, text)`, `open(name, text)`; `sealBytes(name, bytes)`,
 * `openBytes(name, bytes)` for the blobs) of the options given.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const atRestEngine = (engine, cipher) => {
  const inner = checkEngine(engine, 'atRest()');
  if (inner.name === 'files') {
    throw new ArgumentError('atRest(): wrap the backend, not the files engine — filesEngine(atRest(fsi, options))');
  }
  const { seal, open } = cipher;
  // A blob's cipher: bytes in, bytes out; a cipher of text alone seals the bytes as base64 text.
  const sealBytes =
    typeof cipher.sealBytes === 'function'
      ? cipher.sealBytes
      : async (name, bytes) => encoder.encode(await seal(name, toBase64(bytes)));
  const openBytes =
    typeof cipher.openBytes === 'function'
      ? cipher.openBytes
      : async (name, stored) => fromBase64(await open(name, decoder.decode(stored)));
  const capabilities = capabilitiesOf({ ...inner.capabilities, indexes: false });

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
      list: (ns) => db.kv.list(ns),
      put: async (ns, key, value, options) => db.kv.put(ns, key, await seal(kvKey(ns, key), `${value}`), options),
      remove: (ns, key) => db.kv.remove(ns, key),
    };
    if (typeof db.kv.create === 'function') {
      kv.create = async (ns, key, value) => db.kv.create(ns, key, await seal(kvKey(ns, key), `${value}`));
    }

    const records = {
      get: async (id) => {
        const text = await db.records.raw(id);
        return text === null ? null : parsed(id, await open(recordKey(id), text));
      },
      raw: async (id) => {
        const text = await db.records.raw(id);
        return text === null ? null : open(recordKey(id), text);
      },
      has: (id) => db.records.has(id),
      getMany: async (ids) => {
        const found = new Map();
        for (let i = 0; i < ids.length; i++) {
          const stored = await records.get(ids[i]);
          if (stored !== null) found.set(ids[i], stored);
        }
        return found;
      },
      ids: (options) => db.records.ids(options),
    };

    const pieces = {
      get: async (id, name) => {
        const text = await db.pieces.get(id, name);
        return text === null ? null : open(pieceKey(name), text);
      },
      getMany: async (id, names) => {
        const sealed = await db.pieces.getMany(id, names);
        const found = new Map();
        for (const entry of sealed) {
          const name = entry[0];
          const text = entry[1];
          found.set(name, await open(pieceKey(name), text));
        }
        return found;
      },
      remove: (id, name) => db.pieces.remove(id, name),
    };

    const copies = {
      get: async (tag, id) => {
        const text = await db.copies.get(tag, id);
        return text === null ? null : open(copyKey(tag, id), text);
      },
      has: (tag, id) => db.copies.has(tag, id),
      ids: (tag) => db.copies.ids(tag),
      put: async (tag, id, text) => db.copies.put(tag, id, await seal(copyKey(tag, id), text)),
      remove: (tag, id) => db.copies.remove(tag, id),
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
      // The entries at `seqs` as they are now, sealed before the medium writes them again.
      async scrub(seqs, { id, sealedTo, entriesBetween }) {
        const bySeq = new Map();
        for (let i = 0; i < seqs.length; i++) {
          const held = entriesBetween(seqs[i], seqs[i]);
          if (held.length === 1) bySeq.set(seqs[i], await sealEntry(held[0]));
        }
        const sealedBetween = (from, to) => {
          const out = [];
          for (let seq = from; seq <= to; seq++) {
            if (bySeq.has(seq)) out.push(bySeq.get(seq));
          }
          return out;
        };
        await db.log.scrub(seqs, { id, sealedTo, entriesBetween: sealedBetween });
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

    // One write set, every value sealed: a record as text, its pieces, the kv puts, the copies.
    const write = async (batch) => {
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
          const next = { id: row.id, text: await seal(recordKey(row.id), text) };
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
            const id = copy[1];
            const text = copy[2];
            out.push([tag, id, await seal(copyKey(tag, id), text)]);
          }
          sealed.copies.put = out;
        }
        if (batch.copies?.remove !== undefined) sealed.copies.remove = batch.copies.remove;
      }
      await db.write(sealed);
    };

    const wrapped = { path: db.path, capabilities, kv, records, pieces, copies, log, write, close: () => db.close() };
    if (db.changes !== undefined) wrapped.changes = db.changes;
    if (typeof db.estimate === 'function') wrapped.estimate = () => db.estimate();
    if (db.blobs !== undefined) wrapped.blobs = sealedBlobs(db.blobs, db.path, sealBytes, openBytes);
    if (typeof db.lock === 'function') wrapped.lock = (options) => db.lock(options);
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
