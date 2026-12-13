'use strict';

// SHA-256 of bytes that come in pieces (src/crypto/hasher.js and its browser twin): each half is node:crypto's
// digest whatever the pieces are, the browser's in JavaScript — and letting the event loop run on the way.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const node = require('../src/crypto/hasher.js');
const browser = require('../src/crypto/hasher.browser.js');
const { prng } = require('./utils/mesh.js');

const HALVES = [
  ['node', node],
  ['browser', browser],
];
const expected = (pieces) => {
  const hash = crypto.createHash('sha256');
  for (const piece of pieces) hash.update(piece);
  return hash.digest('hex');
};
const hashed = async ({ createHasher }, pieces) => {
  const hasher = createHasher();
  for (const piece of pieces) await hasher.update(piece);
  return hasher.digest();
};
// `total` bytes of a seeded stream, cut where `random` says: pieces of 0 to `most` bytes.
const piecesOf = (random, total, most) => {
  const pieces = [];
  for (let left = total; left > 0;) {
    const size = Math.min(left, Math.floor(random() * (most + 1)));
    const piece = new Uint8Array(size);
    for (let i = 0; i < size; i++) piece[i] = Math.floor(random() * 256);
    pieces.push(piece);
    left -= size;
  }
  return pieces;
};

describe('SHA-256 of a stream of bytes (node and browser halves)', () => {
  for (const [name, half] of HALVES) {
    it(`should answer node:crypto’s digest whatever the pieces are (${name})`, async () => {
      const random = prng(11);
      assert.strictEqual(await hashed(half, []), expected([]));
      assert.strictEqual(await hashed(half, [new Uint8Array(0)]), expected([]));
      // Every length around a block's end, whole and as two pieces cut at every place.
      for (let length = 0; length <= 130; length++) {
        const bytes = piecesOf(random, length, length).reduce(
          (all, piece) => Buffer.concat([all, piece]),
          Buffer.alloc(0),
        );
        assert.strictEqual(await hashed(half, [bytes]), expected([bytes]), `${length} bytes whole`);
        for (let cut = 0; cut <= length; cut += 7) {
          const pieces = [bytes.subarray(0, cut), bytes.subarray(cut)];
          assert.strictEqual(await hashed(half, pieces), expected([bytes]), `${length} bytes cut at ${cut}`);
        }
      }
      // Pieces of every size up to a few blocks, and of a network's size.
      for (const [total, most] of [
        [5000, 3],
        [20000, 200],
        [300000, 70000],
      ]) {
        const pieces = piecesOf(random, total, most);
        assert.strictEqual(await hashed(half, pieces), expected(pieces), `${total} bytes in pieces of up to ${most}`);
      }
    });

    it(`should take a piece as it is when it is handed over: one written over afterwards changes nothing (${name})`, async () => {
      const hasher = half.createHasher();
      const piece = new Uint8Array(100).fill(1);
      await hasher.update(piece);
      // The caller's buffer is its own again: a reader's chunk is reused, a pool's slice handed back.
      piece.fill(9);
      await hasher.update(new Uint8Array(100).fill(2));
      assert.strictEqual(hasher.digest(), expected([new Uint8Array(100).fill(1), new Uint8Array(100).fill(2)]));
    });
  }

  it('should count a length past 2^32 bits: 513 MiB hashed in JavaScript is node:crypto’s digest', async () => {
    // The length is 64 bits in the padding; its high word is not zero from 512 MiB on.
    const megabyte = new Uint8Array(1 << 20);
    for (let i = 0; i < megabyte.length; i++) megabyte[i] = i & 0xff;
    const hash = crypto.createHash('sha256');
    const hasher = browser.createHasher();
    for (let i = 0; i < 513; i++) {
      hash.update(megabyte);
      await hasher.update(megabyte);
    }
    assert.strictEqual(hasher.digest(), hash.digest('hex'));
  });

  it('should let the event loop run while the browser half hashes: a timer fires before a large piece is done', async () => {
    const hasher = browser.createHasher();
    const large = new Uint8Array(48 << 20);
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    try {
      await hasher.update(large);
    } finally {
      clearInterval(timer);
    }
    assert.ok(ticks >= 3, `the loop ran ${ticks} times while 48 MiB were hashed`);
    assert.strictEqual(hasher.digest(), expected([large]));
    // The Node.js half hashes natively, at once: nothing to await.
    assert.strictEqual(node.createHasher().update(new Uint8Array(8)), undefined);
  });

  it('should pause through a message and never a timer: a setTimeout a browser clamps or a hidden tab throttles does not hold a hash up', async (t) => {
    // A timer that never fires, as a hidden tab's nearly does: a pause that asked one would hash nothing more.
    const timers = t.mock.method(globalThis, 'setTimeout', () => 0);
    const large = new Uint8Array(24 << 20).fill(7);
    const hasher = browser.createHasher();
    // The loop is seen to run by what a timer does not drive.
    let turns = 0;
    let isHashing = true;
    const turn = () => {
      turns++;
      if (isHashing) setImmediate(turn);
    };
    setImmediate(turn);
    await hasher.update(large);
    isHashing = false;
    assert.strictEqual(timers.mock.callCount(), 0, 'no timer asked');
    assert.ok(turns >= 3, `the loop ran ${turns} times while 24 MiB were hashed`);
    assert.strictEqual(hasher.digest(), expected([large]));
  });

  it('should pause by scheduler.yield() where the platform has it, and make no channel there', async (t) => {
    const large = new Uint8Array(24 << 20).fill(3);
    let yields = 0;
    const channels = t.mock.method(globalThis, 'MessageChannel', function Fake() {
      throw new Error('no channel is made where the platform yields');
    });
    globalThis.scheduler = { yield: () => new Promise((resolve) => void setImmediate(() => resolve(++yields))) };
    t.after(() => delete globalThis.scheduler);
    const hasher = browser.createHasher();
    await hasher.update(large);
    assert.ok(yields >= 3, `${yields} yields`);
    assert.strictEqual(channels.mock.callCount(), 0);
    assert.strictEqual(hasher.digest(), expected([large]));
  });
});
