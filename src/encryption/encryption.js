'use strict';

// Encryption as blocks (@alexify/syncom/encryption):
//
// - `encryption` — the plugin behind `{ encrypted: true }`: a record sealed for
//   THIS node's RSA pair (`keys/public.pem`, `keys/private.pem`, made at the
//   first open), written outside the op log, never replicated. The core
//   calls the hooks `seal.encrypt(data)` and `seal.decrypt(text)`; without
//   the plugin an encrypted write is ALX_ERR_PLUGIN_MISSING. The envelope is
//   ./rsa.js's (node:crypto) or ./rsa.browser.js's (Web Crypto) — the same
//   bytes on both.
// - `atRest(fsi | engine, { key | password, salt })` — a backend wrapper, the way
//   RxDB wraps a storage: every file the storage writes through it — the
//   records, the log, the catalog, the tags, node.json, the lock, the keys —
//   is AES-256-GCM encrypted under one key, `enc1:` and base64(iv ‖
//   ciphertext ‖ tag), and decrypted on the way back; `exists`, `remove`,
//   `list` and `create` pass through. The key is 32 bytes given, or derived
//   from a password with PBKDF2-SHA-256 and a salt the caller keeps; it is
//   never written. Web Crypto on both platforms. The engine knows nothing of
//   it: a storage opened over the wrapper reads its own files, one opened
//   over the bare backend reads `enc1:…` and refuses the file
//   (ALX_ERR_DECRYPT_FAILED, reason 'plain' the other way round). Given an engine
//   (memory, IndexedDB, SQLite, MongoDB), the same over its stores — every
//   record, piece, copy, kv text and log entry a ciphertext bound to its
//   place, a blob as bytes — in segments under a key of its own, that key
//   sealed by `sealBytes`/`openBytes` (./sealed-blobs.js; no base64) —
//   (./at-rest-engine.js); the files engine is wrapped at its backend.
//   Given a blobs store of its own (src/blobs), every blob sealed the same way at the
//   same place — what the files engine beside a bucket needs: `atRest(fsi)` seals
//   what the backend holds, and the bucket is not the backend's.
// - `rotateAtRest(engine | { fsi, filesEngine }, { path, from, to, into, wrap })` —
//   the key rotated by a copy (engines/copy.js) into another path, engine or
//   backend; the source is then fenced with `moved.json` (createDatabase
//   refuses it as ALX_ERR_MOVED, naming where it went) until it is dropped.
//   `wrap(engine, side)` lays a wrapper of the caller's over each sealed engine
//   before the copy — a store of its own for the blobs, which the copy then carries.

const { generateKeys, encrypt, decrypt, loadKeys } = require('./rsa.js');
const { checkFsi } = require('../backend.js');
const { isEngine } = require('../engine.js');
const { SyncomError, ArgumentError } = require('../errors.js');
const { sealedBlobs, atRestEngine } = require('./at-rest-engine.js');
const { copyEngine } = require('../engines/copy.js');
const { createLogger } = require('../logger.js');
const { toBase64, fromBase64 } = require('../crypto/pem.js');

const encryption = Object.freeze({
  name: 'encryption',
  async setup({ db }) {
    const keys = await loadKeys('keys', { kv: db.kv });
    return {
      seal: {
        encrypt: (data) => encrypt(data, keys.publicKey),
        decrypt: (text) => decrypt(text, keys.privateKey),
      },
    };
  },
});

// At rest

// `enc1:` binds each ciphertext to its file name (the additional data of
// AES-GCM): a file copied over another one of the store does not decrypt.
const PREFIX = 'enc1:';
// What follows the prefix: standard base64 (crypto/pem.js's decoder is lenient under Node, so the shape is checked here).
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const IV_BYTES = 12;
const TAG_BYTES = 16;
// The fence a rotated source carries in its root namespace (src/identity.js reads it: ALX_ERR_MOVED).
const MOVED_FILE = 'moved.json';
const DEFAULT_ITERATIONS = 600_000;
const subtle = () => globalThis.crypto.subtle;

