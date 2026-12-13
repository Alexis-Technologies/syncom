'use strict';

// What an S3 blobs store is whoever asks the service: the keys a database's blobs lie under, and an answer's body
// read whole within a bound or handed on as it comes.
//
// The layout (version 1): `<prefix>blobs/<pathKey>/<digest>`. `pathKey(path)` keeps the letters, the digits and `-`
// and writes every other byte of the path's UTF-8 as `_XX`. It is injective and has no `/`, so the keyspace of the
// path `a` (`…/a/`) is never a prefix of the one of `a/b` (`…/a_2Fb/`): a list and a `remove(path)` take their own
// path's alone. No `.` either — a URL folds `.` and `..` segments, and the key a request names is the key it signs.
// The kind comes first (`blobs/`), so one lifecycle rule or one policy names every database's blobs under a prefix.
// A stream whose digest is not known yet is uploaded beside the blobs, never among them: `<prefix>uploads/<pathKey>/
// <session id>` (`uploadsOf`), an object nobody lists as a blob, copied under its digest once the digest is known.
// A blob a reader may fetch with no signature is a copy of its own, a third sibling: `<prefix>public/<pathKey>/
// <digest>` (`publishedOf`) — the one prefix an operator opens to the world — or `…/<digest>.<variant>` for a copy
// that says a type or an encoding (16 hex digits of what it says; publication.js): a dot is in no digest.
//
// `bytesOf(body, limit)`: a body as one Uint8Array, read no further than `limit` — null past it. The length a
// service announces is its word, and what lies under a digest's key need not be a database's. A body is whatever
// the client hands over: a web ReadableStream, an async iterable (a Node.js Readable), or what answers the SDK's
// own `transformToByteArray()` where it is neither. `chunksOver(body, failed)` is the same body as the chunks of a
// stream read: an async iterable whose `return()` lets go of the body even where nothing was read of it — a body is
// a connection held — and whose failure is `failed(error)`.
//
// And the words every module of the store reads the service by, written once: `BINARY`, the type of every object
// (an octet-stream); `isNoSuchKey`, a read or a copy of a key that is not there; `isNotFound`, a HEAD's 404 — which
// has no body to say why, so the status stands where the client gives it no name. No requires.

const BLOBS = 'blobs/';
const UPLOADS = 'uploads/';
const PUBLISHED = 'public/';
const HEX = '0123456789ABCDEF';
const HEX_BASE = 16;
const DASH = 0x2d;
const encoder = new TextEncoder();
const BINARY = 'application/octet-stream';
const NOT_FOUND = 404;

const isNoSuchKey = (error) => error?.name === 'NoSuchKey';
const isNotFound = (error) => error?.name === 'NotFound' || error?.$metadata?.httpStatusCode === NOT_FOUND;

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

/** What the key of every stream on its way into the database at `path` begins with, its digest not known yet. */
const uploadsOf = (prefix, path) => `${prefix}${UPLOADS}${pathKey(path)}/`;

/** What the key of every published copy of a blob of the database at `path` begins with. */
const publishedOf = (prefix, path) => `${prefix}${PUBLISHED}${pathKey(path)}/`;

// A body as a pull of chunks and a way to let go of it, whatever shape the client gave it: `next()` answers a
// chunk, or null where there is no more; `cancel()` tells the body that no more is read.
const readerOf = (body) => {
  if (typeof body.getReader === 'function') {
    const reader = body.getReader();
    return {
      next: async () => {
        const { done, value } = await reader.read();
        return done ? null : value;
      },
      cancel: () => reader.cancel(),
    };
  }
  if (typeof body[Symbol.asyncIterator] === 'function') {
    const iterator = body[Symbol.asyncIterator]();
    return {
      next: async () => {
        const step = await iterator.next();
        return step.done ? null : step.value;
      },
      // A Node.js Readable is destroyed by its iterator's return; one that was never read has `destroy` alone.
      cancel: async () => {
        body.destroy?.();
        await iterator.return?.();
      },
    };
  }
  let isRead = false;
  return {
    next: async () => {
      if (isRead) return null;
      isRead = true;
      return body.transformToByteArray();
    },
    cancel: async () => {},
  };
};

/** `body` as one Uint8Array of at most `limit` bytes — null where it holds more, the rest not read. */
const bytesOf = async (body, limit) => {
  const reader = readerOf(body);
  const parts = [];
  let length = 0;
  for (;;) {
    const chunk = await reader.next();
    if (chunk === null) break;
    length += chunk.length;
    if (length > limit) {
      await reader.cancel().catch(() => {});
      return null;
    }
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

const END = Object.freeze({ done: true, value: undefined });

/**
 * `body` as the chunks of a stream read. A body has ONE iterator, whoever asks for it and however often: the first
 * ask takes the body, and its `return()` lets go of it — asked for and returned without a read too, and again after
 * its end, which does nothing. So a reading can be let go of by whoever holds it, whether or not somebody else read
 * it (src/blobs/stream.js `letGo`). What the body throws on its way is `failed(error)`.
 */
const chunksOver = (body, failed) => {
  let iterator = null;
  const taken = () => {
    const reader = readerOf(body);
    let isOver = false;
    return {
      async next() {
        if (isOver) return END;
        let chunk = null;
        try {
          chunk = await reader.next();
        } catch (error) {
          isOver = true;
          throw failed(error);
        }
        if (chunk !== null) return { done: false, value: chunk };
        isOver = true;
        return END;
      },
      async return() {
        if (!isOver) {
          isOver = true;
          await reader.cancel().catch(() => {});
        }
        return END;
      },
    };
  };
  return {
    [Symbol.asyncIterator]() {
      iterator ??= taken();
      return iterator;
    },
  };
};

/** The chunks of a read of nothing. */
const NO_CHUNKS = Object.freeze({
  [Symbol.asyncIterator]: () => ({ next: async () => END, return: async () => END }),
});

module.exports = {
  BINARY,
  isNoSuchKey,
  isNotFound,
  pathKey,
  keyspaceOf,
  uploadsOf,
  publishedOf,
  bytesOf,
  chunksOver,
  NO_CHUNKS,
};
