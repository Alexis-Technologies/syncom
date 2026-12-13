'use strict';

// The browser twin of ./hasher.js, wired in through package.json#browser: SHA-256 (FIPS 180-4) of bytes that come
// in pieces. Web Crypto hashes only what it is handed whole, so the rounds are JavaScript's — and a large blob
// takes seconds of them on the thread the page lives on: `update` lets the event loop run once it has worked for
// BUDGET ms since it last did (`pause`: never through a timer, which a browser clamps and a hidden tab throttles).
// It answers a promise, and shared code awaits it. `digest` is at once: the padding is two blocks at most. Checked
// against node:crypto (tests/hasher.test.js).
//
// The rounds are those of ./sha256.js, written a second time on purpose. That file is in the main bundle and on
// the path that names every op: rounds shared with it cost it 41 to 118 bytes (min+gzip, by the form tried) and 2
// to 3% of its speed, measured (2026-12-12), where this copy costs 228 bytes more and only where a stream is
// hashed. No requires.

// The standard's constants, computed once: the first 32 bits of the fractional parts of the cube roots of the
// first 64 primes (K) and of the square roots of the first 8 (IV) — exact in doubles.
const K = new Int32Array(64);
const IV = new Int32Array(8);
for (let n = 2, found = 0; found < 64; n++) {
  let isPrime = true;
  for (let d = 2; d * d <= n && isPrime; d++) isPrime = n % d !== 0;
  if (!isPrime) continue;
  if (found < 8) IV[found] = (Math.sqrt(n) % 1) * 2 ** 32;
  K[found++] = (Math.cbrt(n) % 1) * 2 ** 32;
}
const W = new Int32Array(64);

// The whole 64-byte blocks of `bytes` from `from` up to `to`, taken into `state`: eight words, begun as IV.
const compress = (state, bytes, from, to) => {
  for (let off = from; off < to; off += 64) {
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4;
      W[i] = (bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3];
    }
    for (let i = 16; i < 64; i++) {
      const x = W[i - 15];
      const y = W[i - 2];
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) | 0;
    }
    let a = state[0];
    let b = state[1];
    let c = state[2];
    let d = state[3];
    let e = state[4];
    let f = state[5];
    let g = state[6];
    let h = state[7];
    for (let i = 0; i < 64; i++) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const t1 = (h + s1 + ((e & f) ^ (~e & g)) + K[i] + W[i]) | 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    state[0] += a;
    state[1] += b;
    state[2] += c;
    state[3] += d;
    state[4] += e;
    state[5] += f;
    state[6] += g;
    state[7] += h;
  }
};

const BLOCK = 64;
// How much is hashed between two looks at the clock, and how long the thread is kept before the loop runs.
const SLICE = 1 << 16;
const BUDGET = 8;
// The event loop let run, and the hashing taken up again as soon as it has: `scheduler.yield()` where the platform
// has it, else a message to itself (a channel made for the one message and closed after it: an open port would
// keep a Node.js process alive). NEVER `setTimeout(0)`: a browser clamps a nested timer to 4 ms — a pause every
// 8 ms of work was then a third of the time spent waiting — and a hidden tab's to a second, where a stream was
// hashed at 1.8 MiB/s (measured, 2026-12-13: 209 MiB/s at 1 ms a pause, 149 at 4, 237 through a channel).
const pause = () =>
  globalThis.scheduler?.yield?.() ??
  new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(0);
  });

const createHasher = () => {
  const state = new Int32Array(IV);
  // What a piece left of a block, until the next piece completes it.
  const carry = new Uint8Array(BLOCK * 2);
  let held = 0;
  let length = 0;
  let since = Date.now();

  const update = async (bytes) => {
    length += bytes.length;
    let at = 0;
    if (held > 0) {
      at = Math.min(BLOCK - held, bytes.length);
      carry.set(bytes.subarray(0, at), held);
      held += at;
      if (held < BLOCK) return;
      compress(state, carry, 0, BLOCK);
      held = 0;
    }
    const whole = at + ((bytes.length - at) & ~(BLOCK - 1));
    while (at < whole) {
      const to = Math.min(whole, at + SLICE);
      compress(state, bytes, at, to);
      at = to;
      if (Date.now() - since >= BUDGET) {
        await pause();
        since = Date.now();
      }
    }
    held = bytes.length - whole;
    // A copy: the piece is the caller's, and may be written over before the next one comes.
    if (held > 0) carry.set(bytes.subarray(whole), 0);
  };

  const digest = () => {
    // The padding: 0x80, zeros, and the length in bits as 64 bits, big-endian, at the end of a block.
    const end = held < BLOCK - 8 ? BLOCK : BLOCK * 2;
    carry.fill(0, held, end);
    carry[held] = 0x80;
    const high = Math.floor(length / 0x20000000);
    const low = (length * 8) >>> 0;
    for (let i = 0; i < 4; i++) {
      carry[end - 5 - i] = high >>> (i * 8);
      carry[end - 1 - i] = low >>> (i * 8);
    }
    compress(state, carry, 0, end);
    let hex = '';
    for (let i = 0; i < 8; i++) hex += (state[i] >>> 0).toString(16).padStart(8, '0');
    return hex;
  };

  return { update, digest };
};

module.exports = { createHasher };