const failed = (where, reason, cause) =>
  new SyncomError(
    `${where}: ${reason === 'plain' ? 'not encrypted' : 'cannot be decrypted (the wrong key, or a torn file)'}`,
    { code: 'ALX_ERR_DECRYPT_FAILED', path: where, reason, cause },
  );

// The options, checked when the wrapper is made (a TypeError then, not at
// the first file): the key given, or what derives one.
const checkOptions = (options) => {
  if (options === null || typeof options !== 'object') throw new ArgumentError('atRest() takes an options object');
  const { key, password, salt, iterations = DEFAULT_ITERATIONS } = options;
  if (key !== undefined) {
    const isKey = typeof CryptoKey === 'function' && key instanceof CryptoKey;
    if (!isKey && !(key instanceof Uint8Array && key.length === 32)) {
      throw new ArgumentError('atRest(): key must be 32 bytes (a Uint8Array) or a CryptoKey');
    }
    return { key };
  }
  if (typeof password !== 'string' || password.length === 0) {
    throw new ArgumentError('atRest(): give a key (32 bytes) or a password with a salt');
  }
  if (typeof salt !== 'string' || salt.length < 8) {
    throw new ArgumentError('atRest(): a password needs a salt of 8 characters or more, kept by the caller');
  }
  if (!Number.isInteger(iterations) || iterations < 1000) {
    throw new ArgumentError('atRest(): iterations must be an integer of 1000 or more');
  }
  return { password, salt, iterations };
};

