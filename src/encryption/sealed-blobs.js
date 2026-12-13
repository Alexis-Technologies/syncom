'use strict';

// A blobs keyspace sealed at rest: what the engine wrapper lays over an engine's own blobs (./at-rest-engine.js) and
// `atRest(store)` over a store of its own. A blob is sealed in SEGMENTS, so that one larger than memory is sealed as
// it is written and opened as it is read, whole or by a range:
//
//   segment 0 ‖ segment 1 ‖ … ‖ the last segment ‖ the blob's key, sealed
//
// Every blob has a key of its own (32 random bytes, AES-256-GCM). A segment is SEGMENT bytes of the blob — the last
// what is left, and a blob of no bytes has one segment of none — encrypted under that key, TAG bytes longer. Its
// nonce is its place in the blob and whether it is the last (seven zero bytes, the index as 32 bits, then 1 for the
// last and 0 for any other: the STREAM construction of Hoang, Reyhanitabar, Rogaway and Vizár), which a key used for
// one blob alone lets it be: a segment moved, repeated, left out or cut off the end does not open. The blob's key
// follows the segments, sealed by the store's cipher at the blob's PLACE — `<n>:<path>/blobs/<digest>`, the cipher's
// additional data — in SEALED_KEY bytes: at the end and not the start, because a stream's digest is known only once
// its last byte went. So a blob moved to another digest, another path or another key opens nothing, and
// `sealedLength(n)` is how long a blob of `n` bytes is at rest, the same for every blob of that length.
//
// The digest stays a name, in the clear. What the place does not bind is the version (src/encryption/CLAUDE.md).
// A blob that does not open — another key, never sealed, cut, moved — is ALX_ERR_DECRYPT_FAILED `key`: bytes carry no
// mark to tell plain from sealed.
//
// The keyspace is sealed member by member. The whole ones seal and open a blob in hand. Where the keyspace under it
// streams, so does this one: a session seals a segment once the next byte shows it is not the last, and the commit
// seals the last and lays the key after it; a read asks for the size, reads the key off the end, and then reads the
// segments its range lies in and no others — three asks of the keyspace under it. It is its own door, as an
// engine's keyspace is: nothing above it need be one.
// Requires blobs/door.js, blobs/bounds.js, errors.js only.

const { checkDigest, checkBlobBytes } = require('../blobs/door.js');
const { rangeOf, tooLarge, sessionOver } = require('../blobs/bounds.js');
const { SyncomError, ArgumentError } = require('../errors.js');

const SEGMENT = 1024 * 1024;
const TAG = 16;
const SEALED_SEGMENT = SEGMENT + TAG;
const KEY_BYTES = 32;
// A key of 32 bytes as the cipher seals bytes: a 12-byte iv, the key, a 16-byte tag.
const SEALED_KEY = 60;
const NONCE_BYTES = 12;
const INDEX_AT = 7;
const LAST_AT = 11;
const EMPTY = new Uint8Array(0);
const SESSION = 'blobs.write()';
const subtle = () => globalThis.crypto.subtle;

/** How many segments a blob of `length` bytes is sealed in: one at least. */
const segmentsOf = (length) => Math.max(1, Math.ceil(length / SEGMENT));

/** How many bytes a blob of `length` bytes is at rest. */
const sealedLength = (length) => length + segmentsOf(length) * TAG + SEALED_KEY;

/** How many bytes a blob that is `stored` bytes at rest holds, or -1 where no sealed blob is that long. */
const plainLength = (stored) => {
  const body = stored - SEALED_KEY;
  const length = body - Math.ceil(body / SEALED_SEGMENT) * TAG;
  return length >= 0 && sealedLength(length) === stored ? length : -1;
};

// The largest blob whose sealed bytes fit in `stored`.
const plainWithin = (stored) => {
  const body = stored - SEALED_KEY;
  return Math.max(0, body - Math.ceil(body / SEALED_SEGMENT) * TAG);
};

const failed = (where, cause) =>
  new SyncomError(`${where}: cannot be decrypted (the wrong key, or a torn file)`, {
    code: 'ALX_ERR_DECRYPT_FAILED',
    path: where,
    reason: 'key',
    cause,
  });

