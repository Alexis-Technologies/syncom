'use strict';

// keep(blobs, chunks, { digest, length }): a stream of bytes into a blobs keyspace, kept only if it is what it was
// said to be. The one writer of a stream whose bytes ENTER a node — a host taking a peer's upload, a node fetching
// from a peer, a local put of a stream (a copy between engines moves what a node holds already, and hashes it on
// its own way: src/engines/copy.js) — so that the check is one: the bytes are counted and
// hashed as they go by (src/crypto/hasher.js; a store never hashes — under the at-rest wrapper it sees ciphertext),
// written into a session of the keyspace (./stream.js) and committed under their digest when the count and the
// hash say so. Whatever else happens, the session is aborted: nothing of a stream that was not kept is left.
// It answers what happened and never throws for it, because the answers part ways at every caller — a peer whose
// bytes are wrong is refused for good, one whose stream broke is asked again:
//   kept      committed under `digest` (the one given, or the one the bytes have), `size` bytes;
//   short     the stream ended before `length` bytes;
//   long      more than `length` bytes came, or more than the keyspace takes for one blob (`limit`);
//   mismatch  the bytes do not hash to `digest` (`actual` is what they hash to);
//   stalled   the stream itself failed — `error` is what it threw, or says that it was no stream of bytes: no word
//             on the blob;
//   store     the keyspace failed, at the session, a chunk or the commit — `error` is what it threw.
// A chunk is read only when the one before it was written: the stream is held back by the store.
// `before(digest)` is told the digest the bytes have once they all went, and awaited BEFORE the commit: whoever
// must have named a blob by the time it shows — a put that a sweep may not overtake — does so there. What it
// throws ends the stream as a commit that failed would (`store`, its `error`): nothing is committed.
// `signal` ends the stream the moment it aborts — `stalled`, its reason the `error` — whether or not a chunk comes:
// raced with every chunk asked for, so a source that stands still (a peer that stopped sending, a URL that hangs)
// holds no session open past it. The session is aborted FIRST and the stream let go of after — and not waited for
// where its own answer is what never came: a `return()` stands behind the `next()` a source has not answered.
// Requires stream.js, crypto/hasher.js and argument-errors.js only.

const { streamed } = require('./stream.js');
const { createHasher } = require('../crypto/hasher.js');
const { ArgumentError } = require('../argument-errors.js');

const NOOP = () => {};

// The stream let go of: its source told that no more is read.
const release = (iterator) => Promise.resolve(iterator.return?.()).then(NOOP, NOOP);

const keep = async (blobs, chunks, { digest, length, before, signal = null } = {}) => {
  const store = streamed(blobs);
  const limit = length === undefined ? store.maxBytes : Math.min(length, store.maxBytes);
  // The stream's iterator first: it is what is let go of where no session opens — a source handed in is a source
  // held (a response's body, a link's stream) whether or not a chunk of it was asked for. What is no stream at all
  // has none to give: its failure, and nothing was opened.
  let iterator = null;
  try {
    iterator = (chunks[Symbol.asyncIterator] ?? chunks[Symbol.iterator]).call(chunks);
  } catch (error) {
    return { outcome: 'stalled', size: 0, error };
  }
  let session = null;
  try {
    session = await store.write({ digest, length });
  } catch (error) {
    await release(iterator);
    return { outcome: 'store', size: 0, error };
  }
  const hasher = createHasher();
  let size = 0;
  // The signal as a promise that rejects with its reason the moment it aborts.
  let stopped = null;
  let onAbort = null;
  if (signal !== null) {
    stopped = new Promise((resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    stopped.catch(NOOP);
  }
  // A chunk was asked for and has not come.
  let isAsking = false;
  // Every way out but the commit: the session gone, the stream let go of.
  const give = async (answer) => {
    signal?.removeEventListener('abort', onAbort);
    const letting = release(iterator);
    await session.abort().catch(NOOP);
    if (!isAsking) await letting;
    return answer;
  };
  for (;;) {
    let step = null;
    try {
      if (signal !== null && signal.aborted) throw signal.reason;
      isAsking = true;
      const asked = iterator.next();
      if (stopped === null) step = await asked;
      else {
        Promise.resolve(asked).catch(NOOP);
        step = await Promise.race([asked, stopped]);
      }
      isAsking = false;
    } catch (error) {
      // What the source itself threw is its answer; the signal's reason leaves the chunk asked for.
      if (signal === null || !signal.aborted) isAsking = false;
      return give({ outcome: 'stalled', size, error });
    }
    if (step.done === true) break;
    const chunk = step.value;
    // What is no bytes is no word on the blob: the stream's own failure, like one that broke.
    if (!(chunk instanceof Uint8Array)) {
      const error = new ArgumentError('keep(): a stream of bytes is chunks of Uint8Array');
      return give({ outcome: 'stalled', size, error });
    }
    size += chunk.length;
    if (size > limit) return give({ outcome: 'long', size, limit });
    try {
      await hasher.update(chunk);
      await session.write(chunk);
    } catch (error) {
      return give({ outcome: 'store', size, error });
    }
  }
  if (length !== undefined && size < length) return give({ outcome: 'short', size });
  const actual = hasher.digest();
  if (digest !== undefined && actual !== digest) return give({ outcome: 'mismatch', size, actual });
  try {
    await before?.(actual);
    await session.commit(actual);
  } catch (error) {
    return give({ outcome: 'store', size, error });
  }
  signal?.removeEventListener('abort', onAbort);
  return { outcome: 'kept', size, digest: actual };
};

module.exports = { keep };