const keyOf = async ({ key, password, salt, iterations }) => {
  if (key !== undefined) {
    if (key instanceof Uint8Array) return subtle().importKey('raw', key, 'AES-GCM', false, ['encrypt', 'decrypt']);
    return key;
  }
  const encoder = new TextEncoder();
  const base = await subtle().importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey']);
  const params = { name: 'PBKDF2', hash: 'SHA-256', salt: encoder.encode(salt), iterations };
  return subtle().deriveKey(params, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
};

// The cipher of one key: `sealBytes(name, bytes)` → iv ‖ ciphertext (the tag
// inside) bound to `name` (the additional data of AES-GCM), `openBytes(where,
// name, bytes)` the bytes back or ALX_ERR_DECRYPT_FAILED `key` naming `where` — what a
// blob is sealed as, its size its own; `seal(name, text)` → `enc1:` and the
// base64 of the same, `open(where, name, text)` the text back ('plain' for a
// text without the prefix, 'torn' for one that is no base64). The key is
// imported or derived once, at the first call (a failed import surfaces
// there, not as an unhandled rejection).
const createCipher = (options) => {
  const ready = keyOf(checkOptions(options));
  ready.catch(() => {});
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const bound = (name) => ({ additionalData: encoder.encode(name) });
  const sealBytes = async (name, bytes) => {
    const key = await ready;
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const params = { name: 'AES-GCM', iv, ...bound(name) };
    const body = new Uint8Array(await subtle().encrypt(params, key, bytes));
    const out = new Uint8Array(iv.length + body.length);
    out.set(iv, 0);
    out.set(body, iv.length);
    return out;
  };
  const openBytes = async (where, name, bytes) => {
    // Too short for an iv and a tag: never sealed here (a plain blob under the wrapper), or torn.
    if (!(bytes instanceof Uint8Array) || bytes.length < IV_BYTES + TAG_BYTES) throw failed(where, 'key');
    const key = await ready;
    try {
      const iv = bytes.subarray(0, IV_BYTES);
      const params = { name: 'AES-GCM', iv, ...bound(name) };
      return new Uint8Array(await subtle().decrypt(params, key, bytes.subarray(IV_BYTES)));
    } catch (error) {
      throw failed(where, 'key', error);
    }
  };
  const seal = async (name, text) => PREFIX + toBase64(await sealBytes(name, encoder.encode(text)));
  const open = async (where, name, text) => {
    if (typeof text !== 'string' || !text.startsWith(PREFIX)) throw failed(where, 'plain');
    const body = text.slice(PREFIX.length);
    if (!BASE64.test(body)) throw failed(where, 'torn');
    return decoder.decode(await openBytes(where, name, fromBase64(body)));
  };
  return { seal, open, sealBytes, openBytes };
};

// A backend whose every file is encrypted: the name, not the directory,
// binds the ciphertext — a store moved elsewhere still opens. `sealed` says so
// to the files engine, which keeps no reservation of a unique key over it: a
// reservation's file is named by the SHA-256 of its value, which would confirm a
// guessed value in the clear.
const atRestFsi = (fsi, options) => {
  const inner = checkFsi(fsi, 'atRest()');
  const { seal, open } = createCipher(options);
  const wrapped = {
    sealed: true,
    read: async (dir, filename) => open(`${dir}/${filename}`, filename, await inner.read(dir, filename)),
    write: async (dir, filename, content, writeOptions) =>
      inner.write(dir, filename, await seal(filename, content), writeOptions),
    exists: (dir, filename) => inner.exists(dir, filename),
    remove: (dir, filename) => inner.remove(dir, filename),
    list: (dir) => inner.list(dir),
  };
  if (typeof inner.sync === 'function') wrapped.sync = (dir, filename) => inner.sync(dir, filename);
  // The temporary files a crash left are the inner backend's own, by their names: it takes them out.
  if (typeof inner.sweep === 'function') wrapped.sweep = (dir, asked) => inner.sweep(dir, asked);
  if (typeof inner.create === 'function') {
    wrapped.create = async (dir, filename, content) => inner.create(dir, filename, await seal(filename, content));
  }
  return wrapped;
};

// A blobs store whose every blob is sealed, at the place an engine under the wrapper would keep it: the keyspace of
// a path sealed for that path. The rest of the store is the store's — its list, its removal, its close. The store's
// contract is src/blobs/store.js's (a name, open(path), remove(path)); it is checked here by hand, since requiring
// it would bundle the blobs zone into every database that seals a record.
const atRestStore = (store, options) => {
  if (typeof store.name !== 'string' || store.name.length === 0 || typeof store.remove !== 'function') {
    throw new ArgumentError('atRest(): a blobs store has a name, open(path) and remove(path)');
  }
  const { sealBytes, openBytes } = createCipher(options);
  const open = (name, bytes) => openBytes(name, name, bytes);
  const wrapped = {
    name: `at-rest:${store.name}`,
    open: async (path, openOptions) => {
      const blobs = await store.open(path, openOptions);
      const sealed = sealedBlobs(blobs, path, sealBytes, open);
      if (typeof blobs.close === 'function') sealed.close = () => blobs.close();
      return sealed;
    },
    remove: (path) => store.remove(path),
  };
  if (typeof store.close === 'function') wrapped.close = () => store.close();
  if (typeof store.destroy === 'function') wrapped.destroy = () => store.destroy();
  return Object.freeze(wrapped);
};

/**
 * A backend, an engine or a blobs store whose every file, value or blob is encrypted at
 * rest under one key: give it to `createDatabase({ fsi })`, `createDatabase({ engine })` or
 * `blobsEngine(engine, store)`. `key` is 32 bytes (or a CryptoKey), or
 * `password` and `salt` derive one (PBKDF2-SHA-256, `iterations` 600 000 by
 * default). The files engine is wrapped at its backend: `filesEngine(atRest(fsi))`.
 */
const atRest = (target, options = {}) => {
  if (isEngine(target)) {
    const { seal, open, sealBytes, openBytes } = createCipher(options);
    return atRestEngine(target, {
      seal,
      open: (name, text) => open(name, name, text),
      sealBytes,
      openBytes: (name, bytes) => openBytes(name, name, bytes),
    });
  }
  // `open` is what a blobs store has and no backend does.
  if (typeof target?.open === 'function') return atRestStore(target, options);
  return atRestFsi(target, options);
};

/**
 * The at-rest key rotated by a copy: the database at `path`, sealed under `from`, copied whole — every record, piece,
 * copy, kv text, log entry and blob — into `into` (`{ path }` on the same engine or backend, `{ engine }`, `{ fsi }`,
 * or a path with either) sealed under `to`; the same node (its identity, epoch, vector and heads go with it), so a peer
 * resumes where it was. Over an engine (memory, IndexedDB, SQLite, MongoDB) `rotateAtRest(engine, …)`; over a backend —
 * the files engine, wrapped at its backend — `rotateAtRest({ fsi, filesEngine }, …)` with the files engine's factory
 * (`filesEngine` of @alexify/syncom/fs: nothing of it is bundled here). Never in place: a copy cut short leaves the source
 * as it was and the target marked (`copy.json`), which the next copy takes away first (`ALX_ERR_TARGET_NOT_EMPTY` for a
 * target that holds a database). Once copied, the source is FENCED: `moved.json` in its root namespace names where it
 * went, and `createDatabase` there refuses `ALX_ERR_MOVED` until `dropDatabase` takes it — the same node id never
 * writes in two places. Open the database at its new place with `atRest(…, to)`. `wrap(engine, side)` — `side` is
 * `'from'` or `'to'` — answers the engine the copy reads or writes through, laid over the sealed one: a database
 * that keeps its blobs in a store of their own names it there, and the copy carries them to the new path. `logger` is
 * `copyEngine`'s.
 */
const rotateAtRest = async (target, { path, from, to, into, batch, wrap, logger: given } = {}) => {
  const isOverBackend = target !== null && typeof target === 'object' && !isEngine(target) && 'fsi' in target;
  if (!isOverBackend && !isEngine(target)) {
    throw new ArgumentError('rotateAtRest(): an engine, or { fsi, filesEngine } for a backend');
  }
  if (typeof path !== 'string' || path.length === 0) throw new ArgumentError('rotateAtRest(): path');
  if (wrap !== undefined && typeof wrap !== 'function') {
    throw new ArgumentError('rotateAtRest(): wrap is a function of an engine and its side');
  }
  const isNamed = into !== null && typeof into === 'object';
  if (!isNamed || (into.engine === undefined && into.path === undefined && into.fsi === undefined)) {
    throw new ArgumentError(
      'rotateAtRest(): into names where the rotated database lands — { path }, { engine } or { fsi }',
    );
  }
  const targetPath = into.path ?? path;
  let source = null;
  let destination = null;
  let engineName = '';
  if (isOverBackend) {
    const { fsi, filesEngine } = target;
    checkFsi(fsi, 'rotateAtRest({ fsi })');
    if (typeof filesEngine !== 'function') {
      throw new ArgumentError(
        "rotateAtRest({ fsi, filesEngine }): the files engine's factory — filesEngine of '@alexify/syncom/fs'",
      );
    }
    if (into.engine !== undefined) {
      throw new ArgumentError('rotateAtRest({ fsi }): into names a path or a backend (fsi), not an engine');
    }
    const other = into.fsi === undefined ? fsi : checkFsi(into.fsi, 'rotateAtRest(into.fsi)');
    if (other === fsi && targetPath === path) {
      throw new ArgumentError('rotateAtRest(): a database is not rotated in place — into another path or backend');
    }
    source = filesEngine(atRestFsi(fsi, from));
    destination = filesEngine(atRestFsi(other, to));
    engineName = 'files';
  } else {
    if (into.fsi !== undefined) {
      throw new ArgumentError('rotateAtRest(engine): into names a path or an engine, not a backend');
    }
    const engine = into.engine ?? target;
    if (engine === target && targetPath === path) {
      throw new ArgumentError('rotateAtRest(): a database is not rotated in place — into another path or engine');
    }
    source = atRest(target, from);
    destination = atRest(engine, to);
    engineName = engine.name;
  }
  if (wrap !== undefined) {
    source = wrap(source, 'from');
    destination = wrap(destination, 'to');
  }
  const logger = createLogger(given);
  const counts = await copyEngine(source, destination, { path, targetPath, batch, logger });
  // The fence: the source says where it went (sealed under its own key), and opens nowhere until dropped.
  const where = { path: targetPath, engine: engineName };
  const moved = JSON.stringify({ to: where, at: Date.now() });
  const db = await source.open(path, { logger });
  try {
    await db.kv.put('', MOVED_FILE, moved, { atomic: true });
  } finally {
    await db.close();
  }
  // From here on it opens nowhere but there: who finds it refused reads why.
  logger.info({ event: 'database.moved', path, to: where });
  return counts;
};

module.exports = { generateKeys, encrypt, decrypt, loadKeys, encryption, atRest, rotateAtRest };
