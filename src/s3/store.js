'use strict';

// What an S3 blobs store is whoever asks the service: the keys a database's blobs lie under, and an answer's body
// read whole within a bound.
//
// The layout (version 1): `<prefix>blobs/<pathKey>/<digest>`. `pathKey(path)` keeps the letters, the digits and `-`
// and writes every other byte of the path's UTF-8 as `_XX`. It is injective and has no `/`, so the keyspace of the
// path `a` (`…/a/`) is never a prefix of the one of `a/b` (`…/a_2Fb/`): a list and a `remove(path)` take their own
// path's alone. No `.` either — a URL folds `.` and `..` segments, and the key a request names is the key it signs.
// The kind comes first (`blobs/`), so one lifecycle rule or one policy names every database's blobs under a prefix.
//
// `bytesOf(body, limit)`: a body as one Uint8Array, read no further than `limit` — null past it. The length a
// service announces is its word, and what lies under a digest's key need not be a database's. A body is whatever
// the client hands over: a web ReadableStream, an async iterable (a Node.js Readable), or what answers the SDK's
// own `transformToByteArray()` where it is neither. No requires.

const BLOBS = 'blobs/';
const HEX = '0123456789ABCDEF';
const HEX_BASE = 16;
const DASH = 0x2d;
const encoder = new TextEncoder();

const isPlain = (byte) =>
  (byte >= 0x30 && byte <= 0x39) || (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a) || byte === DASH;

/** A path as one segment of a key: letters, digits and `-` as they are, every other byte of its UTF-8 as `_XX`. */
const pathKey = (path) => {
  const bytes = encoder.encode(path);
  let key = '';
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    key += isPlain(byte) ? String.fromCharCode(byte) : `_${HEX[Math.floor(byte / HEX_BASE)]}${HEX[byte % HEX_BASE]}`;
  }
  return key;
};

/** What every key of the database at `path` begins with, under `prefix`. */
const keyspaceOf = (prefix, path) => `${prefix}${BLOBS}${pathKey(path)}/`;

// The chunks of a body, whatever shape the client gave it; left early, the rest is not read.
const chunksOf = async function* (body) {
  if (typeof body.getReader === 'function') {
    const reader = body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        yield value;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
  if (typeof body[Symbol.asyncIterator] === 'function') {
    yield* body;
    return;
  }
  yield await body.transformToByteArray();
};

/** `body` as one Uint8Array of at most `limit` bytes — null where it holds more. */
const bytesOf = async (body, limit) => {
  const parts = [];
  let length = 0;
  for await (const chunk of chunksOf(body)) {
    length += chunk.length;
    if (length > limit) return null;
    parts.push(chunk);
  }
  const bytes = new Uint8Array(length);
  let at = 0;
  for (let i = 0; i < parts.length; i++) {
    bytes.set(parts[i], at);
    at += parts[i].length;
  }
  return bytes;
};

module.exports = { pathKey, keyspaceOf, bytesOf };
