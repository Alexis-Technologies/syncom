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
// follows the segments, sealed by the store's cipher at the blob's PLACE AND LENGTH —
// `<n>:<path>/blobs/<digest>#<bytes at rest>`, the cipher's additional data — in SEALED_KEY bytes: at the end and not
// the start, because a stream's digest and its length are known only once its last byte went. So a blob moved to
// another digest, another path or another key opens nothing, and neither does one CUT to another length a sealed
// blob may have: a read tells a size and opens a range without reading the last segment, and with the place alone a
// blob cut to its first segments told the shorter size, and one cut to `16 bytes ‖ its own key` read as a blob of no
// bytes. `sealedLength(n)` is how long a blob of `n` bytes is at rest, the same for every blob of that length.
//
// The digest stays a name, in the clear. What the place does not bind is the version (src/encryption/CLAUDE.md).
// A blob that does not open is ALX_ERR_DECRYPT_FAILED with `digest` and a `reason`: `key` — the key does not open
// here: another key, a blob never sealed, moved or cut (bytes carry no mark to tell plain from sealed); `segment` —
// the key opened and segment `segment` does not: its bytes were changed, or it stands where another did; `short` and
// `long` — the keyspace under it answered fewer bytes than the range asked of it, or more. A blob that went between
// two asks is no failure to decrypt: ALX_ERR_BLOB_NOT_FOUND (`gone`, blobs/bounds.js), as in every keyspace.
//
// The keyspace is sealed member by member. The whole ones seal and open a blob in hand. Where the keyspace under it
// streams, so does this one: a session seals a segment once the next byte shows it is not the last, and the commit
// seals the last and lays the key after it. A read is TWO asks of the keyspace under it, and one where the range
// lies in the blob's last segment (every blob of a segment, read whole): the segments the range lies in and
// SEALED_KEY bytes after them — the answer says how long the blob is at rest, and where the range reaches the blob's
// end those bytes ARE its key — then the key off the end, where the first did not bring it. `size()` is one ask and
// opens nothing: the length at rest as the keyspace tells it; what a `read` and a `get` tell is held to the key. It
// is its own door, as an engine's keyspace is: nothing above it need be one.
// Requires blobs/door.js, blobs/bounds.js, errors.js only.

const { checkDigest, checkBlobBytes } = require('../blobs/door.js');
const { rangeOf, gone, sessionDoor } = require('../blobs/bounds.js');
const { SyncomError } = require('../errors.js');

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
const OVER = { done: true, value: undefined };
// Why a sealed blob does not open, by the `reason` its error carries.
const WHY = {
  key: 'the wrong key, or a torn file',
  segment: 'a segment of it was changed',
  short: 'its store answered fewer bytes than were asked for',
  long: 'its store answered more bytes than were asked for',
};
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

