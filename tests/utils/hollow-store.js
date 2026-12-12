'use strict';

// A blobs store that keeps no bytes, for the tests that carry a blob larger than a test should hold: a session
// counts what it is handed and a read makes the bytes again from where they stand in the blob, so a node over it
// stores a blob of any size in no memory and what a test measures is what the path keeps in flight. `stats` says
// how the store was asked — the bytes read and written, the sessions, the whole gets and puts (none is the point),
// the largest chunk — and calls `onRead`/`onWrite` at every chunk. Not a *.test.js: a helper.

const crypto = require('node:crypto');

const MIB = 1024 * 1024;
// What the store hands a reader at a time.
const BLOCK = MIB;

// The bytes of a blob by where they stand in it: a block of noise with its index laid over its first bytes, so no
// two blocks are the same and a block out of place is another digest.
const NOISE = crypto.randomBytes(BLOCK);
const blockAt = (index, length = BLOCK) => {
  const block = NOISE.slice(0, length);
  block.writeUInt32BE(index, 0);
  return block;
};
const film = async function* film(size, seen) {
  for (let at = 0, index = 0; at < size; at += BLOCK, index++) {
    const block = blockAt(index, Math.min(BLOCK, size - at));
    seen.made += block.length;
    seen.onMade?.();
    yield block;
  }
};

/**
 * `hollowStore({ slow, stall })` → `{ store, stats }`. `slow` makes a session's write a turn of the event loop — a
 * store slower than a link; `stall(written)` answers a promise a write waits for, or nothing.
 */
const hollowStore = ({ slow = false, stall = null } = {}) => {
  const sizes = new Map();
  const stats = { read: 0, written: 0, sessions: 0, gets: 0, puts: 0, largest: 0, onWrite: null, onRead: null };
  const blobs = {
    maxBytes: 1024 * MIB,
    async get() {
      stats.gets++;
      return null;
    },
    has: async (digest) => sizes.has(digest),
    list: async () => [...sizes.keys()],
    async put(digest, bytes) {
      stats.puts++;
      sizes.set(digest, bytes.length);
    },
    async remove(digest) {
      sizes.delete(digest);
    },
    size: async (digest) => sizes.get(digest) ?? null,
    async read(digest) {
      const size = sizes.get(digest);
      if (size === undefined) return null;
      const chunks = (async function* chunks() {
        for (let at = 0, index = 0; at < size; at += BLOCK, index++) {
          const block = blockAt(index, Math.min(BLOCK, size - at));
          stats.read += block.length;
          stats.onRead?.();
          yield block;
        }
      })();
      return { size, chunks };
    },
    async write() {
      stats.sessions++;
      let size = 0;
      return {
        async write(chunk) {
          // A store slower than the link: a turn of the event loop a piece — or as long as the test says.
          if (slow) await new Promise((resolve) => setImmediate(resolve));
          if (stall !== null) await stall(stats.written);
          size += chunk.length;
          stats.written += chunk.length;
          stats.largest = Math.max(stats.largest, chunk.length);
          stats.onWrite?.();
        },
        async commit(digest) {
          sizes.set(digest, size);
        },
        async abort() {},
      };
    },
    collect: async () => 0,
  };
  return { store: { name: 'hollow', open: async () => blobs, remove: async () => {} }, stats };
};

module.exports = { BLOCK, blockAt, film, hollowStore };
