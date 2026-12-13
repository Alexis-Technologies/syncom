'use strict';

// A blob's bytes over a link's stream (src/sync/chunks.js): written through the transport's own `writeAll` and ended
// once all of it went, read to the size announced and no further. The writable and the readable here are hand-made —
// wrpc's shapes, each with the one behaviour its case needs; tests/attachments.test.js and
// tests/wrpc.integration.test.js run the same code over MemoryLink's streams and over wrpc's own.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { streams, sendAll, pump, drain, collect } = require('../src/sync/chunks.js');

// A writable whose `writeAll` records what it is handed and answers `all`: whether every byte went.
const writable = (all = true) => {
  const stream = {
    written: [],
    ended: 0,
    terminated: 0,
    writeAll: async (bytes) => {
      stream.written.push(bytes.length);
      return all;
    },
    end: () => void stream.ended++,
    terminate: () => void stream.terminated++,
  };
  return stream;
};

const bytesOf = (length) => {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = i % 251;
  return bytes;
};

// A readable as the transport hands one over: an async iterable of its chunks.
const readable = (chunks) =>
  (async function* stream() {
    yield* chunks;
  })();

describe('a blob over a stream', () => {
  it('should hand every byte to writeAll in sendAll and end the stream once all of it went', async () => {
    const stream = writable();
    assert.strictEqual(await sendAll(stream, bytesOf(70_000)), true);
    assert.deepStrictEqual([stream.written, stream.ended, stream.terminated], [[70_000], 1, 0]);
    // Nothing at all is a stream of no bytes, ended.
    const none = writable();
    assert.strictEqual(await sendAll(none, new Uint8Array(0)), true);
    assert.deepStrictEqual([none.written, none.ended], [[0], 1]);
  });

  it('should leave in sendAll a stream the transport closed or its reader let go of as it is', async () => {
    const stream = writable(false);
    assert.strictEqual(await sendAll(stream, bytesOf(10)), false);
    assert.deepStrictEqual([stream.ended, stream.terminated], [0, 0]);
  });

  it('should pump a source into a stream a chunk at a time, each read only when the transport took the one before, and end it once the last went', async () => {
    const stream = writable();
    const order = [];
    const taken = stream.writeAll;
    stream.writeAll = async (bytes) => {
      order.push(`write ${bytes.length}`);
      await new Promise((resolve) => setImmediate(resolve));
      return taken(bytes);
    };
    const source = (async function* chunks() {
      for (const length of [3, 70_000, 5]) {
        order.push(`read ${length}`);
        yield bytesOf(length);
      }
    })();
    assert.strictEqual(await pump(stream, source), true);
    assert.deepStrictEqual(order, ['read 3', 'write 3', 'read 70000', 'write 70000', 'read 5', 'write 5']);
    assert.deepStrictEqual([stream.written, stream.ended], [[3, 70_000, 5], 1]);
    // A source of nothing is a stream of no bytes, ended.
    const none = writable();
    assert.strictEqual(await pump(none, []), true);
    assert.deepStrictEqual([none.written, none.ended], [[], 1]);
  });

  it('should stop pumping where the transport closed or the reader let go: the source let go of, the stream left as it is; a source that fails throws', async () => {
    const stream = writable(false);
    let isReleased = false;
    let read = 0;
    const source = (async function* chunks() {
      try {
        for (;;) {
          read++;
          yield bytesOf(10);
        }
      } finally {
        isReleased = true;
      }
    })();
    assert.strictEqual(await pump(stream, source), false);
    assert.deepStrictEqual([read, isReleased, stream.ended, stream.terminated], [1, true, 0, 0]);
    const failing = (async function* chunks() {
      yield bytesOf(4);
      throw Object.assign(new Error('a part is gone'), { code: 'ALX_ERR_BLOB_NOT_FOUND' });
    })();
    const whole = writable();
    await assert.rejects(pump(whole, failing), { code: 'ALX_ERR_BLOB_NOT_FOUND' });
    assert.deepStrictEqual([whole.written, whole.ended], [[4], 0], 'never ended: its caller lets go of it');
  });

  it('should hand on in drain a readable as bytes as they come, a text chunk as its UTF-8, and throw what the transport failed the stream with', async () => {
    const chunks = [];
    for await (const chunk of drain(readable([Uint8Array.of(1, 2), 'é', Uint8Array.of(3)]))) chunks.push([...chunk]);
    assert.deepStrictEqual(chunks, [[1, 2], [195, 169], [3]]);
    const failed = (async function* stream() {
      yield Uint8Array.of(1);
      throw Object.assign(new Error('Stream s1 was idle'), { code: 408 });
    })();
    const seen = [];
    await assert.rejects(
      async () => {
        for await (const chunk of drain(failed)) seen.push(chunk.length);
      },
      { code: 408 },
    );
    assert.deepStrictEqual(seen, [1]);
  });

  it('should let go in drain of a readable that was never read, or was left halfway: its iterator returned and the readable told', async () => {
    // A readable as a transport's: its iterator a generator, which hears nothing of a return before its first next.
    const transport = (chunks) => {
      const seen = { terminated: 0, finished: 0 };
      return {
        seen,
        terminate() {
          seen.terminated++;
        },
        async *[Symbol.asyncIterator]() {
          try {
            yield* chunks;
          } finally {
            seen.finished++;
          }
        },
      };
    };
    const unread = transport([Uint8Array.of(1), Uint8Array.of(2)]);
    const drained = drain(unread);
    // One iterator, whoever asks: let go of by one holder, the other's is over too.
    assert.strictEqual(drained[Symbol.asyncIterator](), drained[Symbol.asyncIterator]());
    await drained[Symbol.asyncIterator]().return();
    assert.deepStrictEqual(
      unread.seen,
      { terminated: 1, finished: 0 },
      'the generator never began: the readable is told',
    );
    await drained[Symbol.asyncIterator]().return();
    assert.strictEqual(unread.seen.terminated, 1, 'once');
    const halfway = transport([Uint8Array.of(1), Uint8Array.of(2)]);
    for await (const chunk of drain(halfway)) {
      assert.strictEqual(chunk.length, 1);
      break;
    }
    assert.deepStrictEqual(halfway.seen, { terminated: 1, finished: 1 });
    // Read to its end, a readable is let go of by nobody.
    const whole = transport([Uint8Array.of(1)]);
    const all = drain(whole);
    for await (const chunk of all) assert.strictEqual(chunk.length, 1);
    await all[Symbol.asyncIterator]().return();
    assert.deepStrictEqual(whole.seen, { terminated: 0, finished: 1 });
  });

  it('should read in collect the size announced and no further: short as it is, long as null', async () => {
    const source = async function* source(chunks, seen) {
      for (const chunk of chunks) {
        seen.push(chunk.length);
        yield chunk;
      }
    };
    const bytes = bytesOf(10);
    const parts = [bytes.subarray(0, 4), bytes.subarray(4, 10), bytes.subarray(0, 3)];
    // Exactly the size: the third chunk is never asked for — the end of the stream is not waited for.
    const seen = [];
    assert.deepStrictEqual(await collect(source(parts, seen), 10), bytes);
    assert.deepStrictEqual(seen, [4, 6]);
    // The stream ended short: what came, for the caller to refuse.
    assert.deepStrictEqual(await collect(source(parts.slice(0, 1), []), 10), bytes.subarray(0, 4));
    // More than announced.
    assert.strictEqual(await collect(source(parts, []), 7), null);
    // A link that hands text hands UTF-8.
    assert.deepStrictEqual(await collect(source(['ab', 'c'], []), 3), new TextEncoder().encode('abc'));
    // A stream of no bytes is read to its end; one that sends a byte past nothing is long.
    assert.deepStrictEqual(await collect(source([], []), 0), new Uint8Array(0));
    assert.strictEqual(await collect(source(parts, []), 0), null);
  });

  it('should make streams() a persistent, binary client that announces streams', () => {
    const createStream = () => {};
    assert.strictEqual(streams({ createStream }), true);
    assert.strictEqual(streams({ createStream, binary: true, persistent: true }), true);
    assert.strictEqual(streams({ createStream, binary: false }), false, 'a text-only transport');
    assert.strictEqual(streams({ createStream, persistent: false }), false, 'one request, one answer');
    assert.strictEqual(streams({ binary: true }), false);
    assert.strictEqual(streams(null), false);
    assert.strictEqual(streams(undefined), false);
  });
});