const nonceOf = (index, isLast) => {
  const nonce = new Uint8Array(NONCE_BYTES);
  new DataView(nonce.buffer).setUint32(INDEX_AT, index);
  nonce[LAST_AT] = isLast ? 1 : 0;
  return nonce;
};

const keyOf = (raw) => subtle().importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);

const sealSegment = async (key, index, isLast, bytes) =>
  new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv: nonceOf(index, isLast) }, key, bytes));

const openSegment = async (key, index, isLast, sealed, where) => {
  try {
    return new Uint8Array(await subtle().decrypt({ name: 'AES-GCM', iv: nonceOf(index, isLast) }, key, sealed));
  } catch (error) {
    throw failed(where, error);
  }
};

// The chunks of a read laid together.
const joined = async (chunks, length) => {
  const bytes = new Uint8Array(length);
  let at = 0;
  for await (const chunk of chunks) {
    if (at + chunk.length > length) return null;
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return at === length ? bytes : null;
};

// The bytes `[start, end)` of a sealed blob of `size` bytes, read from the keyspace a segment at a time: only the
// segments the range lies in are asked for, each opened by its place in the blob and cut to the range.
const opened = async function* opened(blobs, digest, where, key, { start, end, size }) {
  if (end <= start) return;
  const count = segmentsOf(size);
  const last = Math.ceil(end / SEGMENT) - 1;
  let index = Math.floor(start / SEGMENT);
  const from = index * SEALED_SEGMENT;
  const to = Math.min((last + 1) * SEALED_SEGMENT, sealedLength(size) - SEALED_KEY);
  const reading = await blobs.read(digest, { start: from, end: to });
  if (reading === null) throw failed(where);
  // The keyspace's chunks are its own: laid into sealed segments, each opened when it is whole.
  let sealed = new Uint8Array(Math.min(SEALED_SEGMENT, to - from));
  let filled = 0;
  let left = to - from;
  for await (const chunk of reading.chunks) {
    for (let at = 0; at < chunk.length;) {
      const take = Math.min(sealed.length - filled, chunk.length - at);
      // More than the range asked for: not this blob's bytes.
      if (take === 0) throw failed(where);
      sealed.set(chunk.subarray(at, at + take), filled);
      filled += take;
      at += take;
      if (filled < sealed.length) continue;
      const plain = await openSegment(key, index, index === count - 1, sealed, where);
      const base = index * SEGMENT;
      const cut = plain.subarray(Math.max(start - base, 0), Math.min(end - base, plain.length));
      if (cut.length > 0) yield cut;
      left -= sealed.length;
      index++;
      filled = 0;
      sealed = new Uint8Array(Math.min(SEALED_SEGMENT, left));
    }
  }
  // Fewer than the range asked for: cut short on its way, or under the reader.
  if (left > 0) throw failed(where);
};

// A session of the sealed keyspace over one of the keyspace under it: a segment is sealed once the next byte shows
// that it is not the last, the last at the commit, and the key laid after it. `length` is how long the blob was said
// to be, where it was: the segment's buffer is that long then, a segment at most — and a segment once that proved
// short — so a blob of a few bytes is sealed in a few bytes.
const sealedSession = async (session, sealKey, placeOf, maxBytes, length = SEGMENT) => {
  const raw = globalThis.crypto.getRandomValues(new Uint8Array(KEY_BYTES));
  const key = await keyOf(raw);
  let segment = null;
  let filled = 0;
  let index = 0;
  let size = 0;
  let isOver = false;
  const flush = async (isLast) => {
    const sealed = await sealSegment(key, index++, isLast, segment === null ? EMPTY : segment.subarray(0, filled));
    filled = 0;
    await session.write(sealed);
  };
  return {
    async write(chunk) {
      if (isOver) throw sessionOver(SESSION);
      if (!(chunk instanceof Uint8Array)) throw new ArgumentError(`${SESSION}: a chunk is a Uint8Array`);
      size += chunk.length;
      if (size > maxBytes) throw tooLarge(SESSION, size, maxBytes);
      for (let at = 0; at < chunk.length;) {
        // A full segment and a byte after it: not the last.
        if (filled === SEGMENT) await flush(false);
        if (segment === null) segment = new Uint8Array(Math.min(SEGMENT, length));
        else if (filled === segment.length) {
          const grown = new Uint8Array(SEGMENT);
          grown.set(segment);
          segment = grown;
        }
        const take = Math.min(segment.length - filled, chunk.length - at);
        segment.set(chunk.subarray(at, at + take), filled);
        filled += take;
        at += take;
      }
    },
    async commit(digest) {
      if (isOver) throw sessionOver(SESSION);
      checkDigest(digest, SESSION);
      isOver = true;
      try {
        await flush(true);
        await session.write(await sealKey(placeOf(digest), raw));
      } catch (error) {
        await session.abort().catch(() => {});
        throw error;
      }
      await session.commit(digest);
    },
    async abort() {
      if (isOver) return;
      isOver = true;
      segment = null;
      await session.abort();
    },
  };
};

// The stream members of the sealed keyspace, over a keyspace that has them.
const sealedStreams = (blobs, placeOf, sealKey, openKey) => {
  const maxBytes = plainWithin(blobs.maxBytes);
  // The size of the blob as it lies sealed and as it reads, or null where it is not there.
  const sizesOf = async (digest, label) => {
    const stored = await blobs.size(checkDigest(digest, label));
    if (stored === null) return null;
    const size = plainLength(stored);
    if (size < 0) throw failed(placeOf(digest));
    return { stored, size };
  };
  return {
    maxBytes,
    size: async (digest) => (await sizesOf(digest, 'blobs.size'))?.size ?? null,
    async read(digest, range) {
      const sizes = await sizesOf(digest, 'blobs.read');
      if (sizes === null) return null;
      const { stored, size } = sizes;
      const bounds = rangeOf(range, size, 'blobs.read()');
      const where = placeOf(digest);
      // The blob's key, off the end of it.
      const tail = await blobs.read(digest, { start: stored - SEALED_KEY, end: stored });
      const sealed = tail === null ? null : await joined(tail.chunks, SEALED_KEY);
      if (sealed === null) throw failed(where);
      const key = await keyOf(await openKey(where, sealed));
      return { size, chunks: opened(blobs, digest, where, key, { start: bounds[0], end: bounds[1], size }) };
    },
    async write({ digest, length } = {}) {
      const under = { digest, length: length === undefined ? undefined : sealedLength(length) };
      return sealedSession(await blobs.write(under), sealKey, placeOf, maxBytes, length);
    },
    collect: (options) => blobs.collect(options),
  };
};

/**
 * `blobs` sealed: every blob in segments under a key of its own, the key sealed by `sealKey(place, bytes)` and opened
 * by `openKey(place, bytes)` at `placeOf(digest)`. The stream members where `blobs` has them.
 */
const sealedKeyspace = (blobs, placeOf, sealKey, openKey) => {
  // A blob in hand is sealed by the session that seals a stream, over one that keeps what it is handed, and opened
  // by the read that opens one, over the bytes in hand: one way in and one way out.
  const whole = {
    async get(digest) {
      const stored = await blobs.get(checkDigest(digest, 'blobs.get'));
      if (stored === null) return null;
      const where = placeOf(digest);
      const size = stored instanceof Uint8Array ? plainLength(stored.length) : -1;
      if (size < 0) throw failed(where);
      const key = await keyOf(await openKey(where, stored.subarray(stored.length - SEALED_KEY)));
      const held = { read: async (name, { start, end }) => ({ chunks: [stored.subarray(start, end)] }) };
      return joined(opened(held, digest, where, key, { start: 0, end: size, size }), size);
    },
    has: async (digest) => blobs.has(checkDigest(digest, 'blobs.has')),
    list: () => blobs.list(),
    async put(digest, bytes) {
      checkDigest(digest, 'blobs.put');
      checkBlobBytes(bytes, 'blobs.put');
      const chunks = [];
      const kept = { write: async (chunk) => void chunks.push(chunk), commit: async () => {} };
      const session = await sealedSession(kept, sealKey, placeOf, bytes.length, bytes.length);
      await session.write(bytes);
      await session.commit(digest);
      return blobs.put(digest, await joined(chunks, sealedLength(bytes.length)));
    },
    remove: async (digest) => blobs.remove(checkDigest(digest, 'blobs.remove')),
  };
  if (typeof blobs.write !== 'function') return whole;
  return { ...sealedStreams(blobs, placeOf, sealKey, openKey), ...whole };
};

module.exports = { SEGMENT, SEALED_KEY, sealedLength, plainLength, sealedKeyspace };
