'use strict';

// A blobs store of its own (@alexify/syncom/blobs): where a database keeps its attachments' bytes when that is not
// its engine — an object store, a bucket, another disk. A store is a factory of keyspaces, one object shared by
// every database that opens through it, as an engine is: `store.open(path)` answers the blobs of the database at
// `path` — `get(digest)`, `has`, `list()`, `put(digest, bytes)`, `remove(digest)`, the contract of an engine's own
// (src/engine.js `blobs`) — and `store.remove(path)` takes every blob of that database away. A keyspace is a path's
// ALONE: what one path put, no other lists, reads or removes. A sweep removes what the list shows and no record of
// ITS database names, a copy that failed takes its target's blobs away, a dropped branch its own — over a keyspace
// two paths shared, each of them would take the other's. `open` makes no round trip: a database is opened to be
// probed, dropped and copied too. A store has no `capabilities`: that is what tells it from an engine, which has
// the same `name`, `open` and `remove`.
// `blobsDoor` is what the wrapper (./engine.js) lays over the blobs a store answered: every key a digest and every
// blob a Uint8Array within the cap before the store sees them (./door.js), and the list the digests alone, in
// order — a bucket's prefix may hold what is none of a database's. Requires door.js and argument-errors.js only.

const { isDigest, checkDigest, checkBlobBytes, MAX_STORED_BYTES } = require('./door.js');
const { ArgumentError } = require('../argument-errors.js');

const STORE_METHODS = ['open', 'remove'];
const BLOBS_METHODS = ['get', 'has', 'list', 'put', 'remove'];

// The name of the first member a store lacks or should not have, or null.
const wrongStoreMember = (value) => {
  if (typeof value !== 'object' || value === null) return STORE_METHODS[0];
  for (let i = 0; i < STORE_METHODS.length; i++) {
    if (typeof value[STORE_METHODS[i]] !== 'function') return STORE_METHODS[i];
  }
  if (typeof value.name !== 'string' || value.name.length === 0) return 'name';
  if (value.capabilities !== undefined) return 'capabilities';
  return null;
};

/** Whether `value` is a blobs store: a `name`, `open(path)` and `remove(path)` — and no `capabilities`, an engine's. */
const isBlobStore = (value) => wrongStoreMember(value) === null;

// What `blobsEngine()` calls: the contract, refused with the member's name.
const checkBlobStore = (value, label) => {
  const wrong = wrongStoreMember(value);
  if (wrong === 'capabilities') throw new ArgumentError(`${label}: an engine was given where a blobs store goes`);
  if (wrong !== null) throw new ArgumentError(`${label}: the blobs store has no ${wrong}`);
  return value;
};

// What `store.open()` must have answered with.
const checkBlobs = (blobs, label) => {
  const isObject = typeof blobs === 'object' && blobs !== null;
  for (let i = 0; i < BLOBS_METHODS.length; i++) {
    if (!isObject || typeof blobs[BLOBS_METHODS[i]] !== 'function') {
      throw new ArgumentError(`${label}: the blobs store's keyspace has no ${BLOBS_METHODS[i]}`);
    }
  }
  return blobs;
};

// The door over a store's blobs: what `db.blobs` is under the wrapper.
const blobsDoor = (blobs) =>
  Object.freeze({
    get: async (digest) => blobs.get(checkDigest(digest, 'blobs.get')),
    has: async (digest) => blobs.has(checkDigest(digest, 'blobs.has')),
    list: async () => {
      const listed = await blobs.list();
      const digests = [];
      for (let i = 0; i < listed.length; i++) {
        if (isDigest(listed[i])) digests.push(listed[i]);
      }
      digests.sort();
      return digests;
    },
    put: async (digest, bytes) => {
      checkDigest(digest, 'blobs.put');
      return blobs.put(digest, checkBlobBytes(bytes, 'blobs.put', MAX_STORED_BYTES));
    },
    remove: async (digest) => blobs.remove(checkDigest(digest, 'blobs.remove')),
  });

module.exports = { isBlobStore, checkBlobStore, checkBlobs, blobsDoor };
