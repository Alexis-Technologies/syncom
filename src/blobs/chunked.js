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
// The keyspace is its own door: every key a digest, every chunk a Uint8Array, a whole blob within the cap.
// Requires door.js, stream.js, random.js and errors.js only.

const { isDigest, checkDigest, checkBlobBytes, MAX_STORED_BYTES } = require('./door.js');
const { rangeOf, tooLarge, sessionOver } = require('./stream.js');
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

// A blob whose head names a part that is not there: taken away while it was read.
const gone = (digest) =>
  new SyncomError(`The blob ${digest} was removed while it was read`, { code: 'ALX_ERR_BLOB_NOT_FOUND', digest });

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

// A session: parts under an id no head names, until the commit lays one.
const sessionOf = (medium, maxBytes) => {
  const { partSize } = medium;
  const id = newId();
  const started = Date.now();
  let isOver = false;
  let part = null;
  let filled = 0;
  let count = 0;
  let size = 0;
  const flush = async () => {
    const bytes = filled === partSize ? part : part.slice(0, filled);
    part = null;
    filled = 0;
    await medium.putPart(id, count++, bytes);
  };
  const drop = async () => {
    isOver = true;
    part = null;
    if (count > 0) await medium.removeParts(id);
  };
  return {
    async write(chunk) {
      if (isOver) throw sessionOver('blobs.write().write()');
      if (!(chunk instanceof Uint8Array)) throw new ArgumentError('blobs.write().write(): a chunk is a Uint8Array');
      size += chunk.length;
      if (size > maxBytes) throw tooLarge('blobs.write().write()', size, maxBytes);
      for (let at = 0; at < chunk.length;) {
        // A whole part of the chunk goes as it is, past the buffer: one copy, the medium's own.
        if (filled === 0 && chunk.length - at >= partSize) {
          await medium.putPart(id, count++, chunk.slice(at, at + partSize));
          at += partSize;
          continue;
        }
        part ??= new Uint8Array(partSize);
        const take = Math.min(partSize - filled, chunk.length - at);
        part.set(chunk.subarray(at, at + take), filled);
        filled += take;
        at += take;
        if (filled === partSize) await flush();
      }
    },
    async commit(digest) {
      if (isOver) throw sessionOver('blobs.write().commit()');
      checkDigest(digest, 'blobs.write().commit()');
      const age = Date.now() - started;
      if (age > COMMIT_WITHIN) {
        await drop();
        const hours = Math.round(age / HOUR);
        const message = `A blob's write session may commit for ${COMMIT_WITHIN / HOUR} hours; this one began ${hours} hours ago`;
        throw new SyncomError(message, { code: 'ALX_ERR_BLOB_SESSION_EXPIRED', age, max: COMMIT_WITHIN });
      }
      if (filled > 0) await flush();
      isOver = true;
      // The first commit of a digest wins: the same bytes are the same blob, and these parts are no one's.
      if (!(await medium.putHead(digest, { id, size, count })) && count > 0) await medium.removeParts(id);
    },
    async abort() {
      if (!isOver) await drop();
    },
  };
};

// The parts no head names that are older than a session may be: taken away, and how many ids they were.
const collected = async (medium, olderThan) => {
  if (typeof olderThan !== 'number' || !(olderThan >= 0)) {
    throw new ArgumentError('blobs.collect(): olderThan is a number of milliseconds, 0 or more');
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
  const write = async () => sessionOf(medium, maxBytes);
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
      // The same bytes again are the same blob.
      if ((await medium.head(digest)) !== null) return;
      const session = await write();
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
      const [start, end] = rangeOf(range, head.size, 'blobs.read()');
      return { size: head.size, chunks: partsOf(medium, digest, head, start, end) };
    },
    write,
    collect: async ({ olderThan = COLLECT_AFTER } = {}) => collected(medium, olderThan),
  });
};

module.exports = { COMMIT_WITHIN, COLLECT_AFTER, DEFAULT_MAX_BYTES, chunkedBlobs };
