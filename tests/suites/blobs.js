'use strict';

// The stream members of a blobs keyspace as a test (src/blobs/stream.js): run against every keyspace that streams
// — the view over a whole store, an engine's own in parts, the wrapper over a store, a bucket. `open(t)` answers a
// fresh keyspace with the stream members (`t` the test, for what must be closed after it); `ages` says that a session nobody finished lies in the medium and is
// judged by this process's clock — it is how many bytes make a session lay something there (more than a part) — so
// `collect` has something to take away once the test moved the clock; 0 where a session holds nothing in the
// medium. A keyspace is asked as the door asks it: every key a digest, every chunk a Uint8Array.

const { it } = require('node:test');
const assert = require('node:assert/strict');
const { INVALID_ARGUMENT } = require('../utils/errors.js');

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const HOUR = 3600 * 1000;

/** The bytes of a reading, laid together. */
const bytesOf = async (reading) => {
  const parts = [];
  for await (const chunk of reading.chunks) {
    assert.ok(chunk instanceof Uint8Array, 'a chunk is a Uint8Array');
    for (let i = 0; i < chunk.length; i++) parts.push(chunk[i]);
  }
  return parts;
};
// `length` bytes that tell every position from its neighbours.
const pattern = (length, salt = 0) => {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = (i * 31 + salt + (i >> 8)) & 0xff;
  return bytes;
};
const written = async (blobs, digest, chunks) => {
  const session = await blobs.write({ digest });
  for (const chunk of chunks) await session.write(chunk);
  await session.commit(digest);
};