// `blob` is `{ where, digest }`: the place a blob is sealed at and its name.
const failed = (blob, reason, fields) =>
  new SyncomError(`${blob.where}: cannot be decrypted (${WHY[reason]})`, {
    code: 'ALX_ERR_DECRYPT_FAILED',
    path: blob.where,
    digest: blob.digest,
    reason,
    ...fields,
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

const openSegment = async (key, index, isLast, sealed, blob) => {
  try {
    return new Uint8Array(await subtle().decrypt({ name: 'AES-GCM', iv: nonceOf(index, isLast) }, key, sealed));
  } catch (cause) {
    throw failed(blob, 'segment', { segment: index, cause });
  }
};

// What a blob's key is sealed at: its place, and how long the blob is at rest.
const keyPlace = (where, stored) => `${where}#${stored}`;

// The blob's key, opened at its place and length.
const openedKey = async (openKey, blob, stored, sealed) => {
  let raw = null;
  try {
    raw = await openKey(keyPlace(blob.where, stored), sealed);
  } catch (cause) {
    throw failed(blob, 'key', { cause });
  }
  return keyOf(raw);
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

// The sealed bytes of a reading, taken by the length asked for: the keyspace's chunks are its own.
const sourceOf = (chunks) => {
  const iterator = chunks[Symbol.asyncIterator]();
  let chunk = EMPTY;
  let at = 0;
  let isDone = false;
  const letGo = async () => {
    isDone = true;
    try {
      await iterator.return?.();
    } catch {
      // Nothing is held: the iterator is over, or its source is.
    }
  };
  // `length` bytes in a buffer of their own — or as many as the reading had left.
  const take = async (length) => {
    const bytes = new Uint8Array(length);
    let filled = 0;
    while (filled < length) {
      if (at === chunk.length) {
        const step = isDone ? OVER : await iterator.next();
        if (step.done) {
          isDone = true;
          break;
        }
        chunk = step.value;
        at = 0;
        continue;
      }
      const count = Math.min(length - filled, chunk.length - at);
      bytes.set(chunk.subarray(at, at + count), filled);
      filled += count;
      at += count;
    }
    return filled === length ? bytes : bytes.subarray(0, filled);
  };
  // Whether the reading ends within `most` more bytes. Read to its end where it does — a body that ended is a
  // connection given back, one let go of a connection closed — and let go of where it does not.
  const ends = async (most) => {
    let seen = chunk.length - at;
    at = chunk.length;
    while (!isDone && seen <= most) {
      const step = await iterator.next();
      if (step.done) isDone = true;
      else seen += step.value.length;
    }
    if (isDone) return seen <= most;
    await letGo();
    return false;
  };
  return { take, ends, letGo };
};

// `length` sealed bytes off a reading, or the failure of one that had fewer.
const exactly = async (source, length, blob) => {
  const bytes = await source.take(length);
  if (bytes.length < length) throw failed(blob, 'short');
  return bytes;
};

// A reading that holds nothing open: the bytes in hand, where there are any.
const once = async function* once(bytes) {
  if (bytes.length > 0) yield bytes;
};

// The plain bytes `[start, end)` of a sealed blob of `size` bytes out of `source` — `sealedBytes` of it, the sealed
// segments from `first` on: a segment taken whole, opened by its place in the blob and cut to the range. An iterator
// and no generator: its reading is OPEN by the time it is handed out, and a generator let go of before its first
// chunk runs nothing — the reading under it would stay open (a connection, over a bucket).
const openedChunks = (source, key, blob, { start, end, size, first, sealedBytes }) => {
  const count = segmentsOf(size);
  let index = first;
  let left = sealedBytes;
  let isOver = false;
  const next = async () => {
    try {
      while (!isOver) {
        if (left === 0) {
          isOver = true;
          // What follows the segments is the bytes asked for after them, and no more.
          if (!(await source.ends(SEALED_KEY))) throw failed(blob, 'long');
          break;
        }
        const length = Math.min(SEALED_SEGMENT, left);
        const sealed = await exactly(source, length, blob);
        const plain = await openSegment(key, index, index === count - 1, sealed, blob);
        const base = index * SEGMENT;
        left -= length;
        index++;
        const cut = plain.subarray(Math.max(start - base, 0), Math.min(end - base, plain.length));
        if (cut.length > 0) return { done: false, value: cut };
      }
      return OVER;
    } catch (error) {
      isOver = true;
      await source.letGo();
      throw error;
    }
  };
  return {
    [Symbol.asyncIterator]() {
      return this;
    },
    next,
    async return() {
      if (!isOver) {
        isOver = true;
        await source.letGo();
      }
      return OVER;
    },
  };
};

// A session of the sealed keyspace over one of the keyspace under it: a segment is sealed once the next byte shows
// that it is not the last, the last at the commit, and the key laid after it. `length` is how long the blob was said
// to be, where it was: the segment's buffer is that long then, a segment at most — and a segment once that proved
// short — so a blob of a few bytes is sealed in a few bytes. Asked through the door of sessions (blobs/bounds.js),
// which checks what it is handed and aborts it where its commit fails.
const sealedSession = async (session, sealKey, placeOf, length = SEGMENT) => {
  const raw = globalThis.crypto.getRandomValues(new Uint8Array(KEY_BYTES));
  const key = await keyOf(raw);
  let segment = null;
  let filled = 0;
  let index = 0;
  // The blob's bytes so far: what its length at rest is worked out from, at the commit.
  let total = 0;
  const flush = async (isLast) => {
    const sealed = await sealSegment(key, index++, isLast, segment === null ? EMPTY : segment.subarray(0, filled));
    filled = 0;
    await session.write(sealed);
  };
  return {
    async write(chunk) {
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
        total += take;
      }
    },
    async commit(digest) {
      await flush(true);
      await session.write(await sealKey(keyPlace(placeOf(digest), sealedLength(total)), raw));
      await session.commit(digest);
    },
    async abort() {
      segment = null;
      await session.abort();
    },
  };
};

// The stream members of the sealed keyspace, over a keyspace that has them.
const sealedStreams = (blobs, placeOf, sealKey, openKey) => {
  const maxBytes = plainWithin(blobs.maxBytes);
  // The blob's key by an ask of its own: off the end of a blob `stored` bytes at rest.
  const keyAsked = async (blob, stored) => {
    const tail = await blobs.read(blob.digest, { start: stored - SEALED_KEY, end: stored });
    // It was there an ask ago: taken away under the reader, as in any keyspace.
    if (tail === null) throw gone(blob.digest);
    const source = sourceOf(tail.chunks);
    try {
      const sealed = await exactly(source, SEALED_KEY, blob);
      if (!(await source.ends(0))) throw failed(blob, 'long');
      return await openedKey(openKey, blob, stored, sealed);
    } catch (error) {
      await source.letGo();
      throw error;
    }
  };
  // The reading of `range` out of `source`, the sealed bytes from segment `first` on of a blob `stored` bytes at rest
  // — none of them where the range asked for no byte (`isAsked` false).
  const readingOf = async (source, blob, range, { first, stored, isAsked }) => {
    const size = plainLength(stored);
    if (size < 0) throw failed(blob, 'key');
    const bounds = rangeOf(range, size, 'blobs.read()');
    const start = bounds[0];
    const end = bounds[1];
    const body = stored - SEALED_KEY;
    const from = first * SEALED_SEGMENT;
    const last = segmentsOf(size) - 1;
    // A blob of no bytes is its one segment of none, opened like any other by a read that asked for bytes.
    const isNone = size === 0 && first === 0 && isAsked;
    if (end <= start && !isNone) {
      // No byte asked for: the key alone, which is what holds the size told to the blob.
      await source.letGo();
      await keyAsked(blob, stored);
      return { size, chunks: once(EMPTY) };
    }
    if (first === last) {
      // The range lies in the last segment, and the key came after it: the one ask.
      const sealed = await exactly(source, body - from, blob);
      const trailer = await source.take(SEALED_KEY);
      const isWhole = trailer.length === SEALED_KEY;
      if (isWhole && !(await source.ends(0))) throw failed(blob, 'long');
      const key = isWhole ? await openedKey(openKey, blob, stored, trailer) : await keyAsked(blob, stored);
      const plain = await openSegment(key, last, true, sealed, blob);
      const base = last * SEGMENT;
      return { size, chunks: once(plain.subarray(Math.max(start - base, 0), Math.min(end - base, plain.length))) };
    }
    const key = await keyAsked(blob, stored);
    const sealedBytes = Math.min(Math.ceil(end / SEGMENT) * SEALED_SEGMENT, body) - from;
    return { size, chunks: openedChunks(source, key, blob, { start, end, size, first, sealedBytes }) };
  };
  return {
    maxBytes,
    // The length at rest as the keyspace tells it, opened by nothing: a `read` holds what it tells to the key.
    async size(digest) {
      const stored = await blobs.size(checkDigest(digest, 'blobs.size'));
      if (stored === null) return null;
      const size = plainLength(stored);
      if (size < 0) throw failed({ where: placeOf(digest), digest }, 'key');
      return size;
    },
    async read(digest, range) {
      checkDigest(digest, 'blobs.read');
      // The range as it was asked, before the size is known: it says which sealed bytes are asked for first — the
      // segments it lies in and SEALED_KEY bytes after them, none of either where it asks for no byte.
      const asked = rangeOf(range, Number.MAX_SAFE_INTEGER, 'blobs.read()');
      const first = Math.floor(asked[0] / SEGMENT);
      const from = Math.min(first * SEALED_SEGMENT, Number.MAX_SAFE_INTEGER);
      const isAsked = asked[1] > asked[0];
      const until = isAsked ? Math.ceil(asked[1] / SEGMENT) * SEALED_SEGMENT + SEALED_KEY : from;
      const end = Number.isSafeInteger(until) ? until : undefined;
      const reading = await blobs.read(digest, { start: from, end });
      if (reading === null) return null;
      const source = sourceOf(reading.chunks);
      const blob = { where: placeOf(digest), digest };
      try {
        return await readingOf(source, blob, range, { first, stored: reading.size, isAsked });
      } catch (error) {
        await source.letGo();
        throw error;
      }
    },
    async write({ digest, length } = {}) {
      const under = { digest, length: length === undefined ? undefined : sealedLength(length) };
      const session = await sealedSession(await blobs.write(under), sealKey, placeOf, length);
      return sessionDoor(session, { maxBytes, digest });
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
  // segment by segment out of the bytes in hand, every one of them — the one of a blob of no bytes too.
  const whole = {
    async get(digest) {
      const stored = await blobs.get(checkDigest(digest, 'blobs.get'));
      if (stored === null) return null;
      const blob = { where: placeOf(digest), digest };
      const size = stored instanceof Uint8Array ? plainLength(stored.length) : -1;
      if (size < 0) throw failed(blob, 'key');
      const body = stored.length - SEALED_KEY;
      const key = await openedKey(openKey, blob, stored.length, stored.subarray(body));
      const bytes = new Uint8Array(size);
      const last = segmentsOf(size) - 1;
      for (let index = 0; index <= last; index++) {
        const at = index * SEALED_SEGMENT;
        const sealed = stored.subarray(at, Math.min(at + SEALED_SEGMENT, body));
        bytes.set(await openSegment(key, index, index === last, sealed, blob), index * SEGMENT);
      }
      return bytes;
    },
    has: async (digest) => blobs.has(checkDigest(digest, 'blobs.has')),
    list: () => blobs.list(),
    async put(digest, bytes) {
      checkDigest(digest, 'blobs.put');
      checkBlobBytes(bytes, 'blobs.put');
      const chunks = [];
      const kept = { write: async (chunk) => void chunks.push(chunk), commit: async () => {} };
      const session = await sealedSession(kept, sealKey, placeOf, bytes.length);
      await session.write(bytes);
      await session.commit(digest);
      return blobs.put(digest, await joined(chunks, sealedLength(bytes.length)));
    },
    remove: async (digest) => blobs.remove(checkDigest(digest, 'blobs.remove')),
  };
  // Many at once where the keyspace under it has a way: a digest is a name, in the clear.
  if (typeof blobs.removeMany === 'function') {
    whole.removeMany = async (digests) => {
      for (let i = 0; i < digests.length; i++) checkDigest(digests[i], 'blobs.removeMany');
      return blobs.removeMany(digests);
    };
  }
  if (typeof blobs.write !== 'function') return whole;
  return { ...sealedStreams(blobs, placeOf, sealKey, openKey), ...whole };
};

module.exports = { SEGMENT, SEALED_KEY, sealedLength, plainLength, sealedKeyspace };
