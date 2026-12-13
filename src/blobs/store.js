'use strict';

// A blobs store of its own (@alexify/syncom/blobs): where a database keeps its attachments' bytes when that is not
// its engine — an object store, a bucket, another disk. A store is a factory of keyspaces, one object shared by
// every database that opens through it, as an engine is: `store.open(path)` answers the blobs of the database at
// `path` — `get(digest)`, `has`, `list()`, `put(digest, bytes)`, `remove(digest)`, the contract of an engine's own
// (src/engine.js `blobs`) — and `store.remove(path)` takes every blob of that database away. A keyspace MAY have
// `removeMany(digests)`: the blobs gone in as few asks as the store has for it (a bucket: a thousand a request),
// which is what a sweep calls where it is there. It takes the BLOBS ALONE — a keyspace that publishes copies takes
// a blob's with it in `remove`, never here: a sweep has listed the copies and takes them back itself, first. A keyspace is a path's
// ALONE: what one path put, no other lists, reads or removes. A sweep removes what the list shows and no record of
// ITS database names, a copy that failed takes its target's blobs away, a dropped branch its own — over a keyspace
// two paths shared, each of them would take the other's. `open` makes no round trip: a database is opened to be
// probed, dropped and copied too. A store has no `capabilities`: that is what tells it from an engine, which has
// the same `name`, `open` and `remove`.
// A store checks no key and no blob: the wrapper (./engine.js) is the door of whatever store it is given. The
// at-rest wrapper of the encryption subpath tells a store by its `open` and checks the rest by hand rather than
// require this module: nothing of this zone rides in a database that only seals a record.
// Requires argument-errors.js only.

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
  if (blobs.removeMany !== undefined && typeof blobs.removeMany !== 'function') {
    throw new ArgumentError(`${label}: the blobs store's removeMany is a function, where it has one`);
  }
  return blobs;
};

module.exports = { isBlobStore, checkBlobStore, checkBlobs };
