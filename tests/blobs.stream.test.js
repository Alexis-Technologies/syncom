'use strict';

// The stream members of a blobs keyspace (src/blobs/stream.js) and the checked pipe into one (src/blobs/pipe.js):
// the contract suite over `streamed()` of a store that has the whole members alone, what makes a keyspace one that
// streams, and every answer of `keep` — with nothing left behind by a stream that was not kept.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { streamed, hasStreams, letGo } = require('../src/blobs/stream.js');
const { rangeOf } = require('../src/blobs/bounds.js');
const { keep } = require('../src/blobs/pipe.js');
const { MAX_BLOB_BYTES } = require('../src/blobs/door.js');
const { runBlobStreamTests, bytesOf } = require('./suites/blobs.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');

// A keyspace with the whole members alone, over a Map: what `streamed()` gives the stream members to.
const whole = async () => {
  const held = new Map();
  return {
    get: async (digest) => held.get(digest)?.slice() ?? null,
    has: async (digest) => held.has(digest),
    list: async () => [...held.keys()].sort(),
    put: async (digest, bytes) => void held.set(digest, bytes.slice()),
    remove: async (digest) => void held.delete(digest),
  };
};
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const PARTS = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5]), new Uint8Array([6])];
const BYTES = new Uint8Array([1, 2, 3, 4, 5, 6]);
const DIGEST = sha(BYTES);
// A stream that tells how far it was read and whether it was let go of.
const source = (parts, { fail = null } = {}) => {
  const seen = { pulled: 0, released: false };
  const chunks = (async function* stream() {
    try {
      for (const part of parts) {
        seen.pulled++;
        yield part;
      }
      if (fail !== null) throw fail;
    } finally {
      seen.released = true;
    }
  })();
  return { chunks, seen };
};
// A streaming keyspace that fails where it is told to, and counts what its sessions did.
const failing = async ({ open = null, write = null, commit = null, maxBytes = null } = {}) => {
  const inner = streamed(await whole());
  const seen = { aborted: 0, writes: 0 };
  const blobs = {
    ...inner,
    maxBytes: maxBytes ?? inner.maxBytes,
    async write(options) {
      if (open !== null) throw open;
      const session = await inner.write(options);
      return {
        async write(chunk) {
          if (write !== null && ++seen.writes === write.at) throw write.error;
          return session.write(chunk);
        },
        async commit(digest) {
          if (commit !== null) throw commit;
          return session.commit(digest);
        },
        async abort() {
          seen.aborted++;
          return session.abort();
        },
      };
    },
  };
  return { blobs, seen };
};

