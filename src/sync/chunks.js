'use strict';

// A blob's bytes as they cross a link: a stream of the transport's (wrpc's binary streams — a writable on one end,
// a readable the other end iterates), never one message of the whole and never base64 where the transport carries
// bytes. The pieces are the transport's own: `writeAll` (wrpc 3.1 or later) writes 64 KiB at a time, each when the
// transport takes it — a WebSocket by what its socket holds unsent, a carrier that cannot pause by the limit its
// receiver says — and stops once the transport closed or the reader let go. Both halves use both directions: the host
// sends a download and takes an upload, the dialer the other way round. A blob that is read in pieces is sent in
// pieces (`pump`: a chunk of the store is asked for only when the transport took the one before) and a stream is
// handed on as it comes (`drain`), so neither end holds the blob; `sendAll` and `collect` are the same for bytes
// held whole. A stream the transport failed — cut short, past the size it announced, let go of by its sender, idle
// too long — throws from the reader's iteration, with the transport's code. No requires.

const encoder = new TextEncoder();

/** Whether a host's client (wrpc's `context.client`) carries binary streams: a persistent, binary transport. */
const streams = (client) =>
  Boolean(client) &&
  client.binary !== false &&
  client.persistent !== false &&
  typeof client.createStream === 'function';

/**
 * Writes every byte of `bytes` into a writable of the transport's (`writeAll`, wrpc's pieces paced by the
 * transport) and ends it once all of it went. Resolves to whether it did: false once the transport closed or the
 * reader let go of the stream (wrpc tells its sender), and the stream is then left as the transport left it.
 */
const sendAll = async (stream, bytes) => {
  const all = await stream.writeAll(bytes);
  if (all) stream.end();
  return all;
};

// The bytes sent on the next microtask — the opening packet is out, and the caller attaches its consumer in this
// tick — and a send that fails (the transport closed, an input it refuses) lets go of the stream and is handed to
// `onError`: never a rejection left unheard on a host.
const sendLater = (stream, bytes, onError) => {
  queueMicrotask(() => {
    sendAll(stream, bytes).catch((error) => {
      stream.terminate?.();
      onError(error);
    });
  });
};

/**
 * Writes the chunks of `chunks` (an async iterable, a blob's read) into a writable of the transport's, each when the
 * transport took the one before, and ends the stream once the last went. Resolves to whether all of it did: false
 * once the transport closed or the reader let go — the source is then let go of too, and the stream left as the
 * transport left it. A source that fails throws, for the caller to let go of the stream.
 */
const pump = async (stream, chunks) => {
  for await (const chunk of chunks) {
    if (!(await stream.writeAll(chunk))) return false;
  }
  stream.end();
  return true;
};

// `pump` on the next microtask, as `sendLater` sends: a failure — the source's, the transport's — lets go of the
// stream, which tells its reader (wrpc: terminated by its sender), and is handed to `onError`. Answers a promise
// that resolves once the pump is over, however it ended — whoever counts the transfer is told there.
const pumpLater = (stream, chunks, onError) =>
  new Promise((resolve) => {
    queueMicrotask(() => {
      const failed = (error) => {
        stream.terminate?.();
        onError(error);
      };
      pump(stream, chunks).catch(failed).then(resolve);
    });
  });

const END = Object.freeze({ done: true, value: undefined });

/**
 * A readable of the transport's as chunks of bytes, as they come: a text chunk is its UTF-8. ONE iterator, whoever
 * asks for it, and its `return()` lets go of the readable whether or not a chunk was read: the readable's own
 * iterator is a generator, which hears nothing of a return that comes before its first `next()` — so the readable
 * is told itself (`terminate`), and a stream nobody reads does not hold its sender until the transport gives up.
 */
const drain = (readable) => {
  let iterator = null;
  const taken = () => {
    const source = readable[Symbol.asyncIterator]();
    let isOver = false;
    return {
      async next() {
        let step = null;
        try {
          step = await source.next();
        } catch (error) {
          isOver = true;
          throw error;
        }
        if (step.done) isOver = true;
        if (step.done || typeof step.value !== 'string') return step;
        return { done: false, value: encoder.encode(step.value) };
      },
      async return() {
        if (isOver) return END;
        isOver = true;
        await source.return?.();
        await readable.terminate?.();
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

/**
 * The chunks of a readable as one Uint8Array of `size` bytes, read no further than that: a sender that sends more
 * than it announced is stopped there, never held in memory. Fewer bytes than `size` — the stream ended or was cut —
 * are answered as they are, for the caller to refuse; more is `null`. A transport that fails the stream (wrpc: cut
 * short, or past the size it announced) throws from the iteration.
 */
const collect = async (chunks, size) => {
  const parts = [];
  let length = 0;
  for await (const chunk of chunks) {
    const part = typeof chunk === 'string' ? encoder.encode(chunk) : chunk;
    length += part.length;
    if (length > size) return null;
    parts.push(part);
    if (length === size) break;
  }
  const out = new Uint8Array(length);
  let at = 0;
  for (let i = 0; i < parts.length; i++) {
    out.set(parts[i], at);
    at += parts[i].length;
  }
  return out;
};

module.exports = { streams, sendAll, sendLater, pump, pumpLater, drain, collect };