const runBlobStreamTests = ({ open, ages = 0 }) => {
  it('should have the stream members together: maxBytes, size, read, write and collect', async (t) => {
    const blobs = await open(t);
    assert.ok(Number.isSafeInteger(blobs.maxBytes) && blobs.maxBytes > 0);
    for (const name of ['size', 'read', 'write', 'collect']) assert.strictEqual(typeof blobs[name], 'function');
  });

  it('should keep what a session wrote under the digest its commit names: the size, a read of the whole and of any range, get, has and list', async (t) => {
    const blobs = await open(t);
    const whole = pattern(70_006);
    await written(blobs, A, [whole.subarray(0, 1), whole.subarray(1, 70_001), whole.subarray(70_001)]);
    assert.strictEqual(await blobs.size(A), 70_006);
    assert.strictEqual(await blobs.has(A), true);
    assert.deepStrictEqual(await blobs.list(), [A]);
    assert.deepStrictEqual([...(await blobs.get(A))], [...whole]);
    const reading = await blobs.read(A);
    assert.strictEqual(reading.size, 70_006);
    assert.deepStrictEqual(await bytesOf(reading), [...whole]);
    // A range is a slice's bounds, and the size told is the whole blob's whatever the range.
    for (const [range, start, end] of [
      [{ start: 1 }, 1, 70_006],
      [{ end: 3 }, 0, 3],
      [{ start: 2, end: 70_003 }, 2, 70_003],
      [{ start: 65_536, end: 65_537 }, 65_536, 65_537],
      [{ start: 5, end: 5 }, 5, 5],
      [{ start: 70_006 }, 70_006, 70_006],
      [{ start: 80_000 }, 70_006, 70_006],
      [{ start: 70_000, end: 90_000 }, 70_000, 70_006],
      [{}, 0, 70_006],
    ]) {
      const part = await blobs.read(A, range);
      assert.strictEqual(part.size, 70_006, JSON.stringify(range));
      assert.deepStrictEqual(await bytesOf(part), [...whole.subarray(start, end)], JSON.stringify(range));
    }
  });

  it('should show nothing of a session before its commit, and nothing ever of one that was aborted', async (t) => {
    const blobs = await open(t);
    const session = await blobs.write({ digest: A, length: 6 });
    await session.write(new Uint8Array([1, 2, 3]));
    await session.write(new Uint8Array([4, 5, 6]));
    const nothing = async (digest) => {
      assert.strictEqual(await blobs.has(digest), false);
      assert.strictEqual(await blobs.size(digest), null);
      assert.strictEqual(await blobs.read(digest), null);
      assert.strictEqual(await blobs.get(digest), null);
      assert.deepStrictEqual(await blobs.list(), []);
    };
    await nothing(A);
    await session.abort();
    await nothing(A);
    await session.abort();
    await assert.rejects(() => session.write(new Uint8Array([7])), INVALID_ARGUMENT);
    await assert.rejects(() => session.commit(A), INVALID_ARGUMENT);
    await nothing(A);
    // The same digest is written by a later session as if the first had never been.
    await written(blobs, A, [new Uint8Array([9])]);
    assert.deepStrictEqual([...(await blobs.get(A))], [9]);
  });

  it('should take a chunk when write resolved and hand every reader bytes of its own', async (t) => {
    const blobs = await open(t);
    const session = await blobs.write();
    const chunk = new Uint8Array([1, 2, 3]);
    await session.write(chunk);
    // The writer's buffer is its own again: a stream's reader reuses it.
    chunk.fill(9);
    await session.write(chunk);
    await session.commit(A);
    assert.deepStrictEqual(await bytesOf(await blobs.read(A)), [1, 2, 3, 9, 9, 9]);
    for await (const read of (await blobs.read(A)).chunks) read.fill(0);
    assert.deepStrictEqual(await bytesOf(await blobs.read(A)), [1, 2, 3, 9, 9, 9]);
  });

  it('should answer null for the size and a read of a digest that is not there, and keep a blob of no bytes', async (t) => {
    const blobs = await open(t);
    assert.strictEqual(await blobs.size(A), null);
    assert.strictEqual(await blobs.read(A), null);
    assert.strictEqual(await blobs.read(A, { start: 1, end: 2 }), null);
    await written(blobs, A, []);
    assert.strictEqual(await blobs.size(A), 0);
    assert.strictEqual(await blobs.has(A), true);
    const reading = await blobs.read(A);
    assert.strictEqual(reading.size, 0);
    assert.deepStrictEqual(await bytesOf(reading), []);
    assert.deepStrictEqual([...(await blobs.get(A))], []);
  });

  it('should say ALX_ERR_BLOB_NOT_FOUND of a blob removed under its reader, or read it whole: never a reading that ends short, never another failure', async (t) => {
    const blobs = await open(t);
    // Larger than a part, a segment or a piece of any keyspace: a removal has something left to take.
    const whole = pattern(3 * 1024 * 1024 + 7, 6);
    await written(blobs, A, [whole]);
    const reading = await blobs.read(A);
    assert.strictEqual(reading.size, whole.length);
    const iterator = reading.chunks[Symbol.asyncIterator]();
    const first = await iterator.next();
    await blobs.remove(A);
    let length = first.done ? 0 : first.value.length;
    let failure = null;
    try {
      for (let step = await iterator.next(); !step.done; step = await iterator.next()) length += step.value.length;
    } catch (error) {
      failure = error;
    }
    // A keyspace that had the whole of it in hand reads it; one that reads on finds it gone, and says so.
    if (failure === null) assert.strictEqual(length, whole.length, 'read whole, or failed');
    else assert.deepStrictEqual([failure.code, failure.digest], ['ALX_ERR_BLOB_NOT_FOUND', A], failure.message);
    assert.strictEqual(await blobs.read(A), null);
    assert.strictEqual(await blobs.size(A), null);
  });

  it('should let two sessions name one digest — neither commit a failure, the blob there once — and end a session at its commit', async (t) => {
    const blobs = await open(t);
    const first = await blobs.write({ digest: A });
    const second = await blobs.write({ digest: A });
    await first.write(new Uint8Array([1, 2]));
    await second.write(new Uint8Array([1, 2]));
    await first.commit(A);
    await second.commit(A);
    assert.deepStrictEqual(await blobs.list(), [A]);
    assert.deepStrictEqual(await bytesOf(await blobs.read(A)), [1, 2]);
    await assert.rejects(() => first.write(new Uint8Array([3])), INVALID_ARGUMENT);
    await assert.rejects(() => first.commit(A), INVALID_ARGUMENT);
    // An abort after the commit takes nothing back.
    await first.abort();
    assert.deepStrictEqual(await bytesOf(await blobs.read(A)), [1, 2]);
  });

  it('should hold a session to the digest it was opened for, a chunk to bytes and a collect to a time: each refused the same by every keyspace', async (t) => {
    const blobs = await open(t);
    // The digest said at the start is a promise: a commit under another is refused, and the session is gone with it.
    const promised = await blobs.write({ digest: A });
    await promised.write(new Uint8Array([1, 2, 3]));
    await assert.rejects(() => promised.commit(B), { ...INVALID_ARGUMENT, message: /another digest/ });
    assert.deepStrictEqual([await blobs.has(A), await blobs.has(B), await blobs.list()], [false, false, []]);
    await assert.rejects(() => promised.write(new Uint8Array([4])), INVALID_ARGUMENT);
    await assert.rejects(() => promised.commit(A), INVALID_ARGUMENT);
    // What is no digest is refused and the session stands: its commit may be named again.
    const named = await blobs.write();
    await named.write(new Uint8Array([7]));
    await assert.rejects(() => named.commit('not a digest'), INVALID_ARGUMENT);
    // A chunk is a Uint8Array, and one that is none ends nothing.
    for (const none of ['bytes', undefined, null, [1, 2], new ArrayBuffer(2)]) {
      await assert.rejects(() => named.write(none), INVALID_ARGUMENT, String(none));
    }
    await named.commit(A);
    assert.deepStrictEqual(await bytesOf(await blobs.read(A)), [7]);
    for (const olderThan of [-1, '0', NaN, null]) {
      await assert.rejects(() => blobs.collect({ olderThan }), INVALID_ARGUMENT, String(olderThan));
    }
  });

  it('should keep the whole and the stream members one store: a put is read as a stream, a session’s blob removed like any other', async (t) => {
    const blobs = await open(t);
    await blobs.put(A, pattern(1000, 7));
    assert.strictEqual(await blobs.size(A), 1000);
    assert.deepStrictEqual(await bytesOf(await blobs.read(A, { start: 990 })), [...pattern(1000, 7).subarray(990)]);
    await written(blobs, B, [pattern(300, 1), pattern(300, 2)]);
    assert.deepStrictEqual(await blobs.list(), [A, B]);
    await blobs.remove(B);
    assert.strictEqual(await blobs.size(B), null);
    assert.strictEqual(await blobs.read(B), null);
    assert.deepStrictEqual(await blobs.list(), [A]);
    await blobs.remove(B);
  });

  it('should refuse a range that is none', async (t) => {
    const blobs = await open(t);
    await written(blobs, A, [new Uint8Array([1, 2, 3])]);
    for (const range of [
      { start: -1 },
      { start: 2, end: 1 },
      { start: 1.5 },
      { end: -1 },
      { start: '1' },
      { end: NaN },
    ]) {
      await assert.rejects(() => blobs.read(A, range), INVALID_ARGUMENT, JSON.stringify(range));
    }
  });

  it('should take away a session nobody finished once it is too old to commit, and nothing else', async (t) => {
    const blobs = await open(t);
    await written(blobs, A, [new Uint8Array([1])]);
    const left = await blobs.write({ digest: B });
    await left.write(pattern(Math.max(ages, 2)));
    // A session in flight is never collected from under its writer, whatever age is asked for.
    assert.strictEqual(await blobs.collect(), 0);
    assert.strictEqual(await blobs.collect({ olderThan: 0 }), 0);
    assert.strictEqual(await blobs.has(B), false);
    if (ages === 0) {
      await left.abort();
      return;
    }
    // Eleven hours on it may still commit, so nothing is taken; a day on it is no one's.
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 11 * HOUR });
    assert.strictEqual(await blobs.collect({ olderThan: 0 }), 0);
    t.mock.timers.setTime(Date.now() + 14 * HOUR);
    assert.strictEqual(await blobs.collect(), 1);
    assert.deepStrictEqual(await blobs.list(), [A], 'a committed blob is no session');
    await assert.rejects(() => left.commit(B));
    assert.strictEqual(await blobs.has(B), false, 'a collected session commits nothing');
    assert.deepStrictEqual([...(await blobs.get(A))], [1]);
    assert.strictEqual(await blobs.collect(), 0);
  });
};

module.exports = { runBlobStreamTests, bytesOf, pattern };