describe('the stream members of a blobs keyspace', () => {
  describe('the contract over streamed() of a store that has the whole members alone', () => {
    runBlobStreamTests({ open: async () => streamed(await whole()) });
  });

  it('should tell a keyspace that streams by every stream member together, and refuse a part of them', async () => {
    const plain = await whole();
    assert.strictEqual(hasStreams(plain), false);
    const view = streamed(plain);
    assert.strictEqual(hasStreams(view), true);
    assert.strictEqual(streamed(view), view, 'a keyspace that streams is handed back as it is');
    assert.strictEqual(view.maxBytes, MAX_BLOB_BYTES, 'the cap on plain bytes: what a put of bytes in hand takes');
    assert.ok(Object.isFrozen(view));
    for (const lacking of ['size', 'read', 'write', 'collect']) {
      assert.throws(() => hasStreams({ ...view, [lacking]: undefined }, 'here'), {
        ...INVALID_ARGUMENT,
        message: /^here: size, read, write, collect and maxBytes come together/,
      });
    }
    for (const maxBytes of [undefined, 0, -1, 1.5, Infinity, '64']) {
      assert.throws(() => hasStreams({ ...view, maxBytes }), INVALID_ARGUMENT, String(maxBytes));
    }
    assert.throws(() => hasStreams({ ...plain, maxBytes: 5 }), INVALID_ARGUMENT, 'a cap alone is a part too');
    // A store's own close() is the view's.
    let closed = 0;
    const closing = streamed({ ...plain, close: async () => void closed++ });
    await closing.close();
    assert.strictEqual(closed, 1);
    assert.strictEqual(view.close, undefined);
  });

  it('should read a range as a slice’s bounds', () => {
    assert.deepStrictEqual(rangeOf(undefined, 10, 'r'), [0, 10]);
    assert.deepStrictEqual(rangeOf({ start: 3 }, 10, 'r'), [3, 10]);
    assert.deepStrictEqual(rangeOf({ end: 4 }, 10, 'r'), [0, 4]);
    assert.deepStrictEqual(rangeOf({ start: 12, end: 20 }, 10, 'r'), [10, 10]);
    assert.deepStrictEqual(rangeOf({ start: 0, end: 0 }, 0, 'r'), [0, 0]);
    assert.throws(() => rangeOf({ start: 5, end: 4 }, 10, 'here'), { ...INVALID_ARGUMENT, message: /^here: a range/ });
  });

  it('should refuse more bytes than a whole store takes for one blob, in the session', async () => {
    const view = streamed(await whole());
    const session = await view.write();
    const half = new Uint8Array(MAX_BLOB_BYTES / 2);
    await session.write(half);
    await session.write(half);
    await assert.rejects(() => session.write(new Uint8Array(1)), {
      name: 'DataError',
      code: 'ALX_ERR_BLOB_TOO_LARGE',
      details: { length: MAX_BLOB_BYTES + 1, max: MAX_BLOB_BYTES },
    });
    await session.abort();
    assert.deepStrictEqual(await view.list(), []);
  });

  it('should take a stream of exactly the cap, which a whole read then reads: one cap for a stream and for bytes in hand', async () => {
    // A store that keeps the length alone: 64 MiB crosses it twice in this test, and need not lie in it.
    const lengths = new Map();
    const hollow = {
      get: async (digest) => (lengths.has(digest) ? new Uint8Array(lengths.get(digest)) : null),
      has: async (digest) => lengths.has(digest),
      list: async () => [...lengths.keys()],
      put: async (digest, bytes) => void lengths.set(digest, bytes.length),
      remove: async (digest) => void lengths.delete(digest),
    };
    const view = streamed(hollow);
    const digest = 'c'.repeat(64);
    const session = await view.write({ digest });
    const quarter = new Uint8Array(MAX_BLOB_BYTES / 4);
    for (let i = 0; i < 4; i++) await session.write(quarter);
    await session.commit(digest);
    // What a stream may leave in a whole store is what a `get` reads back: it kept a byte more than that, once.
    assert.strictEqual(lengths.get(digest), MAX_BLOB_BYTES);
    assert.strictEqual(await view.size(digest), MAX_BLOB_BYTES);
    assert.strictEqual((await view.get(digest)).length, MAX_BLOB_BYTES);
  });
});

describe('letGo(): a reading nobody reads on', () => {
  it('should return the reading’s iterator, whether or not a chunk was read, and never throw', async () => {
    const view = streamed(await whole());
    await view.put(DIGEST, BYTES);
    // A reading not begun, one left halfway, one read to its end: each let go of, and again.
    const unread = await view.read(DIGEST);
    await letGo(unread.chunks);
    const halfway = await view.read(DIGEST);
    const iterator = halfway.chunks[Symbol.asyncIterator]();
    await iterator.next();
    await letGo(halfway.chunks);
    await letGo(halfway.chunks);
    // What is no reading at all, or one whose source throws at the ask or at its return: nothing is thrown.
    await letGo(undefined);
    await letGo({});
    await letGo({ [Symbol.asyncIterator]: () => ({ return: async () => Promise.reject(new Error('gone')) }) });
    await letGo({
      [Symbol.asyncIterator]() {
        throw new TypeError('locked');
      },
    });
  });
});

