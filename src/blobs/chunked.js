'use strict';

// chunkedBlobs(medium, { maxBytes }): a blobs keyspace that streams (./stream.js), over a medium that keeps a HEAD a
// blob and its bytes in PARTS. What an engine's own store is — memory, IndexedDB, SQLite, MongoDB — so that the
// sessions, the ranges and the collecting of what nobody finished are written once, and an engine brings only
// where a head and a part lie. The medium, nine members:
//   partSize                 the bytes of a part (every part of a blob but its last);
//   head(digest)             → `{ id, size, count }` or null;
//   heads()                  → every `[digest, id]`, in any order;
//   putHead(digest, head)    → true where it laid the head, false where one was there — the one step that must be
//                              whole in the medium: a head is laid or not, never over another;
//   removeHead(digest)       → the head it took, or null;
//   part(id, n)              → the part's bytes, the caller's own, or null;
//   putPart(id, n, bytes)    the bytes are the medium's from here on;
//   removeParts(id)          every part of `id`;
//   partIds()                → every id that has a part.
// A blob's parts lie under an ID OF THEIR OWN, never under the digest: a session writes parts no head names, so
// nothing of it is seen, and the commit is one head laid — the first commit of a digest wins and the other's parts
// are taken away. `remove` takes the head, then the parts; whatever a step cut short leaves is parts no head names.
// An id is `<its time, base 36>-<random>`, and time is what keeps a commit and `collect` apart without a lock, in
// one process or in several: a session may commit for COMMIT_WITHIN (12 hours) from its start, and `collect` takes
// parts no head names only once they are older than that — a day by default, never less than those 12 hours.
// The keyspace is its own door: every key a digest, a whole blob within the cap, and over every session the door of
// sessions (./bounds.js `sessionDoor`) — the session below checks nothing itself.
// Requires door.js, bounds.js, random.js and errors.js only.

const { isDigest, checkDigest, checkBlobBytes, MAX_STORED_BYTES } = require('./door.js');
const { SESSION, rangeOf, gone, tooLarge, sessionDoor } = require('./bounds.js');
const { randomText } = require('../random.js');
const { SyncomError, ArgumentError } = require('../errors.js');

const HOUR = 3600 * 1000;
// How long a session may commit, and how old parts no head names are before `collect` takes them, by default.
const COMMIT_WITHIN = 12 * HOUR;
const COLLECT_AFTER = 24 * HOUR;
// What one blob may be through a session, where the engine says nothing else.
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024 * 1024;

const newId = () => `${Date.now().toString(36)}-${randomText(10)}`;
// A time in base 36 is eight characters until 2059, nine after.
const ID = /^([0-9a-z]{8,9})-[0-9a-z]{10}$/;
// When an id was made, or NaN for what is no id of this module's.
const timeOf = (id) => {
  const match = typeof id === 'string' ? ID.exec(id) : null;
  return match === null ? NaN : Number.parseInt(match[1], 36);
};

// The parts of `[start, end)` of a blob, each cut to the range.
const partsOf = async function* partsOf(medium, digest, head, start, end) {
  const { partSize } = medium;
  for (let index = Math.floor(start / partSize), at = index * partSize; at < end; index++, at += partSize) {
    const part = await medium.part(head.id, index);
    if (part === null) throw gone(digest);
    const from = Math.max(start - at, 0);
    const to = Math.min(end - at, part.length);
    yield from === 0 && to === part.length ? part : part.subarray(from, to);
  }
};

// A session: parts under an id no head names, until the commit lays one. Asked through the door of sessions
// (./bounds.js), which spares it every check — and which aborts it where its commit fails.
// `length` is how long the blob was said to be, where it was: a hint — the buffer of a part is no longer than what
// is still to come by it, and grows to a part where the stream runs on. A part's buffer whole for every session was
// a mebibyte (four over MongoDB) allocated for a blob of a kilobyte: 2.5 GiB of buffers between two collections for
// 5000 small puts (measured).
const sessionOf = (medium, length = Infinity) => {
  const { partSize } = medium;
  const id = newId();
  const started = Date.now();
  let part = null;
  let filled = 0;
  let count = 0;
  let size = 0;
  // A buffer for the part that begins now, and one of a whole part where the stream outran what was said.
  const roomFor = () => {
    const left = length - count * partSize;
    return new Uint8Array(left > 0 && left < partSize ? left : partSize);
  };
  const grown = () => {
    const whole = new Uint8Array(partSize);
    whole.set(part.subarray(0, filled));
    return whole;
  };
  // Whether a head may name these parts: they are the session's to take away only while none can.
  let isNamed = false;
  const flush = async () => {
    const bytes = filled === part.length ? part : part.slice(0, filled);
    part = null;
    filled = 0;
    await medium.putPart(id, count++, bytes);
  };
  // Whether the head of `digest` names this session's parts, or undefined where the medium cannot say.
  const names = async (digest) => {
    try {
      return (await medium.head(digest))?.id === id;
    } catch {
      return undefined;
    }
  };
  return {
    async write(chunk) {
      size += chunk.length;
      for (let at = 0; at < chunk.length;) {
        // A whole part of the chunk goes as it is, past the buffer: one copy, the medium's own.
        if (filled === 0 && chunk.length - at >= partSize) {
          await medium.putPart(id, count++, chunk.slice(at, at + partSize));
          at += partSize;
          continue;
        }
        part ??= roomFor();
        if (filled === part.length) part = grown();
        const take = Math.min(part.length - filled, chunk.length - at);
        part.set(chunk.subarray(at, at + take), filled);
        filled += take;
        at += take;
        if (filled === partSize) await flush();
      }
    },
    async commit(digest) {
      const age = Date.now() - started;
      if (age > COMMIT_WITHIN) {
        throw new SyncomError(`${SESSION}: a session commits within 12 hours of its start`, {
          code: 'ALX_ERR_BLOB_SESSION_EXPIRED',
          age,
          max: COMMIT_WITHIN,
        });
      }
      if (filled > 0) await flush();
      let isLaid = false;
      isNamed = true;
      try {
        isLaid = await medium.putHead(digest, { id, size, count });
      } catch (error) {
        // A write may land and its answer be lost. The medium is asked: a head that names these parts is a commit
        // that stands; none, or another's, and the parts go with the abort that follows; where the medium cannot
        // say they stay — a head over no parts is a blob that reads as gone, parts no head names are `collect`'s.
        const isOwn = await names(digest);
        if (isOwn === true) return;
        isNamed = isOwn === undefined;
        throw error;
      }
      // The first commit of a digest wins: the same bytes are the same blob, and these parts are no one's.
      if (!isLaid && count > 0) await medium.removeParts(id);
    },
    async abort() {
      part = null;
      if (!isNamed && count > 0) await medium.removeParts(id);
    },
  };
};

