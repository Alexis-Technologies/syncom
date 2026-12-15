'use strict';

// What a read's range and a write session answer with, for every keyspace that streams (./stream.js): the view over
// a whole store and the keyspace over heads and parts (./chunked.js) say the same things, and an engine's bundle
// carries these few lines rather than the view. `sessionDoor` is the one door of a write session — every keyspace
// lays it over the session it makes, and the wrapper of a store over the store's (./engine.js) — so a session's
// checks are written once and a session itself checks nothing. Requires door.js and errors.js only.

const { checkDigest } = require('./door.js');
const { SyncomError, ArgumentError, DataError } = require('../errors.js');

// What a session's refusals are named by.
const SESSION = 'blobs.write()';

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

/**
 * A blob taken away while it was read — between two asks of a read, or under its chunks: what the reading says in
 * EVERY keyspace, a sealed one too. Never a stream that ends short, and never a failure to decrypt.
 */
const gone = (digest) =>
  new SyncomError(`The blob ${digest} was removed while it was read`, { code: 'ALX_ERR_BLOB_NOT_FOUND', digest });

/** What a session says of more bytes than the keyspace takes for one blob. */
const tooLarge = (label, length, max) =>
  new DataError(`${label}: a blob of ${length} bytes or more is past the cap (${max})`, {
    code: 'ALX_ERR_BLOB_TOO_LARGE',
    details: { length, max },
  });

/** What a session says of a call after it was committed or aborted. */
const sessionOver = (label) => new ArgumentError(`${label}: the session is over`);

/**
 * The door over a write session: what every session is held to, whatever keyspace made it. A chunk is a Uint8Array;
 * the bytes stay within `maxBytes`; a commit names a digest — and the one the session was opened for, where one was
 * said (`write({ digest })` is a PROMISE, not a hint: a store lays the bytes under that key at once); nothing is
 * written or committed after the session is over; an abort reaches the session once, and never after its commit.
 * A commit that FAILS aborts the session: what it laid is the session's to take away, and no caller need abort a
 * session whose commit it saw reject.
 */
const sessionDoor = (session, { maxBytes, digest: promised }) => {
  let size = 0;
  let isOver = false;
  return {
    async write(chunk) {
      if (isOver) throw sessionOver(SESSION);
      if (!(chunk instanceof Uint8Array)) throw new ArgumentError(`${SESSION}: a chunk is a Uint8Array`);
      size += chunk.length;
      if (size > maxBytes) throw tooLarge(SESSION, size, maxBytes);
      return session.write(chunk);
    },
    async commit(digest) {
      if (isOver) throw sessionOver(SESSION);
      checkDigest(digest, SESSION);
      isOver = true;
      try {
        if (promised !== undefined && digest !== promised) {
          throw new ArgumentError(`${SESSION}: the session was opened for another digest than its commit names`);
        }
        return await session.commit(digest);
      } catch (error) {
        await session.abort().catch(() => {});
        throw error;
      }
    },
    async abort() {
      if (isOver) return undefined;
      isOver = true;
      return session.abort();
    },
  };
};

module.exports = { SESSION, rangeOf, gone, tooLarge, sessionOver, sessionDoor };
