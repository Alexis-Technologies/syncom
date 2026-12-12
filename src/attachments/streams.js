'use strict';

// An attachment's bytes as they come in pieces (src/attachments/attachments.js): what a `put` may be handed beside
// bytes in hand — a Blob, a ReadableStream, an async iterable or an iterable of chunks (a Node.js Readable, an
// upload's body) — read as one async iterable of Uint8Arrays, counted on the way and stopped by a signal; and the
// platform's CompressionStream and DecompressionStream laid over such chunks, so an attachment is compressed as it
// is stored and inflated as it is read, never held whole to be either. Requires argument-errors.js only.

const { ArgumentError } = require('../argument-errors.js');

// How often a count of bytes is told (`onProgress`): once this many went since the last word, and at the end.
const PROGRESS_STEP = 1024 * 1024;

/** Whether `value` is bytes that come in pieces, not bytes in hand (a Uint8Array, an ArrayBuffer, a view, a text). */
const isStreamSource = (value) => {
  if (value === null || typeof value !== 'object') return false;
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return false;
  return (
    typeof value.stream === 'function' ||
    typeof value.getReader === 'function' ||
    typeof value[Symbol.asyncIterator] === 'function' ||
    typeof value[Symbol.iterator] === 'function'
  );
};

// The chunks of a ReadableStream through its reader — an async iterable on every platform, which the stream itself
// is not everywhere — and let go of whatever ends the loop: a reader that stops early cancels the stream, so its
// source is told.
const readerChunks = async function* readerChunks(stream) {
  const reader = stream.getReader();
  let isDone = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        isDone = true;
        return;
      }
      yield value;
    }
  } finally {
    if (!isDone) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
};

/** A source of pieces as one async iterable: a Blob's stream, a ReadableStream, an iterable of either kind. */
const chunksOf = (source) => {
  if (typeof source.stream === 'function') return readerChunks(source.stream());
  if (typeof source.getReader === 'function') return readerChunks(source);
  if (typeof source[Symbol.asyncIterator] === 'function') return source;
  return (async function* chunks() {
    yield* source;
  })();
};

/**
 * `chunks` as they go by, each held to a Uint8Array and counted: `onBytes(length)` at every chunk, `onProgress({
 * bytes, size })` once a mebibyte at most and once more when the last went (`size` null where nobody knows it), and
 * the signal's reason thrown at the first chunk after it aborted — the source let go of with it. With a signal
 * alone it is a stream that a signal ends.
 */
const counted = async function* counted(chunks, { signal = null, onProgress = null, onBytes = null, size = null }) {
  let bytes = 0;
  let last = 0;
  for await (const chunk of chunks) {
    if (signal !== null && signal.aborted) throw signal.reason;
    if (!(chunk instanceof Uint8Array)) {
      throw new ArgumentError('attachments: a stream of bytes is chunks of Uint8Array');
    }
    bytes += chunk.length;
    if (onBytes !== null) onBytes(chunk.length);
    yield chunk;
    if (onProgress === null || bytes - last < PROGRESS_STEP) continue;
    last = bytes;
    onProgress({ bytes, size });
  }
  if (signal !== null && signal.aborted) throw signal.reason;
  if (onProgress !== null && (last !== bytes || bytes === 0)) onProgress({ bytes, size });
};

// Chunks — an iterable of either kind — through one of the platform's transforms: a ReadableStream pulled from the
// iterator a chunk at a time — nothing is read ahead of what the transform takes — piped through, and read back as
// chunks. A failure of the source is the stream's; a reader that stops returns the iterator.
const through = (chunks, transform) => {
  const iterator = (chunks[Symbol.asyncIterator] ?? chunks[Symbol.iterator]).call(chunks);
  const source = new ReadableStream({
    async pull(controller) {
      try {
        const step = await iterator.next();
        if (step.done) controller.close();
        else controller.enqueue(step.value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel() {
      await iterator.return?.();
    },
  });
  return readerChunks(source.pipeThrough(transform));
};

/** `chunks` compressed as they go by (`'gzip'` or `'deflate'`). */
const compressed = (chunks, encoding) => through(chunks, new globalThis.CompressionStream(encoding));

/** `chunks` inflated as they go by. */
const inflated = (chunks, encoding) => through(chunks, new globalThis.DecompressionStream(encoding));

/**
 * The bytes `[start, end)` of `chunks`, which are held to `length` bytes on the way: `onPast()` makes the error
 * thrown the moment they run past it — a few KiB of gzip may name a few GiB — and `onShort()` the one thrown where
 * they end short of it (told only to a reader that reads to the end).
 */
const sliced = async function* sliced(chunks, { start, end, length, onPast, onShort }) {
  let at = 0;
  for await (const chunk of chunks) {
    const from = at;
    at += chunk.length;
    if (at > length) throw onPast();
    if (at > start && from < end) {
      const cut = chunk.subarray(Math.max(start - from, 0), Math.min(end - from, chunk.length));
      if (cut.length > 0) yield cut;
    }
    // A range that ends before the blob does is read no further: what follows it is not this reader's to check.
    if (at >= end && end < length) return;
  }
  if (at !== length) throw onShort();
};

module.exports = { isStreamSource, chunksOf, counted, compressed, inflated, sliced };
