'use strict';

// The stream members of a blobs keyspace: what lets a blob pass a node without lying in its memory whole. Beside
// the whole `get`/`has`/`list`/`put`/`remove` (src/engine.js `blobs`), a keyspace that can stream has — all of them
// or none:
//   maxBytes                  how large one blob may be through `write` (a positive safe integer);
//   size(digest)              → its bytes, or null where it is not there;
//   read(digest, range?)      → `{ size, chunks }` or null: the size of the WHOLE blob, and the bytes of
//                               `[start, end)` — a slice's bounds: `start` 0 and `end` the size by default, an end
//                               past the size the size, a start past it nothing — as an async iterable of
//                               Uint8Arrays, each the reader's own;
//   write({ digest?, length? }) → a session `{ write(chunk), commit(digest), abort() }`. Nothing of a session is
//                               seen by `has`, `list`, `read` or `get` until `commit(digest)` names it, whole; `abort()`
//                               leaves no trace, and so does a session nobody finished, once `collect` passed. A
//                               chunk is the caller's again when `write` resolved. `length` says what is coming
//                               where the writer knows, a hint; `digest` is a PROMISE where it is said — the
//                               session commits under it or not at all, so a store lays the bytes at its place at once;
//   collect({ olderThan }?)   → how many sessions nobody finished were taken away.
// A store never hashes: under the at-rest wrapper it sees ciphertext, and the digest names the plain bytes. Whoever
// writes checks (./pipe.js `keep`).
// `streamed(blobs)` is the same members over a keyspace that has only the whole ones — the files engine's, a served
// engine's: a session gathers its chunks and puts them at the commit, a read gets the blob and hands out the range,
// so the cap stays the whole blob's and its memory the blob. That cap is MAX_BLOB_BYTES, the cap on PLAIN bytes:
// whoever asks for the view hands it plain bytes (the at-rest keyspace seals above a store that streams, and under
// the view over one that does not; a copy between engines moves a blob by its whole members). It was
// MAX_STORED_BYTES, what the seal adds more: a stream of 64 MiB and a byte was kept where `put` of the same bytes in
// hand was refused — and then `get` refused to read it and a hub to take it, for good. A reader and a writer of a stream
// ask `streamed(db.blobs)` and know one shape. A reading is OPENED: over an object store its chunks are a response's
// body, a connection held until the last chunk was read or the iterator returned — so whoever asked for a reading and
// does not read it to its end lets go of it (`letGo`), on every way out. Requires door.js, bounds.js and
// argument-errors.js only.

const { ArgumentError } = require('../argument-errors.js');
const { MAX_BLOB_BYTES } = require('./door.js');
const { rangeOf, sessionDoor } = require('./bounds.js');

const STREAM_METHODS = ['size', 'read', 'write', 'collect'];

/** Whether the keyspace streams: every stream member, or none — a part of them is a TypeError naming `label`. */
const hasStreams = (blobs, label = 'blobs') => {
  let found = 0;
  for (let i = 0; i < STREAM_METHODS.length; i++) {
    if (typeof blobs[STREAM_METHODS[i]] === 'function') found++;
  }
  if (found === 0 && blobs.maxBytes === undefined) return false;
  if (found < STREAM_METHODS.length || !Number.isSafeInteger(blobs.maxBytes) || blobs.maxBytes < 1) {
    throw new ArgumentError(`${label}: size, read, write, collect and maxBytes come together, or none of them`);
  }
  return true;
};

// A session over a whole `put`: the chunks gathered, laid together at the commit. Asked through the door of
// sessions (./bounds.js), which checks what it is handed.
const gathered = (blobs) => {
  let chunks = [];
  let size = 0;
  return {
    async write(chunk) {
      size += chunk.length;
      chunks.push(chunk.slice());
    },
    async commit(digest) {
      const parts = chunks;
      chunks = null;
      let bytes = parts.length === 1 ? parts[0] : null;
      if (bytes === null) {
        bytes = new Uint8Array(size);
        for (let i = 0, at = 0; i < parts.length; at += parts[i++].length) bytes.set(parts[i], at);
      }
      await blobs.put(digest, bytes);
    },
    async abort() {
      chunks = null;
    },
  };
};

/**
 * A reading nobody reads on — not begun, or left halfway: its source is told so. Never throws, and a reading read to
 * its end or let go of already is left as it is.
 */
const letGo = async (chunks) => {
  try {
    await chunks[Symbol.asyncIterator]().return?.();
  } catch {
    // Nothing is held: the iterator is over, or its source is.
  }
};

/**
 * A signal that ends a stream the moment it aborts, whether or not a chunk comes: `raced(asked)` is `asked` — the
 * chunk asked for — or a rejection with the signal's reason if that comes first; `unlisten()` once the stream is
 * over. ONE listener of the signal for the whole stream, and nothing kept of a chunk once it came: a `Promise.race`
 * of every chunk against one promise of the signal's keeps every chunk it was raced with for as long as the signal
 * stands (256 MiB went by, and the process held them).
 */
const stoppable = (signal) => {
  // What rejects the chunk asked for now, or null between two.
  let rejectChunk = null;
  const onAbort = () => {
    if (rejectChunk !== null) rejectChunk(signal.reason);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  const raced = (asked) =>
    new Promise((resolve, reject) => {
      rejectChunk = reject;
      const settled = (settle) => (value) => {
        rejectChunk = null;
        settle(value);
      };
      Promise.resolve(asked).then(settled(resolve), settled(reject));
    });
  return { raced, unlisten: () => signal.removeEventListener('abort', onAbort) };
};

/** `blobs` with the stream members: its own where it has them, else over its whole `get` and `put`. */
const streamed = (blobs) => {
  if (hasStreams(blobs)) return blobs;
  const view = {
    get: (digest) => blobs.get(digest),
    has: (digest) => blobs.has(digest),
    list: () => blobs.list(),
    put: (digest, bytes) => blobs.put(digest, bytes),
    remove: (digest) => blobs.remove(digest),
    maxBytes: MAX_BLOB_BYTES,
    async size(digest) {
      const bytes = await blobs.get(digest);
      return bytes === null ? null : bytes.length;
    },
    async read(digest, range) {
      const bytes = await blobs.get(digest);
      if (bytes === null) return null;
      const bounds = rangeOf(range, bytes.length, 'blobs.read()');
      // What `get` handed out is the reader's own already: the range of it goes out as it is.
      const chunks = bounds[0] === bounds[1] ? [] : [bytes.subarray(bounds[0], bounds[1])];
      return {
        size: bytes.length,
        chunks: (async function* chunksOf() {
          yield* chunks;
        })(),
      };
    },
    write: async (options) => sessionDoor(gathered(blobs), { maxBytes: MAX_BLOB_BYTES, digest: options?.digest }),
    // A session here holds nothing in the store: one nobody finished goes with whoever held it. The argument is
    // held to what every keyspace takes all the same.
    async collect({ olderThan = 0 } = {}) {
      if (typeof olderThan !== 'number' || !(olderThan >= 0)) {
        throw new ArgumentError('blobs.collect(): olderThan is milliseconds, 0 or more');
      }
      return 0;
    },
  };
  if (typeof blobs.close === 'function') view.close = () => blobs.close();
  return Object.freeze(view);
};

module.exports = { STREAM_METHODS, hasStreams, letGo, stoppable, streamed };