describe('keep(): a stream into a keyspace, kept only if it is what it was said to be', () => {
  it('should answer for what is no stream, and for a chunk that is no bytes, as for a stream that broke — and never throw', async () => {
    const blobs = streamed(await whole());
    for (const none of [7, null, {}]) {
      const answer = await keep(blobs, none, { digest: DIGEST });
      assert.deepStrictEqual(
        [answer.outcome, answer.size, answer.error.name],
        ['stalled', 0, 'TypeError'],
        String(none),
      );
    }
    // Bytes, then a text: the session opened for them is aborted, and nothing is kept.
    let aborted = 0;
    const watched = {
      ...blobs,
      write: async (options) => {
        const session = await blobs.write(options);
        return { ...session, abort: async () => void (aborted++, await session.abort()) };
      },
    };
    const answer = await keep(watched, [new Uint8Array([1, 2]), 'three'], {});
    assert.deepStrictEqual(
      [answer.outcome, answer.size, answer.error.code],
      ['stalled', 2, 'ALX_ERR_INVALID_ARGUMENT'],
    );
    assert.deepStrictEqual([aborted, await blobs.list()], [1, []]);
  });

  it('should let go of the stream where the keyspace opens no session: a source handed in is a source held', async () => {
    let returned = 0;
    let asked = 0;
    const held = {
      [Symbol.asyncIterator]: () => ({
        async next() {
          asked++;
          return { done: true, value: undefined };
        },
        async return() {
          returned++;
          return { done: true, value: undefined };
        },
      }),
    };
    const away = { ...streamed(await whole()), write: async () => Promise.reject(new Error('the store is away')) };
    const kept = await keep(away, held, { digest: DIGEST, length: 6 });
    assert.deepStrictEqual([kept.outcome, kept.size, kept.error.message], ['store', 0, 'the store is away']);
    assert.deepStrictEqual([asked, returned], [0, 1], 'not a chunk asked for, and the source told so');
  });

  it('should keep a stream under its digest: the one given, or the one its bytes have', async () => {
    const blobs = streamed(await whole());
    const given = source(PARTS);
    assert.deepStrictEqual(await keep(blobs, given.chunks, { digest: DIGEST, length: 6 }), {
      outcome: 'kept',
      size: 6,
      digest: DIGEST,
    });
    assert.deepStrictEqual(await bytesOf(await blobs.read(DIGEST)), [...BYTES]);
    // No digest said, no length said: the bytes name themselves. An array is a stream too.
    const other = [new Uint8Array([7, 7]), new Uint8Array([8])];
    const named = await keep(blobs, other);
    assert.deepStrictEqual(named, { outcome: 'kept', size: 3, digest: sha(new Uint8Array([7, 7, 8])) });
    assert.deepStrictEqual(await blobs.list(), [DIGEST, named.digest].sort());
    // A keyspace with the whole members alone is given the stream ones.
    const plain = await whole();
    assert.strictEqual((await keep(plain, PARTS, { digest: DIGEST })).outcome, 'kept');
    assert.deepStrictEqual([...(await plain.get(DIGEST))], [...BYTES]);
    // A blob of no bytes.
    const empty = await keep(plain, [], { length: 0 });
    assert.deepStrictEqual(empty, { outcome: 'kept', size: 0, digest: sha(new Uint8Array(0)) });
  });

  it('should keep nothing of a stream that is short, long or not the digest’s, and let go of it', async () => {
    const { blobs, seen } = await failing();
    const short = source(PARTS);
    assert.deepStrictEqual(await keep(blobs, short.chunks, { digest: DIGEST, length: 7 }), {
      outcome: 'short',
      size: 6,
    });
    // Past the length said: stopped at the chunk that crossed it, the rest never read.
    const long = source(PARTS);
    assert.deepStrictEqual(await keep(blobs, long.chunks, { digest: DIGEST, length: 4 }), {
      outcome: 'long',
      size: 5,
      limit: 4,
    });
    assert.strictEqual(long.seen.pulled, 2);
    assert.strictEqual(long.seen.released, true);
    const wrong = source(PARTS);
    assert.deepStrictEqual(await keep(blobs, wrong.chunks, { digest: 'f'.repeat(64), length: 6 }), {
      outcome: 'mismatch',
      size: 6,
      actual: DIGEST,
    });
    assert.strictEqual(seen.aborted, 3, 'every one of them aborted its session');
    assert.deepStrictEqual(await blobs.list(), []);
    assert.strictEqual(await blobs.has(DIGEST), false);
  });

  it('should hold a stream to what the keyspace takes for one blob, whatever length was said', async () => {
    const { blobs, seen } = await failing({ maxBytes: 4 });
    assert.deepStrictEqual(await keep(blobs, source(PARTS).chunks), { outcome: 'long', size: 5, limit: 4 });
    assert.deepStrictEqual(await keep(blobs, source(PARTS).chunks, { length: 6 }), {
      outcome: 'long',
      size: 5,
      limit: 4,
    });
    assert.strictEqual(seen.aborted, 2);
    assert.strictEqual((await keep(blobs, [new Uint8Array(4)])).outcome, 'kept');
  });

  it('should tell a stream that failed from bytes that are wrong, and a store that failed from both', async () => {
    const broken = Object.assign(new Error('the reader let go'), { code: 499 });
    const stalled = await failing();
    const cut = source(PARTS.slice(0, 2), { fail: broken });
    assert.deepStrictEqual(await keep(stalled.blobs, cut.chunks, { digest: DIGEST, length: 6 }), {
      outcome: 'stalled',
      size: 5,
      error: broken,
    });
    assert.strictEqual(stalled.seen.aborted, 1);
    assert.deepStrictEqual(await stalled.blobs.list(), []);

    const down = new Error('the bucket is down');
    const atOpen = await failing({ open: down });
    const unread = source(PARTS);
    assert.deepStrictEqual(await keep(atOpen.blobs, unread.chunks, { digest: DIGEST }), {
      outcome: 'store',
      size: 0,
      error: down,
    });
    assert.strictEqual(unread.seen.pulled, 0, 'no session, no chunk read');

    const atWrite = await failing({ write: { at: 2, error: down } });
    const half = source(PARTS);
    assert.deepStrictEqual(await keep(atWrite.blobs, half.chunks, { digest: DIGEST }), {
      outcome: 'store',
      size: 5,
      error: down,
    });
    assert.strictEqual(half.seen.released, true);
    assert.strictEqual(atWrite.seen.aborted, 1);

    const atCommit = await failing({ commit: down });
    assert.deepStrictEqual(await keep(atCommit.blobs, source(PARTS).chunks, { digest: DIGEST }), {
      outcome: 'store',
      size: 6,
      error: down,
    });
    assert.strictEqual(atCommit.seen.aborted, 1);
    assert.deepStrictEqual(await atCommit.blobs.list(), []);
  });

  it('should tell before() the digest the bytes have, once they all went and before anything shows, and commit nothing where it throws', async () => {
    const { blobs, seen } = await failing();
    const order = [];
    const before = async (digest) => {
      order.push(['before', digest, await blobs.has(digest)]);
    };
    const kept = await keep(blobs, source(PARTS).chunks, { before });
    assert.deepStrictEqual(kept, { outcome: 'kept', size: 6, digest: DIGEST });
    assert.deepStrictEqual(order, [['before', DIGEST, false]], 'told once, the blob not there yet');
    assert.strictEqual(await blobs.has(DIGEST), true);
    // Not told of bytes that are wrong.
    order.length = 0;
    assert.strictEqual(
      (await keep(blobs, source(PARTS).chunks, { digest: 'f'.repeat(64), before })).outcome,
      'mismatch',
    );
    assert.strictEqual((await keep(blobs, source(PARTS).chunks, { length: 9, before })).outcome, 'short');
    assert.deepStrictEqual(order, []);
    // What it throws ends the stream as a commit that failed would: the session gone, nothing committed.
    const refusal = new Error('the record is gone');
    const other = [new Uint8Array([9, 9])];
    const failed = await keep(blobs, other, {
      before: async () => {
        throw refusal;
      },
    });
    assert.deepStrictEqual(failed, { outcome: 'store', size: 2, error: refusal });
    assert.strictEqual(await blobs.has(sha(new Uint8Array([9, 9]))), false);
    assert.strictEqual(seen.aborted, 3);
  });

  it('should read a chunk only when the one before it was written: the store holds the stream back', async () => {
    const inner = streamed(await whole());
    // Each write waits at a gate; the test hears a write arrive, looks, and opens its gate.
    const gates = [];
    let onGate = null;
    let writes = 0;
    const slow = {
      ...inner,
      async write(options) {
        const session = await inner.write(options);
        return {
          ...session,
          async write(chunk) {
            writes++;
            await new Promise((resolve) => {
              gates.push(resolve);
              onGate?.();
            });
            return session.write(chunk);
          },
        };
      },
    };
    const nextGate = () =>
      gates.length > 0
        ? Promise.resolve(gates.shift())
        : new Promise((resolve) => {
            onGate = () => resolve(gates.shift());
          });
    const many = [];
    for (let i = 0; i < 6; i++) many.push(new Uint8Array([i]));
    const stream = source(many);
    const done = keep(slow, stream.chunks);
    for (let passed = 1; passed <= 6; passed++) {
      const pass = await nextGate();
      assert.strictEqual(writes, passed);
      assert.strictEqual(stream.seen.pulled, passed, 'no chunk read ahead of the store');
      pass();
    }
    assert.strictEqual((await done).outcome, 'kept');
  });
});
