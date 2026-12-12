'use strict';

// A blobs store in memory (@alexify/syncom/blobs `memoryBlobs()`): the contract of ./store.js over Maps — a keyspace
// a path, every blob a copy in and a copy out. What a test of a separate store stands on, and the store the
// repository's suite runs `blobsEngine` over. A keyspace outlives the handle that was opened on it, until
// `remove(path)`, as a database of the memory engine outlives its instance; nothing survives the process. `paths`
// and `size(path)` say what the store holds. No requires.

/** A blobs store in memory: a Map of digests to bytes for every path. */
const memoryBlobs = () => {
  const keyspaces = new Map();
  const keyspaceOf = (path) => {
    let blobs = keyspaces.get(path);
    if (blobs === undefined) keyspaces.set(path, (blobs = new Map()));
    return blobs;
  };
  return Object.freeze({
    name: 'memory',
    // The keyspace is looked up at every call: a handle opened before a `remove(path)` writes into the new one.
    async open(path) {
      return {
        async get(digest) {
          const bytes = keyspaces.get(path)?.get(digest);
          return bytes === undefined ? null : bytes.slice();
        },
        async has(digest) {
          return keyspaces.get(path)?.has(digest) ?? false;
        },
        async list() {
          const digests = [...(keyspaces.get(path)?.keys() ?? [])];
          digests.sort();
          return digests;
        },
        async put(digest, bytes) {
          keyspaceOf(path).set(digest, bytes.slice());
        },
        async remove(digest) {
          keyspaces.get(path)?.delete(digest);
        },
      };
    },
    async remove(path) {
      keyspaces.delete(path);
    },
    /** The paths that hold a blob or held one. */
    get paths() {
      const paths = [...keyspaces.keys()];
      paths.sort();
      return paths;
    },
    /** How many blobs the keyspace of `path` holds. */
    size(path) {
      return keyspaces.get(path)?.size ?? 0;
    },
  });
};

module.exports = { memoryBlobs };
