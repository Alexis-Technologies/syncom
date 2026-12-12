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
//                               chunk is the caller's again when `write` resolved. `digest` and `length` say what
//                               is coming where the writer knows: a store may lay the bytes where they belong at once;
//   collect({ olderThan }?)   → how many sessions nobody finished were taken away.
// A store never hashes: under the at-rest wrapper it sees ciphertext, and the digest names the plain bytes. Whoever
// writes checks (./pipe.js `keep`).
// `streamed(blobs)` is the same members over a keyspace that has only the whole ones — the files engine's, a served
// engine's: a session gathers its chunks and puts them at the commit, a read gets the blob and hands out the range,
// so the cap stays the whole blob's (MAX_STORED_BYTES) and its memory the blob. A reader and a writer of a stream
// ask `streamed(db.blobs)` and know one shape. Requires door.js and argument-errors.js only.

const { ArgumentError, DataError } = require('../argument-errors.js');
const { MAX_STORED_BYTES } = require('./door.js');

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

const isBound = (value) => Number.isSafeInteger(value) && value >= 0;

/** The bounds of a read as a slice's: `[start, end)` within `size`. */
const rangeOf = (range, size, label) => {
  const start = range?.start ?? 0;
  const end = range?.end;
  if (!isBound(start) || (end !== undefined && (!isBound(end) || end < start))) {
    throw new ArgumentError(`${label}: a range is { start, end } with 0 <= start <= end, in whole bytes`);
  }
  const from = Math.min(start, size);
  return [from, end === undefined ? size : Math.max(from, Math.min(end, size))];
};

/** What a session says of more bytes than the keyspace takes for one blob. */
const tooLarge = (label, length, max) =>
  new DataError(`${label}: a blob of ${length} bytes or more is past the cap (${max})`, {
    code: 'ALX_ERR_BLOB_TOO_LARGE',
    details: { length, max },
  });

/** What a session says of a call after it was committed or aborted. */
const sessionOver = (label) => new ArgumentError(`${label}: the session is over`);

// A session over a whole `put`: the chunks gathered, laid together at the commit.
const gathered = (blobs) => {
  let chunks = [];
  let size = 0;
  return {
    async write(chunk) {
      if (chunks === null) throw sessionOver('blobs.write().write()');
      size += chunk.length;
      if (size > MAX_STORED_BYTES) throw tooLarge('blobs.write().write()', size, MAX_STORED_BYTES);
      chunks.push(chunk.slice());
    },
    async commit(digest) {
      if (chunks === null) throw sessionOver('blobs.write().commit()');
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

/** `blobs` with the stream members: its own where it has them, else over its whole `get` and `put`. */
const streamed = (blobs) => {
  if (hasStreams(blobs)) return blobs;
  const view = {
    get: (digest) => blobs.get(digest),
    has: (digest) => blobs.has(digest),
    list: () => blobs.list(),
    put: (digest, bytes) => blobs.put(digest, bytes),
    remove: (digest) => blobs.remove(digest),
    maxBytes: MAX_STORED_BYTES,
    async size(digest) {
      const bytes = await blobs.get(digest);
      return bytes === null ? null : bytes.length;
    },
    async read(digest, range) {
      const bytes = await blobs.get(digest);
      if (bytes === null) return null;
      const [start, end] = rangeOf(range, bytes.length, 'blobs.read()');
      // What `get` handed out is the reader's own already: the range of it goes out as it is.
      const chunks = start === end ? [] : [bytes.subarray(start, end)];
      return {
        size: bytes.length,
        chunks: (async function* chunksOf() {
          yield* chunks;
        })(),
      };
    },
    write: async () => gathered(blobs),
    // A session here holds nothing in the store: one nobody finished goes with whoever held it.
    collect: async () => 0,
  };
  if (typeof blobs.close === 'function') view.close = () => blobs.close();
  return Object.freeze(view);
};

module.exports = { STREAM_METHODS, hasStreams, rangeOf, tooLarge, sessionOver, streamed };
