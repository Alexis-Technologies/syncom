'use strict';

// chunkedBlobs (src/blobs/chunked.js): a keyspace that streams over a medium of heads and parts. The stream contract
// over a medium of small parts, and what is this module's own: where the parts lie, what the first commit of a
// digest leaves of the second, what a remove and a step cut short leave, the hours that keep a commit and
// `collect` apart, and the door.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { chunkedBlobs, COMMIT_WITHIN, COLLECT_AFTER, DEFAULT_MAX_BYTES } = require('../src/blobs/chunked.js');
const { hasStreams } = require('../src/blobs/stream.js');
const { MAX_STORED_BYTES } = require('../src/blobs/door.js');
const { runBlobStreamTests, bytesOf, pattern } = require('./suites/blobs.js');
const { INVALID_ARGUMENT } = require('./utils/errors.js');

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const HOUR = 3600 * 1000;
// A medium in memory, as the contract words it: heads by digest, parts by id and number, a copy in and a copy out.
const createMedium = (partSize) => {
  const heads = new Map();
  const parts = new Map();
  return {
    partSize,
    heads,
    parts,
    medium: {
      partSize,
      head: async (digest) => heads.get(digest) ?? null,
      heads: async () => [...heads].map(([digest, head]) => [digest, head.id]),
      putHead: async (digest, head) => {
        if (heads.has(digest)) return false;
        heads.set(digest, { ...head });
        return true;
      },
      removeHead: async (digest) => {
        const head = heads.get(digest) ?? null;
        heads.delete(digest);
        return head;
      },
      part: async (id, number) => parts.get(`${id}/${number}`)?.slice() ?? null,
      putPart: async (id, number, bytes) => void parts.set(`${id}/${number}`, bytes),
      removeParts: async (id) => {
        for (const key of [...parts.keys()]) {
          if (key.startsWith(`${id}/`)) parts.delete(key);
        }
      },
      partIds: async () => [...new Set([...parts.keys()].map((key) => key.slice(0, key.lastIndexOf('/'))))],
    },
  };
};
const written = async (blobs, digest, chunks) => {
  const session = await blobs.write({ digest });
  for (const chunk of chunks) await session.write(chunk);
  await session.commit(digest);
};

