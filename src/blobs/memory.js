'use strict';

// A blobs store in memory (@alexify/syncom/blobs `memoryBlobs()`): the contract of ./store.js over Maps — a keyspace
// a path, every blob a copy in and a copy out, and the stream members (./chunked.js over two Maps a keyspace, parts
// of a mebibyte). What a test of a separate store stands on, and the store the repository's suite runs `blobsEngine`
// over. A keyspace outlives the handle that was opened on it, until `remove(path)`, as a database of the memory
// engine outlives its instance; nothing survives the process. `paths` and `size(path)` say what the store holds.
// The medium is the memory engine's own again (src/memory/engine.js), written twice: a module the two shared cost
// that engine's bundle 73 bytes, and no bundle carries both. Requires chunked.js only.

const { chunkedBlobs } = require('./chunked.js');

const PART = 1024 * 1024;

// A keyspace's medium: heads in one Map, parts in another, a part taken as the medium's own and answered as a copy.
const mapsMedium = (partSize) => {
  const heads = new Map();
  const parts = new Map();
  return {
    partSize,
    head: (digest) => heads.get(digest) ?? null,
    heads() {
      const named = [];
      for (const [digest, head] of heads) named.push([digest, head.id]);
      return named;
    },
    putHead(digest, head) {
      if (heads.has(digest)) return false;
      heads.set(digest, head);
      return true;
    },
    removeHead(digest) {
      const head = heads.get(digest) ?? null;
      heads.delete(digest);
      return head;
    },
    part: (id, index) => parts.get(id)?.[index]?.slice() ?? null,
    putPart(id, index, bytes) {
      let held = parts.get(id);
      if (held === undefined) parts.set(id, (held = []));
      held[index] = bytes;
    },
    removeParts: (id) => void parts.delete(id),
    partIds: () => [...parts.keys()],
    /** How many blobs the medium holds. */
    get count() {
      return heads.size;
    },
  };
};

// What a medium is asked, by whether the asking makes a keyspace: a read of a path that holds nothing makes none.
const READS = ['head', 'heads', 'removeHead', 'part', 'removeParts', 'partIds'];
const WRITES = ['putHead', 'putPart'];
const EMPTY = mapsMedium(PART);

/** A blobs store in memory: heads and parts in Maps for every path. */
const memoryBlobs = () => {
  const keyspaces = new Map();
  const keyspaceOf = (path) => {
    let medium = keyspaces.get(path);
    if (medium === undefined) keyspaces.set(path, (medium = mapsMedium(PART)));
    return medium;
  };
  // The medium of `path` as it is at each call: a handle opened before a `remove(path)` writes into the new one.
  const mediumAt = (path) => {
    const medium = { partSize: PART };
    for (let i = 0; i < READS.length; i++) {
      medium[READS[i]] = (...args) => (keyspaces.get(path) ?? EMPTY)[READS[i]](...args);
    }
    for (let i = 0; i < WRITES.length; i++) {
      medium[WRITES[i]] = (...args) => keyspaceOf(path)[WRITES[i]](...args);
    }
    return medium;
  };
  return Object.freeze({
    name: 'memory',
    open: async (path) => chunkedBlobs(mediumAt(path)),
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
      return keyspaces.get(path)?.count ?? 0;
    },
  });
};

module.exports = { memoryBlobs };