// The parts no head names that are older than a session may be: taken away, and how many ids they were.
const collected = async (medium, olderThan) => {
  if (typeof olderThan !== 'number' || !(olderThan >= 0)) {
    throw new ArgumentError('blobs.collect(): olderThan is milliseconds, 0 or more');
  }
  // Never under the time a session may still commit in: its parts would go from under its head.
  const before = Date.now() - Math.max(olderThan, COMMIT_WITHIN);
  const ids = await medium.partIds();
  const heads = await medium.heads();
  const named = new Set();
  for (let i = 0; i < heads.length; i++) named.add(heads[i][1]);
  let taken = 0;
  for (let i = 0; i < ids.length; i++) {
    // What is no id of this module's has no time to be judged by: left where it is.
    if (named.has(ids[i]) || !(timeOf(ids[i]) < before)) continue;
    await medium.removeParts(ids[i]);
    taken++;
  }
  return taken;
};

const chunkedBlobs = (medium, { maxBytes = DEFAULT_MAX_BYTES } = {}) => {
  const write = async (options) => {
    const length = Number.isSafeInteger(options?.length) && options.length >= 0 ? options.length : Infinity;
    return sessionDoor(sessionOf(medium, length), { maxBytes, digest: options?.digest });
  };
  return Object.freeze({
    maxBytes,
    async get(digest) {
      const head = await medium.head(checkDigest(digest, 'blobs.get'));
      if (head === null) return null;
      if (head.size > MAX_STORED_BYTES) throw tooLarge('blobs.get', head.size, MAX_STORED_BYTES);
      const bytes = new Uint8Array(head.size);
      for (let index = 0, at = 0; index < head.count; index++) {
        const part = await medium.part(head.id, index);
        // Taken away while it was read: not there.
        if (part === null) return null;
        bytes.set(part, at);
        at += part.length;
      }
      return bytes;
    },
    has: async (digest) => (await medium.head(checkDigest(digest, 'blobs.has'))) !== null,
    async list() {
      const heads = await medium.heads();
      const digests = [];
      for (let i = 0; i < heads.length; i++) {
        if (isDigest(heads[i][0])) digests.push(heads[i][0]);
      }
      digests.sort();
      return digests;
    },
    async put(digest, bytes) {
      checkDigest(digest, 'blobs.put');
      checkBlobBytes(bytes, 'blobs.put', MAX_STORED_BYTES);
      // The same bytes again are the same blob — asked of the medium FIRST only where the blob is several parts: a
      // blob of one is laid and its head decides (the first commit of a digest wins, the loser's part goes), which
      // is a lookup fewer for every small put, a round trip over a database.
      if (bytes.length > medium.partSize && (await medium.head(digest)) !== null) return;
      const session = await write({ length: bytes.length });
      await session.write(bytes);
      await session.commit(digest);
    },
    async remove(digest) {
      const head = await medium.removeHead(checkDigest(digest, 'blobs.remove'));
      if (head !== null && head.count > 0) await medium.removeParts(head.id);
    },
    size: async (digest) => (await medium.head(checkDigest(digest, 'blobs.size')))?.size ?? null,
    async read(digest, range) {
      const head = await medium.head(checkDigest(digest, 'blobs.read'));
      if (head === null) return null;
      const bounds = rangeOf(range, head.size, 'blobs.read()');
      return { size: head.size, chunks: partsOf(medium, digest, head, bounds[0], bounds[1]) };
    },
    write,
    collect: async ({ olderThan = COLLECT_AFTER } = {}) => collected(medium, olderThan),
  });
};

module.exports = { COMMIT_WITHIN, COLLECT_AFTER, DEFAULT_MAX_BYTES, chunkedBlobs };