describe('chunkedBlobs: a keyspace that streams over heads and parts', () => {
  describe('the stream contract, parts of seven bytes', () => {
    runBlobStreamTests({ open: async () => chunkedBlobs(createMedium(7).medium), ages: 8 });
  });

  describe('the stream contract, parts of 64 KiB', () => {
    runBlobStreamTests({ open: async () => chunkedBlobs(createMedium(65_536).medium), ages: 65_537 });
  });

  it('should be a keyspace with every member, the cap the one given or five gibibytes', async () => {
    const blobs = chunkedBlobs(createMedium(8).medium);
    assert.strictEqual(hasStreams(blobs), true);
    assert.strictEqual(blobs.maxBytes, DEFAULT_MAX_BYTES);
    assert.strictEqual(DEFAULT_MAX_BYTES, 5 * 1024 ** 3);
    assert.ok(Object.isFrozen(blobs));
    assert.strictEqual(chunkedBlobs(createMedium(8).medium, { maxBytes: 20 }).maxBytes, 20);
    for (const name of ['get', 'has', 'list', 'put', 'remove']) assert.strictEqual(typeof blobs[name], 'function');
  });

  it('should lay a blob’s bytes in parts of the medium’s size under an id of their own, whatever the chunks were', async () => {
    const { medium, heads, parts } = createMedium(4);
    const blobs = chunkedBlobs(medium);
    const whole = pattern(10);
    // A chunk under a part, one over two parts, one that ends a part exactly.
    await written(blobs, A, [whole.subarray(0, 1), whole.subarray(1, 10)]);
    const head = heads.get(A);
    assert.deepStrictEqual({ size: head.size, count: head.count }, { size: 10, count: 3 });
    assert.match(head.id, /^[0-9a-z]+-[0-9a-z]{10}$/);
    assert.notStrictEqual(head.id, A, 'never under the digest: a session’s parts are no blob’s');
    assert.deepStrictEqual(
      [...parts.keys()].sort(),
      [0, 1, 2].map((part) => `${head.id}/${part}`),
    );
    assert.deepStrictEqual([...parts.get(`${head.id}/0`)], [...whole.subarray(0, 4)]);
    assert.deepStrictEqual([...parts.get(`${head.id}/2`)], [...whole.subarray(8)]);
    assert.strictEqual(parts.get(`${head.id}/2`).buffer.byteLength, 2, 'the last part holds its bytes and no more');
    // A whole put is the same layout, a chunk of whole parts laid without a buffer between.
    await blobs.put(B, pattern(8, 3));
    assert.deepStrictEqual({ size: heads.get(B).size, count: heads.get(B).count }, { size: 8, count: 2 });
    assert.deepStrictEqual([...(await blobs.get(B))], [...pattern(8, 3)]);
    // A chunk laid as a part past the buffer is a copy too: the writer's buffer is its own again.
    const reused = pattern(4, 9);
    const session = await blobs.write();
    await session.write(reused);
    reused.fill(0);
    await session.write(reused);
    await session.commit('d'.repeat(64));
    assert.deepStrictEqual([...(await blobs.get('d'.repeat(64)))], [...pattern(4, 9), 0, 0, 0, 0]);
    // A blob of no bytes is a head alone.
    await written(blobs, 'c'.repeat(64), []);
    assert.strictEqual(heads.get('c'.repeat(64)).count, 0);
    assert.strictEqual(parts.size, 7);
  });

  it('should leave nothing of the second commit of a digest, of an abort, of a remove, and write no part for a put of what is there', async () => {
    const { medium, heads, parts } = createMedium(4);
    const blobs = chunkedBlobs(medium);
    const first = await blobs.write();
    const second = await blobs.write();
    await first.write(pattern(6));
    await second.write(pattern(6));
    assert.strictEqual(parts.size, 2, 'a whole part of each is laid; the tails wait');
    await first.commit(A);
    await second.commit(A);
    assert.strictEqual(parts.size, 2, 'the loser’s parts are taken away');
    for (const key of parts.keys()) assert.ok(key.startsWith(`${heads.get(A).id}/`));
    const aborted = await blobs.write();
    await aborted.write(pattern(9));
    await aborted.abort();
    assert.strictEqual(parts.size, 2);
    // The same bytes again are the same blob: no part written, the head as it was.
    const before = heads.get(A).id;
    let laid = 0;
    const putPart = medium.putPart;
    medium.putPart = async (...args) => {
      laid++;
      return putPart(...args);
    };
    await blobs.put(A, pattern(6));
    assert.strictEqual(laid, 0);
    assert.strictEqual(heads.get(A).id, before);
    await blobs.remove(A);
    assert.strictEqual(heads.size, 0);
    assert.strictEqual(parts.size, 0);
    await blobs.remove(A);
  });

  it('should lay a blob of one part without asking for its head first, in a buffer as long as the blob was said to be, and leave nothing of a second put of it', async () => {
    const { medium, heads, parts } = createMedium(1024);
    const { head, putPart } = medium;
    let asked = 0;
    const laid = [];
    medium.head = async (digest) => {
      asked++;
      return head(digest);
    };
    medium.putPart = async (id, number, bytes) => {
      laid.push(bytes);
      return putPart(id, number, bytes);
    };
    const blobs = chunkedBlobs(medium);
    // One part: laid at once, in a buffer of its own length — a part's buffer whole was a mebibyte for a kilobyte.
    await blobs.put(A, pattern(100));
    assert.deepStrictEqual([asked, laid.length, laid[0].buffer.byteLength], [0, 1, 100]);
    // Put again: its head decides — the first commit of a digest wins — and the second's part goes.
    const first = heads.get(A).id;
    await blobs.put(A, pattern(100));
    assert.deepStrictEqual([asked, heads.get(A).id, parts.size], [0, first, 1]);
    // Several parts: asked first, and nothing written for what is there.
    await blobs.put(B, pattern(3000, 1));
    laid.length = 0;
    await blobs.put(B, pattern(3000, 1));
    assert.deepStrictEqual([asked, laid.length], [2, 0]);
    // A session told its length holds a buffer that long; one that runs past what it was told grows to a part,
    // and loses nothing.
    const C = 'c'.repeat(64);
    const D = 'd'.repeat(64);
    const said = await blobs.write({ length: 10 });
    await said.write(pattern(4, 2));
    await said.write(pattern(6, 3));
    await said.commit(C);
    assert.deepStrictEqual(
      laid.map((bytes) => bytes.buffer.byteLength),
      [10],
    );
    assert.deepStrictEqual(await bytesOf(await blobs.read(C)), [...pattern(4, 2), ...pattern(6, 3)]);
    const more = pattern(2500, 5);
    const outrun = await blobs.write({ length: 10 });
    for (let at = 0; at < more.length; at += 300) await outrun.write(more.subarray(at, at + 300));
    await outrun.commit(D);
    assert.deepStrictEqual(await bytesOf(await blobs.read(D)), [...more]);
    assert.deepStrictEqual([...(await blobs.get(D))], [...more]);
    // What is no length is no hint.
    const unsaid = await blobs.write({ length: 'ten' });
    await unsaid.write(pattern(5));
    await unsaid.abort();
  });

  it('should refuse a commit twelve hours after the session began, and leave none of its parts', async (t) => {
    const { medium, parts } = createMedium(4);
    const blobs = chunkedBlobs(medium);
    assert.strictEqual(COMMIT_WITHIN, 12 * HOUR);
    assert.strictEqual(COLLECT_AFTER, 24 * HOUR);
    const late = await blobs.write();
    await late.write(pattern(9));
    const start = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now: start + COMMIT_WITHIN - 1000 });
    const inTime = await blobs.write();
    t.mock.timers.setTime(start + COMMIT_WITHIN + 1000);
    await assert.rejects(() => late.commit(A), {
      name: 'SyncomError',
      code: 'ALX_ERR_BLOB_SESSION_EXPIRED',
      max: COMMIT_WITHIN,
    });
    assert.strictEqual(parts.size, 0);
    assert.strictEqual(await blobs.has(A), false);
    await assert.rejects(() => late.write(pattern(1)), INVALID_ARGUMENT);
    // A session that began later commits: the hours are each session's own.
    await inTime.write(pattern(3));
    await inTime.commit(A);
    assert.deepStrictEqual([...(await blobs.get(A))], [...pattern(3)]);
  });

  it('should take the parts of a commit that failed away with it, keep those a head came to name, and leave what the medium cannot speak of', async () => {
    const away = () => Object.assign(new Error('the medium is away'), { code: 'ECONNRESET' });
    // The last part refused: nothing of the session is left, by the commit itself.
    const first = createMedium(4);
    const { putPart } = first.medium;
    let refused = false;
    first.medium.putPart = async (id, number, bytes) => {
      if (refused) throw away();
      return putPart(id, number, bytes);
    };
    const blobs = chunkedBlobs(first.medium);
    const session = await blobs.write({ digest: A });
    await session.write(pattern(9));
    refused = true;
    await assert.rejects(() => session.commit(A), { code: 'ECONNRESET' });
    assert.deepStrictEqual([first.parts.size, first.heads.size], [0, 0]);
    await assert.rejects(() => session.write(pattern(1)), INVALID_ARGUMENT);
    await session.abort();
    // The head refused, and none laid: the parts go.
    const second = createMedium(4);
    second.medium.putHead = async () => Promise.reject(away());
    const lost = await chunkedBlobs(second.medium).write();
    await lost.write(pattern(9));
    await assert.rejects(() => lost.commit(A), { code: 'ECONNRESET' });
    assert.deepStrictEqual([second.parts.size, second.heads.size], [0, 0]);
    // The head laid and its answer lost: the commit stands — its parts are a blob's.
    const third = createMedium(4);
    const laid = third.medium.putHead;
    third.medium.putHead = async (digest, head) => {
      await laid(digest, head);
      throw away();
    };
    const kept = chunkedBlobs(third.medium);
    const landed = await kept.write();
    await landed.write(pattern(9));
    await landed.commit(A);
    assert.deepStrictEqual(await bytesOf(await kept.read(A)), [...pattern(9)]);
    // The head refused and the medium silent on whether it lies: the parts stay — a head over no parts would be a
    // blob that reads as gone — and are `collect`'s once no session may commit them.
    const fourth = createMedium(4);
    fourth.medium.putHead = async () => Promise.reject(away());
    fourth.medium.head = async () => Promise.reject(away());
    const unsure = await chunkedBlobs(fourth.medium).write();
    await unsure.write(pattern(9));
    await assert.rejects(() => unsure.commit(A), { code: 'ECONNRESET' });
    assert.strictEqual(fourth.parts.size, 3);
  });

  it('should collect parts no head names once they are older than a session may be — a session left, a remove cut short — and never a blob’s, a young one’s or what is no id of its own', async (t) => {
    const { medium, heads, parts } = createMedium(4);
    const blobs = chunkedBlobs(medium);
    await written(blobs, A, [pattern(9)]);
    await written(blobs, B, [pattern(5)]);
    const left = await blobs.write();
    await left.write(pattern(6));
    // A remove cut short between its two steps: the head gone, the parts there.
    heads.delete(B);
    // What is no id of this module's, though each begins with a time in base 36.
    parts.set('not-an-id/0', new Uint8Array(1));
    parts.set('zzzzzzzzzzzzzzzzzz/0', new Uint8Array(1));
    parts.set('00000001-short/0', new Uint8Array(1));
    const start = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now: start + COLLECT_AFTER - HOUR });
    const young = await blobs.write();
    await young.write(pattern(4));
    assert.strictEqual(await blobs.collect(), 0, 'nothing is a day old yet');
    // Asked for less than a session's twelve hours, it is those twelve hours: the old ones go, the young one stays.
    assert.strictEqual(await blobs.collect({ olderThan: 0 }), 2);
    assert.deepStrictEqual([...(await blobs.get(A))], [...pattern(9)]);
    assert.strictEqual(parts.has('not-an-id/0'), true);
    assert.strictEqual(parts.has('zzzzzzzzzzzzzzzzzz/0'), true);
    assert.strictEqual(parts.has('00000001-short/0'), true);
    await young.commit(B);
    assert.deepStrictEqual([...(await blobs.get(B))], [...pattern(4)]);
    t.mock.timers.setTime(start + 5 * COLLECT_AFTER);
    assert.strictEqual(await blobs.collect({ olderThan: 2 * COLLECT_AFTER }), 0);
    assert.deepStrictEqual(await blobs.list(), [A, B]);
    for (const olderThan of [-1, '0', NaN, null]) {
      await assert.rejects(() => blobs.collect({ olderThan }), INVALID_ARGUMENT, String(olderThan));
    }
  });

  it('should answer a whole read of a blob whose parts are being taken away as not there, fail a stream of it, and refuse a whole read past the cap', async () => {
    const { medium, heads, parts } = createMedium(4);
    const blobs = chunkedBlobs(medium);
    await written(blobs, A, [pattern(10)]);
    const reading = await blobs.read(A);
    parts.delete(`${heads.get(A).id}/1`);
    assert.strictEqual(await blobs.get(A), null);
    await assert.rejects(() => bytesOf(reading), { name: 'SyncomError', code: 'ALX_ERR_BLOB_NOT_FOUND', digest: A });
    // A blob a session wrote past what a whole read holds is read as a stream alone.
    heads.set(B, { id: 'x-1', size: MAX_STORED_BYTES + 1, count: 1 });
    await assert.rejects(() => blobs.get(B), {
      name: 'DataError',
      code: 'ALX_ERR_BLOB_TOO_LARGE',
      details: { length: MAX_STORED_BYTES + 1, max: MAX_STORED_BYTES },
    });
    assert.strictEqual(await blobs.size(B), MAX_STORED_BYTES + 1);
  });

  it('should be its own door: a key a digest, a chunk a Uint8Array, a blob within the cap, a session within maxBytes', async () => {
    const blobs = chunkedBlobs(createMedium(4).medium, { maxBytes: 10 });
    for (const call of [
      () => blobs.get('nope'),
      () => blobs.has('A'.repeat(64)),
      () => blobs.put(`${'a'.repeat(63)}/`, new Uint8Array(1)),
      () => blobs.remove(''),
      () => blobs.size(undefined),
      () => blobs.read('../x'),
      () => blobs.put(A, [1, 2, 3]),
      () => blobs.put(A, 'text'),
    ]) {
      await assert.rejects(call, INVALID_ARGUMENT);
    }
    const session = await blobs.write();
    await assert.rejects(() => session.write('text'), INVALID_ARGUMENT);
    await assert.rejects(() => session.write([1, 2]), INVALID_ARGUMENT);
    await assert.rejects(() => session.commit('nope'), INVALID_ARGUMENT);
    await session.write(pattern(10));
    await assert.rejects(() => session.write(pattern(1)), {
      name: 'DataError',
      code: 'ALX_ERR_BLOB_TOO_LARGE',
      details: { length: 11, max: 10 },
    });
    await session.abort();
    assert.deepStrictEqual(await blobs.list(), []);
    // What the medium lists that is no digest is none of the keyspace's.
    const { medium, heads } = createMedium(4);
    heads.set('stray', { id: 'x-1', size: 0, count: 0 });
    assert.deepStrictEqual(await chunkedBlobs(medium).list(), []);
  });
});
